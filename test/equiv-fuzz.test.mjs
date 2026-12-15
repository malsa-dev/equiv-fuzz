import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkPurity, extractExportedFunctions, mineTestSeeds, parseTypeAnnotation } from "../src/analyze.mjs";
import { compareOutcomes, decodeValue, encodeValue, equalEncoded, formatEncoded, formatJsLiteral } from "../src/equiv.mjs";
import { buildFuzzPlan } from "../src/generator.mjs";
import { compareFiles, discoverTargets, runGitEquivFuzz } from "../src/index.mjs";
import { createRng, normalizeSeed } from "../src/prng.mjs";
import { shrinkCounterexample } from "../src/shrink.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const BIN_PATH = path.join(REPO_ROOT, "bin", "equiv-fuzz.mjs");

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "equiv-fuzz-test-"));
  const finish = () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  };
  try {
    const res = fn(dir);
    if (res && typeof res.then === "function") {
      return res.finally(finish);
    }
    finish();
    return res;
  } catch (err) {
    finish();
    throw err;
  }
}

function initGitRepo(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  const run = (args) =>
    execFileSync("git", args, {
      cwd: dir,
      stdio: "pipe",
      windowsHide: true,
    });
  run(["init", "-b", "main"]);
  run(["config", "user.name", "Equiv Fuzz Test"]);
  run(["config", "user.email", "test@malsa-dev.local"]);
  run(["add", "-A"]);
  run(["commit", "-m", "initial"]);
}

// ---------- 1. PRNG tests ----------

test("prng produces deterministic sequence for identical seeds", () => {
  const a = createRng(42);
  const b = createRng("42");
  const seqA = Array.from({ length: 10 }, () => a.next());
  const seqB = Array.from({ length: 10 }, () => b.next());
  assert.deepStrictEqual(seqA, seqB);
  assert.equal(normalizeSeed("0x2a"), 42);
  assert.ok(normalizeSeed("hello-world") > 0);
});

// ---------- 2. Lossless encoding & equivalence tests ----------

test("equiv preserves -0, NaN, Infinity, BigInt, Date, RegExp, Map, Set, TypedArray, and cycles", () => {
  assert.equal(equalEncoded(encodeValue(-0), encodeValue(0)), false);
  assert.equal(equalEncoded(encodeValue(-0), encodeValue(0), { ignoreNegZero: true }), true);
  assert.equal(equalEncoded(encodeValue(Number.NaN), encodeValue(Number.NaN)), true);
  assert.equal(equalEncoded(encodeValue(Infinity), encodeValue(-Infinity)), false);
  assert.equal(equalEncoded(encodeValue(123n), encodeValue(123n)), true);
  assert.equal(equalEncoded(encodeValue(new Date(NaN)), encodeValue(new Date(NaN))), true);
  assert.equal(equalEncoded(encodeValue(/abc/gi), encodeValue(/abc/gi)), true);
  assert.equal(equalEncoded(encodeValue(new Uint8Array([1, 2, 3])), encodeValue(new Uint8Array([1, 2, 3]))), true);
  assert.equal(equalEncoded(encodeValue(new Map([["a", 1]])), encodeValue(new Map([["a", 1]]))), true);
  assert.equal(equalEncoded(encodeValue(new Set([1, 2])), encodeValue(new Set([1, 2]))), true);

  // Round-trip decode preserves -0 and NaN
  assert.ok(Object.is(decodeValue(encodeValue(-0)), -0));
  assert.ok(Number.isNaN(decodeValue(encodeValue(Number.NaN))));

  // Circular reference safety
  const c1 = { name: "loop" };
  c1.self = c1;
  const c2 = { name: "loop" };
  c2.self = c2;
  assert.equal(equalEncoded(encodeValue(c1), encodeValue(c2)), true);
  assert.match(formatEncoded(encodeValue(c1)), /Circular/);

  // Float epsilon tolerance
  assert.equal(equalEncoded(encodeValue(0.1 + 0.2), encodeValue(0.3)), false);
  assert.equal(equalEncoded(encodeValue(0.1 + 0.2), encodeValue(0.3), { floatEps: 1e-12 }), true);
});

test("compareOutcomes distinguishes return-vs-throw, error types, strict error messages, and arg mutation", () => {
  const ret = { kind: "return", value: encodeValue([5]) };
  const thrType = { kind: "throw", error: { name: "TypeError", message: "bad input" } };
  const thrType2 = { kind: "throw", error: { name: "TypeError", message: "invalid input" } };
  const thrRange = { kind: "throw", error: { name: "RangeError", message: "bad input" } };

  assert.equal(compareOutcomes(ret, thrType).diffKind, "return-vs-throw");
  assert.equal(compareOutcomes(thrType, thrRange).diffKind, "error-type-mismatch");
  assert.equal(compareOutcomes(thrType, thrType2).equivalent, true);
  assert.equal(compareOutcomes(thrType, thrType2, { strictErrors: true }).diffKind, "error-message-mismatch");

  const mutBase = { kind: "return", value: encodeValue([1, 2]), argsAfter: encodeValue([[2, 1]]) };
  const mutWork = { kind: "return", value: encodeValue([1, 2]), argsAfter: encodeValue([[1, 2]]) };
  assert.equal(compareOutcomes(mutBase, mutWork).diffKind, "arg-mutation-mismatch");
  assert.equal(compareOutcomes(mutBase, mutWork, { checkMutation: false }).equivalent, true);
  assert.equal(formatJsLiteral(encodeValue(-0)), "-0");
});

// ---------- 3. Static analyzer, type parser, purity & seed mining ----------

test("analyze extracts ESM, TS, arrow, default, re-exported, and CJS functions with param types", () => {
  const src = `
    /**
     * @param {string} raw
     * @param {number} [limit]
     */
    export function parseRange(raw, limit = 10) { return [raw, limit]; }
    export const sumAll = (nums: number[], opts?: { abs?: boolean }): number => 0;
    export async function fetchLater(id: string | null) { return id; }
    export default function mainCalc(x: number) { return x * 2; }
    function helper(a: string[]) { return a.length; }
    export { helper as countItems };
  `;
  const fns = extractExportedFunctions(src);
  const byName = new Map(fns.map((f) => [f.name, f]));

  assert.equal(byName.get("parseRange").params[0].type.kind, "string");
  assert.equal(byName.get("parseRange").params[1].type.kind, "number");
  assert.equal(byName.get("parseRange").params[1].optional, true);

  assert.equal(byName.get("sumAll").params[0].type.kind, "array");
  assert.equal(byName.get("sumAll").params[0].type.element.kind, "number");
  assert.equal(byName.get("sumAll").params[1].type.kind, "object");
  assert.equal(byName.get("sumAll").params[1].type.shape.abs.kind, "boolean");

  assert.equal(byName.get("fetchLater").isAsync, true);
  assert.equal(byName.get("fetchLater").params[0].type.nullable, true);
  assert.equal(byName.get("default").params[0].type.kind, "number");
  assert.equal(byName.get("countItems").params[0].type.kind, "array");

  assert.equal(parseTypeAnnotation("'a' | 'b' | null").nullable, true);
});

test("checkPurity ignores comments/strings and flags real impure APIs", () => {
  const safeSrc = `
    // Never calls fetch() or fs.writeFileSync()
    export function clean(s) { return "fetch(" + s; }
  `;
  assert.equal(checkPurity(safeSrc).impure, false);

  const riskySrc = `
    import fs from "node:fs";
    export function nuke(p) { fs.writeFileSync(p, "x"); }
  `;
  assert.equal(checkPurity(riskySrc).impure, true);
});

test("mineTestSeeds extracts literal call arguments from test files without eval", async () => {
  await withTempDir((dir) => {
    fs.writeFileSync(
      path.join(dir, "parser.test.mjs"),
      `
        parseRange("1-5");
        parseRange("10-20", { inclusive: true });
        parseRange(dynamicVar); // ignored
      `,
      "utf8"
    );
    const map = mineTestSeeds(dir, ["parseRange"]);
    assert.deepStrictEqual(map.get("parseRange"), [
      ["1-5"],
      ["10-20", { inclusive: true }],
    ]);
  });
});

// ---------- 4. Generator & Shrinker ----------

test("buildFuzzPlan prioritizes mined seeds and produces deterministic encoded inputs", () => {
  const fnMeta = { name: "parseRange", params: [{ name: "range", optional: false, rest: false, type: { kind: "string", hint: "range" } }] };
  const p1 = buildFuzzPlan(fnMeta, [["1-5"]], 120, createRng(777));
  const p2 = buildFuzzPlan(fnMeta, [["1-5"]], 120, createRng(777));
  assert.deepStrictEqual(p1, p2);
  assert.equal(p1[0][0].v, "1-5");
  assert.equal(p1.length, 120);
});

test("shrinkCounterexample reduces a large failing string down to minimal witness", async () => {
  const initial = [encodeValue("000010-000010")];
  const predicate = async (cand) => {
    const s = cand[0]?.$t === "str" ? cand[0].v : "";
    const m = /^(\d+)-(\d+)$/.exec(s);
    const differs = Boolean(m && Number(m[1]) === Number(m[2]));
    return differs ? { differs: true, baseOut: { kind: "return", value: encodeValue([Number(m[1])]) }, workOut: { kind: "return", value: encodeValue([]) }, cmp: { diffKind: "value-mismatch", summary: "diff" } } : { differs: false };
  };
  const initDiff = await predicate(initial);
  const res = await shrinkCounterexample(initial, initDiff, predicate, 80);
  assert.ok(res.args[0].v.length <= 3, `Expected minimal witness like "0-0" or "1-1", got ${JSON.stringify(res.args[0].v)}`);
  assert.ok(res.shrinkSteps > 0);
});

// ---------- 5. E2E Differential Fuzzing Scenarios ----------

test("E2E: equivalent refactor passes 100% (1000/1000)", async () => {
  await withTempDir(async (dir) => {
    const before = path.join(dir, "before.mjs");
    const after = path.join(dir, "after.mjs");
    fs.writeFileSync(
      before,
      `export function parseRange(str) {
        if (typeof str !== "string") return [];
        const m = /^\\s*(-?\\d+)\\s*-\\s*(-?\\d+)\\s*$/.exec(str);
        if (!m) return [];
        const a = Number(m[1]), b = Number(m[2]);
        if (a > b || b - a > 200) return [];
        const out = [];
        for (let i = a; i <= b; i++) out.push(i);
        return out;
      }`,
      "utf8"
    );
    fs.writeFileSync(
      after,
      `export function parseRange(str) {
        if (typeof str !== "string") return [];
        const match = str.trim().match(/^(-?\\d+)\\s*-\\s*(-?\\d+)$/);
        if (!match) return [];
        const start = +match[1], end = +match[2];
        if (start > end || end - start > 200) return [];
        return Array.from({ length: end - start + 1 }, (_, k) => start + k);
      }`,
      "utf8"
    );

    const report = await compareFiles(before, after, { runs: 400, seed: 101 });
    assert.equal(report.summary.equivalent, 1);
    assert.equal(report.summary.divergent, 0);
    assert.equal(report.files[0].functions[0].executed, 400);
  });
});

test("E2E: catches silent off-by-one breaking refactor (parseRange('5-5') => [5] vs []) and shrinks it", async () => {
  await withTempDir(async (dir) => {
    const before = path.join(dir, "before.mjs");
    const after = path.join(dir, "after.mjs");
    fs.writeFileSync(
      before,
      `export function parseRange(str) {
        if (typeof str !== "string") return [];
        const m = /^\\s*(-?\\d+)-(-?\\d+)\\s*$/.exec(str);
        if (!m) return [];
        const a = Number(m[1]), b = Number(m[2]);
        if (a > b || b - a > 100) return [];
        const out = [];
        for (let i = a; i <= b; i++) out.push(i);
        return out;
      }`,
      "utf8"
    );
    // Subtle AI refactor bug: changed `a > b` to `a >= b`!
    fs.writeFileSync(
      after,
      `export function parseRange(str) {
        if (typeof str !== "string") return [];
        const m = /^\\s*(-?\\d+)-(-?\\d+)\\s*$/.exec(str);
        if (!m) return [];
        const a = Number(m[1]), b = Number(m[2]);
        if (a >= b || b - a > 100) return [];
        return Array.from({ length: b - a + 1 }, (_, k) => a + k);
      }`,
      "utf8"
    );

    const report = await compareFiles(before, after, { runs: 400, seed: 202 });
    assert.equal(report.summary.divergent, 1);
    const fn = report.files[0].functions[0];
    assert.equal(fn.diffKind, "value-mismatch");
    assert.match(fn.minimalArgs[0].v, /^(-?\d+)-\1$/);
    assert.equal(fn.baseOut.value.len, 1);
    assert.equal(fn.workOut.value.len, 0);
  });
});

test("E2E: catches -0 preservation bug, return-vs-throw, error type change, and in-place mutation", async () => {
  await withTempDir(async (dir) => {
    const before = path.join(dir, "before.mjs");
    const after = path.join(dir, "after.mjs");
    fs.writeFileSync(
      before,
      `
      export function negZeroSafe(x) { return typeof x === "number" ? x : 0; }
      export function safeLen(s) { return typeof s === "string" ? s.length : 0; }
      export function sortCopy(arr) { return Array.isArray(arr) ? [...arr].sort((a, b) => a - b) : []; }
      `,
      "utf8"
    );
    fs.writeFileSync(
      after,
      `
      export function negZeroSafe(x) { return typeof x === "number" ? x + 0 : 0; } // turns -0 into +0!
      export function safeLen(s) { if (s === "") throw new TypeError("empty"); return typeof s === "string" ? s.length : 0; }
      export function sortCopy(arr) { return Array.isArray(arr) ? arr.sort((a, b) => a - b) : []; } // mutates input!
      `,
      "utf8"
    );

    const report = await compareFiles(before, after, { runs: 250, seed: 303 });
    const byName = new Map(report.files[0].functions.map((f) => [f.name, f]));

    assert.equal(byName.get("negZeroSafe").status, "divergent");
    assert.equal(byName.get("negZeroSafe").minimalArgs[0].v, "-0");

    assert.equal(byName.get("safeLen").status, "divergent");
    assert.equal(byName.get("safeLen").diffKind, "return-vs-throw");
    assert.equal(byName.get("safeLen").minimalArgs[0].v, "");

    assert.equal(byName.get("sortCopy").status, "divergent");
    assert.equal(byName.get("sortCopy").diffKind, "arg-mutation-mismatch");
  });
});

test("E2E: catches infinite loop regression via worker timeout without hanging parent", async () => {
  await withTempDir(async (dir) => {
    const before = path.join(dir, "before.mjs");
    const after = path.join(dir, "after.mjs");
    fs.writeFileSync(
      before,
      `export function countDown(n) {
        if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return 0;
        return Math.min(Math.floor(n), 100);
      }`,
      "utf8"
    );
    fs.writeFileSync(
      after,
      `export function countDown(n) {
        if (typeof n !== "number" || !Number.isFinite(n)) return 0;
        let x = Math.floor(n);
        let c = 0;
        while (x !== 0) { x--; c++; if (c > 1e12) break; } // infinite loop on x < 0!
        return Math.min(c, 100);
      }`,
      "utf8"
    );

    const report = await compareFiles(before, after, { runs: 100, seed: 404, timeoutMs: 80 });
    assert.equal(report.summary.divergent, 1);
    const fn = report.files[0].functions[0];
    assert.equal(fn.diffKind, "timeout-mismatch");
    assert.equal(fn.workOut.kind, "timeout");
  });
});

test("E2E: supports async functions, CJS modules, and native TypeScript (.ts)", async () => {
  await withTempDir(async (dir) => {
    // Async + TypeScript
    const tsBefore = path.join(dir, "slug.before.ts");
    const tsAfter = path.join(dir, "slug.after.ts");
    fs.writeFileSync(
      tsBefore,
      `export async function toSlug(input: string): Promise<string> {
        return String(input ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      }`,
      "utf8"
    );
    fs.writeFileSync(
      tsAfter,
      `export async function toSlug(input: string): Promise<string> {
        // Bug: forgot trailing '-' strip!
        return String(input ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-/, "");
      }`,
      "utf8"
    );
    const tsReport = await compareFiles(tsBefore, tsAfter, { runs: 250, seed: 505 });
    assert.equal(tsReport.summary.divergent, 1);
    assert.equal(tsReport.files[0].functions[0].isAsync, true);

    // CommonJS
    const cjsBefore = path.join(dir, "math.before.cjs");
    const cjsAfter = path.join(dir, "math.after.cjs");
    fs.writeFileSync(cjsBefore, `function doubleIt(n) { return typeof n === "number" ? n * 2 : 0; }\nmodule.exports = { doubleIt };`, "utf8");
    fs.writeFileSync(cjsAfter, `function doubleIt(n) { return typeof n === "number" ? n + n : 0; }\nmodule.exports = { doubleIt };`, "utf8");
    const cjsReport = await compareFiles(cjsBefore, cjsAfter, { runs: 150, seed: 606 });
    assert.equal(cjsReport.summary.equivalent, 1);
  });
});

test("E2E: runtime I/O guards block impure fs writes & fetch while pure sibling functions still fuzz", async () => {
  await withTempDir(async (dir) => {
    const marker = path.join(dir, "MUST_NOT_EXIST.txt");
    const before = path.join(dir, "mixed.before.mjs");
    const after = path.join(dir, "mixed.after.mjs");
    const body = `
      import fs from "node:fs";
      export function pureAdd(a, b) { return (Number(a) || 0) + (Number(b) || 0); }
      export function writeSecret(x) { fs.writeFileSync(${JSON.stringify(marker)}, String(x)); return true; }
      export async function callNet(u) { return await fetch("https://example.invalid/" + String(u)); }
    `;
    fs.writeFileSync(before, body, "utf8");
    fs.writeFileSync(after, body, "utf8");

    const report = await compareFiles(before, after, { runs: 60, seed: 707 });
    const byName = new Map(report.files[0].functions.map((f) => [f.name, f]));

    assert.equal(fs.existsSync(marker), false, "Runtime I/O guard must prevent actual disk writes");
    assert.equal(byName.get("pureAdd").status, "equivalent");
    assert.equal(byName.get("writeSecret").status, "skipped_impure");
    assert.equal(byName.get("callNet").status, "skipped_impure");
  });
});

test("E2E: deterministic Date.now and Math.random freezing avoids false positives", async () => {
  await withTempDir(async (dir) => {
    const before = path.join(dir, "time.before.mjs");
    const after = path.join(dir, "time.after.mjs");
    fs.writeFileSync(before, `export function stamp(x) { return { x, t: Date.now(), r: Math.random() }; }`, "utf8");
    fs.writeFileSync(after, `export function stamp(x) { const t = Date.now(); const r = Math.random(); return { x, t, r }; }`, "utf8");

    const report = await compareFiles(before, after, { runs: 100, seed: 808 });
    assert.equal(report.summary.equivalent, 1);
    assert.equal(report.summary.divergent, 0);
  });
});

test("E2E Git repo: resolves relative imports across HEAD snapshot, mines test seeds, writes runnable regression test, and cleans up safely", async () => {
  await withTempDir(async (dir) => {
    // Also create a fake node_modules file to ensure junction cleanup never deletes real node_modules
    fs.mkdirSync(path.join(dir, "node_modules", "sentinel-pkg"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules", "sentinel-pkg", "index.js"), "module.exports = 1;", "utf8");

    initGitRepo(dir, {
      ".gitignore": "node_modules/\n",
      "package.json": JSON.stringify({ name: "demo", type: "module" }),
      "src/helper.mjs": `export function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }\n`,
      "src/range.mjs": `
        import { clamp } from "./helper.mjs";
        export function parseRange(raw) {
          if (typeof raw !== "string") return [];
          const m = /^\\s*(\\d+)-(\\d+)\\s*$/.exec(raw);
          if (!m) return [];
          const a = clamp(Number(m[1]), 0, 50);
          const b = clamp(Number(m[2]), 0, 50);
          if (a > b) return [];
          const out = [];
          for (let i = a; i <= b; i++) out.push(i);
          return out;
        }
      `,
      "test/range.test.mjs": `
        import assert from "node:assert/strict";
        import { parseRange } from "../src/range.mjs";
        assert.deepStrictEqual(parseRange("1-5"), [1, 2, 3, 4, 5]);
      `,
    });

    // Introduce subtle AI refactor regression in working tree (a >= b instead of a > b)
    fs.writeFileSync(
      path.join(dir, "src/range.mjs"),
      `
        import { clamp } from "./helper.mjs";
        export function parseRange(raw) {
          if (typeof raw !== "string") return [];
          const m = /^\\s*(\\d+)-(\\d+)\\s*$/.exec(raw);
          if (!m) return [];
          const a = clamp(Number(m[1]), 0, 50);
          const b = clamp(Number(m[2]), 0, 50);
          if (a >= b) return [];
          return Array.from({ length: b - a + 1 }, (_, i) => a + i);
        }
      `,
      "utf8"
    );

    // 1. discoverTargets
    const disc = await discoverTargets({ cwd: dir });
    assert.equal(disc.files.length, 1);
    assert.equal(disc.files[0].file, "src/range.mjs");
    assert.equal(disc.files[0].functions[0].minedSeeds, 1);

    // 2. runGitEquivFuzz
    const rep = await runGitEquivFuzz({ cwd: dir, runs: 300, seed: 909 });
    assert.equal(rep.summary.divergent, 1);
    assert.equal(rep.files[0].functions[0].diffKind, "value-mismatch");

    // 3. CLI --json + --write-test + exit code 1
    const genTestPath = path.join(dir, "generated-regression.test.mjs");
    const cli = spawnSync(
      process.execPath,
      [BIN_PATH, "--runs", "300", "--seed", "909", "--write-test", genTestPath, "--json"],
      { cwd: dir, encoding: "utf8", windowsHide: true }
    );
    assert.equal(cli.status, 1);
    const parsed = JSON.parse(cli.stdout);
    assert.equal(parsed.summary.divergent, 1);
    assert.equal(fs.existsSync(genTestPath), true);

    // Generated regression test must fail against the buggy working tree!
    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_TEST_CONTEXT;
    const testRunWork = spawnSync(process.execPath, ["--test", genTestPath], {
      cwd: dir,
      env: cleanEnv,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(
      testRunWork.status,
      1,
      `Generated regression test should catch the broken refactor (status=${testRunWork.status})\nSTDOUT:\n${testRunWork.stdout}\nSTDERR:\n${testRunWork.stderr}`
    );

    // Also verify --write-test inside a nested directory computes relative import path correctly
    const nestedTestPath = path.join(dir, "test", "generated", "reg.test.mjs");
    const cliNested = spawnSync(
      process.execPath,
      [BIN_PATH, "--runs", "300", "--seed", "909", "--write-test", nestedTestPath, "--no-fail-on-diff"],
      { cwd: dir, env: cleanEnv, encoding: "utf8", windowsHide: true }
    );
    assert.equal(cliNested.status, 0, "--no-fail-on-diff must exit 0");
    assert.match(fs.readFileSync(nestedTestPath, "utf8"), /\.\.\/\.\.\/src\/range\.mjs/);
    const nestedRun = spawnSync(process.execPath, ["--test", nestedTestPath], {
      cwd: dir,
      env: cleanEnv,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(nestedRun.status, 1, "Nested generated regression test should also run and catch the bug");

    // Verify real node_modules sentinel is completely intact
    assert.equal(fs.existsSync(path.join(dir, "node_modules", "sentinel-pkg", "index.js")), true);
  });
});

test("E2E Git commit-to-commit (--base HEAD~1 --target HEAD) and bin/ entrypoint skip", async () => {
  await withTempDir(async (dir) => {
    initGitRepo(dir, {
      "package.json": JSON.stringify({ name: "c2c", type: "module" }),
      "bin/cli.mjs": `#!/usr/bin/env node\nexport function runCli() { return 1; }\n`,
      "src/calc.mjs": `export function avg(a, b) { return (Number(a) + Number(b)) / 2; }\n`,
    });
    fs.writeFileSync(path.join(dir, "bin/cli.mjs"), `#!/usr/bin/env node\nexport function runCli() { return 2; }\n`, "utf8");
    fs.writeFileSync(path.join(dir, "src/calc.mjs"), `export function avg(a, b) { return Number(a) * 0.5 + Number(b) * 0.5; }\n`, "utf8");
    execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "pipe", windowsHide: true });
    execFileSync("git", ["commit", "-m", "refactor"], { cwd: dir, stdio: "pipe", windowsHide: true });

    const rep = await runGitEquivFuzz({ cwd: dir, base: "HEAD~1", target: "HEAD", runs: 150, seed: 55, floatEps: 1e-9 });
    const byFile = new Map(rep.files.map((f) => [f.file, f]));
    assert.ok(byFile.get("bin/cli.mjs").skippedReason, "bin/ entrypoint should be skipped by default");
    assert.equal(byFile.get("src/calc.mjs").functions[0].status, "equivalent");
  });
});

test("CLI --ignore-neg-zero, --strict-errors, list --json, and deterministic --seed replay", async () => {
  await withTempDir(async (dir) => {
    const a = path.join(dir, "a.mjs");
    const b = path.join(dir, "b.mjs");
    fs.writeFileSync(
      a,
      `
      export function keepZero(x) { return typeof x === "number" ? x : 0; }
      export function checkPositive(x) { if (typeof x === "number" && x < 0) throw new RangeError("must be >= 0"); return x; }
      `,
      "utf8"
    );
    fs.writeFileSync(
      b,
      `
      export function keepZero(x) { return typeof x === "number" ? x + 0 : 0; }
      export function checkPositive(x) { if (typeof x === "number" && x < 0) throw new RangeError("negative not allowed"); return x; }
      `,
      "utf8"
    );

    const r1 = await compareFiles(a, b, { runs: 120, seed: 42, ignoreNegZero: true, strictErrors: false });
    assert.equal(r1.summary.equivalent, 2);
    assert.equal(r1.summary.divergent, 0);

    const r2 = await compareFiles(a, b, { runs: 120, seed: 42, ignoreNegZero: true, strictErrors: true });
    assert.equal(r2.summary.divergent, 1);
    assert.equal(r2.files[0].functions.find((f) => f.name === "checkPositive").diffKind, "error-message-mismatch");

    const r3 = await compareFiles(a, b, { runs: 120, seed: 42, ignoreNegZero: true, strictErrors: true });
    assert.deepStrictEqual(r2.files[0].functions[1].minimalArgs, r3.files[0].functions[1].minimalArgs);
  });
});

test("CLI doctor, --help, --version, and error exit codes work cleanly", () => {
  const v = spawnSync(process.execPath, [BIN_PATH, "--version"], { encoding: "utf8", windowsHide: true });
  assert.equal(v.status, 0);
  assert.match(v.stdout.trim(), /^\d+\.\d+\.\d+$/);

  const d = spawnSync(process.execPath, [BIN_PATH, "doctor", "--json"], { cwd: REPO_ROOT, encoding: "utf8", windowsHide: true });
  assert.equal(d.status, 0);
  const info = JSON.parse(d.stdout);
  assert.equal(info.nativeTypeScript, true);

  const bad = spawnSync(process.execPath, [BIN_PATH, "--does-not-exist"], { encoding: "utf8", windowsHide: true });
  assert.equal(bad.status, 2);
});
