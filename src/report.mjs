import path from "node:path";
import { formatEncoded, formatJsLiteral, formatOutcome } from "./equiv.mjs";

export function formatArgList(encodedArgs) {
  if (!encodedArgs || encodedArgs.length === 0) return "()";
  if (encodedArgs.length === 1) return formatEncoded(encodedArgs[0]);
  return `(${encodedArgs.map((a) => formatEncoded(a)).join(", ")})`;
}

export function formatJsArgList(encodedArgs) {
  if (!encodedArgs || encodedArgs.length === 0) return "";
  return encodedArgs.map((a) => formatJsLiteral(a)).join(", ");
}

function buildReplayCommand(report, relFile, fnName) {
  const parts =
    report.mode === "compare"
      ? ["equiv-fuzz", "compare", JSON.stringify(report.baseLabel), JSON.stringify(report.targetLabel)]
      : ["equiv-fuzz", "--file", JSON.stringify(relFile)];
  parts.push("--fn", fnName, "--seed", String(report.seed));
  const o = report.options || {};
  if (o.runs && o.runs !== 1000) parts.push("--runs", String(o.runs));
  if (o.timeoutMs && o.timeoutMs !== 150) parts.push("--timeout", String(o.timeoutMs));
  if (report.mode !== "compare") {
    if (o.base && o.base !== "HEAD") parts.push("--base", o.base);
    if (o.target && o.target !== "WORKTREE") parts.push("--target", o.target);
  }
  if (o.floatEps > 0) parts.push("--float-eps", String(o.floatEps));
  if (o.ignoreNegZero) parts.push("--ignore-neg-zero");
  if (o.strictErrors) parts.push("--strict-errors");
  if (o.checkMutation === false) parts.push("--no-check-mutation");
  if (o.freezeNondet === false) parts.push("--no-freeze-time");
  if (o.allowImpure) parts.push("--allow-impure");
  if (o.includeTests) parts.push("--include-tests");
  return parts.join(" ");
}

const ASSERT_EQUIV_HELPER = `function __resolveExport(mod, name) {
  if (name === "default") return mod.default;
  if (typeof mod[name] === "function") return mod[name];
  if (mod.default && typeof mod.default === "object" && typeof mod.default[name] === "function") return mod.default[name];
  throw new Error(\`Exported function '\${name}' not found\`);
}

function __normVal(v, opts = {}, seen = new WeakMap(), idBox = { n: 1 }) {
  if (v === undefined) return { $t: "undef" };
  if (v === null) return { $t: "null" };
  if (typeof v === "number") {
    if (Number.isNaN(v)) return { $t: "num", v: "NaN" };
    if (Object.is(v, -0)) return { $t: "num", v: opts.ignoreNegZero ? 0 : "-0" };
    if (!Number.isFinite(v)) return { $t: "num", v: String(v) };
    return { $t: "num", v };
  }
  if (typeof v === "bigint") return { $t: "bigint", v: v.toString() };
  if (typeof v !== "object") return v;
  if (seen.has(v)) return { $t: "ref", id: seen.get(v) };
  seen.set(v, idBox.n++);
  if (v instanceof Date) return { $t: "date", v: Number.isNaN(v.getTime()) ? "NaN" : v.getTime() };
  if (v instanceof RegExp) return { $t: "regexp", s: v.source, f: v.flags, lastIndex: v.lastIndex };
  if (v instanceof ArrayBuffer) return { $t: "arraybuf", v: Array.from(new Uint8Array(v)) };
  if (ArrayBuffer.isView(v)) {
    const arr = v instanceof DataView
      ? Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength))
      : Array.from(v, (x) => (typeof x === "bigint" ? x.toString() : __normVal(x, opts)));
    return { $t: "typed", c: v.constructor?.name, v: arr };
  }
  if (v instanceof Set) return { $t: "set", v: Array.from(v, (x) => __normVal(x, opts, seen, idBox)) };
  if (v instanceof Map) return { $t: "map", e: Array.from(v.entries(), ([k, val]) => [__normVal(k, opts, seen, idBox), __normVal(val, opts, seen, idBox)]) };
  if (Array.isArray(v)) {
    const items = [];
    for (let i = 0; i < v.length; i++) items.push(i in v ? __normVal(v[i], opts, seen, idBox) : { $t: "hole" });
    return { $t: "arr", len: v.length, v: items };
  }
  const out = {};
  for (const k of Object.keys(v).sort()) out[k] = __normVal(v[k], opts, seen, idBox);
  return { $t: "obj", c: Object.getPrototypeOf(v) === null ? "null-proto" : v.constructor?.name || "Object", e: out };
}

function __assertEquiv(actual, expected, opts = {}) {
  if (opts.floatEps > 0 && typeof actual === "number" && typeof expected === "number" && Number.isFinite(actual) && Number.isFinite(expected)) {
    assert.ok(Math.abs(actual - expected) <= opts.floatEps, \`Expected \${actual} to be within \${opts.floatEps} of \${expected}\`);
    return;
  }
  assert.deepStrictEqual(__normVal(actual, opts), __normVal(expected, opts));
}`;

function buildTestBodyForFunction(modAlias, importPath, fnRes, opts = {}) {
  const argsJs = formatJsArgList(fnRes.minimalArgs);
  const awaitKw = fnRes.isAsync ? "await " : "";
  const asyncKw = fnRes.isAsync ? "async " : "";
  const cmpOptsJs = JSON.stringify({
    ignoreNegZero: Boolean(opts.ignoreNegZero),
    floatEps: opts.floatEps || 0,
  });

  // 1. Timeout regression -> isolate in a child process with a hard timeout so test runner never hangs
  if (fnRes.diffKind === "timeout-mismatch") {
    const guardMs = Math.max(250, (opts.timeoutMs || 150) * 3);
    const childCode = [
      `import * as m from ${JSON.stringify(importPath)};`,
      `const fn = ${JSON.stringify(fnRes.name)} === "default" ? m.default : (m[${JSON.stringify(fnRes.name)}] ?? m.default?.[${JSON.stringify(fnRes.name)}]);`,
      `await fn(${argsJs});`,
    ].join(" ");
    return [
      `test(${JSON.stringify(`${fnRes.name} completes without hanging`)}, () => {`,
      `  const child = spawnSync(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(childCode)}], {`,
      `    cwd: path.dirname(fileURLToPath(import.meta.url)),`,
      `    timeout: ${guardMs},`,
      `    encoding: "utf8",`,
      `    windowsHide: true,`,
      `  });`,
      `  assert.equal(child.error?.code === "ETIMEDOUT" || child.signal !== null, false, "Function hung and exceeded timeout");`,
      `  assert.equal(child.status, 0, child.stderr || "Child process exited non-zero");`,
      `});`,
    ].join("\n");
  }

  // 2. Argument mutation regression (works for both return path and throw path)
  if (fnRes.diffKind === "arg-mutation-mismatch" && fnRes.baseOut.argsAfter) {
    const expectedArgsJs = formatJsLiteral(fnRes.baseOut.argsAfter);
    const lines = [
      `test(${JSON.stringify(`${fnRes.name} preserves HEAD argument mutation behavior`)}, ${asyncKw}() => {`,
      `  const fn = __resolveExport(${modAlias}, ${JSON.stringify(fnRes.name)});`,
      `  const args = [${argsJs}];`,
    ];
    if (fnRes.baseOut.kind === "throw") {
      lines.push(`  try { ${awaitKw}fn(...args); } catch {}`);
    } else {
      lines.push(`  ${awaitKw}fn(...args);`);
    }
    lines.push(`  __assertEquiv(args, ${expectedArgsJs}, ${cmpOptsJs});`);
    lines.push(`});`);
    return lines.join("\n");
  }

  // 3. Expected return value
  if (fnRes.baseOut.kind === "return") {
    const expectedJs = formatJsLiteral(fnRes.baseOut.value);
    return [
      `test(${JSON.stringify(`${fnRes.name} preserves HEAD behavior`)}, ${asyncKw}() => {`,
      `  const fn = __resolveExport(${modAlias}, ${JSON.stringify(fnRes.name)});`,
      `  const actual = ${awaitKw}fn(${argsJs});`,
      `  __assertEquiv(actual, ${expectedJs}, ${cmpOptsJs});`,
      `});`,
    ].join("\n");
  }

  // 4. Expected throw (checks both error.name, constructor.name, and message when strictErrors)
  if (fnRes.baseOut.kind === "throw") {
    const errName = fnRes.baseOut.error?.name || "Error";
    const errCtor = fnRes.baseOut.error?.ctor || errName;
    const errMsg = fnRes.baseOut.error?.message ?? "";
    const strict = Boolean(opts.strictErrors || fnRes.diffKind === "error-message-mismatch");
    const validator = strict
      ? `(err) => err?.name === ${JSON.stringify(errName)} && (err?.constructor?.name || err?.name) === ${JSON.stringify(errCtor)} && String(err?.message ?? "") === ${JSON.stringify(errMsg)}`
      : `(err) => err?.name === ${JSON.stringify(errName)} && (err?.constructor?.name || err?.name) === ${JSON.stringify(errCtor)}`;
    if (fnRes.isAsync) {
      return [
        `test(${JSON.stringify(`${fnRes.name} preserves HEAD error behavior`)}, async () => {`,
        `  const fn = __resolveExport(${modAlias}, ${JSON.stringify(fnRes.name)});`,
        `  await assert.rejects(async () => fn(${argsJs}), ${validator});`,
        `});`,
      ].join("\n");
    }
    return [
      `test(${JSON.stringify(`${fnRes.name} preserves HEAD error behavior`)}, () => {`,
      `  const fn = __resolveExport(${modAlias}, ${JSON.stringify(fnRes.name)});`,
      `  assert.throws(() => fn(${argsJs}), ${validator});`,
      `});`,
    ].join("\n");
  }

  return `// Investigate divergence for ${fnRes.name}(${argsJs})`;
}

export function buildRegressionSnippet(relFile, fnRes, importOverride = null, opts = {}) {
  const rawImport = importOverride || (relFile.startsWith(".") ? relFile : `./${relFile.replace(/\\/g, "/")}`);
  const importPath = rawImport.replace(/\\/g, "/");
  const modAlias = "__mod";
  const body = buildTestBodyForFunction(modAlias, importPath, fnRes, opts);
  if (fnRes.diffKind === "timeout-mismatch") return body;
  return `import * as ${modAlias} from ${JSON.stringify(importPath)};\n${body}`;
}

export function buildFullTestFile(report, outFilePath = null) {
  const outDir = outFilePath ? path.dirname(path.resolve(outFilePath)) : null;
  const hasTimeout = report.files.some((f) => (f.functions || []).some((fn) => fn.status === "divergent" && fn.diffKind === "timeout-mismatch"));
  const hasNonTimeout = report.files.some((f) => (f.functions || []).some((fn) => fn.status === "divergent" && fn.diffKind !== "timeout-mismatch"));

  const headerLines = [
    `import test from "node:test";`,
    `import assert from "node:assert/strict";`,
  ];
  if (hasTimeout) {
    headerLines.push(`import { spawnSync } from "node:child_process";`);
    headerLines.push(`import path from "node:path";`);
    headerLines.push(`import { fileURLToPath } from "node:url";`);
  }
  headerLines.push(``, `// Generated by @malsa-dev/equiv-fuzz (seed=${report.seed})`, ``);

  const importLines = [];
  const testBlocks = [];
  const modAliasByImport = new Map();
  let modCounter = 0;

  for (const fileRes of report.files) {
    const divergentFns = (fileRes.functions || []).filter((fn) => fn.status === "divergent");
    if (divergentFns.length === 0) continue;

    let targetAbs = fileRes.targetAbsPath || null;
    if (!targetAbs && report.repoRoot) {
      targetAbs = path.resolve(report.repoRoot, fileRes.file);
    }
    let importPath;
    if (outDir && targetAbs) {
      let rel = path.relative(outDir, targetAbs).replace(/\\/g, "/");
      if (!rel.startsWith(".")) rel = `./${rel}`;
      importPath = rel;
    } else {
      importPath = fileRes.file.startsWith(".") ? fileRes.file.replace(/\\/g, "/") : `./${fileRes.file.replace(/\\/g, "/")}`;
    }

    const needsStaticImport = divergentFns.some((fn) => fn.diffKind !== "timeout-mismatch");
    let alias = modAliasByImport.get(importPath);
    if (!alias && needsStaticImport) {
      alias = `__mod${modCounter++}`;
      modAliasByImport.set(importPath, alias);
      importLines.push(`import * as ${alias} from ${JSON.stringify(importPath)};`);
    }

    for (const fnRes of divergentFns) {
      testBlocks.push(buildTestBodyForFunction(alias || "__mod0", importPath, fnRes, report.options || {}));
      testBlocks.push("");
    }
  }

  const sections = [...headerLines];
  if (importLines.length > 0) sections.push(...importLines, "");
  if (hasNonTimeout) sections.push(ASSERT_EQUIV_HELPER, "");
  sections.push(...testBlocks);
  return sections.join("\n");
}

export function formatTerminalReport(report, opts = {}) {
  const lines = [];
  const header =
    report.mode === "compare"
      ? `equiv-fuzz compare  ${path.basename(report.baseLabel)} -> ${path.basename(report.targetLabel)}  (seed=${report.seed}, runs=${report.runs})`
      : `equiv-fuzz  ${report.baseLabel} -> ${report.targetLabel}  (seed=${report.seed}, runs=${report.runs})`;
  lines.push(header);
  lines.push("-".repeat(Math.min(92, Math.max(48, header.length))));

  if (report.files.length === 0) {
    lines.push("No modified JS/TS files found to fuzz.");
    return lines.join("\n");
  }

  for (const f of report.files) {
    const fileLabel = f.baseFile && f.baseFile !== f.file ? `${f.baseFile} -> ${f.file}` : f.file;
    lines.push(`\nFile: ${fileLabel}`);
    if (f.error) {
      lines.push(`  [ERR ] ${f.error}`);
      continue;
    }
    if (f.skippedReason) {
      lines.push(`  [SKIP] ${f.skippedReason}`);
      continue;
    }
    if (f.functions.length === 0) {
      lines.push("  [SKIP] No common exported functions found in both versions.");
      continue;
    }

    for (const fn of f.functions) {
      if (fn.status === "equivalent") {
        const seedNote = fn.seedsUsed > 0 ? `, ${fn.seedsUsed} test seeds` : "";
        lines.push(`  [EQUIV] ${fn.displayName}()  ${fn.executed}/${report.runs} runs matched${seedNote} (${fn.durationMs}ms)`);
      } else if (fn.status === "skipped_impure" || fn.status === "skipped_unsupported") {
        lines.push(`  [SKIP ] ${fn.displayName}()  ${fn.reason} (${fn.durationMs}ms)`);
      } else if (fn.status === "error") {
        lines.push(`  [ERR  ] ${fn.displayName}()  ${fn.error}`);
      } else if (fn.status === "divergent") {
        lines.push(
          `  [DIFF ] ${fn.displayName}()  ${fn.diffKind} on run #${fn.executed} (${fn.durationMs}ms, shrunk in ${fn.shrinkSteps} steps)`
        );
        lines.push(`          Reason        : ${fn.summary}`);
        lines.push(`          Minimal input : ${formatArgList(fn.minimalArgs)}`);
        lines.push(`          ${report.baseLabel.padEnd(13)} : ${formatOutcome(fn.baseOut)}`);
        lines.push(`          ${report.targetLabel.padEnd(13)} : ${formatOutcome(fn.workOut)}`);
        if (fn.diffKind === "arg-mutation-mismatch") {
          lines.push(`          Args (BASE)   : ${formatEncoded(fn.baseOut.argsAfter)}`);
          lines.push(`          Args (WORK)   : ${formatEncoded(fn.workOut.argsAfter)}`);
        }
        lines.push(`          Replay        : ${buildReplayCommand(report, f.file, fn.name)}`);
        if (opts.emitTest !== false) {
          const snippet = buildRegressionSnippet(f.file, fn, null, report.options || {})
            .split("\n")
            .map((l) => `            ${l}`)
            .join("\n");
          lines.push(`          Regression    :\n${snippet}`);
        }
      }
    }
  }

  const s = report.summary;
  lines.push("");
  lines.push(
    `Summary: ${s.equivalent} equivalent, ${s.divergent} divergent, ${s.skipped} skipped, ${s.errors} errors (${report.durationMs}ms total)`
  );
  return lines.join("\n");
}
