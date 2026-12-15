# `@malsa-dev/equiv-fuzz`

**Code diffs show which lines changed. `equiv-fuzz` shows whether behavior changed.**

Zero-config differential refactor fuzzer that treats your `git HEAD` commit as a free behavioral equivalence oracle. When an AI coding agent (or human) refactors a module and existing happy-path unit tests stay green, `equiv-fuzz` loads both `HEAD` and your working tree in separate isolated worker processes, mines domain seeds from existing tests, fires edge-case and type-guided inputs at both versions, shrinks any discrepancy to a minimal counterexample, and emits a copy-paste `node:test` regression test.

- **0 runtime dependencies** (pure Node.js ESM, `Node >= 20`, native `.ts` execution on `Node >= 22.6`)
- **Free oracle**: no separate reference implementation or property spec required — `git HEAD` *is* the oracle
- **Dual-process isolation**: runs `HEAD` and working tree in separate child processes with runtime I/O guards (`fs` writes, `child_process`, `fetch`/`http`/`net`, `process.exit` blocked by default) and per-call infinite-loop timeouts
- **Lossless value comparison**: detects `-0` vs `+0`, `NaN`, `Infinity`, `BigInt`, `Date`, `RegExp`, `Map`, `Set`, `TypedArray`, cyclic graphs, return-vs-throw mismatches, error class changes, and in-place argument mutations
- **Seed-guided + shrinking**: safely mines literal inputs from local `*.test.*` / `*.spec.*` files (no `eval`), mutates them, and shrinks failing inputs to minimal witnesses

---

## Quick Start

```bash
# Run directly against modified JS/TS files in the current Git repo (HEAD vs working tree)
npx @malsa-dev/equiv-fuzz

# Or install globally
npm install -g @malsa-dev/equiv-fuzz

# Inspect what will be fuzzed without executing anything
equiv-fuzz list

# Fuzz specific file/function with a fixed reproducible seed and write regression tests
equiv-fuzz --file src/range.mjs --fn parseRange --runs 2000 --seed 909 --write-test test/refactor-guard.test.mjs

# Compare two commits (e.g. in CI on a PR)
equiv-fuzz --base origin/main --target HEAD --json

# Compare two standalone files without Git
equiv-fuzz compare ./before.mjs ./after.mjs --runs 1000
```

### Example Output

```text
equiv-fuzz  HEAD -> WORKTREE  (seed=909, runs=300)
-------------------------------------------------

File: src/range.mjs
  [DIFF ] parseRange()  value-mismatch on run #2 (1ms, shrunk in 0 steps)
          Reason        : Return value differs
          Minimal input : "5-5"
          HEAD          : [5]
          WORKTREE      : []
          Replay        : equiv-fuzz --file "src/range.mjs" --fn parseRange --seed 909
          Regression    :
            import { parseRange } from "./src/range.mjs";
            test("parseRange preserves HEAD behavior", () => {
              assert.deepStrictEqual(parseRange("5-5"), [5]);
            });

Summary: 0 equivalent, 1 divergent, 0 skipped, 0 errors (112ms total)
```

---

## Measured Benchmarks (v0.1.0, Node v26.13.0, Windows)

Measured locally across 6 representative AI-refactor regressions (`--runs 1000 --seed 42 --timeout 80`):

| Case | Bug Class | Detected On | Fuzz Time | Minimal Witness |
| :--- | :--- | :--- | :--- | :--- |
| `parseRange` (equivalent) | None (`for` -> `Array.from`) | `1000/1000` matched | `6 ms` | — |
| `safeTrim` | `return-vs-throw` (`""` throws) | Run `#1` | `< 1 ms` | `""` |
| `clampZero` | `-0` coerced to `+0` (`x + 0`) | Run `#2` | `1 ms` | `-0` |
| `parseRange` | Off-by-one (`a >= b` vs `a > b`) | Run `#2` | `1 ms` | `"5-5"` |
| `countDown` | Infinite loop on negative input | Run `#4` | `528 ms` (timeout guard) | `-1` |
| `sortCopy` | In-place input array mutation | Run `#7` | `1 ms` | `[2, 1]` |
| `slugify` (async) | Missing trailing `-` strip | Run `#15` (3 shrink steps) | `1 ms` | `"o_"` |

---

## How It Works

1. **Discover modified modules**: runs `git diff --name-status` (`HEAD` vs working tree, or `--base` vs `--target`) and materializes the base commit into an isolated temp directory via `git ls-tree -r -z` + `git cat-file --batch` (preserving relative imports and linking `node_modules` cleanly without touching your working tree).
2. **Analyze signatures & mine seeds**: extracts exported ESM/TS/CJS function signatures, TypeScript annotations, JSDoc `@param` tags, and parameter-name hints. Scans local test files with a zero-`eval` literal parser to collect domain-specific seed inputs.
3. **Dual-process differential fuzzing**: spawns two separate worker processes (`BASE` and `WORK`) with runtime I/O guards enabled and `Math.random` / `Date.now` deterministically frozen per call. Runs 4 phases: mined seeds, seed mutations, adversarial edge-case bank, and type-aware structured random fuzzing.
4. **Shrink & emit regression test**: on the first behavioral divergence (value, throw/return, error class, timeout, or input mutation), shrinks the counterexample to a minimal witness and emits a `node:test` assertion.

---

## CLI Options

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--base <ref>` | `HEAD` | Base Git ref used as behavioral oracle |
| `--target <ref>` | `WORKTREE` | Target Git ref or `WORKTREE` |
| `--file <pattern>` | all modified | Filter files by substring or glob (repeatable) |
| `--fn <name>` | all common | Filter exported function names (repeatable) |
| `--runs <n>` | `1000` | Fuzz iterations per function |
| `--seed <n\|str>` | random | Deterministic PRNG seed for exact replay |
| `--timeout <ms>` | `150` | Per-call timeout to catch infinite-loop regressions |
| `--float-eps <n>` | `0` | Numeric tolerance for floating-point equality |
| `--ignore-neg-zero` | `false` | Treat `-0` and `+0` as equal |
| `--strict-errors` | `false` | Compare error messages in addition to error names |
| `--no-check-mutation` | `false` | Skip checking in-place input argument mutation |
| `--no-freeze-time` | `false` | Disable per-call deterministic `Math.random`/`Date.now` freezing |
| `--allow-impure` | `false` | Disable runtime I/O guards (trusted code only) |
| `--write-test <path>` | — | Write runnable `node:test` file for all divergences |
| `--no-fail-on-diff` | `false` | Exit `0` even when behavioral differences are found |
| `--json` | `false` | Emit machine-readable JSON report |

Exit codes: `0` = all compared functions equivalent, `1` = behavioral divergence detected, `2` = CLI/Git/module load error.

---

## Coding Agent Skill

This package ships a ready-to-use skill at [`skills/equiv-fuzz/SKILL.md`](./skills/equiv-fuzz/SKILL.md) so Claude Code, Codex CLI, and Antigravity agents can run `equiv-fuzz` automatically after any refactor.

---

## Scope & Known Limitations

- **Not an OS security sandbox**: runtime I/O guards monkey-patch standard Node.js write/process/network APIs (`fs` write/open-write/stream/cp methods, `child_process`, `http`/`https`/`net`, `fetch`, `process.exit`) and call `module.syncBuiltinESMExports()` to prevent accidental side effects during fuzzing of trusted local repos. They are safety guardrails for developer workflows, not an adversarial isolation boundary against untrusted code.
- **Intended behavior changes will show as `[DIFF]`**: if you intentionally fixed a bug, `equiv-fuzz` will surface the exact inputs where behavior changed — inspect the witness to confirm only the intended cases changed.
- **TypeScript execution**: `.ts`/`.mts`/`.cts` modules use Node.js native type stripping (`Node >= 22.6`, built-in on Node 23.6+ / 24+ / 26+). On Node 20–22.5, `.js`/`.mjs`/`.cjs` work out of the box while `.ts` files require Node >= 22.6 or transpiled output.
- **Pure / deterministic functions work best**: stateful class methods, DOM/browser modules, or functions depending on live external DBs/sockets are either skipped by the runtime guard (`skipped_impure`) or need pure extracted helpers.
- **Platform verification**: tested on Windows (`Node v26.13.0`, `30/30` tests passing); POSIX symlink and process-kill paths are implemented but not yet natively tested on Linux/macOS CI.

## License

MIT
