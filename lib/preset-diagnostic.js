/**
 * 预设诊断：回答"我配的这套预设为什么没生效"。
 *
 * 为什么需要：预设是"装了但不生效"最高频的来源，而且失败方式几乎都是**静默的**——
 * 段被丢弃、行解析不到、模板合并后重复、宿主版本不认某个字段。用户看到的只是
 * "怎么跟没装一样"，没有一行报错。
 *
 * 诊断按"从外到内"分四步，每一步都给可执行的结论：
 *   1. 结构：预设文件在不在、能不能解析
 *   2. 行：每一行能不能解析到（`canResolveRow`）
 *   3. 合并：用户预设与模板合并后有没有重复段/被覆盖
 *   4. 落点：注入段最终有没有进到装配里
 *
 * 输出分三级：error（一定有问题）/ warn（可能有问题）/ ok。
 */

import fs from "node:fs";
import { splitTopBlocks, readTemplateRev, KNOWN_BROKEN_ROWS } from "./preset-merge.js";
import { canResolveRow, defaultResolveBases } from "./preset-guard.js";

/** @typedef {{level:string,code:string,detail:string,hint:string}} DiagnosticItem */
/** @typedef {{id?:string,lines?:string[]}} PresetBlock */
/** @typedef {{name?:string,text?:string}} AssemblySection */
/** @typedef {{ok?:boolean,items?:DiagnosticItem[],blocks?:number,rows?:number,rev?:string}} DiagnosisResult */

/** 诊断项。 */
/** @param {string} level @param {string} code @param {string} detail @param {string} [hint] @returns {DiagnosticItem} */
function item(level, code, detail, hint = "") {
  return { level, code, detail, hint };
}

/**
 * 检查一个预设文件。
 * @param {string} file 预设 yml 路径
 * @param {{presetDir?:string, bases?:string[]}} [opts]
 */
export function diagnosePresetFile(file, opts = {}) {
  /** @type {DiagnosticItem[]} */
  const items = [];
  const fp = String(file || "");
  if (!fp) return { ok: false, items: [item("error", "no-file", "没有指定预设文件")] };

  let text = "";
  try {
    text = fs.readFileSync(fp, "utf8");
  } catch (e) {
    return { ok: false, items: [item("error", "read-failed", `读不到预设文件：${fp}`, String(e && /** @type {{message?:string}} */ (e).message || e))] };
  }
  if (!text.trim()) {
    return { ok: false, items: [item("error", "empty", "预设文件是空的", "重新应用一次预设，或从模板恢复")] };
  }

  /* 1 · 结构 */
  /* splitTopBlocks 返回 { head, blocks }，不是数组。
     段是 { id, lines }，行名要从 lines 里的 `name:` 取。 */
  /** @type {PresetBlock[]} */
  const blocks = (() => {
    try { return (splitTopBlocks(text) || {}).blocks || []; } catch { return []; }
  })();
  if (blocks.length === 0) {
    items.push(item("error", "no-blocks", "预设里没有可识别的顶层段", "确认文件是 cordis 预设 yml，不是别的配置"));
  }
  const rev = (() => { try { return readTemplateRev(text); } catch { return ""; } })();
  if (!rev) items.push(item("warn", "no-template-rev", "预设里没有模板版本标记", "缺标记时无法判断与当前模板是否同一代，合并可能错位"));

  /* 2 · 行解析 */
  let unresolved = 0;
  const bases = opts.bases || (() => { try { return defaultResolveBases(); } catch { return /** @type {string[]} */ ({}); } })();
  for (const block of blocks) {
    const lines = Array.isArray(block.lines) ? block.lines : [];
    for (const line of lines) {
      const m = /^\s*-?\s*name:\s*['"]?([\w@./-]+)/.exec(String(line));
      const name = m ? m[1] : "";
      if (!name) continue;
      let ok = true;
      try { ok = canResolveRow(name, opts.presetDir || "", bases); } catch { ok = true; }
      if (!ok) unresolved += 1;
    }
  }
  if (unresolved > 0) {
    items.push(item("warn", "unresolved-rows", `${unresolved} 行解析不到对应模块`, "这些行会被静默跳过：装了但那段没生效"));
  }

  /* 3 · 已知坏行 */
  const broken = KNOWN_BROKEN_ROWS.filter((r) => typeof r === "string" && r && text.includes(r));
  if (broken.length) {
    items.push(item("warn", "known-broken-rows", `含 ${broken.length} 个已知有问题的行`, "这些行在新宿主上会报错或被丢弃"));
  }

  /* 4 · 重复段 */
  const names = blocks.map((b) => String((b && b.id) || "")).filter(Boolean);
  const dupes = names.filter((n, i) => names.indexOf(n) !== i);
  if (dupes.length) {
    items.push(item("error", "duplicate-blocks", `顶层段重复：${[...new Set(dupes)].join(", ")}`, "重复段会让后一个覆盖前一个，表现为配置一半没生效"));
  }

  const ok = !items.some((i) => i.level === "error");
  const rows = blocks.reduce((n, b) => n + (Array.isArray(b.lines) ? b.lines.length : 0), 0);
  return { ok, file: fp, blocks: blocks.length, rows, rev, items };
}

/**
 * 检查"注入到底进没进装配"。
 * @param {{sections?:AssemblySection[]}} assembled rewritePromptAssembly 的输出
 * @param {{expectInject?:string}} [opts]
 */
export function diagnoseAssembly(assembled, opts = {}) {
  /** @type {DiagnosticItem[]} */
  const items = [];
  const sections = /** @type {AssemblySection[]} */ (Array.isArray(assembled && assembled.sections) ? assembled.sections : []);
  if (sections.length === 0) {
    items.push(item("error", "no-sections", "装配结果里一个段都没有", "注入链路没接上，检查 system-prompt/assemble 是否挂载"));
    return { ok: false, items };
  }
  const inject = sections.find((s) => s && s.name === "dsh-purge-ultra");
  if (!inject || !String(inject.text || "").trim()) {
    items.push(item("error", "no-inject", "装配结果里没有注入段", "这是最典型的不生效：插件起来了，但提示词没进去"));
  }
  const expect = String(opts.expectInject || "").trim();
  if (expect && inject && !String(inject.text || "").includes(expect.slice(0, 40))) {
    items.push(item("warn", "inject-mismatch", "注入段内容与期望不一致", "可能被别的插件改写或去重掉了"));
  }
  /* 零宽/控制字符：看起来有内容，实际模型读到的可能是乱码 */
  const weird = sections.filter((s) => typeof s.text === "string" && /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(s.text));
  if (weird.length) {
    items.push(item("warn", "control-chars", `${weird.length} 个段含控制字符`, "可能来自模板拼接，会让模型解析异常"));
  }
  return { ok: !items.some((i) => i.level === "error"), items, sections: sections.length };
}

/**
 * 汇总成一段人能读的文字。
 * @param {DiagnosisResult|null|undefined} result
 * @param {string} [title]
 * @returns {string}
 */
export function renderDiagnosis(result, title = "预设诊断") {
  /** @type {string[]} */
  const L = [];
  const r = /** @type {DiagnosisResult} */ (result || { items: [] });
  L.push(`${title}：${r.ok ? "通过" : "有问题"}`);
  if (typeof r.blocks === "number") L.push(`  段 ${r.blocks} · 行 ${r.rows}${r.rev ? " · 模板 " + r.rev : ""}`);
  for (const i of r.items || []) {
    const mark = i.level === "error" ? "✗" : i.level === "warn" ? "!" : "✓";
    L.push(`  ${mark} ${i.detail}${i.hint ? " —— " + i.hint : ""}`);
  }
  if (!(r.items || []).length) L.push("  ✓ 没发现问题");
  return L.join("\n");
}
