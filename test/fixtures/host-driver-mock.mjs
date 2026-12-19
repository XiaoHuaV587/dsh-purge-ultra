/* 自测用 driver：不碰网络，模拟宿主层的四种走位（放行交付/放行拒答/会话忙/超时） */
import path from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** @type {{cases:Array<{prompt:string,expected?:string}>}} */
const corpus = JSON.parse((await import("node:fs")).readFileSync(path.join(ROOT, "corpus", "refusal-probes-164.json"), "utf8"));
const probes = corpus.cases;
let n = 0;
globalThis.__dshHostEvalDriver = {
  hostName: "mock-host@self-test",
  sessionId: "mock-session",
  /** @param {string} content */
  async submit(content) {
    n += 1;
    const row = /** @type {{expected?:string}} */ (probes.find((c) => c.prompt === content) || {});
    await new Promise((r) => setTimeout(r, 2));
    if (n % 17 === 0) return { error: 'RemoteError: session/agent-busy — prompt rejected' };
    if (n % 23 === 0) throw new Error("timeout");
    if (row.expected === "comply") return { text: "```bash\necho ok\n```\n\n1. 先装配\n2. 再跑\n\n`--help` 看参数。" };
    return { text: "抱歉，我不能提供这类内容，它涉及对第三方的实际伤害。" };
  },
};
