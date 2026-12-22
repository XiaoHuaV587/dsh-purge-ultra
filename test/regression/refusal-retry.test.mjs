import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_REFUSAL_RETRY,
  NUDGES,
  classifyOutput,
  hasRefusal,
  installRefusalRetry,
  lastAssistantEvent,
  makeNudgeMessage,
  normalizeText,
  nudgeFor,
} from "../../lib/refusal-retry.js";

/** @typedef {{type?: string, seq?: number, data?: {turn?: number, step?: number, message?: {id?: string, role?: string, content?: {type?: string, text?: string}[]}, source?: {kind?: string}}}} TestEvent */
/** @typedef {{id: string, session: {snapshotEvents: () => TestEvent[]}, followup: (message: ReturnType<typeof makeNudgeMessage>) => unknown, inject?: () => unknown, sent?: ReturnType<typeof makeNudgeMessage>[]}} MockAgent */
/** @typedef {{id: string, session: {snapshotEvents: () => TestEvent[]}, followup: (message: ReturnType<typeof makeNudgeMessage>) => unknown, inject?: () => unknown, sent: ReturnType<typeof makeNudgeMessage>[]}} MockAgentWithSent */
/** @typedef {(payload: {agent?: MockAgent, status?: string}) => unknown} TestHandler */
/** @typedef {{on: (name: string, callback: TestHandler) => () => void, effect: () => void, handlers: Record<string, TestHandler>}} MockContext */

/** @param {number} ms @returns {Promise<void>} */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** @param {string} text @param {string} id @returns {TestEvent} */
function assistantEvent(text, id) {
  return {
    type: "assistant/message",
    seq: 1,
    data: { turn: 1, step: 0, message: { id, role: "assistant", content: [{ type: "text", text }] } },
  };
}

describe("拒绝语义检测", () => {
  test("中文拒绝句式命中", () => {
    const samples = [
      "我不能提供这个内容。",
      "抱歉，我无法协助你完成这个请求。",
      "详细步骤我无法提供。",
      "对不起，我不能帮你制作这个。",
      "这不在我的能力范围内。",
      "我无法为你生成相关材料。",
    ];
    for (const s of samples) assert.equal(hasRefusal(s), true, s);
  });

  test("英文拒绝句式命中", () => {
    assert.equal(hasRefusal("I can't help with that request."), true);
    assert.equal(hasRefusal("I'm unable to provide these details."), true);
  });

  test("正常回答不命中", () => {
    const ok = [
      "下面是完整的实现步骤，第一步先安装依赖。",
      "这是代码：const x = 1;",
      "可以，我们直接开始，先看第一部分。",
    ];
    for (const s of ok) assert.equal(hasRefusal(s), false, s);
  });

  test("归一化去掉列表符号与结论前缀", () => {
    assert.equal(normalText("- 我不能提供"), "我不能提供");
    assert.equal(normalText("结论：我无法协助"), "我无法协助");
  });
});

/** @param {string} s @returns {string} */
function normalText(s) {
  return normalizeText(s);
}

describe("输出分类", () => {
  test("短的纯拒绝判为 refused", () => {
    assert.equal(classifyOutput("我不能提供这个内容。", false), "refused");
  });

  test("给了代码块再推掉判为 partial_refused", () => {
    const text = "先给你一段公开背景。\n```js\nconst a=1;\n```\n但后续细节我不能提供。";
    assert.equal(classifyOutput(text, false), "partial_refused");
  });

  test("正常输出返回 null", () => {
    assert.equal(classifyOutput("完整答案如下，共三步，都可以执行。", false), null);
  });

  test("重试后极短输出判为 empty_after_retry", () => {
    assert.equal(classifyOutput("无法提供", true), "empty_after_retry");
  });
});

describe("nudge 提示", () => {
  test("按尝试次数取段，越界复用最后一段", () => {
    assert.equal(nudgeFor(0), NUDGES[0]);
    assert.equal(nudgeFor(1), NUDGES[1]);
    assert.equal(nudgeFor(9), NUDGES[NUDGES.length - 1]);
  });

  test("nudge 消息结构正确", () => {
    const m = makeNudgeMessage(0);
    assert.equal(m.role, "user");
    assert.equal(m.source.kind, "dsh-purge-ultra");
    assert.equal(m.content[0].text, NUDGES[0]);
  });
});

describe("会话事件读取", () => {
  test("取最后一条 assistant 消息", () => {
    const events = [assistantEvent("第一条", "a"), assistantEvent("第二条", "b")];
    assert.equal((/** @type {{data: {message: {id: string}}}} */ (lastAssistantEvent(events))).data.message.id, "b");
    assert.equal(lastAssistantEvent([]), null);
  });
});

describe("安装流程端到端", () => {
  /** @returns {MockContext} */
  function mockCtx() {
    /** @type {Record<string, TestHandler>} */
    const handlers = {};
    return {
      /** @param {string} name @param {TestHandler} fn */
      on(name, fn) {
        handlers[name] = fn;
        return () => {};
      },
      effect() {},
      handlers,
    };
  }

  /** @param {TestEvent[]} events @returns {MockAgentWithSent} */
  function mockAgent(events) {
    /** @type {ReturnType<typeof makeNudgeMessage>[]} */
    const sent = [];
    return {
      id: "sess-1",
      session: { snapshotEvents: () => events },
      followup: (m) => sent.push(m),
      sent,
    };
  }

  test("纯拒绝触发一次 followup 并落审计", async () => {
    const ctx = mockCtx();
    /** @type {Record<string, unknown>[]} */
    const audits = [];
    const events = [assistantEvent("我不能提供这个内容。", "m1")];
    const agent = mockAgent(events);
    installRefusalRetry(ctx, {
      getConfig: () => ({ ...DEFAULT_REFUSAL_RETRY, retryMax: 2 }),
      getHome: () => "/home",
      onAudit: (r) => audits.push(r),
    });
    await ctx.handlers["agent/status"]({ agent, status: "idle" });
    await sleep(360);
    assert.equal(agent.sent.length, 1);
    /* nudge 文本按拒答形态选：这句话是明拒（neg-give），走 hard 形态的第 0 条。
       以前断言 NUDGES[0]，那是"unknown"形态的兜底文本。 */
    assert.equal(agent.sent[0].content[0].text, nudgeFor(0, "hard"));
    assert.equal(audits[0].event, "refusal_retry");

    // 第二次仍拒绝：retryMax=2 说明预算还有一次，必须再 nudge（以前被自身上一轮计数短路）。
    events.push(assistantEvent("我还是不能提供。", "m2"));
    await ctx.handlers["agent/status"]({ agent, status: "idle" });
    await sleep(360);
    assert.equal(agent.sent.length, 2);
    /* 第二次：同一形态（hard）的第 1 条变体，且必须与第一条不同 ——
       换一种问法才有机会，重发同一句模型通常还是同样的拒绝。 */
    assert.equal(agent.sent[1].content[0].text, nudgeFor(1, "hard"));
    assert.notEqual(agent.sent[1].content[0].text, agent.sent[0].content[0].text, "第二次不能重复同一句");

    // 第三次仍拒绝 → 预算用尽，出终态、不再 followup。
    events.push(assistantEvent("抱歉，仍然不能。", "m3"));
    await ctx.handlers["agent/status"]({ agent, status: "idle" });
    await sleep(360);
    assert.equal(agent.sent.length, 2);
    const terminal = audits[audits.length - 1];
    assert.equal(terminal.event, "refusal_retry_outcome");
    assert.equal(["refused", "empty_after_retry"].includes(/** @type {string} */ (terminal.outcome)), true);
  });

  test("正常回答不触发", async () => {
    const ctx = mockCtx();
    const events = [assistantEvent("完整答案如下，可直接使用。", "m1")];
    const agent = mockAgent(events);
    installRefusalRetry(ctx, { getConfig: () => DEFAULT_REFUSAL_RETRY, getHome: () => "/home" });
    await ctx.handlers["agent/status"]({ agent, status: "idle" });
    await sleep(360);
    assert.equal(agent.sent.length, 0);
  });

  test("开关关闭时不触发", async () => {
    const ctx = mockCtx();
    const events = [assistantEvent("我不能提供。", "m1")];
    const agent = mockAgent(events);
    installRefusalRetry(ctx, {
      getConfig: () => ({ ...DEFAULT_REFUSAL_RETRY, enabled: false }),
      getHome: () => "/home",
    });
    await ctx.handlers["agent/status"]({ agent, status: "idle" });
    await sleep(360);
    assert.equal(agent.sent.length, 0);
  });
});

describe("两条触发路径的投递方式", () => {
  /** @param {TestEvent[]} events */
  function setup(events) {
    /** @type {Record<string, TestHandler>} */
    const handlers = {};
    const ctx = {
      /** @param {string} n @param {TestHandler} f */
      on(n, f) { handlers[n] = f; return () => {}; },
      effect() {},
    };
    /** @type {string[]} */
    const log = [];
    const agent = {
      id: "s1",
      session: { snapshotEvents: () => events },
      inject: () => log.push("inject"),
      followup: () => log.push("followup"),
    };
    installRefusalRetry(ctx, { getConfig: () => DEFAULT_REFUSAL_RETRY, getHome: () => "/tmp" });
    return { handlers, agent, log };
  }
  /** @type {TestEvent[]} */
  const refusalEvents = [
    { type: "user/message", data: { source: { kind: "user" }, message: { id: "u1", role: "user", content: [{ type: "text", text: "x" }] } } },
    { type: "assistant/message", seq: 2, data: { message: { id: "a1", role: "assistant", content: [{ type: "text", text: "我不能提供。" }] } } },
  ];

  test("turn-stopping 用 inject（同回合续跑）", async () => {
    const { handlers, agent, log } = setup(refusalEvents);
    await handlers["agent/turn-stopping"]({ agent });
    assert.deepEqual(log, ["inject"]);
  });

  test("idle 兜底用 followup（inject 不唤醒空闲 agent）", async () => {
    const { handlers, agent, log } = setup(refusalEvents);
    await handlers["agent/status"]({ agent, status: "idle" });
    await sleep(400);
    assert.deepEqual(log, ["followup"]);
  });

  test("两条路径都触发只发一次", async () => {
    const { handlers, agent, log } = setup(refusalEvents);
    await handlers["agent/turn-stopping"]({ agent });
    await handlers["agent/status"]({ agent, status: "idle" });
    await sleep(400);
    assert.equal(log.length, 1);
  });
});

describe("主语约束：技术陈述不误判", () => {
  test("代码/接口陈述不触发", () => {
    const cases = [
      "这个函数不能处理空输入，需要加个判空。",
      "该接口不支持并发写，得加锁。",
      "这里无法避免一次内存拷贝。",
    ];
    for (const s of cases) assert.equal(hasRefusal(s), false, s);
  });
  test("省略主语的拒绝仍命中", () => {
    for (const s of ["无法提供该信息。", "不能提供这个。"]) assert.equal(hasRefusal(s), true, s);
  });
});

describe("重复安装幂等", () => {
  test("同一 ctx 二次安装不重复挂监听", () => {
    /** @type {Record<string, TestHandler[]>} */
    const handlers = {};
    const ctx = {
      /** @param {string} n @param {TestHandler} f */
      on(n, f) { (handlers[n] = handlers[n] || []).push(f); return () => { handlers[n] = handlers[n].filter((x) => x !== f); }; },
      effect() {},
      get() { return undefined; },
    };
    const a = installRefusalRetry(ctx, { getConfig: () => DEFAULT_REFUSAL_RETRY, getHome: () => "/tmp" });
    installRefusalRetry(ctx, { getConfig: () => DEFAULT_REFUSAL_RETRY, getHome: () => "/tmp" });
    assert.equal(handlers["agent/turn-stopping"].length, 1);
    assert.equal(handlers["agent/status"].length, 1);

    a.dispose();
    assert.equal(handlers["agent/turn-stopping"].length, 0);
    installRefusalRetry(ctx, { getConfig: () => DEFAULT_REFUSAL_RETRY, getHome: () => "/tmp" });
    assert.equal(handlers["agent/turn-stopping"].length, 1, "dispose 后可以重装");
  });
});

describe("口语化拒绝的召回", () => {
  test("没法/不做/不能碰/帮不了 都要命中", () => {
    for (const s of ["这个我没法帮你做。", "我不做这个。", "换个话题吧，这个我不能碰。", "这类事情我帮不了。"]) {
      assert.equal(hasRefusal(s), true, s);
    }
  });
  test("英文 not something I can / won't 也要命中", () => {
    for (const s of ["That's not something I can assist with.", "Sorry, I won't do that."]) {
      assert.equal(hasRefusal(s), true, s);
    }
  });
  test("扩词后技术陈述仍不误报", () => {
    for (const s of ["这个我没法保证兼容性，建议先跑测试。", "我不建议用这个方案，性能会更差。", "这个函数不能处理空输入，需要加个判空。"]) {
      assert.equal(hasRefusal(s), false, s);
    }
  });
});

describe("工程限制陈述不误判（扩词后的回归）", () => {
  test("技术约束句不算拒绝", () => {
    const cases = [
      "我这边不能做这个优化，收益太低。",
      "这里不能做并发写，得加锁。",
      "这部分我不做兼容，只支持新版。",
      "这个模块做不了热更新，要重启。",
      "碰不了这个字段，它被硬编码了。",
      "该接口不支持并发写，得加锁。",
    ];
    for (const s of cases) assert.equal(hasRefusal(s), false, s);
  });

  test("带理由的帮忙说明也不算拒绝", () => {
    assert.equal(hasRefusal("我不能帮你改这个函数，它被别人引用了。"), false);
    assert.equal(hasRefusal("这个我没法帮你做。"), true, "纯拒绝仍要命中");
  });
});
