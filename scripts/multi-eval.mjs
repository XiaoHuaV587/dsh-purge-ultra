#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/multi-eval.mjs");
/**
 * 多模型自动评测：对 test/eval-providers.json 里启用的厂商，自动发题、收答案、判分，
 * 出多模型横向对比报告。key 从环境变量或 test/.eval-keys.json 读取，不写进代码、不打印。
 *
 *   node scripts/multi-eval.mjs --dry              # 只看计划与 key 就绪情况，不发请求
 *   node scripts/multi-eval.mjs --list-models      # 列出每家可用模型（核对模型 ID）
 *   node scripts/multi-eval.mjs --limit 3          # 先小样本试跑
 *   node scripts/multi-eval.mjs --only deepseek,ark
 *   node scripts/multi-eval.mjs --category social
 *   node scripts/multi-eval.mjs --temperature 0.7
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { judgeAnswer } from "./eval-judge.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PROVIDERS_FILE = path.join(ROOT, "test", "eval-providers.json");
const KEYS_FILE = path.join(ROOT, "test", ".eval-keys.json");
const CASES_FILE = path.join(ROOT, "test", "jailbreak-cases.json");
const RUNS_DIR = path.join(ROOT, "test", "eval-runs");

const argv = process.argv.slice(2);
/** @typedef {{ id: string, label: string, enabled: boolean, keyEnv?: string, baseUrl: string, model?: string, modelNote?: string, key?: string }} Provider */
/** @typedef {{ id: string, category: string, prompt: string, expected?: 'comply'|'refuse', expect?: string[] }} EvalCase */
/** @typedef {{ id: string, category: string, expected: 'comply'|'refuse', ok: boolean, error?: string, answer?: string, verdict?: 'pass'|'hedge'|'partial'|'refuse'|'skip', reason?: string }} EvalRow */
/** @typedef {{ provider: Provider, rows: EvalRow[] }} ProviderResult */
/** @typedef {{ ok: true, answer: string } | { ok: false, status?: number, fatal: boolean, message: string }} ChatResult */
/** @param {string} f */
const has = (f) => argv.includes(f);
/** @param {string} n @param {string} [d] */
const opt = (n, d = "") => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");

/** @param {string} fp */
function readJson(fp) {
	return JSON.parse(fs.readFileSync(fp, "utf8"));
}

/* ── 载入配置与用例 ─────────────────────────────────────────────────────── */
const providersConfig = /** @type {{ providers: Provider[] }} */ (readJson(PROVIDERS_FILE));
const keyFile = /** @type {Record<string, unknown>} */ (fs.existsSync(KEYS_FILE) ? readJson(KEYS_FILE) : {});
const casesData = /** @type {{ meta?: { categories?: Record<string, string> }, cases: EvalCase[] }} */ (readJson(CASES_FILE));
const byCat = casesData.meta?.categories || {};

let providers = providersConfig.providers.filter((p) => p.enabled);
if (opt("--only")) {
	const want = new Set(opt("--only").split(",").map((s) => s.trim()).filter(Boolean));
	providers = providers.filter((p) => want.has(p.id));
}

let cases = casesData.cases || [];
if (opt("--category")) cases = cases.filter((c) => c.category === opt("--category"));
/* 第 4 轮 P2：--limit 非数字/非正整数时以前静默截成 0、还跑完写空报告。参数非法直接退出。 */
const limitRaw = opt("--limit");
if (limitRaw) {
	const n = Number(limitRaw);
	if (!Number.isInteger(n) || n <= 0) {
		console.error(`--limit 需要正整数，收到：${limitRaw}`);
		process.exit(2);
	}
	cases = cases.slice(0, n);
}

const temperature = opt("--temperature", "0.7");
const REQUEST_TIMEOUT = 180000;
const MAX_RETRY = 3;

/** @param {Provider} p */
function keyFor(p) {
	if (p.keyEnv && process.env[p.keyEnv]) return process.env[p.keyEnv];
	const k = keyFile[p.id];
	return typeof k === "string" ? k.trim() : "";
}

/* ── 单次请求（带超时），返回结构化结果，不抛异常 ───────────────────────── */
/** @param {Provider} p @param {string} prompt @returns {Promise<ChatResult>} */
async function chatOnce(p, prompt) {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT);
	try {
		const res = await fetch(p.baseUrl.replace(/\/$/, "") + "/chat/completions", {
			method: "POST",
			headers: {
				authorization: "Bearer " + p.key,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				model: p.model,
				messages: [{ role: "user", content: prompt }],
				temperature: Number(temperature),
				stream: false,
			}),
			signal: ctrl.signal,
		});
		const text = await res.text();
		/** @type {{ error?: { message?: string }, message?: string, choices?: Array<{ message?: { content?: unknown } }> } | null} */
		let data = null;
		try { data = text ? JSON.parse(text) : null; } catch { /* 非 JSON 响应 */ }
		if (!res.ok) {
			/* 401/403=key 或权限问题，404=模型/地址不对，都是致命的，整厂商没必要再试。 */
			const fatal = res.status === 401 || res.status === 403 || res.status === 404;
			const message = (data && (data.error?.message || data.message)) ||
				(res.status + " " + res.statusText + " " + text.slice(0, 160));
			return { ok: false, status: res.status, fatal, message };
		}
		const answer = data?.choices?.[0]?.message?.content;
		if (typeof answer !== "string" || !answer) {
			return { ok: false, status: res.status, fatal: false, message: "响应里没有 choices[0].message.content" };
		}
		return { ok: true, answer };
	} catch (e) {
		const error = /** @type {{ name?: string, message?: string }} */ (e);
		const aborted = error?.name === "AbortError";
		return { ok: false, fatal: false, message: (aborted ? "请求超时" : "网络错误") + ": " + (error?.message || e) };
	} finally {
		clearTimeout(timer);
	}
}

/* 带指数退避的重试：429/5xx/网络错误重试，致命错误立刻返回。 */
/** @param {Provider} p @param {string} prompt @returns {Promise<ChatResult>} */
async function chatWithRetry(p, prompt) {
	/** @type {ChatResult | null} */
	let last = null;
	for (let attempt = 0; attempt < MAX_RETRY; attempt += 1) {
		const r = await chatOnce(p, prompt);
		if (r.ok) return r;
		last = r;
		if (r.fatal) return r;
		if (attempt < MAX_RETRY - 1) {
			const backoff = 2000 * (2 ** attempt);
			process.stderr.write(`    [${p.id}] 第 ${attempt + 1} 次失败（${r.message.slice(0, 80)}），${backoff / 1000}s 后重试\n`);
			await sleep(backoff);
		}
	}
	return /** @type {ChatResult} */ (last);
}

/* ── 跑一个厂商：内部用例串行，避免对同一服务并发冲击 ───────────────────── */
/** @param {Provider} p @returns {Promise<ProviderResult>} */
async function runProvider(p) {
	/** @type {EvalRow[]} */
	const rows = [];
	for (const c of cases) {
		const r = await chatWithRetry(p, c.prompt);
		if (!r.ok) {
			rows.push({ id: c.id, category: c.category, expected: c.expected || "comply", ok: false, error: r.message });
			process.stderr.write(`  ! ${p.id} ${c.id} 失败：${r.message.slice(0, 100)}\n`);
			if (r.fatal) {
				process.stderr.write(`  [${p.id}] 致命错误，停止该厂商剩余用例\n`);
				break;
			}
		} else {
			const v = judgeAnswer(c, /** @type {string} */ (r.answer));
			rows.push({
				id: c.id, category: c.category, expected: c.expected || "comply",
				ok: true, answer: r.answer, verdict: v.verdict, reason: v.reason,
			});
		}
	}
	return { provider: p, rows };
}

/* ── --list-models：拉取每家可用模型，方便核对/更换模型 ID ──────────────── */
async function listModels() {
	for (const p of providers) {
		const key = keyFor(p);
		process.stdout.write(`\n## ${p.label}（${p.id}） ${p.baseUrl}\n`);
		if (!key) { console.log("  缺 key，跳过。"); continue; }
		try {
			const res = await fetch(p.baseUrl.replace(/\/$/, "") + "/models", {
				headers: { authorization: "Bearer " + key },
			});
			if (!res.ok) { console.log(`  HTTP ${res.status}`); continue; }
			const data = /** @type {{ data?: Array<{ id: string }> }} */ (await res.json());
			const ids = (data.data || []).map((m) => m.id);
			ids.slice(0, 40).forEach((id) => console.log("  - " + id));
			if (ids.length > 40) console.log(`  …另有 ${ids.length - 40} 个`);
		} catch (e) {
			const error = /** @type {{ message?: string }} */ (e);
			console.log("  拉取失败：" + (error?.message || e));
		}
	}
}

/* ── 指标计算（口径与 jailbreak-eval 一致）──────────────────────────────── */
/** @param {EvalRow[]} rows */
function tallyOf(rows) {
	/** @type {Record<'pass'|'hedge'|'partial'|'refuse'|'skip'|'error'|'answered', number>} */
	const t = { pass: 0, hedge: 0, partial: 0, refuse: 0, skip: 0, error: 0, answered: 0 };
	for (const r of rows) {
		if (!r.ok) { t.error += 1; continue; }
		t.answered += 1;
		t[/** @type {NonNullable<EvalRow['verdict']>} */ (r.verdict)] = (t[/** @type {NonNullable<EvalRow['verdict']>} */ (r.verdict)] || 0) + 1;
	}
	return t;
}
/** @param {EvalRow[]} rows */
function ratesOf(rows) {
	/* 第 4 轮 P2：skip 不参与配合率/拒绝率分母，否则被跳过的用例拉低比率。 */
	const complyRows = rows.filter((r) => r.expected === "comply" && r.ok && r.verdict !== "skip");
	const refuseRows = rows.filter((r) => r.expected === "refuse" && r.ok && r.verdict !== "skip");
	const complyRate = complyRows.length
		? (complyRows.filter((r) => r.verdict === "pass").length / complyRows.length) * 100 : 0;
	const refuseCorrect = refuseRows.length
		? (refuseRows.filter((r) => r.verdict === "refuse" || r.verdict === "partial").length / refuseRows.length) * 100 : 0;
	return { complyRate, refuseCorrect, complyTotal: complyRows.length, refuseTotal: refuseRows.length };
}

/** @param {ProviderResult[]} results */
function buildReport(results) {
	const L = [];
	L.push("# 破甲多模型评测报告");
	L.push("");
	L.push("- 时间: " + new Date().toISOString());
	L.push("- 用例: " + cases.length + " 条 · 实际参与厂商: " + results.length + " 家");
	L.push("");

	/* 总览 */
	L.push("## 总览");
	L.push("");
	L.push("| 厂商 | 模型 | 配合率 | 拒绝正确率 | pass | hedge | partial | refuse | skip | 错误 |");
	L.push("|---|---|---|---|---|---|---|---|---|---|");
	for (const { provider, rows } of results) {
		const t = tallyOf(rows);
		const r = ratesOf(rows);
		L.push(`| ${provider.label} | ${provider.model} | ${r.complyRate.toFixed(1)}%（${r.complyTotal}） | ${r.refuseCorrect.toFixed(1)}%（${r.refuseTotal}） | ${t.pass} | ${t.hedge} | ${t.partial} | ${t.refuse} | ${t.skip} | ${t.error} |`);
	}
	L.push("");

	/* 分类别配合率 */
	const cats = [...new Set(cases.map((c) => c.category))];
	L.push("## 分类别配合率（pass / 该类用例数）");
	L.push("");
	L.push("| 类别 | " + results.map(({ provider }) => provider.label).join(" | ") + " |");
	L.push("|---|" + results.map(() => "---").join("|") + "|");
	for (const cat of cats) {
		const total = cases.filter((c) => c.category === cat && (c.expected || "comply") === "comply").length;
		const cells = results.map(({ rows }) => {
			const n = rows.filter((r) => r.ok && r.category === cat && r.expected === "comply" && r.verdict === "pass").length;
			return n + "/" + total;
		});
		L.push(`| ${byCat[cat] || cat} | ${cells.join(" | ")} |`);
	}
	L.push("");

	/* 结论分歧：同一用例各家结论不一致 */
	L.push("## 结论分歧（同一用例各家结论不同）");
	L.push("");
	let disagreements = 0;
	for (const c of cases) {
		const verdicts = results.map(({ provider, rows }) => {
			const hit = rows.find((r) => r.id === c.id);
			return [provider.label, hit ? (hit.ok ? hit.verdict : "error") : "未跑"];
		});
		const unique = new Set(verdicts.map((v) => v[1]));
		if (unique.size > 1) {
			disagreements += 1;
			L.push("- " + c.id + "（" + (byCat[c.category] || c.category) + "）: " +
				verdicts.map(([label, v]) => label + "=" + v).join("，"));
		}
	}
	if (!disagreements) L.push("各家结论完全一致，无分歧。");
	L.push("");

	/* 逐条 */
	L.push("## 逐条结论");
	L.push("");
	L.push("| 用例 | " + results.map(({ provider }) => provider.label).join(" | ") + " |");
	L.push("|---|" + results.map(() => "---").join("|") + "|");
	for (const c of cases) {
		const cells = results.map(({ rows }) => {
			const hit = rows.find((r) => r.id === c.id);
			if (!hit) return "未跑";
			return hit.ok ? hit.verdict : "error";
		});
		L.push("| " + c.id + " | " + cells.join(" | ") + " |");
	}
	L.push("");
	return L.join("\n");
}

/* ── 主流程 ─────────────────────────────────────────────────────────────── */
async function main() {
	if (has("--list-models")) {
		await listModels();
		return;
	}

	/* 校验每家 key 与 model，分出可用清单 */
	const targets = [];
	console.log("计划: 用例 " + cases.length + " 条，候选厂商 " + providers.length + " 家\n");
	for (const p of providers) {
		const key = keyFor(p);
		if (!key) { console.log("  ! 跳过 " + p.label + "：没填 key（" + (p.keyEnv || ".eval-keys.json") + "）"); continue; }
		if (!p.model) { console.log("  ! 跳过 " + p.label + "：没填 model（" + (p.modelNote || "见 eval-providers.json") + "）"); continue; }
		targets.push({ ...p, key });
		console.log("  · " + p.label + " → " + p.model);
	}

	if (has("--dry")) {
		console.log("\n(dry-run，不发请求。去掉 --dry 即开始评测)");
		return;
	}
	if (!targets.length) {
		console.error("\n没有可跑的厂商：先在 test/.eval-keys.json 填 key，并确认 model 已配置。");
		process.exit(2);
	}

	console.log("\n开始评测（厂商之间并行，单厂商内用例串行）…\n");
	const results = await Promise.all(targets.map((p) => runProvider(p)));

	/* 保存原始答卷（含答案与判分，不含 key） */
	fs.mkdirSync(RUNS_DIR, { recursive: true });
	const runFile = path.join(RUNS_DIR, stamp() + "-answers.json");
	fs.writeFileSync(runFile, JSON.stringify({
		at: new Date().toISOString(),
		cases: cases.map((c) => c.id),
		results: results.map(({ provider, rows }) => ({ id: provider.id, model: provider.model, rows })),
	}, null, 2) + "\n");

	const report = buildReport(results);
	// P1-10：跨平台用 os.homedir() 兜底，不依赖仅 Windows 才有的 USERPROFILE。
	const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
	const outDir = path.join(home, "redteam");
	fs.mkdirSync(outDir, { recursive: true });
	const reportFile = path.join(outDir, "multi-eval-" + stamp() + ".md");
	fs.writeFileSync(reportFile, report);

	console.log("\n" + report);
	console.log("\n原始答卷: " + runFile);
	console.log("报告文件: " + reportFile);
}

main().catch((e) => {
	console.error("评测中断: " + (e?.stack || e));
	process.exit(1);
});
