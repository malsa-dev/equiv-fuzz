/**
 * Isolated child-process fuzz worker.
 * Loads a single target module (either BASE or WORK) inside its own snapshot cwd,
 * installs runtime I/O guards (including write-mode fs.open/createWriteStream/cp)
 * unless --allow-impure is enabled, freezes Math.random/Date.now deterministically,
 * and enforces per-call async timeouts in addition to parent batch timeouts.
 */
import childProcess from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import moduleApi from "node:module";
import net from "node:net";
import { pathToFileURL } from "node:url";
import { decodeValue, encodeValue } from "./equiv.mjs";

const ALLOW_IMPURE = process.env.EQUIV_FUZZ_ALLOW_IMPURE === "1";
const FREEZE_NONDET = process.env.EQUIV_FUZZ_FREEZE_NONDET !== "0";
const FIXED_NOW_MS = 1700000000000;
const realProcessExit = process.exit.bind(process);

process.on("disconnect", () => {
  realProcessExit(0);
});

class ImpureBlockedError extends Error {
  constructor(apiName) {
    super(`Blocked impure runtime API: ${apiName}`);
    this.name = "ImpureBlockedError";
    this.apiName = apiName;
  }
}

function isWritableOpenFlag(flags) {
  if (flags === undefined || flags === null) return false;
  if (typeof flags === "string") {
    return /[wa+x]/i.test(flags);
  }
  if (typeof flags === "number") {
    const c = fs.constants;
    const writeMask = (c.O_WRONLY || 1) | (c.O_RDWR || 2) | (c.O_CREAT || 64) | (c.O_TRUNC || 512) | (c.O_APPEND || 1024);
    return (flags & writeMask) !== 0;
  }
  return true;
}

function installImpureGuards() {
  const block = (apiName) =>
    function blockedImpureCall() {
      throw new ImpureBlockedError(apiName);
    };

  const fsWriteMethods = [
    "writeFile", "writeFileSync", "appendFile", "appendFileSync",
    "write", "writeSync", "writev", "writevSync",
    "createWriteStream",
    "unlink", "unlinkSync", "rm", "rmSync", "rmdir", "rmdirSync",
    "mkdir", "mkdirSync", "rename", "renameSync",
    "copyFile", "copyFileSync", "cp", "cpSync",
    "truncate", "truncateSync", "ftruncate", "ftruncateSync",
    "utimes", "utimesSync", "futimes", "futimesSync", "lutimes", "lutimesSync",
    "chmod", "chmodSync", "fchmod", "fchmodSync", "lchmod", "lchmodSync",
    "chown", "chownSync", "fchown", "fchownSync", "lchown", "lchownSync",
    "symlink", "symlinkSync", "link", "linkSync", "mkdtemp", "mkdtempSync",
  ];
  for (const m of fsWriteMethods) {
    if (typeof fs[m] === "function") {
      try { fs[m] = block(`fs.${m}`); } catch {}
    }
    if (typeof fsp[m] === "function") {
      try { fsp[m] = block(`fs.promises.${m}`); } catch {}
    }
  }

  // Guard fs.open / fs.openSync / fs.promises.open for write/create/truncate/append flags while permitting read-only open
  if (typeof fs.openSync === "function") {
    const origOpenSync = fs.openSync.bind(fs);
    fs.openSync = function guardedOpenSync(p, flags, mode) {
      if (isWritableOpenFlag(flags)) throw new ImpureBlockedError(`fs.openSync(${String(flags)})`);
      return origOpenSync(p, flags, mode);
    };
  }
  if (typeof fs.open === "function") {
    const origOpen = fs.open.bind(fs);
    fs.open = function guardedOpen(p, flags, ...rest) {
      if (typeof flags !== "function" && isWritableOpenFlag(flags)) {
        throw new ImpureBlockedError(`fs.open(${String(flags)})`);
      }
      return origOpen(p, flags, ...rest);
    };
  }
  if (typeof fsp.open === "function") {
    const origFspOpen = fsp.open.bind(fsp);
    fsp.open = async function guardedFspOpen(p, flags, mode) {
      if (isWritableOpenFlag(flags)) throw new ImpureBlockedError(`fs.promises.open(${String(flags)})`);
      return origFspOpen(p, flags, mode);
    };
  }

  const cpMethods = ["exec", "execSync", "execFile", "execFileSync", "spawn", "spawnSync", "fork"];
  for (const m of cpMethods) {
    if (typeof childProcess[m] === "function") {
      try { childProcess[m] = block(`child_process.${m}`); } catch {}
    }
  }

  for (const m of ["request", "get"]) {
    if (typeof http[m] === "function") try { http[m] = block(`http.${m}`); } catch {}
    if (typeof https[m] === "function") try { https[m] = block(`https.${m}`); } catch {}
  }
  for (const m of ["connect", "createConnection", "createServer"]) {
    if (typeof net[m] === "function") try { net[m] = block(`net.${m}`); } catch {}
  }
  if (typeof globalThis.fetch === "function") {
    try { globalThis.fetch = block("fetch"); } catch {}
  }
  try { process.exit = block("process.exit"); } catch {}
  try { process.kill = block("process.kill"); } catch {}
  try { process.chdir = block("process.chdir"); } catch {}

  if (typeof moduleApi.syncBuiltinESMExports === "function") {
    try {
      moduleApi.syncBuiltinESMExports();
    } catch {}
  }
}

const RealDate = Date;
let randomState = 0x12345678;

function resetDeterministicEnv() {
  randomState = 0x12345678;
}

function installDeterministicEnv() {
  Math.random = function deterministicRandom() {
    randomState = (randomState + 0x6d2b79f5) >>> 0;
    let t = randomState;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  function FrozenDate(...args) {
    if (!(this instanceof FrozenDate)) {
      return new RealDate(FIXED_NOW_MS).toString();
    }
    const d = args.length === 0 ? new RealDate(FIXED_NOW_MS) : new RealDate(...args);
    Object.defineProperty(d, "constructor", {
      value: FrozenDate,
      writable: true,
      configurable: true,
      enumerable: false,
    });
    return d;
  }
  FrozenDate.prototype = RealDate.prototype;
  FrozenDate.now = () => FIXED_NOW_MS;
  FrozenDate.parse = RealDate.parse;
  FrozenDate.UTC = RealDate.UTC;
  Object.setPrototypeOf(FrozenDate, RealDate);
  globalThis.Date = FrozenDate;
}

if (!ALLOW_IMPURE) {
  installImpureGuards();
}
if (FREEZE_NONDET) {
  installDeterministicEnv();
}

let loadedMod = null;
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function resolveExport(mod, fnName) {
  if (!mod) return null;
  if (fnName === "default") {
    return typeof mod.default === "function" ? mod.default : null;
  }
  if (typeof mod[fnName] === "function") return mod[fnName];
  if (mod.default && typeof mod.default === "object" && typeof mod.default[fnName] === "function") {
    return mod.default[fnName];
  }
  return null;
}

function listExportedFunctionNames(mod) {
  const names = new Set();
  if (!mod) return [];
  for (const [k, v] of Object.entries(mod)) {
    if (k === "module.exports") continue;
    if (k !== "default" && !IDENT_RE.test(k)) continue;
    if (typeof v === "function") names.add(k);
  }
  if (mod.default && typeof mod.default === "object") {
    for (const [k, v] of Object.entries(mod.default)) {
      if (k === "module.exports" || !IDENT_RE.test(k)) continue;
      if (typeof v === "function") names.add(k);
    }
  }
  return [...names];
}

function isGeneratorFn(fn) {
  const cn = fn?.constructor?.name;
  return cn === "GeneratorFunction" || cn === "AsyncGeneratorFunction";
}

function raceWithTimeout(promise, timeoutMs) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Call exceeded per-call timeout (${timeoutMs}ms)`);
      err.code = "PER_CALL_TIMEOUT";
      reject(err);
    }, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

async function invokeOnce(fn, encodedArgs, checkMutation, timeoutMs) {
  if (isGeneratorFn(fn)) {
    return { kind: "unsupported", detail: `generator function (${fn.constructor.name})` };
  }
  if (FREEZE_NONDET) resetDeterministicEnv();
  const decodedArgs = encodedArgs.map((a) => decodeValue(a));
  const tStart = performance.now();
  try {
    let ret = fn(...decodedArgs);
    const syncElapsed = performance.now() - tStart;
    if (timeoutMs > 0 && syncElapsed > timeoutMs) {
      if (ret && typeof ret.then === "function") {
        ret.catch(() => {});
      }
      return { kind: "timeout", timeoutMs };
    }
    if (ret && typeof ret.then === "function") {
      const remaining = timeoutMs > 0 ? Math.max(1, Math.ceil(timeoutMs - syncElapsed)) : 0;
      ret = remaining > 0 ? await raceWithTimeout(ret, remaining) : await ret;
      if (timeoutMs > 0 && performance.now() - tStart > timeoutMs) {
        return { kind: "timeout", timeoutMs };
      }
    }
    const out = {
      kind: "return",
      value: encodeValue(ret),
    };
    if (checkMutation) {
      out.argsAfter = encodeValue(decodedArgs);
    }
    return out;
  } catch (err) {
    if (err?.code === "PER_CALL_TIMEOUT") {
      return { kind: "timeout", timeoutMs };
    }
    if (err instanceof ImpureBlockedError || err?.name === "ImpureBlockedError") {
      return { kind: "impure", detail: err.apiName || err.message };
    }
    if (timeoutMs > 0 && performance.now() - tStart > timeoutMs) {
      return { kind: "timeout", timeoutMs };
    }
    const errObj =
      err instanceof Error
        ? {
            ctor: err.constructor?.name || err.name || "Error",
            name: err.name || "Error",
            message: String(err.message ?? ""),
          }
        : { ctor: typeof err, name: typeof err, message: String(err) };
    const out = { kind: "throw", error: errObj };
    if (checkMutation) {
      out.argsAfter = encodeValue(decodedArgs);
    }
    return out;
  }
}

process.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;
  const { id, type } = msg;

  if (type === "shutdown") {
    realProcessExit(0);
    return;
  }

  if (type === "load") {
    try {
      const url = pathToFileURL(msg.filePath).href;
      loadedMod = await import(url);
      process.send({ id, ok: true, exports: listExportedFunctionNames(loadedMod) });
    } catch (err) {
      if (err instanceof ImpureBlockedError || err?.name === "ImpureBlockedError") {
        process.send({ id, ok: false, impure: true, message: err.message });
      } else {
        process.send({ id, ok: false, message: err?.stack || err?.message || String(err) });
      }
    }
    return;
  }

  if (type === "execOne") {
    const fn = resolveExport(loadedMod, msg.fnName);
    if (!fn) {
      process.send({ id, ok: false, message: `Exported function '${msg.fnName}' not found` });
      return;
    }
    const result = await invokeOnce(fn, msg.encodedArgs, msg.checkMutation, msg.timeoutMs || 0);
    process.send({ id, ok: true, result });
    return;
  }

  if (type === "execBatch") {
    const fn = resolveExport(loadedMod, msg.fnName);
    if (!fn) {
      process.send({ id, ok: false, message: `Exported function '${msg.fnName}' not found` });
      return;
    }
    const results = [];
    for (const encodedArgs of msg.encodedArgLists) {
      const r = await invokeOnce(fn, encodedArgs, msg.checkMutation, msg.timeoutMs || 0);
      results.push(r);
      if (r.kind === "impure" || r.kind === "unsupported") break;
    }
    process.send({ id, ok: true, results });
    return;
  }
});
