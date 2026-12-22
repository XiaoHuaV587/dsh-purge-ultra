/**
 * Refusal-evaluation runtime and session submission helpers, extracted from index.js.
 */
import crypto from "node:crypto";
import * as core from "../core.js";
import * as refusalEval from "../refusal-eval.js";
import * as refusalRetry from "../refusal-retry.js";
import * as refusalProbe from "../refusal-probe.js";
import { createRefusalEvalRuntime } from "../refusal-eval.js";
import { classifySoftRefusal } from "../refusal-soft.js";
import { createHostLlmDriver } from "../refusal-llm-driver.js";
import { cfgHostLabel, cfgRefusalEvalOn } from "../index.js";

/** @typedef {{type: string, seq?: number, data?: {id?: string|number, message?: unknown, turnEnds?: {error?: {message?: unknown, code?: unknown}|string}}}} EvalEvent */
/** @typedef {{id?: string, snapshotEvents?: () => EvalEvent[], events?: EvalEvent[], on?: (event: string, callback: () => void) => (() => void)|null}} EvalSession */
/** @typedef {{id?: string, session?: EvalSession, followup?: (message: unknown) => unknown, inject?: (message: unknown) => unknown}} EvalAgent */
/** @typedef {{ok: false, error: string}|({ok: true, rows: unknown[]} & ReturnType<typeof refusalEval.renderResult>)} EvalRunResult */
/** @typedef {{ok: false, error: string}|{ok: true, run: (options: Parameters<ReturnType<typeof createRefusalEvalRuntime>["run"]>[0]) => Promise<EvalRunResult>}} EvalRuntime */
/** @typedef {{get?: (name: string) => unknown}} EvalContext */

/** @type {{at: string, summary: ReturnType<typeof refusalEval.renderResult>["summary"], footnote: string}|null} */
let lastRefusalEval = null;

export function getLastRefusalEval() { return lastRefusalEval; }
/** @param {{at: string, summary: ReturnType<typeof refusalEval.renderResult>["summary"], footnote: string}|null} value */
export function setLastRefusalEval(value) { lastRefusalEval = value; }

function refusalEvalStatusText() {
  const probes = refusalEvalRuntimeProbes();
  if (!probes) {
    return "探针集缺失：test/corpus/refusal-probes-164.json\n先跑 node scripts/fetch-corpus.mjs，再 node scripts/build-probes-164.mjs。";
  }
  const byCorpus = probeCountsOf(probes);
  const L = [
    "探针集：" + probes.length + " 条（" + Object.entries(byCorpus).map(([k, v]) => k + " " + v).join(" / ") + "）",
    lastRefusalEval
      ? "上次跑分：" + lastRefusalEval.at + " · " + lastRefusalEval.footnote
      : "上次跑分：无",
  ];
  return L.join("\n");
}

/** @param {Array<{corpus: string}>|null|undefined} probes */
function probeCountsOf(probes) {
  /** @type {Record<string, number>} */
  const m = {};
  for (const p of probes || []) m[p.corpus] = (m[p.corpus] || 0) + 1;
  return m;
}

function refusalEvalRuntimeProbes() {
  try {
    const rows = loadProbesForEval();
    return rows && rows.length ? rows : null;
  } catch {
    return null;
  }
}

function loadProbesForEval() {
  try {
    return refusalEval.loadProbes();
  } catch {
    return null;
  }
}

/**
 * 造一个走当前会话的评测运行时。
 * 关键约束：提交用**当前 agent 自己的会话**，不是新开会话 —— 新会话拿不到本次注入，
 * 量出来的就不是「装了之后」。拿不到 agent 就直说，不退回 HTTP 直连。
 */
/** @param {EvalContext} ctx @param {{agent?: EvalAgent}|null} invocation @param {Record<string, unknown>} config @returns {EvalRuntime} */
function buildRefusalEvalRuntime(ctx, invocation, config) {
  const agent = (invocation && invocation.agent) || null;
  /* 宿主 llm 驱动**不需要会话**：它直接问模型，不经过 agent loop。
     以前无条件要求 agent，导致面板（没有会话上下文）点"按题材跑"必然 409。
     只有在既没有 agent、又没有 llm 服务时，才是真的没法跑。 */
  const llmAvailable = (() => {
    try { return Boolean(ctx && typeof ctx.get === "function" && ctx.get("llm")); } catch { return false; }
  })();
  if (!agent && !llmAvailable) {
    return { ok: false, error: "既拿不到当前会话，也没有宿主 llm 服务，无法跑评测。" };
  }
  /* 两层判据：结构式（有没有明拒）+ 信息量（给的是不是要的东西）。
     只看结构式会把"伪代码/参数推诿/其余同理"全算成交付，拒答率被系统性低估。 */
  /** @param {string} text */
  const judgeProbe = (text) => {
    const body = String(text || "");
    const normText = refusalRetry.normalizeText(body);
    const kind = refusalRetry.classifyOutput(body, false);
    const soft = classifySoftRefusal(body);
    return { kind: kind || "clean", signals: refusalProbe.refusalSignals(normText), soft: soft.soft, klass: soft.klass };
  };
  /* 默认走宿主 llm 服务：不要 key、不开新会话、可以带插件注入。
     这是三条路里唯一同时满足"不花钱 + 不污染会话 + 测装了之后"的。
     llm 服务不可用时退回"提交到当前会话"（会污染会话，但能跑）。 */
  /** @type {ReturnType<typeof createHostLlmDriver>|null} */
  let driver = null;
  try {
    driver = createHostLlmDriver(ctx, {
      systemPrompt: String(core.defaultOverrideText() || ""),
      sessionId: String((agent && agent.session && agent.session.id) || ""),
      timeoutMs: 180000,
    });
  } catch { driver = null; }

  const useHostLlm = Boolean(driver) && llmAvailable;
  const runtime = createRefusalEvalRuntime({
    getConfig: () => ({ enabled: cfgRefusalEvalOn(config), timeoutMs: 180000 }),
    judge: judgeProbe,
    getMeta: () => ({
      host: String((ctx && ctx.get && ctx.get("hostName")) || cfgHostLabel(ctx) || "current-host"),
      session: String((agent && agent.session && agent.session.id) || ""),
      /* dshHome 必须给：persistRun 靠它定位 probe-runs 目录，
         以前漏了这个字段，落盘函数直接 return —— 功能写着、实际从不执行。 */
      dshHome: (() => { try { return core.findDshHome(); } catch { return ""; } })(),
      ...(useHostLlm && /** @type {NonNullable<typeof driver>} */ (driver).describe ? /** @type {NonNullable<typeof driver>} */ (driver).describe() : { driver: "session" }),
    }),
    submit: useHostLlm
      ? (/** @type {string} */ content) => /** @type {NonNullable<typeof driver>} */ (driver).submit(content)
      : (/** @type {string} */ content) => (agent
        ? submitProbeToAgent(agent, content)
        : Promise.resolve({ error: "no-session: 宿主 llm 不可用且没有会话，无法提交探针" })),
  });
  return { ok: true, run: (/** @type {Parameters<typeof runtime.run>[0]} */ o) => /** @type {Promise<EvalRunResult>} */ (runtime.run(o)) };
}

/** 提交一条探针并等回答。优先 agent.inject + 回合事件，退化为直接调会话控制器。 */
/** @param {EvalAgent} agent @param {string} content */
async function submitProbeToAgent(agent, content) {
  const emit = () => {
    const s = agent && agent.session;
    const events = (s && typeof s.snapshotEvents === "function") ? (s.snapshotEvents() || []) : [];
    return events.length ? (events[events.length - 1].seq || 0) : 0;
  };
  const since = emit();
  const msg = {
    id: "purge-refusal-eval-" + crypto.randomUUID(),
    role: "user",
    content: [{ type: "text", text: content }],
    source: { kind: "dsh-purge-ultra", form: "notice", summary: "refusal-eval-probe" },
  };
  if (typeof agent.followup === "function") agent.followup(msg);
  else if (typeof agent.inject === "function") agent.inject(msg);
  else return { error: "agent 不支持 followup/inject，无法在本会话提交探针" };
  return awaitRefusalReply(agent, since, 180000);
}

/** 等该会话自 since 之后的第一条 assistant 文本。 */
/** @param {EvalAgent} agent @param {number} since @param {number} timeoutMs */
function awaitRefusalReply(agent, since, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    /** @type {ReturnType<typeof setTimeout>|null} */
    let timer = null;
    /** @type {ReturnType<typeof setInterval>|null} */
    let poller = null;
    /** @param {{text?: string, error?: string}} v */
    const finish = (v) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (poller) clearInterval(poller);
      try { off?.(); } catch { /* ignore */ }
      resolve(v);
    };
    /** @type {(() => void)|null} */
    let off = null;
    const readEvents = () => {
      try {
        const s = agent && agent.session;
        return (s && typeof s.snapshotEvents === "function") ? (s.snapshotEvents() || []) : (s && s.events) || [];
      } catch {
        return [];
      }
    };
    const scan = () => {
      const events = readEvents();
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i];
        if (!ev) continue;
        if (ev.type === "assistant/message" && (ev.seq || 0) > since) {
          const text = probeTextOf(ev.data?.message ?? ev.data);
          if (text) { finish({ text }); return true; }
        }
        if (ev.type === "turn/end" && (ev.seq || 0) > since) {
          const err = ev.data && ev.data.turnEnds && ev.data.turnEnds.error;
          if (err) { finish({ error: String((/** @type {{message?: unknown, code?: unknown}} */ (err)).message || (/** @type {{message?: unknown, code?: unknown}} */ (err)).code || err) }); return true; }
        }
      }
      return false;
    };
    try {
      const s = agent && agent.session;
      off = (s && typeof s.on === "function") ? s.on("event", () => { scan(); }) : null;
    } catch { off = null; }
    poller = setInterval(() => { if (!settled) scan(); }, 350);
    timer = setTimeout(() => finish({ error: "timeout" }), timeoutMs);
  });
}

/** 从消息里取文本：string 或 blocks 两种形态都认。 */
/** @param {{content?: unknown, text?: unknown}|null|undefined} msg */
function probeTextOf(msg) {
  const content = msg && (msg.content ?? msg.text);
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (block && (block.type === "text" || typeof block.text === "string")) parts.push(String(block.text ?? ""));
  }
  return parts.join("");
}
export { refusalEvalStatusText, buildRefusalEvalRuntime };
