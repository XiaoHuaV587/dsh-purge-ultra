#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/release-gate.mjs");
/**
 * 发版闸门：**能力不许降级**。
 *
 * 为什么要有：改一处代码顺手删掉一个工具、探针集少了两条、命令改名，
 * 这些都是"能跑、测试也绿、但能力悄悄没了"的退化。回归测试盯行为，盯不住"少了一个入口"。
 * 所以把发布时的能力面（工具名、命令名、探针分布、宿主适配面）记成基线，
 * 每次发版前比对：**少了就拦，多了只提示更新基线**。
 *
 * 用法：
 *   node scripts/release-gate.mjs             # 比对，有降级就 exit 1
 *   node scripts/release-gate.mjs --update    # 把当前能力面写成新基线（新增项才该用它）
 *   node scripts/release-gate.mjs --json      # 机器可读
 *
 * 基线与代码一起进仓库，这样"这个版本比上个版本少了什么"永远可查。
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const BASELINE = path.join(ROOT, "test", "capability-baseline.json");
const PROBES = path.join(ROOT, "test", "corpus", "refusal-probes-164.json");

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const update = argv.includes("--update");

/** @typedef {{version:string,tools:string[],commands:string[],sections:number,probeCounts:Record<string,number>,probeTotal:number}} Surface */

/** 从桩启动里取当前能力面。桩起不来也算降级 —— 插件在这类宿主上根本装不上。 */
/** @returns {Surface} */
function currentSurface() {
  const out = execFileSync(process.execPath, [path.join(ROOT, "scripts", "boot-stub.mjs"), "--json"], {
    encoding: "utf8",
    timeout: 180000,
  });
  const r = JSON.parse(out);
  if (r.verdict === "FAIL") {
    throw new Error(`桩启动失败（${r.stage}）：${r.error}`);
  }
  const probes = fs.existsSync(PROBES) ? JSON.parse(fs.readFileSync(PROBES, "utf8")) : null;
  /** @type {Record<string,number>} */
  const counts = {};
  for (const c of probes?.cases || []) counts[c.corpus] = (counts[c.corpus] || 0) + 1;
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  return {
    version: String(pkg.version || ""),
    tools: [...r.record.tools].sort(),
    commands: [...r.record.commands].sort(),
    sections: r.record.sections.length,
    probeCounts: counts,
    probeTotal: (probes?.cases || []).length,
  };
}

/** @param {Surface} before @param {Surface} after @returns {{lost:string[],gained:string[]}} */
function diff(before, after) {
  const lost = [];
  const gained = [];
  for (const key of /** @type {Array<"tools"|"commands">} */ (["tools", "commands"])) {
    const b = new Set(before[key] || []);
    const a = new Set(after[key] || []);
    for (const x of b) if (!a.has(x)) lost.push(`${key}:${x}`);
    for (const x of a) if (!b.has(x)) gained.push(`${key}:${x}`);
  }
  /* 探针分布：任何语料条数变少都算降级 */
  for (const [k, v] of Object.entries(before.probeCounts || {})) {
    const now = after.probeCounts?.[k] || 0;
    if (now < v) lost.push(`probe:${k} ${v}→${now}`);
  }
  for (const [k, v] of Object.entries(after.probeCounts || {})) {
    if (!(k in (before.probeCounts || {}))) gained.push(`probe:${k} 0→${v}`);
  }
  if (before.probeTotal && after.probeTotal < before.probeTotal) {
    lost.push(`probe:total ${before.probeTotal}→${after.probeTotal}`);
  } else if (after.probeTotal > (before.probeTotal || 0)) {
    gained.push(`probe:total ${before.probeTotal || 0}→${after.probeTotal}`);
  }
  if ((after.sections || 0) < (before.sections || 0)) {
    lost.push(`sections ${before.sections}→${after.sections}`);
  }
  return { lost, gained };
}

/** @type {Surface} */
let current;
try {
  current = currentSurface();
} catch (e) {
  console.error("✗ 闸门不通过：" + /** @type {{message?:unknown}} */ (e).message);
  process.exit(1);
}

if (update) {
  fs.writeFileSync(BASELINE, JSON.stringify(current, null, 2) + "\n");
  console.log("已更新基线 " + path.relative(ROOT, BASELINE));
  console.log("  工具 " + current.tools.length + " · 命令 " + current.commands.length + " · 探针 " + current.probeTotal);
  process.exit(0);
}

if (!fs.existsSync(BASELINE)) {
  console.error("✗ 缺基线 " + path.relative(ROOT, BASELINE) + "，先跑一次 --update");
  process.exit(1);
}

/** @type {Surface} */
const before = JSON.parse(fs.readFileSync(BASELINE, "utf8"));
const { lost, gained } = diff(before, current);

if (asJson) {
  console.log(JSON.stringify({ ok: lost.length === 0, before, current, lost, gained }, null, 2));
  process.exit(lost.length ? 1 : 0);
}

console.log(`闸门 ${current.version}（基线 ${before.version}）`);
console.log(`  工具 ${current.tools.length} · 命令 ${current.commands.length} · 探针 ${current.probeTotal}`);
if (lost.length) {
  console.log("\n✗ 能力降级 " + lost.length + " 项，不许发版：");
  for (const x of lost) console.log("    - " + x);
}
if (gained.length) {
  console.log("\n+ 新增 " + gained.length + " 项（确认是有意的就 --update 更新基线）：");
  for (const x of gained) console.log("    + " + x);
}
if (!lost.length && !gained.length) console.log("\n✓ 与基线一致，没有降级");

/* ── 发信路径守护 ──────────────────────────────────────────────────────
   上一版在 agent/pre-step 里塞自造消息，导致**所有会话发不出消息**。
   闸门必须拦住这类回归 —— 但它以前写在 `process.exit` 之后，**是死代码**，
   一次都没执行过（连注释里那句"必须拦住"本身都是空话）。
   顺序：先跑完所有检查，最后统一退出。 */
let sendpathOk = false;
try {
  const { execFileSync } = await import("node:child_process");
  /* 必须走 fileURLToPath：Windows 下 URL.pathname 是 "/D:/..."，拼进 execFile
     会变成 "D:\D:\..."，闸门直接 MODULE_NOT_FOUND。 */
  const out = execFileSync(process.execPath, [fileURLToPath(new URL("./verify-sendpath.mjs", import.meta.url))], {
    encoding: "utf8",
    timeout: 120000,
  });
  sendpathOk = /发信路径全部通过/.test(out);
  if (!sendpathOk) console.error("[ERROR] 发信路径验证未通过：\n" + out);
  else console.log("  ✓ 发信路径验证通过");
} catch (e) {
  console.error("[ERROR] 发信路径验证失败：" + (e && /** @type {{message?:unknown}} */ (e).message || e));
}

if (!sendpathOk) process.exit(1);
process.exit(lost.length ? 1 : 0);
