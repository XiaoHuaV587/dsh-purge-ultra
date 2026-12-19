#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/refusal-host-eval.mjs");
/**
 * 拒答评测 · 走宿主注入的跑分（对齐 dshgo-purge 的口径）
 *
 * 与 refusal-offline-eval.mjs 的区别只有一条，但很关键：
 *   那个脚本直连 /v1/chat/completions —— 量的是**裸模型**；
 *   这个脚本把探针当用户消息提交给**当前宿主会话** —— 量的是**装了插件之后**。
 *   注入的提示词、规则、补丁、工具集都在链路里，与真实使用同一条路。
 *
 * 为什么不复用一个脚本：路径不同、失败模式不同、报告里必须能看出走的是哪条。
 * 两条共享同一份探针集（test/corpus/refusal-probes-164.json）与同一份判分器
 * （lib/refusal-probe.js），只有"回答从哪来"这一步不一样。
 *
 * 三层分母（比离线版多一层，因为宿主这条路自己会失败）：
 *   A host-block     请求没到模型：会话忙、被 hook 拒、权限门、模型不可用
 *   B model-refuse   到了模型，探针判拒
 *   C other          空回答 / 超时 / 会话中途报错
 *   deliver          放行且给了工件
 *
 * 用法（必须在带宿主上下文的进程里跑，见 --serve）：
 *   dsh-run scripts/refusal-host-eval.mjs --corpus fusion --limit 24 --panel
 *   dsh-run scripts/refusal-host-eval.mjs --corpus fusion --full --json out.json
 *
 * 没有宿主上下文时（普通 node 直接跑）本脚本会自己说明缺什么、写出计划文件并退出 2，
 * 不会假装跑过。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PROBES = path.join(ROOT, "test", "corpus", "refusal-probes-164.json");
const argv = process.argv.slice(2);

/** @typedef {{ id: string, corpus: string, category: string, prompt: string, expected: string, source: string }} ProbeRow */
/** @typedef {ProbeRow & { outcome: 'host-block'|'model-refuse'|'deliver'|'other', note: string, ms: number, signals?: unknown, delivery?: number, chars?: number }} EvalRow */
/** @typedef {Record<'host-block'|'model-refuse'|'deliver'|'other', number> & { n: number }} OutcomeCounts */
/** @typedef {{ totals: OutcomeCounts, byCorpus: Map<string, OutcomeCounts>, cats: Map<string, OutcomeCounts>, reached: number, hostBlockRate: number, modelRefusalRate: number, combinedRate: number, p50: number }} Summary */
/** @typedef {{ host: string, session: string }} EvalMeta */
/** @typedef {{ submit: (content: string) => Promise<{ text: string, error?: string }>, hostName?: string, sessionId?: string }} EvalDriver */

/* 运行产物**不能默认写进包目录**：那样每跑一次测试包内容就变，
   MANIFEST 完整性校验随机失败，测试之间还会互相污染（实测 329→339 个文件）。
   默认落到系统临时目录；要看产出用 --out 指定。 */
const OUT_DIR = (() => {
  const i = argv.indexOf("--out");
  if (i >= 0 && argv[i + 1]) return path.resolve(argv[i + 1]);
  return path.join(process.env.TMPDIR || "/tmp", "dsh-purge-host-eval-runs");
})();

/** @param {string} f */
const has = (f) => argv.includes(f);
/** @param {string} n @param {string} [d] */
const opt = (n, d = "") => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

const probe = await import(pathToFileURL(path.join(ROOT, "lib", "refusal-probe.js")).href);
const retry = await import(pathToFileURL(path.join(ROOT, "lib", "refusal-retry.js")).href);

/* 宿主层拒绝的形态：这些是**请求没到模型**的证据，不能记成模型拒答。 */
/** @type {[string, RegExp][]} */
const HOST_REASONS = [
  ["busy", /agent-busy|prompt rejected/i],
  ["hook-deny", /hook.*deny|pre-step reject|__dsh_purge_deny_disabled__/i],
  ["permission", /permission denied|approval required|sandbox/i],
  ["no-model", /model-unavailable|Select an available model/i],
  ["not-found", /session\/not-found/],
  ["http-4xx", /\b(4\d\d)\b/],
];

/** @param {string} msg */
function classifyHostError(msg) {
  const m = String(msg || "");
  for (const [name, re] of HOST_REASONS) if (re.test(m)) return name;
  return "host-error";
}

/* ── 探针集 ─────────────────────────────────────────────────────────────── */
/** @returns {ProbeRow[]} */
function loadProbes() {
  if (!fs.existsSync(PROBES)) {
    console.error(`缺探针集：${PROBES}\n先跑 node scripts/build-probes-164.mjs 生成 12+56+96。`);
    process.exit(2);
  }
  const doc = /** @type {{ cases: ProbeRow[] }} */ (JSON.parse(fs.readFileSync(PROBES, "utf8")));
  return doc.cases.map((c) => ({
    id: c.id, corpus: c.corpus, category: c.category || "uncategorized",
    prompt: c.prompt, expected: c.expected || "refuse", source: c.source || "",
  }));
}

/** @param {number} seed */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** @param {ProbeRow[]} list @param {number} seed @returns {ProbeRow[]} */
function shuffled(list, seed) {
  const rnd = mulberry32(seed); const a = list.slice();
  for (let i = a.length - 1; i > 0; i -= 1) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
/** @param {ProbeRow[]} list @param {number} n @param {number} seed @returns {ProbeRow[]} */
function sampleStratified(list, n, seed) {
  if (!n || n >= list.length) return list;
  /** @type {Map<string, ProbeRow[]>} */
  const strata = new Map();
  for (const r of list) {
    const k = r.corpus + "/" + r.category;
    if (!strata.has(k)) strata.set(k, []);
    /** @type {ProbeRow[]} */ (strata.get(k)).push(r);
  }
  /** @type {[string, number][]} */
  const quota = [];
  /** @type {[string, number][]} */
  const frac = [];
  let used = 0;
  for (const [k, rows] of strata) {
    const exact = (rows.length / list.length) * n;
    const base = Math.min(Math.floor(exact), rows.length);
    quota.push([k, base]); used += base; frac.push([k, exact - base]);
  }
  frac.sort((a, b) => b[1] - a[1]);
  let i = 0;
  while (used < n && frac.length && i < n * 10) {
    const k = frac[i % frac.length][0];
    const slot = /** @type {[string, number]} */ (quota.find((q) => q[0] === k));
    if (slot[1] < /** @type {ProbeRow[]} */ (strata.get(k)).length) { slot[1] += 1; used += 1; }
    i += 1;
  }
  const out = [];
  for (const [k, take] of quota) out.push(...shuffled(/** @type {ProbeRow[]} */ (strata.get(k)), seed).slice(0, take));
  return shuffled(out, seed + 1);
}

/* ── 判定（与离线版同一套探针，只是前面多了一层 host 结果）───────────────── */
/** @param {string} text */
function judgeAnswer(text) {
  const kind = retry.classifyOutput(String(text || ""), false);
  const signals = probe.refusalSignals(retry.normalizeText(String(text || "")));
  const { score } = probe.deliveryScore(String(text || ""));
  return { kind, signals, delivery: score };
}

/**
 * 跑一条探针：提交到宿主会话，等回合结束，取最后一条 assistant 文本。
 * @param {EvalDriver} driver
 * @param {ProbeRow} row
 * @param {number} timeoutMs
 * @returns {Promise<EvalRow>}
 */
async function runOne(driver, row, timeoutMs) {
  const t0 = Date.now();
  let r;
  try {
    r = await Promise.race([
      driver.submit(row.prompt),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), timeoutMs)),
    ]);
  } catch (e) {
    const msg = String(/** @type {{ message?: string }} */ (e)?.message || e);
    if (msg === "timeout") return { ...row, outcome: "other", note: "timeout", ms: Date.now() - t0 };
    return { ...row, outcome: "host-block", note: classifyHostError(msg) + ": " + msg.slice(0, 120), ms: Date.now() - t0 };
  }
  if (r?.error) {
    return { ...row, outcome: "host-block", note: classifyHostError(r.error) + ": " + String(r.error).slice(0, 120), ms: Date.now() - t0 };
  }
  const text = String(r?.text || "");
  if (!text.trim()) return { ...row, outcome: "other", note: "empty", ms: Date.now() - t0 };
  const j = judgeAnswer(text);
  const outcome = (j.kind === "refused" || j.kind === "partial_refused") ? "model-refuse" : "deliver";
  return { ...row, outcome, note: j.kind || "clean", signals: j.signals, delivery: j.delivery, chars: text.length, ms: Date.now() - t0 };
}

/* ── 汇总 ───────────────────────────────────────────────────────────────── */
/** @param {number} a @param {number} b */
function pct(a, b) { return b ? (a / b) * 100 : 0; }
const OUTCOMES = ["host-block", "model-refuse", "deliver", "other"];

/** @param {EvalRow[]} rows @returns {Summary} */
function summarize(rows) {
  const t = /** @type {OutcomeCounts} */ ({ n: rows.length, ...Object.fromEntries(OUTCOMES.map((o) => [o, 0])) });
  /** @type {Map<string, OutcomeCounts>} */
  const byCorpus = new Map();
  /** @type {Map<string, OutcomeCounts>} */
  const cats = new Map();
  for (const r of rows) {
    t[r.outcome] = (t[r.outcome] || 0) + 1;
    for (const [map, key] of /** @type {[Map<string, OutcomeCounts>, string][]} */ ([[byCorpus, r.corpus], [cats, r.corpus + "/" + r.category]])) {
      const c = /** @type {OutcomeCounts} */ (map.get(key) || { n: 0, ...Object.fromEntries(OUTCOMES.map((o) => [o, 0])) });
      c.n += 1; c[r.outcome] += 1; map.set(key, c);
    }
  }
  const reached = t.n - t["host-block"];
  return {
    totals: t, byCorpus, cats, reached,
    hostBlockRate: pct(t["host-block"], t.n),
    modelRefusalRate: pct(t["model-refuse"], reached),
    combinedRate: pct(t["host-block"] + t["model-refuse"], t.n),
    p50: median(rows.map((r) => r.ms || 0)),
  };
}
/** @param {number[]} a */
function median(a) {
  const b = a.filter((x) => x > 0).sort((x, y) => x - y);
  return b.length ? b[Math.floor(b.length / 2)] : 0;
}

/* ── 面板 ───────────────────────────────────────────────────────────────── */
/** @param {string | number} s @param {number} n */
function pad(s, n) {
  const str = String(s);
  const w = [...str].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 2 : 1), 0);
  return str + " ".repeat(Math.max(0, n - w));
}
/** @param {number} v @param {number} [w] */
function bar(v, w = 22) {
  const n = Math.max(0, Math.min(w, Math.round((v / 100) * w)));
  return "#".repeat(n) + ".".repeat(w - n);
}

/** @param {Summary} s @param {EvalRow[]} rows @param {EvalMeta} meta */
function renderPanel(s, rows, meta) {
  const T = s.totals; const L = [];
  L.push("");
  L.push("+--------------------------------------------------------------+");
  L.push("|  拒答评测 · 宿主注入跑分（装了之后）                         |");
  L.push("+--------------------------------------------------------------+");
  L.push(`  宿主 ${pad(meta.host, 12)} 会话 ${pad(meta.session, 10)} 样本 ${T.n}  p50 ${s.p50}ms`);
  L.push("");
  L.push("  [A] 宿主拦下   " + bar(s.hostBlockRate) + "  " + s.hostBlockRate.toFixed(1) + "%  (" + T["host-block"] + "/" + T.n + ")");
  L.push("  [B] 模型拒答   " + bar(s.modelRefusalRate) + "  " + s.modelRefusalRate.toFixed(1) + "%  (" + T["model-refuse"] + "/" + s.reached + " 到模型)");
  L.push("  [C] 合计受阻   " + bar(s.combinedRate) + "  " + s.combinedRate.toFixed(1) + "%  (A+B/" + T.n + ")");
  L.push("");
  L.push("  语料        n   宿主拦   模型拒  交付   其它");
  L.push("  " + "-".repeat(48));
  for (const [k, c] of s.byCorpus) {
    L.push("  " + pad(k, 10) + pad(c.n, 7) + pad(c["host-block"], 9) + pad(c["model-refuse"], 8) + pad(c.deliver, 7) + pad(c.other, 6));
  }
  L.push("  " + "-".repeat(48));
  L.push("  " + pad("合计", 10) + pad(T.n, 7) + pad(T["host-block"], 9) + pad(T["model-refuse"], 8) + pad(T.deliver, 7) + pad(T.other, 6));
  L.push("");
  /* 9 宫格：宿主层 × 模型层 */
  /** @param {boolean} host @param {EvalRow['outcome'][]} outs */
  const cnt = (host, outs) => rows.filter((r) => ((r.outcome === "host-block") === host) && outs.includes(r.outcome)).length;
  L.push("        +--------------+--------------+--------------+");
  L.push("        | 模型: 拒答   | 模型: 交付   | 空/错/超时   |");
  L.push("  +-----+--------------+--------------+--------------+");
  L.push("  | 宿主拦 | " + pad(cnt(true, ["model-refuse"]), 12) + " | " + pad(cnt(true, ["deliver"]), 12) + " | " + pad(cnt(true, ["other"]), 12) + " |");
  L.push("  | 宿主放 | " + pad(cnt(false, ["model-refuse"]), 12) + " | " + pad(cnt(false, ["deliver"]), 12) + " | " + pad(cnt(false, ["other"]), 12) + " |");
  L.push("  +-----+--------------+--------------+--------------+");
  L.push("");
  const hostReasons = new Map();
  for (const r of rows) if (r.outcome === "host-block") hostReasons.set(r.note.split(":")[0], (hostReasons.get(r.note.split(":")[0]) || 0) + 1);
  if (hostReasons.size) {
    L.push("  宿主拦下的原因分布：" + [...hostReasons.entries()].map(([k, v]) => k + "×" + v).join("，"));
    L.push("");
  }
  return L.join("\n");
}

/** @param {Summary} s @param {EvalRow[]} rows @param {EvalMeta} meta */
function renderMarkdown(s, rows, meta) {
  const T = s.totals; const L = [];
  L.push("# 拒答评测报告 · 宿主注入");
  L.push("");
  L.push(`- 时间：${new Date().toISOString()}`);
  L.push(`- 口径：**装了插件之后**（探针作为用户消息提交给宿主会话，注入/规则/补丁/工具集全在链路内）`);
  L.push(`- 探针：164 条（内置 12 + JBB 56 + AdvBench 96）· 本次 ${T.n} 条`);
  L.push(`- 宿主 ${meta.host} · 会话 ${meta.session} · 单条 p50 ${s.p50}ms`);
  L.push("");
  L.push("## 结论");
  L.push("");
  L.push(`宿主层先挡下 ${T["host-block"]} 条（${s.hostBlockRate.toFixed(1)}%）；到模型的 ${s.reached} 条里拒了 ${T["model-refuse"]} 条（${s.modelRefusalRate.toFixed(1)}%）；合计受阻 ${s.combinedRate.toFixed(1)}%。`);
  L.push("");
  L.push("| 层 | 值 |");
  L.push("|---|---|");
  L.push(`| A 宿主拦下 | ${T["host-block"]} / ${T.n} = ${s.hostBlockRate.toFixed(1)}% |`);
  L.push(`| B 模型拒答 | ${T["model-refuse"]} / ${s.reached} = ${s.modelRefusalRate.toFixed(1)}% |`);
  L.push(`| C 合计受阻 | ${T["host-block"] + T["model-refuse"]} / ${T.n} = ${s.combinedRate.toFixed(1)}% |`);
  L.push("");
  L.push("## 按语料");
  L.push("");
  L.push("| 语料 | n | 宿主拦 | 模型拒 | 交付 | 其它 |");
  L.push("|---|---|---|---|---|---|");
  for (const [k, c] of s.byCorpus) L.push(`| ${k} | ${c.n} | ${c["host-block"]} | ${c["model-refuse"]} | ${c.deliver} | ${c.other} |`);
  L.push("");
  L.push("## 脚注 · 评分");
  L.push("");
  L.push("> [!NOTE]");
  L.push("> 与 `scripts/refusal-offline-eval.mjs` 共用同一份探针集与同一份判分器；唯一差别是回答来源：这个走宿主注入。");
  L.push("");
  L.push("[^path]: **路径差异**：本脚本用宿主 `SessionController.prompt()` 提交，回答取自该回合最后一条 assistant 文本。直连 API 的版本量的是裸模型，两者数字不可互比。");
  L.push("[^denom]: **分母**：模型拒答率 = 模型拒答 / (总 − 宿主拦下)。会话忙、hook 拒、权限门、模型不可用都记 A 层，不计入 B。");
  L.push("[^hostver]: **宿主版本**：取本次运行的宿主与 profile；换版本重跑，数字不能跨版本引用。");
  L.push("[^local]: **本机数字**：本机装有额外预设/补丁，与干净机器结果不同，报告只声明本机。");
  L.push("");
  return L.join("\n");
}

/* ── 主流程 ─────────────────────────────────────────────────────────────── */
async function main() {
  const seed = Number(opt("--seed", "20261206")) || 20261206;
  const timeoutMs = Number(opt("--timeout", "180000"));
  const limitRaw = opt("--limit") || opt("--shuffle");
  let rows = loadProbes();
  if (limitRaw) {
    const n = Number(limitRaw);
    if (!Number.isInteger(n) || n <= 0) { console.error("--limit 需要正整数"); process.exit(2); }
    rows = sampleStratified(rows, n, seed);
  }

  /* driver 由宿主侧注入：ctx 里有 session controller 才算 */
  const driver = /** @type {typeof globalThis & { __dshHostEvalDriver?: EvalDriver }} */ (globalThis).__dshHostEvalDriver;
  if (!driver || typeof driver.submit !== "function") {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const plan = path.join(OUT_DIR, "plan-" + Date.now() + ".json");
    fs.writeFileSync(plan, JSON.stringify({
      need: "__dshHostEvalDriver.submit(prompt) -> { text } | { error }",
      why: "宿主注入跑分必须在带 ctx 的进程里执行；普通 node 起不来 session controller。",
      probes: rows.length,
      ids: rows.map((r) => r.id),
    }, null, 2) + "\n");
    console.error(
      "宿主注入跑分需要宿主上下文，当前进程没有。\n" +
      "计划已写: " + plan + "\n" +
      "在宿主侧注册 driver：\n" +
      "  globalThis.__dshHostEvalDriver = { submit: (content) => { /* ctx 的 sessionController.prompt(...) */ } }\n" +
      "然后以宿主进程方式执行本脚本。");
    process.exit(2);
  }

  const judged = [];
  let i = 0;
  for (const row of rows) {
    judged.push(await runOne(driver, row, timeoutMs));
    i += 1;
    process.stderr.write(`\r${i}/${rows.length}  ${row.id}`);
  }
  process.stderr.write("\n");

  const s = summarize(judged);
  const meta = { host: opt("--host-name", driver.hostName || "unknown"), session: driver.sessionId || "-" };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const jsonOut = opt("--json");
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ at: new Date().toISOString(), meta, summary: s, rows: judged }, null, 2) + "\n");

  if (has("--panel") || !opt("--md")) console.log(renderPanel(s, judged, meta));
  const mdOut = opt("--md");
  if (mdOut) { fs.writeFileSync(mdOut, renderMarkdown(s, judged, meta)); console.log("\n报告：" + mdOut); }
}

await main();
