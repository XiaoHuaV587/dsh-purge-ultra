/**
 * 注入去重 + AGENTS.md 兜底块（C2 的前置）
 *
 * 顺序不能反：**先去重，再谈降级。**
 *
 * 原因：完整注入正文很长（实测量级 25 KB）。如果同时写进
 * $DSH_HOME/AGENTS.md 和工作区 AGENTS.md，宿主两边都会注入，
 * 每轮凭空多 25 KB 上下文。降级路铺得越多，重复风险越大。
 *
 * 本模块只做三件事，不含任何注入正文：
 *   1. 标记块的写入/剥离/检测（兜底路用）
 *   2. 按内容哈希去重：同一份正文只保留一份来源
 *   3. 装配期去重：从 sections 里摘掉与注入正文重复的段
 */
import crypto from "node:crypto";

export const MARK_BEGIN = "<!-- purge-ultra:begin -->";
export const MARK_END = "<!-- purge-ultra:end -->";

/** @param {string} text @returns {string} */
export function hashText(text) {
  return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

/** 规范化：统一换行、去首尾空白。比较哈希前必须先过这一步。 */
/** @param {string} text @returns {string} */
export function normalize(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").trim();
}

/** 把正文包进标记块（已有块则替换，不叠加）。 */
/** @param {string} text @returns {string} */
export function wrapBlock(text) {
  const body = normalize(text);
  return `${MARK_BEGIN}\n${body}\n${MARK_END}\n`;
}

/** @param {unknown} content @returns {boolean} */
export function hasBlock(content) {
  const s = String(content ?? "");
  return s.includes(MARK_BEGIN) && s.includes(MARK_END);
}

/**
 * 孤儿 BEGIN：有 begin 没有 end。
 * 这种残缺块最危险——如果不处理，下一次 upsert 会从它一路剥到下一个 end，
 * 把中间的用户内容一起吞掉。
 */
/** @param {unknown} content @returns {boolean} */
export function hasOrphanBegin(content) {
  const s = String(content ?? "");
  return s.includes(MARK_BEGIN) && !s.includes(MARK_END);
}

/**
 * 从文件内容里剥掉标记块，保留其余原文。
 *
 * 三种情况：
 *   - 完整块：整块连标记一起删
 *   - 孤儿 BEGIN（有开头无结尾）：**只删标记行本身**，正文当作用户内容保留。
 *     宁可留下一点残留，也不能吞掉用户的文件内容。
 *   - 没有块：原样返回
 */
/** @param {unknown} content @returns {string} */
export function stripBlock(content) {
  const s = String(content ?? "");
  if (!s.includes(MARK_BEGIN)) return s;

  const keepBodyOnly = hasOrphanBegin(s);

  /** @type {string[]} */
  const out = [];
  let skipping = false;
  for (const line of s.split("\n")) {
    if (!skipping && line.includes(MARK_BEGIN)) {
      if (keepBodyOnly) {
        // 孤儿：只丢标记行，正文留着
        continue;
      }
      skipping = true;
      continue;
    }
    if (skipping) {
      if (line.includes(MARK_END)) skipping = false;
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

/** 把块写进已有内容：先剥旧的，再追加新的。 */
/** @param {unknown} content @param {string} text @returns {string} */
export function upsertBlock(content, text) {
  const base = stripBlock(content).replace(/\s+$/, "");
  if (!normalize(text)) return base ? `${base}\n` : "";
  return base ? `${base}\n\n${wrapBlock(text)}` : wrapBlock(text);
}

/**
 * 按内容哈希挑选唯一的注入来源。
 * 同一份正文来自多个来源时只认一个，优先顺序由 candidates 顺序决定。
 *
 * @param {Array<{id:string, text:string}>} candidates
 * @returns {{chosen:{id:string,text:string}|null, skipped:string[], duplicates:string[]}}
 */
export function chooseSource(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  const seen = new Set();
  const skipped = [];
  const duplicates = [];
  let chosen = null;

  for (const c of list) {
    const text = normalize(c?.text);
    if (!text) {
      skipped.push(c?.id || "(空)");
      continue;
    }
    const h = hashText(text);
    if (chosen === null) {
      chosen = { id: c.id, text };
      seen.add(h);
      continue;
    }
    if (seen.has(h)) duplicates.push(c.id);
    else skipped.push(c.id); // 不同内容但优先级更低
  }

  return { chosen, skipped, duplicates };
}

/**
 * 装配期去重：从 sections 里摘掉正文与本轮注入内容完全相同的段。
 *
 * sections 的形状按宿主可能不同，这里只处理 { text } / { content } / 字符串三种，
 * 认不出形状的原样保留——宁可留着，也不要误删用户自己的段落。
 *
 * @param {unknown[]} sections
 * @param {string} injectedText
 * @returns {{sections:unknown[], removed:number[]}}
 */
export function dedupSections(sections, injectedText) {
  const list = Array.isArray(sections) ? sections : [];
  const target = hashText(normalize(injectedText));
  if (!target) return { sections: list, removed: [] };

  /** @type {number[]} */
  const removed = [];
  const out = list.map((s, i) => {
    const record = /** @type {{text?:unknown,content?:unknown,body?:unknown}} */ (s);
    const body =
      typeof s === "string" ? s : (s && (record.text ?? record.content ?? record.body)) || "";
    if (typeof body === "string" && normalize(body) && hashText(normalize(body)) === target) {
      removed.push(i);
      // 保留位置，内容清空，避免下游按 index 取段时错位
      return typeof s === "string" ? "" : { .../** @type {object} */ (s), text: "", content: "" };
    }
    return s;
  });

  return { sections: out, removed };
}
