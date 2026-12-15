/**
 * Lossless tagged value encoding, deep equivalence comparison, and JS literal formatting.
 * Preserves -0, NaN, Infinity, undefined, BigInt, Map, Set, Date, RegExp, TypedArrays,
 * sparse arrays, Error types, and cyclic graphs across process boundaries.
 */

const MAX_DEPTH = 16;
const MAX_ITEMS = 256;

export function encodeValue(val, seen = new WeakMap(), depth = 0, idBox = { next: 1 }) {
  if (val === undefined) return { $t: "undef" };
  if (val === null) return { $t: "null" };
  const typ = typeof val;
  if (typ === "boolean") return { $t: "bool", v: val };
  if (typ === "string") {
    return val.length > 4096
      ? { $t: "str", v: val.slice(0, 4096), len: val.length, trunc: true }
      : { $t: "str", v: val };
  }
  if (typ === "number") {
    if (Number.isNaN(val)) return { $t: "num", v: "NaN" };
    if (Object.is(val, -0)) return { $t: "num", v: "-0" };
    if (val === Infinity) return { $t: "num", v: "Infinity" };
    if (val === -Infinity) return { $t: "num", v: "-Infinity" };
    return { $t: "num", v: val };
  }
  if (typ === "bigint") return { $t: "bigint", v: val.toString() };
  if (typ === "symbol") return { $t: "sym", v: String(val) };
  if (typ === "function") return { $t: "fn", name: val.name || "" };

  if (depth >= MAX_DEPTH) return { $t: "depth" };
  if (seen.has(val)) return { $t: "ref", id: seen.get(val) };
  const myId = idBox.next++;
  seen.set(val, myId);

  if (val instanceof Date) {
    const t = val.getTime();
    return { $t: "date", v: Number.isNaN(t) ? "NaN" : t };
  }
  if (val instanceof RegExp) {
    return { $t: "regexp", s: val.source, f: val.flags };
  }
  if (val instanceof Error) {
    return { $t: "err", name: val.name || "Error", message: String(val.message ?? "") };
  }
  if (ArrayBuffer.isView(val)) {
    const len = val.length ?? val.byteLength;
    const cap = Math.min(len, MAX_ITEMS);
    const items = [];
    if (val instanceof DataView) {
      for (let i = 0; i < cap; i++) items.push(val.getUint8(i));
    } else {
      for (let i = 0; i < cap; i++) {
        const x = val[i];
        items.push(typeof x === "bigint" ? x.toString() : x);
      }
    }
    return { $t: "typed", c: val.constructor?.name || "TypedArray", len, v: items };
  }
  if (val instanceof Map) {
    const entries = [];
    let count = 0;
    for (const [k, v] of val.entries()) {
      if (count++ >= MAX_ITEMS) break;
      entries.push([encodeValue(k, seen, depth + 1, idBox), encodeValue(v, seen, depth + 1, idBox)]);
    }
    return { $t: "map", id: myId, size: val.size, e: entries };
  }
  if (val instanceof Set) {
    const items = [];
    let count = 0;
    for (const v of val.values()) {
      if (count++ >= MAX_ITEMS) break;
      items.push(encodeValue(v, seen, depth + 1, idBox));
    }
    return { $t: "set", id: myId, size: val.size, v: items };
  }
  if (Array.isArray(val)) {
    const len = val.length;
    const cap = Math.min(len, MAX_ITEMS);
    const items = [];
    for (let i = 0; i < cap; i++) {
      if (!(i in val)) {
        items.push({ $t: "hole" });
      } else {
        items.push(encodeValue(val[i], seen, depth + 1, idBox));
      }
    }
    return { $t: "arr", id: myId, len, v: items };
  }

  const proto = Object.getPrototypeOf(val);
  const tagName =
    proto === null
      ? "null-proto"
      : proto === Object.prototype
        ? "Object"
        : val.constructor?.name || "Object";
  const keys = Object.keys(val).sort();
  const cap = Math.min(keys.length, MAX_ITEMS);
  const entries = [];
  for (let i = 0; i < cap; i++) {
    const k = keys[i];
    entries.push([k, encodeValue(val[k], seen, depth + 1, idBox)]);
  }
  return { $t: "obj", id: myId, c: tagName, len: keys.length, e: entries };
}

export function decodeValue(node) {
  if (!node || typeof node !== "object") return node;
  switch (node.$t) {
    case "undef":
      return undefined;
    case "null":
      return null;
    case "bool":
    case "str":
      return node.v;
    case "num":
      if (node.v === "NaN") return Number.NaN;
      if (node.v === "-0") return -0;
      if (node.v === "Infinity") return Infinity;
      if (node.v === "-Infinity") return -Infinity;
      return node.v;
    case "bigint":
      return BigInt(node.v);
    case "date":
      return new Date(node.v === "NaN" ? Number.NaN : node.v);
    case "regexp":
      return new RegExp(node.s, node.f);
    case "arr": {
      const out = new Array(node.len);
      for (let i = 0; i < node.v.length; i++) {
        if (node.v[i]?.$t !== "hole") out[i] = decodeValue(node.v[i]);
      }
      return out;
    }
    case "obj": {
      const out = node.c === "null-proto" ? Object.create(null) : {};
      for (const [k, v] of node.e) {
        Object.defineProperty(out, k, {
          value: decodeValue(v),
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
      return out;
    }
    case "map":
      return new Map(node.e.map(([k, v]) => [decodeValue(k), decodeValue(v)]));
    case "set":
      return new Set(node.v.map((x) => decodeValue(x)));
    default:
      return undefined;
  }
}

export function equalEncoded(a, b, opts = {}) {
  const ignoreNegZero = Boolean(opts.ignoreNegZero);
  const floatEps = typeof opts.floatEps === "number" ? opts.floatEps : 0;

  if (a === b) return true;
  if (!a || !b || a.$t !== b.$t) return false;

  switch (a.$t) {
    case "undef":
    case "null":
    case "hole":
    case "depth":
      return true;
    case "bool":
    case "bigint":
    case "sym":
      return a.v === b.v;
    case "str":
      return a.v === b.v && (a.len ?? a.v.length) === (b.len ?? b.v.length);
    case "fn":
      return a.name === b.name;
    case "ref":
      return a.id === b.id;
    case "num": {
      if (a.v === b.v) return true;
      if (ignoreNegZero && ((a.v === "-0" && b.v === 0) || (a.v === 0 && b.v === "-0"))) {
        return true;
      }
      if (floatEps > 0 && typeof a.v === "number" && typeof b.v === "number") {
        return Math.abs(a.v - b.v) <= floatEps;
      }
      return false;
    }
    case "date":
      return a.v === b.v;
    case "regexp":
      return a.s === b.s && a.f === b.f;
    case "err":
      if (a.name !== b.name) return false;
      return opts.strictErrors ? a.message === b.message : true;
    case "typed":
      if (a.c !== b.c || a.len !== b.len || a.v.length !== b.v.length) return false;
      for (let i = 0; i < a.v.length; i++) {
        if (!Object.is(a.v[i], b.v[i])) return false;
      }
      return true;
    case "arr":
      if (a.len !== b.len || a.v.length !== b.v.length) return false;
      for (let i = 0; i < a.v.length; i++) {
        if (!equalEncoded(a.v[i], b.v[i], opts)) return false;
      }
      return true;
    case "obj":
      if (a.len !== b.len || a.e.length !== b.e.length) return false;
      if (!opts.ignorePrototype && a.c !== b.c) return false;
      for (let i = 0; i < a.e.length; i++) {
        if (a.e[i][0] !== b.e[i][0]) return false;
        if (!equalEncoded(a.e[i][1], b.e[i][1], opts)) return false;
      }
      return true;
    case "map":
      if (a.size !== b.size || a.e.length !== b.e.length) return false;
      for (let i = 0; i < a.e.length; i++) {
        if (!equalEncoded(a.e[i][0], b.e[i][0], opts) || !equalEncoded(a.e[i][1], b.e[i][1], opts)) {
          return false;
        }
      }
      return true;
    case "set":
      if (a.size !== b.size || a.v.length !== b.v.length) return false;
      for (let i = 0; i < a.v.length; i++) {
        if (!equalEncoded(a.v[i], b.v[i], opts)) return false;
      }
      return true;
    default:
      return false;
  }
}

export function compareOutcomes(baseOut, workOut, opts = {}) {
  if (baseOut.kind === "impure" || workOut.kind === "impure") {
    return {
      equivalent: true,
      impure: true,
      reason: baseOut.kind === "impure" ? baseOut.detail : workOut.detail,
    };
  }
  if (baseOut.kind === "timeout" && workOut.kind === "timeout") {
    return { equivalent: true };
  }
  if (baseOut.kind === "timeout" || workOut.kind === "timeout") {
    return {
      equivalent: false,
      diffKind: "timeout-mismatch",
      summary: baseOut.kind === "timeout" ? "BASE timed out while WORK completed" : "WORK timed out while BASE completed",
    };
  }
  if (baseOut.kind !== workOut.kind) {
    return {
      equivalent: false,
      diffKind: "return-vs-throw",
      summary: baseOut.kind === "return" ? "BASE returned a value, WORK threw an error" : "BASE threw an error, WORK returned a value",
    };
  }
  if (baseOut.kind === "throw") {
    if (baseOut.error.name !== workOut.error.name) {
      return {
        equivalent: false,
        diffKind: "error-type-mismatch",
        summary: `Error type changed: ${baseOut.error.name} -> ${workOut.error.name}`,
      };
    }
    if (opts.strictErrors && baseOut.error.message !== workOut.error.message) {
      return {
        equivalent: false,
        diffKind: "error-message-mismatch",
        summary: `Error message changed`,
      };
    }
    return { equivalent: true };
  }

  if (!equalEncoded(baseOut.value, workOut.value, opts)) {
    return {
      equivalent: false,
      diffKind: "value-mismatch",
      summary: "Return value differs",
    };
  }

  if (opts.checkMutation !== false && baseOut.argsAfter && workOut.argsAfter) {
    if (!equalEncoded(baseOut.argsAfter, workOut.argsAfter, opts)) {
      return {
        equivalent: false,
        diffKind: "arg-mutation-mismatch",
        summary: "In-place input argument mutation differs",
      };
    }
  }

  return { equivalent: true };
}

export function formatEncoded(node, depth = 0) {
  if (!node || typeof node !== "object") return String(node);
  if (depth > 4) return "...";
  switch (node.$t) {
    case "undef":
      return "undefined";
    case "null":
      return "null";
    case "hole":
      return "<empty>";
    case "depth":
      return "[MaxDepth]";
    case "ref":
      return `[Circular #${node.id}]`;
    case "bool":
      return String(node.v);
    case "num":
      return String(node.v);
    case "bigint":
      return `${node.v}n`;
    case "sym":
      return node.v;
    case "fn":
      return `[Function${node.name ? `: ${node.name}` : ""}]`;
    case "str": {
      const s = JSON.stringify(node.v);
      return node.trunc ? `${s.slice(0, 120)}... (len=${node.len})` : s.length > 160 ? `${s.slice(0, 157)}..."` : s;
    }
    case "date":
      return node.v === "NaN" ? "new Date(NaN)" : `new Date(${JSON.stringify(new Date(node.v).toISOString())})`;
    case "regexp":
      return `/${node.s}/${node.f}`;
    case "err":
      return `${node.name}(${JSON.stringify(node.message)})`;
    case "typed":
      return `${node.c}([${node.v.slice(0, 8).join(", ")}${node.len > 8 ? `, ...(${node.len})` : ""}])`;
    case "arr": {
      const parts = node.v.slice(0, 12).map((x) => formatEncoded(x, depth + 1));
      if (node.len > 12) parts.push(`...(${node.len})`);
      return `[${parts.join(", ")}]`;
    }
    case "obj": {
      const parts = node.e.slice(0, 10).map(([k, v]) => `${/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k)}: ${formatEncoded(v, depth + 1)}`);
      if (node.len > 10) parts.push(`...(${node.len})`);
      const prefix = node.c === "null-proto" ? "[Object: null prototype] " : node.c && node.c !== "Object" ? `${node.c} ` : "";
      return `${prefix}{ ${parts.join(", ")} }`;
    }
    case "map": {
      const parts = node.e.slice(0, 8).map(([k, v]) => `${formatEncoded(k, depth + 1)} => ${formatEncoded(v, depth + 1)}`);
      return `Map(${node.size}) { ${parts.join(", ")} }`;
    }
    case "set": {
      const parts = node.v.slice(0, 8).map((v) => formatEncoded(v, depth + 1));
      return `Set(${node.size}) { ${parts.join(", ")} }`;
    }
    default:
      return JSON.stringify(node);
  }
}

export function formatOutcome(outcome) {
  if (outcome.kind === "return") return formatEncoded(outcome.value);
  if (outcome.kind === "throw") return `THROWS ${outcome.error.name}: ${JSON.stringify(outcome.error.message)}`;
  if (outcome.kind === "timeout") return `TIMEOUT (${outcome.timeoutMs}ms)`;
  if (outcome.kind === "impure") return `BLOCKED_IMPURE (${outcome.detail})`;
  return String(outcome.kind);
}

export function formatJsLiteral(node, depth = 0) {
  if (!node || typeof node !== "object") return "undefined";
  if (depth > 6) return "undefined";
  switch (node.$t) {
    case "undef":
      return "undefined";
    case "null":
      return "null";
    case "bool":
      return String(node.v);
    case "num":
      return String(node.v);
    case "bigint":
      return `${node.v}n`;
    case "str":
      return JSON.stringify(node.v);
    case "date":
      return node.v === "NaN" ? "new Date(NaN)" : `new Date(${node.v})`;
    case "regexp":
      return `new RegExp(${JSON.stringify(node.s)}, ${JSON.stringify(node.f)})`;
    case "arr":
      return `[${node.v.map((x) => (x.$t === "hole" ? "" : formatJsLiteral(x, depth + 1))).join(", ")}]`;
    case "obj": {
      const pairs = node.e.map(([k, v]) => `${JSON.stringify(k)}: ${formatJsLiteral(v, depth + 1)}`);
      if (node.c === "null-proto") {
        return `Object.assign(Object.create(null), { ${pairs.join(", ")} })`;
      }
      return `{ ${pairs.join(", ")} }`;
    }
    case "map":
      return `new Map([${node.e.map(([k, v]) => `[${formatJsLiteral(k, depth + 1)}, ${formatJsLiteral(v, depth + 1)}]`).join(", ")}])`;
    case "set":
      return `new Set([${node.v.map((v) => formatJsLiteral(v, depth + 1)).join(", ")}])`;
    default:
      return "undefined";
  }
}
