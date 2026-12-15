import fs from "node:fs";
import path from "node:path";
import { checkPurity, extractExportedFunctions, mineTestSeeds } from "./analyze.mjs";
import { getChangedCodeFiles, getRepoRoot, materializeGitRef, readFileAtRef } from "./git.mjs";
import { normalizeSeed } from "./prng.mjs";
import { fuzzFunctionPair, supportsNativeTypeScript, WorkerClient } from "./runner.mjs";

function deriveFnSeed(baseSeed, relFile, fnName) {
  let h = (2166136261 ^ (baseSeed >>> 0)) >>> 0;
  const key = `${relFile.replace(/\\/g, "/")}::${fnName}`;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h || 1;
}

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

function mergeParamSpecs(baseParams = [], workParams = []) {
  const maxLen = Math.max(baseParams.length, workParams.length);
  const merged = [];
  for (let i = 0; i < maxLen; i++) {
    const bp = baseParams[i];
    const wp = workParams[i];
    if (bp && !wp) {
      merged.push({ ...bp });
    } else if (!bp && wp) {
      merged.push({ ...wp, optional: true });
    } else {
      const sameKind = bp.type?.kind === wp.type?.kind;
      const mergedType = sameKind
        ? (wp.type?.kind !== "any" ? wp.type : bp.type)
        : { kind: "union", members: [bp.type, wp.type].filter(Boolean) };
      merged.push({
        name: wp.name || bp.name,
        optional: Boolean(bp.optional && wp.optional),
        rest: Boolean(bp.rest || wp.rest),
        hasDefault: Boolean(bp.hasDefault || wp.hasDefault),
        type: mergedType,
      });
    }
  }
  return merged;
}

function buildFunctionMetaList(baseSrc, workSrc, commonRuntimeExports, fnFilters) {
  const baseFns = new Map(extractExportedFunctions(baseSrc).map((f) => [f.name, f]));
  const workFns = new Map(extractExportedFunctions(workSrc).map((f) => [f.name, f]));

  const names = new Set(commonRuntimeExports);
  const metas = [];
  for (const name of names) {
    if (!matchesFilter(name, fnFilters)) continue;
    const bf = baseFns.get(name);
    const wf = workFns.get(name);
    if (bf && wf) {
      metas.push({
        name,
        displayName: wf.displayName || bf.displayName || name,
        isAsync: Boolean(bf.isAsync || wf.isAsync),
        isDefault: Boolean(bf.isDefault || wf.isDefault),
        params: mergeParamSpecs(bf.params, wf.params),
      });
    } else if (bf || wf) {
      metas.push(bf || wf);
    } else {
      metas.push({
        name,
        displayName: name,
        isAsync: false,
        isDefault: name === "default",
        params: [{ name: "arg0", optional: false, rest: false, hasDefault: false, type: { kind: "any" } }],
      });
    }
  }
  return metas;
}

function extractReportOpts(opts) {
  return {
    base: opts.base || "HEAD",
    target: opts.target || "WORKTREE",
    runs: opts.runs ?? 1000,
    timeoutMs: opts.timeoutMs ?? 150,
    floatEps: opts.floatEps || 0,
    ignoreNegZero: Boolean(opts.ignoreNegZero),
    strictErrors: Boolean(opts.strictErrors),
    checkMutation: opts.checkMutation !== false,
    freezeNondet: opts.freezeNondet !== false,
    allowImpure: Boolean(opts.allowImpure),
    includeTests: Boolean(opts.includeTests),
  };
}

async function fuzzFilePair({
  relFile,
  baseFileLabel,
  baseAbsPath,
  workAbsPath,
  reportTargetAbsPath,
  baseCwd,
  workCwd,
  baseSrc,
  workSrc,
  seedMap,
  seed,
  opts,
}) {
  const effectiveTargetAbs = reportTargetAbsPath || workAbsPath;
  const isTs = /\.(?:m|c)?ts$/i.test(relFile);
  if (isTs && !supportsNativeTypeScript()) {
    return {
      file: relFile,
      baseFile: baseFileLabel || relFile,
      targetAbsPath: effectiveTargetAbs,
      error: `TypeScript execution requires Node >= 22.6 (current: ${process.version}).`,
      functions: [],
    };
  }

  if (!opts.allowImpure && (!opts.fileFilters || opts.fileFilters.length === 0) && isExecutableEntrypoint(relFile, workSrc)) {
    return {
      file: relFile,
      baseFile: baseFileLabel || relFile,
      targetAbsPath: effectiveTargetAbs,
      skippedReason: "CLI entrypoint script skipped by default (pass --file or --allow-impure to include).",
      functions: [],
    };
  }

  const baseWorker = new WorkerClient(baseAbsPath, { ...opts, cwd: baseCwd });
  const workWorker = new WorkerClient(workAbsPath, { ...opts, cwd: workCwd });

  try {
    let baseExports;
    let workExports;
    try {
      [baseExports, workExports] = await Promise.all([baseWorker.start(), workWorker.start()]);
    } catch (err) {
      if (err.impure) {
        return {
          file: relFile,
          baseFile: baseFileLabel || relFile,
          targetAbsPath: effectiveTargetAbs,
          skippedReason: `Top-level impure side-effect blocked on import (${err.message}); pass --allow-impure to force.`,
          functions: [],
        };
      }
      return {
        file: relFile,
        baseFile: baseFileLabel || relFile,
        targetAbsPath: effectiveTargetAbs,
        error: `Failed to import module: ${err.message.split("\n")[0]}`,
        functions: [],
      };
    }

    const workSet = new Set(workExports);
    const commonExports = baseExports.filter((name) => workSet.has(name));
    const metas = buildFunctionMetaList(baseSrc, workSrc, commonExports, opts.fnFilters);

    const fnResults = [];
    for (const fnMeta of metas) {
      const mined = seedMap.get(fnMeta.name) || [];
      try {
        const res = await fuzzFunctionPair(baseWorker, workWorker, fnMeta, mined, {
          ...opts,
          seed: deriveFnSeed(seed, relFile, fnMeta.name),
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
      baseFile: baseFileLabel || relFile,
      targetAbsPath: effectiveTargetAbs,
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
      else if (fn.status === "skipped_impure" || fn.status === "skipped_unsupported") summary.skipped++;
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
    baseFileLabel: path.basename(baseAbs),
    baseAbsPath: baseAbs,
    workAbsPath: workAbs,
    baseCwd: path.dirname(baseAbs),
    workCwd: path.dirname(workAbs),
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
    targetAbsPath: workAbs,
    seed,
    runs,
    options: extractReportOpts({ ...opts, runs }),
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
    changed = changed.filter((entry) => matchesFilter(entry.targetPath, opts.fileFilters) || matchesFilter(entry.basePath, opts.fileFilters));
  }

  const items = [];
  const allFnNames = [];
  for (const { basePath, targetPath } of changed) {
    const baseSrc = readFileAtRef(repoRoot, baseRef, basePath);
    const workSrc =
      targetRef === "WORKTREE"
        ? fs.readFileSync(path.join(repoRoot, targetPath), "utf8")
        : readFileAtRef(repoRoot, targetRef, targetPath);
    const baseFns = new Map(extractExportedFunctions(baseSrc).map((f) => [f.name, f]));
    const workFns = extractExportedFunctions(workSrc);
    const common = workFns
      .filter((f) => baseFns.has(f.name) && matchesFilter(f.name, opts.fnFilters))
      .map((f) => {
        const mergedParams = mergeParamSpecs(baseFns.get(f.name).params, f.params);
        return {
          name: f.name,
          displayName: f.displayName,
          isAsync: Boolean(f.isAsync || baseFns.get(f.name).isAsync),
          params: mergedParams.map((p) => `${p.name}:${p.type?.kind || "any"}`),
        };
      });
    for (const c of common) allFnNames.push(c.name);
    items.push({
      file: targetPath,
      baseFile: basePath,
      purity: checkPurity(workSrc),
      isEntrypoint: isExecutableEntrypoint(targetPath, workSrc),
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
    changed = changed.filter((entry) => matchesFilter(entry.targetPath, opts.fileFilters) || matchesFilter(entry.basePath, opts.fileFilters));
  }

  if (changed.length === 0) {
    return {
      mode: "git",
      repoRoot,
      baseLabel: baseRef,
      targetLabel: targetRef,
      seed,
      runs,
      options: extractReportOpts({ ...opts, runs }),
      durationMs: Math.round(performance.now() - t0),
      files: [],
      summary: summarizeFiles([]),
    };
  }

  const allNames = new Set();
  const srcCache = new Map();
  for (const entry of changed) {
    const baseSrc = readFileAtRef(repoRoot, baseRef, entry.basePath);
    const workSrc =
      targetRef === "WORKTREE"
        ? fs.readFileSync(path.join(repoRoot, entry.targetPath), "utf8")
        : readFileAtRef(repoRoot, targetRef, entry.targetPath);
    srcCache.set(entry.targetPath, { baseSrc, workSrc, basePath: entry.basePath });
    for (const f of extractExportedFunctions(workSrc)) allNames.add(f.name);
    for (const f of extractExportedFunctions(baseSrc)) allNames.add(f.name);
  }
  const seedMap = mineTestSeeds(repoRoot, [...allNames]);

  const baseSnap = materializeGitRef(repoRoot, baseRef);
  const targetSnap = targetRef === "WORKTREE" ? null : materializeGitRef(repoRoot, targetRef);

  try {
    const fileResults = [];
    for (const entry of changed) {
      const { baseSrc, workSrc, basePath } = srcCache.get(entry.targetPath);
      const baseAbsPath = path.join(baseSnap.dir, basePath);
      const workAbsPath = targetSnap ? path.join(targetSnap.dir, entry.targetPath) : path.join(repoRoot, entry.targetPath);
      const res = await fuzzFilePair({
        relFile: entry.targetPath,
        baseFileLabel: basePath,
        baseAbsPath,
        workAbsPath,
        reportTargetAbsPath: path.join(repoRoot, entry.targetPath),
        baseCwd: baseSnap.dir,
        workCwd: targetSnap ? targetSnap.dir : repoRoot,
        baseSrc,
        workSrc,
        seedMap,
        seed,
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
      options: extractReportOpts({ ...opts, runs }),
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
