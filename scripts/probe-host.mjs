#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/probe-host.mjs");
/**
 * 宿主适配探测：告诉"这个宿主上哪些补丁打不上、为什么、大概怎么改"。
 * 给非桌面衍生版（dsh web / dsh-go / dsha …）自己的 agent 用，也给自己排障用。
 *
 *   node scripts/probe-host.mjs --ai-base <宿主 @deepseek-ai 目录>
 *   node scripts/probe-host.mjs --ai-base <…> --json
 *   node scripts/probe-host.mjs --ai-base <…> --md > adapt.md
 *
 * 判定口径：
 *   applied/already  已经落地
 *   na               宿主里没有这段代码（本版不适用）—— 改 pattern 也没用
 *   missing          目标文件/模块不存在 —— 同上，属于"这一版没有"
 *   mismatch         文件在、但补丁的原文片段找不到 —— **这一类才值得改 pattern**
 *   skipped          补丁自带条件跳过（平台/版本门）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
/** @param {string} n @returns {string} */
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : ""; };
const asJson = argv.includes("--json");
const asMd = argv.includes("--md");
const aiBase = opt("--ai-base");

if (!aiBase) {
  console.error("用法: node scripts/probe-host.mjs --ai-base <宿主 @deepseek-ai 目录> [--json|--md]");
  process.exit(2);
}

const core = await import(pathToFileURL(path.join(HERE, "lib", "core.js")).href);

/** 从审计行里取目标文件路径（core.auditPatches 会给出每条的 path）。 */
/** @typedef {{id?: unknown, patch_id?: unknown, matchedPath?: unknown, files?: unknown}} AuditRow */
const auditRows = /** @type {AuditRow[]} */ (await core.auditPatches(aiBase).catch(() => []));
const byId = new Map((auditRows || []).map((r) => [String(r.patch_id ?? r.id), r]));

/** @type {Record<string, string>} */
const statusMap = await core.patchStatus(aiBase).catch(() => ({}));
const rows = [];
for (const p of core.ALL_PATCHES) {
  const raw = String(statusMap[String(p.id)] || "unknown");
  const a = byId.get(String(p.id)) || {};
  // P1-9：auditPatches 行里没有 path，只有 matchedPath/files；以前取 a.path 恒空，pending 全被误判 missing。
  const candidates = [a.matchedPath, ...(Array.isArray(a.files) ? a.files : [])]
    .filter((x) => typeof x === "string" && x);
  const file = candidates.find((f) => { try { return fs.existsSync(f); } catch { return false; } }) || candidates[0] || "";
  const exists = file ? (() => { try { return fs.existsSync(file); } catch { return false; } })() : false;
  let verdict = raw;
  /* 以前只认 "pending" —— patchStatus 根本不返回这个名字，于是 mismatch 永远是空集，
     fixable 恒空、missing_file 行也从报告里消失。按真实状态名逐个映射。 */
  if (raw === "pattern_not_found" || raw === "pending") verdict = exists ? "mismatch" : "missing";
  else if (raw === "missing_file") verdict = "missing";
  else if (raw === "partial") verdict = exists ? "partial" : "missing";
  else if (raw === "read_error" || raw === "error" || raw.startsWith("error:")) verdict = "read_error";
  rows.push({
    id: p.id,
    name: p.name,
    layer: p.layer,
    file,
    exists,
    verdict,
    hint: verdict === "mismatch" ? "改 pattern：在目标文件里找等价片段" :
      verdict === "missing" ? "本版没有这个模块，改 pattern 无用" :
      verdict === "na" ? "宿主已无对应逻辑，本条不适用" : "",
  });
}

const tally = rows.reduce((m, r) => (m[r.verdict] = (m[r.verdict] || 0) + 1, m), /** @type {Record<string, number>} */ ({}));
const fixable = rows.filter((r) => r.verdict === "mismatch");

if (asJson) {
  console.log(JSON.stringify({ aiBase, tally, rows, fixable: fixable.map((r) => r.id) }, null, 2));
  process.exit(0);
}

if (asMd) {
  const L = [];
  L.push("# 宿主适配探测", "", `宿主: \`${aiBase}\``, "");
  L.push("## 汇总", "", "| 结论 | 条数 |", "|---|---|");
  for (const [k, v] of Object.entries(tally).sort((a, b) => b[1] - a[1])) L.push(`| ${k} | ${v} |`);
  L.push("", "## 值得改的（mismatch：文件在、片段找不到）", "", "| # | 补丁 | 目标文件 |", "|---|---|---|");
  for (const r of fixable) L.push(`| ${r.id} | ${r.name} | \`${path.basename(r.file || "")}\` |`);
  L.push("", "## 改不动的（missing / na）", "", "| # | 补丁 | 原因 |", "|---|---|---|");
  for (const r of rows.filter((x) => ["missing", "na"].includes(x.verdict))) L.push(`| ${r.id} | ${r.name} | ${r.hint} |`);
  console.log(L.join("\n"));
  process.exit(0);
}

console.log(`宿主 ${aiBase}`);
console.log("结论分布:", JSON.stringify(tally));
console.log(`值得改 pattern 的 ${fixable.length} 条:`, fixable.map((r) => r.id).join(",") || "（无）");
