import fs from "node:fs";
import path from "node:path";
import { checkPurity, extractExportedFunctions, mineTestSeeds } from "./analyze.mjs";
import { getChangedCodeFiles, getRepoRoot, materializeGitRef, readFileAtRef } from "./git.mjs";
import { normalizeSeed } from "./prng.mjs";
import { fuzzFunctionPair, supportsNativeTypeScript, WorkerClient } from "./runner.mjs";

function matchesFilter(value, filters) {
  if (!filters || filters.length === 0) return true;
  const norm = value.replace(/\\/g, "/");
  return filters.some((f) => {
    const nf = f.replace(/\\/g, "/");
    if (norm === nf || norm.endsWith(`/${nf}`) || norm.includes(nf)) return true;
    if (nf.includes("*")) {
      const rx = new RegExp("^" + nf.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
      return rx.test(norm);
    }
    return false;
  });
}

function isExecutableEntrypoint(relPath, src) {
  const norm = relPath.replace(/\\/g, "/");
  if (norm.startsWith("bin/") || norm.includes("/bin/")) return true;
  if (src.startsWith("#!")) return true;
  return false;
}

function buildFunctionMetaList(baseSrc, workSrc, commonRuntimeExports, fnFilters) {
  const baseFns = new Map(extractExportedFunctions(baseSrc).map((f) => [f.name, f]));
  const workFns = new Map(extractExportedFunctions(workSrc).map((f) => [f.name, f]));

  const names = new Set(commonRuntimeExports);
  const metas = [];
  for (const name of names) {
    if (!matchesFilter(name, fnFilters)) continue;
    const meta = workFns.get(name) || baseFns.get(name) || {
      name,
      displayName: name,
      isAsync: false,
      isDefault: name === "default",
      params: [{ name: "arg0", optional: false, rest: false, hasDefault: false, type: { kind: "any" } }],
    };
    metas.push(meta);
  }
  return metas;
}

async function fuzzFilePair({
  relFile,
  baseAbsPath,
  workAbsPath,
  baseSrc,
  workSrc,
  seedMap,
  seed,
  opts,
}) {
  const isTs = /\.(?:m|c)?ts$/i.test(relFile);
  if (isTs && !supportsNativeTypeScript()) {
    return {
      file: relFile,
      error: `TypeScript execution requires Node >= 22.6 (current: ${process.version}).`,
      functions: [],
    };
  }

  if (!opts.allowImpure && (!opts.fileFilters || opts.fileFilters.length === 0) && isExecutableEntrypoint(relFile, workSrc)) {
    return {
      file: relFile,
      skippedReason: "CLI entrypoint script skipped by default (pass --file or --allow-impure to include).",
      functions: [],
    };
  }

  const baseWorker = new WorkerClient(baseAbsPath, opts);
  const workWorker = new WorkerClient(workAbsPath, opts);

  try {
    let baseExports;
    let workExports;
    try {
      [baseExports, workExports] = await Promise.all([baseWorker.start(), workWorker.start()]);
    } catch (err) {
      if (err.impure) {
        return {
          file: relFile,
          skippedReason: `Top-level impure side-effect blocked on import (${err.message}); pass --allow-impure to force.`,
          functions: [],
        };
      }
      return {
        file: relFile,
        error: `Failed to import module: ${err.message.split("\n")[0]}`,
        functions: [],
      };
    }

    const workSet = new Set(workExports);
    const commonExports = baseExports.filter((name) => workSet.has(name));
    const metas = buildFunctionMetaList(baseSrc, workSrc, commonExports, opts.fnFilters);

    const fnResults = [];
    for (let i = 0; i < metas.length; i++) {
      const fnMeta = metas[i];
      const mined = seedMap.get(fnMeta.name) || [];
      try {
        const res = await fuzzFunctionPair(baseWorker, workWorker, fnMeta, mined, {
          ...opts,
          seed: ((seed + i * 2654435761) >>> 0) || 1,
        });
        res.isAsync = Boolean(fnMeta.isAsync);
        fnResults.push(res);
      } catch (err) {
        fnResults.push({
          name: fnMeta.name,
          displayName: fnMeta.displayName,
          status: "error",
          error: err.message,
        });
      }
    }

    return {
      file: relFile,
      purity: checkPurity(workSrc),
      functions: fnResults,
    };
  } finally {
    await Promise.all([baseWorker.close(), workWorker.close()]);
  }
}

function summarizeFiles(fileResults) {
  const summary = { files: fileResults.length, equivalent: 0, divergent: 0, skipped: 0, errors: 0 };
  for (const f of fileResults) {
    if (f.error) summary.errors++;
    if (f.skippedReason) summary.skipped++;
    for (const fn of f.functions || []) {
      if (fn.status === "equivalent") summary.equivalent++;
      else if (fn.status === "divergent") summary.divergent++;
      else if (fn.status === "skipped_impure") summary.skipped++;
      else if (fn.status === "error") summary.errors++;
    }
  }
  return summary;
}

export async function compareFiles(beforeFile, afterFile, opts = {}) {
  const t0 = performance.now();
  const baseAbs = path.resolve(beforeFile);
  const workAbs = path.resolve(afterFile);
  if (!fs.existsSync(baseAbs)) throw new Error(`Base file not found: ${baseAbs}`);
  if (!fs.existsSync(workAbs)) throw new Error(`Target file not found: ${workAbs}`);

  const baseSrc = fs.readFileSync(baseAbs, "utf8");
  const workSrc = fs.readFileSync(workAbs, "utf8");
  const seed = normalizeSeed(opts.seed);
  const runs = opts.runs ?? 1000;

  const extractedNames = [
    ...new Set([
      ...extractExportedFunctions(baseSrc).map((f) => f.name),
      ...extractExportedFunctions(workSrc).map((f) => f.name),
    ]),
  ];
  const seedMap = opts.seedRoot ? mineTestSeeds(opts.seedRoot, extractedNames) : new Map();

  const fileRes = await fuzzFilePair({
    relFile: path.basename(workAbs),
    baseAbsPath: baseAbs,
    workAbsPath: workAbs,
    baseSrc,
    workSrc,
    seedMap,
    seed,
    opts: { ...opts, runs },
  });

  const files = [fileRes];
  return {
    mode: "compare",
    baseLabel: beforeFile,
    targetLabel: afterFile,
    seed,
    runs,
    durationMs: Math.round(performance.now() - t0),
    files,
    summary: summarizeFiles(files),
  };
}

export async function discoverTargets(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const repoRoot = getRepoRoot(cwd);
  const baseRef = opts.base || "HEAD";
  const targetRef = opts.target || "WORKTREE";

  let changed = getChangedCodeFiles(repoRoot, baseRef, targetRef, { includeTests: opts.includeTests });
  if (opts.fileFilters && opts.fileFilters.length > 0) {
    changed = changed.filter((f) => matchesFilter(f, opts.fileFilters));
  }

  const items = [];
  const allFnNames = [];
  for (const relFile of changed) {
    const baseSrc = readFileAtRef(repoRoot, baseRef, relFile);
    const workSrc =
      targetRef === "WORKTREE"
        ? fs.readFileSync(path.join(repoRoot, relFile), "utf8")
        : readFileAtRef(repoRoot, targetRef, relFile);
    const baseFns = new Map(extractExportedFunctions(baseSrc).map((f) => [f.name, f]));
    const workFns = extractExportedFunctions(workSrc);
    const common = workFns
      .filter((f) => baseFns.has(f.name) && matchesFilter(f.name, opts.fnFilters))
      .map((f) => ({
        name: f.name,
        displayName: f.displayName,
        isAsync: f.isAsync,
        params: f.params.map((p) => `${p.name}:${p.type?.kind || "any"}`),
      }));
    for (const c of common) allFnNames.push(c.name);
    items.push({
      file: relFile,
      purity: checkPurity(workSrc),
      isEntrypoint: isExecutableEntrypoint(relFile, workSrc),
      functions: common,
    });
  }

  const seedMap = mineTestSeeds(repoRoot, [...new Set(allFnNames)]);
  for (const item of items) {
    for (const fn of item.functions) {
      fn.minedSeeds = (seedMap.get(fn.name) || []).length;
    }
  }
  return { repoRoot, baseRef, targetRef, files: items };
}

export async function runGitEquivFuzz(opts = {}) {
  const t0 = performance.now();
  const cwd = opts.cwd || process.cwd();
  const repoRoot = getRepoRoot(cwd);
  const baseRef = opts.base || "HEAD";
  const targetRef = opts.target || "WORKTREE";
  const seed = normalizeSeed(opts.seed);
  const runs = opts.runs ?? 1000;

  let changed = getChangedCodeFiles(repoRoot, baseRef, targetRef, { includeTests: opts.includeTests });
  if (opts.fileFilters && opts.fileFilters.length > 0) {
    changed = changed.filter((f) => matchesFilter(f, opts.fileFilters));
  }

  if (changed.length === 0) {
    return {
      mode: "git",
      repoRoot,
      baseLabel: baseRef,
      targetLabel: targetRef,
      seed,
      runs,
      durationMs: Math.round(performance.now() - t0),
      files: [],
      summary: summarizeFiles([]),
    };
  }

  // Mine domain seeds once from repo test files for all candidate exported function names
  const allNames = new Set();
  const srcCache = new Map();
  for (const relFile of changed) {
    const baseSrc = readFileAtRef(repoRoot, baseRef, relFile);
    const workSrc =
      targetRef === "WORKTREE"
        ? fs.readFileSync(path.join(repoRoot, relFile), "utf8")
        : readFileAtRef(repoRoot, targetRef, relFile);
    srcCache.set(relFile, { baseSrc, workSrc });
    for (const f of extractExportedFunctions(workSrc)) allNames.add(f.name);
    for (const f of extractExportedFunctions(baseSrc)) allNames.add(f.name);
  }
  const seedMap = mineTestSeeds(repoRoot, [...allNames]);

  const baseSnap = materializeGitRef(repoRoot, baseRef);
  const targetSnap = targetRef === "WORKTREE" ? null : materializeGitRef(repoRoot, targetRef);

  try {
    const fileResults = [];
    for (let i = 0; i < changed.length; i++) {
      const relFile = changed[i];
      const { baseSrc, workSrc } = srcCache.get(relFile);
      const baseAbsPath = path.join(baseSnap.dir, relFile);
      const workAbsPath = targetSnap ? path.join(targetSnap.dir, relFile) : path.join(repoRoot, relFile);
      const res = await fuzzFilePair({
        relFile,
        baseAbsPath,
        workAbsPath,
        baseSrc,
        workSrc,
        seedMap,
        seed: ((seed + i * 1013904223) >>> 0) || 1,
        opts: { ...opts, runs },
      });
      fileResults.push(res);
    }

    return {
      mode: "git",
      repoRoot,
      baseLabel: baseRef,
      targetLabel: targetRef,
      seed,
      runs,
      durationMs: Math.round(performance.now() - t0),
      files: fileResults,
      summary: summarizeFiles(fileResults),
    };
  } finally {
    baseSnap.cleanup();
    if (targetSnap) targetSnap.cleanup();
  }
}

export { buildFullTestFile, formatTerminalReport } from "./report.mjs";
