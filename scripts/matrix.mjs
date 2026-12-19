#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/matrix.mjs");
/**
 * 多版本预检：下载某个 DSH 版本的「补丁目标涉及包」，在本地跑一遍审计。
 *
 *   node scripts/matrix.mjs --version 0.2.2-rc.5
 *   node scripts/matrix.mjs --version 0.2.2-rc.1 --json
 *   node scripts/matrix.mjs --versions 0.2.1-rc.5,0.2.2-rc.1,0.2.2-rc.5
 *
 * 说明：只下补丁真正会改到的包（约 40 个），桌面端专属目标（<install>/lib/main.js 等）
 * 在纯 npm 组装树里不存在，会显示 na/skipped，报告里会单独标注。
 */
import fs from "node:fs";
import { copyTreeSync } from "../lib/fs-copy.js";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const CACHE = path.join(os.tmpdir(), "purge-ultra-matrix-cache");
const REG = "https://registry.npmjs.org";

const args = process.argv.slice(2);
/** @param {string} name @param {string} [fallback] */
const opt = (name, fallback = "") => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const VERSIONS = (opt("--versions") || opt("--version") || "").split(",").map((s) => s.trim()).filter(Boolean);
const JSON_OUT = args.includes("--json");
const KEEP = args.includes("--keep");

if (!VERSIONS.length) {
  console.error("用法: node scripts/matrix.mjs --version 0.2.2-rc.5 [--json] [--keep]");
  process.exit(2);
}

const core = await import(pathToFileURL(path.join(ROOT, "lib", "core.js")).href);

/* 需要的包：从当前宿主的 targetFiles 里反推包名（版本无关） */
function findDesktopAiBase() {
  const env = process.env.DSH_BASE;
  if (env && fs.existsSync(env)) return env;
  const roots = /** @type {string[]} */ ([
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, "DeepSeek Harness"),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, "dsh"),
    ...["C:\\", "D:\\", "E:\\"].map((d) => path.join(d, "DSH")),
  ].filter(Boolean));
  for (const root of roots) {
    for (const rel of [["resources", "app", "dsh", "node_modules", "@deepseek-ai"], ["resources", "app", "node_modules", "@deepseek-ai"]]) {
      const fp = path.join(root, ...rel);
      if (fs.existsSync(fp)) return fp;
    }
  }
  return "";
}

function neededPackages() {
  /** @type {string[]} */
  const bases = [];
  const argBase = opt("--ai-base", "");
  if (argBase && fs.existsSync(argBase)) bases.push(argBase);
  const env = process.env.DSH_BASE;
  if (env && fs.existsSync(env)) bases.push(env);
  try {
    const found = core.findAiBase ? core.findAiBase() : null;
    if (found && fs.existsSync(found)) bases.push(found);
  } catch { /* ignore */ }
  const desktop = findDesktopAiBase();
  if (desktop) bases.push(desktop);
  const names = new Set();
  for (const base of bases) {
    const before = names.size;
    let files = {};
    try { files = core.targetFiles(base) || {}; } catch { continue; }
    for (const v of Object.values(files)) {
      for (const fp of Array.isArray(v) ? v : [v]) {
        const m = String(fp).match(/@deepseek-ai[\\/]([^\\/]+)[\\/]/);
        if (m) names.add(m[1]);
      }
    }
    if (names.size >= before + 10) break; /* 找到像样的宿主就不再往下试 */
  }
  return names;
}

/** @typedef {{versions?: Record<string, {dist: {tarball: string}, dependencies?: Record<string, string>}>, dependencies?: Record<string, string>}} RegistryDocument */
/** @param {string} pkg @returns {Promise<RegistryDocument>} */
async function registryJson(pkg) {
  const url = `${REG}/${pkg.replace("/", "%2F")}`;
  const res = await fetch(url, { headers: { accept: "application/vnd.npm.install-v1+json, application/json" } });
  if (!res.ok) throw new Error(`${pkg}: HTTP ${res.status}`);
  return /** @type {RegistryDocument} */ (await res.json());
}

/** @param {string} pkg @param {string} version */
async function downloadTarball(pkg, version) {
  const safe = pkg.replace("@", "").replace("/", "-");
  const dir = path.join(CACHE, `${safe}-${version}`);
  const marker = path.join(dir, ".ok");
  if (fs.existsSync(marker)) return dir;
  const meta = await registryJson(pkg);
  const v = meta.versions && meta.versions[version];
  if (!v) throw new Error(`${pkg}@${version} 不存在`);
  const tgz = path.join(CACHE, `${safe}-${version}.tgz`);
  fs.mkdirSync(CACHE, { recursive: true });
  const res = await fetch(v.dist.tarball);
  if (!res.ok) throw new Error(`${pkg}@${version} 下载失败 HTTP ${res.status}`);
  fs.writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-xzf", tgz, "-C", dir], { stdio: "ignore" });
  const inner = path.join(dir, "package");
  if (fs.existsSync(inner)) {
    for (const name of fs.readdirSync(inner)) fs.renameSync(path.join(inner, name), path.join(dir, name));
    fs.rmdirSync(inner);
  }
  fs.writeFileSync(marker, "ok");
  try { fs.unlinkSync(tgz); } catch { /* ignore */ }
  return dir;
}

/** @param {string} _name @param {string} version */
function hostVersionOf(_name, version) { return version; }

/** @param {string} version @param {Set<string>} needed */
async function prepareHost(version, needed) {
  const meta = await registryJson("@deepseek-ai/dsh");
  const vmeta = meta.versions && meta.versions[version];
  if (!vmeta) throw new Error(`@deepseek-ai/dsh@${version} 不存在`);
  const deps = vmeta.dependencies || {};
  const aiBase = path.join(CACHE, `assemble-${version}`, "dsh", "node_modules", "@deepseek-ai");
  fs.mkdirSync(aiBase, { recursive: true });
  const got = [];
  const missing = [];
  for (const name of needed) {
    /* DSH 所有 @deepseek-ai/dsh-* 共用同一个版本号：优先按宿主版本取，取不到再用 dsh 的依赖表。 */
    const ver = hostVersionOf(name, version) || deps[`@deepseek-ai/${name}`] || deps[name];
    if (!ver) { missing.push(name); continue; }
    try {
      const dir = await downloadTarball(`@deepseek-ai/${name}`, String(ver).replace(/^[\^~]/, ""));
      const dst = path.join(aiBase, name);
      fs.rmSync(dst, { recursive: true, force: true });
      copyTreeSync(dir, dst);
      got.push(`${name}@${ver}`);
    } catch (e) {
      missing.push(`${name}(${(/** @type {Error} */ (e)).message})`);
    }
  }
  return { aiBase, got, missing, hostVersion: version };
}

/** @param {Array<{status?: string, retiredIn?: unknown}|null|undefined>} report */
function summarize(report) {
  /** @type {Record<string, number>} */
  const out = { total: 0, applied: 0, skipped: 0, na: 0, missing_file: 0, retired: 0, pending: 0 };
  for (const row of report) {
    out.total += 1;
    const st = row && row.status ? row.status : "pending";
    out[st] = (out[st] || 0) + 1;
    if (st !== "applied" && row && row.retiredIn) out.retired += 1;
  }
  return out;
}

const needed = neededPackages();
if (!needed.size) {
  // 没有本机宿主可参考时，用包里写死的目标包清单兜底（从 patch 的 file 键推不出来，直接报错更诚实）
  console.error("!! 当前机器上没有可参照的宿主，无法推断需要的包；请先设 DSH_BASE 指向一个宿主再跑");
  process.exit(2);
}

/** @typedef {{version: string, error?: string, summary?: Record<string, number>, missingPackages?: string[], aiBase?: string}} MatrixResult */
/** @type {MatrixResult[]} */
const results = [];
for (const version of VERSIONS) {
  process.stderr.write(`\n=== ${version} ===\n`);
  try {
    const host = await prepareHost(version, needed);
    process.stderr.write(`包: 取到 ${host.got.length} / 缺 ${host.missing.length}${host.missing.length ? "（" + host.missing.slice(0, 4).join(", ") + "…）" : ""}\n`);
    const statusMap = await core.patchStatus(host.aiBase);
    const report = await core.auditPatches(host.aiBase);
    const summary = summarize(report);
    results.push({ version, summary, missingPackages: host.missing, aiBase: host.aiBase });
    process.stderr.write(`结果: applied ${summary.applied}/${summary.total} · skipped ${summary.skipped} · na ${summary.na} · missing_file ${summary.missing_file}\n`);
  } catch (e) {
    results.push({ version, error: String((e && /** @type {{message?: unknown}} */ (e).message) || e) });
    process.stderr.write(`失败: ${/** @type {Error} */ (e).message}\n`);
  }
}

if (JSON_OUT) {
  console.log(JSON.stringify(results, null, 2));
} else {
  console.log("\n版本           可打(pending)  打不上(skipped)  无对应(na+missing)  已落地");
  for (const r of results) {
    if (r.error) { console.log(`${r.version.padEnd(15)}  —  ${r.error}`); continue; }
    const s = /** @type {Record<string, number>} */ (r.summary);
    const noTarget = (s.na || 0) + (s.missing_file || 0);
    console.log(`${r.version.padEnd(15)}  ${String(s.pending || 0).padStart(6)}        ${String(s.skipped || 0).padStart(6)}          ${String(noTarget).padStart(6)}            ${String(s.applied || 0)}`);
  }
  console.log("\n提示：纯 npm 组装树里没有 <install>/lib/main.js、app.asar 等桌面端目标，");
  console.log("      desktop-shell 相关补丁会显示 na/skipped —— 这是预期，不代表桌面端装上也一样。");
}

if (!KEEP && results.length) {
  for (const r of results) {
    if (!r.aiBase) continue;
    try { fs.rmSync(path.dirname(path.dirname(path.dirname(r.aiBase))), { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
