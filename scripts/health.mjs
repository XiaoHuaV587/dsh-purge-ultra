#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/health.mjs");
/**
 * purge-ultra 健康检查（只读，不改任何文件）
 *
 *   node scripts/health.mjs
 *
 * 输出四块：
 *   1. 安装位置：插件目录、profile 里的 link 指向、是否一致
 *   2. 宿主补丁：宿主包目录、93 条补丁的 applied/already/skipped/na/missing
 *   3. 预设注册：redteam 的 declare 文件，broken 原文
 *   4. 缺失行定位：broken 里点名的包，在 profile 和宿主两面分别查存在性
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import os from "node:os";
import { createRequire } from "node:module";

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
/** @param {...unknown} a */
const log = (...a) => console.log(...a);
/** @param {string} s */
const H = (s) => log("\n== " + s + " ==");

function home() {
  if (process.env.DSH_HOME && fs.existsSync(process.env.DSH_HOME)) return process.env.DSH_HOME;
  for (const c of [path.join(os.homedir(), ".dsh"), path.join(os.homedir(), "AppData", "Roaming", ".dsh")]) {
    if (fs.existsSync(c)) return c;
  }
  return path.join(os.homedir(), ".dsh");
}

const HOME = home();
/* 允许显式指定宿主，否则 findAiBase 可能命中旧的解包备份（例如 dsh-backup 下的 asar-extract），
   报出来的“文件缺失”全是假的。--ai-base 优先，其次 DSH_AI_BASE / DSH_BASE。 */
const aiBaseArg = (() => {
  const i = process.argv.indexOf("--ai-base");
  const v = i >= 0 ? process.argv[i + 1] : "";
  return String(v || process.env.DSH_AI_BASE || process.env.DSH_BASE || "").trim();
})();
if (aiBaseArg) process.env.DSH_BASE = aiBaseArg;

// ── 1. 安装位置 ────────────────────────────────────────────────────────
H("安装位置");
log("DSH_HOME  " + HOME);
const profilesRoot = path.join(HOME, "profiles");
/** @type {string[]} */
let profiles = [];
try { profiles = fs.readdirSync(profilesRoot, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch {}
for (const name of profiles) {
  const pj = path.join(profilesRoot, name, "package.json");
  if (!fs.existsSync(pj)) continue;
  let j; try { j = JSON.parse(fs.readFileSync(pj, "utf8")); } catch { continue; }
  const dep = j.dependencies?.["dsh-purge-ultra"] || "(未安装)";
  const inBundles = (j.dsh?.profile?.bundles || []).includes("dsh-purge-ultra");
  log(`  ${name.padEnd(10)} link=${dep}${inBundles ? "" : "  bundles 里没有！"}`);
}

// ── 2. 宿主补丁 ────────────────────────────────────────────────────────
H("宿主补丁");
let core = null;
try {
  core = /** @type {{findAiBase?: () => string | null, patchStatus: (base: string) => Promise<Record<string, string>>}} */ (await import(pathToFileURL(path.join(HERE, "lib", "core.js")).href));
} catch (e) { log("  core.js 加载失败: " + /** @type {string} */ ((/** @type {{message?: unknown}} */ (e)).message)); }
const pluginDir = path.join(HOME, "plugins", "dsh-purge-ultra");
const installed = fs.existsSync(pluginDir);
log("  插件目录 " + pluginDir + (installed ? "" : "  (不存在)"));

let aiBase = null;
if (core) {
  aiBase = aiBaseArg || core.findAiBase?.() || null;
  if (!aiBase) {
    for (const r of /** @type {string[]} */ ([process.env.ProgramFiles, process.env.LOCALAPPDATA, "C:\\", "D:\\", "E:\\"].filter(Boolean))) {
      for (const n of ["DSH", "dsh"]) {
        const c = path.join(r, n, "resources", "app", "dsh", "node_modules", "@deepseek-ai");
        if (fs.existsSync(path.join(c, "dsh-agent-instructions", "lib", "index.js"))) { aiBase = c; break; }
      }
    }
  }
}
log("  宿主包目录 " + (aiBase || "没找到（桌面端加 --ai-base 或用 DSH_AI_BASE）"));
if (core && aiBase) {
  /* 口径必须与面板/审计一致：直接用 core.patchStatus。
     旧实现自己按 p.replacements 猜，字段名一漂就报出 41 个"文件缺失"，全是假数。 */
  try {
    const st = await core.patchStatus(aiBase);
    /** @type {Record<string, number>} */
    const counts = {};
    for (const v of Object.values(st || {})) counts[v] = (counts[v] || 0) + 1;
    const order = ["applied", "already", "partial", "pending", "skipped", "na", "unmatched", "missing_file", "pattern_not_found"];
    const parts = order.filter((k) => counts[k]).map((k) => `${k} ${counts[k]}`);
    log(`  补丁 ${parts.join(" / ") || "没有结果"}`);
  } catch (e) {
    log("  补丁状态读取失败: " + (e && (/** @type {{message?: unknown}} */ (e)).message ? (/** @type {{message?: unknown}} */ (e)).message : e));
  }
}

// ── 3. 预设注册 ────────────────────────────────────────────────────────
H("预设注册");
/** @type {[string, string][]} */
const declares = [
  ["redteam", path.join(HOME, "redteam", "preset-declare.json")],
];
for (const [id, fp] of declares) {
  if (!fs.existsSync(fp)) { log(`  ${id.padEnd(13)} 没有 declare 文件（插件没跑到注册那一步）`); continue; }
  let j; try { j = JSON.parse(fs.readFileSync(fp, "utf8")); } catch { log(`  ${id}: 解析失败`); continue; }
  log(`  ${id.padEnd(13)} phase=${j.phase} ok=${j.ok} try=${j.tries ?? "-"}`);
  if (j.broken) log(`      broken: ${j.broken}`);
  if (j.error) log(`      error : ${j.error}`);
}

// ── 4. 缺失行定位 ──────────────────────────────────────────────────────
H("缺失行定位");
const rtFile = path.join(HOME, "redteam", "preset-declare.json");
if (fs.existsSync(rtFile)) {
  let j; try { j = JSON.parse(fs.readFileSync(rtFile, "utf8")); } catch {}
  const broken = j?.broken || "";
  const m = /^(\S+)\s*\(([^)]+)\)/.exec(broken);
  if (m) {
    /** @type {string} */
    const pkg = m[2];
    log("  点名包 " + pkg);
    /** @type {[string, string][]} */
    const bases = [];
    for (const name of profiles) {
      const pj = path.join(profilesRoot, name, "package.json");
      if (fs.existsSync(pj)) bases.push([name, pj]);
    }
    if (aiBase) bases.push(["host", path.join(aiBase, "dsh-session", "package.json")]);
    for (const [label, base] of bases) {
      try { createRequire(base).resolve(pkg); log(`    ${label.padEnd(10)} ✓ 能解析`); }
      catch (e) { log(`    ${label.padEnd(10)} ✗ ${/** @type {{code?: unknown, message?: unknown}} */ (e).code || (/** @type {{message?: unknown}} */ (e)).message}`); }
    }
  } else if (!broken) {
    log("  broken 为空，注册正常");
  }
}

// ── 结论 ───────────────────────────────────────────────────────────────
H("怎么读这份输出");
log("  1. profile 那几行：link 指向的目录要和插件目录一致，bundles 里要有 purge-ultra");
log("  2. 宿主补丁：na 大是正常的（桌面解包布局少文件），只要 failed 为 0");
log("  3. 预设注册：phase 应为 registered；registered-broken 才需要看 broken");
log("  4. 缺失行定位：看 ✗ 出现在哪一层，那就是该补的包");
