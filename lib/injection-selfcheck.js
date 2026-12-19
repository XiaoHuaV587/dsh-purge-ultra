/**
 * 注入运行时自检（B3 的扩展部分）
 *
 * startup-selfcheck.js 查的是静态事实（文件在不在、补丁写没写进去）。
 * 但「写进文件」和「送到模型面前」是两件事——宿主装配系统提示词时
 * 可能把注入段丢掉、挤掉、或重复注入。
 *
 * 这里补的就是这一段：给定本轮实际要用的正文和装配结果，判断
 *   1. 正文非空
 *   2. 确实出现在装配结果里
 *   3. 只出现一次（没有重复烧上下文）
 *
 * 认不出 sections 形状时返回 unknown，不假装通过。
 */
import { normalize, hashText } from "./inject-dedup.js";

/** 从各种可能的段形状里取正文。 */
/** @param {unknown} section @returns {string} */
function bodyOf(section) {
  if (typeof section === "string") return section;
  if (!section || typeof section !== "object") return "";
  const row = /** @type {Record<string,unknown>} */ (section);
  const v = row.text ?? row.content ?? row.body;
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map((x) => (typeof x === "string" ? x : x?.text || "")).join("\n");
  return "";
}

/**
 * @param {{injectedText?:string,sections?:unknown,maxBytes?:number}} [input]
 * @returns {{ok:boolean, status:"ok"|"empty"|"missing"|"duplicated"|"oversize"|"unknown", issues:string[], occurrences:number, bytes:number}}
 */
export function checkInjection({ injectedText, sections, maxBytes = 65536 } = {}) {
  const text = normalize(/** @type {string} */ (injectedText));
  const bytes = Buffer.byteLength(text, "utf8");
  const issues = [];

  if (!text) {
    return { ok: false, status: "empty", issues: ["注入正文为空"], occurrences: 0, bytes: 0 };
  }
  if (bytes > maxBytes) {
    issues.push(`注入正文 ${bytes} 字节，超过上限 ${maxBytes}`);
  }

  const list = Array.isArray(sections) ? sections : null;
  if (!list) {
    return {
      ok: false,
      status: "unknown",
      issues: [...issues, "装配结果不可读（sections 不是数组）"],
      occurrences: 0,
      bytes,
    };
  }

  const target = hashText(text);
  let occurrences = 0;
  let readable = 0;
  for (const s of list) {
    const body = normalize(bodyOf(s));
    if (!body) continue;
    readable++;
    if (hashText(body) === target) occurrences++;
  }

  if (readable === 0) {
    return {
      ok: false,
      status: "unknown",
      issues: [...issues, "装配结果里没有可识别的段落正文"],
      occurrences: 0,
      bytes,
    };
  }

  if (occurrences === 0) {
    return { ok: false, status: "missing", issues: [...issues, "注入正文不在装配结果里"], occurrences, bytes };
  }
  if (occurrences > 1) {
    return {
      ok: false,
      status: "duplicated",
      issues: [...issues, `注入正文出现 ${occurrences} 次（重复烧上下文）`],
      occurrences,
      bytes,
    };
  }

  return { ok: issues.length === 0, status: issues.length ? "oversize" : "ok", issues, occurrences, bytes };
}

/** 一行结论，给面板和 CLI 用。 */
/** @param {{bytes:number,status:string,occurrences:number,issues:string[]}} result @returns {string} */
export function describe(result) {
  /** @type {Record<string,string>} */
  const map = {
    ok: `注入正常（${result.bytes} 字节，1 处）`,
    empty: "注入为空",
    missing: "注入未送达",
    duplicated: `注入重复 ${result.occurrences} 处`,
    oversize: "注入超限",
    unknown: "装配结果不可读",
  };
  const head = map[result.status] || result.status;
  return result.issues.length ? `${head}：${result.issues.join("；")}` : head;
}
