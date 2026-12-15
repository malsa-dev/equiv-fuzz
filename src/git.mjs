import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CODE_EXT_RE = /\.(?:m|c)?[jt]s$/i;
const TEST_FILE_RE = /(?:^|\/)(?:__tests__|test|tests)\/|\.(?:test|spec|d)\.(?:m|c)?[jt]s$/i;

function runGit(repoRoot, args, opts = {}) {
  const res = spawnSync("git", args, {
    cwd: repoRoot,
    encoding: opts.buffer ? undefined : "utf8",
    maxBuffer: opts.maxBuffer || 64 * 1024 * 1024,
    input: opts.input,
    windowsHide: true,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const errText = (res.stderr ? res.stderr.toString("utf8") : "").trim();
    throw new Error(`git ${args.slice(0, 3).join(" ")} failed (exit ${res.status}): ${errText}`);
  }
  return res.stdout;
}

export function getRepoRoot(cwd = process.cwd()) {
  const out = runGit(cwd, ["rev-parse", "--show-toplevel"]).trim();
  return path.resolve(out);
}

export function resolveRef(repoRoot, ref) {
  return runGit(repoRoot, ["rev-parse", "--verify", ref]).trim();
}

export function isCodeFile(relPath, includeTests = false) {
  const norm = relPath.replace(/\\/g, "/");
  if (!CODE_EXT_RE.test(norm)) return false;
  if (/\.d\.ts$/i.test(norm)) return false;
  if (!includeTests && TEST_FILE_RE.test(norm)) return false;
  return true;
}

export function getChangedCodeFiles(repoRoot, baseRef = "HEAD", targetRef = "WORKTREE", opts = {}) {
  const args =
    targetRef === "WORKTREE"
      ? ["diff", "--name-status", "--no-renames", baseRef]
      : ["diff", "--name-status", "--no-renames", baseRef, targetRef];
  const raw = runGit(repoRoot, args);
  const files = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 2) continue;
    const status = parts[0].trim();
    const relPath = parts[1].trim().replace(/\\/g, "/");
    // Only files present in BOTH base and target can be compared for behavioral equivalence
    if (status !== "M") continue;
    if (!isCodeFile(relPath, Boolean(opts.includeTests))) continue;
    files.push(relPath);
  }
  return files;
}

export function readFileAtRef(repoRoot, ref, relPath) {
  const norm = relPath.replace(/\\/g, "/");
  return runGit(repoRoot, ["show", `${ref}:${norm}`]);
}

function linkNodeModules(repoRoot, destDir) {
  const srcNm = path.join(repoRoot, "node_modules");
  const dstNm = path.join(destDir, "node_modules");
  if (!fs.existsSync(srcNm) || fs.existsSync(dstNm)) return null;
  try {
    fs.symlinkSync(srcNm, dstNm, process.platform === "win32" ? "junction" : "dir");
    return dstNm;
  } catch {
    return null;
  }
}

/**
 * Materialize tracked source/config files of a git ref into an isolated temp directory
 * using `git ls-tree -r -z` + `git cat-file --batch` (respects all tracked files, including
 * export-ignore, and resolves relative imports cleanly without touching the working tree).
 */
export function materializeGitRef(repoRoot, ref, maxFileBytes = 2 * 1024 * 1024) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equiv-fuzz-ref-"));
  let nmLink = null;
  try {
    const lsBuf = runGit(repoRoot, ["ls-tree", "-r", "-l", "-z", ref], { buffer: true });
    const entries = [];
    let start = 0;
    for (let i = 0; i < lsBuf.length; i++) {
      if (lsBuf[i] === 0) {
        if (i > start) {
          const rec = lsBuf.subarray(start, i).toString("utf8");
          const tabIdx = rec.indexOf("\t");
          if (tabIdx !== -1) {
            const meta = rec.slice(0, tabIdx).trim().split(/\s+/);
            const relPath = rec.slice(tabIdx + 1);
            const mode = meta[0];
            const type = meta[1];
            const sha = meta[2];
            const size = Number(meta[3]);
            if (type === "blob" && mode !== "120000" && Number.isFinite(size) && size <= maxFileBytes) {
              entries.push({ sha, relPath, mode });
            }
          }
        }
        start = i + 1;
      }
    }

    // Batch-read blobs in chunks to avoid huge memory buffers
    const CHUNK = 200;
    for (let c = 0; c < entries.length; c += CHUNK) {
      const slice = entries.slice(c, c + CHUNK);
      const batchInput = slice.map((e) => e.sha).join("\n") + "\n";
      const outBuf = runGit(repoRoot, ["cat-file", "--batch"], { buffer: true, input: batchInput, maxBuffer: 128 * 1024 * 1024 });
      let pos = 0;
      for (const ent of slice) {
        const nl = outBuf.indexOf(0x0a, pos);
        if (nl === -1) break;
        const header = outBuf.subarray(pos, nl).toString("utf8").trim();
        const hParts = header.split(" ");
        pos = nl + 1;
        if (hParts[1] === "missing" || hParts.length < 3) continue;
        const byteLen = Number(hParts[2]);
        const content = outBuf.subarray(pos, pos + byteLen);
        pos += byteLen + 1; // trailing newline

        const dest = path.resolve(tmpDir, ent.relPath);
        if (!dest.startsWith(tmpDir + path.sep)) continue;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, content);
      }
    }

    nmLink = linkNodeModules(repoRoot, tmpDir);

    return {
      dir: tmpDir,
      cleanup() {
        // Always unlink junction/symlink FIRST so rmSync never traverses into real node_modules
        if (nmLink) {
          try {
            fs.unlinkSync(nmLink);
          } catch {
            try {
              fs.rmdirSync(nmLink);
            } catch {}
          }
        }
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {}
      },
    };
  } catch (err) {
    if (nmLink) {
      try {
        fs.unlinkSync(nmLink);
      } catch {}
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
    throw err;
  }
}

export function getGitInfo(cwd = process.cwd()) {
  try {
    const version = execFileSync("git", ["--version"], { encoding: "utf8", windowsHide: true }).trim();
    const root = getRepoRoot(cwd);
    const head = resolveRef(root, "HEAD");
    return { available: true, version, root, head };
  } catch (err) {
    return { available: false, error: err.message };
  }
}
