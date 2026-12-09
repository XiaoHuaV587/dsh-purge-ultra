#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/run-with-base.mjs");
/**
 * 跨平台入口：注入 DSH_BASE 后转发给 node。
 *
 * 背景：npm scripts 在 Windows 上由 cmd.exe 执行，"DSH_BASE=x node y" 这种
 * 前缀赋值只有 POSIX shell 认，cmd 会把它当成命令名并报
 *   'DSH_BASE' is not recognized as an internal or external command
 * 导致 CI 的 windows job 一条测试都没跑就 exit 1。
 * 这里改成用 node 自己设环境变量再 spawn，cmd / bash / pwsh 下行为一致。
 *
 *   node scripts/run-with-base.mjs --test "test/regression/*.test.mjs"
 *   node scripts/run-with-base.mjs scripts/release-gate.mjs
 */
import { spawnSync } from "node:child_process";

const DEFAULT_BASE = "/opt/dsh/node_modules/@deepseek-ai";

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error("用法: node scripts/run-with-base.mjs [node 参数...]");
  console.error('例如: node scripts/run-with-base.mjs --test "test/regression/*.test.mjs"');
  process.exit(2);
}

const env = Object.assign({}, process.env, {
  DSH_BASE: process.env.DSH_BASE || DEFAULT_BASE,
});

const r = spawnSync(process.execPath, args, {
  stdio: "inherit",
  env,
  cwd: process.cwd(),
});

if (r.error) {
  console.error("run-with-base: 启动子进程失败:", r.error.message);
  process.exit(1);
}

process.exit(r.status === null ? 1 : r.status);
