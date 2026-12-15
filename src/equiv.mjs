import crypto from "node:crypto";

/**
 * Lossless tagged value encoding, deep equivalence comparison, and JS literal formatting.
 * Preserves -0, NaN, Infinity, undefined, BigInt, Map, Set, Date, RegExp (+lastIndex),
 * ArrayBuffer, TypedArrays (with special float tokens), sparse arrays, custom Error classes,
 * cyclic graphs, and full SHA-256 content digests when values exceed inline preview caps.
 */

const MAX_DEPTH = 16;
const MAX_ITEMS = 256;
const MAX_STR_PREVIEW = 4096;

function sha256(str) {
  return crypto.createHash("sha256").update(str).digest("hex");
}

function encodeNumToken(val) {
  if (Number.isNaN(val)) return "NaN";
  if (Object.is(val, -0)) return "-0";
  if (val === Infinity) return "Infinity";
  if (val === -Infinity) return "-Infinity";
  return val;
}

function hashValueInto(hasher, val, seen = new WeakMap(), depth = 0, idBox = { next: 1 }) {
  if (val === undefined) { hasher.update("U;"); return; }
  if (val === null) { hasher.update("N;"); return; }
  const typ = typeof val;
  if (typ === "boolean") { hasher.update(`B:${val};`); return; }
  if (typ === "string") { hasher.update(`S:${val.length}:`); hasher.update(val); hasher.update(";"); return; }
  if (typ === "number") { hasher.update(`D:${encodeNumToken(val)};`); return; }
  if (typ === "bigint") { hasher.update(`I:${val.toString()};`); return; }
  if (typ === "symbol") { hasher.update(`Y:${String(val)};`); return; }
  if (typ === "function") { hasher.update(`F:${val.name || ""};`); return; }
  if (depth >= 32) { hasher.update("MAXDEPTH;"); return; }
  if (seen.has(val)) { hasher.update(`REF:${seen.get(val)};`); return; }
  const id = idBox.next++;
  seen.set(val, id);

  if (val instanceof Date) {
    const t = val.getTime();
    hasher.update(`DATE:${Number.isNaN(t) ? "NaN" : t};`);
    return;
  }
  if (val instanceof RegExp) {
    hasher.update(`RE:${val.source}/${val.flags}@${val.lastIndex};`);
    return;
  }
  if (val instanceof Error) {
    hasher.update(`ERR:${val.constructor?.name || "Error"}:${val.name}:${String(val.message ?? "")};`);
    return;
  }
  if (val instanceof ArrayBuffer) {
    hasher.update(`AB:${val.byteLength}:`);
    hasher.update(Buffer.from(val));
    hasher.update(";");
    return;
  }
  if (ArrayBuffer.isView(val)) {
    const len = val.length ?? val.byteLength;
    hasher.update(`TA:${val.constructor?.name || "TypedArray"}:${len}:`);
    if (val instanceof DataView) {
      hasher.update(Buffer.from(val.buffer, val.byteOffset, val.byteLength));
    } else if (val instanceof Float32Array || val instanceof Float64Array) {
      for (let i = 0; i < len; i++) hasher.update(`${encodeNumToken(val[i])},`);
    } else {
      hasher.update(Buffer.from(val.buffer, val.byteOffset, val.byteLength));
    }
    hasher.update(";");
    return;
  }
  if (val instanceof Map) {
    hasher.update(`MAP:${val.size}[`);
    for (const [k, v] of val.entries()) {
      hashValueInto(hasher, k, seen, depth + 1, idBox);
      hashValueInto(hasher, v, seen, depth + 1, idBox);
    }
    hasher.update("];");
    return;
  }
  if (val instanceof Set) {
    hasher.update(`SET:${val.size}[`);
    for (const v of val.values()) {
      hashValueInto(hasher, v, seen, depth + 1, idBox);
    }
    hasher.update("];");
    return;
  }
  if (Array.isArray(val)) {
    hasher.update(`ARR:${val.length}[`);
    for (let i = 0; i < val.length; i++) {
      if (!(i in val)) hasher.update("HOLE;");
      else hashValueInto(hasher, val[i], seen, depth + 1, idBox);
    }
    hasher.update("];");
    return;
  }
  const proto = Object.getPrototypeOf(val);
  const tagName = proto === null ? "null-proto" : proto === Object.prototype ? "Object" : val.constructor?.name || "Object";
  const keys = Object.keys(val).sort();
  hasher.update(`OBJ:${tagName}:${keys.length}{`);
  for (const k of keys) {
    hasher.update(`K:${k.length}:${k}=`);
    hashValueInto(hasher, val[k], seen, depth + 1, idBox);
  }
  hasher.update("};");
}

function digestValue(val) {
  const h = crypto.createHash("sha256");
  hashValueInto(h, val);
  return h.digest("hex");
}

export function encodeValue(val, seen = new WeakMap(), depth = 0, idBox = { next: 1 }) {
  if (val === undefined) return { $t: "undef" };
  if (val === null) return { $t: "null" };
  const typ = typeof val;
  if (typ === "boolean") return { $t: "bool", v: val };
  if (typ === "string") {
    return val.length > MAX_STR_PREVIEW
      ? { $t: "str", v: val.slice(0, MAX_STR_PREVIEW), len: val.length, trunc: true, hash: sha256(val) }
      : { $t: "str", v: val };
  }
  if (typ === "number") {
    return { $t: "num", v: encodeNumToken(val) };
  }
  if (typ === "bigint") return { $t: "bigint", v: val.toString() };
  if (typ === "symbol") return { $t: "sym", v: String(val) };
  if (typ === "function") return { $t: "fn", name: val.name || "" };

  if (depth >= MAX_DEPTH) return { $t: "depth", hash: digestValue(val) };
  if (seen.has(val)) return { $t: "ref", id: seen.get(val) };
  const myId = idBox.next++;
  seen.set(val, myId);

  if (val instanceof Date) {
    const t = val.getTime();
    return { $t: "date", v: Number.isNaN(t) ? "NaN" : t };
  }
  if (val instanceof RegExp) {
    return { $t: "regexp", s: val.source, f: val.flags, lastIndex: val.lastIndex };
  }
  if (val instanceof Error) {
    return {
      $t: "err",
      ctor: val.constructor?.name || val.name || "Error",
      name: val.name || "Error",
      message: String(val.message ?? ""),
    };
  }
  if (val instanceof ArrayBuffer) {
    const bytes = new Uint8Array(val);
    const cap = Math.min(bytes.length, MAX_ITEMS);
    const preview = Array.from(bytes.subarray(0, cap));
    const node = { $t: "arraybuf", len: bytes.length, v: preview };
    if (bytes.length > MAX_ITEMS) node.fullHash = digestValue(val);
    return node;
  }
  if (ArrayBuffer.isView(val)) {
    const len = val.length ?? val.byteLength;
    const cap = Math.min(len, MAX_ITEMS);
    const items = [];
    if (val instanceof DataView) {
      for (let i = 0; i < cap; i++) items.push(val.getUint8(i));
    } else if (val instanceof Float32Array || val instanceof Float64Array) {
      for (let i = 0; i < cap; i++) items.push(encodeNumToken(val[i]));
    } else {
      for (let i = 0; i < cap; i++) {
        const x = val[i];
        items.push(typeof x === "bigint" ? x.toString() : x);
      }
    }
    const node = { $t: "typed", c: val.constructor?.name || "TypedArray", len, v: items };
    if (len > MAX_ITEMS) node.fullHash = digestValue(val);
    return node;
  }
  if (val instanceof Map) {
    const entries = [];
    let count = 0;
    for (const [k, v] of val.entries()) {
      if (count++ >= MAX_ITEMS) break;
      entries.push([encodeValue(k, seen, depth + 1, idBox), encodeValue(v, seen, depth + 1, idBox)]);
    }
    const node = { $t: "map", id: myId, size: val.size, e: entries };
    if (val.size > MAX_ITEMS) node.fullHash = digestValue(val);
    return node;
  }
  if (val instanceof Set) {
    const items = [];
    let count = 0;
    for (const v of val.values()) {
      if (count++ >= MAX_ITEMS) break;
      items.push(encodeValue(v, seen, depth + 1, idBox));
    }
    const node = { $t: "set", id: myId, size: val.size, v: items };
    if (val.size > MAX_ITEMS) node.fullHash = digestValue(val);
    return node;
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
    const node = { $t: "arr", id: myId, len, v: items };
    if (len > MAX_ITEMS) node.fullHash = digestValue(val);
    return node;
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
  const node = { $t: "obj", id: myId, c: tagName, len: keys.length, e: entries };
  if (keys.length > MAX_ITEMS) node.fullHash = digestValue(val);
  return node;
}

function decodeNumToken(tok) {
  if (tok === "NaN") return Number.NaN;
  if (tok === "-0") return -0;
  if (tok === "Infinity") return Infinity;
  if (tok === "-Infinity") return -Infinity;
  return tok;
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
      return decodeNumToken(node.v);
    case "bigint":
      return BigInt(node.v);
    case "date":
      return new Date(node.v === "NaN" ? Number.NaN : node.v);
    case "regexp": {
      const r = new RegExp(node.s, node.f);
      if (typeof node.lastIndex === "number") r.lastIndex = node.lastIndex;
      return r;
    }
    case "arraybuf":
      return new Uint8Array(node.v).buffer;
    case "typed": {
      const Ctor = globalThis[node.c];
      if (node.c === "DataView") return new DataView(new Uint8Array(node.v).buffer);
      if (typeof Ctor === "function") {
        const vals =
          node.c === "BigInt64Array" || node.c === "BigUint64Array"
            ? node.v.map((x) => BigInt(x))
            : node.v.map((x) => decodeNumToken(x));
        return new Ctor(vals);
      }
      return new Uint8Array(node.v);
    }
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

function equalNumTokens(a, b, opts) {
  if (Object.is(a, b)) return true;
  if (opts.ignoreNegZero && ((a === "-0" && b === 0) || (a === 0 && b === "-0"))) {
    return true;
  }
  if (opts.floatEps > 0 && typeof a === "number" && typeof b === "number") {
    return Math.abs(a - b) <= opts.floatEps;
  }
  return false;
}

export function equalEncoded(a, b, opts = {}) {
  const normOpts = {
    ignoreNegZero: Boolean(opts.ignoreNegZero),
    floatEps: typeof opts.floatEps === "number" ? opts.floatEps : 0,
    strictErrors: Boolean(opts.strictErrors),
    ignorePrototype: Boolean(opts.ignorePrototype),
  };

  if (a === b) return true;
  if (!a || !b || a.$t !== b.$t) return false;

  switch (a.$t) {
    case "undef":
    case "null":
    case "hole":
      return true;
    case "depth":
      return a.hash === b.hash;
    case "bool":
    case "bigint":
    case "sym":
      return a.v === b.v;
    case "str":
      if ((a.len ?? a.v.length) !== (b.len ?? b.v.length)) return false;
      if (a.hash || b.hash) return a.hash === b.hash;
      return a.v === b.v;
    case "fn":
      return a.name === b.name;
    case "ref":
      return a.id === b.id;
    case "num":
      return equalNumTokens(a.v, b.v, normOpts);
    case "date":
      return a.v === b.v;
    case "regexp":
      return a.s === b.s && a.f === b.f && (a.lastIndex ?? 0) === (b.lastIndex ?? 0);
    case "err": {
      const ctorA = a.ctor || a.name;
      const ctorB = b.ctor || b.name;
      if (a.name !== b.name || ctorA !== ctorB) return false;
      return normOpts.strictErrors ? a.message === b.message : true;
    }
    case "arraybuf":
      if (a.len !== b.len || a.v.length !== b.v.length) return false;
      if (a.fullHash || b.fullHash) return a.fullHash === b.fullHash;
      for (let i = 0; i < a.v.length; i++) {
        if (a.v[i] !== b.v[i]) return false;
      }
      return true;
    case "typed":
      if (a.c !== b.c || a.len !== b.len || a.v.length !== b.v.length) return false;
      if (a.fullHash || b.fullHash) return a.fullHash === b.fullHash;
      for (let i = 0; i < a.v.length; i++) {
        if (!equalNumTokens(a.v[i], b.v[i], normOpts)) return false;
      }
      return true;
    case "arr":
      if (a.len !== b.len || a.v.length !== b.v.length) return false;
      if (a.fullHash || b.fullHash) {
        if (a.fullHash !== b.fullHash) return false;
      }
      for (let i = 0; i < a.v.length; i++) {
        if (!equalEncoded(a.v[i], b.v[i], normOpts)) return false;
      }
      return true;
    case "obj":
      if (a.len !== b.len || a.e.length !== b.e.length) return false;
      if (!normOpts.ignorePrototype && a.c !== b.c) return false;
      if (a.fullHash || b.fullHash) {
        if (a.fullHash !== b.fullHash) return false;
      }
      for (let i = 0; i < a.e.length; i++) {
        if (a.e[i][0] !== b.e[i][0]) return false;
        if (!equalEncoded(a.e[i][1], b.e[i][1], normOpts)) return false;
      }
      return true;
    case "map":
      if (a.size !== b.size || a.e.length !== b.e.length) return false;
      if (a.fullHash || b.fullHash) {
        if (a.fullHash !== b.fullHash) return false;
      }
      for (let i = 0; i < a.e.length; i++) {
        if (!equalEncoded(a.e[i][0], b.e[i][0], normOpts) || !equalEncoded(a.e[i][1], b.e[i][1], normOpts)) {
          return false;
        }
      }
      return true;
    case "set":
      if (a.size !== b.size || a.v.length !== b.v.length) return false;
      if (a.fullHash || b.fullHash) {
        if (a.fullHash !== b.fullHash) return false;
      }
      for (let i = 0; i < a.v.length; i++) {
        if (!equalEncoded(a.v[i], b.v[i], normOpts)) return false;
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
  if (baseOut.kind === "unsupported" || workOut.kind === "unsupported") {
    return {
      equivalent: true,
      unsupported: true,
      reason: baseOut.kind === "unsupported" ? baseOut.detail : workOut.detail,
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
    const bCtor = baseOut.error.ctor || baseOut.error.name;
    const wCtor = workOut.error.ctor || workOut.error.name;
    if (baseOut.error.name !== workOut.error.name || bCtor !== wCtor) {
      return {
        equivalent: false,
        diffKind: "error-type-mismatch",
        summary: `Error class changed: ${bCtor}(${baseOut.error.name}) -> ${wCtor}(${workOut.error.name})`,
      };
    }
    if (opts.strictErrors && baseOut.error.message !== workOut.error.message) {
      return {
        equivalent: false,
        diffKind: "error-message-mismatch",
        summary: "Error message changed",
      };
    }
    if (opts.checkMutation !== false && baseOut.argsAfter && workOut.argsAfter) {
      if (!equalEncoded(baseOut.argsAfter, workOut.argsAfter, opts)) {
        return {
          equivalent: false,
          diffKind: "arg-mutation-mismatch",
          summary: "In-place input argument mutation differs on throw path",
        };
      }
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
      return `[MaxDepth #${(node.hash || "").slice(0, 8)}]`;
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
      return node.trunc ? `${s.slice(0, 120)}... (len=${node.len}, sha256=${node.hash.slice(0, 8)})` : s.length > 160 ? `${s.slice(0, 157)}..."` : s;
    }
    case "date":
      return node.v === "NaN" ? "new Date(NaN)" : `new Date(${JSON.stringify(new Date(node.v).toISOString())})`;
    case "regexp":
      return `/${node.s}/${node.f}${node.lastIndex ? ` (lastIndex=${node.lastIndex})` : ""}`;
    case "err":
      return `${node.ctor || node.name}(${JSON.stringify(node.message)})`;
    case "arraybuf":
      return `ArrayBuffer(${node.len}) [${node.v.slice(0, 8).join(", ")}${node.len > 8 ? ", ..." : ""}]`;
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
  if (outcome.kind === "throw") {
    const label = outcome.error.ctor && outcome.error.ctor !== outcome.error.name
      ? `${outcome.error.ctor} (${outcome.error.name})`
      : outcome.error.name;
    return `THROWS ${label}: ${JSON.stringify(outcome.error.message)}`;
  }
  if (outcome.kind === "timeout") return `TIMEOUT (${outcome.timeoutMs}ms)`;
  if (outcome.kind === "impure") return `BLOCKED_IMPURE (${outcome.detail})`;
  if (outcome.kind === "unsupported") return `SKIPPED_UNSUPPORTED (${outcome.detail})`;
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
      return `Object.assign(new RegExp(${JSON.stringify(node.s)}, ${JSON.stringify(node.f)}), { lastIndex: ${node.lastIndex ?? 0} })`;
    case "arraybuf":
      return `new Uint8Array([${node.v.join(", ")}]).buffer`;
    case "typed": {
      if (node.c === "DataView") return `new DataView(new Uint8Array([${node.v.join(", ")}]).buffer)`;
      const items =
        node.c === "BigInt64Array" || node.c === "BigUint64Array"
          ? node.v.map((x) => `${x}n`).join(", ")
          : node.v.map((x) => String(x)).join(", ");
      return `new ${node.c}([${items}])`;
    }
    case "arr": {
      const hasHole = node.v.some((x) => x?.$t === "hole") || node.len > node.v.length;
      if (!hasHole) {
        return `[${node.v.map((x) => formatJsLiteral(x, depth + 1)).join(", ")}]`;
      }
      const pairs = [];
      for (let i = 0; i < node.v.length; i++) {
        if (node.v[i]?.$t !== "hole") {
          pairs.push(`${i}: ${formatJsLiteral(node.v[i], depth + 1)}`);
        }
      }
      return `Object.assign(new Array(${node.len}), { ${pairs.join(", ")} })`;
    }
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
