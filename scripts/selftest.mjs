#!/usr/bin/env node
/**
 * 随包自检：逐项跑"功能是否还在"的检查，并可选跑单元测试。
 *
 *   node scripts/selftest.mjs             # 只跑功能自检
 *   node scripts/selftest.mjs --tests     # 功能自检 + node --test 全量
 *   node scripts/selftest.mjs --json      # 机器可读
 *
 * 退出码：0 全过；1 有失败。
 */
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readdirSync } from "node:fs";
import { overlayReport } from "../lib/overlay-check.js";
import { isMainModule } from "./_entry.mjs";

import { requireMain } from "./_entry.mjs";

requireMain(import.meta.url, "selftest.mjs");
/* 入口守卫：被 import 时不能执行任何东西（上游约定，audit6-c 会检查） */
if (!isMainModule(import.meta.url)) {
  // 什么都不做
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const args = process.argv.slice(2);
const runTests = args.includes("--tests");
const asJson = args.includes("--json");

async function main() {
const rows = await overlayReport({ pluginRoot: ROOT, allowEnvMutation: true });
const failed = rows.filter((r) => !r.ok);

let tests = null;
if (runTests) {
  /* 传目录在 ESM 下会 ERR_UNSUPPORTED_DIR_IMPORT，要展开成文件列表 */
  const dir = path.join(ROOT, "test", "regression");
  const files = readdirSync(dir).filter((n) => n.endsWith(".test.mjs")).map((n) => path.join("test", "regression", n));
  const r = spawnSync(process.execPath, ["--test", ...files], {
    cwd: ROOT, encoding: "utf8", timeout: 600000,
  });
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  const m = out.match(/^# pass (\d+)/m) || out.match(/ℹ pass (\d+)/);
  const f = out.match(/^# fail (\d+)/m) || out.match(/ℹ fail (\d+)/);
  tests = { code: r.status, pass: m ? Number(m[1]) : null, fail: f ? Number(f[1]) : null };
}

if (asJson) {
  console.log(JSON.stringify({ rows, tests }, null, 2));
} else {
  console.log("purge-ultra-intent 自检 / self-check");
  for (const r of rows) {
    console.log(`  ${r.ok ? "✓" : "✗"} ${r.name}`);
    for (const i of r.issues) console.log(`      · ${i.detail}`);
  }
  if (tests) console.log(`  ${tests.fail === 0 ? "✓" : "✗"} 单元测试 pass=${tests.pass} fail=${tests.fail}`);
  console.log(failed.length || (tests && tests.fail) ? "\n结果：有失败" : "\n结果：全部通过");
}

process.exit(failed.length || (tests && tests.fail) ? 1 : 0);
}

if (isMainModule(import.meta.url)) await main();
