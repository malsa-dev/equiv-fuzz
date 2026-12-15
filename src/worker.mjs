/**
 * Isolated child-process fuzz worker.
 * Loads a single target module (either BASE or WORK), installs runtime I/O guards
 * unless --allow-impure is enabled, freezes Math.random/Date.now deterministically,
 * and executes batches of encoded argument lists over IPC.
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

function installImpureGuards() {
  const block = (apiName) =>
    function blockedImpureCall() {
      throw new ImpureBlockedError(apiName);
    };

  const fsWriteMethods = [
    "writeFile", "writeFileSync", "appendFile", "appendFileSync",
    "unlink", "unlinkSync", "rm", "rmSync", "rmdir", "rmdirSync",
    "mkdir", "mkdirSync", "rename", "renameSync", "copyFile", "copyFileSync",
    "truncate", "truncateSync", "chmod", "chmodSync", "chown", "chownSync",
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
    if (args.length === 0) return new RealDate(FIXED_NOW_MS);
    return new RealDate(...args);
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

function resolveExport(mod, fnName) {
  if (!mod) return null;
  if (fnName === "default") {
    if (typeof mod.default === "function") return mod.default;
    return null;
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
    if (typeof v === "function") names.add(k);
  }
  if (mod.default && typeof mod.default === "object") {
    for (const [k, v] of Object.entries(mod.default)) {
      if (typeof v === "function") names.add(k);
    }
  }
  return [...names];
}

async function invokeOnce(fn, encodedArgs, checkMutation) {
  if (FREEZE_NONDET) resetDeterministicEnv();
  const decodedArgs = encodedArgs.map((a) => decodeValue(a));
  try {
    let ret = fn(...decodedArgs);
    if (ret && typeof ret.then === "function") {
      ret = await ret;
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
    if (err instanceof ImpureBlockedError || err?.name === "ImpureBlockedError") {
      return { kind: "impure", detail: err.apiName || err.message };
    }
    const errObj =
      err instanceof Error
        ? { name: err.name || "Error", message: String(err.message ?? "") }
        : { name: typeof err, message: String(err) };
    return { kind: "throw", error: errObj };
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
    const result = await invokeOnce(fn, msg.encodedArgs, msg.checkMutation);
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
      const r = await invokeOnce(fn, encodedArgs, msg.checkMutation);
      results.push(r);
      if (r.kind === "impure") break;
    }
    process.send({ id, ok: true, results });
    return;
  }
});
