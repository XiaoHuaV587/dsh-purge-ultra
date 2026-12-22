/**
 * AST-backed anchor matching. The matcher parses the target and the needle into
 * real JavaScript syntax trees, compares normalized node shapes, and replaces
 * the matched source ranges. Comments inside a matched range block the match.
 */
import { createRequire } from "node:module";
import { tokenizeJs } from "./anchor-structure.js";

const require = createRequire(import.meta.url);
let acornModule = /** @type {any} */ (undefined);
let acornTried = false;
let yamlModule = /** @type {any} */ (undefined);
let yamlTried = false;

/** @returns {any} */
function getAcorn() {
  if (!acornTried) {
    acornTried = true;
    try { acornModule = require("acorn"); } catch { acornModule = null; }
  }
  return acornModule;
}

/** @returns {any} */
function getYaml() {
  if (!yamlTried) {
    yamlTried = true;
    try { yamlModule = require("yaml"); } catch { yamlModule = null; }
  }
  return yamlModule;
}

/**
 * @param {any} node
 * @returns {any}
 */
function normalizeAst(node) {
  if (Array.isArray(node)) return node.map((item) => normalizeAst(item));
  if (node === null || typeof node !== "object") {
    if (typeof node === "bigint") return `BigInt:${node.toString()}`;
    return node;
  }
  if (node instanceof RegExp) return { regex: node.source, flags: node.flags };
  if (node.type === "Literal") {
    if (node.regex) return { type: "Literal", regex: { pattern: node.regex.pattern, flags: node.regex.flags } };
    return { type: "Literal", value: typeof node.value === "bigint" ? node.value.toString() : node.value };
  }
  if (node.type === "TemplateElement") {
    return { type: "TemplateElement", value: { raw: node.value.raw, cooked: node.value.cooked }, tail: node.tail };
  }
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "start" || key === "end" || key === "loc" || key === "range" || key === "raw") continue;
    out[key] = normalizeAst(value);
  }
  return out;
}

/**
 * @param {any} value
 * @returns {string}
 */
function stableKey(value) {
  return JSON.stringify(value, (_key, item) => {
    if (typeof item === "bigint") return `BigInt:${item.toString()}`;
    return item;
  });
}

/**
 * @param {string} value
 * @param {string} raw
 * @returns {string}
 */
function quoteJsString(value, raw) {
  if (raw.startsWith("'")) {
    let out = "'";
    for (const char of value) {
      if (char === "\\") out += "\\\\";
      else if (char === "'") out += "\\'";
      else if (char === "\n") out += "\\n";
      else if (char === "\r") out += "\\r";
      else if (char === "\t") out += "\\t";
      else if (char === "\u2028") out += "\\u2028";
      else if (char === "\u2029") out += "\\u2029";
      else out += char;
    }
    return `${out}'`;
  }
  return JSON.stringify(value);
}

/**
 * @param {any} node
 * @param {any} doc
 * @returns {any}
 */
function yamlValue(node, doc) {
  if (!node || typeof node !== "object") return node;
  if (typeof node.toJS === "function") return node.toJS(doc);
  return node.value;
}

/**
 * @param {string} source
 * @param {string} needle
 * @param {string} written
 * @returns {string|null}
 */
export function yamlAnchorReplace(source, needle, written) {
  if (!needle || !written || needle === written) return null;
  const YAML = getYaml();
  if (!YAML) return null;
  let sourceDoc;
  let needleDoc;
  try {
    sourceDoc = YAML.parseDocument(source, { strict: false, keepSourceTokens: true });
    needleDoc = YAML.parseDocument(needle, { strict: false });
  } catch {
    return null;
  }
  if (sourceDoc.errors.length > 0 || needleDoc.errors.length > 0) return null;
  /** @type {any[]} */
  const nodes = [];
  /** @type {any[]} */
  const maps = [];
  /** @type {any[]} */
  const seqs = [];
  /** @param {any} node */
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    const kind = node.constructor?.name;
    if (kind === "Pair") {
      if (node.key) walk(node.key);
      if (node.value) walk(node.value);
      return;
    }
    if (typeof node.type === "string") nodes.push(node);
    if (kind === "YAMLMap") {
      maps.push(node);
      for (const pair of node.items ?? []) walk(pair);
      return;
    }
    if (kind === "YAMLSeq") {
      seqs.push(node);
      for (const item of node.items ?? []) walk(item);
      return;
    }
    if (node.value && typeof node.value === "object") walk(node.value);
  };
  walk(sourceDoc.contents);
  /** @type {Array<[number,number]>} */
  const matches = [];
  const contents = /** @type {any} */ (needleDoc.contents);
  const kind = contents?.constructor?.name;
  if (kind === "YAMLMap") {
    const wanted = (contents.items ?? []).map((/** @type {any} */ pair) => ({
      key: stableKey(yamlValue(pair.key, needleDoc)),
      value: stableKey(yamlValue(pair.value, needleDoc)),
    }));
    for (const map of maps) {
      const items = map.items ?? [];
      for (let i = 0; i <= items.length - wanted.length; i += 1) {
        let equal = true;
        for (let j = 0; j < wanted.length; j += 1) {
          const pair = items[i + j];
          if (stableKey(yamlValue(pair.key, sourceDoc)) !== wanted[j].key || stableKey(yamlValue(pair.value, sourceDoc)) !== wanted[j].value) {
            equal = false;
            break;
          }
        }
        if (!equal) continue;
        const first = items[i];
        const last = items[i + wanted.length - 1];
        if (first?.key?.range && last?.value?.range) matches.push([first.key.range[0], last.value.range[1]]);
      }
    }
  } else if (kind === "YAMLSeq") {
    const wanted = (contents.items ?? []).map((/** @type {any} */ item) => stableKey(yamlValue(item, needleDoc)));
    for (const seq of seqs) {
      const items = seq.items ?? [];
      for (let i = 0; i <= items.length - wanted.length; i += 1) {
        let equal = true;
        for (let j = 0; j < wanted.length; j += 1) {
          if (stableKey(yamlValue(items[i + j], sourceDoc)) !== wanted[j]) { equal = false; break; }
        }
        if (!equal) continue;
        const first = items[i];
        const last = items[i + wanted.length - 1];
        if (first?.range && last?.range) matches.push([first.range[0], last.range[1]]);
      }
    }
  } else if (typeof contents?.value === "string" || typeof contents?.value === "number" || typeof contents?.value === "boolean") {
    const wanted = stableKey(yamlValue(contents, needleDoc));
    for (const node of nodes) {
      if (typeof node.value !== "string" && typeof node.value !== "number" && typeof node.value !== "boolean") continue;
      if (stableKey(yamlValue(node, sourceDoc)) !== wanted) continue;
      if (Array.isArray(node.range)) matches.push([node.range[0], node.range[1]]);
    }
  }
  if (matches.length === 0) return null;
  const leading = needle.match(/^[ \t]*/)?.[0] ?? "";
  const trailing = needle.match(/[ \t]*$/)?.[0] ?? "";
  /** @type {Array<[number,number]>} */
  const edits = [];
  for (const [rawStart, rawEnd] of matches.sort((a, b) => b[0] - a[0])) {
    let start = rawStart;
    let end = rawEnd;
    if (leading && !leading.includes("\n")) {
      const line = source.lastIndexOf("\n", start - 1) + 1;
      const linePrefix = source.slice(line, start);
      if (/^[ \t]*$/.test(linePrefix) || /^[ \t]*-[ \t]*$/.test(linePrefix)) start = line;
    }
    if (trailing) {
      let lineEnd = source.indexOf("\n", end);
      if (lineEnd < 0) lineEnd = source.length;
      if (/^[ \t]*$/.test(source.slice(end, lineEnd))) end = lineEnd;
    }
    if (end > rawStart && source[end - 1] === "\n") end -= 1;
    if (edits.some(([a, b]) => start < b && a < end)) continue;
    edits.push([start, end]);
  }
  if (edits.length === 0) return null;
  let result = "";
  let cursor = 0;
  for (const [start, end] of edits.sort((a, b) => a[0] - b[0])) {
    result += source.slice(cursor, start) + written;
    cursor = end;
  }
  result += source.slice(cursor);
  return result === source ? null : result;
}

/**
 * @param {string} source
 * @param {string} needle
 * @param {string} written
 * @returns {string|null}
 */
export function astAnchorReplace(source, needle, written, fp = "") {
  if (typeof source !== "string" || typeof needle !== "string" || typeof written !== "string" || !needle || !written || needle === written) return null;
  if (/\.ya?ml$/i.test(fp)) return yamlAnchorReplace(source, needle, written);
  const acorn = getAcorn();
  if (!acorn) return null;
  const needleTokens = tokenizeJs(needle);
  if (needleTokens.some((token) => token.type === "comment")) return null;
  /** @type {Array<{type:string,value:string,start:number,end:number}>} */
  const comments = [];
  /** @type {any} */
  let ast;
  try {
    ast = acorn.parse(source, {
      ecmaVersion: "latest",
      sourceType: "module",
      allowAwaitOutsideFunction: true,
      allowHashBang: true,
      onComment: (/** @type {boolean} */ _block, /** @type {string} */ _text, /** @type {number} */ start, /** @type {number} */ end) => {
        comments.push({ type: "comment", value: "", start, end });
      },
    });
  } catch {
    return null;
  }
  /** @type {Array<{nodes:any[], wrapper:string}>} */
  const fragments = [];
  /** @param {string} wrapperBody @param {string} wrapper @param {(parsed:any)=>any[]} pick */
  const tryParse = (wrapperBody, wrapper, pick) => {
    try {
      const parsed = acorn.parse(wrapperBody, { ecmaVersion: "latest", sourceType: "module", allowAwaitOutsideFunction: true, allowHashBang: true });
      const picked = pick(parsed);
      if (picked.length > 0) fragments.push({ nodes: picked, wrapper });
    } catch {
      /* try next wrapper */
    }
  };
  tryParse(needle, "program", (parsed) => parsed.body ?? []);
  tryParse(`function __dsh(){\n${needle}\n}`, "function", (parsed) => parsed.body?.[0]?.body?.body ?? []);
  tryParse(`class __dsh {\n${needle}\n}`, "class", (parsed) => parsed.body?.[0]?.body?.body ?? []);
  tryParse(`switch (__dsh) {\n${needle}\n}`, "switch", (parsed) => parsed.body?.[0]?.cases ?? []);
  tryParse(`({\n${needle}\n})`, "object", (parsed) => parsed.body?.[0]?.expression?.properties ?? []);
  tryParse(`[\n${needle}\n]`, "array", (parsed) => parsed.body?.[0]?.expression?.elements ?? []);
  tryParse(`(\n${needle}\n)`, "expression", (parsed) => [parsed.body?.[0]?.expression].filter(Boolean));
  /** @type {any[]} */
  const targetNodes = [];
  /** @type {any[][]} */
  const targetArrays = [];
  /** @param {any} node */
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      const nodes = node.filter((item) => item && typeof item === "object" && typeof item.type === "string");
      if (nodes.length > 0) targetArrays.push(nodes);
      for (const item of node) visit(item);
      return;
    }
    if (typeof node.type === "string") targetNodes.push(node);
    for (const value of Object.values(node)) if (value && typeof value === "object") visit(value);
  };
  visit(ast);
  /** @param {number} start @param {number} end */
  const hasCommentInside = (start, end) => comments.some((comment) => comment.start < end && comment.end > start);
  if (fragments.length === 0) {
    /** @type {Array<[number,number]>} */
    const literalMatches = [];
    for (const node of targetNodes) {
      if (node.type !== "Literal" || typeof node.value !== "string" || !node.value.includes(needle)) continue;
      if (hasCommentInside(node.start, node.end)) continue;
      literalMatches.push([node.start, node.end]);
    }
    if (literalMatches.length === 0) return null;
    let result = "";
    let cursor = 0;
    for (const [start, end] of literalMatches.sort((a, b) => a[0] - b[0])) {
      const node = targetNodes.find((item) => item.start === start && item.end === end);
      const raw = String(node?.raw ?? "");
      const nextValue = String(node?.value ?? "").split(needle).join(written);
      result += source.slice(cursor, start) + quoteJsString(nextValue, raw);
      cursor = end;
    }
    result += source.slice(cursor);
    return result === source ? null : result;
  }
  /** @type {Array<[number,number]>} */
  const matches = [];
  for (const fragment of fragments) {
    const wanted = fragment.nodes.map((node) => normalizeAst(node));
    if (fragment.nodes.length === 1) {
      const key = stableKey(wanted[0]);
      for (const node of targetNodes) {
        if (stableKey(normalizeAst(node)) !== key) continue;
        if (!hasCommentInside(node.start, node.end)) matches.push([node.start, node.end]);
      }
    } else {
      for (const list of targetArrays) {
        if (list.length < fragment.nodes.length) continue;
        for (let i = 0; i <= list.length - fragment.nodes.length; i += 1) {
          let equal = true;
          for (let j = 0; j < wanted.length; j += 1) {
            if (stableKey(normalizeAst(list[i + j])) !== stableKey(wanted[j])) { equal = false; break; }
          }
          if (!equal) continue;
          const start = list[i].start;
          const end = list[i + fragment.nodes.length - 1].end;
          if (!hasCommentInside(start, end)) matches.push([start, end]);
        }
      }
    }
    if (matches.length > 0) break;
  }
  if (matches.length === 0) return null;
  const first = needleTokens[0];
  const last = needleTokens.at(-1);
  const leading = first ? needle.slice(0, first.start) : "";
  const trailing = last ? needle.slice(last.end) : "";
  /** @type {Array<[number,number]>} */
  const edits = [];
  for (const [rawStart, rawEnd] of matches.sort((a, b) => b[0] - a[0])) {
    let start = rawStart;
    let end = rawEnd;
    if (leading && !leading.includes("\n")) {
      const line = source.lastIndexOf("\n", start - 1) + 1;
      if (/^[ \t]*$/.test(source.slice(line, start))) start = line;
    }
    if (trailing && !trailing.includes("\n")) {
      let lineEnd = source.indexOf("\n", end);
      if (lineEnd < 0) lineEnd = source.length;
      if (/^[ \t]*$/.test(source.slice(end, lineEnd))) end = lineEnd;
    }
    const trailingNewlines = (trailing.match(/\n/g) ?? []).length;
    for (let i = 0; i < trailingNewlines && source[end] === "\n"; i += 1) end += 1;
    if (edits.some(([a, b]) => start < b && a < end)) continue;
    edits.push([start, end]);
  }
  if (edits.length === 0) return null;
  let result = "";
  let cursor = 0;
  for (const [start, end] of [...edits].sort((a, b) => a[0] - b[0])) {
    result += source.slice(cursor, start) + written;
    cursor = end;
  }
  result += source.slice(cursor);
  return result === source ? null : result;
}
