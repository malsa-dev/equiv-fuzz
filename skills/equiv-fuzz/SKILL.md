---
name: equiv-fuzz
description: Verify that a refactor preserved behavior by differentially fuzzing git HEAD against the working tree using @malsa-dev/equiv-fuzz. Use after refactoring JS/TS functions, simplifying parsers/validators/helpers, or checking whether a diff silently changed edge cases.
---

# equiv-fuzz

Run zero-config differential fuzzing against modified JS/TS modules using `git HEAD` as the behavioral oracle.

## When to use

- Immediately after refactoring existing JS/TS functions where behavior should stay identical.
- Before committing a cleanup PR when existing unit tests only cover happy paths.
- To produce a behavioral diff showing the exact edge-case input where an intentional bug fix changed output.

## Commands

```bash
# 1. Preview modified files, exported functions, and mined test seeds
npx @malsa-dev/equiv-fuzz list

# 2. Fuzz all modified JS/TS files against git HEAD (1000 runs/function)
npx @malsa-dev/equiv-fuzz --runs 1000

# 3. Machine-readable JSON output for agent loops
npx @malsa-dev/equiv-fuzz --runs 1000 --json

# 4. Target one file/function and emit a runnable node:test regression file
npx @malsa-dev/equiv-fuzz --file src/parser.mjs --fn parseRange --seed 42 --write-test test/regression.test.mjs

# 5. Compare two arbitrary files without Git
npx @malsa-dev/equiv-fuzz compare before.mjs after.mjs
```

## Interpreting results

- `[EQUIV]`: All fuzz inputs produced matching return values, error classes, and argument mutation behavior.
- `[DIFF]`: Behavioral divergence found and shrunk to a minimal counterexample. Inspect `Minimal input`, `HEAD`, and `WORKTREE`:
  - If this was a pure refactor, fix the regression and add the generated regression test.
  - If this was an intentional bug fix, verify that only the intended input class changed.
- `[SKIP]`: Function triggered a runtime I/O guard (`fs` write, `child_process`, network) or is an executable `bin/` entrypoint. Do not pass `--allow-impure` unless you are sure the function has no destructive side effects.
