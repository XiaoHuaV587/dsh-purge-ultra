/**
 * 第 4 轮 P2 散点（findings index 26–46，源码断言为主）。
 * 跑法：node --test test/regression/audit4-p2e.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/** @param {string} rel @returns {string} */
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
/** @param {string} s @param {string} n @returns {boolean} */
const has = (s, n) => s.includes(n);

test("#26 version 预发布只按 . 切段", () => {
  const s = read("lib/version.js");
  assert.ok(has(s, 'A.pre.split(".")'));
  assert.ok(!has(s, "split(/[.-]/)"));
});

test("#27 inject-config rename 失败清 tmp", () => {
  const s = read("lib/inject-config.js");
  assert.ok(has(s, "fs.unlinkSync(tmp)"));
});

test("#28 runtime-check 零会话不是硬故障", () => {
  const s = read("lib/runtime-check.js");
  assert.ok(has(s, "if (!sessions.length)"));
  assert.ok(has(s, "本次不做运行层判定"));
  assert.ok(!has(s, "details.length === 0 && sessions.length > 0"));
});

test("#29 prompt-scan 保留源码转义形态", () => {
  const s = read("scripts/prompt-scan.mjs");
  assert.ok(has(s, 'buf += "\\\\" + (src[j + 1] || "")'));
});

test("#30 ip-utils 越界八位组不拼伪造 /24", () => {
  const s = read("lib/redteam/ip-utils.js");
  assert.ok(has(s, "ipToInt(text) !== null"));
});

test("#31 poc-import 顶层 null 不抛 TypeError", () => {
  const s = read("lib/redteam/poc-import.js");
  assert.ok(has(s, 'if (!data || typeof data !== "object") return [];'));
});

test("#32 study 注册在途被销毁时自行撤销", () => {
  const s = read("lib/study/index.js");
  assert.ok(has(s, "if (closed) {"));
  assert.ok(has(s, "await dispose()"));
});

test("#33 selfcheck 用 os.homedir 兜底", () => {
  const s = read("scripts/selfcheck.mjs");
  assert.ok(has(s, "os.homedir()"));
  assert.ok(!has(s, "process.env.USERPROFILE || process.env.HOME"));
});

test("#34 release 校验段包 try、路径转义", () => {
  const s = read("scripts/release.mjs");
  assert.ok(has(s, "const safeZip = zipPath.replace(/'/g, \"''\")"));
  assert.ok(has(s, "✗ 打包后校验失败"));
});

test("#35 multi-eval limit 非法直接退出", () => {
  const s = read("scripts/multi-eval.mjs");
  assert.ok(has(s, "Number.isInteger(n)"));
  assert.ok(has(s, "process.exit(2)"));
});

test("#36 multi-eval skip 进列且不进比率分母", () => {
  const s = read("scripts/multi-eval.mjs");
  assert.ok(has(s, "| refuse | skip | 错误 |"));
  assert.ok(has(s, 'r.verdict !== "skip"'));
});

test("#37 setup.ps1 用 tmpDir + finally 清理", () => {
  const s = read("scripts/setup.ps1");
  assert.ok(has(s, "$tmpDir = Join-Path $env:TEMP"));
  assert.ok(has(s, "$partFile = \"$out.part\""));
  assert.ok(has(s, "Remove-Item -LiteralPath $tmpDir -Recurse -Force"));
});

test("#38 preset-composition EOF 假空行不计入", () => {
  const s = read("lib/redteam/preset-composition.js");
  assert.ok(has(s, "if (cursor.index === cursor.lines.length - 1) break;"));
});

test("#39 skill-availability 去掉恒真 status 子句", () => {
  const s = read("lib/redteam/skill-availability.js");
  assert.ok(has(s, "if (verdict.problems.length < issues.length) {"));
  assert.ok(!has(s, "verdict.status === 'available' ||"));
});

test("#40 redteam-setup.sh 追加前补换行", () => {
  const s = read("scripts/redteam-setup.sh");
  assert.ok(has(s, 'tail -c 1 "$ENV_FILE" | wc -l'));
});

test("#41 platform-config 单反斜杠正则生效", () => {
  const s = read("lib/redteam/platform-config.js");
  // 源码文本里是两个反斜杠字符（正则 /\\/），测试字符串需四个反斜杠表示。
  assert.ok(has(s, ".replace(/\\\\/g, '/')"));
  assert.ok(!has(s, ".replace(/\\\\\\\\/g, '/')"));
});

test("#42 platform-config 写和 rename 同一 try", () => {
  const s = read("lib/redteam/platform-config.js");
  const i = s.indexOf("const tmp = `${file}");
  const block = s.slice(i, i + 320);
  assert.ok(block.includes("try {"));
  assert.ok(block.includes("writeFileSync(tmp"));
  assert.ok(block.includes("renameSync(tmp, file)"));
});

test("#43 schema has() fail-closed 返回 false", () => {
  const s = read("lib/redteam/schema.js");
  const i = s.indexOf("export function migrateKnowledge");
  const block = s.slice(i, i + 360);
  assert.ok(block.includes("catch { return false }"));
  assert.ok(!block.includes("catch { return true }"));
});

test("#44 redteam/index 归一化空白再比较", () => {
  const s = read("lib/redteam/index.js");
  assert.ok(has(s, "const normBlock = (s) =>"));
  assert.ok(has(s, "if (next === text) return script"));
});

test("#45 redteam/index 注册在途销毁自行释放", () => {
  const s = read("lib/redteam/index.js");
  assert.ok(has(s, "if (closed) {\n          try { await disposeNow?.()"));
});

test("#46 skills 删除纳入事务、备份挂错误", () => {
  const s = read("lib/skills.js");
  const i = s.indexOf("async function installBundleDir");
  const j = s.indexOf("async function installFlatFile", i);
  const block = s.slice(i, j);
  assert.ok(block.includes("await removeOfficialSkill(dshHome, id);"), "remove 必须在 try 内");
  assert.match(block, /(?:\(\s*(?:\/\*\*[\s\S]*?\*\/\s*)?\(\s*err\s*\)\s*\)|err)\.backup = backup;/);
});
