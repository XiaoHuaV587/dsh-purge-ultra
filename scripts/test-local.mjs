#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/test-local.mjs");
/**
 * 本地体检：分两段跑，总耗时和一次性并发基本持平，但不受 CPU 竞争干扰。
 *
 * 为什么拆：refusal-eval.test.mjs 里有两条对机器负载敏感的用例——
 *  - 「执行器：命令、超时、截断…」用 `Date.now()-t0 < 4000` 兜底，满载时会被拍到 5~9 s；
 *  - 「版本仓：装/列/切/剪」在并发下 installVersion 偶发返回 false（单点 2400 次压测 0 复现）。
 * 这两条单独跑 30 s 稳定全绿，塞进 174 个文件并发里就会假红，把真 bug 的噪声比拉高。
 *
 * 做法：其余回归文件照旧并发跑，这一个文件单独跑；断言、用例、阈值一个字不动，
 * 只是换跑法。任一阶段非 0 即整体失败。
 *
 *   npm test                 → 本脚本（本地快档）
 *   npm run test:serial      → 全串行（CI 用，最稳）
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOLO = "refusal-eval.test.mjs";
const REG_DIR = path.join(ROOT, "test", "regression");

const env = Object.assign({}, process.env, {
  DSH_BASE: process.env.DSH_BASE || "/opt/dsh/node_modules/@deepseek-ai",
});

/** @type {string[]} */
let files = [];
try {
  files = fs
    .readdirSync(REG_DIR)
    .filter((f) => f.endsWith(".test.mjs"))
    .filter((f) => f !== SOLO)
    .sort();
} catch (e) {
  console.error("test-local: 读不到 test/regression:", /** @type {{message?:unknown}} */ (e).message);
  process.exit(1);
}

const soloPath = path.join(REG_DIR, SOLO);
if (!fs.existsSync(soloPath)) {
  console.error("test-local: 找不到 " + SOLO + "，拒绝用残缺的用例集冒充体检");
  process.exit(1);
}

/** 从 TAP 输出里取计数：pass / fail / skipped / not-run 分开报。
    R9-4 的教训是"没跑的执行被算成通过"，所以这里必须把没执行的数单独列出来；
    `notRun = tests - pass - fail - skipped`，只要它不为 0 就说明有子测试没被计入。 */
/** @typedef {{tests:number,pass:number,fail:number,skipped:number,notRun:number}} RunCounts */
/** @typedef {RunCounts & {skipNames:string[]}} TestStats */
/** @typedef {{ok:boolean,code:number,sec:string,stats:TestStats}} StageResult */

/** @param {string} text @returns {TestStats} */
function tally(text) {
  /* Node 22 的 tap reporter 打 `# tests 936`，Node 24 打 `ℹ tests 936`；两种都得认，
     否则 Node 24 下统计全成 0，等于又一次「没跑算通过」。 */
  /** @param {string} key @returns {number} */
  const num = (key) => Number((new RegExp("^(?:#|ℹ) " + key + " (\\d+)", "m").exec(text) || [0, 0])[1] || 0);
  const tests = num("tests");
  const pass = num("pass");
  const fail = num("fail");
  const skipped = num("skipped");
  const notRun = Math.max(0, tests - pass - fail - skipped);
  /* 跳过的名字也要列出来：TAP（Node 22）打 `ok N - 名 # SKIP 因`，
     spec 风格（Node 24）打 `﹣ 名 (0.4ms) # 因`，两种都收。 */
  const skipNames = [
    ...[...text.matchAll(/^ *(?:not )?ok \d+ - (.*?)# SKIP(?: (.*))?$/gm)]
      .map((m) => m[1].trim() + (m[2] ? "（" + m[2].trim() + "）" : "")),
    ...[...text.matchAll(/^ *﹣ (.+?) \(\d[\d.]*ms\) # (.+)$/gm)]
      .map((m) => m[1].trim() + "（" + m[2].trim() + "）"),
  ];
  return { tests, pass, fail, skipped, notRun, skipNames };
}

/** @param {string} label @param {string[]} args @returns {StageResult} */
function stage(label, args) {
  const t0 = Date.now();
  console.error("\n[test-local] " + label + " 开始…");
  const r = spawnSync(process.execPath, [...args, "--test-reporter=tap"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env,
    cwd: ROOT,
  });
  const out = String(r.stdout || "");
  if (out) process.stdout.write(out);
  if (r.stderr) process.stderr.write(String(r.stderr));
  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  if (r.error) {
    console.error("[test-local] " + label + " 启动失败: " + r.error.message);
    return { ok: false, code: 1, sec, stats: tally(out) };
  }
  const code = r.status === null ? 1 : r.status;
  const stats = tally(out);
  console.error("[test-local] " + label + " 结束：" + sec + " s，exit=" + code);
  console.error(
    "[test-local]   项 " + stats.tests + "｜通过 " + stats.pass + "｜失败 " + stats.fail +
    "｜跳过 " + stats.skipped + "｜未执行 " + stats.notRun,
  );
  for (const s of stats.skipNames) console.error("[test-local]   跳过：" + s);
  if (stats.tests === 0) console.error("[test-local]   警告：一项都没统计到，说明输出格式没被识别（不许当成通过）");
  return { ok: code === 0 && stats.tests > 0, code, sec, stats };
}

const bulk = stage("并发段（" + files.length + " 个文件）", [
  "--test",
  ...files.map((f) => path.join("test", "regression", f)),
]);

const solo = stage("单独段（" + SOLO + "）", ["--test", "--test-concurrency=1", path.join("test", "regression", SOLO)]);

const total = (Number(bulk.sec) + Number(solo.sec)).toFixed(1);
/** @param {keyof RunCounts} k @returns {number} */
const sum = (k) => Number((bulk.stats && bulk.stats[k]) || 0) + Number((solo.stats && solo.stats[k]) || 0);
console.error(
  "\n[test-local] 总耗时 " + total + " s｜并发段 " + (bulk.ok ? "通过" : "失败") + "｜单独段 " + (solo.ok ? "通过" : "失败"),
);
console.error(
  "[test-local] 合计 项 " + sum("tests") + "｜通过 " + sum("pass") + "｜失败 " + sum("fail") +
  "｜跳过 " + sum("skipped") + "｜未执行 " + sum("notRun"),
);

if (!bulk.ok) process.exit(bulk.code || 1);
process.exit(solo.ok ? 0 : solo.code || 1);
