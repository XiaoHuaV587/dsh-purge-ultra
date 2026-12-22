/**
 * 第 4 轮 P2（lib/index.js 5 条 + continue-retry 导出，findings index 21–25）。
 * 跑法：node --test test/regression/audit4-p2d.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTracker, continueUsedOf } from "../../lib/continue-retry.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const idx = fs.readFileSync(path.join(ROOT, "lib", "index.js"), "utf8");
const gw = fs.readFileSync(path.join(ROOT, "lib", "bootstrap", "gateway-router.js"), "utf8");
const pc = fs.readFileSync(path.join(ROOT, "lib", "bootstrap", "purge-command.js"), "utf8");
const support = fs.readFileSync(path.join(ROOT, "lib", "bootstrap", "index-support.js"), "utf8");
const cr = fs.readFileSync(path.join(ROOT, "lib", "continue-retry.js"), "utf8");
/** @param {string} s @param {string} n */
const has = (s, n) => s.includes(n);
/** @param {string} s @param {string} a @param {string} b */
const between = (s, a, b) => {
  const i = s.indexOf(a);
  assert.ok(i > 0, `找不到 ${a}`);
  const j = s.indexOf(b, i);
  assert.ok(j > i, `找不到 ${b}`);
  return s.slice(i, j);
};

test("#21 内部日志：0600 + 不跟随软链 + 失败不影响主流程", () => {
  assert.ok(has(support, "function openPurgeLogFd()"));
  assert.ok(has(support, "c.O_NOFOLLOW"));
  assert.ok(has(support, "0o600"));
  assert.ok(has(support, "fs.writeSync(fd, line"));
  assert.ok(!has(support, "fs.appendFileSync(PURGE_INTERNAL_LOG"), "旧 appendFileSync 必须删");
});

test("#22 scoped 回滚不再全局撤 shim", () => {
  const block = between(pc, "if (!out.scoped) {", "} else {");
  assert.ok(block.includes("revertAllShims"), "shim 回滚必须在非 scoped 分支内");
  assert.ok(has(pc, "out.shim = {};"), "scoped 分支必须给空 shim");
});

test("#23 /uninstall 先排程再发响应，排程失败写进响应", () => {
  const block = between(gw, "const result = await uninstaller.uninstallPurge();", "sendJson(response, result.ok ? 200 : 500,");
  assert.ok(block.includes("scheduleCleanupRestart"), "排程必须在 sendJson 之前");
  assert.ok(block.includes("cleanupRestart = { ok: false, error:"), "排程失败必须落字段");
  assert.ok(has(gw, "cleanup_restart: cleanupRestart,"));
});

test("#24 GET 如实回 continueUsed，POST 达上限回 409", () => {
  assert.ok(has(cr, "export function continueUsedOf(sessionId)"));
  assert.ok(has(cr, "usedContinueOf(sessionId)"));
  assert.ok(has(gw, "continueUsed: continueRetry.continueUsedOf(sessionId),"));
  assert.ok(has(gw, 'sendJson(response, 409, { ok: false, error: "已达继续上限" })'));
});

test("#24 tracker.usedContinueOf 行为正确", () => {
  const tr = createTracker();
  assert.equal(tr.usedContinueOf("s1"), 0);
  assert.equal(tr.takeContinue("s1", 1, 3), true);
  assert.equal(tr.takeContinue("s1", 2, 3), true);
  assert.equal(tr.usedContinueOf("s1"), 2);
  assert.equal(tr.usedContinueOf("missing"), 0);
  assert.equal(typeof continueUsedOf, "function");
});

test("#25 /drill-grant POST 有 try/catch 兜底 500", () => {
  const block = between(gw, 'if (request.method === "POST") {\n            /* 第 4 轮 P2', "return;\n          }");
  assert.ok(block.includes("try {"), "必须包 try");
  assert.ok(block.includes("sendJson(response, 500, { ok: false, error:"), "必须有 500 兜底");
});

test("F04/F05：宿主与 shim 回滚同处卸载锁区间，锁由 finally 兜底释放", () => {
  const uninstall = fs.readFileSync(path.join(ROOT, "lib", "uninstall.js"), "utf8");
  const acquire = uninstall.indexOf("let uninstallLockRelease");
  assert.ok(acquire > 0, "必须存在卸载锁句柄变量");
  const finallyPos = uninstall.indexOf("} finally {", acquire);
  assert.ok(finallyPos > acquire, "锁区间必须有 finally 兜底");
  const lockedBody = uninstall.slice(acquire, finallyPos);
  assert.match(lockedBody, /core\.revertAll\(/, "宿主补丁回滚必须在锁内");
  assert.match(lockedBody, /core\.revertAllShims\(/, "shim 回滚必须在同一锁区间");
  const finallyBody = uninstall.slice(finallyPos, uninstall.indexOf("}", uninstall.indexOf("uninstallLockRelease?.()", finallyPos)) + 1);
  assert.match(finallyBody, /uninstallLockRelease\?\.\(\)/, "finally 必须释放锁");
  assert.doesNotMatch(uninstall, /uninstallLockRelease\(\)|lockRelease\(\)/, "卸载流程不得再手动分散释放锁");
});
