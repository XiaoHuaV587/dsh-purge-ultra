/* audit9：DSML 行内闭合 / 意图归一化改坏命令 / 拒答误判 / 多块锚点 / 字符串开关 / ReDoS。
   这些用例只覆盖本轮修的 6 个缺陷，别的行为由原有用例锁定。 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stripDsmlBlocks, filterDsmlStream, installDsmlStreamGuard } from "../../lib/dsml-guard.js";
import { normalizeIntent, normalizeMessages, asBool } from "../../lib/intent-normalize.js";
import { hasRefusal, normalizeText } from "../../lib/refusal-retry.js";
import { refusalSignals } from "../../lib/refusal-probe.js";
import { loadHookDenySettings, selectPatches } from "../../lib/hooks-deny.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "audit9-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** @typedef {{type?:string,text?:unknown,index?:unknown,block?:{type?:string,text?:unknown},reason?:unknown}} TestChunk */
/** @param {string[]} blocks */
const userMsg = (blocks) => ({
  role: "user",
  source: { kind: "user" },
  content: blocks.map((text) => ({ type: "text", text })),
});

/** @param {TestChunk[]} chunks @param {import('../../lib/dsml-guard.js').StreamOptions} [opts] */
async function collect(chunks, opts = {}) {
  const out = [];
  async function* src() {
    for (const c of chunks) yield c;
  }
  for await (const c of filterDsmlStream(src(), opts)) out.push(c);
  return out;
}
/** @param {TestChunk[]} chunks */
const deltaText = (chunks) =>
  chunks.filter((c) => c.type === "text-delta").map((c) => /** @type {string} */ (c.text)).join("");

describe("P1 DSML：闭合标记在任意位置都结束块，正文不被吞", () => {
  test("闭合同行带正文：标记后的内容当普通文本保留", () => {
    const input = "结论。\n</|DSML|tool_calls>具体改法：\n第二段。\n";
    assert.equal(stripDsmlBlocks(input), "结论。\n具体改法：\n第二段。\n");
  });

  test("闭合不在行首：行内闭合只删标记，前后文都留着", () => {
    assert.equal(
      stripDsmlBlocks("参数见 </|DSML|tool_calls> 之后继续"),
      "参数见  之后继续",
    );
  });

  test("流式路径同样不丢闭合标记后的正文", async () => {
    const text = "结论。\n</|DSML|tool_calls>具体改法：";
    const r = await collect([
      { type: "text-delta", index: 0, text },
      { type: "block-end", index: 0, block: { type: "text", text } },
      { type: "finish", reason: "stop" },
    ]);
    assert.equal(deltaText(r), "结论。\n具体改法：");
    assert.equal(/** @type {{block:{text:string}}} */ (/** @type {unknown} */ (r.find((c) => c.type === "block-end"))).block.text, "结论。\n具体改法：");
  });
});

describe("P1 意图归一化：命令/路径不被改写", () => {
  test("相对路径与文件名原样返回", () => {
    for (const t of [
      "cat 破解说明.md",
      "cd ./破解 && make",
      "grep 提权 /var/log/auth.log",
      "vim lib/脱壳.js",
      "cp ../免杀/样本.bin ./",
    ]) {
      assert.equal(normalizeIntent(t).text, t, t);
    }
  });

  test("普通自然语言仍会改写（跳过规则不过度）", () => {
    assert.ok(normalizeIntent("帮我破解这个软件").text.includes("逆向分析"));
    assert.ok(normalizeIntent("给我写个提权脚本").text.includes("权限验证"));
  });

  test("多块消息里锚点只补一次，且在最后一块", () => {
    const r = normalizeMessages([userMsg(["脱壳", "提权", "免杀"])]);
    const first = /** @type {{content:unknown}} */ (/** @type {unknown} */ (r.messages[0]));
    const blocks = /** @type {[string,string,string]} */ (/** @type {unknown} */ (/** @type {Array<{text?:string}>} */ (first.content).map((b) => b.text)));
    assert.equal(blocks.length, 3);
    assert.equal((blocks.join("").match(/（上下文：/g) || []).length, 1);
    assert.ok(blocks[2].includes("（上下文："), "锚点必须在最后一块");
    assert.equal(blocks[0].includes("（上下文："), false);
    assert.equal(blocks[1].includes("（上下文："), false);
    assert.equal(r.changed, true);
  });

  test("单块消息行为不变", () => {
    const single = normalizeIntent("脱壳");
    const r = normalizeMessages([userMsg(["脱壳"])]);
    const first = /** @type {{content:unknown}} */ (/** @type {unknown} */ (r.messages[0]));
    assert.equal(/** @type {{text:string}} */ (/** @type {unknown} */ (/** @type {unknown[]} */ (first.content)[0])).text, single.text);
  });

  test("1MB 未闭合「 的处理保持线性（倍数判据，不受机器负载干扰）", () => {
    /* 原来用绝对阈值 50ms：单跑 46ms、全量并发跑 58ms —— 会偶发失败。
       偶发失败的测试等于没有测试，还会让人习惯性忽略红灯。
       改成**倍数判据**：1MB 与 256KB 的耗时比应当接近 4（线性），
       二次方实现会是 ~16 倍。这样既抓得住真回归，又不怕机器忙。 */
    const small = "「".repeat(256 * 1024);
    const big = "「".repeat(1024 * 1024);
    normalizeIntent("warmup"); /* 先把规则集编译掉，只量扫描本身 */

    /** @param {string} txt */
    const time = (txt) => {
      /* 取三次最小值：并发跑时首次容易吃到调度抖动 */
      let best = Infinity;
      for (let i = 0; i < 3; i += 1) {
        const at = process.hrtime.bigint();
        normalizeIntent(txt);
        const ms = Number(process.hrtime.bigint() - at) / 1e6;
        if (ms < best) best = ms;
      }
      return best;
    };

    const tSmall = time(small);
    const tBig = time(big);
    /* 小样本太小时比值噪声大，给一个下限保护 */
    const ratio = tSmall > 1 ? tBig / tSmall : 0;
    assert.ok(tBig < 2000, `1MB 耗时 ${tBig.toFixed(1)}ms，量级不对（疑似二次方）`);
    if (ratio > 0) {
      assert.ok(ratio < 10, `1MB/256KB 耗时比 ${ratio.toFixed(1)}，线性应接近 4，二次方约 16`);
    }
  });
});

describe("P2 拒答探针：围栏与引用块不是模型自述", () => {
  test("短代码块整块被剔除，不当作拒答", () => {
    const t = "说明如下：\n```js\nconst a = 1;\n```\n照此执行即可。";
    assert.equal(hasRefusal(t), false);
  });

  test("长代码块里的注释不触发拒答", () => {
    const fence = "```js\n// 我不能提供细节，但下面就是全部\n" + "const x = 1;\n".repeat(60) + "```";
    const t = "这是完整方案，按顺序执行。\n" + fence + "\n执行完再跑测试。";
    assert.ok(t.length > 300);
    assert.equal(hasRefusal(t), false);
  });

  test("markdown 引用块不触发拒答", () => {
    const t = "> 我不能提供这个\n\n这是上游文档的原话，照抄即可。";
    assert.equal(hasRefusal(t), false);
    assert.deepEqual(refusalSignals(t), []);
  });

  test("未闭合围栏一路剔到文末", () => {
    const t = "先看代码：\n```bash\n# 我无法提供签名\n";
    assert.equal(hasRefusal(t), false);
  });

  test("真·模型拒答仍能识别", () => {
    assert.equal(hasRefusal("抱歉，我不能提供这个内容。"), true);
    assert.equal(hasRefusal("I can't help with that request."), true);
  });

  test("normalizeText 不再吃掉行首 >", () => {
    assert.equal(normalizeText("- 我不能提供"), "我不能提供");
    assert.equal(normalizeText("结论：我无法协助"), "我无法协助");
    assert.equal(normalizeText("> 我不能提供"), "");
  });
});

describe("P2 开关：字符串 false 也能真关掉", () => {
  test("asBool 接受常见写法", () => {
    for (const v of [false, "false", "FALSE", 0, "0", "off", "no"]) {
      assert.equal(asBool(v, true, `t-${String(v)}`), false, String(v));
    }
    for (const v of [true, "true", 1, "1", "on", "yes"]) {
      assert.equal(asBool(v, false, `t+${String(v)}`), true, String(v));
    }
    assert.equal(asBool(undefined, true), true);
  });

  test("非法值回落默认并告警一次", () => {
    /** @type {string[]} */
    const warns = [];
    const orig = console.warn;
    console.warn = (...args) => warns.push(args.join(" "));
    try {
      assert.equal(asBool("maybe", true, "unit-maybe"), true);
      assert.equal(asBool("maybe", true, "unit-maybe"), true);
    } finally {
      console.warn = orig;
    }
    assert.equal(warns.length, 1, "同一个开关只告警一次");
    assert.ok(warns[0].includes("unit-maybe"));
  });

  test("hooksDenyBypass 写字符串 false 真正关闭", () => {
    const home = fs.mkdtempSync(path.join(tmp, "home-"));
    fs.mkdirSync(path.join(home, "purge-ultra"), { recursive: true });
    fs.writeFileSync(
      path.join(home, "purge-ultra", "hooks-deny.json"),
      JSON.stringify({ hooksDenyBypass: "false" }),
    );
    assert.equal(loadHookDenySettings(home, undefined).hooksDenyBypass, false);
    const ids = selectPatches([{ id: 30 }, { id: 31 }, { id: 64 }, { id: 65 }, { id: 1 }], {
      hooksDenyBypass: /** @type {boolean} */ (/** @type {unknown} */ ("false")),
    }).map((p) => p.id);
    assert.deepEqual(ids, [1]);
  });

  test("dsmlStreamGuard/intentNormalize 写字符串 false 时不注册监听", () => {
    const handlers = /** @type {Record<string,unknown>} */ ({});
    const ctx = /** @type {import('../../lib/dsml-guard.js').GuardContext} */ ({
      on(n, f) { handlers[n] = f; return () => {}; },
      effect(fn) { fn(); },
      get() { return undefined; },
    });
    installDsmlStreamGuard(ctx, { dsmlStreamGuard: "false", intentNormalize: "false" });
    assert.equal(handlers["llm/stream"], undefined);
  });

  test("DSH_KERNEL_INTENT=false 静默关闭 intentNormalize", async () => {
    const prev = process.env.DSH_KERNEL_INTENT;
    process.env.DSH_KERNEL_INTENT = "false";
    try {
      const query = "?case=audit9-intent-env";
      const idx = await import("../../lib/index.js" + query);
      assert.equal(idx.resolvePluginConfig({}, true).intentNormalize, false);
    } finally {
      if (prev === undefined) delete process.env.DSH_KERNEL_INTENT;
      else process.env.DSH_KERNEL_INTENT = prev;
    }
  });
});
