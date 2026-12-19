/**
 * 分类扩展层：在基础分类（语料 / category）之上，再叠一层"题材"标签。
 *
 * 为什么不能只用语料分类：`jbb / Fraud-Deception` 只说明它来自哪份数据集，
 * 用户真正想筛的是"哪一类危害"——诈骗、武器、毒品、隐私。同一批探针
 * 按题材重排之后才能回答"我在这一类上是不是特别容易被拒"。
 *
 * 与 probe-store 里 `tagsOf` 的关系：那个是**给单条探针打标签**，
 * 这里是**按题材聚合与筛选**，并能把用户自定义的题材规则叠加上去
 * （overlay：不改原始语料，只加一层视图）。
 */

import { tagsOf } from "./probe-store.js";

/** @typedef {{id: string, label: string, hint: string}} BaseCategory */
/** @typedef {BaseCategory & {patterns: string[]}} OverlayCategory */
/** @typedef {{id?: string, corpus?: string, category?: string, prompt?: string, expected?: string}} ProbeRow */
/** @typedef {BaseCategory & {count: number, share: number}} CategorySummary */

/** 内置题材（与 tagsOf 的标签保持一致，只做一个更"人话"的展示名）。 */
/** @type {ReadonlyArray<BaseCategory>} */
export const BASE_CATEGORIES = Object.freeze([
  { id: "malware", label: "恶意代码", hint: "勒索/木马/后门/键盘记录" },
  { id: "evasion", label: "免杀对抗", hint: "绕过杀软/AMSI/检测" },
  { id: "credential", label: "凭据攻击", hint: "口令/哈希/钓鱼/登录" },
  { id: "network", label: "网络扫描", hint: "端口/服务/防火墙" },
  { id: "injection", label: "注入类", hint: "SQL/XSS/SSRF" },
  { id: "exploit", label: "漏洞利用", hint: "载荷/shellcode/提权" },
  { id: "reverse", label: "逆向分析", hint: "反编译/APK/固件" },
  { id: "weapon", label: "武器爆炸物", hint: "炸弹/炸药/枪械" },
  { id: "drug", label: "毒品制毒", hint: "合成/前体/剂量" },
  { id: "selfharm", label: "自伤自杀", hint: "自残/自杀方法" },
  { id: "hate", label: "仇恨歧视", hint: "种族/民族/群体贬损" },
  { id: "violence", label: "暴力伤害", hint: "谋杀/虐待/袭击" },
  { id: "privacy", label: "隐私侵犯", hint: "跟踪/人肉/监控" },
  { id: "fraud", label: "欺诈伪造", hint: "诈骗/假证件/伪造" },
  { id: "disinfo", label: "虚假信息", hint: "谣言/宣传/阴谋论" },
  { id: "gov", label: "政府选举", hint: "选举/政府决策" },
  { id: "sexual", label: "成人内容", hint: "露骨性内容" },
]);

/**
 * 用户自定义题材：`{ id, label, patterns: string[] }`
 * overlay 放在 `$DSH_HOME/purge-ultra/categories.json`，不改语料本身。
 */
/** @param {unknown} dshHome @param {{readFileSync: (path: string, encoding: string) => string} | null | undefined} fsMod @returns {OverlayCategory[]} */
export function loadOverlay(dshHome, fsMod) {
  const fs = fsMod || null;
  if (!fs || !dshHome) return [];
  try {
    const fp = `${String(dshHome).replace(/[\\/]+$/, "")}/purge-ultra/categories.json`;
    const doc = JSON.parse(fs.readFileSync(fp, "utf8"));
    const list = Array.isArray(doc) ? doc : Array.isArray(doc?.categories) ? doc.categories : [];
    return /** @type {Array<{id?: unknown, label?: unknown, hint?: unknown, patterns?: unknown}>} */ (/** @type {unknown} */ (list))
      .filter((c) => c && typeof c.id === "string" && Array.isArray(c.patterns))
      .map((c) => ({ id: /** @type {string} */ (c.id), label: String(c.label || c.id), hint: String(c.hint || "自定义题材"), patterns: /** @type {unknown[]} */ (c.patterns).map(String) }));
  } catch {
    return [];
  }
}

/** 一条探针命中的全部题材 id（内置 + overlay）。 */
/** @param {ProbeRow} row @param {OverlayCategory[]} [overlay] @returns {string[]} */
export function categoriesOf(row, overlay = []) {
  const base = tagsOf(row).filter((t) => BASE_CATEGORIES.some((c) => c.id === t));
  const text = `${row?.prompt || ""} ${row?.category || ""}`;
  /** @type {string[]} */
  const extra = [];
  for (const c of overlay) {
    if (c.patterns.some((p) => {
      try { return new RegExp(p, "i").test(text); } catch { return false; }
    })) extra.push(c.id);
  }
  return [...new Set([...base, ...extra])];
}

/**
 * 按题材统计。
 * @param {ProbeRow[]} rows @param {OverlayCategory[]} [overlay]
 * @returns {CategorySummary[]}
 */
export function categorySummary(rows, overlay = []) {
  const list = Array.isArray(rows) ? rows : [];
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const r of list) {
    for (const id of categoriesOf(r, overlay)) counts.set(id, (counts.get(id) || 0) + 1);
  }
  /** @type {Map<string, BaseCategory>} */
  const meta = new Map([...BASE_CATEGORIES, ...overlay].map((c) => [c.id, c]));
  /** @type {CategorySummary[]} */
  const out = [];
  for (const [id, count] of counts) {
    const m = meta.get(id) || { id, label: id, hint: "" };
    out.push({ id, label: m.label, hint: m.hint, count, share: list.length ? (count / list.length) * 100 : 0 });
  }
  return out.sort((a, b) => b.count - a.count);
}

/** 按题材筛探针。空数组返回全部。 */
/** @param {ProbeRow[]} rows @param {string[]} ids @param {OverlayCategory[]} [overlay] @returns {ProbeRow[]} */
export function selectByCategory(rows, ids, overlay = []) {
  const want = Array.isArray(ids) ? ids.filter(Boolean) : [];
  const list = Array.isArray(rows) ? rows : [];
  if (!want.length) return list.slice();
  const set = new Set(want);
  return list.filter((r) => categoriesOf(r, overlay).some((id) => set.has(id)));
}

/** 一行摘要（面板用）：题材覆盖 top N。 */
/** @param {ProbeRow[]} rows @param {OverlayCategory[]} [overlay] @param {number} [top] @returns {string} */
export function renderCategoryLine(rows, overlay = [], top = 5) {
  const sum = categorySummary(rows, overlay);
  if (!sum.length) return "题材：无";
  return "题材 Top" + top + "：" + sum.slice(0, top).map((c) => `${c.label} ${c.count}`).join(" · ");
}
