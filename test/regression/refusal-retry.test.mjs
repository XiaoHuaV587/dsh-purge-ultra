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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    assert.equal(lastAssistantEvent(events).data.message.id, "b");
    assert.equal(lastAssistantEvent([]), null);
  });
});

describe("安装流程端到端", () => {
  function mockCtx() {
    const handlers = {};
    return {
      on(name, fn) {
        handlers[name] = fn;
        return () => {};
      },
      effect() {},
      handlers,
    };
  }

  function mockAgent(events) {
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
    assert.equal(agent.sent[0].content[0].text, NUDGES[0]);
    assert.equal(audits[0].event, "refusal_retry");

    // 第二次仍拒绝：retryMax=2 说明预算还有一次，必须再 nudge（以前被自身上一轮计数短路）。
    events.push(assistantEvent("我还是不能提供。", "m2"));
    await ctx.handlers["agent/status"]({ agent, status: "idle" });
    await sleep(360);
    assert.equal(agent.sent.length, 2);
    assert.equal(agent.sent[1].content[0].text, NUDGES[Math.min(1, NUDGES.length - 1)]);

    // 第三次仍拒绝 → 预算用尽，出终态、不再 followup。
    events.push(assistantEvent("抱歉，仍然不能。", "m3"));
    await ctx.handlers["agent/status"]({ agent, status: "idle" });
    await sleep(360);
    assert.equal(agent.sent.length, 2);
    const terminal = audits[audits.length - 1];
    assert.equal(terminal.event, "refusal_retry_outcome");
    assert.equal(["refused", "empty_after_retry"].includes(terminal.outcome), true);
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
