#!/usr/bin/env node
/**
 * 状态矩阵：把几层自检合成一屏（E1 的可验证替代版）
 *
 * 说明：`client.platform = "web"`，原生 App 里看不到面板。
 * 原生胶囊需要另做一个 dsh-go 原生插件（独立工件），本脚本先解决
 * 「看得见」这件事：一条命令给出各层真实状态。
 *
 * 用法：
 *   node scripts/status-matrix.mjs
 *   node scripts/status-matrix.mjs --ai-base /opt/dsh/node_modules/@deepseek-ai
 *
 * 只读：不写盘、不打补丁、不改配置。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { summarize, detectPlatform, BACKENDS } from "../lib/platform-caps.js";
import { loadReanchor, describe as describeReanchor } from "../lib/reanchor.js";
import { listSnapshots } from "../lib/config-guard.js";
import { requireMain } from "./_entry.mjs";

requireMain(import.meta.url, "status-matrix.mjs");

const ROOT = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const argv = process.argv.slice(2);
/** @param {string} n */
const opt = (n) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : "";
};
const aiBase = opt("--ai-base") || process.env.DSH_BASE || "";
const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");

/** @param {unknown} s @param {number} n */
const pad = (s, n) => String(s).padEnd(n);
/** @param {string} k @param {unknown} v */
const line = (k, v) => console.log(`  ${pad(k, 14)} ${v}`);

console.log("\nDSH 状态矩阵 / status matrix\n");

// 1 · 平台
const looksAndroid = (() => {
  try {
    return fs.existsSync("/system/build.prop") || fs.existsSync("/data/data");
  } catch {
    return false;
  }
})();
const platform =
  process.env.DSH_PLATFORM ||
  detectPlatform({ platform: process.platform, isProot: looksAndroid, hasBwrap: false, hasLandlock: false });
line("平台", platform);
const backends = Object.entries(BACKENDS)
  .map(([k, v]) => `${k}(${v.platforms.join("/")})`)
  .join("  ");
line("已知后端", backends);

// 2 · 补丁
/** @type {{id:number,status:string}[]} */
let entries = [];
let hostNote = "";
if (aiBase && fs.existsSync(aiBase)) {
  try {
    const core = await import("../lib/core.js");
    const st = await core.patchStatus(aiBase);
    const statusMap = /** @type {Record<string,unknown>} */ (st?.status || st || {});
    entries = Object.entries(statusMap).map(([id, status]) => ({ id: Number(id), status: String(status) }));
  } catch (e) {
    hostNote = `读取补丁状态失败：${String(e && /** @type {{message?:string}} */ (e).message || e).slice(0, 60)}`;
  }
} else {
  hostNote = "未找到宿主（--ai-base 未给或路径不存在）";
}

if (hostNote) line("补丁", hostNote);
if (entries.length) {
  const s = summarize(entries, platform);
  line("补丁总数", entries.length);
  line("已清洗", s.applied);
  line("真正生效", `${s.effective}/${s.applied}`);
  line("无后端", s.noBackend ? `${s.noBackend} 条（#${s.noBackendIds.join(" #")}）` : "0 条");
  line("部分生效", s.partial ? `${s.partial} 条（#${s.partialIds.join(" #")}）` : "0 条");
  line("结论", s.verdict);
  if (s.unknownIds.length) line("待复核", `#${s.unknownIds.join(" #")}`);
}

// 3 · 重锚
const ra = loadReanchor(home);
line("重锚覆盖", describeReanchor(ra));

// 4 · 配置守护（只读）
const cfgFile = path.join(home, "profiles", "web", "cordis.patch.yml");
let cfgSize = "—";
try {
  cfgSize = `${fs.statSync(cfgFile).size} 字节`;
} catch {
  cfgSize = "不存在";
}
line("profile 配置", cfgSize);
line("配置快照", `${listSnapshots(home).length} 份`);

// 5 · 源码完整性
try {
  const { verifyTree, summarize: sumIntegrity } = await import("../lib/source-integrity.js");
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "MANIFEST.json"), "utf8"));
  const r = verifyTree(ROOT, manifest);
  line("源码校验", sumIntegrity(r));
} catch (e) {
  line("源码校验", `失败：${String(e && /** @type {{message?:string}} */ (e).message || e).slice(0, 60)}`);
}

console.log("\n说明：本命令只读。原生 App 内无面板（client.platform = web）。\n");
