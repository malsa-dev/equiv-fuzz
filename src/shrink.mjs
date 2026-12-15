import { encodeValue } from "./equiv.mjs";

function shrinkNodeCandidates(node) {
  if (!node || typeof node !== "object") return [];
  const out = [];

  if (node.$t === "str") {
    const s = node.v;
    if (s.length === 0) return [];
    out.push(encodeValue(""));
    if (s.trim() !== s) out.push(encodeValue(s.trim()));
    if (s.length > 1) {
      const mid = Math.floor(s.length / 2);
      out.push(encodeValue(s.slice(0, mid)));
      out.push(encodeValue(s.slice(mid)));
      out.push(encodeValue(s.slice(1)));
      out.push(encodeValue(s.slice(0, -1)));
    }
    // Shrink large numeric substrings like "100-100" -> "1-1" or "0-0"
    if (/\d{2,}/.test(s)) {
      out.push(encodeValue(s.replace(/\d+/g, (d) => String(Math.floor(Number(d) / 2)))));
      out.push(encodeValue(s.replace(/\d+/g, "1")));
      out.push(encodeValue(s.replace(/\d+/g, "0")));
    }
    // Single-character deletions (capped for long strings)
    const step = Math.max(1, Math.floor(s.length / 12));
    for (let i = 0; i < s.length; i += step) {
      out.push(encodeValue(s.slice(0, i) + s.slice(i + 1)));
    }
    return out;
  }

  if (node.$t === "num") {
    const v = node.v;
    if (typeof v !== "number") {
      if (v === "-0") return [encodeValue(0)];
      return [encodeValue(0), encodeValue(1), encodeValue(-1)];
    }
    if (v === 0) return [];
    out.push(encodeValue(0));
    if (v < 0) out.push(encodeValue(-v));
    if (!Number.isInteger(v)) out.push(encodeValue(Math.trunc(v)));
    const half = Math.trunc(v / 2);
    if (half !== v) out.push(encodeValue(half));
    if (Math.abs(v) > 1) out.push(encodeValue(v > 0 ? 1 : -1));
    if (Math.abs(v) > 1) out.push(encodeValue(v > 0 ? v - 1 : v + 1));
    return out;
  }

  if (node.$t === "arr") {
    const items = node.v;
    if (items.length === 0) return [];
    out.push({ $t: "arr", id: 0, len: 0, v: [] });
    if (items.length > 1) {
      const mid = Math.floor(items.length / 2);
      out.push({ $t: "arr", id: 0, len: mid, v: items.slice(0, mid) });
      out.push({ $t: "arr", id: 0, len: items.length - mid, v: items.slice(mid) });
      for (let i = 0; i < Math.min(items.length, 10); i++) {
        const sliced = items.slice(0, i).concat(items.slice(i + 1));
        out.push({ $t: "arr", id: 0, len: sliced.length, v: sliced });
      }
    }
    for (let i = 0; i < Math.min(items.length, 6); i++) {
      for (const sub of shrinkNodeCandidates(items[i]).slice(0, 4)) {
        const copy = items.slice();
        copy[i] = sub;
        out.push({ $t: "arr", id: 0, len: copy.length, v: copy });
      }
    }
    return out;
  }

  if (node.$t === "obj") {
    const entries = node.e;
    if (entries.length === 0) return [];
    out.push({ $t: "obj", id: 0, c: node.c, len: 0, e: [] });
    if (entries.length > 1) {
      const mid = Math.floor(entries.length / 2);
      out.push({ $t: "obj", id: 0, c: node.c, len: mid, e: entries.slice(0, mid) });
      out.push({ $t: "obj", id: 0, c: node.c, len: entries.length - mid, e: entries.slice(mid) });
      for (let i = 0; i < Math.min(entries.length, 10); i++) {
        const sliced = entries.slice(0, i).concat(entries.slice(i + 1));
        out.push({ $t: "obj", id: 0, c: node.c, len: sliced.length, e: sliced });
      }
    }
    for (let i = 0; i < Math.min(entries.length, 6); i++) {
      for (const sub of shrinkNodeCandidates(entries[i][1]).slice(0, 4)) {
        const copy = entries.slice();
        copy[i] = [entries[i][0], sub];
        out.push({ $t: "obj", id: 0, c: node.c, len: copy.length, e: copy });
      }
    }
    return out;
  }

  return out;
}

function complexityScore(encodedArgs) {
  return JSON.stringify(encodedArgs).length;
}

/**
 * Greedily shrinks a counterexample argument list while preserving the original
 * divergence kind and minimum required parameter count.
 */
export async function shrinkCounterexample(initialArgs, initialDiff, testDiffFn, maxProbes = 90, opts = {}) {
  let bestArgs = initialArgs;
  let bestDiff = initialDiff;
  let bestScore = complexityScore(bestArgs);
  let probes = 0;
  let shrinkSteps = 0;
  const requiredDiffKind = opts.preserveDiffKind === false ? null : initialDiff.cmp?.diffKind || null;
  const minArity = typeof opts.minArity === "number" ? opts.minArity : 0;
  const tried = new Set([JSON.stringify(bestArgs)]);

  async function tryCandidate(candArgs) {
    const key = JSON.stringify(candArgs);
    if (tried.has(key)) return false;
    tried.add(key);
    const score = complexityScore(candArgs);
    if (score >= bestScore && candArgs.length >= bestArgs.length) return false;
    if (probes >= maxProbes) return false;
    probes++;
    const res = await testDiffFn(candArgs);
    if (res && res.differs) {
      if (requiredDiffKind && res.cmp?.diffKind !== requiredDiffKind) {
        return false;
      }
      bestArgs = candArgs;
      bestDiff = res;
      bestScore = score;
      shrinkSteps++;
      return true;
    }
    return false;
  }

  let improved = true;
  while (improved && probes < maxProbes) {
    improved = false;

    // 1. Try dropping trailing optional arguments (never below minArity)
    if (bestArgs.length > Math.max(1, minArity)) {
      if (await tryCandidate(bestArgs.slice(0, -1))) {
        improved = true;
        continue;
      }
    }

    // 2. Try shrinking each argument
    for (let i = 0; i < bestArgs.length && probes < maxProbes; i++) {
      const cands = shrinkNodeCandidates(bestArgs[i]);
      for (const c of cands) {
        if (probes >= maxProbes) break;
        const nextArgs = bestArgs.slice();
        nextArgs[i] = c;
        if (await tryCandidate(nextArgs)) {
          improved = true;
          break;
        }
      }
      if (improved) break;
    }
  }

  return {
    args: bestArgs,
    baseOut: bestDiff.baseOut,
    workOut: bestDiff.workOut,
    cmp: bestDiff.cmp,
    shrinkSteps,
    shrinkProbes: probes,
  };
}
