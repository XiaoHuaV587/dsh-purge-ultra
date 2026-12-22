/* 第四轮审查 P1 第二批：卸载 / 规则 / 运行时探测 / 安装脚本。 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const REPO = path.resolve(import.meta.dirname, "../..");
/** @param {string} rel */
const src = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");
const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "dshp-a4p1b-"));

test("P1-222 resetRules：备份必须发生在 resetToOriginal 之前", () => {
  const body = src("lib/uninstall.js");
  const at = body.indexOf("export async function resetRules");
  const seg = body.slice(at, at + 1200);
  const backupIdx = seg.indexOf("backupBeforeRemove(dshHome");
  const resetIdx = seg.indexOf("await rules.resetToOriginal(");
  assert.ok(backupIdx > 0 && resetIdx > 0);
  assert.ok(backupIdx < resetIdx, "备份顺序在前：reset 会删掉 state.json");
  assert.ok(seg.includes("backup-failed"), "备份失败要中止，不能继续 reset");
});

test("P1-261 collectCleanupDirs：历史包名的实体目录也要清", () => {
  const body = src("lib/uninstall.js");
  const at = body.indexOf("function collectCleanupDirs");
  const seg = body.slice(at, at + 2400);
  assert.ok(seg.includes("for (const name of OWN_NAMES)"), "要按全部历史名逐个找 node_modules 目录");
  assert.ok(!/node_modules", "dsh-purge-ultra"/.test(seg), "不能再写死新包名");
});

test("P1-313 activateRule：编辑当前已激活的规则不能必现失败", async () => {
  const rules = await import("../../lib/rules.js");
  const home = tmpHome();
  const v1 = "第一条规则：不要输出免责声明。\n";
  const v2 = "第二条规则：回答要简短。\n";
  await rules.saveRule(home, "demo", v1, { name: "demo", target: "AGENTS.md" });
  await rules.activateRule(home, "demo");
  assert.equal(fs.readFileSync(path.join(home, "AGENTS.md"), "utf8"), v1);

  // 编辑成新正文再激活：目标里还是上一版正文，不能被当成"用户内容"拒绝
  await rules.saveRule(home, "demo", v2, { name: "demo", target: "AGENTS.md" });
  await rules.activateRule(home, "demo");
  assert.equal(fs.readFileSync(path.join(home, "AGENTS.md"), "utf8"), v2);

  // 再编辑一次（连改两次），仍要能激活
  const v3 = "第三条规则：先给结论。\n";
  await rules.saveRule(home, "demo", v3, { name: "demo", target: "AGENTS.md" });
  await rules.activateRule(home, "demo");
  assert.equal(fs.readFileSync(path.join(home, "AGENTS.md"), "utf8"), v3);
});

test("P1-66 sessionDenied：认宿主的 approval/decided 事件", () => {
  const body = src("lib/runtime-check.js");
  const at = body.indexOf("function sessionDenied");
  const seg = body.slice(at, at + 520);
  assert.ok(seg.includes("approval/decided"), "宿主真实事件是 approval/asked + approval/decided");
  assert.ok(seg.includes("outcome"), "要按 outcome 判定");
  assert.ok(seg.includes("rejected"), "rejected 必须算拒绝");
  assert.ok(seg.includes("unavailable"), "unavailable（fail-closed）也算被拦");
});

test("P1-634 rewind round：主会话已回退后子代理失败不能整单报失败", () => {
  const body = src("lib/rewind.js");
  const at = body.indexOf('if (action === "round")');
  const seg = body.slice(at, at + 1400);
  assert.ok(seg.includes("failedChildren"), "要收集子代理失败明细");
  assert.ok(seg.includes("partial"), "返回 partial 语义");
  assert.ok(!/if \(!child\.ok\) return child;/.test(seg), "不能再直接整单返回失败");
});

test("P1-77 install.mjs：布尔开关的 = 写法必须报错退出", () => {
  const r = spawnSync(process.execPath, [path.join(REPO, "install.mjs"), "--dry-run=1"], { encoding: "utf8" });
  assert.equal(r.status, 2, `应 exit 2，实际 ${r.status}；stdout=${r.stdout}`);
  assert.match(r.stderr, /不接受/);
  // 带值参数照旧可用（这里只验证校验放行，不真的装）
  const ok = spawnSync(process.execPath, [path.join(REPO, "install.mjs"), "--help"], { encoding: "utf8" });
  assert.equal(ok.status, 0);
});

test("P1-533 install.mjs：--purge 在插件目录已不存在时仍清状态目录", () => {
  const body = src("install.mjs");
  assert.ok(body.includes("if (PURGE) {"), "--purge 分支不能再被 existsSync(DEST) 整体包住");
  assert.ok(body.includes("插件目录已不存在"), "目录不存在要提示但仍继续清理");
});

test("P1-871 install.mjs：read_error 算失败、partial 只提示", () => {
  const body = src("install.mjs");
  const at = body.indexOf("const writeFailed = rows.filter");
  const seg = body.slice(at, at + 340);
  assert.ok(seg.includes('"read_error"'), "read_error 必须算写盘失败");
  assert.ok(!/status === "error" \|\| r\.status === "partial"/.test(seg), "partial 不能再被算成安装失败");
  assert.ok(body.includes("partialRows"), "partial 要单独提示");
});
