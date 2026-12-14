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
