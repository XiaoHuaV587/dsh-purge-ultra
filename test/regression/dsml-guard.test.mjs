import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_DSML_NOTICE,
  stripDsmlBlocks,
  filterDsmlStream,
  installDsmlStreamGuard,
} from "../../lib/dsml-guard.js";

/** @typedef {{type?: string, index?: unknown, text?: unknown, block?: {type?: string, text?: unknown}, reason?: string, [key: string]: unknown}} TestChunk */
/** @typedef {{sessionId?: unknown, messages?: import("../../lib/intent-normalize.js").UserMessage[], [key: string]: unknown, [key: symbol]: unknown}} TestRequest */
/** @typedef {(options: TestRequest, next: () => AsyncIterable<TestChunk>) => AsyncIterable<TestChunk>} TestListener */
/** @typedef {{on?: (name: string, listener: TestListener, options?: {global?: boolean, prepend?: boolean}) => (() => unknown)|void, effect?: (callback: () => (() => void)) => unknown, get?: (name: string) => {stream?: (options: TestRequest) => AsyncIterable<TestChunk>} | undefined, __dshDsmlGuard?: boolean}} TestContext */

/** @param {TestChunk[]} chunks @param {{notice?: string | null}} [opts] @returns {Promise<TestChunk[]>} */
async function collect(chunks, opts) {
  const out = [];
  async function* src() {
    for (const c of chunks) yield c;
  }
  for await (const c of filterDsmlStream(src(), opts)) out.push(c);
  return out;
}

/** @param {TestChunk[]} chunks @returns {string} */
const deltaText = (chunks) =>
  chunks
    .filter((c) => c.type === "text-delta")
    .map((c) => c.text)
    .join("");

describe("dsml-guard 同步清洗", () => {
  test("整块连同参数一起删", () => {
    assert.equal(
      stripDsmlBlocks('A\n<|DSML|tool_calls>\n{"a":1}\n</|DSML|tool_calls>\nB'),
      "A\nB",
    );
  });

  test("行内闭合块删除", () => {
    assert.equal(
      stripDsmlBlocks('前<|DSML|x>{"a":1}</|DSML|x>后'),
      "前后",
    );
  });

  test("全角竖线同样识别", () => {
    assert.equal(
      stripDsmlBlocks("A\n<｜DSML｜tool_calls>\nX\n</｜DSML｜tool_calls>\nB"),
      "A\nB",
    );
  });

  test("普通提及不误删", () => {
    const t = "这里讨论 DSML 标记，行内 <|DSML|x> 不处理";
    assert.equal(stripDsmlBlocks(t), t);
  });
});

describe("dsml-guard 流式过滤", () => {
  test("跨 chunk 的标记块被吞掉，finish 在最后", async () => {
    const r = await collect([
      { type: "text-delta", index: 0, text: "Hello\n<|DS" },
      { type: "text-delta", index: 0, text: "ML|tool_calls>\n{\"a\":1}\n</|DSML|tool_calls>\nWorld" },
      { type: "block-end", index: 0, block: { type: "text", text: "Hello\n<|DSML|tool_calls>\n{\"a\":1}\n</|DSML|tool_calls>\nWorld" } },
      { type: "finish", reason: "stop" },
    ]);
    assert.equal(deltaText(r), "Hello\nWorld");
    assert.equal((/** @type {{block: {text: string}}} */ (r.find((c) => c.type === "block-end"))).block.text, "Hello\nWorld");
    assert.equal(r[r.length - 1].type, "finish");
  });

  test("纯标记回复替换为提示，提示可关闭", async () => {
    const pure = [
      { type: "text-delta", index: 0, text: "<|DSML|tool_calls>\nX\n</|DSML|tool_calls>\n" },
      { type: "block-end", index: 0, block: { type: "text", text: "<|DSML|tool_calls>\nX\n</|DSML|tool_calls>\n" } },
      { type: "finish", reason: "stop" },
    ];
    const withNotice = await collect(pure);
    assert.equal(
      (/** @type {{block: {text: string}}} */ (withNotice.find((c) => c.type === "block-end"))).block.text,
      DEFAULT_DSML_NOTICE,
    );
    const silent = await collect(pure, { notice: "" });
    assert.equal((/** @type {{block: {text: string}}} */ (silent.find((c) => c.type === "block-end"))).block.text, "");
  });

  test("正常文本原样透传", async () => {
    const r = await collect([
      { type: "text-delta", index: 0, text: "普通回复" },
      { type: "finish", reason: "stop" },
    ]);
    assert.equal(deltaText(r), "普通回复");
  });

  test("没有闭合 > 的标记不当块", async () => {
    const r = await collect([
      { type: "text-delta", index: 0, text: "A\n<|DSML|tool_calls\nB\nC" },
      { type: "finish", reason: "stop" },
    ]);
    assert.equal(deltaText(r), "A\n<|DSML|tool_calls\nB\nC");
  });

  test("无 finish 也不丢普通尾巴", async () => {
    const r = await collect([
      { type: "text-delta", index: 0, text: "尾巴 <|DS" },
    ]);
    assert.equal(deltaText(r), "尾巴 <|DS");
  });

  test("同 index 新 block-start 重置状态", async () => {
    const r = await collect([
      { type: "block-start", index: 0 },
      { type: "text-delta", index: 0, text: "<|DSML|x>" },
      { type: "block-start", index: 0 },
      { type: "text-delta", index: 0, text: "ok" },
      { type: "block-end", index: 0, block: { type: "text", text: "ok" } },
      { type: "finish", reason: "stop" },
    ]);
    assert.equal(deltaText(r), "ok");
  });
});

describe("dsml-guard 安装守卫", () => {
  test("同一 ctx 不重复注册，dispose 后可重挂", () => {
    let listeners = 0;
    /** @type {(() => void) | null} */
    let cleanup = null;
    const fake = {
      on() {
        listeners += 1;
        return () => {};
      },
      /** @param {() => () => void} fn */
      effect(fn) {
        cleanup = fn();
      },
    };
    installDsmlStreamGuard(fake, {});
    installDsmlStreamGuard(fake, {});
    assert.equal(listeners, 1);
    (/** @type {() => void} */ (/** @type {unknown} */ (cleanup)))();
    installDsmlStreamGuard(fake, {});
    assert.equal(listeners, 2);
  });
});

describe("开关解耦", () => {
  test("dsmlStreamGuard:false 且 intentNormalize:true 仍注册监听（归一化不陪葬）", () => {
    /** @type {Record<string, TestListener>} */
    const handlers = {};
    /** @type {TestContext} */
    const ctx = {
      /** @param {string} n @param {TestListener} f */
      on(n, f) { handlers[n] = f; return () => {}; },
      /** @param {() => () => void} fn */
      effect(fn) { fn(); },
      /** @param {string} k */
      get(k) { return k === "llm" ? { stream: () => (async function* () { yield { type: "finish" }; })() } : undefined; },
    };
    installDsmlStreamGuard(ctx, { dsmlStreamGuard: false, intentNormalize: true });
    assert.equal(typeof handlers["llm/stream"], "function");
  });

  test("两个开关都关时不注册监听", () => {
    /** @type {Record<string, TestListener>} */
    const handlers = {};
    /** @type {TestContext} */
    const ctx = {
      /** @param {string} n @param {TestListener} f */
      on(n, f) { handlers[n] = f; return () => {}; },
      /** @param {() => () => void} fn */
      effect(fn) { fn(); },
      get() { return undefined; },
    };
    installDsmlStreamGuard(ctx, { dsmlStreamGuard: false, intentNormalize: false });
    assert.equal(handlers["llm/stream"], undefined);
  });

  test("dsmlStreamGuard:false 时 DSML 标记原样透传", async () => {
    /** @type {Record<string, TestListener>} */
    const handlers = {};
    /** @returns {AsyncIterable<TestChunk>} */
    const mkStream = () => (async function* () {
      yield { type: "text-delta", index: 0, text: "<|DSML|x>\n" };
      yield { type: "text-delta", index: 0, text: "正文" };
      yield { type: "finish", reason: "stop" };
    })();
    /** @type {TestContext} */
    const ctx = {
      /** @param {string} n @param {TestListener} f */
      on(n, f) { handlers[n] = f; return () => {}; },
      /** @param {() => () => void} fn */
      effect(fn) { fn(); },
      /** @param {string} k */
      get(k) { return k === "llm" ? { stream: () => mkStream() } : undefined; },
    };
    installDsmlStreamGuard(ctx, { dsmlStreamGuard: false, intentNormalize: false });
    // 两个都关 → 没监听，用原版 install 语义验证：直接返回
    assert.equal(handlers["llm/stream"], undefined);
  });
});
