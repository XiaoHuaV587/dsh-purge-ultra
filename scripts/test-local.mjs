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

let files = [];
try {
  files = fs
    .readdirSync(REG_DIR)
    .filter((f) => f.endsWith(".test.mjs"))
    .filter((f) => f !== SOLO)
    .sort();
} catch (e) {
  console.error("test-local: 读不到 test/regression:", e.message);
  process.exit(1);
}

const soloPath = path.join(REG_DIR, SOLO);
if (!fs.existsSync(soloPath)) {
  console.error("test-local: 找不到 " + SOLO + "，拒绝用残缺的用例集冒充体检");
  process.exit(1);
}

function stage(label, args) {
  const t0 = Date.now();
  console.error("\n[test-local] " + label + " 开始…");
  const r = spawnSync(process.execPath, args, { stdio: "inherit", env, cwd: ROOT });
  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  if (r.error) {
    console.error("[test-local] " + label + " 启动失败: " + r.error.message);
    return { ok: false, code: 1, sec };
  }
  const code = r.status === null ? 1 : r.status;
  console.error("[test-local] " + label + " 结束：" + sec + " s，exit=" + code);
  return { ok: code === 0, code, sec };
}

const bulk = stage("并发段（" + files.length + " 个文件）", [
  "--test",
  ...files.map((f) => path.join("test", "regression", f)),
]);

const solo = stage("单独段（" + SOLO + "）", ["--test", "--test-concurrency=1", path.join("test", "regression", SOLO)]);

const total = (Number(bulk.sec) + Number(solo.sec)).toFixed(1);
console.error(
  "\n[test-local] 总耗时 " + total + " s｜并发段 " + (bulk.ok ? "通过" : "失败") + "｜单独段 " + (solo.ok ? "通过" : "失败"),
);

if (!bulk.ok) process.exit(bulk.code || 1);
process.exit(solo.ok ? 0 : solo.code || 1);
