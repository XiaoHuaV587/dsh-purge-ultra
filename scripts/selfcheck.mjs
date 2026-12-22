#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/selfcheck.mjs");
/**
 * purge-ultra 自检（不依赖第三方包）
 *
 *   node scripts/selfcheck.mjs            # 静态 + 数据契约（不需要应用在跑）
 *   node scripts/selfcheck.mjs --ui       # 追加运行时 UI 检查（需要应用带 --remote-debugging-port）
 *   node scripts/selfcheck.mjs --json     # 机器可读输出
 *   node scripts/selfcheck.mjs --port 9222 --ai-base <...\@deepseek-ai> --dsh-home <~/.dsh>
 *
 * 退出码：0 = 全过；1 = 有失败项。
 *
 * 覆盖：
 *   1 静态     —— 全量语法、组件 hooks/声明顺序、op 白名单唯一、未导入命名空间、写操作头
 *   2 词典     —— 代码用到的 i18n 键必须都在 zh 词典里
 *   3 数据契约 —— patchStatus ↔ audit 口径、备份索引完整性、预设 declare、矩阵快照、技能可用性
 *   4 清单     —— MANIFEST 与文件 sha256 一致
 *   5 冒烟     —— 跑 test/smoke.mjs
 *   6 UI       ——（--ui）重启页面后：球、dock、补丁行、原因标签、矩阵表、异常数
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isInstallExcluded } from "../lib/install-exclude.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const argv = process.argv.slice(2);
/** @param {string} f */
const has = (f) => argv.includes(f);
/** @param {string} name @param {string} [def] */
const opt = (name, def = "") => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

const WANT_UI = has("--ui");
const JSON_OUT = has("--json");
const PORT = Number(opt("--port", "9222"));
/* 第 4 轮 P2：USERPROFILE/HOME 都缺时以前退化成相对 cwd 的 ".dsh"，数据契约误报。统一用 os.homedir()。 */
const DSH_HOME = opt("--dsh-home", process.env.DSH_HOME || path.join(os.homedir(), ".dsh"));
const AI_BASE = opt("--ai-base", "");

/** @typedef {{group: string, name: string, ok: boolean, level?: string, detail?: string}} CheckRow */
/** @type {CheckRow[]} */
const rows = [];
/** @param {string} group @param {string} name @param {unknown} ok @param {unknown} [detail] */
const add = (group, name, ok, detail = "") => rows.push({ group, name, ok: !!ok, detail: String(detail).slice(0, 300) });
/** @param {string} group @param {string} name @param {unknown} detail */
const warn = (group, name, detail) => rows.push({ group, name, ok: true, level: "warn", detail: String(detail).slice(0, 300) });

function findAiBase() {
  if (AI_BASE && fs.existsSync(AI_BASE)) return AI_BASE;
  const env = process.env.DSH_BASE;
  if (env && fs.existsSync(env)) return env;
  for (const root of /** @type {string[]} */ ([
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, "DeepSeek Harness"),
    ...["C:\\", "D:\\", "E:\\"].map((d) => path.join(d, "DSH")),
  ].filter(Boolean))) {
    for (const rel of [["resources", "app", "dsh", "node_modules", "@deepseek-ai"], ["resources", "app", "node_modules", "@deepseek-ai"]]) {
      const fp = path.join(root, ...rel);
      if (fs.existsSync(fp)) return fp;
    }
  }
  // P2-6：上面只覆盖 Windows 桌面布局，Linux/macOS/dsh-go 必然落空；交给 core.js 的权威探测。
  const guess = locateViaCore();
  if (guess && fs.existsSync(guess)) return guess;
  return "";
}

/* P2-6：core.js 是 ESM，同步读不了，用子进程问一次 core.findAiBase，避免在自检里再维护一套探测规则。 */
function locateViaCore() {
  try {
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", `
      const { pathToFileURL } = await import("node:url");
      const core = await import(pathToFileURL(${JSON.stringify(path.join(ROOT, "lib", "core.js"))}).href);
      const p = typeof core.findAiBase === "function" ? core.findAiBase() : "";
      if (p) process.stdout.write(String(p));
    `], { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "ignore"] });
    return String(out || "").trim();
  } catch { return ""; }
}

/* ────────────────────────── 1. 静态 ────────────────────────── */
function staticChecks() {
  /** @type {string[]} */
  const files = [];
  /** @param {string} dir */
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === ".git") continue;
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) { walk(fp); continue; }
      if (/\.(js|mjs)$/.test(e.name) && !e.name.endsWith(".bak")) files.push(fp);
    }
  };
  walk(ROOT);

  let bad = 0;
  for (const fp of files) {
    try { execFileSync(process.execPath, ["--check", fp], { stdio: "pipe", timeout: 20000 }); }
    catch (e) {
      const msg = String(((/** @type {{stderr?: {toString: () => string}}} */ (e)).stderr
        && (/** @type {{stderr?: {toString: () => string}}} */ (e)).stderr.toString()) || "");
      if (/Cannot use import statement outside a module|Unexpected token 'export'/.test(msg)) continue;
      bad += 1;
      add("静态", "语法 " + path.relative(ROOT, fp), false, msg.split("\n").find((l) => /Error/.test(l)) || "");
    }
  }
  add("静态", `语法（${files.length} 个文件）`, bad === 0, bad ? `${bad} 个失败` : "");

  const client = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");
  const lines = client.split(/\r?\n/);

  /* 组件里用 t( 但没有 useT() */
  const noUseT = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^\t\tfunction ([A-Z][A-Za-z0-9_]*)\(/);
    if (!m) continue;
    let end = i + 1;
    for (; end < Math.min(i + 500, lines.length); end += 1) if (lines[end] === "\t\t}") break;
    const body = lines.slice(i, end + 1).join("\n").replace(/props\.t\(/g, "");
    if (/\bt\(["'`]/.test(body) && !/useT\(\)/.test(body)) noUseT.push(m[1]);
  }
  add("静态", "组件 t() 作用域", noUseT.length === 0, noUseT.join(", "));

  /** @param {string} needle */
  const firstUse = (needle) => lines.findIndex((l) => l.includes(needle));
  const pairs = [["function MatrixTable", "h(MatrixTable"], ["const reasonOfRow", "reasonOfRow(r)"]];
  for (const [d, u] of pairs) {
    const di = firstUse(d); const ui = firstUse(u);
    add("静态", `声明顺序 ${d.replace(/^(function|const) /, "")}`, di >= 0 && ui > di, `声明 ${di + 1} / 使用 ${ui + 1}`);
  }

  const ui = fs.readFileSync(path.join(ROOT, "lib", "redteam", "ui.js"), "utf8");
  add("静态", "op 白名单唯一", (ui.match(/const SELF_OPS = new Set\(/g) || []).length === 1 && (ui.match(/op !== 'reapply'/g) || []).length === 0);
  add("静态", "ui.js 未误用 fs 命名空间", (ui.match(/\bfs\.[a-zA-Z]+\s*\(/g) || []).length === 0);
  add("静态", "客户端写操作头", (client.match(/x-purge-ultra-client/g) || []).length >= 2, "模块级 shim + 控制台");
  return client;
}

/* ────────────────────────── 2. 词典 ────────────────────────── */
/** @param {string} client */
function dictChecks(client) {
  const zhStart = client.indexOf("const zh = {");
  const enStart = client.indexOf("const en = {");
  if (zhStart < 0 || enStart < 0) { add("词典", "zh/en 词典存在", false); return; }
  const zhBlock = client.slice(zhStart, enStart);
  const keys = new Set([...zhBlock.matchAll(/^\s+"?([a-zA-Z][\w.]*)"?\s*:/gm)].map((m) => m[1]));
  const used = new Set([...client.matchAll(/\bt\("([a-zA-Z][\w.]*)"(?:,|\))/g)].map((m) => m[1]));
  const realMissing = [...used].filter((k) => !keys.has(k));
  add("词典", "zh 词典键数", keys.size > 100, `${keys.size} 键`);
  add("词典", "代码用到的键都在 zh 词典", realMissing.length === 0, realMissing.slice(0, 10).join(", "));
}

/* ────────────────────────── 3. 数据契约 ────────────────────────── */
async function dataChecks() {
  const ai = findAiBase();
  if (!ai) { add("数据", "宿主目录可定位", false, "用 --ai-base 指定"); return; }

  let core;
  try { core = await import(pathToFileURL(path.join(ROOT, "lib", "core.js")).href); }
  catch (e) { add("数据", "core 可加载", false, (/** @type {Error} */ (e)).message); return; }
  add("数据", "core 可加载", true, `${Object.keys(core).length} 个导出`);

  try {
    const st = /** @type {Record<string, string>} */ (await core.patchStatus(ai));
    const rows2 = /** @type {Array<{id: string|number, status: string}>} */ (await core.auditPatches(ai));
    let mismatch = 0;
    for (const r of rows2) if (st[String(r.id)] && st[String(r.id)] !== r.status) mismatch += 1;
    /** @type {Record<string, number>} */
    const tally = {};
    for (const v of Object.values(st)) tally[v] = (tally[v] || 0) + 1;
    add("数据", "patchStatus ↔ audit 口径", mismatch === 0, `${JSON.stringify(tally)}`);
    add("数据", "已落地补丁数", (tally.applied || 0) > 0, `applied ${tally.applied || 0}`);
  } catch (e) { add("数据", "补丁状态可读", false, (/** @type {Error} */ (e)).message); }

  try {
    const idx = core.readHostBackupIndex(ai);
    const entries = Object.entries(idx.entries || {});
    const missingBak = entries.filter(([, v]) => !v || !fs.existsSync(v.bak)).length;
    const missingTarget = entries.filter(([k]) => !fs.existsSync(k)).length;
    add("数据", "备份索引完整", missingBak === 0 && missingTarget === 0, `条目 ${entries.length}，bak 缺 ${missingBak}，目标缺 ${missingTarget}`);
    const s = core.hostBackupStats(ai);
    if ((s.indexUnknownSource || 0) > 0) warn("数据", "备份来源不明", `${s.indexUnknownSource} 份与当前文件相同`);
  } catch (e) { add("数据", "备份索引可读", false, (/** @type {Error} */ (e)).message); }

  for (const [label, fp] of [
    ["redteam 预设", path.join(DSH_HOME, "redteam", "preset-declare.json")],
  ]) {
    if (!fs.existsSync(fp)) { add("数据", label, false, "文件不存在"); continue; }
    try {
      const d = JSON.parse(fs.readFileSync(fp, "utf8"));
      add("数据", label, d.ok === true && !d.broken, `plugins=${d.plugins} broken=${d.broken || "null"}`);
    } catch (e) { add("数据", label, false, (/** @type {Error} */ (e)).message); }
  }

  const snap = path.join(ROOT, "lib", "matrix-snapshot.json");
  if (!fs.existsSync(snap)) add("数据", "矩阵快照", false, "缺文件");
  else {
    try {
      const d = JSON.parse(fs.readFileSync(snap, "utf8"));
      add("数据", "矩阵快照", Array.isArray(d.rows) && d.rows.length >= 3, `${(d.rows || []).length} 行`);
    } catch (e) { add("数据", "矩阵快照", false, (/** @type {Error} */ (e)).message); }
  }

  try {
    const sa = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "skill-availability.js")).href);
    const dir = path.join(ROOT, "skills", "redteam");
    const results = [];
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".md"))) {
      results.push(sa.checkSkill({ name: f.replace(/\.md$/, ""), content: fs.readFileSync(path.join(dir, f), "utf8"), path: null, root: null }));
    }
    const sum = sa.summarizeSkills(results);
    add("数据", "技能可用性统计", sum.total > 0, `total ${sum.total} · 缺工具 ${sum.needs_tools || 0} · 缺环境变量 ${sum.needs_env || 0}`);
    if ((sum.needs_tools || 0) > 0) warn("数据", "有技能缺工具", `${sum.needs_tools} 个（跑 scripts/setup.ps1 可补）`);
  } catch (e) { add("数据", "技能可用性", false, (/** @type {Error} */ (e)).message); }
}

/* ────────────────────────── 4. 清单 ────────────────────────── */
function manifestChecks() {
  const mf = path.join(ROOT, "MANIFEST.json");
  if (!fs.existsSync(mf)) { warn("清单", "MANIFEST", "现装目录没有（打包时生成）"); return; }
  try {
    const m = JSON.parse(fs.readFileSync(mf, "utf8"));
    let wrong = 0;
    for (const [rel, want] of Object.entries(m.files || {})) {
      const fp = path.join(ROOT, rel);
      if (!fs.existsSync(fp)) { wrong += 1; continue; }
      if (crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex") !== want) wrong += 1;
    }
    const n = Object.keys(m.files || {}).length;
    add("清单", "MANIFEST 一致", wrong === 0, `${n} 文件，不符 ${wrong}`);
    /* 覆盖完整：上面的检查只能证明「列出来的文件没坏」，证明不了「该列的都没漏」。
       以前 rebuild-manifest 只列 git tracked 的文件，工作树里没 add 的新模块会被静默漏掉，
       清单照样报「一致」，包里却少文件。这里按打包同一口径（目录遍历 + install-exclude）反查。 */
    try {
      /** @type {string[]} */
      const actual = [];
      /** @param {string} dir @param {string} [rel] */
      const walk = (dir, rel = "") => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const r = (rel ? rel + "/" : "") + e.name;
          if (r === "MANIFEST.json") continue;
          if (e.isDirectory()) { if (!isInstallExcluded(r, true)) walk(path.join(dir, e.name), r); continue; }
          if (!e.isFile() || isInstallExcluded(r, false)) continue;
          actual.push(r);
        }
      };
      walk(ROOT);
      const listed = m.files || {};
      const missing = actual.filter((r) => !listed[r]);
      const extra = Object.keys(listed).filter((r) => !actual.includes(r));
      const detail = `实际 ${actual.length} · 漏列 ${missing.length} · 多列 ${extra.length}`
        + (missing.length ? ` · 漏：${missing.slice(0, 6).join(",")}` : "");
      add("清单", "清单覆盖完整", missing.length === 0 && extra.length === 0, detail);
    } catch (e) { add("清单", "清单覆盖完整", false, (/** @type {Error} */ (e)).message); }
  } catch (e) { add("清单", "MANIFEST 可解析", false, (/** @type {Error} */ (e)).message); }
}

/* ────────────────────────── 5. 冒烟 ────────────────────────── */
function smokeCheck() {
  const fp = path.join(ROOT, "test", "smoke.mjs");
  if (!fs.existsSync(fp)) { warn("冒烟", "test/smoke.mjs", "不存在"); return; }
  try {
    const outText = execFileSync(process.execPath, [fp], { encoding: "utf8", timeout: 180000 });
    const tail = outText.trim().split("\n").slice(-2).join(" / ");
    add("冒烟", "test/smoke.mjs", /全部通过|通过 \d+ 项/.test(outText), tail);
  } catch (e) {
    add("冒烟", "test/smoke.mjs", false, String(((/** @type {{stdout?: string}} */ (e)).stdout || "") + ((/** @type {{stderr?: string}} */ (e)).stderr || "")).slice(-200));
  }
}

/* ────────────────────────── 6. UI（可选） ────────────────────────── */
async function uiChecks() {
  /** @type {(ms: number) => Promise<void>} */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let list;
  try { list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); }
  catch { add("UI", "CDP 连接", false, `端口 ${PORT} 打不开（应用要带 --remote-debugging-port=${PORT}）`); return; }
  const page = (list || []).find((/** @type {{type?: string}} */ x) => x.type === "page");
  if (!page) { add("UI", "CDP 页面", false, "没有 page 目标"); return; }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  /* 第 4 轮 P1：原来 catch 里只记一条 UI 失败就继续往下跑，
     后面 90×1.2s 的重载轮询 + 每条 25s 的 send 超时会把自检拖到 40 分钟以上。
     连不上就等于这套 UI 检查做不了：记失败、关 socket、直接收工。 */
  let linked = false;
  await new Promise(/** @param {(value: void) => void} res @param {(reason: Error) => void} rej */ (res, rej) => { const x = setTimeout(() => rej(new Error("ws timeout")), 10000); ws.onopen = () => { clearTimeout(x); res(); }; ws.onerror = () => { clearTimeout(x); rej(new Error("ws error")); }; })
    .then(() => { linked = true; })
    .catch((e) => { add("UI", "CDP 连接", false, (/** @type {Error} */ (e)).message); try { ws.close(); } catch { /* 已经关掉 */ } });
  if (!linked) return;

  let id = 0;
  /** @type {Map<number, (message: unknown) => void>} */
  const pending = new Map();
  /** @type {string[]} */
  const errs = [];
  ws.onmessage = (e) => {
    let m; try { m = JSON.parse(typeof e.data === "string" ? e.data : String(e.data)); } catch { return; }
    if (m.id && pending.has(m.id)) { (/** @type {(message: unknown) => void} */ (pending.get(m.id)))(m); pending.delete(m.id); return; }
    if (m.method === "Runtime.exceptionThrown") errs.push(String(m.params?.exceptionDetails?.exception?.description || "").split("\n")[0].slice(0, 120));
  };
  /** @type {(method: string, params: Record<string, unknown>) => Promise<{result?: {result?: {value?: unknown}}}>} */
  const send = (method, params) => new Promise((/** @type {(message: {result?: {result?: {value?: unknown}}}) => void} */ res) => { const my = ++id; pending.set(my, /** @type {(message: unknown) => void} */ (res)); ws.send(JSON.stringify({ id: my, method, params })); setTimeout(() => { if (pending.has(my)) { pending.delete(my); res({}); } }, 25000); });
  /** @type {(expr: string, aw?: boolean) => Promise<unknown>} */
  const ev = async (expr, aw = false) => { const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: aw }); return r?.result?.result?.value; };
  await send("Runtime.enable", {}); await send("Page.enable", {});

  const before = String(await ev("String(performance.timeOrigin)"));
  await send("Page.reload", { ignoreCache: true });
  let reloaded = false;
  for (let i = 0; i < 90; i += 1) {
    await sleep(1200);
    const now = String(await ev("String(performance.timeOrigin)"));
    if (now && now !== before && (await ev(`!!document.querySelector('[data-testid="k-launch"]')`)) === true) { reloaded = true; break; }
  }
  add("UI", "页面重载 + 球挂上", reloaded);

  await ev(`(()=>{const b=document.querySelector('[data-testid="k-launch"]');if(b)b.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));return 1;})()`);
  await sleep(1500);
  add("UI", "dock 打开", String(await ev(`(()=>{const d=document.querySelector('.dshp-dock');return d?d.getAttribute('data-open'):null;})()`)) === "1");
  await ev(`(()=>{const b=Array.from(document.querySelectorAll('.dshp-dock-tab')).find(x=>(x.textContent||'').includes('清洗'));if(b)b.click();return 1;})()`);
  await sleep(2000);
  const groups = Number(await ev(`document.querySelectorAll('.dshp-dock .dshp-group-h').length`));
  for (let i = 0; i < groups; i += 1) { await ev(`(()=>{const g=document.querySelectorAll('.dshp-dock .dshp-group-h')[${i}];if(g)g.click();return 1;})()`); await sleep(400); }
  const patchRows = Number(await ev(`document.querySelectorAll('.dshp-dock tbody tr').length`));
  add("UI", "补丁行渲染", patchRows >= 80, `${patchRows} 行`);
  const reasons = String(await ev(`(()=>{const t=(document.querySelector('.dshp-dock')||{}).textContent||'';return JSON.stringify({retired:t.split('本版无此实现').length-1,optional:t.split('可选包未安装').length-1,missing:t.split('目标文件不在').length-1});})()`));
  add("UI", "原因标签渲染", !/"retired":0,"optional":0,"missing":0/.test(reasons), reasons);
  add("UI", "矩阵表渲染", Number(await ev(`document.querySelectorAll('.dshp-dock details').length`)) >= 1);
  add("UI", "运行时异常", errs.length === 0, errs.slice(0, 3).join(" || "));
  try { ws.close(); } catch {}
}

/* ────────────────────────── main ────────────────────────── */
const t0 = Date.now();
const client = staticChecks();
dictChecks(client);
await dataChecks();
manifestChecks();
smokeCheck();
if (WANT_UI) await uiChecks();

const failed = rows.filter((r) => !r.ok);
const warned = rows.filter((r) => r.ok && r.level === "warn");

if (JSON_OUT) {
  console.log(JSON.stringify({ ok: failed.length === 0, ms: Date.now() - t0, failed: failed.length, warned: warned.length, rows }, null, 2));
} else {
  let group = "";
  for (const r of rows) {
    if (r.group !== group) { group = r.group; console.log(`\n── ${group} ──`); }
    const mark = r.ok ? (r.level === "warn" ? "!" : "✓") : "✗";
    console.log(`  ${mark} ${r.name}${r.detail ? "  " + r.detail : ""}`);
  }
  console.log(`\n${failed.length === 0 ? "全部通过" : "有失败项"}：${rows.length} 项检查，失败 ${failed.length}，警告 ${warned.length}，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (failed.length) { console.log("\n失败明细："); for (const f of failed) console.log(`  - [${f.group}] ${f.name}  ${f.detail}`); }
}
process.exit(failed.length === 0 ? 0 : 1);
