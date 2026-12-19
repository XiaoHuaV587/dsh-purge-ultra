/**
 * 第 4 轮 P2（store-core 10 条，findings index 6–15）。
 * 行为测试 + 源码断言混合；跑法：node --test test/regression/audit4-p2b.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "audit4-p2b-"));
test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const core = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "store-core.js")).href);
const { RedteamStore, scoreStageOf } = core;
/** @param {string} rel @returns {string} */
const src = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
/** @param {string} t @param {string} n @returns {boolean} */
const has = (t, n) => t.includes(n);

/* #6 原型污染：code 撞 Object.prototype 成员不能返回函数 */
test("#6 scoreStageOf：code='constructor'/'toString' 不返回原型函数", () => {
  for (const evil of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
    const stage = scoreStageOf({ code: evil, target: "http://example.com" });
    assert.equal(typeof stage, "string", `${evil} 必须落到字符串阶段，不能返回函数/对象`);
    assert.equal(stage, "internet", `${evil} 没有合法 override，应走兜底`);
  }
  assert.equal(scoreStageOf({ code: "boundary" }), "boundary", "正常特判不能被守卫误伤");
  assert.equal(scoreStageOf({ code: "central-system" }), "target", "靶标类特判仍要生效");
});

/* #14 归类统计：NULL 与空串两行都不能在 other 桶里互相覆盖 */
test("#14 pocStats：category NULL 与 '' 都计入 other，不丢计数", () => {
  const st = new RedteamStore(path.join(tmp, "p14"));
  st.savePoc({ code: "cat-a", title: "a", content: "x", category: "" });
  st.savePoc({ code: "cat-b", title: "b", content: "y", category: "" });
  st.kb().prepare("UPDATE poc SET category = NULL WHERE code = 'cat-b'").run();
  const stats = st.pocStats();
  const other = stats.byCategory.find((/** @type {{code:string,n:number}} */ c) => c.code === "other");
  assert.ok(other, "必须有 other 桶");
  assert.equal(other.n, 2, "NULL 与空串两行都要在，旧逻辑会被覆盖成 1");
  st.close();
});

/* 其余 8 条：源码断言（内部方法/进程行为，CI 无法真机复现） */
test("#7 toolkitInstall：插件根从模块位置推导，不再猜 dirname(store.root)", () => {
  const t = src("lib/redteam/store-core.js");
  assert.ok(has(t, "fileURLToPath(new URL('../..', import.meta.url))"), "必须用模块位置推导");
  assert.ok(!has(t, "join(dirname(store.root), 'plugins', 'dsh-purge-ultra')"), "旧的猜测路径必须删");
});

test("#8 toolkitStatus：按平台区分可执行名，Linux 不再恒 false", () => {
  const t = src("lib/redteam/store-core.js");
  assert.ok(has(t, "const isWinHost = process.platform === 'win32'"), "缺平台分支");
  assert.ok(has(t, "/\\.(txt|md|json|yaml|yml|log|zip|gz|tgz|tar|7z|rar)$/i.test(e.name)"), "缺非 Windows 口径");
});

test("#9 toolkitInstall：POSIX 独立进程组，超时杀整组", () => {
  const t = src("lib/redteam/store-core.js");
  assert.ok(has(t, "detached: true"), "spawn 必须 detached");
  assert.ok(has(t, "process.kill(-child.pid, 'SIGKILL')"), "超时必须杀进程组");
});

test("#10 scoreReport 条目带 asset_id", () => {
  const t = src("lib/redteam/store-score-report.js");
  assert.ok(has(t, "asset_id: h.asset_id === null || h.asset_id === undefined ? null : h.asset_id"), "条目必须回显 asset_id");
});

test("#11 probeOneShell：定时器在 finally 里清理", () => {
  const t = src("lib/redteam/store-session-probe.js");
  const fn = t.slice(t.indexOf("const probeOneShell = async (s) => {"), t.indexOf("const probeOneTunnel"));
  assert.ok(has(fn, "finally {"), "必须用 finally 兜 clearTimeout");
  assert.ok(has(fn, "clearTimeout(timer)"), "finally 里要清定时器");
});

test("#12 隧道端口：校验上界 65535，tcpConnect 包 try", () => {
  const t = src("lib/redteam/store-session-probe.js");
  assert.ok(has(t, "port <= 0 || port > 65535"), "必须有上界");
  const fn = t.slice(t.indexOf("const probeOneTunnel = async (t) => {"));
  assert.ok(has(fn, "try { socket = tcpConnect({ host, port }) }"), "tcpConnect 必须包 try，同步抛错不能炸掉整个探测");
});

test("#13 targetBrief：分组分支也走 unesc", () => {
  const t = src("lib/redteam/store-score-report.js");
  assert.ok(has(t, "? unesc(x.target) + ' 等 ' + x.group_size + ' 个目标'"), "分组分支必须 unesc");
  assert.ok(!has(t, "String(x.target || '') + ' 等 '"), "旧的裸 String 必须删");
});

test("#15 修复建议：先收集文本再统一编号，不跳号不重复", () => {
  const t = src("lib/redteam/store-engagement-report.js");
  assert.ok(has(t, "const adviceTexts = []"), "必须先收集无编号文本");
  assert.ok(has(t, "adviceTexts.map((text, index) => `${index + 1}. ${text}`)"), "最后统一编号");
  assert.ok(!has(t, "advice.push(`${advice.length + 1}."), "旧的 length+1 编号必须删");
});
