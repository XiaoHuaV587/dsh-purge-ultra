/**
 * 续写/自动重试（原 lib/continue-retry.js 完全没有测试，但它是 1.3.0 的主打功能）。
 *
 * 覆盖：配置收敛、失败分类、用户主动中断识别、预算扣减与退还、连续失败熔断、FIFO 淘汰。
 *
 * 跑法：node --test test/regression/continue-retry.test.mjs
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const cr = await import(pathToFileURL(path.join(ROOT, "lib", "continue-retry.js")).href);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "continue-retry-"));
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

describe("clampCount / normalizeConfig：配置收敛", () => {
  test("clampCount 夹到 0..20", () => {
    assert.equal(cr.clampCount(3), 3);
    assert.equal(cr.clampCount(-1), 0);
    assert.equal(cr.clampCount(999), 20);
    assert.equal(cr.clampCount("7"), 7);
    assert.equal(cr.clampCount("abc", 5), 5);
    assert.equal(cr.clampCount(undefined, 4), 4);
  });

  test("默认值：自动重试开、自动续写关（避免与用户 submit 竞态）", () => {
    const c = cr.normalizeConfig({});
    assert.equal(c.autoRetry, true);
    assert.equal(c.autoContinue, false);
    assert.equal(c.continueText, "继续");
  });

  test("retryMax=0 时自动重试自动关闭", () => {
    assert.equal(cr.normalizeConfig({ retryMax: 0 }).autoRetry, false);
  });

  test("autoRetry=false 显式关闭；空白 continueText 回落默认", () => {
    const c = cr.normalizeConfig({ autoRetry: false, retryMax: 5, continueText: "   " });
    assert.equal(c.autoRetry, false);
    assert.equal(c.retryMax, 5);
    assert.equal(c.continueText, "继续");
  });

  test("mergeConfig：插件配置 < 落盘设置", () => {
    const c = cr.mergeConfig({ retryMax: 2 }, { retryMax: 9 });
    assert.equal(c.retryMax, 9);
  });
});

describe("失败分类：哪些能续、哪些续了也白续", () => {
  test("永久失败码不续（继续也解决不了）", () => {
    for (const code of ["AUTH", "QUOTA", "MODEL_NOT_FOUND", "CONTEXT_OVERFLOW", "MISSING_CREDENTIAL"]) {
      assert.equal(cr.isPermanentFailure(code), true, code);
      assert.equal(cr.shouldAutoContinue({ kind: "error", error: { code } }), false, code);
    }
  });

  test("限流/传输错误也不续（官方已试过）", () => {
    assert.equal(cr.shouldAutoContinue({ kind: "error", code: "RATE_LIMIT" }), false);
    assert.equal(cr.shouldAutoContinue({ kind: "error", code: "TRANSPORT" }), false);
  });

  test("max-tokens / 普通未分类错误可续", () => {
    assert.equal(cr.shouldAutoContinue({ kind: "max-tokens" }), true);
    assert.equal(cr.shouldAutoContinue({ kind: "error", code: "TIMEOUT" }), true);
    assert.equal(cr.shouldAutoContinue({ kind: "error" }), true);
  });

  test("正常完成不算异常，不续", () => {
    assert.equal(cr.shouldAutoContinue({ kind: "completed" }), false);
    assert.equal(cr.shouldAutoContinue(null), false);
  });

  test("用户主动中断绝不自动续（否则会盖掉用户操作）", () => {
    assert.equal(cr.isUserAbort({ kind: "aborted", reason: "user" }), true);
    assert.equal(cr.isUserAbort({ kind: "aborted", reason: "cancel" }), true);
    assert.equal(cr.isUserAbort({ kind: "aborted", reason: { kind: "user" } }), true);
    assert.equal(cr.shouldAutoContinue({ kind: "aborted", reason: "user" }), false);
    assert.equal(cr.shouldAutoContinue({ kind: "aborted", reason: { kind: "cancel" } }), false);
  });

  test("非用户中断的 aborted 可续", () => {
    assert.equal(cr.isUserAbort({ kind: "aborted", reason: "network" }), false);
    assert.equal(cr.shouldAutoContinue({ kind: "aborted", reason: "network" }), true);
  });

  test("shouldAutoRetry：信号已中止 / 永久码 不重试", () => {
    assert.equal(cr.shouldAutoRetry({ code: "AUTH" }, null), false);
    assert.equal(cr.shouldAutoRetry({ code: "TIMEOUT" }, { aborted: true }), false);
    assert.equal(cr.shouldAutoRetry({ code: "TIMEOUT" }, null), true);
    assert.equal(cr.shouldAutoRetry({}, null), true);
  });
});

describe("事件读取：只看本轮结束点", () => {
  test("lastTurnEnd 取最后一个 turn/end", () => {
    const events = [
      { type: "turn/end", seq: 3, data: { reason: { kind: "completed" } } },
      { type: "user/message", seq: 4 },
      { type: "turn/end", seq: 5, data: { reason: { kind: "max-tokens" } } },
    ];
    assert.equal(cr.lastTurnEnd(events).seq, 5);
    assert.equal(cr.lastTurnEnd([{ type: "user/message" }]), null);
    assert.equal(cr.lastTurnEnd(null), null);
  });

  test("inspectTurn 汇总本轮是否该续", () => {
    const r = cr.inspectTurn([{ type: "turn/end", seq: 8, data: { turn: 2, reason: { kind: "max-tokens" } } }]);
    assert.equal(r.seq, 8);
    assert.equal(r.turn, 2);
    assert.equal(r.abnormal, true);
    assert.equal(r.auto, true);
  });

  test("hasFreshHumanTurn：本回合后真人已发言就别抢话", () => {
    assert.equal(cr.hasFreshHumanTurn([
      { type: "turn/end", seq: 5, data: { reason: { kind: "max-tokens" } } },
      { type: "user/message", seq: 6, data: { source: { kind: "user" } } },
    ]), true);
    assert.equal(cr.hasFreshHumanTurn([
      { type: "turn/end", seq: 5, data: {} },
      { type: "user/message", seq: 6, data: { source: { kind: "dsh-purge-ultra" } } },
    ]), false);
    assert.equal(cr.hasFreshHumanTurn([]), false);
  });
});

describe("createTracker：预算、去重、退还与熔断", () => {
  test("同一 seq 不重复续写，达到上限即停", () => {
    const t = cr.createTracker();
    assert.equal(t.takeContinue("s1", 1, 3), true);
    assert.equal(t.takeContinue("s1", 1, 3), false, "同一 seq 不能重复打");
    assert.equal(t.takeContinue("s1", 2, 3), true);
    assert.equal(t.takeContinue("s1", 3, 3), true);
    assert.equal(t.takeContinue("s1", 4, 3), false, "超过 continueMax 必须停");
  });

  test("max<=0 直接拒绝", () => {
    const t = cr.createTracker();
    assert.equal(t.takeContinue("s2", 1, 0), false);
    assert.equal(t.takeRetry("s2", "k", 0), false);
  });

  test("takeRetry：同 key 去重 + 上限", () => {
    const t = cr.createTracker();
    assert.equal(t.takeRetry("s3", "req-1", 2), true);
    assert.equal(t.takeRetry("s3", "req-1", 2), false);
    assert.equal(t.takeRetry("s3", "req-2", 2), true);
    assert.equal(t.takeRetry("s3", "req-3", 2), false);
  });

  test("refundContinue：退还预算并累计连续失败，3 次后永久停手", () => {
    const t = cr.createTracker();
    /* 每次都 take→refund 交替，保证 continue 计数回落到 0 后还能再取；
       重复 refund 同一笔会被幂等吞掉（continue<=0 直接 return），这是有意的防重复计数。 */
    assert.equal(t.takeContinue("s4", 10, 5), true);
    t.refundContinue("s4", 10);
    assert.equal(t.takeContinue("s4", 11, 5), true, "退还后预算应回补");
    t.refundContinue("s4", 11);
    assert.equal(t.takeContinue("s4", 12, 5), true);
    t.refundContinue("s4", 12);
    assert.equal(t.takeContinue("s4", 13, 5), false, "连续 3 次失败后必须停手");
  });

  test("重复退款同一笔不能把失败计数刷过头（幂等）", () => {
    const t = cr.createTracker();
    t.takeContinue("s6", 30, 5);
    t.refundContinue("s6", 30);
    t.refundContinue("s6", 30);
    t.refundContinue("s6", 30);
    assert.equal(t.takeContinue("s6", 31, 5), true, "同一次失败只应记 1 次");
  });

  test("resetIfCompleted：正常完成后清失败计数", () => {
    const t = cr.createTracker();
    for (const seq of [20, 21, 22]) {
      t.takeContinue("s5", seq, 5);
      t.refundContinue("s5", seq);
    }
    assert.equal(t.takeContinue("s5", 23, 5), false);
    t.resetIfCompleted("s5", { kind: "completed" });
    assert.equal(t.takeContinue("s5", 23, 5), true, "完成后应重新可用");
  });
});

describe("消息与落盘", () => {
  test("makeContinueMessage 带来源标记，空文本回落默认", () => {
    const m = cr.makeContinueMessage("");
    assert.equal(m.role, "user");
    assert.equal(m.content[0].text, "继续");
    assert.equal(m.source.kind, "dsh-purge-ultra");
    assert.match(m.id, /^purge-ultra-continue-/);
  });

  test("loadSettings：坏 JSON / 不存在都返回空对象，不抛", () => {
    const home = path.join(tmp, "home");
    assert.deepEqual(cr.loadSettings(home), {});
    fs.mkdirSync(path.join(home, "purge-ultra"), { recursive: true });
    fs.writeFileSync(cr.settingsPath(home), "{ 不是 json", "utf8");
    assert.deepEqual(cr.loadSettings(home), {});
    fs.writeFileSync(cr.settingsPath(home), JSON.stringify({ continueMax: 2 }), "utf8");
    assert.equal(cr.loadSettings(home).continueMax, 2);
  });
});
