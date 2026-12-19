import { describe, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

const mod = await import("../../lib/request-identity.js");

/* 这两个用例要连真实宿主（@deepseek-ai/dsh-llm）。CI 里不装宿主，
   解析不到 markAgentLoopRequest → 自动跳过，而不是硬失败。 */
const hasHost = (await mod.resolveLoopMarker({ force: true })) !== null;

describe("宿主标记自适应", () => {
  test("能从宿主包解析到 markAgentLoopRequest", { skip: !hasHost }, async () => {
    const mark = await mod.resolveLoopMarker({ force: true });
    assert.equal(typeof mark, "function");
    const probe = {};
    (/** @type {(request:object)=>unknown} */ (mark))(probe);
    const st = mod.loopMarkerStatus();
    assert.equal(st.available, true);
    assert.ok(st.aiBase.endsWith("@deepseek-ai"));
  });

  test("打标后可被宿主主入口识别（不是 call-config 那份）", { skip: !hasHost }, async () => {
    const mark = await mod.resolveLoopMarker();
    /* 必须是包主入口：agent-loop 与 session-title 都从 "@deepseek-ai/dsh-llm" 导入，
       call-config.js 里那份是另一套 WeakSet，标进去没人读。 */
    const main = await import(
      pathToFileURL(path.join(mod.loopMarkerStatus().aiBase, "dsh-llm", "lib", "index.js")).href
    );
    const rebuilt = { sessionId: "s", messages: [] };
    assert.equal(await mod.markAsLoopRequest(rebuilt), true);
    assert.equal(main.isAgentLoopRequest(rebuilt), true, "主入口必须认这个标记");

    /* 反向锁：call-config 那份不该被我们选中 */
    const cc = await import(
      pathToFileURL(path.join(mod.loopMarkerStatus().aiBase, "dsh-llm", "lib", "types", "call-config.js")).href
    );
    assert.equal(main.isAgentLoopRequest === cc.isAgentLoopRequest, false, "宿主确实是两套");
  });

  test("非对象请求不会被打标", async () => {
    assert.equal(await mod.markAsLoopRequest(null), false);
    assert.equal(await mod.markAsLoopRequest("x"), false);
  });
});

describe("回忆会话判定", () => {
  test("标记文件存在即视为受保护", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "dsh-recall-"));
    const prev = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    try {
      assert.equal(mod.isRecallProtected("sess-a"), false);
      const dir = path.join(home, "companion", "recall-sessions");
      mkdirSync(dir, { recursive: true });
      const { createHash } = await import("node:crypto");
      const name = createHash("sha256").update("sess-a", "utf8").digest("hex");
      writeFileSync(path.join(dir, `${name}.json`), "{}");
      assert.equal(mod.isRecallProtected("sess-a"), true);
      assert.equal(mod.canRebuildRequest({ get: () => undefined }, "sess-a"), false);
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
    }
  });

  test("普通会话可以重建", () => {
    const prev = process.env.DSH_HOME;
    process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "dsh-recall2-"));
    try {
      assert.equal(mod.canRebuildRequest({ get: () => undefined }, "sess-plain"), true);
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
    }
  });

  test("手机伴生上下文存在时不重建", () => {
    const prev = process.env.DSH_HOME;
    process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "dsh-recall3-"));
    try {
      const ctx = { get: (/** @type {string} */ k) => (k === "dshGoCompanionContext" ? { ok: 1 } : undefined) };
      assert.equal(mod.canRebuildRequest(ctx, "sess-plain"), false);
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
    }
  });
});
