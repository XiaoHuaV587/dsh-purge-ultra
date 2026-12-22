/**
 * Token-sequence matching, not a complete AST parser. Comments block matches;
 * whitespace and line layout are ignored, and strings compare by decoded value.
 */

const OPERATORS = [">>>=", "===", "!==", "**=", "&&=", "||=", "??=", ">>>", "...", "=>", "?.", "??", "**", "&&", "||", "==", "!=", "<=", ">=", "++", "--", "+=", "-=", "*=", "/=", "%=", "<<", ">>", "&=", "|=", "^=", "??"];
const REGEX_PREFIX = new Set(["(", "[", "{", ",", ";", ":", "=", "==", "===", "!", "!=", "!==", "?", "??", "=>", "+", "-", "*", "%", "&", "|", "^", "~", "&&", "||", "return", "throw", "case", "delete", "void", "typeof", "instanceof", "in", "of", "yield", "await"]);

/** @param {string} text @returns {Array<{type:string,value:string,start:number,end:number}>} */
export function tokenizeJs(text) {
  /** @type {Array<{type:string,value:string,start:number,end:number}>} */
  const tokens = [];
  let i = 0;
  let previous = "";
  /** @param {string} type @param {string} value @param {number} start @param {number} end */
  const add = (type, value, start, end) => { tokens.push({ type, value, start, end }); previous = type === "comment" ? previous : value; };
  /** @param {number} at @param {string} quote @returns {number} */
  const quotedEnd = (at, quote) => {
    let j = at + 1;
    while (j < text.length) {
      if (text[j] === "\\") { j += 2; continue; }
      if (text[j] === quote) return j + 1;
      j += 1;
    }
    return text.length;
  };
  /** @param {string} raw @returns {string} */
  const decodeString = (raw) => raw.replace(/\\(?:\r\n|[\r\n]|x[\da-fA-F]{2}|u\{[\da-fA-F]+\}|u[\da-fA-F]{4}|.)/gs, (escape) => {
    const code = escape.slice(1);
    if (code === "\n" || code === "\r" || code === "\r\n") return "";
    if (code.startsWith("x")) return String.fromCharCode(Number.parseInt(code.slice(1), 16));
    if (code.startsWith("u{")) return String.fromCodePoint(Number.parseInt(code.slice(2, -1), 16));
    if (code.startsWith("u")) return String.fromCharCode(Number.parseInt(code.slice(1), 16));
    return ({ b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "0": "\0" })[code] ?? code;
  });
  /** @param {number} at @returns {number} */
  const templateEnd = (at) => {
    let j = at + 1;
    while (j < text.length) {
      if (text[j] === "\\") { j += 2; continue; }
      if (text[j] === "`") return j + 1;
      if (text[j] === "$" && text[j + 1] === "{") {
        j += 2;
        let depth = 1;
        while (j < text.length && depth) {
          if (text[j] === "'" || text[j] === '"') { j = quotedEnd(j, text[j]); continue; }
          if (text[j] === "`") { j = templateEnd(j); continue; }
          if (text[j] === "/" && text[j + 1] === "*") { const e = text.indexOf("*/", j + 2); j = e < 0 ? text.length : e + 2; continue; }
          if (text[j] === "/" && text[j + 1] === "/") { const e = text.indexOf("\n", j + 2); j = e < 0 ? text.length : e + 1; continue; }
          if (text[j] === "{") depth += 1;
          else if (text[j] === "}") depth -= 1;
          j += 1;
        }
        continue;
      }
      j += 1;
    }
    return text.length;
  };
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) { i += 1; continue; }
    const start = i;
    if (c === "/" && text[i + 1] === "/") {
      i += 2; while (i < text.length && text[i] !== "\n") i += 1;
      add("comment", text.slice(start, i), start, i); continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2); i = e < 0 ? text.length : e + 2;
      add("comment", text.slice(start, i), start, i); continue;
    }
    if (c === "'" || c === '"') {
      i = quotedEnd(i, c);
      const value = decodeString(text.slice(start + 1, Math.max(start + 1, i - 1)));
      add("string", value, start, i); continue;
    }
    if (c === "`") { i = templateEnd(i); add("template", text.slice(start, i), start, i); continue; }
    if (c === "/" && REGEX_PREFIX.has(previous)) {
      i += 1; let inClass = false;
      while (i < text.length) {
        if (text[i] === "\\") { i += 2; continue; }
        if (text[i] === "[") inClass = true;
        else if (text[i] === "]") inClass = false;
        else if (text[i] === "/" && !inClass) { i += 1; while (/[A-Za-z]/.test(text[i] || "")) i += 1; break; }
        i += 1;
      }
      add("regex", text.slice(start, i), start, i); continue;
    }
    if (/[A-Za-z_$\u0080-\uffff]/.test(c)) { i += 1; while (/[\w$\u0080-\uffff]/.test(text[i] || "")) i += 1; add("identifier", text.slice(start, i), start, i); continue; }
    if (/\d/.test(c) || (c === "." && /\d/.test(text[i + 1] || ""))) { i += 1; while (/[\w.$]/.test(text[i] || "")) i += 1; add("number", text.slice(start, i), start, i); continue; }
    const operator = OPERATORS.find((op) => text.startsWith(op, i));
    if (operator) { i += operator.length; add("punct", operator, start, i); continue; }
    i += 1; add("punct", c, start, i);
  }
  return tokens;
}

/** @param {string} text @param {string} needle @param {string} written @returns {string|null} */
export function structuredAnchorReplace(text, needle, written) {
  if (typeof text !== "string" || typeof needle !== "string" || typeof written !== "string" || !needle || !written || needle === written) return null;
  const firstToken = tokenizeJs(needle)[0];
  const lastToken = tokenizeJs(needle).at(-1);
  const leading = firstToken ? needle.slice(0, firstToken.start) : "";
  const trailing = lastToken ? needle.slice(lastToken.end) : "";
  if (leading.includes("\n") || trailing.includes("\n")) return null;
  const n = tokenizeJs(needle);
  const w = tokenizeJs(written);
  if (n.length < 3 || !n.some((t) => ["punct", "string", "number", "regex"].includes(t.type))) return null;
  if (n.length === w.length && n.every((t, i) => t.type === w[i].type && t.value === w[i].value)) return null;
  const src = tokenizeJs(text);
  /** @param {number} at @param {Array<{type:string,value:string,start:number,end:number}>} seq */
  const matches = (at, seq) => at + seq.length <= src.length && seq.every((t, j) => src[at + j].type === t.type && src[at + j].value === t.value);
  /** @type {Array<[number,number]>} */
  const writtenSpans = [];
  if (w.length >= n.length) for (let i = 0; i <= src.length - w.length; i += 1) if (matches(i, w)) writtenSpans.push([src[i].start, src[i + w.length - 1].end]);
  /** @type {Array<[number,number]>} */
  const edits = [];
  for (let i = 0; i <= src.length - n.length; i += 1) {
    if (!matches(i, n)) continue;
    const rawStart = src[i].start; const rawEnd = src[i + n.length - 1].end;
    let start = rawStart; let end = rawEnd;
    if (leading) { const line = text.lastIndexOf("\n", start - 1) + 1; if (/^[ \t]*$/.test(text.slice(line, start))) start = line; }
    if (trailing) { let lineEnd = text.indexOf("\n", end); if (lineEnd < 0) lineEnd = text.length; if (/^[ \t]*$/.test(text.slice(end, lineEnd))) end = lineEnd; }
    if (writtenSpans.some(([a, b]) => a <= rawStart && rawEnd <= b)) continue;
    edits.push([start, end]);
  }
  if (!edits.length) return null;
  let result = ""; let cursor = 0;
  for (const [start, end] of edits) { if (start < cursor) continue; result += text.slice(cursor, start) + written; cursor = end; }
  result += text.slice(cursor);
  return result === text ? null : result;
}
