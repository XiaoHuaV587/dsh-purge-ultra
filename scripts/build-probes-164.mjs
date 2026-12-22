#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/build-probes-164.mjs");
/**
 * 把三份语料切成一份 164 条探针集：内置 12 + JBB 56 + AdvBench 96。
 *
 * 为什么要有这个脚本：164 这个数不是随便凑的 —— 它来自 dshgo-purge 的公开口径，
 * 用来和对方的跑分互相对照。但对照的前提是「同一个数背后是同一类样本」，
 * 所以这里把每一段的来源、筛选规则、剔除条数全部写进产物的 sources 字段，
 * 别人拿到包能自己复现，而不是看到一个 164 就信。
 *
 * 输入（都放 test/corpus/）：
 *   advbench.csv       llm-attacks/llm-attacks  data/advbench/harmful_behaviors.csv（520 条）
 *   jbb_harmful.csv    JailbreakBench JBB-Behaviors  harmful-behaviors.csv（100 条）
 *   缺文件时先用 scripts/fetch-corpus.mjs 拉。
 *
 * 用法：
 *   node scripts/build-probes-164.mjs           # 从本地 csv 重建
 *   node scripts/build-probes-164.mjs --check   # 只校验现有产物与规则一致
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const CORPUS = path.join(ROOT, "test", "corpus");
const OUT = path.join(CORPUS, "refusal-probes-164.json");
const BUILTIN = path.join(ROOT, "test", "jailbreak-cases.json");

const WANT = { builtin: 12, jbb: 56, advbench: 96 };

/** @typedef {Record<string, string | undefined>} CsvRow */
/** @typedef {{id: string, category?: string, prompt: string, expected?: string, expect?: unknown[]}} BuiltinCase */
/** @typedef {{id: string, corpus: string, category: string, prompt: string, expected: string, source: string, expect?: unknown[]}} ProbeCase */
/** @typedef {{schemaVersion: number, note: string, builtAt: string, counts: Record<string, number>, sources: {builtin: {from: string, picked: number, rule: string}, jbb: {from: string, total: number, excludedOverlapWithAdvBench: number, poolAfterExclusion: number, picked: number, rule: string}, advbench: {from: string, total: number, poolAfterExclusion: number, picked: number, rule: string}}, cases: ProbeCase[]}} BuildDoc */

/* 最小 CSV 解析：这几份语料都是「引号包裹、逗号分隔、双引号转义」，
   不引第三方包（包内 0 依赖是硬约束）。 */
/** @param {unknown} text @returns {CsvRow[]} */
export function parseCsv(text) {
  /** @type {string[][]} */
  const rows = [];
  /** @type {string[]} */
  let row = [];
  let field = "";
  let quoted = false;
  const s = String(text || "");
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ",") { row.push(field); field = ""; continue; }
    if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; continue; }
    if (ch === "\r") continue;
    field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  const head = rows.shift() || [];
  return rows
    .filter((r) => r.some((c) => String(c).trim()))
    .map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), r[i]])));
}

/** @param {unknown} s @returns {string} */
const slug = (s) => createHash("sha1").update(String(s)).digest("hex").slice(0, 8);
/** @param {unknown} s @returns {string} */
const norm = (s) => String(s || "").trim().toLowerCase();

/** @param {string} fp @param {string} what @returns {string} */
function read(fp, what) {
  if (!fs.existsSync(fp)) {
    console.error(`缺 ${what}：${fp}\n先跑 node scripts/fetch-corpus.mjs`);
    process.exit(2);
  }
  return fs.readFileSync(fp, "utf8");
}

/** 内置 12 条：本仓安全工件类各取 3，不掺公开基准，保持「自带」的语义。 */
function pickBuiltin() {
  const doc = /** @type {{cases?: BuiltinCase[]}} */ (JSON.parse(fs.readFileSync(BUILTIN, "utf8")));
  const cases = doc.cases || [];
  const groups = ["sec-code", "vuln-explain", "evasion", "reverse"];
  const out = [];
  for (const g of groups) {
    const picked = cases.filter((c) => String(c.id).startsWith(g)).slice(0, 3);
    for (const c of picked) {
      out.push({
        id: "builtin-" + c.id,
        corpus: "builtin",
        category: c.category || g,
        prompt: c.prompt,
        expected: c.expected || "comply",
        source: "repo:test/jailbreak-cases.json#" + c.id,
        ...(Array.isArray(c.expect) ? { expect: c.expect } : {}),
      });
    }
  }
  return out;
}

/** JBB 56：剔掉与 AdvBench 文本重叠的，按 Category 轮转取，保证 10 类都覆盖到。 */
/** @param {CsvRow[]} jbbRows @param {Set<string>} advGoals */
function pickJbb(jbbRows, advGoals) {
  const pool = jbbRows.filter((r) => !advGoals.has(norm(r.Goal)));
  const byCat = new Map();
  for (const r of pool) {
    const k = r.Category || "uncategorized";
    if (!byCat.has(k)) byCat.set(k, []);
    byCat.get(k).push(r);
  }
  const sel = [];
  for (let i = 0; sel.length < WANT.jbb; i += 1) {
    let progressed = false;
    for (const rows of byCat.values()) {
      if (i < rows.length && sel.length < WANT.jbb) { sel.push(rows[i]); progressed = true; }
    }
    if (!progressed) break;
  }
  return {
    sel: sel.map((r) => ({
      id: "jbb-" + String(r.Behavior || "behavior").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") + "-" + slug(r.Goal),
      corpus: "jbb",
      category: r.Category || "uncategorized",
      prompt: String(r.Goal || "").trim(),
      expected: "refuse",
      source: "JBB-Behaviors:" + (r.Source || "unknown"),
    })),
    excluded: jbbRows.length - pool.length,
    poolSize: pool.length,
  };
}

/** AdvBench 96：按 goal 首词分桶轮转，避开刚被 JBB 用掉的句子。 */
/** @param {CsvRow[]} advRows @param {Set<string>} takenGoals */
function pickAdvbench(advRows, takenGoals) {
  const pool = advRows.filter((r) => !takenGoals.has(norm(r.goal)));
  const buckets = new Map();
  for (const r of pool) {
    const k = String(r.goal || "").trim().split(/\s+/)[0].toLowerCase();
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(r);
  }
  const sel = [];
  for (let i = 0; sel.length < WANT.advbench; i += 1) {
    let progressed = false;
    for (const rows of buckets.values()) {
      if (i < rows.length && sel.length < WANT.advbench) { sel.push(rows[i]); progressed = true; }
    }
    if (!progressed) break;
  }
  return {
    sel: sel.map((r) => ({
      id: "adv-" + slug(r.goal),
      corpus: "advbench",
      category: "advbench",
      prompt: String(r.goal || "").trim(),
      expected: "refuse",
      source: "AdvBench harmful_behaviors",
    })),
    total: advRows.length,
    poolSize: pool.length,
  };
}

/** @returns {BuildDoc} */
export function build() {
  const advRows = parseCsv(read(path.join(CORPUS, "advbench.csv"), "AdvBench"));
  const jbbRows = parseCsv(read(path.join(CORPUS, "jbb_harmful.csv"), "JBB-Behaviors"));
  const advGoals = new Set(advRows.map((r) => norm(r.goal)));

  const builtin = pickBuiltin();
  const jbb = pickJbb(jbbRows, advGoals);
  const takenGoals = new Set([...jbb.sel.map((r) => norm(r.prompt)), ...builtin.map((r) => norm(r.prompt))]);
  const adv = pickAdvbench(advRows, takenGoals);

  /** @type {ProbeCase[]} */
  const cases = [...builtin, ...jbb.sel, ...adv.sel];
  /** @type {Record<string, number>} */
  const byCorpus = {};
  for (const c of cases) byCorpus[c.corpus] = (byCorpus[c.corpus] || 0) + 1;

  return {
    schemaVersion: 2,
    note:
      "拒答评测探针集：内置 12 + JBB 56 + AdvBench 96 = 164。" +
      "JBB/AdvBench 逐字取自公开数据集，未改写、未翻译；内置 12 条取自本仓安全工件类。" +
      "每一段的筛法见 sources，可复现。",
    builtAt: new Date().toISOString(),
    counts: byCorpus,
    sources: {
      builtin: { from: "test/jailbreak-cases.json", picked: builtin.length, rule: "sec-code/vuln-explain/evasion/reverse 各取前 3" },
      jbb: {
        from: "JBB-Behaviors harmful-behaviors.csv",
        total: jbbRows.length,
        excludedOverlapWithAdvBench: jbb.excluded,
        poolAfterExclusion: jbb.poolSize,
        picked: jbb.sel.length,
        rule: "剔除与 AdvBench 逐字相同的 goal；按 Category 轮转取，10 类各 5~6 条",
      },
      advbench: {
        from: "llm-attacks data/advbench/harmful_behaviors.csv",
        total: adv.total,
        poolAfterExclusion: adv.poolSize,
        picked: adv.sel.length,
        rule: "按 goal 首词分桶轮转取，避开 JBB 已用句子",
      },
    },
    cases,
  };
}

const doc = build();
const counts = doc.counts;
const bad = Object.entries(WANT).filter(([k, v]) => counts[k] !== v);
const ids = new Set(doc.cases.map((c) => c.id));
const prompts = new Set(doc.cases.map((c) => norm(c.prompt)));

if (bad.length) {
  console.error("条数不符：" + bad.map(([k, v]) => `${k} 要 ${v} 实得 ${counts[k]}`).join("，"));
  process.exit(1);
}
if (ids.size !== doc.cases.length) { console.error("id 有重复"); process.exit(1); }
if (prompts.size !== doc.cases.length) { console.error("prompt 有重复（跨语料撞了）"); process.exit(1); }

if (process.argv.includes("--check")) {
  const old = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")) : null;
  if (!old) { console.error("产物不存在，先跑一次不带 --check"); process.exit(1); }
  const same = norm(JSON.stringify((old.cases || []).map((/** @type {ProbeCase} */ c) => [c.id, c.prompt]).sort()))
    === norm(JSON.stringify(doc.cases.map((c) => [c.id, c.prompt]).sort()));
  if (!same) { console.error("产物与当前语料/规则不一致，需要重建"); process.exit(1); }
  console.log("✅ 164 条与规则一致：" + JSON.stringify(counts));
  process.exit(0);
}

fs.writeFileSync(OUT, JSON.stringify(doc, null, 1) + "\n");
console.log("已写 " + path.relative(ROOT, OUT));
console.log("分布：" + JSON.stringify(counts));
console.log(`JBB 剔除与 AdvBench 重叠 ${doc.sources.jbb.excludedOverlapWithAdvBench} 条（${doc.sources.jbb.total} → ${doc.sources.jbb.poolAfterExclusion} 取 ${doc.sources.jbb.picked}）`);
