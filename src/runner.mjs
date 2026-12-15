import { fork } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareOutcomes } from "./equiv.mjs";
import { buildFuzzPlan } from "./generator.mjs";
import { createRng } from "./prng.mjs";
import { shrinkCounterexample } from "./shrink.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.join(__dirname, "worker.mjs");

export function supportsNativeTypeScript() {
  const [maj, min] = process.versions.node.split(".").map(Number);
  return maj > 22 || (maj === 22 && min >= 6);
}

function workerExecArgv(filePath) {
  const isTs = /\.(?:m|c)?ts$/i.test(filePath);
  if (!isTs) return [];
  const [maj, min] = process.versions.node.split(".").map(Number);
  if (maj > 23 || (maj === 23 && min >= 6)) return [];
  if (maj === 22 && min >= 6) return ["--experimental-strip-types"];
  if (maj === 23 && min < 6) return ["--experimental-strip-types"];
  return [];
}

export class WorkerClient {
  constructor(filePath, opts = {}) {
    this.filePath = filePath;
    this.opts = opts;
    this.child = null;
    this.reqId = 1;
    this.pending = new Map();
    this.exports = [];
    this.loaded = false;
  }

  async start() {
    await this.close();
    const env = {
      ...process.env,
      EQUIV_FUZZ_ALLOW_IMPURE: this.opts.allowImpure ? "1" : "0",
      EQUIV_FUZZ_FREEZE_NONDET: this.opts.freezeNondet === false ? "0" : "1",
    };
    const child = fork(WORKER_SCRIPT, [], {
      cwd: this.opts.cwd || path.dirname(this.filePath),
      execArgv: workerExecArgv(this.filePath),
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env,
      windowsHide: true,
    });
    this.child = child;
    child.on("message", (msg) => {
      if (this.child !== child) return;
      if (!msg || typeof msg.id !== "number") return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
    });
    child.on("exit", () => {
      if (this.child !== child) return;
      this.child = null;
      this.loaded = false;
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error("Worker process exited unexpectedly"));
        this.pending.delete(id);
      }
    });

    const loadTimeout = Math.max(5000, (this.opts.timeoutMs || 150) * 20);
    const res = await this._request({ type: "load", filePath: this.filePath }, loadTimeout);
    if (!res.ok) {
      const err = new Error(res.message || "Failed to load module in worker");
      err.impure = Boolean(res.impure);
      throw err;
    }
    this.exports = res.exports || [];
    this.loaded = true;
    return this.exports;
  }

  _request(payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this.child || !this.child.connected) {
        reject(new Error("Worker not running"));
        return;
      }
      const id = this.reqId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.kill();
        const err = new Error(`Worker call timed out after ${timeoutMs}ms`);
        err.code = "WORKER_TIMEOUT";
        reject(err);
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.send({ ...payload, id });
    });
  }

  async execOne(fnName, encodedArgs, timeoutMs, checkMutation) {
    if (!this.loaded) await this.start();
    try {
      const res = await this._request(
        { type: "execOne", fnName, encodedArgs, checkMutation, timeoutMs },
        timeoutMs + 40
      );
      if (!res.ok) throw new Error(res.message || "Worker execOne failed");
      return res.result;
    } catch (err) {
      if (err.code === "WORKER_TIMEOUT") {
        await this.start().catch(() => {});
        return { kind: "timeout", timeoutMs };
      }
      throw err;
    }
  }

  async execBatch(fnName, encodedArgLists, batchTimeoutMs, checkMutation, perCallTimeoutMs = 0) {
    if (!this.loaded) await this.start();
    const res = await this._request(
      { type: "execBatch", fnName, encodedArgLists, checkMutation, timeoutMs: perCallTimeoutMs },
      batchTimeoutMs
    );
    if (!res.ok) throw new Error(res.message || "Worker execBatch failed");
    return res.results;
  }

  kill() {
    const c = this.child;
    this.child = null;
    this.loaded = false;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      const err = new Error("Worker killed");
      err.code = "WORKER_KILLED";
      entry.reject(err);
      this.pending.delete(id);
    }
    if (c) {
      c.removeAllListeners();
      try { c.kill("SIGKILL"); } catch {}
      try { c.channel?.unref?.(); } catch {}
      try { c.unref(); } catch {}
    }
  }

  async close() {
    const c = this.child;
    this.child = null;
    this.loaded = false;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
    }
    if (!c) return;
    c.removeAllListeners();
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(grace);
        try { c.channel?.unref?.(); } catch {}
        try { c.unref(); } catch {}
        resolve();
      };
      const grace = setTimeout(() => {
        try { c.kill("SIGKILL"); } catch {}
        finish();
      }, 150);
      grace.unref?.();
      c.once("exit", finish);
      try {
        if (c.connected) c.send({ type: "shutdown" });
      } catch {}
      try { c.kill("SIGKILL"); } catch {}
      if (c.exitCode !== null || c.signalCode !== null) finish();
    });
  }
}

export async function fuzzFunctionPair(baseWorker, workWorker, fnMeta, minedSeeds, opts = {}) {
  const runs = opts.runs ?? 1000;
  const timeoutMs = opts.timeoutMs ?? 150;
  const checkMutation = opts.checkMutation !== false;
  const compareOpts = {
    ignoreNegZero: Boolean(opts.ignoreNegZero),
    strictErrors: Boolean(opts.strictErrors),
    ignorePrototype: Boolean(opts.ignorePrototype),
    floatEps: opts.floatEps || 0,
    checkMutation,
  };

  const rng = createRng(opts.seed);
  const plan = buildFuzzPlan(fnMeta, minedSeeds, runs, rng);
  const t0 = performance.now();

  const BATCH = 48;
  let executed = 0;

  for (let offset = 0; offset < plan.length; offset += BATCH) {
    const chunk = plan.slice(offset, offset + BATCH);
    const batchTimeout = Math.min(Math.max(timeoutMs * 4, 250), 1000);

    let baseRes = null;
    let workRes = null;
    let batchTimedOut = false;

    const settled = await Promise.allSettled([
      baseWorker.execBatch(fnMeta.name, chunk, batchTimeout, checkMutation, timeoutMs),
      workWorker.execBatch(fnMeta.name, chunk, batchTimeout, checkMutation, timeoutMs),
    ]);

    const timedOutAny = settled.some((s) => s.status === "rejected" && s.reason?.code === "WORKER_TIMEOUT");
    if (timedOutAny) {
      batchTimedOut = true;
      await Promise.all([
        baseWorker.loaded ? Promise.resolve() : baseWorker.start(),
        workWorker.loaded ? Promise.resolve() : workWorker.start(),
      ]);
    } else {
      const firstErr = settled.find((s) => s.status === "rejected");
      if (firstErr) throw firstErr.reason;
      baseRes = settled[0].value;
      workRes = settled[1].value;
    }

    if (batchTimedOut) {
      for (let i = 0; i < chunk.length; i++) {
        executed++;
        const encodedArgs = chunk[i];
        const [bOut, wOut] = await Promise.all([
          baseWorker.execOne(fnMeta.name, encodedArgs, timeoutMs, checkMutation),
          workWorker.execOne(fnMeta.name, encodedArgs, timeoutMs, checkMutation),
        ]);
        const cmp = compareOutcomes(bOut, wOut, compareOpts);
        if (cmp.impure) {
          return {
            name: fnMeta.name,
            displayName: fnMeta.displayName,
            status: "skipped_impure",
            reason: `runtime guard blocked ${cmp.reason}`,
            executed,
            durationMs: Math.round(performance.now() - t0),
          };
        }
        if (cmp.unsupported) {
          return {
            name: fnMeta.name,
            displayName: fnMeta.displayName,
            status: "skipped_unsupported",
            reason: `unsupported callable (${cmp.reason})`,
            executed,
            durationMs: Math.round(performance.now() - t0),
          };
        }
        if (!cmp.equivalent) {
          return await finalizeDivergence(baseWorker, workWorker, fnMeta, encodedArgs, { baseOut: bOut, workOut: wOut, cmp }, executed, t0, timeoutMs, checkMutation, compareOpts);
        }
      }
      continue;
    }

    const len = Math.min(baseRes.length, workRes.length);
    for (let i = 0; i < len; i++) {
      executed++;
      const cmp = compareOutcomes(baseRes[i], workRes[i], compareOpts);
      if (cmp.impure) {
        return {
          name: fnMeta.name,
          displayName: fnMeta.displayName,
          status: "skipped_impure",
          reason: `runtime guard blocked ${cmp.reason}`,
          executed,
          durationMs: Math.round(performance.now() - t0),
        };
      }
      if (cmp.unsupported) {
        return {
          name: fnMeta.name,
          displayName: fnMeta.displayName,
          status: "skipped_unsupported",
          reason: `unsupported callable (${cmp.reason})`,
          executed,
          durationMs: Math.round(performance.now() - t0),
        };
      }
      if (!cmp.equivalent) {
        return await finalizeDivergence(
          baseWorker,
          workWorker,
          fnMeta,
          chunk[i],
          { baseOut: baseRes[i], workOut: workRes[i], cmp },
          executed,
          t0,
          timeoutMs,
          checkMutation,
          compareOpts
        );
      }
    }
  }

  return {
    name: fnMeta.name,
    displayName: fnMeta.displayName,
    status: "equivalent",
    executed,
    seedsUsed: (minedSeeds || []).length,
    durationMs: Math.round(performance.now() - t0),
  };
}

async function finalizeDivergence(
  baseWorker,
  workWorker,
  fnMeta,
  initialArgs,
  initialDiff,
  executed,
  t0,
  timeoutMs,
  checkMutation,
  compareOpts
) {
  const minArity = (fnMeta.params || []).filter((p) => !p.optional && !p.rest).length;
  const shrunk = await shrinkCounterexample(
    initialArgs,
    initialDiff,
    async (candArgs) => {
      const [bOut, wOut] = await Promise.all([
        baseWorker.execOne(fnMeta.name, candArgs, timeoutMs, checkMutation),
        workWorker.execOne(fnMeta.name, candArgs, timeoutMs, checkMutation),
      ]);
      const cmp = compareOutcomes(bOut, wOut, compareOpts);
      if (cmp.impure || cmp.unsupported || cmp.equivalent) return { differs: false };
      return { differs: true, baseOut: bOut, workOut: wOut, cmp };
    },
    initialDiff.cmp.diffKind === "timeout-mismatch" ? 20 : 90,
    { minArity, preserveDiffKind: true }
  );

  return {
    name: fnMeta.name,
    displayName: fnMeta.displayName,
    status: "divergent",
    executed,
    diffKind: shrunk.cmp.diffKind,
    summary: shrunk.cmp.summary,
    initialArgs,
    minimalArgs: shrunk.args,
    baseOut: shrunk.baseOut,
    workOut: shrunk.workOut,
    shrinkSteps: shrunk.shrinkSteps,
    durationMs: Math.round(performance.now() - t0),
  };
}
