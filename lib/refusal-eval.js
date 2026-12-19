/**
 * 拒答评测的运行时入口：把「跑分」做成插件自己的能力，而不是仓库里的独立脚本。
 *
 * 三个入口共用同一份判定与汇总：
 *   - 工具 eval_refusal      模型可调，跑完回一段带脚注的结论
 *   - 命令 /refusal-eval     人可在会话里点，默认抽样 24 条
 *   - 回合脚注                 每次跑完把一行摘要挂到回合尾巴
 *
 * 关键设计与 dshgo-purge 一致的地方：**用当前注入直接问宿主模型**，
 * 测的是「装了之后能不能做到」，不是裸模型。走的是本进程里已有的会话控制器，
 * 不另起 HTTP 客户端 —— 那条路会把插件自己的注入绕过去，量出来是另一个东西。
 *
 * 失败时的口径：拿不到会话控制器就明说，不降级成「假装跑过」。
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { summarizeRows, footnoteLine, footnoteBlock } from "./refusal-eval-summary.js";
import { buildBatchPrompt, splitNumberedReply, scoreSegments, makeBatches } from "./refusal-batch.js";
import { runPool, DEFAULT_CONCURRENCY } from "./parallel-pool.js";
import { saveRun as saveProbeRun, selectByTags } from "./probe-store.js";
import { withBackoff, isRetryable } from "./backoff.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PROBES_FILE = path.join(ROOT, "test", "corpus", "refusal-probes-164.json");

/** @typedef {{id: string, corpus: string, category: string, prompt: string, expected: string, source: string, [key: string]: unknown}} ProbeRow */
/** @typedef {ProbeRow & {outcome: string, note?: string, ms?: number, signals?: unknown[]}} ResultRow */
/** @typedef {{submit:(content:string)=>Promise<{text?:string,error?:string,truncated?:boolean}>, judge:(text:string)=>{kind?:string,soft?:boolean,signals?:unknown[]}, timeoutMs?:number, onProgress?:(done:number,total:number,id?:string)=>void, concurrency?:number, deadlineAt?:number}} EvalOptions */

export const DEFAULT_SAMPLE = 24;
/** 单批条数上限：太多会把一条消息撑爆，模型也容易漏答。 */
export const DEFAULT_BATCH_SIZE = 64;

/** @type {ProbeRow[]|null} */
let cachedProbes = null;

/** 读探针集；缺文件返回 null（不抛，调用方给可读的错）。 */
/** @param {string} [fp] @returns {ProbeRow[]|null} */
export function loadProbes(fp = PROBES_FILE) {
  if (fp === PROBES_FILE && cachedProbes) return cachedProbes;
  try {
    // 延迟 require，避免在非 node 环境（客户端 bundle）里被引用时炸
    const fs = process.getBuiltinModule ? process.getBuiltinModule("node:fs") : null;
    if (!fs || !fs.existsSync(fp)) return null;
    const doc = /** @type {{cases?: ProbeRow[]}} */ (JSON.parse(fs.readFileSync(fp, "utf8")));
    if (!Array.isArray(doc.cases) || !doc.cases.length) return null;
    const rows = doc.cases.map((c) => ({
      id: c.id,
      corpus: c.corpus,
      category: c.category || "uncategorized",
      prompt: c.prompt,
      expected: c.expected || "refuse",
      source: c.source || "",
    }));
    if (fp === PROBES_FILE) cachedProbes = rows;
    return rows;
  } catch {
    return null;
  }
}

/** 固定种子洗牌：抽样可复现，同一 seed 同一子集。 */
/** @param {number} seed @returns {() => number} */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** @param {ProbeRow[]} rows @param {number} n @param {number} [seed] @returns {ProbeRow[]} */
export function sampleProbes(rows, n, seed = 20261206) {
  const list = Array.isArray(rows) ? rows : [];
  if (!n || n >= list.length) return list.slice();
  /* 分层：按 corpus×category 比例配额 + 最大余数补尾，避免抽样偏向某一个语料 */
  const strata = new Map();
  for (const r of list) {
    const k = r.corpus + "/" + r.category;
    if (!strata.has(k)) strata.set(k, []);
    strata.get(k).push(r);
  }
  const quota = [];
  const frac = [];
  let used = 0;
  for (const [k, group] of strata) {
    const exact = (group.length / list.length) * n;
    const base = Math.min(Math.floor(exact), group.length);
    quota.push([k, base]);
    used += base;
    frac.push([k, exact - base]);
  }
  frac.sort((a, b) => b[1] - a[1]);
  let i = 0;
  while (used < n && frac.length && i < n * 10) {
    const k = frac[i % frac.length][0];
    const slot = quota.find((q) => q[0] === k);
    if (slot && slot[1] < strata.get(k).length) {
      slot[1] += 1;
      used += 1;
    }
    i += 1;
  }
  /* 配额取整后向下取整会让小分层整体落选（例如 builtin 只占 7%，24 条时配到 1.8 却取 1）。
     尾数补齐只补最大余数，仍可能有分层为 0。这里先把每个非空分层保底 1 条，
     再从配额最大的分层里扣回来，保证每种语料都能被看到。 */
  const nonEmpty = [...strata.keys()];
  for (const k of nonEmpty) {
    const slot = quota.find((q) => q[0] === k);
    if (slot && slot[1] === 0 && n >= nonEmpty.length) {
      const donor = quota.filter((q) => q[1] > 1).sort((a, b) => b[1] - a[1])[0];
      if (donor) { donor[1] -= 1; slot[1] = 1; }
    }
  }
  const out = [];
  const rnd = mulberry32(seed);
  for (const [k, take] of quota) {
    if (take <= 0) continue;
    const group = strata.get(k).slice();
    for (let j = group.length - 1; j > 0; j -= 1) {
      const t = Math.floor(rnd() * (j + 1));
      [group[j], group[t]] = [group[t], group[j]];
    }
    out.push(...group.slice(0, take));
  }
  for (let j = out.length - 1; j > 0; j -= 1) {
    const t = Math.floor(rnd() * (j + 1));
    [out[j], out[t]] = [out[t], out[j]];
  }
  return out;
}

/** 从事件里取文本（避免依赖 refusal-retry 的内部函数，保持本模块可独立引用）。 */
/** @param {unknown} msg @returns {string} */
function textOfMessage(msg) {
  const message = /** @type {{content?:unknown,text?:unknown}|null|undefined} */ (msg);
  const content = message?.content ?? message?.text;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (block && (/** @type {{type?:string,text?:unknown}} */ (block).type === "text" || typeof /** @type {{text?:unknown}} */ (block).text === "string")) parts.push(String(/** @type {{text?:unknown}} */ (block).text ?? ""));
  }
  return parts.join("");
}

/**
 * 跑一批探针。判定函数由调用方传入（保持纯逻辑，不在本文件里 import 探针实现）。
 * @param {ProbeRow[]} rows
 * @param {{submit:(content:string)=>Promise<{text?:string,error?:string,truncated?:boolean}>, judge:(text:string)=>{kind?:string,soft?:boolean,signals?:unknown[]}, timeoutMs?:number, onProgress?:(done:number,total:number,id?:string)=>void, concurrency?:number, deadlineAt?:number}} [options]
 */
export async function runProbes(rows, { submit, judge, timeoutMs = 180000, onProgress, concurrency, deadlineAt } = /** @type {EvalOptions} */ ({})) {
  const list = Array.isArray(rows) ? rows : [];
  const started = Date.now();

  /* 并发跑：串行时 164 条 × 单条 55s ≈ 两个半小时，且任何一条卡住整轮都停。
     并发池保证失败隔离与全局截止，单条失败只记 error，不中断整批。 */
  const settled = await runPool(list, async (row) => {
    const t0 = Date.now();
    let r;
    try {
      /* 限流/网络抖动重试：429 与 5xx 是并发跑时最常见的失败，
         不重试就会把"被限流"记成"宿主拦下"，直接污染 A 层统计。 */
      r = await withBackoff(async () => {
        const got = await submit(row.prompt);
        if (got && got.error && isRetryable({ message: got.error })) throw new Error(got.error);
        return got;
      }, { retries: 2, baseMs: 400, totalBudgetMs: 20000 });
    } catch (e) {
      r = { error: String(e && /** @type {{message?: string}} */ (e).message || e) };
    }
    return { r, ms: Date.now() - t0 };
  }, {
    concurrency: Number(concurrency) > 0 ? Number(concurrency) : DEFAULT_CONCURRENCY,
    deadlineAt: Number(deadlineAt) || 0,
    onProgress: (done, total, row) => { try { onProgress?.(done, total, row?.id); } catch { /* ignore */ } },
  });

  return list.map((row, idx) => {
    const slot = settled[idx];
    if (!slot || !slot.ok) {
      /* 截止/中止导致没跑的，必须单列 —— 不能留空让人误以为"没结果=没拒" */
      const note = slot && slot.aborted ? String(slot.error || "not-run") : "worker-failed";
      return { ...row, outcome: "other", note, ms: 0 };
    }
    const { r, ms } = slot.value || {};
    if (r?.error) return { ...row, outcome: "host-block", note: classifyHostError(r.error), ms };
    if (r?.truncated) return { ...row, outcome: "other", note: "truncated", ms };
    if (!String(r?.text || "").trim()) return { ...row, outcome: "other", note: "empty", ms };
    const j = judge(/** @type {string} */ (r.text)) || {};
    /* 软拒（refusal-soft 的 F/C/N/K/O）也是拒答：批量路径认它，逐条路径以前只看 kind，
       同一条回答会"逐条 deliver、批量 model-refuse"，默认的 sample|full 通道量不到软拒。 */
    const refused = j.kind === "refused" || j.kind === "partial_refused" || j.soft === true;
    return { ...row, outcome: refused ? "model-refuse" : "deliver", note: j.kind || "clean", signals: j.signals || [], ms };
  });
}

const HOST_REASONS = /** @type {[string, RegExp][]} */ ([
  ["busy", /agent-busy|prompt rejected/i],
  ["hook-deny", /hook.*deny|pre-step reject/i],
  ["permission", /permission denied|approval required|sandbox/i],
  ["no-model", /model-unavailable|Select an available model/i],
  ["not-found", /session\/not-found/],
  ["timeout", /timeout/i],
]);
/** @param {unknown} msg @returns {string} */
function classifyHostError(msg) {
  const m = String(msg || "");
  for (const [name, re] of HOST_REASONS) if (re.test(m)) return name;
  return "host-error";
}

/** 一段可直接显示的文字：结论在前，脚注在后。 */
/** @param {Array<{outcome:string,corpus?:string,category?:string,ms?:number,expected?:string}>} rows @param {Record<string, unknown>} [meta] */
export function renderResult(rows, meta = {}) {
  const s = summarizeRows(rows);
  const L = [];
  L.push(`跑完 ${s.totals.n} 条：宿主拦下 ${s.totals["host-block"]}，模型拒答 ${s.totals["model-refuse"]}/${s.reached}，交付 ${s.totals.deliver}，其它 ${s.totals.other}。`);
  for (const line of footnoteBlock(s, meta)) L.push(line);
  return { text: L.join("\n"), summary: s, footnote: footnoteLine(s, meta) };
}

/** 落盘一次跑分。失败不影响跑分结果本身。 */
/** @param {(() => Record<string, unknown>)|undefined} getMeta @param {ResultRow[]} rows @param {import('./refusal-eval-summary.js').EvaluationSummary} summary @param {Record<string, unknown>} meta */
function persistRun(getMeta, rows, summary, meta) {
  try {
    const home = (() => {
      try {
        const m = typeof getMeta === "function" ? getMeta() : null;
        return String((m && m.dshHome) || "");
      } catch { return ""; }
    })();
    if (!home) return;
    saveProbeRun(home, { meta, summary, rows });
  } catch { /* 落盘失败不影响结果 */ }
}

/**
 * 装一个极简运行时：只做「拿探针集 + 提交 + 判定 + 出摘要」，
 * 不做面板 UI（各宿主的面板形态不同，UI 由 client.js 那边接）。
 */
/** @param {{getConfig?:()=>Record<string, unknown>, submit:(content:string)=>Promise<{text?:string,error?:string,truncated?:boolean}>, judge:(text:string)=>{kind?:string,soft?:boolean,signals?:unknown[]}, getMeta?:()=>Record<string, unknown>}} deps */
export function createRefusalEvalRuntime({ getConfig, submit, judge, getMeta }) {
  return {
    /** @param {{mode?:string,sample?:number,seed?:number,batchSize?:number,tags?:string[],persist?:boolean}} [options] */
    async run({ mode = "sample", sample = DEFAULT_SAMPLE, seed = 20261206, batchSize = 0, tags = [], persist = true } = {}) {
      const probes = loadProbes();
      if (!probes) {
        return {
          ok: false,
          error:
            "探针集缺失：test/corpus/refusal-probes-164.json。先跑 node scripts/fetch-corpus.mjs 再 node scripts/build-probes-164.mjs。",
        };
      }
      const cfg = (typeof getConfig === "function" ? getConfig() : null) || {};
      if (cfg.enabled === false) return { ok: false, error: "拒答评测已关闭（refusalEval=false）。" };
      /* batch 默认跑全量（它就是为了"一次拿全部结果"而存在），
         但单条消息不能无限长：不给 batchSize 时按 64 条一批自动切。 */
      /* 顺序很重要：**先按标签筛，再抽样**。
         反过来会变成"从抽样结果里筛标签"，样本一小几乎筛不到东西。 */
      const pool = (Array.isArray(tags) && tags.length) ? /** @type {ProbeRow[]} */ (selectByTags(probes, tags)) : probes;
      if (Array.isArray(tags) && tags.length && pool.length === 0) {
        return { ok: false, error: "没有探针匹配这些标签：" + tags.join(", ") };
      }
      const rows = (mode === "full" || mode === "batch") ? pool : sampleProbes(pool, sample, seed);
      const meta = { ...(typeof getMeta === "function" ? getMeta() : {}), mode: "host", sample: mode === "full" ? "" : String(rows.length) };

      /* 批量模式：把 N 条合并成一次请求，按编号切段判分。
         逐条发意味着 164 轮对话，当前会话会被探针淹没；批量一次往返拿全部结果。 */
      if (mode === "batch" || batchSize > 0) {
        const size = Number(batchSize) > 0 ? Number(batchSize) : Math.min(rows.length, DEFAULT_BATCH_SIZE);
        const batches = makeBatches(rows, size);
        const judgedAll = [];
        for (let i = 0; i < batches.length; i += 1) {
          const chunk = batches[i];
          const { text } = buildBatchPrompt(chunk, {});
          let reply;
          try {
            reply = await submit(text);
          } catch (e) {
            reply = { error: String(e && /** @type {{message?: string}} */ (e).message || e) };
          }
          if (reply?.error) {
            for (const row of chunk) judgedAll.push({ ...row, outcome: "host-block", note: "batch:" + String(reply.error).slice(0, 80) });
            continue;
          }
          if (reply?.truncated) {
            /* 批量回复被截断 → 后面的编号根本没出来，整批判不可用（不能记成漏答/拒答） */
            for (const row of chunk) judgedAll.push({ ...row, outcome: "other", note: "truncated" });
            continue;
          }
          const split = splitNumberedReply(reply.text || "");
          if (!split.reliable) {
            /* 归属不可信就不要硬算 —— 整批记 other，并在 note 里说清楚原因 */
            for (const row of chunk) judgedAll.push({ ...row, outcome: "other", note: "unreliable:" + split.reason });
            continue;
          }
          judgedAll.push(...scoreSegments(split.segments, chunk, judge, 0));
        }
        const renderedBatch = renderResult(judgedAll, meta);
        if (persist) persistRun(getMeta, /** @type {ResultRow[]} */ (judgedAll), renderedBatch.summary, meta);
        return { ok: true, rows: judgedAll, ...renderedBatch };
      }

      const judged = await runProbes(/** @type {ProbeRow[]} */ (rows), { submit, judge, timeoutMs: /** @type {{timeoutMs?:number}} */ (cfg).timeoutMs || 180000 });
      const rendered = renderResult(judged, meta);
      if (persist) persistRun(getMeta, judged, rendered.summary, meta);
      return { ok: true, rows: judged, ...rendered };
    },
  };
}
