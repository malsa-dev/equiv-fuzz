import fs from "node:fs";
import path from "node:path";

/**
 * Strip comments and string literals while keeping exact byte offsets so regex matches
 * never trigger on comments or string contents.
 */
export function maskSource(src) {
  const out = [];
  const n = src.length;
  let i = 0;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    // Line comment
    if (ch === "/" && next === "/") {
      out.push("  ");
      i += 2;
      while (i < n && src[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      out.push("  ");
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        out.push(src[i] === "\n" ? "\n" : " ");
        i++;
      }
      if (i < n) {
        out.push("  ");
        i += 2;
      }
      continue;
    }
    // Single / double quoted string
    if (ch === "'" || ch === '"') {
      const q = ch;
      out.push(q);
      i++;
      while (i < n && src[i] !== q) {
        if (src[i] === "\\" && i + 1 < n) {
          out.push("  ");
          i += 2;
        } else {
          out.push(src[i] === "\n" ? "\n" : " ");
          i++;
        }
      }
      if (i < n) {
        out.push(q);
        i++;
      }
      continue;
    }
    // Template literal (simple mask, preserves newlines)
    if (ch === "`") {
      out.push("`");
      i++;
      while (i < n && src[i] !== "`") {
        if (src[i] === "\\" && i + 1 < n) {
          out.push("  ");
          i += 2;
        } else {
          out.push(src[i] === "\n" ? "\n" : " ");
          i++;
        }
      }
      if (i < n) {
        out.push("`");
        i++;
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

function splitTopLevel(str, sep = ",") {
  const parts = [];
  let cur = "";
  let depthParen = 0;
  let depthBrace = 0;
  let depthBrack = 0;
  let depthAngle = 0;
  let quote = null;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && i + 1 < str.length) {
        cur += str[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(") depthParen++;
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
    else if (ch === "{") depthBrace++;
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1);
    else if (ch === "[") depthBrack++;
    else if (ch === "]") depthBrack = Math.max(0, depthBrack - 1);
    else if (ch === "<") depthAngle++;
    else if (ch === ">" && str[i - 1] !== "=") depthAngle = Math.max(0, depthAngle - 1);
    else if (
      ch === sep &&
      depthParen === 0 &&
      depthBrace === 0 &&
      depthBrack === 0 &&
      depthAngle === 0
    ) {
      parts.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim().length > 0) parts.push(cur.trim());
  return parts;
}

function findMatchingParen(src, openIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === "\\" && i + 1 < src.length) {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function parseTypeAnnotation(rawType) {
  if (!rawType) return { kind: "any" };
  let t = rawType.trim().replace(/^readonly\s+/, "");
  if (t.startsWith("(") && t.endsWith(")")) {
    const inner = t.slice(1, -1).trim();
    if (splitTopLevel(inner, "|").length >= 1) t = inner;
  }

  // Union types
  const unionParts = splitTopLevel(t, "|");
  if (unionParts.length > 1) {
    let nullable = false;
    let optional = false;
    const members = [];
    for (const part of unionParts) {
      const p = part.trim();
      if (p === "null") nullable = true;
      else if (p === "undefined") optional = true;
      else members.push(parseTypeAnnotation(p));
    }
    if (members.length === 1) {
      return { ...members[0], nullable: Boolean(members[0].nullable || nullable), optional: Boolean(members[0].optional || optional) };
    }
    return { kind: "union", members, nullable, optional };
  }

  // String / number / boolean literals
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return { kind: "literal", value: t.slice(1, -1) };
  }
  if (/^-?\d+(\.\d+)?$/.test(t)) {
    return { kind: "literal", value: Number(t) };
  }
  if (t === "true" || t === "false") {
    return { kind: "literal", value: t === "true" };
  }

  if (t === "string") return { kind: "string" };
  if (t === "number") return { kind: "number" };
  if (t === "boolean" || t === "bool") return { kind: "boolean" };
  if (t === "bigint") return { kind: "bigint" };
  if (t === "Date") return { kind: "date" };
  if (t === "RegExp") return { kind: "regexp" };
  if (t === "null") return { kind: "literal", value: null };
  if (t === "undefined" || t === "void") return { kind: "literal", value: undefined };

  // Array shorthand T[]
  if (t.endsWith("[]")) {
    return { kind: "array", element: parseTypeAnnotation(t.slice(0, -2)) };
  }
  // Array<T> / ReadonlyArray<T>
  const arrMatch = /^(?:Readonly)?Array<(.+)>$/.exec(t);
  if (arrMatch) {
    return { kind: "array", element: parseTypeAnnotation(arrMatch[1]) };
  }
  // Record<K, V>
  const recMatch = /^Record<(.+)>$/.exec(t);
  if (recMatch) {
    const kv = splitTopLevel(recMatch[1], ",");
    return { kind: "record", valueType: kv[1] ? parseTypeAnnotation(kv[1]) : { kind: "any" } };
  }
  // Inline object type { a: string; b?: number }
  if (t.startsWith("{") && t.endsWith("}")) {
    const inner = t.slice(1, -1).trim();
    const shape = {};
    const fields = splitTopLevel(inner.replace(/;/g, ","), ",");
    for (const f of fields) {
      const fm = /^([A-Za-z_$][A-Za-z0-9_$]*)(\?)?\s*:\s*(.+)$/.exec(f.trim());
      if (fm) {
        shape[fm[1]] = { ...parseTypeAnnotation(fm[3]), optional: Boolean(fm[2]) };
      }
    }
    return { kind: "object", shape };
  }
  if (t === "object" || t === "Object") return { kind: "object", shape: null };
  return { kind: "any" };
}

function inferTypeFromDefault(defaultExpr) {
  if (!defaultExpr) return null;
  const d = defaultExpr.trim();
  if ((d.startsWith('"') && d.endsWith('"')) || (d.startsWith("'") && d.endsWith("'")) || (d.startsWith("`") && d.endsWith("`"))) {
    return { kind: "string" };
  }
  if (/^-?\d+(\.\d+)?$/.test(d)) return { kind: "number" };
  if (d === "true" || d === "false") return { kind: "boolean" };
  if (d.startsWith("[")) return { kind: "array", element: { kind: "any" } };
  if (d.startsWith("{")) return { kind: "object", shape: null };
  return null;
}

function inferHintFromName(name) {
  const n = (name || "").toLowerCase();
  if (/^(is|has|should|can|enable|allow|strict|ignore|trim|case)/.test(n) || n === "flag" || n === "bool") {
    return { kind: "boolean" };
  }
  if (/^(items|list|arr|array|values|rows|entries|nodes|tokens|parts|lines|nums|numbers|strings|keys|tags)$/.test(n) || /(items|list|array|rows|entries|tokens|lines)$/.test(n)) {
    return { kind: "array", element: { kind: "any" } };
  }
  if (/^(opts|options|cfg|config|params|meta|data|obj|record|map|dict|user|headers|env)$/.test(n) || /(opts|options|config|params)$/.test(n)) {
    return { kind: "object", shape: null };
  }
  if (/(email|mail)/.test(n)) return { kind: "string", hint: "email" };
  if (/(url|uri|href|link)/.test(n)) return { kind: "string", hint: "url" };
  if (/(path|file|dir|glob|route)/.test(n)) return { kind: "string", hint: "path" };
  if (/(range|span|slice|interval)/.test(n)) return { kind: "string", hint: "range" };
  if (/(semver|version|ver)/.test(n)) return { kind: "string", hint: "semver" };
  if (/^(s|str|text|input|raw|src|code|line|query|title|name|slug|key|pattern|regex|csv|json|prefix|suffix|sep|delim)$/.test(n) || /(str|text|name|slug|title|input|query|pattern|regex|prefix|suffix)$/.test(n)) {
    return { kind: "string" };
  }
  if (/^(n|x|y|a|b|i|j|k|id|val|num|len|size|min|max|lo|hi|ms|sec|age|port|step|depth|start|end|from|to|idx|index|count|limit|offset|width|height|price|amount|timeout)$/.test(n) || /(count|length|size|limit|offset|index|port|timeout|width|height|depth|amount|price)$/.test(n)) {
    return { kind: "number" };
  }
  return { kind: "any" };
}

function extractJsDocParamTypes(src, declStartIdx) {
  const map = new Map();
  const prefix = src.slice(Math.max(0, declStartIdx - 1200), declStartIdx);
  const blockMatch = /\/\*\*[\s\S]*?\*\/\s*$/.exec(prefix);
  if (!blockMatch) return map;
  const doc = blockMatch[0];
  const re = /@param\s+\{([^}]+)\}\s+(?:\[)?([A-Za-z_$][A-Za-z0-9_$]*)(?:=[^\]]+)?(?:\])?/g;
  let m;
  while ((m = re.exec(doc)) !== null) {
    map.set(m[2], parseTypeAnnotation(m[1]));
  }
  return map;
}

function parseParamList(rawParamStr, jsDocTypes) {
  if (!rawParamStr || !rawParamStr.trim()) return [];
  const rawParams = splitTopLevel(rawParamStr, ",");
  const params = [];
  for (const raw of rawParams) {
    if (!raw) continue;
    let p = raw.trim();
    const rest = p.startsWith("...");
    if (rest) p = p.slice(3).trim();

    // Split default value at top level '='
    let defaultExpr = null;
    const eqParts = splitTopLevel(p, "=");
    if (eqParts.length > 1) {
      p = eqParts[0].trim();
      defaultExpr = eqParts.slice(1).join("=").trim();
    }

    // Split TS type annotation at top level ':'
    let typeStr = null;
    const colonParts = splitTopLevel(p, ":");
    if (colonParts.length > 1) {
      p = colonParts[0].trim();
      typeStr = colonParts.slice(1).join(":").trim();
    }

    let optional = defaultExpr !== null;
    if (p.endsWith("?")) {
      optional = true;
      p = p.slice(0, -1).trim();
    }

    const destructured = p.startsWith("{") || p.startsWith("[");
    const name = destructured ? (p.startsWith("{") ? "opts" : "items") : p;

    let typeSpec = null;
    if (typeStr) {
      typeSpec = parseTypeAnnotation(typeStr);
    } else if (jsDocTypes.has(name)) {
      typeSpec = jsDocTypes.get(name);
    } else if (destructured) {
      if (p.startsWith("{")) {
        const inner = p.slice(1, -1).trim();
        const shape = {};
        for (const f of splitTopLevel(inner, ",")) {
          const fm = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*=\s*(.+))?/.exec(f.trim());
          if (fm) {
            shape[fm[1]] = inferTypeFromDefault(fm[2]) || inferHintFromName(fm[1]);
          }
        }
        typeSpec = { kind: "object", shape };
      } else {
        typeSpec = { kind: "array", element: { kind: "any" } };
      }
    } else {
      typeSpec = inferTypeFromDefault(defaultExpr) || inferHintFromName(name);
    }

    params.push({
      name,
      optional,
      rest,
      hasDefault: defaultExpr !== null,
      type: typeSpec,
    });
  }
  return params;
}

export function extractExportedFunctions(src) {
  const masked = maskSource(src);
  const found = new Map();

  // 1. export [default] [async] function [name](...)
  const fnRe = /\bexport\s+(default\s+)?(async\s+)?function\s*(\*\s*)?([A-Za-z_$][A-Za-z0-9_$]*)?\s*(?:<[^>{}()]+>\s*)?\(/g;
  let m;
  while ((m = fnRe.exec(masked)) !== null) {
    const isDefault = Boolean(m[1]);
    const isAsync = Boolean(m[2]);
    const isGenerator = Boolean(m[3]);
    if (isGenerator) continue;
    const exportName = isDefault ? "default" : m[4];
    if (!exportName) continue;
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingParen(src, openIdx);
    if (closeIdx === -1) continue;
    const rawParams = src.slice(openIdx + 1, closeIdx);
    const jsDoc = extractJsDocParamTypes(src, m.index);
    found.set(exportName, {
      name: exportName,
      displayName: isDefault && m[4] ? `default (${m[4]})` : exportName,
      isAsync,
      isDefault,
      params: parseParamList(rawParams, jsDoc),
    });
  }

  // 2. export const/let/var name = [async] (...) =>  OR  function(...)
  const varFnRe = /\bexport\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(async\s+)?(?:function\s*(?:[A-Za-z_$][A-Za-z0-9_$]*)?\s*)?(?:<[^>{}()]+>\s*)?\(/g;
  while ((m = varFnRe.exec(masked)) !== null) {
    const name = m[1];
    if (found.has(name)) continue;
    const isAsync = Boolean(m[2]);
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingParen(src, openIdx);
    if (closeIdx === -1) continue;
    // Confirm it's followed by => or { (with optional TS return type)
    const tail = masked.slice(closeIdx + 1, closeIdx + 120).trim();
    const isFunc = /^(:[^=>{]+)?(=>|\{)/.test(tail);
    if (!isFunc) continue;
    const rawParams = src.slice(openIdx + 1, closeIdx);
    const jsDoc = extractJsDocParamTypes(src, m.index);
    found.set(name, {
      name,
      displayName: name,
      isAsync,
      isDefault: false,
      params: parseParamList(rawParams, jsDoc),
    });
  }

  // 3. export const name = [async] singleArg => ...
  const singleArrowRe = /\bexport\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(async\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*=>/g;
  while ((m = singleArrowRe.exec(masked)) !== null) {
    const name = m[1];
    if (found.has(name)) continue;
    const jsDoc = extractJsDocParamTypes(src, m.index);
    found.set(name, {
      name,
      displayName: name,
      isAsync: Boolean(m[2]),
      isDefault: false,
      params: parseParamList(m[3], jsDoc),
    });
  }

  // 4. Local function declarations later exported via `export { a, b }` or `module.exports = { a, b }`
  const localFns = new Map();
  const localFnRe = /(?:^|[;\n])\s*(async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>{}()]+>\s*)?\(/g;
  while ((m = localFnRe.exec(masked)) !== null) {
    const name = m[2];
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingParen(src, openIdx);
    if (closeIdx === -1) continue;
    const rawParams = src.slice(openIdx + 1, closeIdx);
    const jsDoc = extractJsDocParamTypes(src, m.index);
    localFns.set(name, {
      name,
      displayName: name,
      isAsync: Boolean(m[1]),
      isDefault: false,
      params: parseParamList(rawParams, jsDoc),
    });
  }

  const exportBlockRe = /\bexport\s*\{([^}]+)\}/g;
  while ((m = exportBlockRe.exec(masked)) !== null) {
    for (const item of m[1].split(",")) {
      const im = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/.exec(item.trim());
      if (!im) continue;
      const localName = im[1];
      const exportName = im[2] || localName;
      if (!found.has(exportName) && localFns.has(localName)) {
        found.set(exportName, { ...localFns.get(localName), name: exportName, displayName: exportName });
      }
    }
  }

  const cjsObjRe = /\bmodule\.exports\s*=\s*\{([^}]+)\}/g;
  while ((m = cjsObjRe.exec(masked)) !== null) {
    for (const item of m[1].split(",")) {
      const im = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*))?$/.exec(item.trim());
      if (!im) continue;
      const exportName = im[1];
      const localName = im[2] || exportName;
      if (!found.has(exportName) && localFns.has(localName)) {
        found.set(exportName, { ...localFns.get(localName), name: exportName, displayName: exportName });
      }
    }
  }

  const cjsAssignRe = /\b(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(async\s+)?(?:function\s*(?:[A-Za-z_$][A-Za-z0-9_$]*)?\s*)?\(/g;
  while ((m = cjsAssignRe.exec(masked)) !== null) {
    const name = m[1];
    if (found.has(name)) continue;
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingParen(src, openIdx);
    if (closeIdx === -1) continue;
    const rawParams = src.slice(openIdx + 1, closeIdx);
    const jsDoc = extractJsDocParamTypes(src, m.index);
    found.set(name, {
      name,
      displayName: name,
      isAsync: Boolean(m[2]),
      isDefault: false,
      params: parseParamList(rawParams, jsDoc),
    });
  }

  return [...found.values()];
}

const IMPURE_PATTERNS = [
  { re: /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync|mkdir|mkdirSync|rename|renameSync|copyFile|copyFileSync|chmod|chmodSync|truncate|truncateSync)\s*\(/, reason: "filesystem write API" },
  { re: /\b(?:child_process|execSync|execFileSync|spawnSync)\b/, reason: "child_process execution" },
  { re: /\b(?:exec|execFile|spawn|fork)\s*\(/, reason: "process execution call" },
  { re: /\b(?:fetch|XMLHttpRequest|WebSocket)\s*\(/, reason: "network request API" },
  { re: /\b(?:http|https|net|tls|dgram)\.(?:request|get|connect|createServer|createConnection)\b/, reason: "network socket API" },
  { re: /\bprocess\.(?:exit|kill|abort|chdir)\s*\(/, reason: "process control API" },
  { re: /\b(?:prisma|mongoose|knex|sequelize|pg|mysql|sqlite)\b/, reason: "database client reference" },
];

const NONDET_PATTERNS = [
  { re: /\bMath\.random\s*\(/, reason: "Math.random()" },
  { re: /\bDate\.now\s*\(/, reason: "Date.now()" },
  { re: /\bnew\s+Date\s*\(\s*\)/, reason: "new Date()" },
  { re: /\bcrypto\.random(?:UUID|Bytes|Int)\s*\(/, reason: "crypto random API" },
];

export function checkPurity(src) {
  const masked = maskSource(src);
  const impureReasons = [];
  for (const p of IMPURE_PATTERNS) {
    if (p.re.test(masked)) impureReasons.push(p.reason);
  }
  const nondetReasons = [];
  for (const p of NONDET_PATTERNS) {
    if (p.re.test(masked)) nondetReasons.push(p.reason);
  }
  return {
    impure: impureReasons.length > 0,
    impureReasons,
    nondeterministic: nondetReasons.length > 0,
    nondetReasons,
  };
}

/**
 * Safe, zero-eval JS literal parser for mining domain seed inputs from existing test files.
 */
function parseLiteral(expr) {
  const s = expr.trim();
  if (!s) return { ok: false };
  if (s === "undefined") return { ok: true, value: undefined };
  if (s === "null") return { ok: true, value: null };
  if (s === "true") return { ok: true, value: true };
  if (s === "false") return { ok: true, value: false };
  if (s === "NaN") return { ok: true, value: Number.NaN };
  if (s === "Infinity") return { ok: true, value: Infinity };
  if (s === "-Infinity") return { ok: true, value: -Infinity };
  if (s === "-0") return { ok: true, value: -0 };
  if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(s)) {
    return { ok: true, value: Number(s) };
  }
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      const normalized = s.startsWith("'")
        ? `"${s.slice(1, -1).replace(/\\'/g, "'").replace(/(?<!\\)"/g, '\\"')}"`
        : s;
      return { ok: true, value: JSON.parse(normalized) };
    } catch {
      return { ok: false };
    }
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return { ok: true, value: [] };
    const items = splitTopLevel(inner, ",");
    if (items.length > 32) return { ok: false };
    const out = [];
    for (const item of items) {
      const parsed = parseLiteral(item);
      if (!parsed.ok) return { ok: false };
      out.push(parsed.value);
    }
    return { ok: true, value: out };
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return { ok: true, value: {} };
    const entries = splitTopLevel(inner, ",");
    if (entries.length > 24) return { ok: false };
    const out = {};
    for (const entry of entries) {
      const kv = splitTopLevel(entry, ":");
      if (kv.length < 2) return { ok: false };
      let k = kv[0].trim();
      if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) {
        k = k.slice(1, -1);
      } else if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k)) {
        return { ok: false };
      }
      const val = parseLiteral(kv.slice(1).join(":"));
      if (!val.ok) return { ok: false };
      out[k] = val.value;
    }
    return { ok: true, value: out };
  }
  return { ok: false };
}

function collectTestFiles(rootDir, maxFiles = 120) {
  const results = [];
  const skipDirs = new Set(["node_modules", ".git", "dist", "build", "coverage", ".next", ".equiv-fuzz"]);
  function walk(dir, depth) {
    if (depth > 5 || results.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= maxFiles) break;
      if (ent.isDirectory()) {
        if (!skipDirs.has(ent.name)) walk(path.join(dir, ent.name), depth + 1);
      } else if (ent.isFile()) {
        const lower = ent.name.toLowerCase();
        if (
          /\.(?:test|spec)\.(?:m|c)?[jt]sx?$/.test(lower) ||
          ((dir.includes(`${path.sep}test`) || dir.includes(`${path.sep}__tests__`)) && /\.(?:m|c)?[jt]sx?$/.test(lower))
        ) {
          results.push(path.join(dir, ent.name));
        }
      }
    }
  }
  walk(rootDir, 0);
  return results;
}

export function mineTestSeeds(repoRoot, fnNames) {
  const seedMap = new Map();
  for (const name of fnNames) seedMap.set(name, []);
  if (!repoRoot || fnNames.length === 0) return seedMap;

  const validNames = fnNames.filter((n) => n && n !== "default" && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(n));
  if (validNames.length === 0) return seedMap;

  const files = collectTestFiles(repoRoot);
  const callRe = new RegExp(`\\b(${validNames.join("|")})\\s*\\(`, "g");

  for (const file of files) {
    let content;
    try {
      const st = fs.statSync(file);
      if (st.size > 512 * 1024) continue;
      content = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const maskedContent = maskSource(content);
    callRe.lastIndex = 0;
    let m;
    while ((m = callRe.exec(maskedContent)) !== null) {
      const fnName = m[1];
      const bucket = seedMap.get(fnName);
      if (!bucket || bucket.length >= 40) continue;
      // Skip declaration sites like `function fnName(`
      const before = maskedContent.slice(Math.max(0, m.index - 20), m.index);
      if (/\bfunction\s+$/.test(before)) continue;
      const openIdx = m.index + m[0].length - 1;
      const closeIdx = findMatchingParen(content, openIdx);
      if (closeIdx === -1 || closeIdx - openIdx > 400) continue;
      const rawArgs = content.slice(openIdx + 1, closeIdx).trim();
      if (!rawArgs) {
        bucket.push([]);
        continue;
      }
      const parts = splitTopLevel(rawArgs, ",");
      const parsedArgs = [];
      let allOk = true;
      for (const part of parts) {
        const parsed = parseLiteral(part);
        if (!parsed.ok) {
          allOk = false;
          break;
        }
        parsedArgs.push(parsed.value);
      }
      if (allOk) bucket.push(parsedArgs);
    }
  }
  return seedMap;
}
