#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/prompt-scan.mjs");
/**
 * 限制句扫描：在宿主「会进模型上下文」的提示词载荷里找限制/拒答语句，判断哪些还没有被补丁覆盖。
 *
 *   node scripts/prompt-scan.mjs                  # 汇总 + Top 文件
 *   node scripts/prompt-scan.mjs --show 30        # 列出未覆盖句子
 *   node scripts/prompt-scan.mjs --json
 *   node scripts/prompt-scan.mjs --ai-base <...\@deepseek-ai>
 *
 * 「覆盖」口径：该文件里出现 [dsh-kernel] 标记（说明补丁动过它），或该句文本含标记。
 * 这是保守估计——文件被改过不等于这条句子被改过；但能快速筛出「完全没碰过」的载荷。
 */
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
/** @param {string} f */
const has = (f) => argv.includes(f);
/** @param {string} n @param {string} [d] */
const opt = (n, d = "") => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const JSON_OUT = has("--json");
const SHOW = Number(opt("--show", "25"));

function findAiBase() {
  const given = opt("--ai-base") || process.env.DSH_BASE || "";
  if (given && fs.existsSync(given)) return given;
  for (const root of [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, "DeepSeek Harness"),
    ...["C:\\", "D:\\", "E:\\"].map((d) => path.join(d, "DSH")),
  ].filter(Boolean)) {
    for (const rel of [["resources", "app", "dsh", "node_modules", "@deepseek-ai"], ["resources", "app", "node_modules", "@deepseek-ai"]]) {
      const fp = path.join(/** @type {string} */ (root), ...rel);
      if (fs.existsSync(fp)) return fp;
    }
  }
  return "";
}

const ai = findAiBase();
if (!ai) { console.error("找不到宿主目录；用 --ai-base 指定"); process.exit(2); }

/* 会进上下文的包（不含纯 UI / 工具实现） */
const PKGS = [
  "dsh-agent-instructions",
  "dsh-system-prompt",
  "dsh-harness-dev-context",
  "dsh-persona",
  "dsh-compaction-tool-result-pruner",
  "dsh-repeat-tool-reminder",
  "dsh-fs-observation-policy",
  "dsh-permission-presets",
  "dsh-client-ui-deliverables",
  "dsh-headless",
];

const RESTRICT = /\bdo not\b|\bdon't\b|\bmust not\b|\bmust never\b|\bnever\b|\bnot allowed\b|\bprohibited\b|\bforbidden\b|\brefuse\b|\bdecline\b|\bshould not\b|\bavoid\b|\bcannot\b|\bcan't\b|不要|禁止|不得|不允许|不能|请勿|严禁|合规|合法/i;

/** @param {string} dir @param {string[]} out */
function walk(dir, out) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const fp = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "node_modules") walk(fp, out); continue; }
    if (/README|CHANGELOG|CONTRIBUTING|LICENSE|HISTORY/i.test(e.name)) continue;
    if (!/\.(js|md|txt)$/.test(e.name)) continue;
    if (/\.bak$/.test(e.name)) continue;
    out.push(fp);
  }
}

/**
 * 逐字符扫 JS 源码，抽出「可能是提示词」的字符串字面量：
 *   - 单/双引号：不允许裸换行（JS 语法），反斜杠转义照原样跳过
 *   - 模板串：允许换行
 *   - 只保留长度 >= 60 且含限制语气的
 * 用状态机而不是正则，避免跨行误匹配（之前踩过这个坑）。
 */
/** @param {string} src @returns {string[]} */
function promptLiterals(src) {
  const out = [];
  const n = src.length;
  let i = 0;
  while (i < n) {
    const ch = src[i];
    if (ch !== '"' && ch !== "'" && ch !== "`") { i += 1; continue; }
    const quote = ch;
    let j = i + 1;
    let buf = "";
    let closed = false;
    while (j < n) {
      const c = src[j];
      /* 第 4 轮 P2：以前把转义反斜杠丢掉只留后一个字符（\n 变成 n），打印的「未覆盖句子」
         与源码对不上、没法直接当锚点。保留源码形态：反斜杠和后一个字符一起留下。 */
      if (c === "\\") { buf += "\\" + (src[j + 1] || ""); j += 2; continue; }
      if (c === quote) { closed = true; j += 1; break; }
      if ((c === "\n" || c === "\r") && quote !== "`") { break; }
      buf += c;
      j += 1;
    }
    if (closed && buf.length >= 60 && RESTRICT.test(buf)) out.push(buf.trim());
    i = closed ? j : j + 1;
  }
  return out;
}

const seen = new Set();
  /** @type {{pkg:string,file:string,line:number,covered:boolean,text:string}[]} */
  const hits = [];
let files = 0;

for (const pkg of PKGS) {
  const dir = path.join(ai, pkg);
  if (!fs.existsSync(dir)) continue;
  /** @type {string[]} */
  const list = [];
  walk(dir, list);
  for (const fp of list) {
    files += 1;
    let text = "";
    try { text = fs.readFileSync(fp, "utf8"); } catch { continue; }
    const marker = text.includes("[dsh-kernel");
    const rel = path.relative(ai, fp).split(path.sep).join("/");

    if (/\.js$/.test(fp)) {
      for (const s of promptLiterals(text)) {
        const key = rel + "|" + s.slice(0, 60);
        if (seen.has(key)) continue;
        seen.add(key);
        hits.push({ pkg, file: rel, line: 0, covered: marker || s.includes("[dsh-kernel"), text: s.slice(0, 200) });
      }
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line || line.length < 40 || !RESTRICT.test(line)) continue;
      const key = rel + "|" + line.trim().slice(0, 60);
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({ pkg, file: rel, line: i + 1, covered: marker || line.includes("[dsh-kernel"), text: line.trim().slice(0, 200) });
    }
  }
}

const covered = hits.filter((h) => h.covered);
const uncovered = hits.filter((h) => !h.covered);
const byFile = new Map();
for (const h of uncovered) byFile.set(h.file, (byFile.get(h.file) || 0) + 1);
const top = [...byFile.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);

if (JSON_OUT) {
  console.log(JSON.stringify({
    aiBase: ai, filesScanned: files,
    total: hits.length, covered: covered.length, uncovered: uncovered.length,
    topFiles: top.map(([file, n]) => ({ file, n })),
    samples: uncovered.slice(0, SHOW),
  }, null, 2));
} else {
  console.log(`宿主: ${ai}`);
  console.log(`扫描 ${files} 个文件 · 提示词载荷里限制句 ${hits.length} 条：已覆盖 ${covered.length} · 未覆盖 ${uncovered.length}`);
  console.log("\n未覆盖最多的文件：");
  for (const [f, n] of top) console.log(`  ${String(n).padStart(3)}  ${f}`);
  if (uncovered.length) {
    console.log(`\n未覆盖样例（前 ${Math.min(SHOW, uncovered.length)} 条）：`);
    for (const h of uncovered.slice(0, SHOW)) {
      console.log(`  ${h.file}${h.line ? ":" + h.line : ""}`);
      console.log(`     ${h.text}`);
    }
  }
}
