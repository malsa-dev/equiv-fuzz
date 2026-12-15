#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getGitInfo } from "../src/git.mjs";
import {
  buildFullTestFile,
  compareFiles,
  discoverTargets,
  formatTerminalReport,
  runGitEquivFuzz,
} from "../src/index.mjs";
import { supportsNativeTypeScript } from "../src/runner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));

function printHelp() {
  console.log(`@malsa-dev/equiv-fuzz v${pkg.version}
Zero-config differential refactor fuzzer using git HEAD as a free equivalence oracle.

Usage:
  equiv-fuzz [run] [options]
  equiv-fuzz list [options]
  equiv-fuzz compare <beforeFile> <afterFile> [options]
  equiv-fuzz doctor

Options:
  --base <ref>         Base git ref to compare against (default: HEAD)
  --target <ref>       Target git ref or WORKTREE (default: WORKTREE)
  --file <pattern>     Filter to matching file path/glob (repeatable)
  --fn <name>          Filter to matching exported function name (repeatable)
  --runs <n>           Fuzz iterations per function (default: 1000)
  --seed <n|str>       Deterministic PRNG seed for exact replay
  --timeout <ms>       Per-call timeout in ms to catch infinite loops (default: 150)
  --float-eps <n>      Numeric tolerance for floating-point equality (default: 0)
  --ignore-neg-zero    Treat -0 and +0 as equal
  --strict-errors      Compare error messages in addition to error names
  --no-check-mutation  Skip checking whether functions differ in input-arg mutation
  --no-freeze-time     Disable deterministic Math.random/Date.now freezing in workers
  --allow-impure       Disable runtime I/O guards (use only on trusted code)
  --include-tests      Include modified test files in git discovery
  --write-test <path>  Write generated node:test regression file for divergences
  --no-emit-test       Hide inline regression test snippets in terminal output
  --no-fail-on-diff    Exit 0 even when behavioral differences are found
  --json               Emit machine-readable JSON output
  -v, --version        Show version
  -h, --help           Show this help
`);
}

function parseCliArgs(argv) {
  const positional = [];
  const opts = {
    base: "HEAD",
    target: "WORKTREE",
    fileFilters: [],
    fnFilters: [],
    runs: 1000,
    seed: undefined,
    timeoutMs: 150,
    floatEps: 0,
    ignoreNegZero: false,
    strictErrors: false,
    checkMutation: true,
    freezeNondet: true,
    allowImpure: false,
    includeTests: false,
    writeTest: null,
    emitTest: true,
    failOnDiff: true,
    json: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
    } else if (a === "-v" || a === "--version") {
      opts.version = true;
    } else if (a === "--base") {
      opts.base = argv[++i];
    } else if (a === "--target") {
      opts.target = argv[++i];
    } else if (a === "--file") {
      opts.fileFilters.push(argv[++i]);
    } else if (a === "--fn") {
      opts.fnFilters.push(argv[++i]);
    } else if (a === "--runs") {
      opts.runs = Number.parseInt(argv[++i], 10);
      if (!Number.isFinite(opts.runs) || opts.runs < 1) throw new Error("--runs must be a positive integer");
    } else if (a === "--seed") {
      opts.seed = argv[++i];
    } else if (a === "--timeout") {
      opts.timeoutMs = Number.parseInt(argv[++i], 10);
      if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs < 10) throw new Error("--timeout must be >= 10ms");
    } else if (a === "--float-eps") {
      opts.floatEps = Number.parseFloat(argv[++i]);
      if (!Number.isFinite(opts.floatEps) || opts.floatEps < 0) throw new Error("--float-eps must be >= 0");
    } else if (a === "--ignore-neg-zero") {
      opts.ignoreNegZero = true;
    } else if (a === "--strict-errors") {
      opts.strictErrors = true;
    } else if (a === "--no-check-mutation") {
      opts.checkMutation = false;
    } else if (a === "--no-freeze-time") {
      opts.freezeNondet = false;
    } else if (a === "--allow-impure") {
      opts.allowImpure = true;
    } else if (a === "--include-tests") {
      opts.includeTests = true;
    } else if (a === "--write-test") {
      opts.writeTest = argv[++i];
    } else if (a === "--no-emit-test") {
      opts.emitTest = false;
    } else if (a === "--no-fail-on-diff") {
      opts.failOnDiff = false;
    } else if (a === "--json") {
      opts.json = true;
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown option: ${a}`);
    } else {
      positional.push(a);
    }
  }
  return { positional, opts };
}

async function main() {
  const { positional, opts } = parseCliArgs(process.argv.slice(2));
  if (opts.version) {
    console.log(pkg.version);
    return 0;
  }
  if (opts.help) {
    printHelp();
    return 0;
  }

  const cmd = positional[0] || "run";

  if (cmd === "doctor") {
    const git = getGitInfo(process.cwd());
    const info = {
      version: pkg.version,
      node: process.version,
      nativeTypeScript: supportsNativeTypeScript(),
      platform: process.platform,
      git,
    };
    if (opts.json) {
      console.log(JSON.stringify(info, null, 2));
    } else {
      console.log(`equiv-fuzz v${info.version} doctor`);
      console.log(`  Node.js           : ${info.node}`);
      console.log(`  Native TypeScript : ${info.nativeTypeScript ? "supported" : "requires Node >= 22.6"}`);
      console.log(`  Git               : ${git.available ? `${git.version} (root: ${git.root}, HEAD: ${git.head.slice(0, 8)})` : `unavailable (${git.error})`}`);
    }
    return 0;
  }

  if (cmd === "list" || cmd === "discover") {
    const data = await discoverTargets(opts);
    if (opts.json) {
      console.log(JSON.stringify(data, null, 2));
      return 0;
    }
    console.log(`equiv-fuzz list  ${data.baseRef} -> ${data.targetRef}  (${data.repoRoot})`);
    if (data.files.length === 0) {
      console.log("  No modified JS/TS files found.");
      return 0;
    }
    for (const f of data.files) {
      const note = f.isEntrypoint
        ? " [entrypoint]"
        : f.purity.impure
          ? ` [impure refs: ${f.purity.impureReasons.join(", ")}]`
          : "";
      console.log(`\n  ${f.file}${note}`);
      if (f.functions.length === 0) {
        console.log("    (no common exported functions)");
      } else {
        for (const fn of f.functions) {
          console.log(`    - ${fn.displayName}(${fn.params.join(", ")})  [mined seeds: ${fn.minedSeeds}]`);
        }
      }
    }
    return 0;
  }

  let report;
  if (cmd === "compare") {
    const beforeFile = positional[1];
    const afterFile = positional[2];
    if (!beforeFile || !afterFile) {
      throw new Error("Usage: equiv-fuzz compare <beforeFile> <afterFile> [options]");
    }
    report = await compareFiles(beforeFile, afterFile, opts);
  } else if (cmd === "run") {
    report = await runGitEquivFuzz(opts);
  } else {
    throw new Error(`Unknown command: ${cmd}. Run 'equiv-fuzz --help' for usage.`);
  }

  if (opts.writeTest && report.summary.divergent > 0) {
    const outPath = path.resolve(opts.writeTest);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buildFullTestFile(report, outPath), "utf8");
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatTerminalReport(report, opts));
    if (opts.writeTest && report.summary.divergent > 0) {
      console.log(`\nWrote regression tests to ${path.resolve(opts.writeTest)}`);
    }
  }

  if (report.summary.errors > 0) return 2;
  if (report.summary.divergent > 0 && opts.failOnDiff) return 1;
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`equiv-fuzz error: ${err.message}`);
    process.exit(2);
  });
