# Changelog

## 0.1.0 (2026-12-15)

- Initial release of `@malsa-dev/equiv-fuzz`.
- Zero-config `git HEAD` vs working tree (and commit-to-commit) differential refactor fuzzer.
- Standalone `compare <beforeFile> <afterFile>`, `list`, and `doctor` subcommands.
- Dual-process isolated workers with runtime I/O guards, per-call timeout killing (infinite-loop detection), and deterministic `Math.random`/`Date.now` freezing.
- Lossless tagged value comparison (`-0`, `NaN`, `Infinity`, `BigInt`, `Date`, `RegExp`, `Map`, `Set`, `TypedArray`, cyclic graphs, error classes, and in-place input mutation detection).
- Zero-`eval` domain seed mining from local test files, 4-phase fuzzing plan, automatic counterexample shrinking, and runnable `node:test` regression test emission (`--write-test`).
- Bundled agent skill (`skills/equiv-fuzz/SKILL.md`).
