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

/**
 * Returns modified (and renamed) code files using NUL-delimited `-z` output so
 * non-ASCII paths (e.g. Korean filenames) and spaces are never mangled by core.quotePath.
 * Each item is `{ basePath, targetPath }` (equal for M, distinct for R).
 */
export function getChangedCodeFiles(repoRoot, baseRef = "HEAD", targetRef = "WORKTREE", opts = {}) {
  const args =
    targetRef === "WORKTREE"
      ? ["diff", "--name-status", "-z", "-M", baseRef]
      : ["diff", "--name-status", "-z", "-M", baseRef, targetRef];
  const buf = runGit(repoRoot, args, { buffer: true });
  const tokens = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) {
      tokens.push(buf.subarray(start, i).toString("utf8"));
      start = i + 1;
    }
  }

  const files = [];
  let idx = 0;
  while (idx < tokens.length) {
    const status = tokens[idx++];
    if (!status) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = (tokens[idx++] || "").replace(/\\/g, "/");
      const newPath = (tokens[idx++] || "").replace(/\\/g, "/");
      if (status.startsWith("R") && oldPath && newPath && isCodeFile(oldPath, Boolean(opts.includeTests)) && isCodeFile(newPath, Boolean(opts.includeTests))) {
        files.push({ basePath: oldPath, targetPath: newPath });
      }
      continue;
    }
    const relPath = (tokens[idx++] || "").replace(/\\/g, "/");
    if (status === "M" && relPath && isCodeFile(relPath, Boolean(opts.includeTests))) {
      files.push({ basePath: relPath, targetPath: relPath });
    }
  }
  return files;
}

export function readFileAtRef(repoRoot, ref, relPath) {
  const norm = relPath.replace(/\\/g, "/");
  return runGit(repoRoot, ["show", `${ref}:${norm}`]);
}

function createDirLink(target, linkPath) {
  fs.symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

function isInsideDir(candidate, parentDir) {
  const rel = path.relative(parentDir, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isWorkspaceLinked(srcNm, repoRoot) {
  try {
    const entries = fs.readdirSync(srcNm, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(srcNm, ent.name);
      if (ent.name.startsWith("@") && ent.isDirectory()) {
        for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
          const subFull = path.join(full, sub.name);
          const lst = fs.lstatSync(subFull);
          if (lst.isSymbolicLink()) {
            const real = fs.realpathSync(subFull);
            if (isInsideDir(real, repoRoot)) return true;
          }
        }
      } else {
        const lst = fs.lstatSync(full);
        if (lst.isSymbolicLink()) {
          const real = fs.realpathSync(full);
          if (isInsideDir(real, repoRoot)) return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Links external node_modules packages into destDir, while remapping any workspace symlinks
 * that point inside repoRoot so they point to the corresponding directory inside destDir
 * (ensuring HEAD snapshots resolve workspace packages against HEAD, not the working tree).
 */
function linkNodeModules(repoRoot, destDir) {
  const srcNm = path.join(repoRoot, "node_modules");
  const dstNm = path.join(destDir, "node_modules");
  if (!fs.existsSync(srcNm) || fs.existsSync(dstNm)) return [];
  const createdLinks = [];

  try {
    if (!isWorkspaceLinked(srcNm, repoRoot)) {
      createDirLink(srcNm, dstNm);
      createdLinks.push(dstNm);
      return createdLinks;
    }

    fs.mkdirSync(dstNm, { recursive: true });
    const linkEntry = (srcEntry, dstEntry) => {
      const lst = fs.lstatSync(srcEntry);
      if (lst.isSymbolicLink()) {
        const real = fs.realpathSync(srcEntry);
        if (isInsideDir(real, repoRoot)) {
          const relInRepo = path.relative(repoRoot, real);
          const snapTarget = path.join(destDir, relInRepo);
          if (fs.existsSync(snapTarget)) {
            createDirLink(snapTarget, dstEntry);
            createdLinks.push(dstEntry);
            return;
          }
        }
        createDirLink(real, dstEntry);
        createdLinks.push(dstEntry);
      } else if (lst.isDirectory()) {
        createDirLink(srcEntry, dstEntry);
        createdLinks.push(dstEntry);
      }
    };

    for (const ent of fs.readdirSync(srcNm, { withFileTypes: true })) {
      const srcEntry = path.join(srcNm, ent.name);
      const dstEntry = path.join(dstNm, ent.name);
      if (ent.name.startsWith("@") && ent.isDirectory() && !fs.lstatSync(srcEntry).isSymbolicLink()) {
        fs.mkdirSync(dstEntry, { recursive: true });
        for (const sub of fs.readdirSync(srcEntry, { withFileTypes: true })) {
          linkEntry(path.join(srcEntry, sub.name), path.join(dstEntry, sub.name));
        }
      } else {
        linkEntry(srcEntry, dstEntry);
      }
    }
    return createdLinks;
  } catch {
    return createdLinks;
  }
}

function unlinkSafeLinks(links) {
  for (let i = links.length - 1; i >= 0; i--) {
    const p = links[i];
    try {
      fs.unlinkSync(p);
    } catch {
      try {
        fs.rmdirSync(p);
      } catch {}
    }
  }
}

/**
 * Materialize tracked source/config files of a git ref into an isolated temp directory
 * using `git ls-tree -r -l -z` + `git cat-file --batch`.
 */
export function materializeGitRef(repoRoot, ref, maxFileBytes = 2 * 1024 * 1024) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equiv-fuzz-ref-"));
  let createdLinks = [];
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
        pos += byteLen + 1;

        const dest = path.resolve(tmpDir, ent.relPath);
        if (!dest.startsWith(tmpDir + path.sep)) continue;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, content);
      }
    }

    createdLinks = linkNodeModules(repoRoot, tmpDir);

    return {
      dir: tmpDir,
      cleanup() {
        // Always unlink every junction/symlink FIRST so rmSync never traverses into real node_modules
        unlinkSafeLinks(createdLinks);
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {}
      },
    };
  } catch (err) {
    unlinkSafeLinks(createdLinks);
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
