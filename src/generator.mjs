import { encodeValue } from "./equiv.mjs";

const EDGE_STRINGS = [
  "",
  " ",
  "\t\n\r",
  "0",
  "-0",
  "-1",
  "1",
  "01",
  "NaN",
  "Infinity",
  "null",
  "undefined",
  "true",
  "false",
  "__proto__",
  "constructor",
  "toString",
  "hasOwnProperty",
  "a\0b",
  "1-1",
  "5-5",
  "0-0",
  "-5-5",
  "10-2",
  "1-",
  "-1",
  "1--5",
  " 1-5 ",
  "a/b/../c",
  "e\u0301",
  "\u00e9",
  "🔥",
  "A".repeat(256),
];

const EDGE_NUMBERS = [
  0,
  -0,
  1,
  -1,
  2,
  -2,
  0.5,
  -0.5,
  0.1 + 0.2,
  Number.NaN,
  Infinity,
  -Infinity,
  Number.EPSILON,
  Number.MAX_SAFE_INTEGER,
  Number.MIN_SAFE_INTEGER,
  2147483647,
  -2147483648,
  1e12,
  -1e12,
];

const EDGE_BOOLEANS = [true, false];

const EDGE_ARRAYS = [
  [],
  [0],
  [-0],
  [1],
  [-1],
  [1, 1],
  [2, 1],
  [1, 2, 3],
  [Number.NaN],
  [""],
  ["a", "b"],
  [null],
  [undefined],
];

const EDGE_OBJECTS = [
  {},
  Object.create(null),
  { "": "" },
  { a: 0 },
  { a: undefined },
  { a: null },
  { length: 0 },
];

const HINT_SAMPLES = {
  email: ["a@b.co", "user+tag@example.com", "@example.com", "a@", "a@b", "user@sub.domain.org", "a b@c.com"],
  url: ["https://example.com", "http://localhost:3000/a?b=1#c", "ftp://x", "javascript:alert(1)", "https://example.com:80/../a", ""],
  path: ["a/b/c.txt", "./a/../b", "/abs/path", "C:\\Users\\test\\a.txt", "..", ".", "a//b/", ""],
  range: ["1-5", "5-5", "0-0", "10-10", "5-1", "-3-3", "1-3,5-5", "1-", "-5", "1--5", "01-05", ""],
  semver: ["0.0.0", "1.0.0", "1.2.3-alpha.1", "1.2.3+build.1", "v1.0.0", "1.2", "01.2.3", "999999.0.0", ""],
};

function mutateString(s, rng) {
  const op = rng.int(0, 11);
  if (s.length === 0) return rng.pick(EDGE_STRINGS);
  switch (op) {
    case 0: {
      // Equalize numeric pair like "1-5" -> "5-5" or "1-1"
      const m = /^(\D*)(-?\d+)(\D+)(-?\d+)(.*)$/.exec(s);
      if (m) {
        const v = rng.bool() ? m[2] : m[4];
        return `${m[1]}${v}${m[3]}${v}${m[5]}`;
      }
      return s + s;
    }
    case 1: {
      // Swap numeric pair "1-5" -> "5-1"
      const m = /^(\D*)(-?\d+)(\D+)(-?\d+)(.*)$/.exec(s);
      if (m) return `${m[1]}${m[4]}${m[3]}${m[2]}${m[5]}`;
      return s.split("").reverse().join("");
    }
    case 2:
      return ` ${s} `;
    case 3:
      return s.replace(/\d+/, (d) => String(Number(d) + rng.pick([-1, 0, 1, -Number(d)])));
    case 4:
      return s.replace(/\d+/, (d) => `-${d}`);
    case 5:
      return s.replace(/\d+/, (d) => `0${d}`);
    case 6: {
      const idx = rng.int(0, s.length - 1);
      return s.slice(0, idx) + s.slice(idx + 1);
    }
    case 7: {
      const idx = rng.int(0, s.length);
      const ch = rng.pick(["-", ",", " ", "\t", "\n", "\0", "0", "/", ".", ":", "🔥"]);
      return s.slice(0, idx) + ch + s.slice(idx);
    }
    case 8:
      return s.toUpperCase() === s ? s.toLowerCase() : s.toUpperCase();
    case 9:
      return s.slice(0, Math.max(1, Math.floor(s.length / 2)));
    case 10:
      return "";
    default:
      return s + rng.pick(["-", ",", " ", "0", "\n"]);
  }
}

function mutateNumber(n, rng) {
  if (!Number.isFinite(n)) return rng.pick(EDGE_NUMBERS);
  const op = rng.int(0, 8);
  switch (op) {
    case 0: return n + 1;
    case 1: return n - 1;
    case 2: return -n;
    case 3: return 0;
    case 4: return -0;
    case 5: return n + 0.5;
    case 6: return n * 2;
    case 7: return Number.NaN;
    default: return rng.pick(EDGE_NUMBERS);
  }
}

function mutateValue(val, rng, depth = 0) {
  if (depth > 3) return val;
  if (typeof val === "string") return mutateString(val, rng);
  if (typeof val === "number") return mutateNumber(val, rng);
  if (typeof val === "boolean") return !val;
  if (val === null) return undefined;
  if (val === undefined) return null;
  if (Array.isArray(val)) {
    const op = rng.int(0, 5);
    if (op === 0 || val.length === 0) return op === 0 ? [] : [0];
    if (op === 1) return val.slice(0, -1);
    if (op === 2) return val.slice().reverse();
    if (op === 3) return [...val, val[0]];
    if (op === 4) {
      const copy = val.slice();
      const i = rng.int(0, copy.length - 1);
      copy[i] = mutateValue(copy[i], rng, depth + 1);
      return copy;
    }
    return [...val, rng.pick([null, undefined, 0, -0, "", Number.NaN])];
  }
  if (typeof val === "object") {
    const keys = Object.keys(val);
    if (keys.length === 0) return { a: 1 };
    const copy = { ...val };
    const k = rng.pick(keys);
    const op = rng.int(0, 3);
    if (op === 0) delete copy[k];
    else if (op === 1) copy[k] = mutateValue(copy[k], rng, depth + 1);
    else if (op === 2) copy[k] = rng.pick([undefined, null, "", 0, -1, false]);
    else copy["__extra"] = rng.pick([0, "", true, null]);
    return copy;
  }
  return val;
}

function generateByType(typeSpec, rng, depth = 0) {
  const spec = typeSpec || { kind: "any" };
  if (spec.nullable && rng.bool(0.12)) return null;
  if (spec.optional && rng.bool(0.12)) return undefined;

  if (depth > 3) {
    return rng.pick([0, "", true, null]);
  }

  switch (spec.kind) {
    case "literal":
      return spec.value;
    case "boolean":
      return rng.bool();
    case "number": {
      if (rng.bool(0.4)) return rng.pick(EDGE_NUMBERS);
      if (rng.bool(0.5)) return rng.int(-100, 100);
      return Number(((rng.next() - 0.5) * 2000).toFixed(rng.int(0, 4)));
    }
    case "bigint":
      return BigInt(rng.pick([0, 1, -1, 42, -42, 9007199254740993]));
    case "string": {
      if (spec.hint && HINT_SAMPLES[spec.hint] && rng.bool(0.45)) {
        const base = rng.pick(HINT_SAMPLES[spec.hint]);
        return rng.bool(0.5) ? base : mutateString(base, rng);
      }
      if (rng.bool(0.45)) return rng.pick(EDGE_STRINGS);
      const alphabet = "abcABC0123456789-_ /.,:;()[]{}!?@#\t\n";
      const len = rng.int(0, 24);
      let s = "";
      for (let i = 0; i < len; i++) s += alphabet[rng.int(0, alphabet.length - 1)];
      return s;
    }
    case "date":
      return new Date(rng.pick([0, -1, 86400000, Date.UTC(2000, 1, 29), Date.UTC(2026, 11, 31, 23, 59, 59), Number.NaN]));
    case "regexp":
      return rng.pick([/a/g, /^$/, /\d+/i, /.*/]);
    case "array": {
      if (rng.bool(0.25)) return [];
      const len = rng.int(1, 6);
      const out = [];
      for (let i = 0; i < len; i++) out.push(generateByType(spec.element || { kind: "any" }, rng, depth + 1));
      return out;
    }
    case "record": {
      const len = rng.int(0, 4);
      const out = {};
      const pool = ["a", "b", "c", "", "0", "key", "value"];
      for (let i = 0; i < len; i++) {
        out[rng.pick(pool)] = generateByType(spec.valueType || { kind: "any" }, rng, depth + 1);
      }
      return out;
    }
    case "object": {
      if (spec.shape && Object.keys(spec.shape).length > 0) {
        const out = {};
        for (const [k, fieldSpec] of Object.entries(spec.shape)) {
          if (fieldSpec.optional && rng.bool(0.35)) continue;
          out[k] = generateByType(fieldSpec, rng, depth + 1);
        }
        return out;
      }
      if (rng.bool(0.4)) return rng.pick(EDGE_OBJECTS);
      const out = {};
      const keys = ["a", "b", "id", "name", "count", "enabled", "value"];
      const n = rng.int(0, 4);
      for (let i = 0; i < n; i++) {
        out[rng.pick(keys)] = generateByType({ kind: "any" }, rng, depth + 1);
      }
      return out;
    }
    case "union": {
      if (spec.members && spec.members.length > 0) {
        return generateByType(rng.pick(spec.members), rng, depth + 1);
      }
      return generateByType({ kind: "any" }, rng, depth + 1);
    }
    default: {
      const choice = rng.int(0, 6);
      if (choice === 0) return generateByType({ kind: "string" }, rng, depth + 1);
      if (choice === 1) return generateByType({ kind: "number" }, rng, depth + 1);
      if (choice === 2) return rng.pick(EDGE_BOOLEANS);
      if (choice === 3) return rng.pick([null, undefined]);
      if (choice === 4) return generateByType({ kind: "array", element: { kind: "any" } }, rng, depth + 1);
      if (choice === 5) return generateByType({ kind: "object", shape: null }, rng, depth + 1);
      return rng.pick(EDGE_ARRAYS);
    }
  }
}

function edgeBankForParam(param) {
  const t = param?.type || { kind: "any" };
  const bank = [];
  if (t.kind === "string") {
    if (t.hint && HINT_SAMPLES[t.hint]) bank.push(...HINT_SAMPLES[t.hint]);
    bank.push(...EDGE_STRINGS);
  } else if (t.kind === "number") {
    bank.push(...EDGE_NUMBERS);
  } else if (t.kind === "boolean") {
    bank.push(...EDGE_BOOLEANS);
  } else if (t.kind === "array") {
    bank.push(...EDGE_ARRAYS);
  } else if (t.kind === "object" || t.kind === "record") {
    bank.push(...EDGE_OBJECTS);
  } else if (t.kind === "literal") {
    bank.push(t.value);
  } else if (t.kind === "union" && t.members) {
    for (const m of t.members) bank.push(...edgeBankForParam({ type: m }).slice(0, 8));
  } else {
    bank.push(
      "", " ", "0", "-1", "1-1", "5-5", "1-5", "__proto__", "🔥",
      0, -0, 1, -1, Number.NaN, Infinity, -Infinity,
      true, false, null, undefined, [], [0], [1, 1], {}, { a: 1 }
    );
  }
  if (t.nullable) bank.push(null);
  if (t.optional || param?.optional) bank.push(undefined);
  return bank;
}

/**
 * Generates an ordered array of encoded argument lists for differential fuzzing:
 * 1) Mined test seeds (verbatim)
 * 2) Seed-guided mutations
 * 3) Adversarial edge-case bank
 * 4) Type-aware structured random fuzzing
 */
export function buildFuzzPlan(fnMeta, minedSeeds, totalRuns, rng) {
  const params = fnMeta.params || [];
  const arity = params.length;
  const plan = [];
  const seenKeys = new Set();

  function pushRawArgs(rawArgs) {
    if (plan.length >= totalRuns) return false;
    const encoded = rawArgs.map((a) => encodeValue(a));
    const key = JSON.stringify(encoded);
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    plan.push(encoded);
    return true;
  }

  // Zero-arg function: run zero-arg call plus any mined test seeds (and a few probe args)
  if (arity === 0) {
    pushRawArgs([]);
    for (const s of minedSeeds || []) {
      if (plan.length >= totalRuns) break;
      pushRawArgs(s);
    }
    return plan;
  }

  // Phase 1: Mined test seeds verbatim
  const seeds = minedSeeds || [];
  for (const s of seeds) {
    if (plan.length >= totalRuns) break;
    pushRawArgs(s);
  }

  // Phase 2: Seed-guided mutations (up to 30% of budget)
  if (seeds.length > 0) {
    const mutBudget = Math.min(totalRuns, plan.length + Math.max(40, Math.floor(totalRuns * 0.3)));
    let attempts = 0;
    while (plan.length < mutBudget && attempts < mutBudget * 4) {
      attempts++;
      const base = rng.pick(seeds);
      const mutated = base.map((v, idx) => (rng.bool(0.75) || base.length === 1 ? mutateValue(v, rng) : v));
      if (mutated.length > 0 && rng.bool(0.15)) {
        // Also try dropping trailing optional arg
        pushRawArgs(mutated.slice(0, -1));
      } else {
        pushRawArgs(mutated);
      }
    }
  }

  // Phase 3: Adversarial edge bank
  if (arity === 1) {
    for (const v of edgeBankForParam(params[0])) {
      if (plan.length >= totalRuns) break;
      pushRawArgs([v]);
    }
    if (params[0].optional) pushRawArgs([]);
  } else {
    const banks = params.map((p) => edgeBankForParam(p));
    // First test each parameter's edge values while holding others at representative values
    const defaults = params.map((p, i) => (seeds[0]?.[i] !== undefined ? seeds[0][i] : banks[i][0]));
    for (let pIdx = 0; pIdx < arity && plan.length < totalRuns; pIdx++) {
      for (const edgeVal of banks[pIdx]) {
        if (plan.length >= totalRuns) break;
        const args = defaults.slice();
        args[pIdx] = edgeVal;
        pushRawArgs(args);
      }
    }
    // Cross-combine edge values
    const crossCap = Math.min(totalRuns, plan.length + Math.min(180, Math.floor(totalRuns * 0.25)));
    let attempts = 0;
    while (plan.length < crossCap && attempts < crossCap * 4) {
      attempts++;
      const args = banks.map((b) => rng.pick(b));
      pushRawArgs(args);
    }
  }

  // Phase 4: Type-aware structured random fuzzing
  let attempts = 0;
  const maxAttempts = Math.max(totalRuns * 5, 500);
  while (plan.length < totalRuns && attempts < maxAttempts) {
    attempts++;
    const args = [];
    for (let i = 0; i < arity; i++) {
      const p = params[i];
      if (p.optional && i === arity - 1 && rng.bool(0.2)) break;
      if (p.rest) {
        const restN = rng.int(0, 3);
        const elemType = p.type?.kind === "array" ? p.type.element : { kind: "any" };
        for (let r = 0; r < restN; r++) args.push(generateByType(elemType, rng));
        break;
      }
      args.push(generateByType(p.type, rng));
    }
    pushRawArgs(args);
  }

  return plan;
}
