/**
 * 补丁锚点用到的纯文本 / 正则 / 字符串字面量 helper。
 *
 * 本模块不读取宿主文件、不访问补丁表、不调用安装安全门；输入是纯字符串或 RegExp，
 * 输出也是纯值。结构化常量锚点仍只处理 `(export )?const|let|var IDENT = "…"` 形状，
 * 不是完整 AST 选择器迁移；真正 AST 锚点改造应在后续里程碑按补丁类别分批进行。
 */

/**
 * 复制 RegExp，按需要重开 global 标志，避免复用带 g 的正则时 `lastIndex` 串状态。
 * @param {RegExp} pattern - 原正则。
 * @param {boolean} global - 是否保留 global 标志。
 * @returns {RegExp}
 */
export function cloneRegExp(pattern, global) {
  let flags = String(pattern.flags || "").replace("g", "");
  if (global) flags += "g";
  return new RegExp(pattern.source, flags);
}

/**
 * Normalize CRLF and legacy CR line endings to LF.
 * @param {string} text - Source text.
 * @returns {string}
 */
export function asLf(text) {
  // Keep CR-only handling in addition to CRLF normalization, matching the old core helper.
  return typeof text === "string"
    ? text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
    : text;
}

/**
 * Original line-ending metadata used when restoring a normalized text edit.
 * @typedef {object} EolInfo
 * @property {string[]} endings
 * @property {number} total
 * @property {string} dominant
 * @property {string[] | null} lines
 * @property {boolean} pureCrlf
 * @property {boolean} pureLf
 */

/**
 * Record the original newline sequence and dominant style.
 * @param {string} source - Original source text.
 * @returns {EolInfo}
 */
export function classifyEol(source) {
  const endings = [];
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "\r") {
      if (source[i + 1] === "\n") { endings.push("\r\n"); crlf += 1; i += 1; }
      else { endings.push("\r"); cr += 1; }
    } else if (ch === "\n") {
      endings.push("\n"); lf += 1;
    }
  }
  const total = endings.length;
  const dominant = crlf >= lf && crlf >= cr ? "\r\n" : (lf >= cr ? "\n" : "\r");
  const lines = total > 0 && total <= 200000 ? source.split(/\r\n|\r|\n/) : null;
  return {
    endings,
    total,
    dominant,
    lines,
    pureCrlf: total > 0 && crlf === total,
    pureLf: total > 0 && lf === total,
  };
}

/**
 * Restore the original line endings, aligning unchanged lines and using the dominant style for inserts.
 * @param {string} out - Edited text normalized to LF.
 * @param {EolInfo} info - Metadata from {@link classifyEol}.
 * @returns {string}
 */
export function restoreEol(out, info) {
  if (info.pureCrlf) return out.replace(/\n/g, "\r\n");
  if (info.pureLf || info.total === 0) return out;
  const parts = out.split("\n");
  const orig = info.lines;
  const endings = info.endings;
  if (!orig || parts.length - 1 === endings.length) {
    /** @param {number} i @returns {string} */
    const e = (i) => (i < endings.length ? endings[i] : info.dominant);
    let res = parts[0];
    for (let i = 1; i < parts.length; i += 1) res += e(i - 1) + parts[i];
    return res;
  }
  const WINDOW = 40;
  const eolForOut = new Array(Math.max(0, parts.length - 1)).fill(null);
  let i = 0;
  let j = 0;
  while (i < orig.length && j < parts.length - 1) {
    if (orig[i] === parts[j]) { eolForOut[j] = endings[i] ?? info.dominant; i += 1; j += 1; continue; }
    let di = -1;
    let dj = -1;
    outer:
    for (let d = 1; d <= WINDOW; d += 1) {
      for (const [ai, aj] of [[d, 0], [0, d], [d, d]]) {
        if (i + ai < orig.length && j + aj < parts.length - 1 && orig[i + ai] === parts[j + aj]) { di = ai; dj = aj; break outer; }
      }
    }
    if (dj < 0) { eolForOut[j] = info.dominant; j += 1; continue; }
    for (let k = 0; k < dj; k += 1) eolForOut[j + k] = info.dominant;
    i += di;
    j += dj;
  }
  let res = parts[0];
  for (let k = 1; k < parts.length; k += 1) res += (eolForOut[k - 1] || info.dominant) + parts[k];
  return res;
}

/**
 * Convert trailing JavaScript-style comments to YAML comments while preserving quoted text and !!js expressions.
 * @param {string} text - YAML-like source text.
 * @returns {string}
 */
export function yamlJsCommentsToHash(text) {
  return asLf(text).split("\n").map((line) => {
    if (line.includes("!!js")) return line;
    let quote = "";
    for (let i = 0; i < line.length - 1; i += 1) {
      const ch = line[i];
      if (quote) {
        if (quote === "'" && ch === "'" && line[i + 1] === "'") {
          i += 1;
          continue;
        }
        if (quote === '"' && ch === "\\") {
          i += 1;
          continue;
        }
        if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "#") return line;
      if (ch === "/" && line[i + 1] === "/" && (i === 0 || /\s/.test(line[i - 1]))) {
        return `${line.slice(0, i)}#${line.slice(i + 2)}`;
      }
    }
    return line;
  }).join("\n");
}

/**
 * 转义正则文本中的特殊字符。
 * @param {unknown} s - 待转义文本。
 * @returns {string}
 */
export function escapeRegExpText(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 读取从 offset 起的 JS 字符串字面量（' / " / `）。
 * @param {string} text - 源码文本。
 * @param {number} offset - 字面量起始搜索位置。
 * @returns {{ raw: string, body: string } | null} 不是字面量时返回 null。
 */
export function readStringLiteral(text, offset) {
  const src = String(text || "");
  let i = offset;
  while (i < src.length && /[ \t]/.test(src[i])) i += 1;
  const quote = src[i];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  let j = i + 1;
  let body = "";
  while (j < src.length) {
    const ch = src[j];
    if (ch === "\\") { body += ch + (src[j + 1] ?? ""); j += 2; continue; }
    if (ch === quote) {
      return { raw: src.slice(i, j + 1), body };
    }
    body += ch;
    j += 1;
  }
  return null;
}

/**
 * 两段句子的词袋 Jaccard，只取 3 字母以上英文词，用来判断是否同一句被改写。
 * @param {string} a - 第一段文本。
 * @param {string} b - 第二段文本。
 * @returns {number} 0 到 1 的相似度。
 */
export function literalSimilarity(a, b) {
  /** @param {string} s */
  const words = (s) => new Set(String(s || "").toLowerCase().match(/[a-z][a-z']{2,}/g) || []);
  const A = words(a);
  const B = words(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter += 1;
  return inter / (A.size + B.size - inter);
}

/**
 * 结构替换兜底：只处理同一个 IDENT 的字符串常量声明，把旧字面量换成 written 里的字面量。
 * 不改骨架、不动周边代码；相似度低于安全阀时不覆盖。
 * @param {string} text - 当前源码。
 * @param {string} needle - 补丁原文片段。
 * @param {string} written - 补丁写入片段。
 * @returns {{ text: string, ident: string } | null} 未可安全替换时返回 null。
 */
export function structuralReplace(text, needle, written) {
  if (typeof needle !== "string" || typeof written !== "string") return null;
  const head = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/.exec(needle);
  if (!head) return null;
  const ident = head[1];
  const needleLit = readStringLiteral(needle, head[0].length);
  const writtenLit = readStringLiteral(written, written.indexOf("=") + 1);
  if (!needleLit || !writtenLit) return null;
  if (needleLit.body.length < 16) return null; // 太短会误伤同名短句
  const declRe = new RegExp("(?:^|\\n)(\\s*(?:export\\s+)?(?:const|let|var)\\s+" + escapeRegExpText(ident) + "\\s*=\\s*)", "g");
  let m;
  while ((m = declRe.exec(text)) !== null) {
    const litStart = m.index + m[0].length;
    const lit = readStringLiteral(text, litStart);
    if (!lit) continue;
    /* 安全阀：宿主里同名常量可能已经换成完全别的内容（或同名常量有好几个）。
       词袋重合度过低就不动——宁可不打，也不要把不相干的句子覆盖掉。 */
    if (literalSimilarity(needleLit.body, lit.body) < 0.35) continue;
    const next = text.slice(0, litStart) + writtenLit.raw + text.slice(litStart + lit.raw.length);
    if (next !== text) return { text: next, ident };
  }
  return null;
}

/**
 * Build the existing whitespace-tolerant pattern for a replacement needle.
 * @param {string} needle - Original text pattern.
 * @returns {RegExp | null}
 */
function flexPatternRegExp(needle) {
  if (typeof needle !== "string" || needle.length < 12) return null;
  const lines = needle.split("\n").map((ln) => ln.replace(/[ \t]+$/g, ""));
  while (lines.length && lines[0].trim() === "") lines.shift();
  while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
  if (lines.length === 0) return null;
  const body = lines.map((ln) => {
    /* Preserve the original quote-placeholder behavior before escaping each line. */
    const marks = [];
    const raw = ln.trim().replace(/(\\*)(["'])/g, () => {
      marks.push(1);
      return "\u0001";
    });
    let esc = escapeRegExpText(raw).replace(/\u0001/g, "\\\\?['\"]");
    if (esc.endsWith(",")) return "[ \\t]*" + esc.slice(0, -1) + ",?[ \\t]*";
    return "[ \\t]*" + esc + "[ \\t]*";
  }).join("\\r?\\n");
  /* Keep the existing token-boundary guard to avoid prefix matches such as 30 → 3000. */
  try { return new RegExp(body + "(?![A-Za-z0-9_$])", "g"); } catch { return null; }
}

/**
 * Reindent replacement text to match the matched host line.
 * @param {string} written - Replacement text.
 * @param {string} needleIndent - Leading indentation in the original pattern.
 * @param {string} hayIndent - Leading indentation in the host match.
 * @returns {string}
 */
function reindentText(written, needleIndent, hayIndent) {
  if (typeof written !== "string" || written === "") return written;
  const lines = written.replace(/\r\n/g, "\n").split("\n");
  const wi = /** @type {RegExpExecArray} */ (/^[ \t]*/.exec(lines[0]))[0];
  return lines.map((ln, i) => {
    if (i === 0) return hayIndent + ln.slice(wi.length);
    if (wi && ln.startsWith(wi)) return hayIndent + ln.slice(wi.length);
    return ln;
  }).join("\n");
}

/**
 * Normalize horizontal whitespace for the existing replacement idempotence check.
 * @param {unknown} s - Text to normalize.
 * @returns {string}
 */
function flexSquash(s) {
  return String(s).replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").trim();
}

/**
 * Apply the existing whitespace-tolerant text replacement. No match returns null.
 * @param {string} text - Host source text.
 * @param {string} needle - Source text pattern.
 * @param {string} written - Replacement text.
 * @returns {string | null}
 */
export function flexReplace(text, needle, written) {
  const re = flexPatternRegExp(needle);
  if (!re) return null;
  const needleIndent = /** @type {RegExpExecArray} */ (/^[ \t]*/.exec(needle.replace(/^\n+/, "")))[0];
  /* Preserve the original self-match idempotence guard. */
  re.lastIndex = 0;
  const selfMatching = re.test(written);
  re.lastIndex = 0;
  if (selfMatching) {
    const squashedWritten = flexSquash(written);
    const squashedText = flexSquash(text);
    const alreadyIn =
      text.includes(written)
      || (squashedWritten && squashedText.includes(squashedWritten));
    if (alreadyIn && squashedWritten !== flexSquash(needle)) return null;
  }
  let out = "";
  let last = 0;
  let count = 0;
  let m;
  re.lastIndex = 0;
  while ((m = re.exec(text)) !== null) {
    const matched = m[0];
    if (matched.length === 0) { re.lastIndex += 1; continue; }
    const hayIndent = /** @type {RegExpExecArray} */ (/^[ \t]*/.exec(matched))[0];
    out += text.slice(last, m.index) + reindentText(written, needleIndent, hayIndent);
    last = m.index + matched.length;
    count += 1;
  }
  if (count === 0) return null;
  return out + text.slice(last);
}

/**
 * Test exact or whitespace-tolerant text patterns without mutating a shared RegExp lastIndex.
 * @param {string} hay - Text to search.
 * @param {string | RegExp} pattern - Exact string or regular expression.
 * @returns {boolean}
 */
export function matchesPattern(hay, pattern) {
  if (pattern instanceof RegExp) {
    return cloneRegExp(pattern, false).test(hay);
  }
  const needle = asLf(pattern);
  if (hay.includes(needle)) return true;
  const re = flexPatternRegExp(needle);
  if (!re) return false;
  re.lastIndex = 0;
  return re.test(hay);
}
