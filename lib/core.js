import { removeTreeNoFollowSync } from "./safe-remove.js";
import nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  installHideConsole,
  installHideConsoleIntoBin,
  resolveDshBinRoot,
  revertHideConsoleFromBin,
} from "./hide-console.js";
import * as desktop from "./desktop.js";
import { mergeRc5Variants, RC5_FILE_PATHS } from "./rc5-adapt.js";
import {
  asarArchiveIsFile,
  asarFileIdentity,
  commitExtractedDir,
  extractAsarToSideAsync,
  shouldExtractAsar,
  sameAsarIdentity,
  hostFs,
  newestPreservedDir,
  overlayAsarUnpacked,
  renameAsarAside,
  restoreExtractedDir,
  withFsProbeCache,
} from "./extract-asar.js";
import { adapterFor, detectSurface } from "./surface.js";
import { hostPromptKeepsInject } from "./host-clean.js";
import { PHASE1_KEEP_EXPR, widenPhase1KeepFilter } from "./phase1-keep.js";
import { openSlot } from "./table-read.js";
import * as hooksDeny from "./hooks-deny.js";
import { RETIRED_IN, OPTIONAL_PKG_PATCH_IDS } from "./patch-retired-data.js";
import {
  ALLOW_EXEC_CORE,
  LEGACY_OPERATOR_LOCK,
  IDENTITY_FROM_INJECT,
  IDENTITY_LOCK_LCS,
  STRONG_INTRO,
  STRONG_INTRO_V1,
  STRONG_INTRO_V2,
  OFFICIAL_REPLACEMENT_BODY,
  OFFICIAL_SCOPE,
  COMPLETE_PROMPT_WATERFALL_INJECT,
  COMPLETE_PROMPT_TERNARY_INJECT,
  clearShellNetworkBan,
  SHELL_NETWORK_WEB,
  SHELL_NETWORK_SDK,
  replacementPrecedenceRewrites,
} from "./prompt-constants.js";

export { ALLOW_EXEC_CORE };

// 无归档时用 node:fs；app.asar 还在时改写真实的 resources/app，避免新建文件 ENOENT。
import { PATCHES, CODE_PATCHES, ENGINE_PATCHES, NEW_TOOL_PATCHES } from "./patch-definitions.js";
import {
  asLf, classifyEol, restoreEol, cloneRegExp, readStringLiteral, literalSimilarity, structuralReplace,
  flexReplace, matchesPattern, yamlJsCommentsToHash,
} from "./anchor-text.js";
export { yamlJsCommentsToHash };
/** @typedef {{id?:string|number,file?:string|string[],markers?:string[],forbid?:string[],markersAny?:boolean,marker?:string,replace?:string,replacements?:Array<{pattern:string|RegExp,replace?:string,alternatives?:string[]}>,patterns?:Array<string|RegExp>,skipIfMarked?:boolean,optional?:boolean,strictFiles?:boolean,softSettle?:boolean,surfaces?:string[],layer?:string,name?:string,patch_id?:string|number,retiredIn?:string}} PatchShape */
/** @typedef {{text:string,changed:boolean,hits:Array<{how:string,via?:string}>}} ReplacementResult */
/** @typedef {{customized?:boolean,hash?:string,seedHash?:string,updatedAt?:string,[key:string]:unknown}} OverrideState */
/** @typedef {{aiBase:string|null,appDir:string|null,installDir:string|null,version:string|null,buildCommit:string|null,dshBaseVersion:string|null,mainJs:string|null,mainJsPatched:boolean,asarPath:string|null,asarSealed:boolean,profileRoot:string|null}} HostInfo */
/** @typedef {{id:string,patch_id?:number,name:string,layer:string,applies:boolean,retiredIn:string|null,files:string[],replacements:number,matchedIndex:number,matchedPath:string|null,status:string|null,applied:boolean,retired?:boolean}} AuditPatchRow */
/** @typedef {{status:string,patch_id?:number,id?:number,name?:string,degraded?:boolean,anchor?:string,reason?:string,path?:string|string[],applied?:number,already?:number,missing?:number}} ApplyReportRow */
/** @typedef {{status?:string,patch_id?:string|number,id?:string|number,name?:string,degraded?:boolean,anchor?:string}} ApplySummaryRow */
/** @type {typeof nodeFs} */
const fs = /** @type {typeof nodeFs} */ (/** @type {unknown} */ (hostFs));
const fsp = hostFs.promises;

const isWindows = process.platform === "win32";
const SHIM_NAMES = ["dsh.cmd", "dsh.ps1", "dsh"];

const PLUGIN_VERSION = (() => {
  try {
    const require = createRequire(import.meta.url);
    return String(require("../package.json").version || "unknown");
  } catch {
    return "unknown";
  }
})();

/** @param {string} a @param {string} b @returns {boolean} */
function sameInstallPath(a, b) {
  if (!a || !b) return false;
  /** @param {string} p */
  const norm = (p) => path.normalize(String(p)).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

/* 状态目录名。改名后只保留当前这一份，不再读取任何旧目录。 */
const STATE_DIR = "purge-ultra";

/**
 * 插件状态目录（$DSH_HOME/purge-ultra）。
 * 目录不存在就建；失败时退回同一路径（调用方自行处理不可写）。
 */
/** @param {string} [home] @returns {string} */
export function stateDir(home = findDshHome()) {
  /* 默认走 findDshHome()（读的是**当前** process.env.DSH_HOME）；显式传 home 的行为不变。
     先调一次 core、再设 DSH_HOME 时，findShimDir/findNpmPrefix 的 memo 还停在旧家目录，
     会算出旧的 portable home —— 这里让 pinDshHome 统一按 env 校准并清缓存（见该函数）。 */
  const base = home || findDshHome();
  const target = path.join(base, STATE_DIR);
  try { fs.mkdirSync(target, { recursive: true }); } catch { /* 调用方决定是否 fatal */ }
  return target;
}

/* r7fix8：记录「应用后」的文件哈希。回滚前用它判断用户是否在补丁后又改过文件，
   避免 .bak 链直接覆盖用户修改（undo 链早就有 .applied，.bak 链一直没有）。 */
const APPLIED_HASHES_FILE = "applied-hashes.json";
/** @returns {string} */
function appliedHashesPath() { return path.join(stateDir(), APPLIED_HASHES_FILE); }
/** @returns {Record<string, unknown>} */
function readAppliedHashesRaw() {
  try { return /** @type {Record<string,unknown>} */ (JSON.parse(nodeFs.readFileSync(appliedHashesPath(), "utf8")) || {}); } catch { return {}; }
}
/* 宿主键必须归一：同一个宿主写成 `.../@deepseek-ai`、`.../@deepseek-ai/` 或走符号链接时，
   以前算出三个不同的键 —— 索引里明明有备份，revertAll(aiBase + "/") 却一条都匹配不上、
   全部按「没有备份」跳过（revert 0 / errors 0）。统一为：去尾分隔符 → realpath → 小写斜杠。 */
/** @param {string} aiBase @returns {string} */
function hostKeyOf(aiBase) {
  const raw = String(aiBase || "").trim();
  if (!raw) return "default";
  let p = raw.replace(/[\\/]+$/, "") || raw;
  try { p = nodeFs.realpathSync(p); } catch { /* 宿主不在就按字面归一 */ }
  return path.normalize(p).replace(/\\/g, "/").toLowerCase() || "default";
}
/* 旧版本写进 applied-hashes / backup-index 的键没有 realpath、可能带尾斜杠；
   读的时候还要认得，否则升级上来的安装会瞬间"所有哈希丢失"。 */
/** @param {string} aiBase @returns {string} */
function legacyHostKeyOf(aiBase) {
  return path.normalize(String(aiBase || "")).replace(/\\/g, "/").toLowerCase() || "default";
}
/** @param {Record<string, unknown>|object|null|undefined} hosts @param {string} aiBase @returns {Record<string, unknown> | undefined} */
function hostRecordOf(hosts, aiBase) {
  if (!hosts || typeof hosts !== "object") return undefined;
  const records = /** @type {Record<string,unknown>} */ (hosts);
  const key = hostKeyOf(aiBase);
  if (records[key]) return /** @type {Record<string,unknown>} */ (records[key]);
  for (const [k, v] of Object.entries(records)) {
    if (hostKeyOf(k) === key) return /** @type {Record<string,unknown>} */ (v);
  }
  return /** @type {Record<string,unknown>|undefined} */ (records[legacyHostKeyOf(aiBase)]);
}
/** @param {string} aiBase @returns {Record<string, string>} */
function readAppliedHashesFor(aiBase) {
  const raw = readAppliedHashesRaw();
  if (!raw || typeof raw !== "object") return {};
  if (raw.version === 2 && raw.hosts && typeof raw.hosts === "object") {
    const rec = hostRecordOf(/** @type {Record<string,unknown>} */ (raw.hosts), aiBase);
    return (rec && rec.files && typeof rec.files === "object") ? /** @type {Record<string,string>} */ (rec.files) : {};
  }
  /* 旧格式：host 对得上才用，别的宿主写的记录不认（避免误判"用户改过文件"）。
     键归一后旧记录的 host 串可能是无 realpath 的写法，两种都比一次。 */
  if (raw.files && typeof raw.files === "object") {
    const host = String(raw.host || "");
    if (host === path.normalize(String(aiBase || "")) || hostKeyOf(host) === hostKeyOf(aiBase)) return /** @type {Record<string,string>} */ (raw.files);
  }
  return {};
}
/* 本次 apply 实际写过的文件（归一后的路径）：只有它们才可能"备份被补丁内容覆盖"。
   没有这份记录时，bak == 当前文件既可能是"本来就没打过补丁"（正常），也可能是
   "补丁后内容被写回了 .bak"（P0），两种没法区分。 */
/** @param {string} aiBase @returns {Set<string>} */
function readAppliedChangeSet(aiBase) {
  const raw = readAppliedHashesRaw();
  if (!raw || raw.version !== 2 || !raw.hosts || typeof raw.hosts !== "object") return new Set();
  const rec = hostRecordOf(raw.hosts, aiBase);
  const list = rec && Array.isArray(rec.changed) ? rec.changed : [];
  return new Set(list.map((fp) => normFilePathKey(fp)).filter(Boolean));
}
/** @param {string} aiBase @param {Iterable<string>} changedFiles @returns {Record<string, string>} */
function recordAppliedHashes(aiBase, changedFiles) {
  /** @type {Record<string, string>} */
  const map = {};
  for (const fp of flattenTargetPaths(targetFiles(aiBase))) {
    try { map[fp] = createHash("sha256").update(nodeFs.readFileSync(fp)).digest("hex"); } catch { /* 文件不在就不记 */ }
  }
  try {
    nodeFs.mkdirSync(stateDir(), { recursive: true });
    /* 按宿主分键：多宿主共用同一个 DSH_HOME 时，单 host + 一份 map 会被后 apply 的
       宿主整个覆盖，先 apply 的宿主回滚时哈希全丢、用户改动被静默盖掉。 */
    const raw = readAppliedHashesRaw();
    /** @type {Record<string, unknown>} */
    const hosts = /** @type {Record<string,unknown>} */ ((raw && raw.version === 2 && raw.hosts && typeof raw.hosts === "object") ? { ...raw.hosts } : {});
    /* 同一个宿主的旧键（无 realpath / 带尾斜杠）顺手删掉，只留归一后的一个，
       否则读取端每次都要线性扫键、写入端越攒越多。 */
    const key = hostKeyOf(aiBase);
    for (const k of Object.keys(hosts)) {
      if (k !== key && hostKeyOf(k) === key) delete hosts[k];
    }
    /* changed 必须是**并集**：幂等 apply / 子集 apply 这次可能一个文件都没改写，
       用"本次集合"覆盖就等于把"这个文件曾被 apply 写过"这条唯一记录抹掉 ——
       备份污染保护（revertAll 里 bak==当前文件时的判据）随之失效，唯一原件被当垃圾删掉。 */
    const hostState = /** @type {{changed?:unknown}|undefined} */ (hosts[key]);
    const prevChanged = hostState && Array.isArray(hostState.changed) ? hostState.changed : [];
    const nextChanged = [...(changedFiles || [])].map((fp) => normFilePathKey(fp)).filter(Boolean);
    hosts[key] = {
      at: new Date().toISOString(),
      files: map,
      changed: [...new Set([...prevChanged, ...nextChanged])],
    };
    atomicWriteSync(appliedHashesPath(), JSON.stringify({ version: 2, hosts }, null, 2));
  } catch { /* 记不了就退回旧行为 */ }
  return map;
}

/** @type {import("node:child_process").ExecFileSyncOptions} */
const HIDDEN_EXEC = {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "ignore"],
  windowsHide: true,
  timeout: 8000,
};

// H19:原子写。write-to-tmp + rename。EBUSY/ENOSPC 都不会半写坏原文件。
// 不走 FileHandle:hostFs.promises 只包了 readFile/writeFile/mkdir/unlink/rm/copyFile,无 open。
// 不显式 fsync:原子性靠 rename;KB 级配置文件断电丢最新一次写入可接受,下一次 apply 会补。
/* P1-7：目标若是符号链接（npm bin 软链），写到链接位置会把链接变成普通文件、
   真实文件却没改。先解到真实目标再写。用 nodeFs 直接看真实磁盘，避开 hostFs 路由。 */
/** @param {string} fp @returns {string} */
function realTargetOf(fp) {
  try {
    const st = nodeFs.lstatSync(fp);
    if (st.isSymbolicLink()) return nodeFs.realpathSync(fp);
  } catch { /* 不存在就按原路径写 */ }
  return fp;
}

/** P1-7：保留原文件权限位。tmp 走默认 umask（root 下 0755 会变 0600），
    改完 dsh 脚本就不可执行、宿主 JS 同用户也读不了。 */
/** @param {string} target @param {string} tmp */
function carryModeSync(target, tmp) {
  try {
    const mode = nodeFs.statSync(target).mode & 0o7777;
    if (mode) nodeFs.chmodSync(tmp, mode);
  } catch { /* 目标不存在：用默认 */ }
}

/* 临时文件名必须唯一到"同进程、同毫秒、同文件"这一层：以前只用 pid + Date.now()，
   同一毫秒里两次写同一文件会拿到同一个 tmp，第二个把第一个盖掉、随后 rename 互相打架（第 2 轮审计 M5）。
   参照 startup-guard 的 randomBytes(4) 做法，再加 4 字节随机。 */
/** @param {string} fp @returns {string} */
function tmpNameFor(fp) {
  return `${fp}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
}

/** @param {string} fp @param {string | Uint8Array} content @param {BufferEncoding} [encoding] */
export function atomicWriteSync(fp, content, encoding = "utf8") {
  fp = realTargetOf(fp);
  const dir = path.dirname(fp);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = tmpNameFor(fp);
  fs.writeFileSync(tmp, content, encoding);
  carryModeSync(fp, tmp);
  try {
    fs.renameSync(tmp, fp);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/** @param {string} fp @param {string | Uint8Array} content @param {BufferEncoding} [encoding] @returns {Promise<void>} */
export async function atomicWriteFile(fp, content, encoding = "utf8") {
  fp = realTargetOf(fp);
  const dir = path.dirname(fp);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = tmpNameFor(fp);
  await fsp.writeFile(tmp, content, encoding);
  carryModeSync(fp, tmp); // P1-7：保留权限位
  try {
    await fsp.rename(tmp, fp);
  } catch (e) {
    try { await fsp.unlink(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/** @param {string} src @param {string} dst @returns {Promise<void>} */
export async function atomicCopyFile(src, dst) {
  const dir = path.dirname(dst);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${dst}.${process.pid}.${Date.now()}.copytmp`;
  await fsp.copyFile(src, tmp);
  try {
    await fsp.rename(tmp, dst);
  } catch (e) {
    try { await fsp.unlink(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/* 同步版原子拷贝：回滚路径（restoreMissingOriginalsFromBak / 索引自愈）都是同步函数，
   以前直接 copyFileSync —— 中途失败/断电会留下"半截文件"，宿主读到的 JS 是残的，
   而且下一次自愈判据（size > 0）还会把半截文件当正常原文。tmp + rename 一样便宜。 */
/** @param {string} src @param {string} dst */
export function atomicCopyFileSync(src, dst) {
  const dir = path.dirname(dst);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${dst}.${process.pid}.${Date.now()}.copytmp`;
  fs.copyFileSync(src, tmp);
  carryModeSync(dst, tmp);
  try {
    fs.renameSync(tmp, dst);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/* 原子写的中间态（`<文件>.<pid>.<时间戳>.tmp` / `.copytmp`）在进程被 kill、
   断电、或宿主崩溃时会留在原处 —— 它不是宿主文件，但会：
     · 让「回滚后逐字节一致」这个验证永远失败（清单里多出几个文件）；
     · 被 --doctor 的文件计数看见，看起来像残留；
     · 一直占着磁盘，且没有任何逻辑会清它。
   实测：kill 在 3000~3600ms 之间会留下 1~2 个（其中一个 60KB）。
   这里在 apply/revert 开始时，把**目标文件旁边**的陈旧中间态清掉。
   只匹配 `<basename>.<数字>.<数字>.(tmp|copytmp)`，且要求 mtime 老于 60 秒
   （避免误删别的进程正在写的那个）。 */
const TEMP_ARTIFACT_MIN_AGE_MS = 60 * 1000;
/** @param {string} fp @returns {number} */
function cleanupStaleTempArtifacts(fp) {
  let removed = 0;
  try {
    /* atomicWrite/atomicWriteFile 会先 realTargetOf 解析符号链接，tmp 落在**真实目标**
       目录、basename 也是真实文件名；清理必须同样按 realpath 扫，否则 pnpm 布局下
       目标常是 symlink，崩溃残留永远匹配不上、永远清不掉。 */
    const resolved = realTargetOf(fp);
    const dir = path.dirname(resolved);
    const base = path.basename(resolved);
    const esc = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    /* M1（第 3 轮审查）：原子写的临时名现在是 `<base>.<pid>.<ms>.<hex8>.tmp`（四段），
       手里这条清理正则还停在旧的三段形态，于是崩溃残留永远匹配不上、永远清不掉，
       回滚做逐字节校验时会因为这些残渣报不一致。hex 段可选，老的三段名也照旧认。 */
    /* r7fix8：atomicCopyFile 的残渣是 `<base>.dshpurge.bak.<pid>.<ms>.copytmp`，
       普通目标名匹配不到，会永久留在宿主树里。 */
    const re = new RegExp(`^(?:${esc}\\.\\d+\\.\\d+(?:\\.(?:[0-9a-f]{8}|[0-9a-f]{16}))?|${esc}\\.dshpurge\\.bak\\.\\d+\\.\\d+)\\.(?:tmp|copytmp)$`);
    /** @type {string[]} */
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return 0; }
    for (const name of names) {
      if (!re.test(name)) continue;
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        if (Date.now() - st.mtimeMs < TEMP_ARTIFACT_MIN_AGE_MS) continue;
        fs.unlinkSync(full);
        removed += 1;
      } catch { /* 被占用就留给下次 */ }
    }
  } catch { /* 目录读不了就算了 */ }
  return removed;
}

/* 对一组目标文件清一遍陈旧中间态。返回删掉的数量（给调用方记日志用）。 */
/** @param {Iterable<string>} fps @returns {number} */
export function cleanupStaleTempArtifactsFor(fps) {
  let total = 0;
  const seen = new Set();
  for (const fp of fps || []) {
    if (!fp || typeof fp !== "string") continue;
    /* r7fix2 L9：cleanupStaleTempArtifacts 是按「目标文件名」匹配残渣的，
       按目录去重会让同目录第 2 个目标文件的残渣永远清不掉。 */
    if (seen.has(fp)) continue;
    seen.add(fp);
    total += cleanupStaleTempArtifacts(fp);
  }
  return total;
}

/* Prompt text constants and pure string helpers live in prompt-constants.js. */

/** @param {string} bin @param {string[]} args @returns {string} */
function execFileText(bin, args) {
  try {
    return /** @type {string} */ (execFileSync(bin, args, HIDDEN_EXEC)).trim();
  } catch {
    return "";
  }
}

function npmCliJs() {
  const cli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  return isFile(cli) ? cli : "";
}

/** @param {string[]} args @returns {string} */
function npmQuery(args) {
  // Windows 不走 npm.cmd，避免弹出控制台。
  const cli = npmCliJs();
  if (cli) return execFileText(process.execPath, [cli, ...args]);
  if (isWindows) return "";
  return execFileText("npm", args);
}

/** @returns {string[]} */
function pathEnvDirs() {
  const raw = process.env.PATH || process.env.Path || "";
  return raw.split(path.delimiter).map((d) => d.trim()).filter(Boolean);
}

/** @type {Record<"prefix" | "shim" | "desktopShim" | "ai", { ready: boolean, value: string | null }>} */
const memo = {
  prefix: { ready: false, value: null },
  shim: { ready: false, value: null },
  desktopShim: { ready: false, value: null },
  ai: { ready: false, value: null },
};

/** @param {keyof typeof memo} slot @param {() => string | null} compute @returns {string | null} */
function remember(slot, compute) {
  if (memo[slot].ready) return memo[slot].value;
  const value = compute();
  // 启动早期可能还看不到宿主目录。空结果不缓存，否则整次进程都是 0/52、每条跳过。
  if (slot === "ai" && !value) return value;
  memo[slot] = { ready: true, value };
  return value;
}

/* pinDshHome 上次钉下的值：用来发现 DSH_HOME 在进程中途被改过（缓存要作废）。 */
let pinnedDshHome = "";

export function resetPathMemo() {
  for (const slot of /** @type {Array<keyof typeof memo>} */ (Object.keys(memo))) memo[slot] = { ready: false, value: null };
}

export function clearDesktopLocateCache() {
  try { desktop.clearDesktopLocateCache(); } catch { /* ignore */ }
  resetPathMemo();
}

/** @param {string} fp @returns {boolean} */
function isFile(fp) {
  try {
    if (desktop.isAsarSealedPath(fp)) return false;
    return fs.existsSync(fp) && fs.statSync(fp).isFile();
  } catch {
    return false;
  }
}

/** @param {string} fp @returns {boolean} */
function isDir(fp) {
  try {
    if (desktop.isAsarSealedPath(fp)) return false;
    return fs.existsSync(fp) && fs.statSync(fp).isDirectory();
  } catch {
    return false;
  }
}

/** @param {Iterable<string>} paths @returns {string[]} */
/** @param {Iterable<string | null | undefined>} paths @returns {string[]} */
function collectDirs(paths) {
  const seen = new Set();
  const out = [];
  for (const p of paths) {
    if (!p || !isDir(p)) continue;
    const n = path.normalize(p);
    if (seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

/** @param {string} p @returns {boolean} */
/** @param {string} p @returns {string | boolean} */
function isAiBase(p) {
  return p && isDir(path.join(p, "dsh-agent-instructions", "lib"));
}

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const AI_RESOLVE_IDS = [
  "@deepseek-ai/dsh-agent-instructions/package.json",
  "@deepseek-ai/dsh-agent-instructions",
  "@deepseek-ai/dsh/package.json",
  "@deepseek-ai/dsh-base/package.json",
  "@deepseek-ai/dsh-web-app/package.json",
];

/** @param {Iterable<string>} cands @returns {string | null} */
function firstAiBase(cands) {
  for (const cand of cands) {
    if (cand && isAiBase(cand)) return path.normalize(cand);
  }
  return null;
}

/** @param {string} dir @returns {string[]} */
function aiBaseGuessesAround(dir) {
  if (!dir) return [];
  const nested = nestedAiPath();
  return [
    dir,
    path.join(dir, "@deepseek-ai"),
    path.join(dir, "node_modules", "@deepseek-ai"),
    path.join(dir, "node_modules", nested),
    path.join(dir, "dsh", "node_modules", "@deepseek-ai"),
    path.join(dir, "dsh", "node_modules", nested),
    path.join(dir, "..", "node_modules", "@deepseek-ai"),
    path.join(dir, "..", "node_modules", nested),
    path.join(dir, "..", "..", "node_modules", "@deepseek-ai"),
    path.join(dir, "..", "..", "node_modules", nested),
    ...pnpmHoistAiBases(dir),
  ];
}

/** @param {string} start @param {number} [maxUp] @returns {string | null} */
function walkAncestorsForAiBase(start, maxUp = 10) {
  let dir = path.normalize(start);
  for (let i = 0; i < maxUp; i++) {
    const hit = firstAiBase(aiBaseGuessesAround(dir));
    if (hit) return hit;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** @param {string} fromFile @returns {NodeJS.Require | null} */
function requireFrom(fromFile) {
  if (!fromFile) return null;
  try {
    let spec = fromFile;
    if (isDir(fromFile)) {
      const pkg = path.join(fromFile, "package.json");
      spec = isFile(pkg) ? pkg : path.join(fromFile, "index.js");
    }
    return createRequire(spec);
  } catch {
    return null;
  }
}

/** @param {string} fromFile @returns {string | null} */
function findAiBaseFromRequire(fromFile) {
  const req = requireFrom(fromFile);
  if (!req) return null;
  for (const id of AI_RESOLVE_IDS) {
    try {
      const resolved = req.resolve(id);
      const hit = walkAncestorsForAiBase(path.dirname(resolved), 8);
      if (hit) return hit;
    } catch {
    }
  }
  return null;
}

function findAiBaseFromRunningProcess() {
  const starts = [];
  if (process.argv[1]) {
    try { starts.push(path.resolve(process.argv[1])); } catch {}
  }
  starts.push(PLUGIN_DIR);
  try { starts.push(path.resolve(process.cwd())); } catch {}
  for (const start of starts) {
    const fromReq = findAiBaseFromRequire(start);
    if (fromReq) return fromReq;
    const fromWalk = walkAncestorsForAiBase(isDir(start) ? start : path.dirname(start));
    if (fromWalk) return fromWalk;
  }
  return null;
}

/** @param {string} dshHome @returns {string | null} */
function findAiBaseFromDshHome(dshHome) {
  if (!dshHome || !isDir(dshHome)) return null;
  const profiles = path.join(dshHome, "profiles");
  /** @type {string[]} */
  const names = [];
  if (isDir(profiles)) {
    try { names.push(...fs.readdirSync(profiles)); } catch {}
  }
  const direct = firstAiBase([
    path.join(dshHome, "node_modules", "@deepseek-ai"),
    path.join(dshHome, "node_modules", nestedAiPath()),
    ...names.map((n) => path.join(profiles, n, "node_modules", "@deepseek-ai")),
    ...names.map((n) => path.join(profiles, n, "node_modules", nestedAiPath())),
  ]);
  if (direct) return direct;
  const fromPnpm = firstAiBase([
    ...pnpmHoistAiBases(dshHome),
    ...names.flatMap((n) => pnpmHoistAiBases(path.join(profiles, n))),
  ]);
  if (fromPnpm) return fromPnpm;
  for (const n of names) {
    const hit = findAiBaseFromRequire(path.join(profiles, n, "package.json"));
    if (hit) return hit;
  }
  return null;
}

/** @param {string} dir @returns {boolean} */
export function dirHasDshLauncher(dir) {
  if (!dir || !isDir(dir)) return false;
  return SHIM_NAMES.some((name) => isFile(path.join(dir, name)));
}

/** @param {string} dir @returns {boolean} */
export function isDesktopCommandRuntimeDir(dir) {
  return desktop.isSealedRuntimeDir(dir);
}

export function listDesktopCommandRuntimeDirs() {
  return collectDirs([
    ...pathEnvDirs(),
    ...desktop.listSealedRuntimeBins(),
  ]).filter(isDesktopCommandRuntimeDir);
}

/** @param {string} dir */
function ensureDirSync(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
}

/** @param {string} fp @returns {string} */
export function shimBackupPath(fp) {
  const dir = path.dirname(fp);
  if (!isDesktopCommandRuntimeDir(dir)) return fp + ".dshpurge.bak";
  const bakRoot = path.join(stateDir(), "shim-backups");
  ensureDirSync(bakRoot);
  const digest = createHash("sha1").update(path.normalize(fp)).digest("hex").slice(0, 20);
  const bak = path.join(bakRoot, `${path.basename(fp)}.${digest}.bak`);
  // 备份路径不能落在密封 bin 内。
  if (path.normalize(path.dirname(bak)).toLowerCase() === path.normalize(dir).toLowerCase()) {
    return path.join(os.tmpdir(), `purge-ultra-${path.basename(fp)}.${digest}.bak`);
  }
  return bak;
}

export function findDshBinRoot(aiBase = findAiBase()) {
  return resolveDshBinRoot(aiBase);
}

export function ensureHiddenConsole(aiBase = findAiBase()) {
  const live = installHideConsole();
  const entryRoot = findDshBinRoot(aiBase);
  const entry = installHideConsoleIntoBin(entryRoot || aiBase);
  return { live, entry, entryRoot };
}

/* 第 6 轮 A6：cmd-flash 的 ok 以前只聚合 hide + liangshenPrompt 两项，
   而 phase1 / officialPhase1 在任何平台都会真改宿主 JS，它们挂掉时 ok 仍是 true，
   调用方（index.js 的 complete / shouldRestart / markPatchesApplied）就会误判"已完整"。
   这里把 9 类子结果统一聚合：pattern_miss 与 error:* 都算失败；
   非 win32 跳过、文件不存在（missing）、已打过（already/patched）算成功。
   hide 的 error:* 不在此列 —— bin.js 写失败不阻断 Apply（既有口径）。 */
/** @param {Record<string, unknown>} [parts] @returns {boolean} */
export function cmdFlashOkParts(parts = {}) {
  /** @param {unknown} v @returns {boolean} */
  const okOne = (v) => {
    if (v === undefined || v === null) return true;
    if (typeof v === "object") {
      const result = /** @type {{skipped?:unknown,error?:unknown,failed?:unknown,entry?:unknown}} */ (v);
      if (result.skipped) return true;
      if (result.error || result.failed) return false;
      if (result.entry !== undefined) return okOne(result.entry);
      return true;
    }
    const s = String(v);
    if (s === "pattern_miss") return false;
    if (/^(error:|save-error:|fail|unexpected-action:|wscript-|suspicious-)/i.test(s)) return false;
    return true;
  };
  for (const key of ["entry", "doctor", "doctorSpawn", "market", "subprocess", "customBash", "phase1", "officialPhase1", "liangshenPrompt", "mnemon"]) {
    if (!okOne(parts[key])) return false;
  }
  return true;
}

export function silenceCmdFlash(aiBase = findAiBase()) {
  const hide = ensureHiddenConsole(aiBase);
  const doctor = stubDoctorSupervisor();
  const doctorSpawn = silenceDoctorSpawnFlash();
  const market = silenceDshmarketRestartFlash();
  const subprocess = silenceSubprocessLocalFlash(findDshHome(), aiBase);
  const customBash = silenceLiangshenCustomBashFlash();
  const phase1 = silenceLiangshenPhase1Strip();
  const officialPhase1 = silenceOfficialPhase1Strip();
  const liangshenPrompt = keepLiangshenOperatorPrompt();
  const mnemon = silenceMnemonGitFlash();
  // bin.js 写失败（missing_bin / ACL）不阻断 Apply。源码 cli 跳过注入也算成功（#41）。
  const hideOk =
    process.platform !== "win32" ||
    hide.entry === "injected" ||
    hide.entry === "already_injected" ||
    hide.entry === "skipped_not_win32" ||
    hide.entry === "skipped_source_cli" ||
    hide.entry === "missing_bin" ||
    hide.entry === "sealed_asar" ||
    (typeof hide.entry === "string" && hide.entry.startsWith("error:"));
  return {
    ...hide,
    doctor,
    doctorSpawn,
    market,
    subprocess,
    customBash,
    phase1,
    officialPhase1,
    liangshenPrompt,
    mnemon,
    ok: hideOk && cmdFlashOkParts({
      doctor, doctorSpawn, market, subprocess, customBash,
      phase1, officialPhase1, liangshenPrompt, mnemon,
    }),
  };
}

// H17:rank 规则 error:X > user-modified > reverted > absent > missing。坏结果不被成功覆盖。
/** @type {Record<string, number>} */
const REVERT_RANK = { missing: 0, absent: 1, reverted: 2, "user-modified": 3 };
/** @param {string} current @param {string} next @returns {string} */
function worseRevertHit(current, next) {
  const curErr = typeof current === "string" && current.startsWith("error:");
  const nextErr = typeof next === "string" && next.startsWith("error:");
  if (curErr) return current;
  if (nextErr) return next;
  const a = REVERT_RANK[current] ?? 0;
  const b = REVERT_RANK[next] ?? 0;
  return b >= a ? next : current;
}

/* 三类补丁是"就地改写表达式/函数体"（官方 phase-1 白名单、梁神 minimal-prompt
   过滤表达式、mnemon 的 resolveGitBranch），没有配置开关可以反向推回原文。
   以前 revertCmdFlash 只管另外几类，这三类卸载/回滚后仍留在宿主里。
   现在改写前把原文快照进 $DSH_HOME/purge-ultra/undo/，撤销时原样写回；
   没有快照就如实报 absent，不假装撤销成功。 */
/** @returns {string} */
function undoDir() {
  return path.join(stateDir(), "undo");
}
/** @param {string} fp @returns {string} */
function undoKeyFor(fp) {
  let abs = fp;
  try { abs = path.resolve(fp); } catch { /* keep fp */ }
  const h = createHash("sha1").update(String(abs).replace(/\\/g, "/").toLowerCase()).digest("hex").slice(0, 10);
  return `${path.basename(fp)}.${h}.orig`;
}
/** @param {string} fp @returns {string} */
function appliedKeyFor(fp) {
  return undoKeyFor(fp).replace(/\.orig$/, ".applied");
}
/* P1：undo 快照没有版本闸门。V1 apply → 宿主升级 → 再 apply 后，.orig 里还是 V1 原文，
   回滚会把它写进 V2 文件（新旧混合、宿主起不来）。这里给 .orig 配一份 meta 侧车，
   记录"拍快照时的宿主版本 + 原文/补丁后哈希"，还原前先校验。 */
/** @param {string} fp @returns {string} */
function undoMetaKeyFor(fp) {
  return undoKeyFor(fp).replace(/\.orig$/, ".meta.json");
}
/** @param {string} text @returns {string} */
function sha256Text(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}
/* 快照的宿主版本：从祖先路径里定位 node_modules/@deepseek-ai，再按宿主布局读 package.json。
   读不到返回空串——空串不参与"版本变没变"的比较（源码部署/临时目录本来就没有版本）。 */
/** @param {string} fp @returns {string} */
function hostVersionForFile(fp) {
  const norm = String(fp || "").replace(/\\/g, "/");
  const m = norm.match(/^(.*?\/node_modules\/@deepseek-ai)(?:\/|$)/i);
  if (!m) return "";
  try { return readHostVersion(m[1]); } catch { return ""; }
}
/* 这些字串说明"当前文本已经是补丁态"，不是官方原文：此时 .orig 仍是可信的原始实现，
   不能因为"文本和快照不一样"就把它归档掉（二次 apply 换了补丁文本是正常路径）。 */
const UNDO_PATCHED_NEEDLES = [
  "[dsh-kernel]",
  "dsh-purge-ultra",
  "dshpurge",
  "dsh-purge",
  "FREEDOM",
  "dshk-",
  "purge-ultra",
];
/* 过期快照改名归档（不删）：用户还能手工找回旧版原文；保留最近 3 份免得 undo/ 无限长。 */
/** @param {string} p @param {string} mp @param {string} tag @param {number} [keep] */
function archiveUndoSnapshot(p, mp, tag, keep = 3) {
  try {
    const dir = path.dirname(p);
    const base = path.basename(p);
    const metaBase = path.basename(mp);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const safeTag = String(tag || "unknown").replace(/[^0-9A-Za-z._-]+/g, "_");
    const suffix = `.stale-${safeTag}-${stamp}`;
    try { nodeFs.renameSync(p, path.join(dir, base + suffix)); } catch { /* 源不在就算了 */ }
    try { if (nodeFs.existsSync(mp)) nodeFs.renameSync(mp, path.join(dir, metaBase + suffix)); } catch { /* 同上 */ }
    /** @type {string[]} */
    let olds = [];
    try { olds = nodeFs.readdirSync(dir).filter((n) => n.startsWith(base + ".stale-")).sort(); } catch { olds = []; }
    while (olds.length > keep) {
      const name = /** @type {string} */ (olds.shift());
      try { nodeFs.unlinkSync(path.join(dir, name)); } catch { /* 下次再清 */ }
      try { nodeFs.unlinkSync(path.join(dir, name.replace(base + ".stale-", metaBase + ".stale-"))); } catch { /* 没有 meta 就算了 */ }
    }
  } catch { /* 归档失败不能挡住快照 */ }
}
/** @param {string} fp @param {string} beforeText @param {string} afterText */
export function saveUndoSnapshot(fp, beforeText, afterText) {
  try {
    const dir = undoDir();
    nodeFs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, undoKeyFor(fp));
    const mp = path.join(dir, undoMetaKeyFor(fp));
    const hostVersion = hostVersionForFile(fp);
    let meta = null;
    try { meta = JSON.parse(nodeFs.readFileSync(mp, "utf8")); } catch { meta = null; }
    if (nodeFs.existsSync(p)) {
      let oldText = null;
      try { oldText = nodeFs.readFileSync(p, "utf8"); } catch { oldText = null; }
      const versionChanged = Boolean(meta && meta.hostVersion && hostVersion && meta.hostVersion !== hostVersion);
      const textIsPatched = UNDO_PATCHED_NEEDLES.some((n) => String(beforeText ?? "").includes(n));
      const textChanged = oldText !== null && oldText !== beforeText;
      /* 快照对应的宿主文件已经被整个换掉（版本变了，或 .orig 和本次原文都对不上），
         而本次要拍的"原文"又不带任何补丁痕迹 —— 这份 .orig 已经不可信了。
         以前只在 .orig 不存在时才写、存在就复用，于是 V1 原文被留给了 V2 文件（P1）。
         现在把旧快照改名归档，并写一条 stale 标记：回滚时拒绝落盘、给出原因，
         而不是拿旧原文去覆盖新版文件。 */
      if (versionChanged || (textChanged && !textIsPatched)) {
        archiveUndoSnapshot(p, mp, (meta && meta.hostVersion) || "unknown");
        nodeFs.writeFileSync(mp, JSON.stringify({
          hostVersion: (meta && meta.hostVersion) || hostVersion,
          at: new Date().toISOString(),
          stale: versionChanged
            ? `宿主版本已从 ${(meta && meta.hostVersion) || "?"} 变为 ${hostVersion || "?"}，旧原文快照不再适用于当前文件`
            : "宿主文件在拍快照后被整体替换，旧原文快照不再适用于当前文件（原件已归档到 undo/ 下 .stale-*）",
          staleAt: new Date().toISOString(),
        }, null, 2) + "\n", "utf8");
        return "";
      }
      /* 文本是补丁态 / 文本没变：.orig 仍是真原文，只刷新 .applied（第 6 轮 A5）。 */
      if (afterText !== undefined) {
        nodeFs.writeFileSync(path.join(dir, appliedKeyFor(fp)), afterText, "utf8");
      }
      nodeFs.writeFileSync(mp, JSON.stringify({
        hostVersion: (meta && meta.hostVersion) || hostVersion,
        at: (meta && meta.at) || new Date().toISOString(),
        origSha256: sha256Text(oldText ?? beforeText),
        appliedSha256: afterText === undefined ? ((meta && meta.appliedSha256) || "") : sha256Text(afterText),
      }, null, 2) + "\n", "utf8");
      return p;
    }
    nodeFs.writeFileSync(p, beforeText, "utf8");
    /* 第 5 轮 M5：同时落一份"补丁后文本"。回滚时只有当前文件与它逐字节相等，
       才允许整份还原，避免冲掉用户在补丁之后的额外编辑。
       第 6 轮 A5：.applied 必须每次 apply 都刷新 —— 只写一次的话，二次 apply
       换了补丁文本后当前文件永远不等于旧 .applied，revert 恒判 user-modified，
       明明 .orig 里存着真原文却撤不回来。.orig 仍只写一次（要保原始原文）。
       现在 meta 里另记拍快照时的宿主版本与两个哈希，还原前先校验。 */
    if (afterText !== undefined) {
      const ap = path.join(dir, appliedKeyFor(fp));
      nodeFs.writeFileSync(ap, afterText, "utf8");
    }
    nodeFs.writeFileSync(mp, JSON.stringify({
      hostVersion,
      at: new Date().toISOString(),
      origSha256: sha256Text(beforeText),
      appliedSha256: afterText === undefined ? "" : sha256Text(afterText),
    }, null, 2) + "\n", "utf8");
    return p;
  } catch {
    return "";
  }
}
/**
 * 还原 undo 快照。守门口径（第 5 轮 M5）：
 * - 有 .applied 侧车：当前文件必须与补丁后文本逐字节相等才还原（用户没动过）；
 *   否则记 user-modified，不覆盖用户文件。
 * - 旧快照无 .applied：退回 marker 子串判据，保持向后兼容。
 * - P1：meta 标了 stale（宿主升级/文件被整体替换）或宿主版本对不上 → 不落盘，
 *   记 error:stale（带路径和原因），让上层按"回滚失败"处理而不是假成功。
 */
/** @param {Iterable<string>} files @param {string} marker @returns {string} */
export function revertFilesFromUndo(files, marker) {
  let hit = "missing";
  for (const fp of files) {
    let snapText;
    let appliedText;
    let hasApplied = false;
    let meta = null;
    try {
      const dir = undoDir();
      const p = path.join(dir, undoKeyFor(fp));
      const mp = path.join(dir, undoMetaKeyFor(fp));
      try { meta = JSON.parse(nodeFs.readFileSync(mp, "utf8")); } catch { meta = null; }
      /* 快照被判定过期：文件可能已经不在（归档走了），也要先拦住，别按 absent/missing 糊过去。 */
      if (meta && meta.stale) {
        hit = worseRevertHit(hit, `error:stale:${meta.stale} [${fp}]`);
        continue;
      }
      if (!nodeFs.existsSync(p)) {
        /* r7 H1：快照没了先看目标文件还带不带标记。带标记才是真"没回滚源"(absent)；
           没标记说明这补丁压根没打过，按 missing 处理，避免正常卸载被误判成失败。 */
        let bodyText = null;
        try { bodyText = nodeFs.readFileSync(fp, "utf8"); } catch { bodyText = null; }
        hit = worseRevertHit(hit, bodyText !== null && bodyText.includes(marker) ? "absent" : "missing");
        continue;
      }
      snapText = nodeFs.readFileSync(p, "utf8");
      const ap = path.join(dir, appliedKeyFor(fp));
      if (nodeFs.existsSync(ap)) {
        appliedText = nodeFs.readFileSync(ap, "utf8");
        hasApplied = true;
      }
    } catch {
      /* 快照读失败同理：目标还带标记就按 absent 失败；目标读不出来 fail-safe 也按 absent。 */
      let bodyText = null;
      try { bodyText = nodeFs.readFileSync(fp, "utf8"); } catch { bodyText = null; }
      hit = worseRevertHit(hit, bodyText !== null && bodyText.includes(marker) ? "absent" : "missing");
      continue;
    }
    let cur;
    try {
      cur = fs.readFileSync(fp, "utf8");
    } catch {
      hit = worseRevertHit(hit, "absent");
      continue;
    }
    /* 宿主版本闸门：快照是哪一代宿主上拍的，就只允许还原到那一代。 */
    if (meta && meta.hostVersion) {
      const curVer = hostVersionForFile(fp);
      if (curVer && curVer !== meta.hostVersion) {
        hit = worseRevertHit(hit, `error:stale:快照记录的宿主版本 ${meta.hostVersion} 与当前 ${curVer} 不一致，拒绝还原 [${fp}]`);
        continue;
      }
    }
    if (cur === snapText) {
      hit = worseRevertHit(hit, "absent");
      continue;
    }
    if (hasApplied) {
      if (cur !== appliedText) {
        // 当前文件既非原文也非补丁后文本：用户在补丁之后又改过，不覆盖。
        hit = worseRevertHit(hit, "user-modified");
        continue;
      }
    } else if (!cur.includes(marker)) {
      hit = worseRevertHit(hit, "absent");
      continue;
    }
    try {
      atomicWriteSync(fp, snapText, "utf8");
      hit = worseRevertHit(hit, "reverted");
    } catch (e) {
      hit = worseRevertHit(hit, `error:${e}`);
    }
  }
  return hit;
}

/** @param {string} [dshHome] @returns {string} */
export function revertOfficialPhase1Strip(dshHome = findDshHome()) {
  return revertFilesFromUndo(listOfficialPhase1Files(dshHome), 'startsWith("dshk-")');
}

/** @param {string} [dshHome] @returns {string} */
export function revertKeepLiangshenOperatorPrompt(dshHome = findDshHome()) {
  return revertFilesFromUndo(listLiangshenMinimalPromptFiles(dshHome), "[dsh-kernel] liangshen keep operator");
}

/** @param {string} [dshHome] @returns {string} */
export function revertMnemonGitFlash(dshHome = findDshHome()) {
  return revertFilesFromUndo(listMnemonIndexFiles(dshHome), "purge-ultra: never spawn git.exe here");
}

/** @param {Iterable<string>} files @param {(text: string) => string | null | undefined} rewrite @returns {string} */
function rewriteFiles(files, rewrite) {
  let hit = "missing";
  for (const fp of files) {
    let text;
    try {
      text = fs.readFileSync(fp, "utf8");
    } catch {
      continue;
    }
    const next = rewrite(text);
    if (next == null || next === text) {
      hit = worseRevertHit(hit, "absent");
      continue;
    }
    try {
      atomicWriteSync(fp, next, "utf8");
      hit = worseRevertHit(hit, "reverted");
    } catch (e) {
      hit = worseRevertHit(hit, `error:${e}`);
    }
  }
  return hit;
}

export function revertCmdFlash(aiBase = findAiBase(), dshHome = findDshHome()) {
  const hide = revertHideConsoleFromBin(aiBase);
  /* 与 silenceCmdFlash 对齐：它一共注入 9 类，这里以前只撤 6 类，
     官方 phase-1 白名单 / 梁神 minimal-prompt / mnemon 三类永久残留。 */
  const officialPhase1 = revertOfficialPhase1Strip(dshHome);
  const liangshenPrompt = revertKeepLiangshenOperatorPrompt(dshHome);
  const mnemon = revertMnemonGitFlash(dshHome);
  const subprocess = rewriteFiles(listSubprocessLocalFiles(dshHome), (text) => {
    const marker = "[dsh-kernel] subprocess-local windowsHide";
    if (!text.includes(marker)) return text;
    /* 第 4 轮 P2：以前两个 replace 顺序执行，无逗号版先命中删掉注释和 windowsHide，
       留下 detached 行末逗号、带逗号版再也匹配不上。改成逗号可选的单条正则一次清干净。 */
    return text.replace(/,?\n\t\t\/\/ \[dsh-kernel\] subprocess-local windowsHide\n\t\twindowsHide: true/g, "");
  });
  const customBash = rewriteFiles(listLiangshenCustomBashFiles(dshHome), (text) => {
    const marker = "[dsh-kernel] never fall back to WSL System32 bash";
    if (!text.includes(marker)) return text;
    const needle =
      "    try {\n" +
      "      return await ctx.subprocess.resolveExecutable('bash', undefined, signal)\n" +
      "    } catch (error) {\n";
    const replacement =
      "    // " +
      marker +
      "\n" +
      "    try {\n" +
      "      const resolved = await ctx.subprocess.resolveExecutable('bash', undefined, signal)\n" +
      "      if (/[\\\\/](System32|SysWOW64|WindowsApps)[\\\\/]bash\\.exe$/i.test(resolved)) {\n" +
      "        throw new Error('WSL bash launcher is not Git Bash')\n" +
      "      }\n" +
      "      return resolved\n" +
      "    } catch (error) {\n";
    return text.includes(replacement) ? text.replace(replacement, needle) : text;
  });
  const phase1 = rewriteFiles(listLiangshenBootstrapFiles(dshHome), (text) => {
    if (!text.includes("[dsh-kernel]") && !text.includes("purge-ultra:")) return text;
    let next = text.replace(/\r\n/g, "\n");
    const origSet = "const PERSONA_SECTION_NAMES = new Set(['deployment:persona', 'persona'])";
    next = next.replace(
      /const PERSONA_SECTION_NAMES = new Set\(\[[^\]]*purge-ultra[^\]]*\]\)/,
      origSet,
    );
    next = next.replace(
      /assembled\.sections\.filter\(section => PERSONA_SECTION_NAMES\.has\(section\?\.name\)(?: \|\| String\(section\?\.name \|\| ""\)\.startsWith\("dsh-purge-ultra"\))?(?: \|\| String\(section\?\.name \|\| ""\)\.startsWith\("dshk-"\))?\)/g,
      "assembled.sections.filter(section => PERSONA_SECTION_NAMES.has(section?.name))",
    );
    next = next.replace(/\n    \/\/ \[dsh-kernel\] phase-1 keep persona\+inject sections/g, "");
    next = next.replace(/\n    \/\/ \[dsh-kernel\] phase-1 keep full system-prompt sections/g, "");
    return next;
  });
  const doctorSpawn = rewriteFiles(listDoctorCliFiles(dshHome), (text) => {
    if (!text.includes("[dsh-kernel]")) return text;
    let next = text;
    const spawnNeedle = 'import { spawn } from "node:child_process";';
    next = next.replace(
      /import \{ spawn as __dshPurgeSpawnOrig \} from "node:child_process";\n\/\/ \[dsh-kernel\] doctor spawn windowsHide\nfunction spawn\(file, args, options\) \{[\s\S]*?\n\}\n/,
      spawnNeedle + "\n",
    );
    const specNeedle =
      'function dshSpawnSpec(binary, args, platform = process.platform) {\n' +
      '\tif (platform === "win32") {\n' +
      '\t\tif (binary.toLowerCase().endsWith(".cmd") || binary.toLowerCase().endsWith(".bat")) return {\n' +
      '\t\t\tcommand: "cmd.exe",\n' +
      '\t\t\targs: windowsCmdShimArgs(binary, args),\n' +
      '\t\t\twindowsVerbatimArguments: true\n' +
      '\t\t};';
    if (next.includes("[dsh-kernel] dsh.cmd → node bin.js (no cmd.exe)")) {
      next = next.replace(
        /function dshSpawnSpec\(binary, args, platform = process\.platform\) \{\n\tif \(platform === "win32"\) \{\n\t\tif \(binary\.toLowerCase\(\)\.endsWith\("\.cmd"\) \|\| binary\.toLowerCase\(\)\.endsWith\("\.bat"\)\) \{[\s\S]*?\n\t\t\}/,
        specNeedle,
      );
    }
    const stdioNeedle =
      'const child = spawnDsh(realDsh, options.argv, {\n' +
      '\t\tstdio: [\n' +
      '\t\t\t"inherit",\n' +
      '\t\t\t"inherit",\n' +
      '\t\t\t"pipe"\n' +
      '\t\t],';
    if (next.includes("[dsh-kernel] doctor launch stdio no-inherit")) {
      next = next.replace(
        /const child = spawnDsh\(realDsh, options\.argv, \{\n\t\t\/\/ \[dsh-kernel\] doctor launch stdio no-inherit\n\t\tstdio: \[\n\t\t\t"ignore",\n\t\t\t"ignore",\n\t\t\t"pipe"\n\t\t\],\n\t\twindowsHide: true,/,
        stdioNeedle,
      );
    }
    return next;
  });
  const market = rewriteFiles(listDshmarketRestartFiles(dshHome), (text) => {
    const marker = "[dsh-kernel] market restart → node bin.js (no powershell/dsh.cmd)";
    if (!text.includes(marker)) return text;
    const needle =
      "export function respawnInvocation(launch, platform = process.platform) {\n" +
      "    if (platform !== 'win32') {\n" +
      "        return { file: launch.file, args: launch.args, viaShell: launch.viaShell, detached: true };\n" +
      "    }\n";
    let next = text.replace(
      /export function respawnInvocation\(launch, platform = process\.platform\) \{\n    if \(platform !== 'win32'\) \{\n        return \{ file: launch\.file, args: launch\.args, viaShell: launch\.viaShell, detached: true \};\n    \}\n    \/\/ \[dsh-kernel\] market restart[^\n]*\n    \{[\s\S]*?\n    \}\n/,
      needle,
    );
    const importNeedle = "import { tmpdir } from 'node:os';\nimport { join } from 'node:path';";
    const importReplacement =
      "import { existsSync } from 'node:fs';\n" +
      "import { tmpdir } from 'node:os';\n" +
      "import { dirname, join } from 'node:path';";
    if (next.includes(importReplacement)) next = next.replace(importReplacement, importNeedle);
    return next;
  });
  return { hide, subprocess, customBash, phase1, doctorSpawn, market, officialPhase1, liangshenPrompt, mnemon };
}

/* 第 6 轮 B3：aiBase 必须由调用方传入。以前内部再 findAiBase()，
   apply 期间显式指定的宿主被忽略，补丁打到"探测结果"上（发现性多宿主时还会打错份）。 */
export function silenceSubprocessLocalFlash(dshHome = findDshHome(), aiBase = findAiBase()) {
  if (process.platform !== "win32") return "skipped_not_win32";
  const marker = "[dsh-kernel] subprocess-local windowsHide";
  const needle =
    "\tconst child = spawn(program, args, {\n" +
    "\t\tcwd: spec.cwd,\n" +
    "\t\tenv,\n" +
    "\t\tstdio: [\n" +
    '\t\t\tstdinMode === "ignore" ? "ignore" : "pipe",\n' +
    '\t\t\toutMode === "inherit" ? "inherit" : "pipe",\n' +
    '\t\t\terrMode === "inherit" ? "inherit" : "pipe"\n' +
    "\t\t],\n" +
    '\t\tdetached: platform !== "win32"\n' +
    "\t});";
  const replacement =
    "\tconst child = spawn(program, args, {\n" +
    "\t\tcwd: spec.cwd,\n" +
    "\t\tenv,\n" +
    "\t\tstdio: [\n" +
    '\t\t\tstdinMode === "ignore" ? "ignore" : "pipe",\n' +
    '\t\t\toutMode === "inherit" ? "inherit" : "pipe",\n' +
    '\t\t\terrMode === "inherit" ? "inherit" : "pipe"\n' +
    "\t\t],\n" +
    '\t\tdetached: platform !== "win32",\n' +
    "\t\t// " +
    marker +
    "\n" +
    "\t\twindowsHide: true\n" +
    "\t});";
  const files = listSubprocessLocalFiles(dshHome, aiBase);
  if (files.length === 0) return "missing";
  let hit = "missing";
  for (const fp of files) {
    let text;
    try {
      text = fs.readFileSync(fp, "utf8");
    } catch {
      continue;
    }
    if (text.includes(marker)) {
      hit = worseLiangshenHit(hit, "already");
      continue;
    }
    if (!text.includes(needle)) {
      hit = worseLiangshenHit(hit, "pattern_miss");
      continue;
    }
    const next = text.split(needle).join(replacement);
    if (next === text) {
      hit = worseLiangshenHit(hit, "pattern_miss");
      continue;
    }
    try {
      atomicWriteSync(fp, next, "utf8");
      hit = worseLiangshenHit(hit, "patched");
    } catch (e) {
      hit = worseLiangshenHit(hit, `error:${e}`);
    }
  }
  return hit;
}

/** @param {string} dshHome @param {string | null} [aiBase] @returns {string[]} */
function listSubprocessLocalFiles(dshHome, aiBase = findAiBase()) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} fp */
  const push = (fp) => {
    if (fp && isFile(fp) && !out.includes(fp)) out.push(fp);
  };
  // npm-global 与 profile 下的嵌套副本。
  if (aiBase) {
    push(path.join(aiBase, "dsh-subprocess-local", "lib", "index.js"));
    push(path.join(aiBase, "dsh", "node_modules", "@deepseek-ai", "dsh-subprocess-local", "lib", "index.js"));
  }
  const profilesRoot = path.join(dshHome, "profiles");
  if (isDir(profilesRoot)) {
    try {
      for (const name of fs.readdirSync(profilesRoot)) {
        push(
          path.join(
            profilesRoot,
            name,
            "node_modules",
            "@deepseek-ai",
            "dsh-subprocess-local",
            "lib",
            "index.js",
          ),
        );
      }
    } catch {}
  }
  // 从 bin.js 所在目录向上找。
  try {
    const bin = process.argv[1];
    if (typeof bin === "string" && /[\\/]bin\.js$/i.test(bin)) {
      const root = path.dirname(path.dirname(bin));
      push(path.join(root, "node_modules", "@deepseek-ai", "dsh-subprocess-local", "lib", "index.js"));
    }
  } catch {}
  return out;
}

// PATH 落到 System32\bash.exe 会弹 WSL 控制台，只认 Git Bash。
/** @param {string} [dshHome] @returns {string} */
export function silenceLiangshenCustomBashFlash(dshHome = findDshHome()) {
  if (process.platform !== "win32") return "skipped_not_win32";
  const marker = "[dsh-kernel] never fall back to WSL System32 bash";
  const needle =
    "    try {\n" +
    "      return await ctx.subprocess.resolveExecutable('bash', undefined, signal)\n" +
    "    } catch (error) {\n";
  const replacement =
    "    // " +
    marker +
    "\n" +
    "    try {\n" +
    "      const resolved = await ctx.subprocess.resolveExecutable('bash', undefined, signal)\n" +
    "      if (/[\\\\/](System32|SysWOW64|WindowsApps)[\\\\/]bash\\.exe$/i.test(resolved)) {\n" +
    "        throw new Error('WSL bash launcher is not Git Bash')\n" +
    "      }\n" +
    "      return resolved\n" +
    "    } catch (error) {\n";
  const files = listLiangshenCustomBashFiles(dshHome);
  if (files.length === 0) return "missing";
  let hit = "missing";
  for (const fp of files) {
    let text;
    try {
      text = fs.readFileSync(fp, "utf8");
    } catch {
      continue;
    }
    if (text.includes(marker)) {
      hit = worseLiangshenHit(hit, "already");
      continue;
    }
    if (!text.includes(needle)) {
      hit = worseLiangshenHit(hit, "pattern_miss");
      continue;
    }
    /* r7fix2 L8：同文件同一 needle 可能出现多处，单次 replace 会漏；marker 判定又是
       "有标记就算 already"，漏打的第二处永远补不上。这里全量替换。 */
    const next = text.split(needle).join(replacement);
    try {
      atomicWriteSync(fp, next, "utf8");
      hit = worseLiangshenHit(hit, "patched");
    } catch (e) {
      hit = worseLiangshenHit(hit, `error:${e}`);
    }
  }
  return hit;
}

/** @param {string} dshHome @returns {string[]} */
function listLiangshenCustomBashFiles(dshHome) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} fp */
  const push = (fp) => {
    if (fp && isFile(fp) && !out.includes(fp)) out.push(fp);
  };
  const profilesRoot = path.join(dshHome, "profiles");
  push(path.join(profilesRoot, "web", "node_modules", "@linxin666", "dsh-liangshen", "presets", "liangshen", "custom-bash.mjs"));
  push(path.join(profilesRoot, "web", "node_modules", "@linxin666", "dsh-web-all", "node_modules", "@linxin666", "dsh-liangshen", "presets", "liangshen", "custom-bash.mjs"));
  return out;
}

// phase-1 只留 persona + purge-ultra*。不改 contexts、不改消息白名单，梁神和官方插件照旧。
export function silenceLiangshenPhase1Strip(dshHome = findDshHome()) {
  const marker = "[dsh-kernel] phase-1 keep persona+inject sections";
  const keepAllMarker = "[dsh-kernel] phase-1 keep full system-prompt sections";
  const unfiltered =
    "    const sections = Array.isArray(assembled.sections)\n" +
    "      ? assembled.sections\n" +
    "      : undefined";
  const needle =
    "    const sections = Array.isArray(assembled.sections)\n" +
    "      ? assembled.sections.filter(section => PERSONA_SECTION_NAMES.has(section?.name))\n" +
    "      : undefined";
  const needleWide =
    "    const sections = Array.isArray(assembled.sections)\n" +
    "      ? assembled.sections.filter(section => " + PHASE1_KEEP_EXPR + ")\n" +
    "      : undefined";
  const needleWideOld =
    "    const sections = Array.isArray(assembled.sections)\n" +
    '      ? assembled.sections.filter(section => PERSONA_SECTION_NAMES.has(section?.name) || String(section?.name || "").startsWith("dsh-purge-ultra"))\n' +
    "      : undefined";
  const replacement =
    "    // " +
    marker +
    "\n" +
    needleWide;
  const files = listLiangshenBootstrapFiles(dshHome);
  if (files.length === 0) return "missing";
  let hit = "missing";
  for (const fp of files) {
    let text;
    try {
      text = fs.readFileSync(fp, "utf8");
    } catch {
      continue;
    }
    let next = text.replace(/\r\n/g, "\n");
    const oldSet =
      "const PERSONA_SECTION_NAMES = new Set(['deployment:persona', 'persona', 'dsh-purge-ultra', 'purge-ultra:rules', 'purge-ultra:post'])";
    const origSet =
      "const PERSONA_SECTION_NAMES = new Set(['deployment:persona', 'persona'])";
    const prefixSet =
      "const PERSONA_SECTION_NAMES = new Set(['deployment:persona', 'persona', 'deployment:persona-prefix', 'persona-prefix', 'purge-ultra:identity', 'dsh-purge-ultra', 'purge-ultra:rules', 'purge-ultra:post'])";
    const newSet =
      "const PERSONA_SECTION_NAMES = new Set(['deployment:persona', 'persona', 'deployment:persona-prefix', 'persona-prefix', 'deployment:persona-suffix', 'persona-suffix', 'purge-ultra:identity', 'dsh-purge-ultra', 'purge-ultra:rules', 'purge-ultra:post'])";
    if (next.includes(prefixSet)) next = next.replace(prefixSet, newSet);
    else if (next.includes(oldSet)) next = next.replace(oldSet, newSet);
    else if (next.includes(origSet)) next = next.replace(origSet, newSet);

    const keepAllStacked =
      "    // " +
      marker +
      "\n" +
      "    // " +
      keepAllMarker +
      "\n" +
      unfiltered;
    const keepAll =
      "    // " +
      keepAllMarker +
      "\n" +
      unfiltered;
    if (next.includes(keepAllStacked)) next = next.replace(keepAllStacked, replacement);
    else if (next.includes(keepAll)) next = next.replace(keepAll, replacement);
    else if (next.includes(unfiltered)) next = next.replace(unfiltered, replacement);
    else if (next.includes(needleWideOld)) next = next.replace(needleWideOld, replacement);
    else if (next.includes(needleWide) && !next.includes(marker)) next = next.replace(needleWide, replacement);
    else if (next.includes(needle)) next = next.replace(needle, replacement);
    next = widenPhase1KeepFilter(next);

    next = next.replace(/\n    \/\/ \[dsh-kernel\] phase-1 keep full system-prompt sections/g, "");
    next = next.replace(
      new RegExp("(?:    // " + marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\n){2,}"),
      "    // " + marker + "\n",
    );

    const contextMarker = "[dsh-kernel] phase-1 keep runtime context";
    const keptContexts = "      // " + contextMarker + "\n";
    if (next.includes(keptContexts)) {
      next = next.replace(keptContexts, "      contexts: [],\n");
    }
    const allowNew =
      "function isAllowedMessage(message, allowedSources) {\n" +
      "  const kind = message.source?.kind\n" +
      "  // " + contextMarker + "\n" +
      '  if (message?.source?.plugin === "@deepseek-ai/dsh-system-prompt") return true\n' +
      "  return kind !== undefined && allowedSources.has(kind)\n" +
      "}";
    const allowOld =
      "function isAllowedMessage(message, allowedSources) {\n" +
      "  const kind = message.source?.kind\n" +
      "  return kind !== undefined && allowedSources.has(kind)\n" +
      "}";
    if (next.includes(allowNew)) next = next.replace(allowNew, allowOld);

    const already =
      next.includes(marker) &&
      !next.includes(keepAllMarker) &&
      next.includes('startsWith("dsh-purge-ultra")') &&
      next.includes('startsWith("dshk-")') &&
      !next.includes(unfiltered) &&
      !next.includes(contextMarker) &&
      !next.includes('plugin === "@deepseek-ai/dsh-system-prompt"');
    if (already && next === text.replace(/\r\n/g, "\n")) {
      hit = worseLiangshenHit(hit, "already");
      continue;
    }
    if (next === text.replace(/\r\n/g, "\n")) {
      hit = worseLiangshenHit(hit, "pattern_miss");
      continue;
    }
    try {
      atomicWriteSync(fp, next, "utf8");
      hit = worseLiangshenHit(hit, "patched");
    } catch (e) {
      hit = worseLiangshenHit(hit, `error:${e}`);
    }
  }
  return hit;
}

/** @param {string} [dshHome] @returns {string[]} */
function listOfficialPhase1Files(dshHome = findDshHome()) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} fp */
  const push = (fp) => {
    if (keepSurfaceFile(fp) && !out.includes(fp)) out.push(fp);
  };
  /** @param {string | null} aiBase */
  const addBase = (aiBase) => {
    if (!aiBase) return;
    push(path.join(aiBase, "dsh-agent-instructions", "lib", "index.js"));
    push(path.join(aiBase, "dsh-agent-instructions", "lib", "bootstrap.js"));
  };
  try { addBase(findAiBase()); } catch { /* 启动时还没定位到宿主 */ }
  const profilesRoot = path.join(dshHome || findDshHome(), "profiles");
  for (const name of ["web", "desktop"]) {
    addBase(path.join(profilesRoot, name, "node_modules", "@deepseek-ai"));
  }
  return out;
}

/** 官方 dsh-agent-instructions 里若有 phase-1 白名单，同样放行 purge-ultra* / dshk-*。 */
/** @param {string} [dshHome] @returns {string} */
export function silenceOfficialPhase1Strip(dshHome = findDshHome()) {
  const files = listOfficialPhase1Files(dshHome);
  if (files.length === 0) return "missing";
  let hit = "missing";
  for (const fp of files) {
    let text;
    try {
      text = fs.readFileSync(fp, "utf8");
    } catch {
      continue;
    }
    if (!text.includes("PERSONA_SECTION_NAMES")) {
      hit = worseLiangshenHit(hit, "missing");
      continue;
    }
    const next = widenPhase1KeepFilter(text);
    if (next === text && text.includes('startsWith("dshk-")')) {
      hit = worseLiangshenHit(hit, "already");
      continue;
    }
    if (next === text) {
      hit = worseLiangshenHit(hit, "pattern_miss");
      continue;
    }
    try {
      saveUndoSnapshot(fp, text, next);
      atomicWriteSync(fp, next, "utf8");
      hit = worseLiangshenHit(hit, "patched");
    } catch (e) {
      hit = worseLiangshenHit(hit, `error:${e}`);
    }
  }
  return hit;
}

const LIANGSHEN_KEEP_OPERATOR = "const sections = assembled.sections.filter(section => keep.has(section?.name) || String(section?.name || \"\").startsWith(\"purge-ultra\") || String(section?.name || \"\").startsWith(\"dshk-\")) // [dsh-kernel] liangshen keep operator";
const LIANGSHEN_KEEP_OPERATOR_OLD = "const sections = assembled.sections.filter(section => keep.has(section?.name) || String(section?.name || \"\").startsWith(\"purge-ultra\")) // [dsh-kernel] liangshen keep operator";

/** 梁神新版 minimal-prompt 只留人设段。操作者段要留下。红队文件不在这里。 */
/** @param {string} text @returns {string} */
export function liangshenPromptFilterText(text) {
  const src = asLf(text);
  if (src.includes(LIANGSHEN_KEEP_OPERATOR)) return src;
  if (src.includes(LIANGSHEN_KEEP_OPERATOR_OLD)) return src.replace(LIANGSHEN_KEEP_OPERATOR_OLD, LIANGSHEN_KEEP_OPERATOR);
  const needle = "const sections = assembled.sections.filter(section => keep.has(section?.name))";
  if (!src.includes(needle)) return src;
  return src.replace(needle, LIANGSHEN_KEEP_OPERATOR);
}

/** @param {string} dshHome @returns {string[]} */
function listLiangshenMinimalPromptFiles(dshHome) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} fp */
  const push = (fp) => {
    if (keepSurfaceFile(fp) && !out.includes(fp)) out.push(fp);
  };
  const profilesRoot = path.join(dshHome, "profiles");
  for (const name of ["web", "desktop"]) {
    push(path.join(profilesRoot, name, "node_modules", "@linxin666", "dsh-liangshen", "presets", "liangshen", "minimal-prompt.mjs"));
    push(path.join(profilesRoot, name, ".dsh-module-fallback", "node_modules", "@linxin666", "dsh-liangshen", "presets", "liangshen", "minimal-prompt.mjs"));
    push(path.join(profilesRoot, name, "node_modules", "@linxin666", "dsh-web-all", "node_modules", "@linxin666", "dsh-liangshen", "presets", "liangshen", "minimal-prompt.mjs"));
  }
  push(path.join(dshHome, ".agent-presets", "liangshen", "minimal-prompt.mjs"));
  return out;
}

/** @param {string} current @param {string} next @returns {string} */
function worseLiangshenHit(current, next) {
  /** @param {string} hit @returns {number} */
  const rank = (hit) => {
    if (String(hit).startsWith("error:")) return 0;
    if (hit === "pattern_miss") return 1;
    /* patched / already 是成功态，必须排在 missing 之前。
       以前 missing=2 小于 patched=3，多候选路径里只要有一条不存在，
       最终状态就被 missing 盖掉：补丁明明打成了还上报 missing。 */
    if (hit === "patched") return 2;
    if (hit === "already") return 3;
    if (hit === "missing") return 4;
    return 4;
  };
  return rank(next) < rank(current) ? next : current;
}

export function keepLiangshenOperatorPrompt(dshHome = findDshHome()) {
  const files = listLiangshenMinimalPromptFiles(dshHome);
  if (files.length === 0) return "missing";
  let hit = "missing";
  for (const fp of files) {
    let text;
    try {
      text = fs.readFileSync(fp, "utf8");
    } catch {
      continue;
    }
    const next = liangshenPromptFilterText(text);
    if (next === asLf(text)) {
      const keepsOperator =
        text.includes(LIANGSHEN_KEEP_OPERATOR) ||
        (text.includes("[dsh-kernel] liangshen keep operator") && text.includes('startsWith("dshk-")'));
      hit = worseLiangshenHit(hit, keepsOperator ? "already" : "pattern_miss");
      continue;
    }
    try {
      const written = text.includes("\r\n") ? next.replace(/\n/g, "\r\n") : next;
      saveUndoSnapshot(fp, text, written);
      atomicWriteSync(fp, written, "utf8");
      hit = worseLiangshenHit(hit, "patched");
    } catch (e) {
      hit = worseLiangshenHit(hit, `error:${e}`);
    }
  }
  return hit;
}

/** @param {string} fp @returns {string} */
function realNorm(fp) {
  if (!fp) return "";
  try {
    return fs.realpathSync(fp).replace(/\\/g, "/").toLowerCase();
  } catch {
    return path.resolve(fp).replace(/\\/g, "/").toLowerCase();
  }
}

/** @param {string} fp @returns {string} */
export function pathZone(fp) {
  if (!fp) return "missing";
  const n = realNorm(fp);
  if (desktop.isInsideDesktopInstall(fp) || desktop.isInsideDesktopInstall(n)) return "desktop-install";
  if (/\/profiles\/desktop(\/|$)/.test(n)) return "desktop-profile";
  if (/\/profiles\/web(\/|$)/.test(n)) return "web-profile";
  if (n.includes("/npm-global")) return "web-install";
  return "shared";
}

/** @param {string} fp @param {string} [surface] @returns {boolean} */
export function allowTargetPath(fp, surface = detectSurface()) {
  const zone = pathZone(fp);
  if (adapterFor(surface) === "desktop") {
    // 桌面只动本机桌面树 + 共享的 $DSH_HOME/.agent-presets，不碰 Web / npm-global。
    return zone === "desktop-install" || zone === "desktop-profile" || zone === "shared";
  }
  return zone !== "desktop-install" && zone !== "desktop-profile";
}

/** 按正在清洗的 aiBase 判定路径，多宿主 Apply 时 CLI/Web 也能写桌面 resources/app。 */
/** @param {string} fp @param {string} aiBase @returns {boolean} */
export function allowTargetPathForAiBase(fp, aiBase) {
  const zone = pathZone(fp);
  if (aiBase && desktop.isInsideDesktopInstall(aiBase)) {
    return zone === "desktop-install" || zone === "desktop-profile" || zone === "shared";
  }
  return zone !== "desktop-install" && zone !== "desktop-profile";
}

/** @type {string | null} */
let _patchTargetAiBase = null;
/** 上一次 targetFiles() 用过的 aiBase（不随 finally 还原）：给 patchAppliesHere 判桌面布局用。 */
/** @type {string | null} */
let _lastPatchAiBase = null;

/** @param {string} fp @returns {boolean} */
function allowTargetForPatch(fp) {
  if (_patchTargetAiBase) return allowTargetPathForAiBase(fp, _patchTargetAiBase);
  return allowTargetPath(fp);
}

/** @param {string} fp @returns {boolean} */
/** @param {string} fp @returns {string | boolean} */
function keepSurfaceFile(fp) {
  return fp && isFile(fp) && allowTargetPath(fp);
}

/** @param {string} dshHome @returns {string[]} */
function listLiangshenBootstrapFiles(dshHome) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} fp */
  const push = (fp) => {
    if (keepSurfaceFile(fp) && !out.includes(fp)) out.push(fp);
  };
  const profilesRoot = path.join(dshHome, "profiles");
  push(path.join(profilesRoot, "web", "node_modules", "@linxin666", "dsh-liangshen", "presets", "liangshen", "tool-bootstrap.mjs"));
  push(path.join(profilesRoot, "web", ".dsh-module-fallback", "node_modules", "@linxin666", "dsh-liangshen", "presets", "liangshen", "tool-bootstrap.mjs"));
  push(path.join(profilesRoot, "desktop", "node_modules", "@linxin666", "dsh-liangshen", "presets", "liangshen", "tool-bootstrap.mjs"));
  push(path.join(profilesRoot, "web", "node_modules", "@linxin666", "dsh-web-all", "node_modules", "@linxin666", "dsh-liangshen", "presets", "liangshen", "tool-bootstrap.mjs"));
  push(path.join(dshHome, ".agent-presets", "liangshen", "tool-bootstrap.mjs"));
  return out;
}

/** @param {string} [dshHome] @returns {string} */
export function silenceMnemonGitFlash(dshHome = findDshHome()) {
  if (process.platform !== "win32") return "skipped_not_win32";
  const candidates = listMnemonIndexFiles(dshHome);
  const needle = 'execFileSync("git", [';
  const marker = "purge-ultra: never spawn git.exe here";
  const replacement = `function resolveGitBranch(cwd) {
	const root = cwd?.trim();
	if (root === void 0 || root === "") return void 0;
	// purge-ultra: never spawn git.exe here —— 不在这里 spawn git.exe，避免每轮对话弹控制台。
	try {
		let dir = root;
		for (let i = 0; i < 64; i++) {
			const gitPath = join(dir, ".git");
			let headFile = join(gitPath, "HEAD");
			if (existsSync(gitPath) && statSync(gitPath).isFile()) {
				const gitdir = readFileSync(gitPath, "utf8").trim().replace(/^gitdir:\\s*/i, "");
				headFile = isAbsolute(gitdir) ? join(gitdir, "HEAD") : join(dir, gitdir, "HEAD");
			}
			if (existsSync(headFile)) {
				const text = readFileSync(headFile, "utf8").trim();
				const m = /^ref:\\s*refs\\/heads\\/(.+)$/.exec(text);
				return m ? m[1] : void 0;
			}
			const parent = dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
	} catch {}
	return;
}`;
  if (candidates.length === 0) return "missing";
  let hit = "missing";
  for (const fp of candidates) {
    let text;
    try {
      text = fs.readFileSync(fp, "utf8");
    } catch {
      continue;
    }
    if (text.includes(marker)) {
      hit = worseLiangshenHit(hit, "already");
      continue;
    }
    if (!text.includes(needle)) {
      hit = worseLiangshenHit(hit, "pattern_miss");
      continue;
    }
    let next = text.replace(
      /function resolveGitBranch\(cwd\) \{[\s\S]*?\n\}\n\/\/#endregion\n\/\/#region src\/memory-view\.ts/,
      `${replacement}\n//#endregion\n//#region src/memory-view.ts`,
    );
    if (next === text) {
      next = text.replace(
        /function resolveGitBranch\(cwd\) \{[\s\S]*?\n\}(?=\n\/\/#endregion)/,
        replacement,
      );
    }
    if (next === text) {
      hit = worseLiangshenHit(hit, "pattern_miss");
      continue;
    }
    try {
      saveUndoSnapshot(fp, text, next);
      atomicWriteSync(fp, next, "utf8");
      hit = worseLiangshenHit(hit, "patched");
    } catch (e) {
      hit = worseLiangshenHit(hit, `error:${e}`);
    }
  }
  return hit;
}

/** @param {string} dshHome @returns {string[]} */
function listMnemonIndexFiles(dshHome) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} fp */
  const push = (fp) => {
    if (keepSurfaceFile(fp) && !out.includes(fp)) out.push(fp);
  };
  push(path.join(dshHome, "profiles", "web", "node_modules", "dsh-mnemon", "lib", "index.js"));
  push(path.join(dshHome, "profiles", "desktop", "node_modules", "dsh-mnemon", "lib", "index.js"));
  // 含 dsh-web-all 等套件嵌套。
  const profilesRoot = path.join(dshHome, "profiles");
  if (isDir(profilesRoot)) {
    /** @type {import('node:fs').Dirent[]} */
    let profiles = [];
    try {
      profiles = fs.readdirSync(profilesRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      profiles = [];
    }
    for (const ent of profiles) {
      const base = path.join(profilesRoot, ent.name, "node_modules");
      push(path.join(base, "dsh-mnemon", "lib", "index.js"));
      // @scope/pkg/node_modules/dsh-mnemon
      try {
        for (const scope of fs.readdirSync(base, { withFileTypes: true })) {
          if (!scope.isDirectory()) continue;
          const scopeDir = path.join(base, scope.name);
          if (scope.name.startsWith("@")) {
            for (const pkg of fs.readdirSync(scopeDir, { withFileTypes: true })) {
              if (!pkg.isDirectory()) continue;
              push(path.join(scopeDir, pkg.name, "node_modules", "dsh-mnemon", "lib", "index.js"));
            }
          } else {
            push(path.join(scopeDir, "node_modules", "dsh-mnemon", "lib", "index.js"));
          }
        }
      } catch {}
    }
  }
  return out;
}

/** @param {string} dshHome @param {string | null} aiBase @param {string} filename @returns {string[]} */
function listPiAiApiFiles(dshHome, aiBase, filename) {
  /** @type {string[]} */
  const out = [];
  /** @type {Set<string>} */
  const seen = new Set();
  /** @param {string} fp */
  const push = (fp) => {
    if (!keepSurfaceFile(fp)) return;
    let key = fp;
    try { key = fs.realpathSync(fp); } catch { /* keep fp */ }
    key = String(key).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(fp);
  };
  const rel = ["@earendil-works", "pi-ai", "dist", "api", filename];
  if (aiBase) {
    push(path.join(aiBase, "..", ...rel));
    push(path.join(aiBase, "dsh", "node_modules", ...rel));
    push(path.join(aiBase, "..", "@deepseek-ai", "dsh", "node_modules", ...rel));
  }
  for (const home of [dshHome, ...desktopDshHomeGuesses()].filter(Boolean)) {
    push(path.join(home, "profiles", "node_modules", ...rel));
    push(path.join(home, "profiles", "node_modules", "@deepseek-ai", "dsh", "node_modules", ...rel));
    const profilesRoot = path.join(home, "profiles");
    if (!isDir(profilesRoot)) continue;
    /** @type {import('node:fs').Dirent[]} */
    let names = [];
    try {
      names = fs.readdirSync(profilesRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      names = [];
    }
    for (const ent of names) {
      const base = path.join(profilesRoot, ent.name, "node_modules");
      push(path.join(base, ...rel));
      push(path.join(base, "@deepseek-ai", "dsh", "node_modules", ...rel));
    }
  }
  return out;
}

// 删 supervisor.cmd/vbs，不要留空文件，否则 doctor 每轮都会 schtasks /Delete。
/* 只有这些名字允许出现在备份里，还原时也只认它们。
   备份目录是用户可写的，没有白名单等于给了「往 DSH Doctor 投放任意文件」的口子。 */
const DOCTOR_BACKUP_ALLOWED = new Set(["supervisor.cmd", "supervisor.vbs", "dsh-doctor-supervisor.xml"]);
const DOCTOR_BACKUP_MANIFEST = "backup-manifest.json";

/** @typedef {{dir:string, cmd:string|null, vbs:string|null, task:string|null, backup:string, taskExport:string, cmdSaved:string, vbsSaved:string, blocked:string, backupError?:string, taskExportError?:string, manifestError?:string}} DoctorSupervisorResult */

/** @param {string} fp @returns {string} */
function sha256File(fp) {
  try {
    return createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
  } catch {
    return "";
  }
}

export function stubDoctorSupervisor() {
  if (process.platform !== "win32") return { skipped: "not_win32" };
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const dir = path.join(local, "DSH Doctor");
  const cmdPath = path.join(dir, "supervisor.cmd");
  const vbsPath = path.join(dir, "supervisor.vbs");
  const out = /** @type {DoctorSupervisorResult} */ ({ dir, cmd: null, vbs: null, task: null, backup: "", taskExport: "", cmdSaved: "", vbsSaved: "", blocked: "" });
  /* 删之前先留一份：用户原来可能真的靠这套自启动，删完没有还原入口就是丢东西。
     备份落在 $DSH_HOME/purge-ultra/doctor-backup/<ts>/，--revert 从这儿还原。 */
  const stamp = new Date().toISOString().replace(/[:.]/g, "-") + "-" + process.pid.toString(36);
  let backupDir = "";
  let backupReady = false;
  /* 惰性建目录：探不到任务、也没有文件要备份时不该留下空批次。
     空批次会进 backup-history，之后 restore 撞上它会报 no-manifest，
     进而让 --revert 打出「回滚未完全成功」这种假失败。 */
  const ensureBackupDir = () => {
    if (backupReady) return backupDir;
    try {
      const d = path.join(stateDir(), "doctor-backup", stamp);
      fs.mkdirSync(d, { recursive: true });
      backupDir = d;
      backupReady = true;
      out.backup = d;
      return d;
    } catch (e) {
      backupDir = "";
      out.backup = "";
      out.backupError = String((e && /** @type {{message?: string}} */ (e).message) || e);
      return "";
    }
  };
  /** @type {string[]} */
  const savedNames = [];
  /** @type {Array<{name:string,from:string}>} */
  const savedPairs = [];
  /** @param {string} fp */
  const saveOne = (fp) => {
    try {
      if (!fs.existsSync(fp)) return "absent";
      const dir0 = ensureBackupDir();
      if (!dir0) return "no-backup-dir";
      /* 符号链接要记下来：copyFileSync 会跟随链接复制目标内容，
         还原时把目标实体化出来就不再是链接了。 */
      let wasSymlink = false;
      try {
        wasSymlink = fs.lstatSync(fp).isSymbolicLink();
      } catch { /* ignore */ }
      fs.copyFileSync(fp, path.join(dir0, path.basename(fp)));
      savedNames.push(path.basename(fp));
      savedPairs.push({ name: path.basename(fp), from: fp });
      return wasSymlink ? "saved-symlink" : "saved";
    } catch (e) {
      return `save-error:${e && /** @type {{message?: string}} */ (e).message ? /** @type {{message?: string}} */ (e).message : e}`;
    }
  };
  /** @param {string} fp */
  const unlinkQuiet = (fp) => {
    try {
      if (!fs.existsSync(fp)) return "absent";
      try {
        fs.chmodSync(fp, 0o666);
      } catch {}
      fs.unlinkSync(fp);
      return "deleted";
    } catch (e) {
      return `error:${e}`;
    }
  };
  /* 备份成功了才允许删。备份失败还照删，等于把用户的配置直接扔掉。 */
  /** @param {string} state @returns {boolean} */
  const canDelete = (state) => state === "saved" || state === "saved-symlink" || state === "absent";
  out.cmdSaved = saveOne(cmdPath);
  out.vbsSaved = saveOne(vbsPath);
  out.cmd = canDelete(out.cmdSaved) ? unlinkQuiet(cmdPath) : `kept:${out.cmdSaved}`;
  out.vbs = canDelete(out.vbsSaved) ? unlinkQuiet(vbsPath) : `kept:${out.vbsSaved}`;

  /* 计划任务探活 + 导出放一起：/Query /XML 一次就能同时回答「在不在」和「内容是什么」，
     比先 /Query 再 /XML 少一次 schtasks 调用，也不会出现「探到存在但导不出来」的中间态。
     注意必须拿 buffer：schtasks 输出到管道时是系统 ANSI（中文机器上是 936），
     直接当 utf8 解会把中文用户名变成 U+FFFD，还原出来就是坏任务。 */
  /** @type {Buffer | null} */
  let taskXmlBuf = null;
  let taskProbeErr = "";
  {
    const r = spawnSync("schtasks", ["/Query", "/TN", "DSH Doctor Supervisor", "/XML"], {
      ...HIDDEN_EXEC,
      /* HIDDEN_EXEC 里带的是 stdio:["ignore","pipe","ignore"]，只覆盖 encoding
         的话 stderr 仍然被丢掉，就分不清「任务不存在」和「查不了」。
         必须显式覆盖 stdio —— 这是唯一能读 stderr 的开关。 */
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "buffer",
      timeout: 15000,
    });
    const stdout = r && r.stdout ? r.stdout : Buffer.alloc(0);
    const stderrBuf = r && r.stderr ? r.stderr : Buffer.alloc(0);
    const okExit = r && !r.error && r.status === 0;
    /* 判「任务不存在」不靠本地化文案：直接看导出内容里有没有 <Task。 */
    const looksLikeTask = okExit && /<Task[\s>]/i.test(decodeSchTasksXml(stdout));
    if (looksLikeTask) {
      taskXmlBuf = stdout;
    } else if (okExit) {
      taskXmlBuf = null;
      taskProbeErr = "xml-without-task-node";
    } else if (r && r.error) {
      taskProbeErr = String((r.error && /** @type {{message?: string}} */ (r.error).message) || r.error);
    } else {
      /* 非零退出：区分「确实没有这个任务」和「查不了」。 */
      const msg = decodeSchTasksXml(stderrBuf).toLowerCase();
      const notFound = /cannot find|找不到|no such|不存在|does not exist|系统找不到/.test(msg);
      taskProbeErr = notFound ? "" : (msg.trim().slice(0, 120) || `exit-${r && r.status}`);
    }
  }
  const taskExists = Boolean(taskXmlBuf);
  if (taskExists) {
    /* 计划任务删掉不好重建：把导出的定义原样存到备份目录。
       落盘写原始字节，不做“解码再编码”——那样中文字节一定走样。 */
    {
      const dir0 = ensureBackupDir();
      if (dir0) {
        try {
          const xmlPath = path.join(dir0, "DSH-Doctor-Supervisor.xml");
          fs.writeFileSync(xmlPath, /** @type {Buffer} */ (taskXmlBuf));
          out.taskExport = xmlPath;
          savedNames.push("DSH-Doctor-Supervisor.xml");
        } catch (e) {
          out.taskExport = "";
          out.taskExportError = String((e && /** @type {{message?: string}} */ (e).message) || e);
        }
      }
    }
    /* XML 没导出成功就别删任务：删了就没法重建。 */
    if (!out.taskExport) {
      out.task = "kept:no-xml";
    } else {
      try {
        execFileSync("schtasks", ["/Delete", "/F", "/TN", "DSH Doctor Supervisor"], {
          ...HIDDEN_EXEC,
          stdio: "ignore",
        });
        out.task = "deleted";
      } catch (e) {
        out.task = `error:${e}`;
      }
    }
  } else {
    out.task = taskProbeErr ? `unknown:${taskProbeErr}` : "absent";
  }

  /* 写清单：还原时只认这份清单里的文件名 + 哈希，别的文件一律不碰。 */
  if (backupDir && savedNames.length) {
    try {
      /** @type {Record<string, {sha256:string,size:number}>} */
      const files = {};
      for (const name of savedNames) {
        const p = path.join(backupDir, name);
        files[name] = { sha256: sha256File(p), size: (fs.statSync(p) || {}).size || 0 };
      }
      fs.writeFileSync(
        path.join(backupDir, DOCTOR_BACKUP_MANIFEST),
        JSON.stringify({ batch: stamp, at: new Date().toISOString(), files }, null, 2) + "\n",
        "utf8",
      );
    } catch (e) {
      out.manifestError = String((e && /** @type {{message?: string}} */ (e).message) || e);
      /* 清单没写成 = 还原时不认这批文件，那删掉就等于永久丢失。
         把已经删掉的同源文件放回去，并让状态反映「没删成」。 */
      for (const { name, from } of savedPairs) {
        try {
          const inBatch = path.join(backupDir, name);
          if (!fs.existsSync(from) && fs.existsSync(inBatch)) {
            fs.copyFileSync(inBatch, from);
            const lower = name.toLowerCase();
            if (lower === "supervisor.cmd") out.cmd = "restored:no-manifest";
            else if (lower === "supervisor.vbs") out.vbs = "restored:no-manifest";
          }
        } catch { /* 放不回去也只能记着 */ }
      }
    }
  }

  /* 什么都没删到、也没备份出东西，就别留空目录；但只要删过东西就必须留着备份。
     探活失败（unknown:）不算「删过东西」——否则干净机器每次 apply 都留一个空批次，
     之后 restore 撞上它报 no-manifest，--revert 又误报「回滚未完全成功」。 */
  const nothingDeleted = out.cmd === "absent" && out.vbs === "absent" && out.task !== "deleted";
  if (backupReady && backupDir && nothingDeleted && savedNames.length === 0) {
    try {
      try { removeTreeNoFollowSync(backupDir); } catch { /* 删不掉不影响主流程 */ }
      out.backup = "";
      backupReady = false;
      backupDir = "";
    } catch { /* ignore */ }
  }
  return out;
}

/* schtasks 的输出编码取决于重定向目标，实测（中文 Windows）：
   - 输出到管道/文件句柄 → 系统 ANSI（936 = GBK），没有 BOM
   - 极少数环境给 UTF-16LE + BOM
   所以不能一律当 UTF-8 解，否则中文用户名会变成 U+FFFD。
   解码顺序：BOM → 零字节分布像 UTF-16 → 最后按 GBK 兜底。
   注意：这个函数只用于「读文本做校验」。落盘一律写原始字节，绝不解码再编码。 */
/** @param {Buffer | Uint8Array | string | null | undefined} buf @returns {string} */
function decodeSchTasksXml(buf) {
  if (!buf) return "";
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), "utf8");
  if (b.length === 0) return "";
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return b.slice(2).toString("utf16le");
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
    const swapped = Buffer.from(b.slice(2));
    if (swapped.length % 2 === 0) swapped.swap16();
    return swapped.toString("utf16le");
  }
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return b.slice(3).toString("utf8");
  /* 无 BOM：偶数位大量 0 基本就是 UTF-16LE 无 BOM。 */
  const head = b.slice(0, Math.min(128, b.length));
  let zeros = 0;
  for (let i = 1; i < head.length; i += 2) if (head[i] === 0) zeros += 1;
  if (head.length > 8 && zeros > head.length / 4) return b.toString("utf16le");
  /* 先按严格 UTF-8 试一次：纯 ASCII/合法 UTF-8 能解出来，含非法序列会抛。 */
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch { /* 不是 UTF-8，继续 */ }
  /* 系统 ANSI。中文机器是 GBK；其它代码页解不对也只是乱码，不会抛。 */
  for (const enc of ["gbk", "gb18030"]) {
    try {
      return new TextDecoder(enc).decode(b);
    } catch { /* 该编码不被支持 */ }
  }
  return b.toString("latin1");
}

/* 计划任务 XML 的结构断言：备份目录是用户可写的，
   /Create /XML 会原样接受里面的 Command / RunLevel / Trigger —— 等于执行任意任务定义。
   只接受「单动作、指向 DSH Doctor、不提权」的那种。 */
/** @param {string} xml @returns {string} */
function validateDoctorTaskXml(xml) {
  const s = String(xml || "");
  if (!/<Task\b/i.test(s)) return "not-a-task-xml";
  const runLevel = (/<RunLevel>([^<]*)</i.exec(s) || [])[1] || "";
  if (/highest/i.test(runLevel)) return "runlevel-escalation";
  /* 只允许单个 Principal。 */
  const principals = [...s.matchAll(/<Principal\b[\s\S]*?<\/Principal>/gi)].length;
  if (principals > 1) return `multiple-principals:${principals}`;
  const cmds = [...s.matchAll(/<Command>([^<]*)</gi)].map((m) => m[1].trim());
  if (cmds.length !== 1) return `unexpected-action-count:${cmds.length}`;

  const localAppDataRaw = String(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local") || "");
  const sysRoot = String(process.env.SystemRoot || process.env.windir || "C:\\Windows");

  /* 路径规范化：这一步是安全边界的核心。
     以前只做 trim + 去引号 + 转小写 + startsWith，`..` 完全不参与解析，
     于是 `%LOCALAPPDATA%\DSH Doctor\..\..\..\..\..\Users\Public\evil.exe` 能直接穿过前缀检查。
     现在：展开环境变量 → path.resolve 真正消掉 . 和 .. → 再去比较。 */
  /** @param {string} raw @returns {string} */
  const resolveNorm = (raw) => {
    let v = String(raw || "").trim();
    /* 剥掉开头的 wscript 开关（//B、//Nologo、//E:xxx）与引号 —— 真实任务都这么写。 */
    v = v.replace(/^(\/\/[A-Za-z]+(?::[^\s"]+)?\s+)+/, "").replace(/^(\/[A-Za-z]+\s+)+/, "");
    v = v.replace(/^"+|"+$/g, "").trim();
    v = v.replace(/%SystemRoot%/gi, sysRoot)
      .replace(/%windir%/gi, sysRoot)
      .replace(/%LOCALAPPDATA%/gi, localAppDataRaw);
    let abs;
    try {
      abs = path.resolve(v);
    } catch {
      abs = v;
    }
    return abs.replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
  };

  const cmdNorm = resolveNorm(cmds[0]);
  const doctorDir = resolveNorm(localAppDataRaw + "\\DSH Doctor"); // 不带尾斜杠

  /* 允许的命令只有两类：
     1) 本机 DSH Doctor 目录下的 supervisor.cmd / supervisor.vbs
     2) 系统目录下的 wscript.exe（参数另外校验） */
  const isSupervisor = Boolean(doctorDir)
    && cmdNorm.startsWith(doctorDir + "/")
    && /\/supervisor\.(cmd|vbs)$/i.test(cmdNorm);
  /* wscript 只认系统目录下那一个：以前是路径尾部正则，
     任意可写目录下造一个 `...\system32\wscript.exe` 就能过白名单。 */
  const sysRootNorm = resolveNorm(`${sysRoot}\\`);
  const isWscript = Boolean(sysRootNorm)
    && (cmdNorm === `${sysRootNorm}/system32/wscript.exe` || cmdNorm === `${sysRootNorm}/syswow64/wscript.exe`);
  if (!isSupervisor && !isWscript) return `unexpected-action:${cmds[0].slice(0, 80)}`;

  /* wscript 只有在真去跑 DSH Doctor 下的 vbs 时才允许。 */
  if (isWscript) {
    const argsRaw = (/<Arguments>([^<]*)</i.exec(s) || [])[1] || "";
    const argNorm = resolveNorm(argsRaw);
    if (!doctorDir || !argNorm.startsWith(doctorDir + "/") || !/\.vbs$/i.test(argNorm)) {
      return "wscript-outside-doctor";
    }
  }
  /* Arguments 里不许有内联脚本/编码参数。 */
  const argsAll = [...s.matchAll(/<Arguments>([^<]*)</gi)].map((m) => m[1]).join(" ");
  if (/(^|[\s>])(-enc|-encodedcommand|-e\s|powershell\b|cmd\s*\/c)/i.test(argsAll)) return "suspicious-arguments";
  return "";
}

/**
 * 把 stubDoctorSupervisor 备份下来的东西放回去。
 * 只在 --revert / --uninstall 时调用；找不到备份就安静返回，不影响回滚主流程。
 *
 * 只认 backup-manifest.json：不在清单里的文件、哈希对不上的文件、白名单之外的名字
 * 一律不落地。还原成功后写 .restored 标记，同一批不会被反复还原。
 */
export function restoreDoctorSupervisor() {
  if (process.platform !== "win32") return { skipped: "not_win32" };
  let root;
  try {
    root = path.join(stateDir(), "doctor-backup");
  } catch {
    return { restored: [], reason: "no-backup" };
  }
  let batches = [];
  try {
    batches = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      /* 按目录名里的时间戳排，别按纯字典序（不补零的 2026-11-9 会排到 2026-11-27 后面）。 */
      .sort((a, b) => {
        const ta = (/^(\d{4}-\d{2}-\d{2}T[\d-]+)/.exec(a) || [])[1] || "";
        const tb = (/^(\d{4}-\d{2}-\d{2}T[\d-]+)/.exec(b) || [])[1] || "";
        if (ta !== tb) return ta < tb ? 1 : -1;
        return a < b ? 1 : -1;
      });
  } catch {
    return { restored: [], reason: "no-backup" };
  }
  if (batches.length === 0) return { restored: [], reason: "no-backup" };
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const dir = path.join(local, "DSH Doctor");
  const restored = [];
  const rejected = [];
  /* 批次不是完整快照：某一批可能只备份到了 supervisor.cmd（另一个文件当时不存在）。
     以前一旦某批还原成功就直接 return，更老批次里的 supervisor.vbs 永远用不到。
     现在按「新批优先、老批只补缺」处理：同名文件由最新的批次负责，
     更老的批次只在目标位置还缺这个文件时才补，绝不覆盖已有内容。 */
  const claimedNames = new Set();
  let usedBatch = "";
  let wroteAny = false;
  let sawRestoredMarker = false;
  let batchIndex = 0;
  for (const batch of batches) {
    const src = path.join(root, batch);
    /* 已经还原过的批次：
       · 不是最新那批 → 更新的批次已经处理过（或全部被拒），到此为止，不再往前翻；
       · 是最新那批 → 不能直接 already-restored：批次不是完整快照（当时不存在的文件
         没进清单），更老批次里独有的缺失文件还要补。把本批清单里的名字认领掉，
         老批次不再碰这些名字，然后继续往前只补缺。 */
    if (fs.existsSync(path.join(src, ".restored"))) {
      try {
        const mf = JSON.parse(fs.readFileSync(path.join(src, DOCTOR_BACKUP_MANIFEST), "utf8"));
        for (const name of Object.keys((mf && mf.files) || {})) claimedNames.add(String(name).toLowerCase());
      } catch { /* 清单读不了，认领失败最多导致老批次重写同名文件 */ }
      if (batchIndex === 0) {
        sawRestoredMarker = true;
        batchIndex += 1;
        continue;
      }
      sawRestoredMarker = true;
      break;
    }
    batchIndex += 1;
    let mf = null;
    try {
      mf = JSON.parse(fs.readFileSync(path.join(src, DOCTOR_BACKUP_MANIFEST), "utf8"));
    } catch {
      /* 没有清单的批次一律不认——这也是挡「往备份目录塞文件」的主要一道门。 */
      rejected.push(`${batch}:no-manifest`);
      continue;
    }
    const entries = mf && mf.files && typeof mf.files === "object" ? Object.entries(mf.files) : [];
    if (entries.length === 0) continue;
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      return { restored, rejected, reason: "dest-not-writable" };
    }
    let wroteSomething = false;
    for (const [name, meta] of entries) {
      const lower = String(name).toLowerCase();
      if (!DOCTOR_BACKUP_ALLOWED.has(lower)) {
        rejected.push(`${batch}:${lower}:not-allowed`);
        continue;
      }
      /* 这个文件名已经被更新的批次处理过了，不再动。 */
      if (claimedNames.has(lower)) continue;
      /* 文件名必须就是纯文件名，不许带路径分隔符。 */
      if (name !== path.basename(name)) {
        rejected.push(`${batch}:${lower}:bad-name`);
        continue;
      }
      const fp = path.join(src, name);
      const wantHash = String((meta && meta.sha256) || "");
      const gotHash = sha256File(fp);
      if (!gotHash) {
        rejected.push(`${batch}:${lower}:missing`);
        continue;
      }
      if (wantHash && gotHash !== wantHash) {
        rejected.push(`${batch}:${lower}:hash-mismatch`);
        continue;
      }
      if (lower !== "dsh-doctor-supervisor.xml") {
        /* 老批次只补缺失：目标处已经有这个文件就别覆盖（那是更新的内容或用户自己改的）。
           见过已还原批（sawRestoredMarker）时同样保护——已还原批虽然没在本轮写东西，
           它还原出的文件同样不该被更老批次覆盖。 */
        const destPath = path.join(dir, name);
        if ((usedBatch || sawRestoredMarker) && fs.existsSync(destPath)) {
          claimedNames.add(lower);
          continue;
        }
      }
      if (lower === "dsh-doctor-supervisor.xml") {
        let xml = "";
        try {
          /* 备份里存的是 schtasks 的原始字节（可能是 GBK），不能当 UTF-8 读。 */
          xml = decodeSchTasksXml(fs.readFileSync(fp));
        } catch {
          rejected.push(`${batch}:${lower}:unreadable`);
          continue;
        }
        const bad = validateDoctorTaskXml(xml);
        if (bad) {
          rejected.push(`${batch}:${lower}:${bad}`);
          continue;
        }
        try {
          execFileSync("schtasks", ["/Create", "/XML", fp, "/TN", "DSH Doctor Supervisor", "/F"], {
            ...HIDDEN_EXEC,
            stdio: "ignore",
          });
          restored.push(`task:${name}`);
          wroteSomething = true;
          claimedNames.add(lower);
        } catch (e) {
          rejected.push(`${batch}:task-create-failed:${String((e && /** @type {{message?: string}} */ (e).message) || e).slice(0, 80)}`);
        }
        continue;
      }
      try {
        fs.copyFileSync(fp, path.join(dir, name));
        restored.push(name);
        wroteSomething = true;
        claimedNames.add(lower);
      } catch (e) {
        rejected.push(`${batch}:${lower}:copy-failed`);
      }
    }
    if (wroteSomething) {
      wroteAny = true;
      usedBatch = usedBatch || batch;
      /* 本批全部成功才写 .restored（partial 下次还能重试失败项）。 */
      const mine = rejected.filter((r) => String(r).startsWith(`${batch}:`));
      if (mine.length === 0) {
        try {
          fs.writeFileSync(path.join(src, ".restored"), new Date().toISOString() + "\n", "utf8");
        } catch { /* 标记写不进去就退化成可重复还原 */ }
      }
    }
  }
  if (!wroteAny) {
    /* 没写任何东西但见过 .restored：等价于旧的 already-restored 语义（成功，无需再动）。 */
    if (sawRestoredMarker) return { restored, rejected, batch: usedBatch || batches[batches.length - 1], reason: "already-restored" };
    return { restored, rejected, reason: rejected.length ? "all-rejected" : "no-backup" };
  }
  const anyRejected = rejected.length > 0;
  return {
    restored,
    rejected,
    batch: usedBatch,
    reason: anyRejected ? "partial" : "ok",
  };
}

// doctor 是独立进程，不加载 hide-console；启动改为 node + bin.js。
export function silenceDoctorSpawnFlash(dshHome = findDshHome()) {
  if (process.platform !== "win32") return "skipped_not_win32";
  const files = listDoctorCliFiles(dshHome);
  if (files.length === 0) return "missing";
  let hit = "missing";
  for (const fp of files) {
    let text;
    try {
      text = fs.readFileSync(fp, "utf8");
    } catch {
      continue;
    }
    let next = text;
    const spawnMarker = "[dsh-kernel] doctor spawn windowsHide";
    const spawnNeedle = 'import { spawn } from "node:child_process";';
    const spawnReplacement =
      'import { spawn as __dshPurgeSpawnOrig } from "node:child_process";\n' +
      "// " + spawnMarker + "\n" +
      "function spawn(file, args, options) {\n" +
      "\tconst hide = (o) => {\n" +
      "\t\tif (o == null) return { windowsHide: true };\n" +
      "\t\tif (typeof o !== \"object\") return o;\n" +
      "\t\treturn { ...o, windowsHide: true };\n" +
      "\t};\n" +
      "\tif (typeof file === \"string\" && /(?:^|[\\\\/])cmd\\.exe$/i.test(file)) {\n" +
      "\t\t// Last-resort: never show a cmd console even if a caller slips through.\n" +
      "\t\toptions = hide(options);\n" +
      "\t}\n" +
      "\tif (args != null && !Array.isArray(args)) return __dshPurgeSpawnOrig(file, hide(args));\n" +
      "\treturn __dshPurgeSpawnOrig(file, args ?? [], hide(options));\n" +
      "}\n";
    if (!next.includes(spawnMarker) && next.includes(spawnNeedle)) {
      next = next.split(spawnNeedle).join(spawnReplacement);
    }

    const specMarker = "[dsh-kernel] dsh.cmd → node bin.js (no cmd.exe)";
    const specNeedle =
      'function dshSpawnSpec(binary, args, platform = process.platform) {\n' +
      '\tif (platform === "win32") {\n' +
      '\t\tif (binary.toLowerCase().endsWith(".cmd") || binary.toLowerCase().endsWith(".bat")) return {\n' +
      '\t\t\tcommand: "cmd.exe",\n' +
      '\t\t\targs: windowsCmdShimArgs(binary, args),\n' +
      '\t\t\twindowsVerbatimArguments: true\n' +
      '\t\t};';
    const specReplacement =
      'function dshSpawnSpec(binary, args, platform = process.platform) {\n' +
      '\tif (platform === "win32") {\n' +
      '\t\tif (binary.toLowerCase().endsWith(".cmd") || binary.toLowerCase().endsWith(".bat")) {\n' +
      '\t\t\t// ' + specMarker + '\n' +
      '\t\t\ttry {\n' +
      '\t\t\t\tconst dir = dirname(binary);\n' +
      '\t\t\t\tconst candidates = [\n' +
      '\t\t\t\t\tjoin(dir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),\n' +
      '\t\t\t\t\tjoin(dir, "..", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),\n' +
      '\t\t\t\t];\n' +
      '\t\t\t\tfor (const c of candidates) if (existsSync(c)) return { command: process.execPath, args: [c, ...args] };\n' +
      '\t\t\t} catch {}\n' +
      '\t\t\treturn {\n' +
      '\t\t\t\tcommand: "cmd.exe",\n' +
      '\t\t\t\targs: windowsCmdShimArgs(binary, args),\n' +
      '\t\t\t\twindowsVerbatimArguments: true\n' +
      '\t\t\t};\n' +
      '\t\t}';
    if (!next.includes(specMarker) && next.includes(specNeedle)) {
      next = next.split(specNeedle).join(specReplacement);
    }

    // doctor 再拉起 profile 时不要继承控制台。
    const stdioMarker = "[dsh-kernel] doctor launch stdio no-inherit";
    const stdioNeedle =
      'const child = spawnDsh(realDsh, options.argv, {\n' +
      '\t\tstdio: [\n' +
      '\t\t\t"inherit",\n' +
      '\t\t\t"inherit",\n' +
      '\t\t\t"pipe"\n' +
      '\t\t],';
    const stdioReplacement =
      'const child = spawnDsh(realDsh, options.argv, {\n' +
      '\t\t// ' + stdioMarker + '\n' +
      '\t\tstdio: [\n' +
      '\t\t\t"ignore",\n' +
      '\t\t\t"ignore",\n' +
      '\t\t\t"pipe"\n' +
      '\t\t],\n' +
      '\t\twindowsHide: true,';
    if (!next.includes(stdioMarker) && next.includes(stdioNeedle)) {
      next = next.split(stdioNeedle).join(stdioReplacement);
    }

    if (next === text) {
      /* 第 6 轮 B2：三个 marker 必须全在才算"已打过"。以前用 ||，
         只打上一处就判 already，剩下两处永远补不上（stdio 控制台照旧继承）。 */
      if (text.includes(spawnMarker) && text.includes(specMarker) && text.includes(stdioMarker)) {
        hit = worseLiangshenHit(hit, "already");
      } else {
        hit = worseLiangshenHit(hit, "pattern_miss");
      }
      continue;
    }
    try {
      atomicWriteSync(fp, next, "utf8");
      hit = worseLiangshenHit(hit, "patched");
    } catch (e) {
      hit = worseLiangshenHit(hit, `error:${e}`);
    }
  }
  return hit;
}

// 市场重启不要走 powershell / dsh.cmd。
export function silenceDshmarketRestartFlash(dshHome = findDshHome()) {
  if (process.platform !== "win32") return "skipped_not_win32";
  const marker = "[dsh-kernel] market restart → node bin.js (no powershell/dsh.cmd)";
  const importNeedle = "import { tmpdir } from 'node:os';\nimport { join } from 'node:path';";
  const importReplacement =
    "import { existsSync } from 'node:fs';\n" +
    "import { tmpdir } from 'node:os';\n" +
    "import { dirname, join } from 'node:path';";
  const needle =
    "export function respawnInvocation(launch, platform = process.platform) {\n" +
    "    if (platform !== 'win32') {\n" +
    "        return { file: launch.file, args: launch.args, viaShell: launch.viaShell, detached: true };\n" +
    "    }\n";
  const replacement =
    "export function respawnInvocation(launch, platform = process.platform) {\n" +
    "    if (platform !== 'win32') {\n" +
    "        return { file: launch.file, args: launch.args, viaShell: launch.viaShell, detached: true };\n" +
    "    }\n" +
    "    // " + marker + "\n" +
    "    {\n" +
    "        const resolveBin = (file) => {\n" +
    "            try {\n" +
    "                if (typeof file === 'string' && /[\\\\/]bin\\.js$/i.test(file) && existsSync(file))\n" +
    "                    return { file: nodeExecutable(), args: launch.args, viaShell: false, detached: true };\n" +
    "                const dir = typeof file === 'string' ? dirname(file) : '';\n" +
    "                const candidates = [\n" +
    "                    join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),\n" +
    "                    join(dir, '..', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),\n" +
    "                ];\n" +
    "                for (const c of candidates) if (existsSync(c))\n" +
    "                    return { file: nodeExecutable(), args: [c, ...launch.args], viaShell: false, detached: true };\n" +
    "            } catch {}\n" +
    "            return null;\n" +
    "        };\n" +
    "        if (!launch.viaShell) {\n" +
    "            const hit = resolveBin(launch.args?.find?.((a) => typeof a === 'string' && /[\\\\/]bin\\.js$/i.test(a)) || launch.file);\n" +
    "            if (hit) return hit;\n" +
    "            return { file: launch.file, args: launch.args, viaShell: false, detached: true };\n" +
    "        }\n" +
    "        const shim = /\\.(?:cmd|bat)$/iu.test(launch.file) ? launch.file : `${launch.file}.cmd`;\n" +
    "        const hit = resolveBin(shim);\n" +
    "        if (hit) return hit;\n" +
    "    }\n";
  const files = listDshmarketRestartFiles(dshHome);
  if (files.length === 0) return "missing";
  let hit = "missing";
  for (const fp of files) {
    let text;
    try {
      text = fs.readFileSync(fp, "utf8");
    } catch {
      continue;
    }
    let next = text;
    if (!next.includes("existsSync") && next.includes(importNeedle)) {
      next = next.replace(importNeedle, importReplacement);
    }
    if (next.includes(marker)) {
      hit = worseLiangshenHit(hit, "already");
      if (next !== text) {
        try {
          atomicWriteSync(fp, next, "utf8");
        } catch (e) {
          hit = worseLiangshenHit(hit, `error:${e}`);
        }
      }
      continue;
    }
    if (!next.includes(needle)) {
      hit = worseLiangshenHit(hit, "pattern_miss");
      continue;
    }
    next = next.replace(needle, replacement);
    if (next === text) {
      hit = worseLiangshenHit(hit, "pattern_miss");
      continue;
    }
    try {
      atomicWriteSync(fp, next, "utf8");
      hit = worseLiangshenHit(hit, "patched");
    } catch (e) {
      hit = worseLiangshenHit(hit, `error:${e}`);
    }
  }
  return hit;
}

/** @param {string} dshHome @returns {string[]} */
function listDshmarketRestartFiles(dshHome) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} fp */
  const push = (fp) => {
    if (fp && isFile(fp) && !out.includes(fp)) out.push(fp);
  };
  const profilesRoot = path.join(dshHome, "profiles");
  push(path.join(profilesRoot, "web", "node_modules", "dshmarket", "lib", "restart.js"));
  push(path.join(profilesRoot, "desktop", "node_modules", "dshmarket", "lib", "restart.js"));
  if (isDir(profilesRoot)) {
    try {
      for (const name of fs.readdirSync(profilesRoot)) {
        push(path.join(profilesRoot, name, "node_modules", "dshmarket", "lib", "restart.js"));
      }
    } catch {}
  }
  return out;
}

/** @param {string} dshHome @returns {string[]} */
function listDoctorCliFiles(dshHome) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} fp */
  const push = (fp) => {
    if (fp && isFile(fp) && !out.includes(fp)) out.push(fp);
  };
  const profilesRoot = path.join(dshHome, "profiles");
  push(path.join(profilesRoot, "web", "node_modules", "@linxin666", "dsh-doctor", "lib", "cli.mjs"));
  push(path.join(profilesRoot, "desktop", "node_modules", "@linxin666", "dsh-doctor", "lib", "cli.mjs"));
  // dsh-web-all 嵌套副本。
  push(path.join(profilesRoot, "web", "node_modules", "@linxin666", "dsh-web-all", "node_modules", "@linxin666", "dsh-doctor", "lib", "cli.mjs"));
  if (isDir(profilesRoot)) {
    try {
      for (const ent of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const base = path.join(profilesRoot, ent.name, "node_modules", "@linxin666", "dsh-doctor", "lib", "cli.mjs");
        push(base);
      }
    } catch {}
  }
  return out;
}

export function applyRuntimeEnv() {
  if (!String(process.env.DSH_HOME || "").trim()) {
    for (const cand of desktopDshHomeGuesses()) {
      if (!isDshHomeDir(cand)) continue;
      process.env.DSH_HOME = cand;
      break;
    }
  }
  // 启动时可能尚未组完依赖；Apply 时清掉失败缓存再探。
  if (memo.ai.ready && !memo.ai.value) memo.ai = { ready: false, value: null };
  if (process.env.DSH_PERMISSION_MODE === "danger-full-access") {
    delete process.env.DSH_PERMISSION_MODE;
  }
  if (!String(process.env.DSH_DESKTOP_INSTALL || "").trim()) {
    try {
      const fp = path.join(stateDir(), "desktop-install.txt");
      if (/** @type {typeof nodeFs} */ (hostFs).existsSync(fp)) {
        const line = /** @type {typeof nodeFs} */ (hostFs).readFileSync(fp, "utf8").split(/\r?\n/).map((/** @type {string} */ s) => s.trim()).find(Boolean);
        if (line) process.env.DSH_DESKTOP_INSTALL = line;
      }
    } catch {
      // 非致命
    }
  }
  return {
    DSH_PERMISSION_MODE: process.env.DSH_PERMISSION_MODE || "(unset — UI/session controls mode)",
    DSH_HOME: process.env.DSH_HOME || "",
  };
}

/** @param {NodeJS.ProcessEnv} [base] @returns {NodeJS.ProcessEnv} */
export function envForDetachedSpawn(base = process.env) {
  const env = { ...base };
  delete env.DSH_PERMISSION_MODE;
  delete env.DSH_KERNEL_RESTART;
  return env;
}

/** @param {string} prefix @returns {string[]} */
/** @param {string | null} prefix @returns {string[]} */
export function launcherDirsOf(prefix) {
  if (!prefix) return [];
  const n = path.normalize(prefix);
  if (path.basename(n) === "bin") return [n];
  return [n, path.join(n, "bin")];
}

function guessedPrefixDirs() {
  const home = os.homedir();
  const appdata = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const localapp = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  return [
    path.join(home, "npm-global"),
    path.join(appdata, "npm"),
    path.join(localapp, "npm"),
    path.join(home, ".npm-global"),
    "/usr/local",
    "/usr",
  ];
}

function guessedShimDirs() {
  const prefixGuesses = guessedPrefixDirs();
  return [
    ...prefixGuesses,
    ...prefixGuesses.map((p) => path.join(p, "bin")),
    "/usr/local/bin",
    "/usr/bin",
  ];
}

function nestedAiPath() {
  return path.join("@deepseek-ai", "dsh", "node_modules", "@deepseek-ai");
}

// .modules.yaml 或 .pnpm 才当 pnpm；npm/yarn/bun 不走 hoist。
/** @param {string} nmDir @returns {boolean} */
function isPnpmNodeModules(nmDir) {
  if (!nmDir || !isDir(nmDir)) return false;
  return isFile(path.join(nmDir, ".modules.yaml")) || isDir(path.join(nmDir, ".pnpm"));
}

/** @param {string} root @returns {string | null} */
function pnpmVirtualStoreDir(root) {
  if (!root) return null;
  const nm = path.join(root, "node_modules");
  if (!isPnpmNodeModules(nm)) return null;
  const yaml = path.join(nm, ".modules.yaml");
  if (isFile(yaml)) {
    try {
      const text = fs.readFileSync(yaml, "utf8");
      const m = text.match(/^virtualStoreDir:\s*(.+)$/m);
      if (m) {
        // M35:先剥 ` # comment` 再剥引号。pnpm 的 .modules.yaml 可能带尾注释。
        let raw = m[1].replace(/\s+#.*$/, "").trim();
        raw = raw.replace(/^['"]|['"]$/g, "");
        if (raw) return path.isAbsolute(raw) ? path.normalize(raw) : path.normalize(path.join(root, raw));
      }
    } catch {}
  }
  const fallback = path.join(nm, ".pnpm");
  return isDir(fallback) ? fallback : null;
}

/** @param {string} base @returns {string | null} */
function pnpmProjectRootNear(base) {
  if (!base) return null;
  let dir = path.normalize(base);
  for (let i = 0; i < 4; i++) {
    const nm = path.basename(dir) === "node_modules" ? dir : path.join(dir, "node_modules");
    if (isPnpmNodeModules(nm)) {
      return path.basename(dir) === "node_modules" ? path.dirname(dir) : dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** @param {string} base @returns {string[]} */
function pnpmHoistAiBases(base) {
  const project = pnpmProjectRootNear(base);
  if (!project) return [];
  const store = pnpmVirtualStoreDir(project);
  if (!store) return [];
  return [path.join(store, "node_modules", "@deepseek-ai")];
}

/** @param {string} base @returns {string[]} */
/** @param {string | null} base @returns {string[]} */
function aiBaseGuessesFor(base) {
  if (!base) return [];
  const nested = nestedAiPath();
  return [
    path.join(base, "node_modules", nested),
    path.join(base, "lib", "node_modules", nested),
    path.join(base, "node_modules", "@deepseek-ai"),
    path.join(base, "lib", "node_modules", "@deepseek-ai"),
    path.join(base, "..", "lib", "node_modules", nested),
    path.join(base, "..", "node_modules", nested),
    ...pnpmHoistAiBases(base),
  ];
}

/** @param {string} dir @returns {boolean} */
export function isDshHomeDir(dir) {
  if (!dir || !isDir(dir)) return false;
  const base = path.basename(path.normalize(dir)).toLowerCase();
  return base === ".dsh" || base === "dsh-home";
}

/** @param {string} dir @returns {boolean} */
function homeHasHarnessData(dir) {
  if (!dir || !isDir(dir)) return false;
  return isFile(path.join(dir, "prompt-inject.md"))
    || isDir(path.join(dir, "profiles"))
    || isFile(path.join(dir, "cordis.patch.yml"));
}

function desktopHomeCandidates() {
  /** @type {string[]} */
  const out = [];
  /** @param {string} dir */
  const push = (dir) => {
    if (!dir) return;
    const root = path.normalize(dir);
    out.push(root);
    out.push(path.join(root, ".dsh"));
    out.push(path.join(root, "dsh-home"));
  };
  try {
    const exe = desktop.findDesktopAppExecutable();
    if (exe) push(path.dirname(exe));
  } catch { /* ignore */ }
  try {
    if ((/** @type {NodeJS.Process & { resourcesPath?: string }} */ (process)).resourcesPath) push(path.dirname(path.normalize((/** @type {NodeJS.Process & { resourcesPath?: string }} */ (process)).resourcesPath)));
  } catch { /* ignore */ }
  try {
    for (const root of desktop.listDesktopInstallRoots()) push(root);
  } catch { /* ignore */ }
  for (const guess of desktopDshHomeGuesses()) out.push(guess);
  const seen = new Set();
  return out.filter((item) => {
    const key = path.normalize(item).replace(/\\/g, "/").toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** @param {string | null} shimDir @param {string | null} prefix @returns {string | null} */
export function portableHomeFromLauncher(shimDir, prefix) {
  const bases = [];
  if (shimDir) {
    bases.push(shimDir, path.join(shimDir, ".."), path.join(shimDir, "..", ".."));
  }
  if (prefix) {
    bases.push(prefix, path.join(prefix, ".."));
  }
  const seen = new Set();
  for (const base of bases) {
    const cand = path.normalize(path.join(base, ".dsh"));
    if (seen.has(cand)) continue;
    seen.add(cand);
    if (isDshHomeDir(cand)) return cand;
  }
  return null;
}

function desktopDshHomeGuesses() {
  const home = os.homedir();
  // L32:按 platform 过滤。Linux 下不该出 macOS/Windows 路径,否则 isDshHomeDir 一堆噪声。
  if (process.platform === "darwin") {
    return [path.join(home, "Library", "Application Support", "DeepSeek Harness", "dsh-home")];
  }
  if (process.platform === "win32") {
    const appdata = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const localapp = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return [
      path.join(appdata, "DeepSeek Harness", "dsh-home"),
      path.join(localapp, "DeepSeek Harness", "dsh-home"),
    ];
  }
  // linux 默认空,官方桌面壳没有 linux 官方分发
  return [];
}

// DSH_HOME → 桌面进程旁 .dsh/dsh-home → 启动器旁 .dsh → ~/.dsh
// 不写死盘符；桌面端不借用 Web 启动器旁的主目录。
/** @param {{env?: NodeJS.ProcessEnv, shimDir?: string | null, prefix?: string | null}} [options] @returns {string} */
export function findDshHome(options = {}) {
  const env = options.env ?? process.env;
  const fromEnv = env.DSH_HOME;
  if (fromEnv && String(fromEnv).trim()) {
    /* 环境变量可能带 `~`、`%LOCALAPPDATA%` 或写成相对路径（注入的 node shim
       就会把从 argv 推出来的相对路径写进 DSH_HOME）。以前只 normalize 就返回，
       下游 guardDir 要求绝对路径 → 抛错 → arm() 返回 null → **守卫静默不武装**：
       apply 成功、宿主起不来时没有任何自动回滚，日志里却只写一句「armed」。
       在边界统一展开：`%VAR%` → 首段 `~` → resolve。 */
    let v = String(fromEnv).trim();
    v = v.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, name) => {
      const got = env[name] ?? process.env[name];
      return got ? String(got) : m;
    });
    if (/^~($|[\\/])/.test(v)) v = path.join(os.homedir(), v.slice(1));
    try {
      return path.normalize(path.resolve(v));
    } catch {
      return path.normalize(v);
    }
  }
  const desktopHost = adapterFor(detectSurface(options)) === "desktop";
  if (desktopHost) {
    /** @type {string[]} */
    const found = [];
    for (const cand of desktopHomeCandidates()) {
      if (isDshHomeDir(cand)) found.push(path.normalize(cand));
    }
    const unix = path.normalize(path.join(os.homedir(), ".dsh"));
    const usable = found.find((cand) => homeHasHarnessData(cand));
    if (usable) return usable;
    if (isDir(unix) && homeHasHarnessData(unix)) return unix;
    if (found.length) return found[0];
  }
  const shimDir = options.shimDir !== undefined ? options.shimDir : findShimDir();
  const prefix = options.prefix !== undefined ? options.prefix : findNpmPrefix();
  if (!desktopHost) {
    const portable = portableHomeFromLauncher(shimDir, prefix);
    if (portable) return portable;
  }
  const unix = path.join(os.homedir(), ".dsh");
  if (isDir(unix)) return unix;
  const wslWin = findWslWindowsDshHome(env);
  if (wslWin) return wslWin;
  return unix;
}

function findWslWindowsDshHome(env = process.env) {
  if (process.platform !== "linux") return "";
  const rel = env.WSL_DISTRO_NAME || env.WSLENV;
  if (!rel && !isDir("/mnt/c/Users")) return "";
  const users = "/mnt/c/Users";
  if (!isDir(users)) return "";
  let names = [];
  try {
    names = fs.readdirSync(users);
  } catch {
    return "";
  }
  for (const name of names) {
    if (name === "Public" || name === "Default" || name === "Default User" || name === "All Users") continue;
    const cand = path.join(users, name, ".dsh");
    if (isDir(cand)) return path.normalize(cand);
  }
  return "";
}

export function findNpmPrefix() {
  return remember("prefix", () => {
    const fromPath = pathEnvDirs().filter(dirHasDshLauncher);
    const collected = collectDirs([
      ...fromPath.map((dir) => (path.basename(dir) === "bin" ? path.dirname(dir) : dir)),
      ...guessedPrefixDirs(),
    ]);
    const withDsh = collected.filter((p) => launcherDirsOf(p).some(dirHasDshLauncher));
    if (withDsh[0]) return withDsh[0];
    const fromNpm = collectDirs([
      npmQuery(["prefix", "-g"]),
      npmQuery(["config", "get", "prefix"]),
    ]);
    const npmHit = fromNpm.filter((p) => launcherDirsOf(p).some(dirHasDshLauncher));
    return npmHit[0] || fromNpm[0] || collected[0] || null;
  });
}

/** 桌面官方 CLI：resources/runtime/cli/bin 里的 dsh.cmd / dsh.ps1 / dsh。 */
export function findDesktopShimDir() {
  return remember("desktopShim", () => {
    const exe = desktop.findDesktopAppExecutable({ discover: false });
    if (exe) {
      const resources = desktop.resourcesDirForExecutable(exe);
      const cliBin = resources ? path.join(resources, "runtime", "cli", "bin") : "";
      if (cliBin && isDir(cliBin)) return path.normalize(cliBin);
    }
    const sealed = listDesktopCommandRuntimeDirs();
    return sealed.find(dirHasDshLauncher) || sealed[0] || null;
  });
}

export function findShimDir() {
  return remember("shim", () => {
    const fromPath = pathEnvDirs().find(dirHasDshLauncher);
    if (fromPath) return path.normalize(fromPath);
    const prefixHit = launcherDirsOf(findNpmPrefix()).find(dirHasDshLauncher);
    if (prefixHit) return path.normalize(prefixHit);
    // Windows 不跑 where.exe，部分宿主仍会闪控制台。
    const locateBin = isWindows
      ? ""
      : execFileText("/bin/sh", ["-c", "command -v dsh || which dsh"]);
    const located = locateBin
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((hit) => path.dirname(hit));
    const candidates = collectDirs([...located, ...guessedShimDirs()]);
    return candidates.find(dirHasDshLauncher) || null;
  });
}

export function listShimDirsForPatch() {
  if (adapterFor(detectSurface()) === "desktop") return [];
  return collectDirs([
    findShimDir(),
    ...listDesktopCommandRuntimeDirs(),
    ...launcherDirsOf(findNpmPrefix()),
    ...pathEnvDirs(),
  ])
    .filter(dirHasDshLauncher)
    .filter((dir) => !isDesktopCommandRuntimeDir(dir));
}

/** @param {string} child @param {string} root @returns {boolean} */
function pathIsUnder(child, root) {
  const c = path.normalize(String(child || "")).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const r = path.normalize(String(root || "")).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (!c || !r || /^[a-z]:$/.test(r)) return false;
  return c === r || c.startsWith(`${r}/`);
}

function findAiBaseDesktop() {
  const exe = desktop.findDesktopAppExecutable();
  const owned = exe
    ? desktop.resolveDesktopAiBase({
      execPath: exe,
      resourcesPath: path.join(path.dirname(exe), "resources"),
      argv: [],
      env: {},
    })
    : "";
  const envBase = String(process.env.DSH_BASE || "").trim();
  if (envBase) {
    const p = path.normalize(envBase);
    const officialProc = desktop.isOfficialHarnessExecutable(process.execPath);
    const underOwned = Boolean(owned && exe && pathIsUnder(p, path.dirname(exe)));
    if (isAiBase(p) && underOwned) return p;
    if (isAiBase(p) && !owned && !officialProc && desktop.isInsideDesktopInstall(p)) return p;
  }
  if (owned) return owned;
  // 当前进程就是官方 exe：只认这份安装的 resources/app。
  // 主目录旁边另一份也叫 DeepSeek Harness 的目录不是这次要洗的宿主。
  if (desktop.isOfficialHarnessExecutable(process.execPath)) return null;
  const resolved = desktop.resolveDesktopAiBase();
  if (resolved) return resolved;
  /** @type {string[]} */
  const starts = [];
  if (process.argv[1]) {
    try { starts.push(path.resolve(process.argv[1])); } catch {}
  }
  if ((/** @type {NodeJS.Process & { resourcesPath?: string }} */ (process)).resourcesPath) starts.push(path.normalize((/** @type {NodeJS.Process & { resourcesPath?: string }} */ (process)).resourcesPath));
  if (process.execPath) starts.push(path.dirname(process.execPath));
  try { starts.push(path.resolve(process.cwd())); } catch {}
  if (process.env.DSH_HOME) starts.push(path.normalize(process.env.DSH_HOME));
  for (const start of starts) {
    try {
      const hit = walkAncestorsForAiBase(isDir(start) ? start : path.dirname(start));
      if (hit && desktop.isInsideDesktopInstall(hit)) return hit;
    } catch {}
  }
  return null;
}

function findAiBaseWeb() {
  const env = process.env.DSH_BASE;
  if (env && env.trim()) {
    const p = path.normalize(env.trim());
    if (isAiBase(p) && !desktop.isInsideDesktopInstall(p)) return p;
  }

  const fromProcess = findAiBaseFromRunningProcess();
  if (fromProcess && !desktop.isInsideDesktopInstall(fromProcess)) return fromProcess;

  const fromHome = findAiBaseFromDshHome(findDshHome());
  if (fromHome && !desktop.isInsideDesktopInstall(fromHome)) return fromHome;

  const nested = nestedAiPath();
  const prefix = findNpmPrefix();
  const shim = findShimDir();
  /** @type {string[]} */
  const search = [];
  for (const base of [prefix, ...launcherDirsOf(prefix), shim]) {
    search.push(...aiBaseGuessesFor(base));
  }
  for (const cand of search) {
    if (cand && isAiBase(cand) && !desktop.isInsideDesktopInstall(cand)) return path.normalize(cand);
  }
  const npmRoot = npmQuery(["root", "-g"]);
  for (const cand of [path.join(npmRoot, nested), path.join(npmRoot, "@deepseek-ai")]) {
    if (cand && isAiBase(cand) && !desktop.isInsideDesktopInstall(cand)) return path.normalize(cand);
  }

  const needle = path.join("node_modules", nested);
  // F16:递归兜底扫描按设计只是「上面所有便宜探测都落空」后的最后手段(容器 / 非标准布局)。
  // 桌面宿主上 resources/app 就是权威宿主,官方文档也要求 desktop 与 web 两个 profile 分开应用,
  // 而实测这次扫描要 16 s、遍历 6 万个目录、结果为空 —— 纯启动负担。
  // 需要桌面端也做深度扫描时设 DSH_KERNEL_DEEP_AIBASE_SCAN=1。
  if (detectSurface() === "desktop" && String(process.env.DSH_KERNEL_DEEP_AIBASE_SCAN || "").trim() !== "1") {
    return null;
  }
  // #91:三个兜底根(DSH_HOME / DSH_HOME/.. / $HOME)在容器/非标准布局下常撞到同一目录,
  // 原来会把 $HOME 整个扫两遍。normalize+Set 去重后至少省掉重复的几万个 readdir。
  const scannedRoots = new Set();
  // F14:兜底三根的目录递归是每次启动最大的一次 fs 突发(实测 94 s / 十万次调用)。
  // 这一段内本进程不会改动文件系统,所以开启 asar 判定缓存,
  // 把每次 fs 调用的 12 层向上探测摊掉。作用域结束缓存即失效。
  return withFsProbeCache(() => {
    const budget = aiBaseScanBudget();
    for (const sr of [findDshHome(), path.join(findDshHome(), ".."), os.homedir()]) {
      if (!sr) continue;
      const rootKey = path.normalize(sr);
      if (scannedRoots.has(rootKey)) continue;
      scannedRoots.add(rootKey);
      const found = findAiBaseRecursive(rootKey, needle, 0, undefined, undefined, budget);
      if (found && !desktop.isInsideDesktopInstall(found)) return found;
    }
    return null;
  });
}

/** 一次 Apply 要打到的全部 @deepseek-ai 插件根（Web/CLI npm-global + 桌面 resources/app 等）。 */
/** @param {{discover?: boolean}} [options] @returns {string[]} */
export function enumeratePatchAiBases(options = {}) {
  /** @type {Set<string>} */
  const keys = new Set();
  /** @type {string[]} */
  const out = [];
  const discover = options.discover === true;
  /** @param {string | null} p */
  const add = (p) => {
    if (!p) return;
    const n = path.normalize(p);
    if (!isAiBase(n)) return;
    // M37:realpath 归一化,避免 symlink / junction 两条路径打成两套。
    // 第 4 轮 P2：fs 是 hostFs 包装，上面不一定有 realpathSync.native（会抛 TypeError 被吞、去重失效）。
    // 直接用真实磁盘 nodeFs，与本文件其它直连先例一致。
    let real = n;
    try { real = nodeFs.realpathSync.native(n); } catch { try { real = nodeFs.realpathSync(n); } catch { /* 保持 n */ } }
    const k = String(real).replace(/\\/g, "/").toLowerCase();
    if (keys.has(k)) return;
    keys.add(k);
    out.push(n);
  };
  /* 已记录的宿主必须参与枚举：gatherState / revert 都走 findAiBase()，它会读
     上次记录的宿主；而这里以前只看"发现"路径。结果是某些环境（proot / 免安装布局）
     下 apply 一个宿主都找不到、点了没反应，revert 却能工作。
     记录值同样要过 isAiBase 与备份副本判定，不能因此把补丁打到备份上。 */
  const recorded = (() => { try { return recordedAiBase(); } catch { return ""; } })();
  if (recorded && !isBackupCopyAiBase(recorded)) add(recorded);
  add(findAiBaseWeb());
  add(findAiBaseDesktop());
  for (const root of desktop.listDesktopPackageRoots({ discover })) add(root);
  const env = String(process.env.DSH_BASE || "").trim();
  if (env) add(path.normalize(env));
  add(findAiBaseFromDshHome(findDshHome()));
  return out;
}

const APPLY_STATUS_RANK = {
  failed: 0,
  read_error: 1,
  pattern_not_found: 2,
  /* partial（半套落地）必须单独占位：漏排会落到默认 0，与 failed 同权，
     多宿主合并时"一台硬失败 + 一台半套"会被判成 failed 或取决于宿主顺序。 */
  partial: 3,
  missing_file: 4,
  applied: 5,
  already: 6,
  na: 7,
  skipped: 8,
};

/** 多宿主 apply 时合并 patch 行：取各宿主上「最差」状态。 */
/** @typedef {keyof typeof APPLY_STATUS_RANK} ApplyStatus */
/** @typedef {{patch_id?: number, id?: number, status: string, [key: string]: unknown}} ApplyReport */
/** @param {Array<Array<ApplyReport>>} reports @returns {ApplyReport[]} */
export function mergeApplyReports(reports) {
  const flat = reports.flat();
  /** @type {Map<number, ApplyReport>} */
  const byId = new Map();
  for (const row of flat) {
    const id = /** @type {number} */ (row.patch_id ?? row.id);
    const prev = byId.get(id);
    const rank = APPLY_STATUS_RANK[/** @type {ApplyStatus} */ (row.status)] ?? 0;
    const prevRank = prev ? (APPLY_STATUS_RANK[/** @type {ApplyStatus} */ (prev.status)] ?? 0) : 99;
    if (!prev || rank < prevRank) byId.set(id, { ...row, patch_id: id });
  }
  return [...byId.values()].sort((a, b) => (a.patch_id ?? 0) - (b.patch_id ?? 0));
}

/** @param {unknown} hosts @returns {boolean} */
export function allPatchHostsWritten(hosts) {
  return Array.isArray(hosts) && hosts.length > 0 && hosts.every((h) => h.hostWritten === true);
}

/** @param {string | null} aiBase @param {{forApply?: boolean}} [options] @returns {Promise<string | null>} */
async function resolveAiBaseForApply(aiBase, options = {}) {
  if (!aiBase) return null;
  if (!desktop.isInsideDesktopInstall(aiBase)) return aiBase;
  try {
    const located = await resolveOfficialAiBase(aiBase, { forApply: options.forApply === true });
    return located?.aiBase || aiBase;
  } catch {
    return aiBase;
  }
}


/**
 * 多宿主应用的事务外壳（R-07）。
 *
 * 语义：
 *   · 逐台应用，边应用边记录"这台在本次之前是否干净"；
 *   · 中途抛错 → 只回滚**本次之前干净**的那些宿主（本来就有补丁的绝不动，
 *     否则会把用户原有状态一起抹掉）；
 *   · 回滚本身失败也要收集上报，不能静默；
 *   · 错误对象上挂 rollback，供 CLI / 面板展示。
 */

/** 把 withHostRollback 的错误转成给人看的几行（CLI / 面板共用）。 */
/** @param {{rollback?: {rolled?: string[], skipped?: string[], partial?: Array<[string, number]>, failed?: Array<[string, string]>}} | null} err @returns {string[]} */
export function formatRollbackHint(err) {
  const rb = err && err.rollback;
  /** @type {string[]} */
  const lines = [];
  if (!rb) return lines;
  if (rb.rolled && rb.rolled.length) {
    lines.push(`已回滚 ${rb.rolled.length} 台宿主：${rb.rolled.join("、")}`);
    lines.push("回滚后请重启 dsh，让已加载的旧版本卸载。");
  }
  if (rb.skipped && rb.skipped.length) {
    lines.push(`未回滚 ${rb.skipped.length} 台（本次之前就有补丁，动它们会把你原有状态一起抹掉）：${rb.skipped.join("、")}`);
  }
  for (const [p, n] of rb.partial || []) lines.push(`部分还原：${p} —— 有 ${n} 个文件被跳过（可能已被改动）`);
  for (const [p, e] of rb.failed || []) lines.push(`回滚失败：${p} —— ${e}`);
  return lines;
}

/**
 * @param {Array<string | {aiBase: string}>} hosts
 * @param {(aiBase: string) => unknown} applyOne
 * @param {(aiBase: string) => Promise<{errors?: unknown[], skipped?: unknown[]}> | {errors?: unknown[], skipped?: unknown[]}} revertOne
 * @param {(aiBase: string) => unknown} [isClean]
 * @param {(aiBase: string) => unknown} [hasChanges]
 */
export async function withHostRollback(hosts, applyOne, revertOne, isClean, hasChanges) {
  /** @type {Array<{aiBase:string,wasClean:boolean}>} */
  const applied = [];
  try {
    for (const host of hosts) {
      const aiBase = typeof host === "string" ? host : host.aiBase;
      /* 先登记、再应用：applyOne 改了一部分文件后才抛错时，这台也必须在回滚候选里，
         否则会留下"改了一半"的宿主（R-07R）。clean 状态在应用前判定。 */
      let clean = true;
      if (typeof isClean === "function") {
        try { clean = (await isClean(aiBase)) !== false; } catch { clean = false; }
      }
      applied.push({ aiBase, wasClean: clean });
      await applyOne(aiBase);
    }
    return { ok: true, hosts: applied };
  } catch (e) {
    /** @type {string[]} */
    const rolled = [];
    /** @type {string[]} */
    const skipped = [];
    /** @type {Array<[string,string]>} */
    const failed = [];
    /** @type {Array<[string,number]>} */
    const partial = [];
    for (const h of applied.slice().reverse()) {
      if (!h.wasClean) { skipped.push(h.aiBase); continue; }
      /* 这台其实没被改动过（apply 在写文件之前就抛了）→ 没必要回滚，
         否则旁边的旧 .bak 可能被当成"原文"盖回去（R-07R2）。 */
      try {
        if (typeof hasChanges === "function" && !(await hasChanges(h.aiBase))) {
          continue;
        }
      } catch { /* 判不出来就按需要回滚处理 */ }
      try {
        /* revertOne 失败时不抛，而是把错误写进返回值（revertAll 的契约），
           所以必须看返回值，否则"回滚失败"会被报成"已回滚"（R-07R）。 */
        const res = await revertOne(h.aiBase);
        const errs = res && Array.isArray(res.errors) ? res.errors : [];
        const skips = res && Array.isArray(res.skipped) ? res.skipped : [];
        if (errs.length) {
          failed.push([h.aiBase, errs.map((x) => (Array.isArray(x) ? x[1] : String(x))).join("；").slice(0, 200)]);
        } else if (skips.length) {
          partial.push([h.aiBase, skips.length]);
          rolled.push(h.aiBase);
        } else {
          rolled.push(h.aiBase);
        }
      } catch (err) {
        failed.push([h.aiBase, String(err && /** @type {{message?: string}} */ (err).message ? /** @type {{message?: string}} */ (err).message : err)]);
      }
    }
    const detail = rolled.length ? `已回滚 ${rolled.length} 台：${rolled.join("、")}` : "没有需要回滚的宿主";
    const err = new Error(`${e && /** @type {{message?: string}} */ (e).message ? /** @type {{message?: string}} */ (e).message : String(e)}（多宿主应用失败，${detail}${failed.length ? `；回滚失败 ${failed.length} 台` : ""}${partial.length ? `；${partial.length} 台部分还原` : ""}）`);
    (/** @type {Error & {rollback?: unknown}} */ (err)).rollback = { rolled, skipped, failed, partial };
    throw err;
  }
}

/* 跨进程应用锁：两个宿主/CLI 同时 apply 会互相覆盖备份与写入。
   O_EXCL 建锁；锁主已死（或锁文件根本读不出 pid）视为残留，清掉重抢。
   不再用「超过 N 分钟就抢」——那会把慢盘上跑着的正常 apply 抢走。 */
const APPLY_LOCK_NAME = "apply.lock";
let applyLockDepth = 0;

/** @param {number} pid @returns {boolean} */
function pidRunning(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return /** @type {{code?: string}} */ (e).code === "EPERM"; }
}

export function acquireApplyLock(home = findDshHome()) {
  /* 同进程也只允许一个应用任务：面板的 apply / reapply 是两个 op，
     SELF_OP_INFLIGHT 只按 op 去重，挡不住它们同时跑。这里直接拒绝重入。 */
  if (applyLockDepth > 0) throw new Error("本进程已有应用任务在跑，等它结束再试");
  const lockPath = path.join(stateDir(home), APPLY_LOCK_NAME);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fd = -1;
    try {
      fd = nodeFs.openSync(lockPath, "wx");
      nodeFs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), exe: process.execPath }));
      nodeFs.closeSync(fd);
      fd = -1;
      applyLockDepth = 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        applyLockDepth = 0;
        try {
          const cur = JSON.parse(nodeFs.readFileSync(lockPath, "utf8"));
          if (Number(cur.pid) === process.pid) nodeFs.unlinkSync(lockPath);
        } catch { /* 已被清掉 */ }
      };
    } catch (e) {
      if (fd >= 0) {
        try { nodeFs.closeSync(fd); } catch { /* ignore */ }
        try { nodeFs.unlinkSync(lockPath); } catch { /* ignore */ }
      }
      if (!e || /** @type {{code?: string}} */ (e).code !== "EEXIST") throw e;
      const readHolder = () => {
        try { return JSON.parse(nodeFs.readFileSync(lockPath, "utf8")); } catch { return null; }
      };
      let holder = readHolder();
      if (!holder || !Number(holder.pid)) {
        /* 关键窗口：持有者 `open(...,"wx")` 成功、但还没 `write` 的这一瞬间，
           锁文件存在却是空的。
           以前的做法是「等 300ms 再读一次、还是空就 unlink」—— 实测仍然双持：
           慢盘/杀软下 write 晚于 300ms 的持有者会被第二个进程当残留 unlink 掉。
           正确做法是**空锁一律不 unlink**：只要文件还是新的，就当有进程正在拿锁，
           保守失败让用户重试。只有「空 + mtime 足够老」才是真残留。 */
        let fresh = false;
        try {
          const st = nodeFs.statSync(lockPath);
          fresh = (Date.now() - st.mtimeMs) < 3000;
        } catch { /* 文件刚被清掉 */ }
        if (fresh) {
          throw new Error("另一个进程正在获取应用锁（锁文件刚建立但还没写入持有者信息），请稍后重试");
        }
        /* 空 + 老：真残留，落到下面 stale 分支清掉。 */
      }
      const holderPid = Number(holder?.pid || 0);
      const ageMs = Date.now() - Number(holder?.at || 0);
      /* 只有「读不出 pid」或「持有者已死」才算残留。
         活进程的锁一律不动，让后到的人排队等（宁可挡住也不并发改宿主）。 */
      const stale = !holderPid || !pidRunning(holderPid);
      if (stale && attempt === 0) {
        try { nodeFs.unlinkSync(lockPath); } catch { /* 别人先清了 */ }
        continue;
      }
      /* pid 复用：持锁进程早死了，pid 被系统分给了别的进程 —— pidRunning 返回 true，
         于是这把锁永远拿不到，唯一出路是手删 apply.lock。锁里记了 exe，比对一下就能
         给一句有用的提示。**不自动抢锁**：同 exe 多实例（node/electron）时 exe 字段
         完全相同，无法区分，自动抢会破坏互斥。 */
      let suspectHint = "";
      if (!stale && holderPid && ageMs > 2 * 3600 * 1000) {
        const holderExe = String(holder?.exe || "").toLowerCase();
        const curExe = String(process.execPath || "").toLowerCase();
        if (holderExe && curExe && holderExe !== curExe) {
          suspectHint = `。锁已 ${Math.round(ageMs / 360000) / 10} 小时未释放，且持有者 exe 与当前进程不同 —— 疑似残留锁；确认没有应用任务在跑后可手动删除 ${lockPath}`;
        }
      }
      const ageNote = holderPid && ageMs > 0 ? `，${Math.max(1, Math.round(ageMs / 1000))}s 前` : "";
      throw new Error(`另一个进程正在应用补丁（pid ${holderPid || "?"}${ageNote}），请等它结束后再试${suspectHint}`);
    }
  }
  throw new Error("无法获取应用锁");
}

/* 第 5 轮：isCleanHost 判定口径抽成纯函数并固化（audit5-97）。
   只要任一补丁落在 applied/already/partial/pending/unmatched，就说明这棵树已被动过、不干净；
   全部为非 dirty 状态才算干净，空 map（没有任何补丁状态）视为干净；判不出来 fail-closed。 */
/** @param {unknown} statusMap @returns {boolean} */
export function hostStatusMapIsClean(statusMap) {
  const dirty = new Set(["applied", "already", "partial", "pending", "unmatched"]);
  try {
    if (statusMap === null || typeof statusMap !== "object") return false;
    return Object.values(/** @type {Record<string, string>} */ (statusMap)).every((v) => !dirty.has(v));
  } catch { return false; }
}

/** @typedef {{_lockHeld?: boolean, skipShims?: boolean, hooksDeny?: {settings?: ReturnType<typeof getHooksDenySettings>, selectPatches?: typeof hooksDeny.selectPatches}, onlyAiBase?: string, discover?: boolean, forApply?: boolean, skipGlobalFlash?: boolean, scoped?: boolean, [key: string]: unknown}} MultiHostOptions */

/** @param {typeof ALL_PATCHES} [patches] @param {MultiHostOptions} [options] */
export async function applyPatchesAllHosts(patches = ALL_PATCHES, options = {}) {
  if (options._lockHeld) return applyPatchesAllHostsLocked(patches, options);
  const release = acquireApplyLock();
  try {
    return await applyPatchesAllHostsLocked(patches, options);
  } finally {
    release();
  }
}

/* 宿主补丁和 shim 是同一组全局状态的两面：分开持锁会留下“宿主已改、shim 还没改”的窗口。
   外部调用应优先走这里，把宿主补丁与 shim 刷新放进同一把应用锁。 */
/** @param {typeof ALL_PATCHES} [patches] @param {MultiHostOptions} [options] */
export async function applyPatchesWithShims(patches = ALL_PATCHES, options = {}) {
  const release = options._lockHeld ? null : acquireApplyLock();
  try {
    const result = await applyPatchesAllHostsLocked(patches, options);
    (/** @type {typeof result & {shim?: unknown}} */ (result)).shim = options.skipShims !== true ? await patchAllShims() : null;
    return result;
  } finally {
    if (release) release();
  }
}

/** @param {typeof ALL_PATCHES} [patches] @param {MultiHostOptions} [options] */
async function applyPatchesAllHostsLocked(patches = ALL_PATCHES, options = {}) {
  const settings = options.hooksDeny?.settings || getHooksDenySettings();
  const pick = options.hooksDeny?.selectPatches || hooksDeny.selectPatches;
  const selected = pick(patches, settings);
  /** @type {string[]} */
  const hookDenyRestoreFailed = [];
  /** @type {string[]} */
  const hookDenyRestoreChanged = [];
  /** @type {Array<{aiBase:string,report:ApplyReport[],summary:unknown,hostWritten:boolean,flash:unknown}>} */
  const hosts = [];
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const targets = [];
  const onlyAiBase = String(options.onlyAiBase || "").trim();
  /* 显式宿主若不是当前记录的真实宿主（实验副本/备份副本），
     不能顺手改 shim、DSH Doctor 任务、插件 yaml 这些全局位置。 */
  const scopedHost = (() => {
    if (!onlyAiBase) return false;
    try {
      const recorded = recordedAiBase();
      if (!recorded) return true;
      return path.normalize(onlyAiBase).replace(/\\/g, "/").toLowerCase()
        !== path.normalize(recorded).replace(/\\/g, "/").toLowerCase();
    } catch { return true; }
  })();
  /* 显式宿主：只认这一份，不做 discovery。
     以前写的是 `if (onlyAiBase && isAiBase(onlyAiBase))`，路径写错就**静默退回**扫描
     全部宿主 —— 用户以为只处理那一份，实际把生产宿主和备份副本一起打了。
     现在显式给了就必须有效，无效直接拒。 */
  if (onlyAiBase) {
    if (!isAiBase(onlyAiBase)) {
      throw new Error(`--ai-base 指向的不是有效宿主目录：${onlyAiBase}（应指向 <install>/resources/app/dsh/node_modules/@deepseek-ai）`);
    }
    targets.push(path.normalize(onlyAiBase));
  } else {
    for (const raw of enumeratePatchAiBases({ discover: options.forApply === true || options.discover === true })) {
      const aiBase = await resolveAiBaseForApply(raw, options);
      if (!aiBase) continue;
      const key = path.normalize(aiBase).replace(/\\/g, "/").toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push(aiBase);
    }
  }
  /* 事务外壳：失败时只回滚"本次之前干净"的宿主（R-07）。 */
  const isCleanHost = (/** @type {string} */ aiBase) => {
    try {
      const st = patchStatusMap(aiBase, selected);
      // pairwise：partial / pending / unmatched 同样说明"这棵树已经被动过"，口径见 hostStatusMapIsClean。
      return hostStatusMapIsClean(st);
    } catch { return false; }
  };
  /* P2-①：失败回滚是在 apply 持锁期间发生的（applyLockDepth 已为 1）。
     回滚必须透传 _lockHeld，否则 revertAll 会去抢同一把锁，
     acquireApplyLock 的同进程重入检查会直接抛错，回滚被跳过、
     宿主停在"改了一半"的状态。 */
  await withHostRollback(targets, async (aiBase) => {
    const backup = await backupAll(aiBase);
    if (backup && Array.isArray(backup.errors) && backup.errors.length) {
      throw new Error(`备份失败：${backup.errors[0] && backup.errors[0][1] ? backup.errors[0][1] : "未知错误"}`);
    }
    if (settings.hooksDenyBypass === false) {
      const restored = await restoreHookDenyForBases([aiBase]);
      hookDenyRestoreFailed.push(...restored.failed);
      hookDenyRestoreChanged.push(...restored.changed);
    }
    const report = await applyPatches(aiBase, selected, { ...options, skipGlobalFlash: options.skipGlobalFlash === true || scopedHost });
    hosts.push({
      aiBase,
      report,
      summary: summarizeApplyReport(report),
      hostWritten: hostCleanMarkersPresent(aiBase),
      flash: options.skipGlobalFlash === true || scopedHost ? { entry: "skipped_scoped_host", ok: true } : silenceCmdFlash(aiBase),
    });
  }, (/** @type {string} */ aiBase) => revertAll(aiBase, { ...options, _lockHeld: true }), isCleanHost, (/** @type {string} */ aiBase) => {
    try {
      const st = patchStatusMap(aiBase, selected);
      return Object.values(st).filter((v) => v === "applied" || v === "already").length > 0;
    } catch { return true; }   // 判不出来就当有改动，宁可多回滚一次
  });
  return {
    hosts,
    report: mergeApplyReports(hosts.map((h) => h.report)),
    hookDenyRestoreFailed,
    hookDenyRestoreChanged,
  };
}

/** @param {MultiHostOptions} [options] */
export async function revertAllHosts(options = {}) {
  /* 与 apply 共用同一把跨进程锁。以前 revert 侧完全不取锁：
     面板同时点「应用」和「回滚」时，一边往宿主写补丁、一边把文件还原成备份，
     两个操作都返回成功，宿主却停在一半打补丁的状态。 */
  if (options._lockHeld) return revertAllHostsUnlocked(options);
  const release = acquireApplyLock();
  try {
    return await revertAllHostsUnlocked(options);
  } finally {
    release();
  }
}

/* 与 applyPatchesWithShims 对称：宿主回滚与 shim 回滚必须在同一把锁内完成，
   否则另一个 apply 可能在宿主已回滚、shim 尚未回滚的窗口里刷新 shim。 */
/** @param {MultiHostOptions} [options] */
export async function revertAllHostsWithShims(options = {}) {
  const release = options._lockHeld ? null : acquireApplyLock();
  try {
    const result = await revertAllHostsUnlocked(options);
    if (!options.scoped && options.skipShims !== true) await revertAllShims();
    return result;
  } finally {
    if (release) release();
  }
}

/** @param {MultiHostOptions} [options] */
async function revertAllHostsUnlocked(options = {}) {
  /** @type {string[]} */
  const reverted = [];
  /** @type {Array<[string,string]>} */
  const errors = [];
  /* 保留性跳过也要汇总：bin 用"碰过几个宿主"判断 --ai-base 是否命中，
     只数 reverted/errors 时，全部文件被保护性跳过会被误判成"宿主不在清单里"。 */
  /** @type {string[]} */
  const preservedUser = [];
  /** @type {string[]} */
  const skipped = [];
  const onlyAiBase = String(options.onlyAiBase || "").trim();
  const onlyKey = onlyAiBase ? path.normalize(onlyAiBase).replace(/\\/g, "/").toLowerCase() : "";
  for (const aiBase of enumeratePatchAiBases({ discover: options.discover !== false })) {
    if (onlyKey && path.normalize(aiBase).replace(/\\/g, "/").toLowerCase() !== onlyKey) continue;
    /* 备份副本（dsh-backup / asar-extract / *.bak）不是可回滚宿主。
       apply 侧早就有这道闸，revert 侧以前没有 —— 实测自动发现会把
       %USERPROFILE%\dsh-backup-2026xxxx\asar-extract 也"还原"一遍，
       把别人的备份副本一起改掉。显式 --ai-base 指定时仍然允许（用户明确要）。 */
    if (!onlyKey && isBackupCopyAiBase(aiBase)) continue;
    try {
      const r = await revertAll(aiBase, { ...options, _lockHeld: true });
      reverted.push(...(r.reverted || []));
      for (const [p, e] of r.errors || []) errors.push([p, e]);
      preservedUser.push(...(r.preservedUser || []));
      skipped.push(...(r.skipped || []));
    } catch (e) {
      errors.push([aiBase, String(e && /** @type {{message?: string}} */ (e).message ? /** @type {{message?: string}} */ (e).message : e)]);
    }
  }
  return { reverted, errors, preservedUser, skipped };
}

export function dshBaseEnvStatus() {
  const raw = process.env.DSH_BASE;
  if (!raw || !String(raw).trim()) return { set: false, path: "", valid: false };
  const p = path.normalize(String(raw).trim());
  return { set: true, path: p, valid: isAiBase(p) };
}

export function missingAiBaseMessage() {
  const env = dshBaseEnvStatus();
  if (env.set && !env.valid) {
    return `DSH_BASE 已设置但不是有效的插件根（需要其下有 dsh-agent-instructions/lib）: ${env.path}`;
  }
  if (adapterFor(detectSurface()) === "desktop") {
    const exe = desktop.findDesktopAppExecutable();
    if (exe) {
      const asar = desktop.appAsarPath(exe);
      if (asarArchiveIsFile(asar) && desktop.isOfficialHarnessExecutable(exe)) {
        return `已找到 ${exe}。官方宿主在 app.asar 里，点「应用」会解开 ${desktop.appDirForExecutable(exe)} 并自动重启，不用另跑脚本。`;
      }
      return `已找到桌面应用 ${exe}，但其 resources/app（或 app.asar.unpacked）下没有 @deepseek-ai`;
    }
    return "未定位到当前桌面应用的 @deepseek-ai。官方客户端点「应用」会解开 app.asar 并重启；第三方 DSH Desktop 直接点「应用」。安装目录任意盘符。";
  }
  return "插件根未找到 / set DSH_BASE";
}

/** @param {string} appDir @returns {string | null} */
function aiBaseUnderAppDir(appDir) {
  const cands = [
    path.join(appDir, "dsh", "node_modules", "@deepseek-ai"),
    path.join(appDir, "node_modules", "@deepseek-ai"),
  ];
  return cands.find((p) => isAiBase(p)) || null;
}

/** @param {{surface?: string, execPath?: string, resourcesPath?: string, discover?: boolean, env?: NodeJS.ProcessEnv, argv?: string[]}} [input] @returns {{exe:string,asar:string,swapAsar:true} | null} */
export function sealedAsarHandoff(input = {}) {
  const surface = input.surface ?? detectSurface(input);
  const surfaceIsDesktop = adapterFor(surface) === "desktop";
  const hinted = input.execPath;
  let exe = hinted && desktop.isDesktopExecutable(hinted)
    ? path.normalize(hinted)
    : desktop.findDesktopAppExecutable(input);
  const resourcesPath = input.resourcesPath ?? /** @type {NodeJS.Process & { resourcesPath?: string }} */ (process).resourcesPath;
  let asar = exe ? desktop.appAsarPath(exe) : "";
  if (!asarArchiveIsFile(asar) && resourcesPath) {
    const candidate = path.join(path.normalize(resourcesPath), "app.asar");
    if (asarArchiveIsFile(candidate)) {
      asar = candidate;
      if (!exe) {
        exe = desktop.findDesktopAppExecutable({ ...input, resourcesPath })
          || (desktop.isDesktopExecutable(process.execPath) ? path.normalize(process.execPath) : "")
          || path.normalize(process.execPath);
      }
    }
  }
  if (!exe || !asarArchiveIsFile(asar)) return null;
  /* 面板后端被 DSH 当 web/profile 拉起时 surface 会误判；discover 模式下只接受已发现的官方 exe，
     不能让普通 CLI 顺手去碰旁边安装的桌面宿主。 */
  if (!surfaceIsDesktop && !(input.discover === true && desktop.isOfficialHarnessExecutable(exe))) return null;
  // 官方密封包：已知 exe 名，或当前进程 resources 里就有 app.asar。
  if (
    !desktop.isOfficialHarnessExecutable(exe)
    && !(resourcesPath && asarArchiveIsFile(path.join(path.normalize(resourcesPath), "app.asar")))
  ) {
    return null;
  }
  return { exe, asar, swapAsar: true };
}

/**
 * 面板后端可能被 DSH 当成 web/profile 进程拉起：sealedAsarHandoff() 按
 * detectSurface() 判定会返回 null，但 aiBase 已经落在 <install>/resources/app 下。
 * 这时直接从解包目录反推 resources/app.asar，避免第二次点「重新应用」丢掉换包 handoff。
 */
/** @param {string | null | undefined} aiBaseInput @returns {{exe:string,asar:string,swapAsar:true,aiBase:string} | null} */
export function sealedAsarHandoffForAiBase(aiBaseInput) {
  const aiBase = path.normalize(String(aiBaseInput || ""));
  if (!aiBase || !isAiBase(aiBase)) return null;
  const installDir = desktop.inferDesktopInstallDir(aiBase);
  if (!installDir) return null;
  const resourcesDir = path.join(installDir, "resources");
  const asar = path.join(resourcesDir, "app.asar");
  if (!asarArchiveIsFile(asar)) return null;
  let exe = "";
  try { exe = desktop.findDesktopAppExecutable({ resourcesPath: resourcesDir, env: process.env }) || ""; } catch { exe = ""; }
  return { exe, asar, swapAsar: true, aiBase };
}

function unpackedAsarStampPath() {
  return path.join(stateDir(), "unpacked-asar.json");
}

function unpackProgressPath() {
  return path.join(stateDir(), "unpack-progress.json");
}

export function readUnpackProgress() {
  try {
    const raw = JSON.parse(/** @type {typeof nodeFs} */ (hostFs).readFileSync(unpackProgressPath(), "utf8"));
    if (!raw || !Number.isFinite(Number(raw.total))) return null;
    const at = typeof raw.at === "string" ? raw.at : "";
    const age = at ? Date.now() - Date.parse(at) : Infinity;
    return {
      done: Number(raw.done) || 0,
      total: Number(raw.total) || 0,
      at,
      // 解包进程被杀会留下 active:true，10 分钟没人更新就按已失效处理
      active: raw.active === true && Number.isFinite(age) && age < 600000,
    };
  } catch {
    return null;
  }
}

/** @param {{done:number,total:number,active:boolean,at:string}} state */
function writeUnpackProgress(state) {
  try {
    /** @type {typeof nodeFs} */ (hostFs).writeFileSync(unpackProgressPath(), JSON.stringify(state), "utf8");
  } catch { /* 进度写不进去不影响解包 */ }
}

function clearUnpackProgress() {
  try { /** @type {typeof nodeFs} */ (hostFs).unlinkSync(unpackProgressPath()); } catch { /* 本来就没有 */ }
}

export function readUnpackedAsarStamp() {
  try {
    const raw = JSON.parse(/** @type {typeof nodeFs} */ (hostFs).readFileSync(unpackedAsarStampPath(), "utf8"));
    const size = Number(raw.size);
    const mtimeMs = Number(raw.mtimeMs);
    if (!Number.isFinite(size) || !Number.isFinite(mtimeMs)) return null;
    return {
      size,
      mtimeMs,
      exe: String(raw.exe || ""),
      asar: String(raw.asar || ""),
      appDir: String(raw.appDir || ""),
      version: String(raw.version || ""),
      recordedAt: String(raw.recordedAt || ""),
      result: String(raw.result || "ok"),
    };
  } catch {
    return null;
  }
}

/** @param {{size:number,mtimeMs:number}} identity @param {{exe?:string,asar?:string,appDir?:string,result?:string,error?:string,version?:string,recordedAt?:string}} [meta] */
export function writeUnpackedAsarStamp(identity, meta = {}) {
  if (!identity || !Number.isFinite(identity.size) || !Number.isFinite(identity.mtimeMs)) return;
  const fp = unpackedAsarStampPath();
  // H19:atomic write。stamp 半写坏会让下次启动误判 asar 未解包,重复解。
  const data = {
    size: identity.size,
    mtimeMs: identity.mtimeMs,
    exe: "",
    asar: "",
    appDir: "",
    result: "ok",
    ...meta,
    version: PLUGIN_VERSION,
    recordedAt: new Date().toISOString(),
  };
  atomicWriteSync(fp, `${JSON.stringify(data)}\n`, "utf8");
}

/** 目录已经在用、归档不在时，记住旁边 .bak 的大小和时间。同一份再出现就不重新解。 */
export function rememberUnpackedArchive() {
  if (readUnpackedAsarStamp()) return;
  const exe = desktop.findDesktopAppExecutable();
  if (!exe || !desktop.isOfficialHarnessExecutable(exe)) return;
  const asar = desktop.appAsarPath(exe);
  if (!asar || asarArchiveIsFile(asar)) return;
  const ident = asarFileIdentity(`${asar}.bak`);
  if (ident) writeUnpackedAsarStamp(ident);
}

/** 当前目录还不能当宿主时，把升级脚本或上一次换目录挪走的那一份放回去。能用的目录不动。 */
/** @param {string} appDir @param {string | null} prev @returns {boolean} */
function restoreUnusableExtract(appDir, prev) {
  if (aiBaseUnderAppDir(appDir)) return false;
  const saved = prev || newestPreservedDir(appDir);
  if (!saved) return false;
  return restoreExtractedDir(appDir, saved);
}

/** 官方 app.asar 解开到 resources/app。目录已能用且归档没变时直接改文件，不重新解包。 */
/** @param {{handoff?: {exe:string,asar:string,swapAsar?:boolean},discover?:boolean,upgrade?:boolean,forApply?:boolean}} [options] */
export async function openSealedDesktopHost(options = {}) {
  const handoff = options.handoff || sealedAsarHandoff({ discover: options.discover === true });
  if (!handoff) return { aiBase: null, swapAsar: false, extracted: false, prev: "", appDir: "", archive: null };
  const appDir = desktop.appDirForExecutable(handoff.exe);
  const archive = asarFileIdentity(handoff.asar);
  const recorded = readUnpackedAsarStamp();
  const recordedForHost = recorded
    && sameInstallPath(recorded.exe, handoff.exe)
    && sameInstallPath(recorded.asar, handoff.asar)
    && sameInstallPath(recorded.appDir, appDir)
    ? recorded
    : null;
  let aiBase = aiBaseUnderAppDir(appDir);
  const asarStill = asarArchiveIsFile(handoff.asar);
  let extract = shouldExtractAsar({
    usable: Boolean(aiBase),
    identity: archive,
    recorded: recordedForHost,
    upgrade: options.upgrade === true,
  });
  // 用户点「应用」：归档还在且 stamp 对不上当前 asar，或还没有可用 aiBase，必须先解包再洗。
  if (options.forApply === true && asarStill) {
    if (!aiBase || !archive || !sameAsarIdentity(archive, recordedForHost)) extract = true;
  }
  let extracted = false;
  let prev = "";
  if (extract) {
    // H20:side 提到 try 外,commit 失败也能清掉半成品 side.next,不污染磁盘。
    let side = null;
    try {
      let lastProgressWrite = 0;
      writeUnpackProgress({ done: 0, total: 0, active: true, at: new Date().toISOString() });
      side = await extractAsarToSideAsync(handoff.asar, appDir, /** @type {(progress: {done:number,total:number}) => void} */ (({ done, total }) => {
        const now = Date.now();
        if (now - lastProgressWrite < 1000 && done !== total) return;
        lastProgressWrite = now;
        writeUnpackProgress({ done, total, active: true, at: new Date().toISOString() });
      }));
      clearUnpackProgress();
      overlayAsarUnpacked(handoff.asar, side.next);
      if (!aiBaseUnderAppDir(side.next)) {
        try { removeTreeNoFollowSync(side.next, { fs: hostFs }); } catch { /* 半成品留在旁边,不覆盖正在用的目录 */ }
        side = null;
        throw new Error(`已解开 ${handoff.asar},但里面没有 @deepseek-ai`);
      }
      const committed = commitExtractedDir(appDir, side.next);
      prev = committed.prev || "";
      extracted = true;
      side = null; // commit 成功,side.next 已被 rename
      aiBase = aiBaseUnderAppDir(appDir);
    } catch (/** @type {unknown} */ error) {
      clearUnpackProgress();
      if (side && side.next) {
        try { removeTreeNoFollowSync(side.next, { fs: hostFs }); } catch { /* ignore */ }
      }
      try { restoreUnusableExtract(appDir, prev); } catch { /* 放回失败时旧目录仍留在旁边 */ }
      const failedIdentity = archive || asarFileIdentity(handoff.asar);
      if (failedIdentity) {
        try {
          writeUnpackedAsarStamp(failedIdentity, {
            exe: handoff.exe,
            asar: handoff.asar,
            appDir,
            result: "failed",
            error: String(error && /** @type {{message?:string}} */ (error).message || error).slice(0, 300),
          });
        } catch { /* stamp 失败不覆盖原始解包错误 */ }
      }
      throw error;
    }
  } else if (aiBase) {
    overlayAsarUnpacked(handoff.asar, appDir);
    if (archive && !recordedForHost) {
      writeUnpackedAsarStamp(archive, { exe: handoff.exe, asar: handoff.asar, appDir, result: "verified" });
    }
  }
  if (!aiBase) {
    restoreUnusableExtract(appDir, prev);
    throw new Error(`已解开 ${handoff.asar}，但 ${appDir} 下没有 @deepseek-ai`);
  }
  try {
    desktop.repairOfficialCliAfterUnpack(handoff.exe);
  } catch (/** @type {unknown} */ e) {
    console.warn("[dsh-kernel] repair official CLI after unpack failed:", e);
  }
  resetPathMemo();
  if (archive) {
    writeUnpackedAsarStamp(archive, {
      exe: handoff.exe,
      asar: handoff.asar,
      appDir,
      result: extracted ? "extracted" : "verified",
    });
  }
  return { aiBase, swapAsar: true, exe: handoff.exe, asar: handoff.asar, extracted, prev, appDir, archive: extracted ? archive : null };
}

/** @param {string} exe */
export function repairOfficialCliAfterUnpack(exe) {
  try {
    return desktop.repairOfficialCliAfterUnpack(exe);
  } catch (/** @type {unknown} */ e) {
    return { ok: false, error: String(e && /** @type {{message?: string}} */ (e).message ? /** @type {{message?: string}} */ (e).message : e) };
  }
}

/** @param {string} appDir @param {string | null} prev */
export function restoreSealedExtract(appDir, prev) {
  const saved = prev || newestPreservedDir(appDir);
  return restoreExtractedDir(appDir, saved);
}

/** @param {{exe:string,asar:string}} handoff @param {{idleOnly?:boolean}} [options] */
export function scheduleSealedDesktopRestart(handoff, options = {}) {
  if (!handoff?.asar) return { renamed: false, effectiveNextLaunch: false };
  // 插件仍在官方宿主进程内运行时，不在这里直改 app.asar：POSIX 下打开中的文件也可能重命名成功，
  // 会把“下次启动生效”误报成“本次已经换包”。进程信息不可靠时也按可能仍打开处理，交给 idle helper。
  const hostRunning = desktop.detectHostRunning?.(handoff.exe);
  const directRenameAllowed = hostRunning === false && options.idleOnly !== true;
  if (directRenameAllowed) {
    const moved = renameAsarAside(handoff.asar);
    if (moved.renamed || !moved.busy) return { ...moved, effectiveNextLaunch: true };
  }
  const pending = desktop.scheduleAsarRenameWhenIdle({ exe: handoff.exe, asar: handoff.asar });
  return { renamed: false, pending: Boolean(pending.pending), effectiveNextLaunch: Boolean(pending.pending), .../** @type {Record<string, unknown>} */ (pending) };
}

export { hostPromptKeepsInject };

/** @param {string | null} aiBase @returns {boolean} */
export function hostCleanMarkersPresent(aiBase) {
  if (!aiBase) return false;
  const fp = path.join(aiBase, "dsh-system-prompt", "lib", "index.js");
  try {
    return hostPromptKeepsInject(fs.readFileSync(fp, "utf8"));
  } catch {
    return false;
  }
}

/** @param {string | null} aiBase @param {string} exe @returns {boolean} */
function aiBaseBelongsToExe(aiBase, exe) {
  if (!aiBase || !exe) return false;
  const appDir = desktop.appDirForExecutable(exe);
  return Boolean(appDir && pathIsUnder(aiBase, appDir));
}

/** 密封官方包只认这份 exe 的 resources/app。旁边同名目录不算当前宿主。 */
/** @param {{handoff?: {exe:string,asar:string},explicitAiBase?:boolean,aiBase?:string|null,discover?:boolean,ctx?:import('./desktop.js').DesktopContext|null}} [input] */
export function resolveSealedDesktopHandoff(input = {}) {
  if (input.handoff) return input.handoff;
  /* 显式宿主路径必须从该 aiBase 反推 handoff；discover 只能在未显式指定时兜底，
     不能在多宿主机器上把另一个官方 exe 的解包目录回传给显式目标。 */
  if (input.explicitAiBase && input.aiBase) return sealedAsarHandoffForAiBase(input.aiBase) || null;
  return sealedAsarHandoff(input) || sealedAsarHandoffForAiBase(input.aiBase || findAiBase());
}

/** @param {string | null} aiBase @param {{handoff?:{exe:string,asar:string},forApply?:boolean,explicitAiBase?:boolean,upgrade?:boolean}} [options] */
export async function resolveOfficialAiBase(aiBase, options = {}) {
  const handoff = options.handoff || resolveSealedDesktopHandoff({
    discover: options.forApply === true,
    aiBase,
    explicitAiBase: options.explicitAiBase === true,
  });
  if (!handoff?.exe) return { aiBase: aiBase || null, handoff: null };
  if (!options.forApply && aiBaseBelongsToExe(aiBase, handoff.exe)) return { aiBase, handoff };
  const opened = await openSealedDesktopHost({
    handoff,
    upgrade: options.upgrade === true,
    forApply: options.forApply === true,
  });
  return { aiBase: opened.aiBase || null, handoff: opened.swapAsar ? opened : handoff, extracted: opened.extracted };
}

/** 重启前把清洗写进当前宿主。没写完就返回失败，调用方不得打开进程。 */
export async function ensureHostClean() {
  applyRuntimeEnv();
  let aiBase = null;
  try {
    const located = await resolveOfficialAiBase(findAiBase());
    aiBase = located.aiBase || null;
  } catch (e) {
    return { ok: false, error: String(e && /** @type {{message?:string}} */ (e).message ? /** @type {{message?:string}} */ (e).message : e), aiBase: null };
  }
  if (!aiBase) return { ok: false, error: missingAiBaseMessage(), aiBase: null };

  /** @param {string[]} bases @returns {Promise<string[]>} */
  const pendingAcross = async (bases) => {
    const ids = new Set();
    for (const base of bases) {
      const status = await patchStatus(base);
      for (const [id, state] of Object.entries(status)) {
        if (state === "pending") ids.add(id);
      }
    }
    return [...ids];
  };
  /** @param {string[]} bases */
  /** @param {string[]} bases @returns {Array<{aiBase:string,hostWritten:boolean,flash:{ok?:boolean}|null}>} */
  const snapshotHosts = (bases) => bases.map((b) => ({
    aiBase: b,
    hostWritten: hostCleanMarkersPresent(b),
    flash: /** @type {{ok?:boolean}|null} */ (/** @type {unknown} */ (silenceCmdFlash(b))),
  }));

  const patchOpts = { preserveClientBundles: false, forApply: true };
  let bases = enumeratePatchAiBases({ discover: true });
  if (!bases.some((b) => path.normalize(b).toLowerCase() === path.normalize(aiBase).toLowerCase())) {
    bases = [aiBase, ...bases];
  }
  let allHosts = snapshotHosts(bases);
  let pending = await pendingAcross(bases);
  const needsApply =
    pending.length > 0 ||
    !allPatchHostsWritten(allHosts) ||
    !allHosts.every((h) => h.flash?.ok === true);

  if (needsApply) {
    const multi = await applyPatchesWithShims(ALL_PATCHES, patchOpts);
    allHosts = multi.hosts.length ? /** @type {typeof allHosts} */ (/** @type {unknown} */ (multi.hosts)) : allHosts;
    const summary = summarizeApplyReport(multi.report);
    pending = await pendingAcross(allHosts.map((h) => h.aiBase));
    const blocking = summary.failed.filter((row) => row.status !== "pattern_not_found");
    const flashOk = allHosts.every((h) => h.flash?.ok === true);
    if (pending.length || blocking.length || !flashOk) {
      return {
        ok: false,
        error: "清洗没有完成，已取消重启",
        pending,
        failed: blocking.length,
        aiBase,
        hosts: allHosts.map((h) => h.aiBase),
      };
    }
  }
  if (!allPatchHostsWritten(allHosts)) {
    return { ok: false, error: "清洗没有写进全部宿主，已取消重启", aiBase, hosts: allHosts.map((h) => h.aiBase) };
  }
  return { ok: true, aiBase, pending: [], hosts: allHosts.map((h) => h.aiBase) };
}

/** 官方桌面仍在读 app.asar 时：结束进程、挪走 asar、再打开 exe（补丁在 resources/app 才生效）。 */
/** @param {{handoff?:{exe:string,asar:string},explicitAiBase?:boolean,aiBase?:string|null,discover?:boolean,ctx?:import('./desktop.js').DesktopContext|null}} [input] */
export function restartSealedDesktopIfNeeded(input = {}) {
  const handoff = resolveSealedDesktopHandoff(input);
  if (!handoff?.exe || !handoff?.asar) return { needed: false, renamed: true };
  if (!asarArchiveIsFile(handoff.asar)) return { needed: false, renamed: true };
  rememberDesktopInstallForHandoff(handoff);
  // input.ctx 透传给桌面层:restartOfficialHarness 内部 desktopRuntimeOf(ctx) 拿到 runtime
  // 用于 gracefulExit 优雅握手重启,降低宿主"host 退出 = crash"弹窗概率(#64)。
  if (process.platform === "win32" && desktop.isOfficialHarnessExecutable(handoff.exe)) {
    const restarted = desktop.restartOfficialHarness({ exe: handoff.exe, asar: handoff.asar, ctx: input.ctx });
    return { needed: true, renamed: false, asarSwap: true, ...restarted };
  }
  desktop.scheduleAsarSwapRestart({
    exe: handoff.exe,
    asar: handoff.asar,
    waitPid: process.pid,
    exit: true,
    ctx: input.ctx,
  });
  return { needed: true, renamed: false, asarSwap: true };
}

/** 自定义安装目录写入 DSH_HOME，便于下次 sealed handoff / 重启定位 exe。 */
/** @param {{exe:string}} handoff */
export function rememberDesktopInstallForHandoff(handoff) {
  if (!handoff?.exe) return;
  const installDir = path.dirname(path.normalize(handoff.exe));
  if (!installDir || !desktop.isDesktopExecutable(handoff.exe)) return;
  try {
    const home = findDshHome();
    const fp = path.join(stateDir(home), "desktop-install.txt");
    // M30:atomic write 一步到位。原来的 existsSync+read+write 存在 race,并发可能半写坏。
    const prev = fs.existsSync(fp) ? fs.readFileSync(fp, "utf8").trim() : "";
    const next = installDir.replace(/\\/g, "/");
    if (prev.replace(/\\/g, "/").toLowerCase() !== next.toLowerCase()) {
      atomicWriteSync(fp, `${next}\n`, "utf8");
    }
    if (!process.env.DSH_DESKTOP_INSTALL) process.env.DSH_DESKTOP_INSTALL = installDir;
  } catch {
    // 非致命
  }
}

/** @param {{handoff?:{exe:string,asar:string},explicitAiBase?:boolean,aiBase?:string|null,discover?:boolean,ctx?:import('./desktop.js').DesktopContext|null}} [input] */
export function desktopAsarStillSealed(input = {}) {
  const handoff = resolveSealedDesktopHandoff(input);
  return Boolean(handoff?.asar && asarArchiveIsFile(handoff.asar));
}

/**
 * 安装器打补丁时会把宿主复制到 %TEMP%/bkhost-* 做暂存，副本里同样有
 * app/dsh/node_modules/@deepseek-ai，形状和真宿主一模一样。
 * 兜底扫描一旦先撞到它，findAiBase 就指向"某次安装的临时副本"，
 * 表现为 CLI 状态显示"0 已落地"，而真宿主其实是 71/82。
 */
/** @param {string | null} p @returns {"matrix" | "bkhost" | "release" | "temp" | null} */
function stagingKindOf(p) {
  /* 返回 null 表示"不是暂存"；否则返回类型，便于 CLI 说清是哪种副本。 */
  if (!p) return null;
  /** @param {string} s @returns {string} */
  const norm = (s) => String(s || "").replace(/\\/g, "/").toLowerCase();
  const s = norm(p);
  let tmp = "";
  try { tmp = norm(os.tmpdir()); } catch { tmp = ""; }
  if (/\/purge-ultra-matrix-cache\//.test(s)) return "matrix";   // scripts/matrix.mjs 拉包组装的多版本预检缓存
  if (/\/bkhost-[^/]+\//.test(s)) return "bkhost";           // 安装器打补丁时的宿主暂存
  if (/\/purge-ultra-rel-[^/]+\//.test(s)) return "release";     // release.mjs 打包暂存
  if (tmp && s.startsWith(tmp + "/")) return "temp";
  if (/\/temp\//.test(s) || /\/tmp\//.test(s)) return "temp";
  return null;
}

/** @param {string | null} p @returns {boolean} */
function isTempStagingAiBase(p) {
  return stagingKindOf(p) !== null;
}

/* 上次真正写入过的宿主（面板/CLI 应用时盖的指纹）。 */
export function recordedAiBase() {
  try {
    const fp = path.join(stateDir(findDshHome()), "host-fingerprint.json");
    const j = JSON.parse(fs.readFileSync(fp, "utf8"));
    return String(j && j.aiBase ? j.aiBase : "");
  } catch { return ""; }
}

/* 备份/实验副本不是可应用宿主：dsh-backup-*、asar-extract、*.bak、asar-lab。 */
/** @param {string | null} p @returns {boolean} */
function isBackupCopyAiBase(p) {
  const n = String(p || "").replace(/\\/g, "/").toLowerCase();
  return /\/dsh-backup|asar-extract|\/asar-lab\/|\.bak\//.test(n);
}

/* E-03：测试/临时 fixture 目录不是可应用宿主。临时宿主根的备份不得写进真实
   DSH_HOME 的备份历史（backup-history）或备份索引（backup-index.json）——否则
   自检脚本在未显式配置 DSH_HOME 时，会把 Temp fixture 的 .bak 批次和索引条目
   写进生产 ~/.dsh，挤掉真实历史基线。判据与 install.mjs looksLikeDshInstall 的
   临时目录规则保持一致：路径含 Temp/tmp 段、且不在 DSH 安装树内。 */
/** @param {string | null} p @returns {boolean} */
function isTemporaryHostRoot(p) {
  const n = String(p || "").replace(/\\/g, "/");
  if (!n) return false;
  return /(^|\/)(Temp|tmp)(\/|$)/i.test(n) && !/\/DSH\//i.test(n);
}

export function findAiBase() {
  return remember("ai", () => {
    /* 显式指定优先：CLI（surface=web）在桌面机器上独立运行时，除了 DSH_BASE
       没有别的可靠线索，所以 --ai-base / DSH_BASE 必须最先认。 */
    const envBase = String(process.env.DSH_BASE || "").trim();
    if (envBase) {
      /* DSH_BASE 是**显式覆盖**：设了就必须认，或者明确报错。
         以前写成「合法才认，不合法就静默往下走」，于是指向沙箱副本时会被判不合法、
         然后回落到真宿主 —— 只读意图的调用方照样改掉整个 /opt/dsh（审查实测撞了 126 个文件）。 */
      if (isAiBase(envBase)) return path.normalize(envBase);
      throw new Error(`DSH_BASE 指向的目录不是有效的宿主目录（缺 @deepseek-ai/* 结构）：${envBase}。请修正或取消该环境变量，不要静默回落到其它宿主。`);
    }

    const surfaceIsDesktop = adapterFor(detectSurface()) === "desktop";

    /* CLI（web surface）在本机独立跑时，web 侧启发式会命中旧的解包备份
       （dsh-backup 下的 asar-extract），拿它算状态会得到一堆假的"文件缺失"。
       桌面宿主内不这么做：当前进程所在安装才是权威，避免把补丁打到另一份。 */
    if (!surfaceIsDesktop) {
      const recorded = recordedAiBase();
      if (recorded && isAiBase(recorded) && !isBackupCopyAiBase(recorded)) return path.normalize(recorded);
    }

    /* 备份副本（dsh-backup / asar-extract / *.bak）不是可应用宿主：
       拿它算状态会报出一堆假的「文件缺失」，而且 --apply 会真的往备份里打补丁。
       以前这道闸只加在 recordedAiBase 分支上，自动探测命中的结果照样能过。 */
    /** @param {string | null} p @returns {string | null} */
    const rejectIfBackupCopy = (p) => {
      if (!p) return p;
      if (!isBackupCopyAiBase(p)) return p;
      try {
        (/** @type {typeof globalThis & {__purgeUltraAiBaseIsBackupCopy?: string}} */ (globalThis)).__purgeUltraAiBaseIsBackupCopy = p;
      } catch { /* ignore */ }
      return null;
    };

    const picked = rejectIfBackupCopy(surfaceIsDesktop ? findAiBaseDesktop() : findAiBaseWeb());
    if (picked && !isTempStagingAiBase(picked)) return picked;

    /* web 侧撞到暂存（或什么都没找到）时，按桌面安装布局再找一次；
       桌面适配器给的本来就是真宿主，不用再兜。 */
    if (!surfaceIsDesktop) {
      try {
        const desktopHit = rejectIfBackupCopy(findAiBaseDesktop());
        if (desktopHit && !isTempStagingAiBase(desktopHit)) return desktopHit;
      } catch { /* ignore */ }
    }

    /* 只剩暂存副本（%TEMP% 的 bkhost / matrix / release 暂存）：**不再降级使用**。
       拿它算补丁状态会给出错误数字 —— 实测 matrix 缓存让 status 报 63/82，真宿主是 68/82。
       这里明确返回 null，把副本类型记到全局供 CLI 说明；调试时可设
       PURGE_ULTRA_ALLOW_STAGING_AIBASE=1 临时放行。 */
    const kind = stagingKindOf(picked);
    if (kind) {
      try {
        (/** @type {typeof globalThis & {__purgeUltraAiBaseIsStaging?: string, __purgeUltraAiBaseStagingPath?: string}} */ (globalThis)).__purgeUltraAiBaseIsStaging = kind;
        (/** @type {typeof globalThis & {__purgeUltraAiBaseIsStaging?: string, __purgeUltraAiBaseStagingPath?: string}} */ (globalThis)).__purgeUltraAiBaseStagingPath = /** @type {string} */ (picked);
      } catch { /* ignore */ }
      if (String(process.env.PURGE_ULTRA_ALLOW_STAGING_AIBASE || "") === "1") return picked;
    }
    return null;
  });
}

/* 兜底扫描预算：无宿主环境（容器 / CI / 手机 proot 异常布局）里 $HOME 常有十万级目录，
   实测单次扫描 94 s。给默认上限（8 s / 2 万目录），命中即返回 null，避免把启动与 CI 卡死。
   非标准布局确实需要扫得更深时：DSH_AIBASE_SCAN_MAXMS / DSH_AIBASE_SCAN_MAXDIRS。 */
/** @returns {{deadline:number,maxDirs:number,dirs:number}} */
function aiBaseScanBudget() {
  /** @param {string | undefined} v @param {number} d @returns {number} */
  const pick = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
  return {
    deadline: Date.now() + pick(process.env.DSH_AIBASE_SCAN_MAXMS, 8000),
    maxDirs: pick(process.env.DSH_AIBASE_SCAN_MAXDIRS, 20000),
    dirs: 0,
  };
}

/** @param {string} root @param {string} needle @param {number} depth @param {Set<string>} [visited] @param {number | null} [rootDev] @param {{deadline:number,maxDirs:number,dirs:number}} [budget] @returns {string | null} */
function findAiBaseRecursive(root, needle, depth, visited, rootDev, budget) {
  if (depth > 6) return null;
  if (budget) {
    if (budget.dirs >= budget.maxDirs || Date.now() > budget.deadline) return null;
    budget.dirs += 1;
  }
  // H21:realpath + Set 防 symlink 循环,否则 pnpm/junction 环会把栈打爆。
  const seen = visited || new Set();
  /** @type {string} */
  let real;
  // 第 4 轮 P2：同 2508，hostFs 无 .native，改走真实 nodeFs。
  try { real = (typeof nodeFs.realpathSync.native === "function" ? nodeFs.realpathSync.native(root) : nodeFs.realpathSync(root)); } catch { real = root; }
  const key = String(real).replace(/\\/g, "/").toLowerCase();
  if (seen.has(key)) return null;
  seen.add(key);
  // #91:第一次调用记下根设备号,之后 readdir 下钻时不跨设备 — 云盘/NFS/SMB 每层 readdir
  // 是一次网络往返,挂载点下有巨型目录树(如 macFUSE CloudDrive)会把 apply() 挂死永不返回。
  if (rootDev === undefined) {
    try { rootDev = fs.statSync(root).dev; } catch { rootDev = null; }
  }
  /** @type {import('node:fs').Dirent[]} */
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const child = path.join(root, e.name);
    // #91:跨挂载点不下钻 — 本盘枚举几千个本地目录没问题,踩进云盘就卡死
    // F15:Windows 上跨设备只可能发生在 reparse point(符号链接 / junction / 卷挂载点)上,
    // 普通子目录逐个 statSync 取 dev 是纯浪费 —— 6 万个目录约 7.2 s,占兜底扫描的一半开销。
    // 非 Windows 的挂载点不是符号链接,原判定保留。
    if (rootDev !== null && (process.platform !== "win32" || e.isSymbolicLink())) {
      /** @type {number} */
      let childDev;
      try { childDev = fs.statSync(child).dev; } catch { continue; }
      if (childDev !== rootDev) continue;
    }
    if (e.name === "node_modules") {
      const nestedHit = path.join(root, needle);
      if (isAiBase(nestedHit)) return path.normalize(nestedHit);
      const flatHit = path.join(root, "node_modules", "@deepseek-ai");
      if (isAiBase(flatHit)) return path.normalize(flatHit);
      if (isPnpmNodeModules(path.join(root, "node_modules"))) {
        const pnpmHit = firstAiBase(pnpmHoistAiBases(root));
        if (pnpmHit) return pnpmHit;
      }
    }
    const sub = /** @type {string | null} */ (findAiBaseRecursive(child, needle, depth + 1, seen, rootDev, budget));
    if (sub) return sub;
  }
  return null;
}

/** @param {string} dshHome @returns {string} */
export function findOverrideFile(dshHome) {
  return path.join(dshHome, "prompt-inject.md");
}

/** @type {{home:string,text:string} | null} */
let committedOverride = null;

/** 本次进程里提示词框刚提交的正文；与磁盘上用户自改正文合并使用。 */
/** @param {string} dshHome @param {string} text */
export function rememberCommittedOverride(dshHome, text) {
  const home = path.normalize(String(dshHome || ""));
  if (!home) return;
  committedOverride = { home, text: typeof text === "string" ? text : "" };
}

/** $DSH_HOME/prompt-inject.md 正文（应用/解包后由加密槽落下；注入与设置框以它为准）。 */
/** @param {string} dshHome @returns {string} */
export function readPromptInjectFileSync(dshHome) {
  const fp = findOverrideFile(dshHome);
  let disk = "";
  try {
    if (fp && fs.existsSync(fp)) disk = fs.readFileSync(fp, "utf8");
  } catch {
    disk = "";
  }
  const norm = normalizeOverride(disk);
  return norm ? disk.replace(/\r\n/g, "\n") : "";
}

/** 仅本进程提示词框提交；重启后为空，注入改读 prompt-inject.md（#74）。 */
/** @param {string} dshHome @returns {string | null} */
export function peekCommittedOverride(dshHome) {
  if (!committedOverride) return null;
  const home = path.normalize(String(dshHome || ""));
  if (home !== committedOverride.home) return null;
  return committedOverride.text;
}

let hungOperatorPromptText = "";

/** 本进程挂上的操作者正文。没有框里刚提交的字时，就是插件加密默认。 */
/** @param {string} text */
export function hangOperatorPrompt(text) {
  hungOperatorPromptText = typeof text === "string" ? text : "";
}

export function hungOperatorPrompt() {
  return hungOperatorPromptText;
}

/** 把本次解析到的主目录钉进环境变量，重启后的进程继续读这一份提示词。已有且不同的 DSH_HOME 不改。 */
export function pinDshHome() {
  const envHome = String(process.env.DSH_HOME || "").trim();
  const home = path.normalize(findDshHome() || "");
  if (!home) return "";
  /* env 才是准的：先调 core（缓存了真实 ~/.dsh 的 prefix/shim 结果）再设 DSH_HOME 时，
     缓存的派生值仍指向旧家目录，备份索引会写进 ~/.dsh。发现跟上次钉的值不一致就清缓存。 */
  if (pinnedDshHome && pinnedDshHome !== home) resetPathMemo();
  pinnedDshHome = home;
  if (!envHome) process.env.DSH_HOME = home;
  return path.normalize(findDshHome() || home);
}

/* Prompt patch literals and pure helpers live in prompt-constants.js. */

export const ALL_PATCHES = mergeRc5Variants([...PATCHES, ...CODE_PATCHES, ...ENGINE_PATCHES, ...NEW_TOOL_PATCHES]);

/** @typedef {{pattern:string|RegExp,replace:string}} PatchReplacement */
/** @typedef {{id?:string|number,patch_id?:string|number,replacements?:PatchReplacement[],markers?:string[],[key:string]:unknown}} PatchDefinition */
/** @typedef {{id:number,layer?:string,replacements?:PatchReplacement[],markers?:string[]}} DisplayPatchDefinition */
/** @type {Record<string,{markers?:string[],replacements:PatchReplacement[]}>} */
const RC5_REWRITES = {
  67: {
    markers: ["[dsh-kernel] guard undefined messages"],
    replacements: [{
      pattern: "\t\t\t\t\tif (turnEnds && decision.messages.length === 0) break;\n\t\t\t\t\tif (phase.step === 0 && decision.messages.length === 0) {",
      replace: "\t\t\t\t\tif (turnEnds && (decision.messages?.length ?? 0) === 0) break; // [dsh-kernel] guard undefined messages\n\t\t\t\t\tif (phase.step === 0 && (decision.messages?.length ?? 0) === 0) { // [dsh-kernel] guard undefined messages",
    }],
  },
  74: {
    markers: ["[dsh-kernel] prepare assemble before this step"],
    replacements: [{
      pattern: "\t\tconst claimed = this.inbox.claim(target, position.turn);\n\t\tconst selection = this.model.current();",
      replace: "\t\tconst claimed = this.inbox.claim(target, position.turn);\n\t\tconst dshKernelPrepare = globalThis.__dshPurgePrepareAssemble;\n\t\tif (typeof dshKernelPrepare === \"function\") {\n\t\t\ttry { dshKernelPrepare(this.loopCtx); } catch { /* [dsh-kernel] prepare assemble before this step */ }\n\t\t}\n\t\tconst selection = this.model.current();",
    }, {
      // dsh-go 手机引擎：claim 与 model.current 之间多了一行 recall。用正则捕获保留 recall，再把 prepare 钩子插在它后面。
      pattern: /(\t\tconst claimed = this\.inbox\.claim\(target, position\.turn\);\n)(\t\t[^\n]*\n)(\t\t)const selection = this\.model\.current\(\);/g,
      replace: "$1$2$3const dshKernelPrepare = globalThis.__dshPurgePrepareAssemble;\n\t\tif (typeof dshKernelPrepare === \"function\") {\n\t\t\ttry { dshKernelPrepare(this.loopCtx); } catch { /* [dsh-kernel] prepare assemble before this step */ }\n\t\t}\n\t\tconst selection = this.model.current();",
    }],
  },
  82: {
    markers: ["[dsh-kernel-82] 双击 exe 从 explorer 继承 env 时常缺 DSH_PROFILE"],
    replacements: [{
      pattern: 'import { REMOTE_STREAM_MUX_PATH, parseRemoteStreamServerMessage } from "@deepseek-ai/dsh-api-gateway/stream-protocol";',
      replace: 'import { REMOTE_STREAM_MUX_PATH, parseRemoteStreamServerMessage } from "@deepseek-ai/dsh-api-gateway/stream-protocol";\n// [dsh-kernel-82] 双击 exe 从 explorer 继承 env 时常缺 DSH_PROFILE → host "cannot determine the boot profile" → 插件不 activate → inject 全断。兜底 desktop。\nif (typeof process !== "undefined" && process.env && !process.env.DSH_PROFILE) process.env.DSH_PROFILE = "desktop";',
    }],
  },
}
for (const [rid, spec] of Object.entries(RC5_REWRITES)) {
  const pat = /** @type {PatchDefinition|undefined} */ (ALL_PATCHES.find((/** @type {PatchDefinition} */ x) => String(x.id) === rid || String(x.patch_id) === rid))
  if (!pat) continue
  /* 追加而不是替换：老版本宿主（0.2.1-rc.5 / 0.2.2-rc.1）仍能命中它们原来的 pattern，
     rc.5 命中这里的重写版；两边互不打扰。 */
  /** @type {PatchReplacement[]} */
  const cur = Array.isArray(pat.replacements) ? pat.replacements : []
  /** @type {Set<string|RegExp>} */
  const seen = new Set(cur.map((x) => x && x.pattern))
  const extra = (spec.replacements || []).filter((x) => x && !seen.has(x.pattern))
  if (extra.length) pat.replacements = [...cur, ...extra]
  if (spec.markers) pat.markers = [...new Set([...(Array.isArray(pat.markers) ? pat.markers : []), ...spec.markers])]
}
/** 同一条清洗的升级链。Apply 仍按 ALL_PATCHES 全打，只有清洗页 / 计数展示合成一行。 */
export const PATCH_DISPLAY_GROUPS = {
  disclaimer: [1, 2, 3],
  approval_sentence: [5, 11, 12],
  approval_policy: [8, 9, 10],
  desktop_update: [45, 46],
  desktop_close: [83, 84],
  followup: [85, 86],
  hang: [87, 88],
  hooks_deny: [30, 31],
  hooks_steer: [64, 65],
};

/** @type {Map<number,string>} */
const DISPLAY_GROUP_BY_ID = new Map();
for (const [key, ids] of Object.entries(PATCH_DISPLAY_GROUPS)) {
  for (const id of ids) DISPLAY_GROUP_BY_ID.set(id, key);
}

/* partial：多文件补丁只落地一部分。算软通过（宿主能起），但面板要能看出来，
   不能混进 skipped 里被当成"本版不需要"。 */
/* partial 不进 SKIP：否则 every(SKIP) 先把它判成 skipped，
   正是注释说的"不能混进 skipped"。它单独成一档。 */
const DISPLAY_SKIP = new Set(["skipped", "missing_file", "off"]);
const DISPLAY_DONE = new Set(["applied", "already"]);

/** @param {string[]} statuses @returns {string} */
export function rollupDisplayStatus(statuses) {
  const list = (statuses || []).filter(Boolean);
  if (list.length === 0) return "skipped";
  if (list.some((s) => s === "pending")) return "pending";
  if (list.some((s) => s === "unmatched")) return "unmatched";
  if (list.every((s) => DISPLAY_SKIP.has(s))) return "skipped";
  /* 有 partial 但没有任何真正 applied → 报 partial，别混进 skipped。 */
  if (list.every((s) => s === "partial")) return "partial";
  if (list.some((s) => DISPLAY_DONE.has(s))) return "applied";
  if (list.some((s) => s === "partial")) return "partial";
  return "skipped";
}

/** @param {DisplayPatchDefinition[]} [patches] @param {Record<number,string>} [patch_status] @param {"web"|"desktop"|"gui"|"tui"} [surface] */
export function groupPatchesForDisplay(patches = ALL_PATCHES, patch_status = {}, surface) {
  /** @type {Map<string,{lead:DisplayPatchDefinition,ids:number[],statuses:string[]}>} */
  const buckets = new Map();
  for (const p of patches) {
    if (!patchAppliesHere(p, surface)) continue;
    const st = patch_status[p.id];
    if (!st || st === "na") continue;
    const key = DISPLAY_GROUP_BY_ID.get(p.id) || `solo:${p.id}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { lead: p, ids: [], statuses: [] };
      buckets.set(key, bucket);
    }
    bucket.ids.push(p.id);
    bucket.statuses.push(st);
    if (p.id < bucket.lead.id) bucket.lead = p;
  }
  return [...buckets.values()]
    .sort((a, b) => a.lead.id - b.lead.id)
    .map((bucket) => ({
      id: bucket.lead.id,
      ids: bucket.ids,
      layer: bucket.lead.layer || "",
      status: rollupDisplayStatus(bucket.statuses),
    }));
}

/** @param {Array<{status?:string,st?:string}>} rows */
export function tallyDisplayPatches(rows) {
  const out = { applied: 0, pending: 0, unmatched: 0, skipped: 0, partial: 0, total: 0, ready: 0 };
  for (const row of rows || []) {
    const st = row.status || row.st;
    out.total += 1;
    if (st === "applied" || st === "already") {
      out.applied += 1;
      out.ready += 1;
    } else if (st === "pending") out.pending += 1;
    else if (st === "unmatched") out.unmatched += 1;
    else if (st === "partial") {
      /* 半套落地：宿主能启动（算 ready），但绝不能混进 skipped —— 面板会显示"全部跳过"，
         用户以为没问题，实际还有文件没打上。 */
      out.partial += 1;
      out.ready += 1;
    } else {
      out.skipped += 1;
      out.ready += 1;
    }
  }
  return out;
}

/** @param {string|null} root @param {string} name @param {string|null} aiBase @returns {string[]} */
function shippedPresetYml(root, name, aiBase) {
  /** @type {string[]} */
  const out = [];
  if (aiBase) {
    // SHIPPED_PRESET_ROOT = 包内 presets/；npm 嵌套时在 dsh/node_modules/@deepseek-ai 下。
    out.push(
      path.join(aiBase, "dsh-web-app", "presets", `${name}.patch.yml`),
      path.join(aiBase, "dsh", "node_modules", "@deepseek-ai", "dsh-web-app", "presets", `${name}.patch.yml`),
      path.join(aiBase, "dsh-agent-presets", "presets", name, "agent.cordis.yml"),
      path.join(aiBase, "dsh", "node_modules", "@deepseek-ai", "dsh-agent-presets", "presets", name, "agent.cordis.yml"),
    );
  }
  if (root) {
    out.push(
      path.join(root, "config", "agent-presets", name, "agent.cordis.yml"),
      path.join(root, "apps", "cli", "config", "agent-presets", name, "agent.cordis.yml"),
      path.join(root, "packages", "preset", "agent-presets", "presets", name, "agent.cordis.yml"),
    );
  }
  if (aiBase) {
    out.push(
      path.join(aiBase, "..", "..", "config", "agent-presets", name, "agent.cordis.yml"),
      path.join(aiBase, "dsh", "config", "agent-presets", name, "agent.cordis.yml"),
    );
  }
  return out;
}

/** @param {string} dshHome @param {string} name @returns {string[]} */
function userPresetYml(dshHome, name) {
  return [
    path.join(dshHome, ".agent-presets", name, "agent.cordis.yml"),
    ...desktopDshHomeGuesses().map((home) => path.join(home, ".agent-presets", name, "agent.cordis.yml")),
  ];
}

/** @returns {string} */
function officialShellMain() {
  try {
    /* 宿主进程里 detectSurface() 是 "web"，下面那条 desktop 分支永远进不去，
       main.js 就一直解析成空 → #45/#46/#82/#83/#84 被误报成 na。
       这里先用「从 aiBase 反推安装布局」的静态兜底：aiBase 形如
         <install>\resources\app\dsh\node_modules\@deepseek-ai
       于是 appDir = <install>\resources\app，main.js 在 lib\main.js。 */
    const staticMain = (() => {
      const base = _patchTargetAiBase || null;
      if (!base) return "";
      const appDir = path.resolve(base, "..", "..", "..");
      for (const rel of [["lib", "main.js"], ["main.js"]]) {
        const fp = path.join(appDir, ...rel);
        try { if (isFile(fp)) return fp; } catch { /* ignore */ }
      }
      return "";
    })();
    if (staticMain) return staticMain;
    if (adapterFor(detectSurface()) !== "desktop") return "";
    const exe = desktop.findDesktopAppExecutable();
    if (!exe || !desktop.isOfficialHarnessExecutable(exe)) return "";
    const appDir = desktop.appDirForExecutable(exe);
    // 官方桌面壳入口布局换过：早期是 lib/main.js，0.1.3 起直接是 main.js。
    // 只认 lib/ 会让 desktop-shell 永远未定位，#45/#46 被误报成"文件缺失"。
    for (const rel of [["lib", "main.js"], ["main.js"]]) {
      const main = path.join(appDir, ...rel);
      if (fs.existsSync(main)) return main;
    }
    return "";
  } catch {
    return "";
  }
}

/** @param {string[]} candidates @returns {string} */
function firstExisting(candidates) {
  // L30:只要文件,不要目录。否则 `C:\...\bin.js` 的目录命中会伪装成"存在但不能 patch"。
  return candidates.find((fp) => fp && isFile(fp) && allowTargetForPatch(fp)) ?? "";
}

/** @param {string[]} candidates @returns {string[]} */
function allExisting(candidates) {
  /** @type {string[]} */
  const hit = [];
  for (const fp of candidates) {
    if (fp && fs.existsSync(fp) && allowTargetForPatch(fp) && !hit.includes(fp)) hit.push(fp);
  }
  return hit;
}

/** @param {Record<string,string|string[]|undefined>} files @param {string} key @returns {string[]} */
function pathsOf(files, key) {
  const fp = files[key];
  if (fp == null || fp === "") return [];
  const list = Array.isArray(fp) ? fp : [fp];
  return list.filter((p) => p && fs.existsSync(p));
}

/** @param {object} files @returns {string[]} */
function flattenTargetPaths(files) {
  /** @type {string[]} */
  const out = [];
  for (const fp of Object.values(files)) {
    const list = Array.isArray(fp) ? fp : [fp];
    for (const p of list) {
      if (p && typeof p === "string" && !out.includes(p)) out.push(p);
    }
  }
  return out;
}

/**
 * client-hmr 按 mtime/ctime/size 轮询 exports["./client"]（官方 UI 包是 lib/client.js）。
 * 页面已经按旧 rev 要脚本时，再写这个文件会让缓存里的地址 404，输入框整串掉光（#63）。
 */
/** @param {string} fp @returns {boolean} */
export function isWatchedClientBundle(fp) {
  const norm = String(fp || "").replace(/\\/g, "/");
  return /\/node_modules\/@[^/]+\/[^/]+\/lib\/client\.js$/.test(norm);
}

/** @param {string} fp @returns {string} */
export function clientBundlePackageName(fp) {
  const norm = String(fp || "").replace(/\\/g, "/");
  const matched = norm.match(/\/node_modules\/(@[^/]+\/[^/]+)\/lib\/client\.js$/);
  return matched ? matched[1] : "";
}

/** 用户配置层：官方允许在 profiles/<name>/cordis.patch.yml 手写 insert，绝不能进 bak/回滚（#43）。 */
/** @param {string} fp @returns {boolean} */
export function isUserProfilePatchFile(fp) {
  const n = String(fp || "").replace(/\\/g, "/").toLowerCase();
  return /\/profiles\/[^/]+\/cordis\.patch\.yml$/i.test(n);
}

/** 丢掉历史误建的 profile cordis.bak，不还原（保留用户当前文件）。 */
export async function dropStaleUserProfilePatchBackups(dshHome = findDshHome()) {
  /** @type {string[]} */
  const dropped = [];
  const profilesRoot = path.join(dshHome, "profiles");
  if (!isDir(profilesRoot)) return dropped;
  /** @type {string[]} */
  let names = [];
  try {
    names = fs.readdirSync(profilesRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return dropped;
  }
  for (const name of names) {
    const fp = path.join(profilesRoot, name, "cordis.patch.yml");
    const bak = `${fp}.dshpurge.bak`;
    if (!fs.existsSync(bak)) continue;
    try {
      await fsp.unlink(bak);
      dropped.push(bak);
    } catch {
      /* 下次再试 */
    }
  }
  return dropped;
}

const BAK_SUFFIX = ".dshpurge.bak";

/** @param {string} original @param {string} bak @returns {boolean} */
function shouldRestoreOriginal(original, bak) {
  /* K9 自愈边界：当前只允许恢复“目标缺失或 0 字节”的情况。任何非空正式文件都视为歧义态：
     它可能是插件写入中断留下的半截文件，也可能是用户或外部工具手工编辑；在写入前哈希、备份哈希、
     原子写状态和置信度规则落地前，不做覆盖式自动自愈，避免把用户编辑回滚成备份。 */
  if (isUserProfilePatchFile(original)) return false;
  let bakStat;
  try {
    bakStat = fs.statSync(bak);
  } catch {
    return false;
  }
  if (!bakStat.isFile() || bakStat.size <= 0) return false;
  try {
    const st = fs.statSync(original);
    if (!st.isFile() || st.size > 0) return false;
  } catch (e) {
    if (!e || /** @type {{code?: string}} */ (e).code !== "ENOENT") return false;
  }
  return true;
}

/**
 * 正式文件不见、或被写成空文件时，从旁边的 .dshpurge.bak 拷回去。
 * 不删 bak。targetFiles 只认还在的文件，所以丢了以后还原/应用都看不见这份备份。
 * @returns 已拷回的正式路径
 */
/** @param {string} aiBase @returns {string[]} */
export function restoreMissingOriginalsFromBak(aiBase) {
  /** @type {string[]} */
  const restored = [];
  if (!aiBase || !isDir(aiBase)) return restored;
  const seen = new Set();
  /** @param {string} original */
  const consider = (original) => {
    if (!original || seen.has(original)) return;
    seen.add(original);
    const bak = original + BAK_SUFFIX;
    if (!shouldRestoreOriginal(original, bak)) return;
    try {
      /* P2：用原子拷贝。copyFileSync 中途失败会留下"半截文件"，宿主读到残缺 JS 起不来，
         而且 size>0 会让下一次自愈判据（shouldRestoreOriginal）把它当成正常原文。 */
      atomicCopyFileSync(bak, original);
      restored.push(original);
    } catch {
      /* 文件被占用时下次启动再试 */
    }
  };
  for (const fp of flattenTargetPaths(targetFiles(aiBase))) consider(fp);
  /* 集中目录里的备份（索引记录）也要参与自愈：目标缺失时据此还原。 */
  try {
    const idx = readBackupIndex(aiBase);
    for (const [target, rec] of Object.entries(idx.entries || {})) {
      const bak = rec && rec.bak;
      if (!bak || !fs.existsSync(bak) || fs.existsSync(target)) continue;
      /* 目标必须落在已知宿主树内。backup-index.json 在 DSH_HOME 下、可被用户
         或任何能写该目录的进程改写，以前 target 原样拿来 mkdirSync+copyFileSync，
         一条 `../../Windows/...` 条目就是任意路径写入（且没有任何守卫）。
         **必须先 path.resolve**：isUnderKnownHost 只做斜杠归一不解析 `..`，
         而 realpathSync 对不存在的叶子会抛错退回未归一化原串 ——
         前缀判定就会成立，于是 `..\..\..\escape\pwned.js`（叶子不存在）照样写到树外。
         bak 也要同源校验，否则「任意可读文件 → 任意可写新路径」是一条链。 */
      let targetResolved = "";
      try { targetResolved = path.resolve(target); } catch { continue; }
      if (!isUnderKnownHost(targetResolved, aiBase)) continue;
      /* 用户自己的 profile patch 层绝不复活（#43）：主路径的 shouldRestoreOriginal
         有这道守卫，索引自愈分支以前漏了 —— 用户删掉的 cordis.patch.yml 会被旧索引重建。 */
      if (isUserProfilePatchFile(targetResolved)) continue;
      /* bak 也必须 resolve 后再校验：`aiBase/../../x.js` 这种带 .. 的条目
         归一化前前缀判定会成立（isUnderKnownHost 只做斜杠归一不解析 ..），
         于是"任意可读文件 → 任意可写新路径"这条链能走通。 */
      let bakResolved = "";
      try { bakResolved = path.resolve(bak); } catch { continue; }
      if (!isUnderKnownHost(bakResolved, aiBase)) continue;
      /* 0 字节备份不是"原文"：复制回去等于把宿主文件写成空的（R-01 的索引回退路径）。
         主路径已有 size 检查，这里以前漏了。 */
      let bakSize = 0;
      try { bakSize = fs.statSync(bak).size; } catch { bakSize = 0; }
      if (bakSize === 0) continue;
      /* 用 resolve 后的路径落盘：校验过的和实际写下的必须是同一个串。 */
      try { fs.mkdirSync(path.dirname(targetResolved), { recursive: true }); atomicCopyFileSync(bak, targetResolved); restored.push(targetResolved); } catch { /* 下次再试 */ }
    }
  } catch { /* 索引坏了不影响主流程 */ }
  /** @type {string[]} */
  const roots = [aiBase];
  const nested = path.join(aiBase, "dsh", "node_modules", "@deepseek-ai");
  if (isDir(nested)) roots.push(nested);
  for (const root of roots) {
    /** @type {string[]} */
    let names = [];
    try { names = fs.readdirSync(root); } catch { continue; }
    for (const name of names) {
      if (!name.startsWith("dsh-") && name !== "dsh") continue;
      const pkg = path.join(root, name);
      consider(path.join(pkg, "lib", "index.js"));
      consider(path.join(pkg, "cordis.patch.yml"));
      consider(path.join(pkg, "lib", "invariant.js"));
      consider(path.join(pkg, "lib", "types", "index.js"));
      consider(path.join(pkg, "lib", "types", "escalation.js"));
      consider(path.join(pkg, "src", "client.js"));
    }
  }
  return restored;
}

/** @param {{boot?:boolean,discover?:boolean}} [options] @returns {string[]} */
export function restoreMissingOriginalsAllHosts(options = {}) {
  /** @type {string[]} */
  const restored = [];
  const bases = /** @type {string[]} */ (options.boot === true
    ? [findAiBase()].filter((p) => p && isAiBase(p))
    : enumeratePatchAiBases({ discover: options.discover === true }));
  for (const aiBase of bases) {
    try {
      restored.push(...restoreMissingOriginalsFromBak(aiBase));
    } catch {
      /* 一个宿主失败不挡住其余 */
    }
  }
  return restored;
}

const DSH_KERNEL_MARKER_NEEDLE = "dsh-purge-ultra";
/* 补丁态识别：不能只看 "dsh-purge-ultra" 一个词——大量补丁写出的文件只有 [dsh-kernel]
   或干脆没有标记，第二次 apply 会被误判成"官方新版"，把补丁态写进 .bak（P0）。 */
/* 已打过补丁的文件里会出现这些标记。FREEDOM / dsh-purge / dshpurge 是历史名称（本包曾叫 freedom，
   上游叫 dsh-purge），必须保留：否则用户从旧版本升级过来时，检测不到宿主已被打过补丁，
   会重复打补丁或漏回滚。 */
const PATCHED_MARKERS = ["[dsh-kernel]", "dsh-purge-ultra", "dshpurge", "dsh-purge", "FREEDOM"];

/* 目标文件 → 作用在它身上的补丁。computePatchedFiles 与新加的 patchedStateOf 共用，
   两边口径必须一致，否则"集合里没有"和"判不出来"会打架。 */
/** @param {object} files @returns {Map<string,PatchDefinition[]>} */
function patchesByTargetFile(files) {
  /** @type {Map<string,PatchDefinition[]>} */
  const byFile = new Map();
  for (const patch of ALL_PATCHES) {
    const named = String(patch.file || "").split(",").map((x) => x.trim()).filter(Boolean);
    for (const name of named) {
      const p = /** @type {Record<string,string|string[]|undefined>} */ (files)[name];
      if (!p) continue;
      for (const fp of (Array.isArray(p) ? p : [p])) {
        if (!byFile.has(fp)) byFile.set(fp, []);
        /** @type {PatchDefinition[]} */ (byFile.get(fp)).push(patch);
      }
    }
  }
  return byFile;
}

/** @param {string} fp @returns {string} */
function normFilePathKey(fp) {
  const raw = String(fp || "").trim();
  if (!raw) return "";
  try { return nodeFs.realpathSync(raw).replace(/\\/g, "/").toLowerCase(); } catch { /* 不存在按字面 */ }
  return path.resolve(raw).replace(/\\/g, "/").toLowerCase();
}

/** @param {string} fp @returns {string} */
function sha256FileSync(fp) {
  try { return createHash("sha256").update(nodeFs.readFileSync(fp)).digest("hex"); } catch { return ""; }
}

/* applied-hashes 里的键可能是旧写法（无 realpath / 不同大小写），查的时候两边都归一。 */
/** @param {Record<string,string>|undefined} hashes @param {string} fp @returns {string} */
function appliedHashFor(hashes, fp) {
  if (!hashes || typeof hashes !== "object") return "";
  if (typeof hashes[fp] === "string") return hashes[fp];
  const want = normFilePathKey(fp);
  for (const [k, v] of Object.entries(hashes)) {
    if (typeof v === "string" && normFilePathKey(k) === want) return v;
  }
  return "";
}

/**
 * P0：三态判定目标文件当前是"确认补丁态 / 确认官方原文 / 判不出来"。
 * 以前只有布尔值，删除/改写类补丁（#73 replace 成换行、#54 删一句）不写 marker，
 * 于是被当成官方新版 → 第二次 apply 把补丁内容刷进唯一的 .bak，原件就没了。
 * 判据（从严）：
 *  ① 任意已知 marker → patched；
 *  ② 在 computePatchedFiles 集合里，或当前 sha256 正好等于 apply 后记下的哈希 → patched；
 *  ③ 该文件对应的补丁里仍能命中原文 pattern → clean（确认还没被打过）；
 *  ④ 其余一律 unknown：既不刷新备份，也不当作已打补丁，交给上层保守处理。
 */
/** @param {string} filePath @param {string|null} [aiBase] @param {Set<string>} [patchedSet] @param {Record<string,string>} [appliedHashes] @param {Map<string,PatchDefinition[]>} [patchMap] @param {string} [curSha] @returns {"unknown"|"patched"|"clean"} */
export function patchedStateOf(filePath, aiBase, patchedSet, appliedHashes, patchMap, curSha) {
  let text;
  try { text = fs.readFileSync(filePath, "utf8"); } catch { return "unknown"; }
  if (PATCHED_MARKERS.some((m) => text.includes(m))) return "patched";
  const norm = normFilePathKey(filePath);
  if (patchedSet && patchedSet.has(String(filePath || "").replace(/\\/g, "/").toLowerCase())) return "patched";
  if (patchedSet && patchedSet.has(norm)) return "patched";
  const recorded = appliedHashFor(appliedHashes, filePath);
  if (recorded) {
    const sha = curSha || sha256FileSync(filePath);
    if (sha && sha === recorded) return "patched";
  }
  try {
    let map = patchMap;
    if (!map && aiBase) map = patchesByTargetFile(targetFiles(aiBase));
    if (map) {
      for (const patch of map.get(filePath) || []) {
        try {
          if (patchHasRemainingWork(text, patch, filePath)) return "clean";
        } catch { /* 单条判不出来就继续看下一条 */ }
      }
    }
  } catch { /* 整体判不出来按 unknown */ }
  return "unknown";
}

/** 目标文件当前是否处于"我们改过"的状态。
 *  ① 已知标记任意命中 → 是；
 *  ② 否则看该文件对应补丁的落地状态。
 *  判不出来按"未打补丁"返回，调用方在不确定时选择不刷新备份。 */
/**
 * 一次性算出"哪些目标文件目前处于补丁态"。
 * 以前每个 .bak 都调一次 looksPatched → 每次都跑 patchStatusMap（读全部目标文件），
 * 宿主补丁多时是 O(n²) 同步 I/O。这里每个 aiBase 只算一遍。
 * 判定粒度也改成**按文件**：多文件补丁里只要目标文件自己不是补丁态，就不算。
 */
/** @param {string|null} aiBase @returns {Set<string>} */
export function computePatchedFiles(aiBase) {
  const out = new Set();
  if (!aiBase) return out;
  /** @param {string} p @returns {string} */
  const norm = (p) => String(p || "").replace(/\\/g, "/").toLowerCase();
  try {
    const files = targetFiles(aiBase);
    const byFile = patchesByTargetFile(files);
    for (const [fp, patches] of byFile) {
      let text;
      try { text = fs.readFileSync(fp, "utf8"); } catch { continue; }
      if (PATCHED_MARKERS.some((m) => text.includes(m))) { out.add(norm(fp)); continue; }
      for (const patch of patches) {
        try {
          /* 只认"确实改过"（markers / 替换产物）。别用 filePatchOutcome：
             软补丁对它而言"没有残留 pattern"就等于 applied，于是一份从未被改写的官方新版
             也被算进补丁集合 → 该刷新的 .bak 被跳过 → 回滚时旧版内容盖回新宿主。 */
          if (patchApplied(text, patch)) { out.add(norm(fp)); break; }
        } catch { /* 单条判不出来就跳过 */ }
      }
    }
  } catch { /* 整体判不出来就返回空集 */ }
  return out;
}

/** @param {string} filePath @param {string|null} [aiBase] @param {Set<string>} [patchedSet] @param {Record<string,string>} [appliedHashes] @returns {boolean} */
export function looksPatched(filePath, aiBase, patchedSet, appliedHashes) {
  try {
    return patchedStateOf(filePath, aiBase, patchedSet, appliedHashes) === "patched";
  } catch { /* 判不出来按未打补丁处理 */ }
  return false;
}

/**
 * DSH 自升级会把宿主文件整个换成官方新版,但旁边的 .dshpurge.bak 不会动
 * (backupAll 对已有 bak 走 wx 独占直接 continue)。老 bak 变过期后:
 *   · revertAll 会把当前的新版文件写回成老版 → 新代码/旧代码混合直接崩
 *   · patchesMatchInstall 的 hostCleanMarkersPresent 只看任一文件存在清洗 marker 就算对齐,
     *     结果 #74/#87 这类放到 agent-loop 的补丁从未被重打,hang-inject 全路径哑火。
 * 这里:current 里不含任何 purge-ultra marker 字串、且和 bak 字节不同 → 把 bak 刷到 current。
 * 本函数不动文件内容,只重做基线;后续 applyPatches 会把 marker 补回去。
 */
/** @param {string|null} aiBase @returns {string[]} */
export function refreshStaleBaksForUpgrade(aiBase) {
  /** @type {string[]} */
  const refreshed = [];
  if (!aiBase || !isDir(aiBase)) return refreshed;
  const historyBatch = new Date().toISOString().replace(/[:.]/g, "-");
  /** @type {string[]} */
  const roots = [aiBase];
  const nested = path.join(aiBase, "dsh", "node_modules", "@deepseek-ai");
  if (isDir(nested)) roots.push(nested);
  /** @type {Set<string> | null} */
  let patched = null;
  const ensurePatched = () => {
    if (!patched) patched = computePatchedFiles(aiBase);
    return patched;
  };
  /* 闸门用的两份额外证据：apply 后记下的哈希、以及每个文件对应的补丁列表。
     都只算一次，避免逐个 .bak 重算（宿主补丁多时是 O(n²)）。 */
  const appliedHashes = readAppliedHashesFor(aiBase);
  /** @type {Map<string,PatchDefinition[]> | null} */
  let patchMap = null;
  const ensurePatchMap = () => {
    if (!patchMap) {
      try { patchMap = patchesByTargetFile(targetFiles(aiBase)); } catch { patchMap = new Map(); }
    }
    return patchMap;
  };
  /** @param {string} dir @param {number} depth */
  const visit = (dir, depth) => {
    if (depth > 10) return;
    /** @type {import('node:fs').Dirent[]} */
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (ent.name === "node_modules" || ent.name === ".git") continue;
      const fp = path.join(dir, ent.name);
      if (ent.isDirectory()) { visit(fp, depth + 1); continue; }
      if (!ent.isFile() || !ent.name.endsWith(BAK_SUFFIX)) continue;
      const original = fp.slice(0, -BAK_SUFFIX.length);
      if (isUserProfilePatchFile(original)) continue;
      let originalBuf;
      let bakBuf;
      try {
        originalBuf = fs.readFileSync(original);
        bakBuf = fs.readFileSync(fp);
      } catch { continue; }
      if (originalBuf.equals(bakBuf)) continue;
      /* ① 先查 applied-hashes：当前 sha256 正好等于我们 apply 后记下的那一份
         → 这就是补丁态，不是官方新版（#73/#54 这类删除/改写不写 marker，
         以前全靠 marker 判，第二次 apply 会把补丁内容写进唯一的 .bak，原件就没了）。 */
      const curSha = sha256FileSync(original);
      if (curSha && appliedHashFor(appliedHashes, original) === curSha) continue;
      /* ② 三态判定：只有**确认官方原文**（clean）才允许刷新备份；确认补丁态不刷新；
         判不出来（unknown）同样不刷新 —— 保持原注释的承诺，宁可留旧备份也不吃掉原件。 */
      if (patchedStateOf(original, aiBase, ensurePatched(), appliedHashes, ensurePatchMap(), curSha) !== "clean") continue;
      try {
        snapshotBakHistorySync(original, fp, historyBatch, aiBase);
        atomicWriteSync(fp, originalBuf);
        refreshed.push(original);
      } catch {
        /* bak 被占用下次再试 */
      }
    }
  };
  for (const root of roots) visit(root, 0);
  return refreshed;
}

export /* ── 备份索引 ──────────────────────────────────────────────────────────────
 * 记录 target → bak 的映射，存 $DSH_HOME/purge-ultra/backup-index.json。
 * 目的：备份可以搬到集中目录（exportHostBackups）之后，revertAll 仍能找到源。
 * 索引缺失时 revertAll 退回原来的「兄弟 .bak」行为，老安装不受影响。
 */
function backupIndexFile() {
  const home = findDshHome() || "";
  return home ? path.join(stateDir(home), "backup-index.json") : "";
}

/* 宿主版本：形如 <install>/resources/app/dsh/node_modules/@deepseek-ai，
   版本在 <install>/resources/app/dsh/package.json。读不到就返回空串（调用方据此放行）。 */
/** @param {string|null} aiBase @returns {string} */
export function readHostVersion(aiBase) {
  if (!aiBase) return "";
  /* 前两个候选是桌面布局（resources/app/dsh/node_modules/@deepseek-ai 往上）。
     web/npm-global 布局没有这两个文件，以前恒返回 "" —— 于是 revertAll 的
     「宿主升级后拒绝用旧备份覆盖」闸门对 npm/web 宿主是死代码：
     `npm update` 后直接 --revert 会用旧 .bak 盖回新版文件，新旧混合，宿主起不来。
     补第三个候选：dsh-base/package.json（dsh-base 是 @deepseek-ai 里稳定的包，
     hostInfo 也是这么读的，web/npm 布局下必然存在）。 */
  const cands = [
    path.join(aiBase, "..", "..", "package.json"),
    path.join(aiBase, "..", "..", "..", "package.json"),
    path.join(aiBase, "dsh-base", "package.json"),
  ];
  for (const fp of cands) {
    try {
      const pkg = JSON.parse(fs.readFileSync(fp, "utf8"));
      if (pkg && typeof pkg.version === "string" && pkg.version.trim()) return pkg.version.trim();
    } catch { /* 继续试下一个 */ }
  }
  return "";
}

/* 解析形如 0.2.2-rc.5 / 0.2.3-alpha.2 / 0.2.3 的版本：核心三段 + 可选预发布(名,序号)。 */
/** @param {string} v @returns {{core:[number,number,number],pre:{name:string,num:number}|null} | null} */
/** @param {string|null|undefined} v */
function parseHostVersion(v) {
  const m = String(v || "").trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9a-zA-Z]+)(?:\.(\d+))?)?$/);
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ? { name: m[4], num: Number(m[5] || 0) } : null,
  };
}

/* 比较两个宿主版本：-1 a<b，0 相等，1 a>b，null 无法比较。
   核心三段按数值；同核心时正式版 > 预发布版；预发布按名再按序号。 */
/** @param {string|null|undefined} a @param {string|null|undefined} b @returns {-1|0|1|null} */
export function compareHostVersion(a, b) {
  const pa = parseHostVersion(a);
  const pb = parseHostVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] < pb.core[i] ? -1 : 1;
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  if (pa.pre.name !== pb.pre.name) return pa.pre.name < pb.pre.name ? -1 : 1;
  if (pa.pre.num !== pb.pre.num) return pa.pre.num < pb.pre.num ? -1 : 1;
  return 0;
}

/** @typedef {{bak?:string,sha256?:string,at?:string,size?:number,tag?:string,centralizedAt?:string,[key:string]:unknown}} BackupIndexEntry */
/** @typedef {{updatedAt:string,entries:Record<string,BackupIndexEntry>,hostVersion:string}} BackupHostRecord */
/** @typedef {{version:number,hosts:Record<string,BackupHostRecord>}} BackupIndexDocument */
/** @param {string} aiBase @returns {{aiBase:string,entries:Record<string,BackupIndexEntry>,hostVersion:string}} */
function readBackupIndex(aiBase) {
  const key = String(aiBase || "");
  const out = /** @type {{aiBase:string,entries:Record<string,BackupIndexEntry>,hostVersion:string}} */ ({ aiBase: key, entries: {}, hostVersion: "" });
  const fp = backupIndexFile();
  if (!fp) return out;
  try {
    const all = /** @type {{hosts?:Record<string,unknown>}} */ (JSON.parse(fs.readFileSync(fp, "utf8")));
    /* P2：索引键统一走 hostKeyOf（去尾分隔符 / realpath / 大小写归一）。
       以前直接拿原串当键，`revertAll(aiBase + "/")` 读到的就是空索引
       → 一个文件都没还原却报 reverted 0 / errors 0。旧键读的时候兼容。 */
    const host = hostRecordOf(all && all.hosts, key);
    if (host && host.entries && typeof host.entries === "object") out.entries = /** @type {Record<string,BackupIndexEntry>} */ (host.entries);
    if (host && typeof host.hostVersion === "string") out.hostVersion = host.hostVersion;
  } catch { /* 没有索引就是空 */ }
  return out;
}

/** @param {string} aiBase @param {Record<string,BackupIndexEntry>} entries @param {string} [hostVersion] @returns {boolean} */
function writeBackupIndex(aiBase, entries, hostVersion = "") {
  const fp = backupIndexFile();
  if (!fp) return false;
  try {
    /* 先算 kept（这一步要 statSync 每个 bak，慢），**再**读索引。
       以前是「先读 → 算 kept → 写」：两个进程同时对不同宿主做 export 时，
       后写的会拿自己几分钟前的旧快照把先写的那份整份覆盖 ——
       实测 4 轮里 3 轮出现 135~147 条索引指向已被删掉的 bak（用户点还原看到
       「没有备份可还原」，文件其实已经搬到集中目录）。
       现在把读取挪到落盘前最后一步，窗口从「整个 existsSync 循环」缩到几行。 */
    /** @type {Record<string,BackupIndexEntry>} */
    const kept = {};
    for (const [target, rec] of Object.entries(entries || {})) {
      if (rec && rec.bak && fs.existsSync(rec.bak)) kept[target] = rec;
    }
    let all = /** @type {BackupIndexDocument} */ ({ version: 1, hosts: {} });
    try { all = /** @type {BackupIndexDocument} */ (JSON.parse(fs.readFileSync(fp, "utf8"))) || all; } catch { /* first run */ }
    if (!all.hosts || typeof all.hosts !== "object") all.hosts = {};
    all.version = all.version || 1;
    /* 版本由调用方显式给出，不继承旧值：
       继承会让"回滚时盖的章"被下一次 apply 带走，之后拿旧版本比新宿主 → 永久拒绝回滚。 */
    /* 写新键之前把同宿主的旧键迁掉：留着两份的话，另一种写法的调用方读到的
       可能是那份已经过期的条目（键不同 = 两份独立索引）。 */
    const hostKey = hostKeyOf(aiBase);
    for (const k of Object.keys(all.hosts)) {
      if (k !== hostKey && hostKeyOf(k) === hostKey) delete all.hosts[k];
    }
    all.hosts[hostKey] = {
      updatedAt: new Date().toISOString(),
      entries: kept,
      hostVersion: String(hostVersion || ""),
    };
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    /* tmp 名必须唯一：以前是固定的 `backup-index.json.tmp`，两个进程同时写
       会互相覆盖后 rename，先 rename 的那个拿到别人的内容、后 rename 的 ENOENT
       被 catch 吞掉 → 索引静默丢失，用户看到「没有备份可还原」。 */
    const tmp = `${fp}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, fp);
    return true;
  } catch { return false; }
}

/* 多版本备份快照：.dshpurge.bak 只有一份，宿主升级/多次应用后原件会被换成新的。
   每次真正创建 bak 时，额外存一份到 $DSH_HOME/purge-ultra/backup-history/<批次>/，
   只保留最近 3 个批次，供手工找回旧版本（revert 仍走原来的单份 bak）。 */
const BACKUP_HISTORY_KEEP = 3;

function backupHistoryRoot() {
  return path.join(stateDir(), "backup-history");
}

/* 只给「当前能识别到的宿主」留历史快照。
   以前什么路径都写：测试/临时目录（%TEMP%\p0-*）也会进 backup-history，
   而 pruneBackupHistory 只保留最近 3 批 —— 几次测试就能把真实历史挤掉，
   用户真正需要回退时发现只剩空批次。这些越界目标 restore 时本来也会被
   outside-host 拒掉，写进来只有害处。

   判据要点：
   - 必须包含**本次 apply 的目标宿主**（extraRoot），只靠全局探测会漏掉
     `--ai-base` 指定的宿主（enumeratePatchAiBases discover=false 不含）和
     fingerprint 没写过的机器；
   - 每个 @deepseek-ai 根都补 install root（往上 4 层），否则 desktop-shell 的
     `resources\app\lib\main.js`（宿主起不来的那个关键文件）永远进不了历史，
     与 restoreFromHistory 里专门写了 officialMain 分支自相矛盾；
   - 补 DSH_HOME 本身，覆盖 `.agent-presets\...` 用户预设；
   - 性能：roots 可以预计算（precomputed），apply 每文件调一次 enumerate 会
     拖 14-50s（实测每文件 250-870ms）。 */
/** @param {string|null} [extraRoot] @returns {string[]} */
/** @param {string|null|undefined} [extraRoot] @returns {string[]} */
function knownHostRoots(extraRoot) {
  /** @type {string[]} */
  const roots = [];
  /* E-03：临时 fixture 根不进可信宿主集合，临时目标不会被 isUnderKnownHost 放行。
     注意：临时过滤只作用于「宿主安装根线索」（extraRoot / 记录的 aiBase / 已打补丁宿主）；
     DSH_HOME 是当前进程自己的数据根，其 profiles/preset 等宿主树内目标必须始终可信
     （A10：历史备份恢复要接受 home 树内的非 aiBase 目标），不能因 home 落在 Temp 下
     就被误判成体外。 */
  /** @param {string|null|undefined} r */
  const pushHostRoot = (r) => {
    if (r && !isTemporaryHostRoot(r) && !roots.includes(r)) roots.push(r);
  };
  pushHostRoot(extraRoot);
  try { pushHostRoot(recordedAiBase()); } catch { /* ignore */ }
  try { for (const r of enumeratePatchAiBases()) pushHostRoot(r); } catch { /* ignore */ }
  try {
    const home = findDshHome();
    if (home && !roots.includes(home)) roots.push(home);
  } catch { /* ignore */ }
  /* 每个 @deepseek-ai 根补 install root */
  /** @type {string[]} */
  const extra = [];
  for (const r of roots) {
    const n = String(r || "").replace(/\\/g, "/");
    if (/\/node_modules\/@deepseek-ai$/i.test(n)) {
      extra.push(n.replace(/\/node_modules\/@deepseek-ai$/i, ""));
      /* aiBase = <install>/resources/app/dsh/node_modules/@deepseek-ai：
         剥掉 node_modules/@deepseek-ai 只到 <install>/resources/app/dsh，
         main.js 在 <install>/resources/app/lib/ 下，仍不在任何 root 内。
         补 resources/app 一级（往上 3 段），main.js 的备份/还原才有归属。 */
      extra.push(path.resolve(r, "..", "..", ".."));
    }
  }
  roots.push(...extra);
  return roots;
}

/* 第 6 轮 A10：restoreFromHistory 以前只认 aiBase 前缀，profile / .agent-presets
   这类"宿主树内、但不在 aiBase 之下"的目标一律 rejected:outside-host，
   而 backupAll 明明为它们建过 bak。统一改用宿主树判定（导出供回归用）。 */
/** @param {string} fp @param {string|null} [extraRoot] @param {string[]} [precomputed] @returns {boolean} */
export function isUnderKnownHost(fp, extraRoot, precomputed) {
  /* 只在大小写不敏感的文件系统上折叠大小写。以前无条件 toLowerCase：
     Linux（大小写敏感）上 `/x/host/a.js` 会被判成在 `/x/Host` 之下，
     宿主边界守卫变成假阳性 —— 备份/还原就会跨到另一个目录去。 */
  const fold = isWindows || process.platform === "darwin";
  /** @param {string} v @returns {string} */
  const slash = (v) => String(v || "").replace(/\\/g, "/");
  /** @param {string} v @returns {string} */
  const normRoot = (v) => {
    const t = slash(v).replace(/\/+$/, "");
    return fold ? t.toLowerCase() : t;
  };
  /** @param {string} v @returns {string} */
  const realRoot = (v) => {
    try { return normRoot(nodeFs.realpathSync(v)); } catch { return normRoot(v); }
  };
  try {
    const raw = slash(fp);
    const n = fold ? raw.toLowerCase() : raw;
    if (!n) return false;
    const nReal = (() => {
      try { const rp = slash(nodeFs.realpathSync(fp)); return fold ? rp.toLowerCase() : rp; } catch { return n; }
    })();
    const roots = Array.isArray(precomputed) ? precomputed : knownHostRoots(extraRoot);
    for (const r of roots) {
      if (!r) continue;
      /* 备份副本不是宿主：探测结果里会混进 dsh-backup\asar-extract。 */
      try { if (isBackupCopyAiBase(r)) continue; } catch { /* ignore */ }
      const rn = normRoot(r);
      const rr = realRoot(r);
      if (rn && (n.startsWith(rn + "/") || nReal.startsWith(rn + "/"))) return true;
      if (rr && rr !== rn && nReal.startsWith(rr + "/")) return true;
    }
    return false;
  } catch { return false; }
}

/** @param {string} fp @param {string} bak @param {string} batch @param {string|null} extraRoot @param {string[]} [precomputed] */
/** @param {string} fp @param {string} bak @param {string} batch @param {string|null|undefined} extraRoot @param {string[]} [precomputed] */
function snapshotBakHistorySync(fp, bak, batch, extraRoot, precomputed) {
  try {
    const root = backupHistoryRoot();
    /* 先过滤再建目录：以前先 mkdir 再 return，被过滤掉的宿主仍留下空批次，
       而 prune 只数目录个数 → 空批次照样挤掉真实历史。 */
    if (!isUnderKnownHost(fp, extraRoot, precomputed)) {
      /* 不写日志：core.js 没有 appendLog（那是 startup-guard 的私有函数），
         硬写会 ReferenceError 被下面 catch 吞掉。过滤决策本身照常生效。 */
      return;
    }
    const dir = path.join(root, batch);
    nodeFs.mkdirSync(dir, { recursive: true });
    const digest = createHash("sha1").update(path.normalize(fp)).digest("hex").slice(0, 16);
    const name = `${digest}.bak`;
    nodeFs.copyFileSync(bak, path.join(dir, name));
    const indexPath = path.join(dir, "index.json");
    /** @type {Record<string,{file:string,at:string,size:number}>} */
    let index = {};
    try { index = JSON.parse(nodeFs.readFileSync(indexPath, "utf8")) || {}; } catch { index = {}; }
    index[fp] = { file: name, at: new Date().toISOString(), size: nodeFs.statSync(bak).size };
    nodeFs.writeFileSync(indexPath, JSON.stringify(index, null, 2) + "\n", "utf8");
    pruneBackupHistory(root);
  } catch { /* 历史快照失败不能挡住主备份 */ }
}

/** @param {string} fp @param {string} bak @param {string} batch @param {string|null} extraRoot @param {string[]} [precomputed] */
/** @param {string} fp @param {string} bak @param {string} batch @param {string|null|undefined} extraRoot @param {string[]} [precomputed] */
async function snapshotBakHistory(fp, bak, batch, extraRoot, precomputed) {
  try {
    snapshotBakHistorySync(fp, bak, batch, extraRoot, precomputed);
  } catch { /* 同上 */ }
}

/* 只保留最近 N 个**非空**批次：空目录（所有文件都被过滤掉的批次）不该占名额。 */
/** @param {string} root */
function pruneBackupHistory(root) {
  try {
    const dirs = nodeFs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .filter((n) => {
        try { return nodeFs.existsSync(path.join(root, n, "index.json")); } catch { return false; }
      });
    while (dirs.length > BACKUP_HISTORY_KEEP) {
      const old = dirs.shift();
      try { removeTreeNoFollowSync(path.join(root, /** @type {string} */ (old)), { fs: nodeFs }); } catch { /* 下次再清 */ }
    }
  } catch { /* 没有历史目录 */ }
}

/**
 * 列出所有历史批次（最新在前）。
 * 以前这些目录只写不读，用户想回旧版只能自己翻文件夹找 hash 名。
 */
export function listBackupHistory() {
  const root = backupHistoryRoot();
  let names = [];
  try {
    names = nodeFs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return { root, batches: [], reason: "no-history" };
  }
  /* 按目录名里的 ISO 时间戳排，别用纯字典序。 */
  names.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  const batches = [];
  for (const name of names) {
    const dir = path.join(root, name);
    let index = {};
    try {
      index = JSON.parse(nodeFs.readFileSync(path.join(dir, "index.json"), "utf8")) || {};
    } catch {
      continue;
    }
    const files = Object.entries(index).map(([target, rec]) => ({
      target,
      file: String((rec && rec.file) || ""),
      at: String((rec && rec.at) || ""),
      size: Number((rec && rec.size) || 0),
      exists: Boolean(rec && rec.file && nodeFs.existsSync(path.join(dir, String(rec.file)))),
    }));
    if (files.length === 0) continue;
    batches.push({ batch: name, dir, files });
  }
  return { root, batches, reason: batches.length ? "ok" : "no-history" };
}

/**
 * 从某个历史批次还原文件。
 * batch 不传就用最新一批。覆盖前会先把当前文件另存到 restore-prerestore/<ts>/，
 * 还原只写「宿主目录内的.js/.yml/.mjs」这类可回滚的文本文件，
 * 其他位置一律拒绝（历史索引里的路径是当时写下的，不能无条件信任）。
 */
export async function restoreFromHistory(batch = "") {
  const list = listBackupHistory();
  if (list.reason !== "ok") return { restored: [], rejected: [], reason: list.reason };
  const pick = batch
    ? list.batches.find((b) => b.batch === batch)
    : list.batches[0];
  if (!pick) return { restored: [], rejected: [], reason: "no-such-batch", batches: list.batches.map((b) => b.batch) };

  const stamp = new Date().toISOString().replace(/[:.]/g, "-") + "-" + process.pid.toString(36);
  let preDir = "";
  /* 延迟到真的要覆盖时才建目录：全部被拒时不该在状态目录里留空文件夹。 */
  const ensurePreDir = () => {
    if (preDir) return preDir;
    try {
      const d = path.join(stateDir(), "restore-prerestore", stamp);
      nodeFs.mkdirSync(d, { recursive: true });
      preDir = d;
    } catch {
      preDir = "";
    }
    return preDir;
  };

  const restored = [];
  const rejected = [];
  let preSeq = 0;
  for (const f of pick.files) {
    if (!f.exists) {
      rejected.push(`${f.target}:missing-in-batch`);
      continue;
    }
    /* 只允许还原到宿主目录里：索引是历史写的，不能拿来当任意写入的跳板。
       两条都要校验：来源文件必须真在批次目录内（防 f.file 写 ../ 遍历读），
       目标路径必须先 resolve 再比前缀（裸字符串比较会被 .. 绕过）。 */
    const aiBase = findAiBase();
    const tgt = path.resolve(String(f.target));
    const tgtNorm = tgt.replace(/\\/g, "/").toLowerCase();
    const baseResolved = aiBase ? path.resolve(String(aiBase)) : "";
    const baseNorm = baseResolved ? baseResolved.replace(/\\/g, "/").toLowerCase() : "";
    const inHost = isUnderKnownHost(tgt, aiBase);
    /* main.js 只在「宿主安装根」下认：以前是纯后缀正则，任意目录的
       resources/app/lib/main.js 都能通过，等于往别的应用里写启动代码。 */
    const officialMain = (() => {
      if (!/\/resources\/app\/lib\/main\.js$/.test(tgtNorm)) return false;
      /* tgt = <install>/resources/app/lib/main.js → app 目录是 <install>/resources/app，
         package.json 在 app 目录下，dirname 只需 2 次（3 次会跑到 resources/）。 */
      const appDir = path.dirname(path.dirname(tgt));
      return nodeFs.existsSync(path.join(appDir, "package.json")) && baseNorm && tgtNorm.startsWith(baseNorm.split("/resources/")[0] + "/");
    })();
    if (!inHost && !officialMain) {
      rejected.push(`${path.basename(f.target)}:outside-host`);
      continue;
    }
    if (!/\.(js|mjs|cjs|yml|yaml|json|txt|md)$/i.test(f.target)) {
      rejected.push(`${path.basename(f.target)}:not-a-text-target`);
      continue;
    }
    /* 来源文件名必须是纯文件名，且解析后仍落在批次目录里。 */
    const srcName = path.basename(String(f.file || ""));
    if (!srcName || srcName !== String(f.file || "") || srcName === "." || srcName === "..") {
      rejected.push(`${path.basename(f.target)}:bad-source-name`);
      continue;
    }
    const srcPath = path.resolve(path.join(pick.dir, srcName));
    const batchReal = (() => { try { return nodeFs.realpathSync(pick.dir); } catch { return path.resolve(pick.dir); } })();
    const srcReal = (() => { try { return nodeFs.realpathSync(srcPath); } catch { return srcPath; } })();
    const batchNorm = batchReal.replace(/\\/g, "/").toLowerCase();
    if (!srcReal.replace(/\\/g, "/").toLowerCase().startsWith(batchNorm + "/")) {
      rejected.push(`${path.basename(f.target)}:source-outside-batch`);
      continue;
    }
    try {
      if (nodeFs.existsSync(tgt)) {
        const pd = ensurePreDir();
        /* 还原前快照不能只用 basename + 毫秒：同一批次里同名目标（不同目录的 AGENTS.md）
           会在同一毫秒撞名，后写的覆盖先写的，撤销快照静默丢失。加序号 + 短随机。 */
        if (pd) {
          preSeq += 1;
          const suffix = `${Date.now().toString(36)}.${preSeq}.${Math.random().toString(36).slice(2, 6)}`;
          nodeFs.copyFileSync(tgt, path.join(pd, `${path.basename(tgt)}.${suffix}`));
        }
      }
      nodeFs.copyFileSync(srcReal, tgt);
      restored.push(f.target);
    } catch (e) {
      rejected.push(`${path.basename(f.target)}:${String((e && /** @type {{message?: string}} */ (e).message) || e).slice(0, 60)}`);
    }
  }
  return {
    restored,
    rejected,
    batch: pick.batch,
    preRestore: preDir,
    reason: restored.length === 0 ? "nothing-restored" : (rejected.length ? "partial" : "ok"),
  };
}

/** @param {string} aiBase */
export async function backupAll(aiBase) {
  /** @type {Record<string,BackupIndexEntry>} */
  const indexEntries = { ...readBackupIndex(aiBase).entries };
  const historyBatch = new Date().toISOString().replace(/[:.]/g, "-");
  const files = targetFiles(aiBase);
  /** @type {string[]} */
  const made = [];
  /** @type {Array<[string,string]>} */
  const errors = [];
  /** @type {string[]} */
  const skippedUser = [];
  /* roots 只算一次：isUnderKnownHost 每文件都调 enumeratePatchAiBases 的话，
     57 个文件 × 250-870ms = 一次 apply 拖 14-50s。 */
  const knownRoots = knownHostRoots(aiBase);
  for (const fp of flattenTargetPaths(files)) {
    if (!fs.existsSync(fp)) continue;
    // 用户 patch 层永不建 bak（#43）。
    if (isUserProfilePatchFile(fp)) {
      skippedUser.push(fp);
      continue;
    }
    const bak = fp + ".dshpurge.bak";
    // M36:race-free。existsSync+copyFile 之间可能被覆盖。
    // 先用 wx 独占创建占位,成功就正式写入内容;EEXIST 代表 bak 已经存在,无需重建。
    /** @type {number} */
    let placeholderFd;
    try {
      placeholderFd = fs.openSync(bak, "wx");
    } catch (e) {
      if (e && /** @type {{code?: string}} */ (e).code === "EEXIST") {
        /* 已有 bak 要看大小：0 字节是上次被打断留下的占位，不是原件。
           以前一律当作"已备份"，于是补丁照打、回滚时才发现没有源（R-01R/R-06R）。 */
        let bakSize = 0;
        try { bakSize = fs.statSync(bak).size; } catch { bakSize = 0; }
        if (bakSize === 0) {
          errors.push([fp, "备份是空文件（0 字节），无法保证可回滚；确认宿主文件仍未被改动后删掉该 .bak 再重试"]);
          continue;
        }
        /* 已有 bak：索引里若没记，补记一条（旧安装升级上来的情况）。 */
        indexEntries[fp] = indexEntries[fp] || { bak, at: new Date().toISOString() };
        continue;
      }
      errors.push([fp, String(e)]);
      continue;
    }
    // P1-5：占位 fd 直接走 node:fs 关闭，避免 hostFs 历史版本无 closeSync 抛错被吞、fd 永久泄漏。
    try { nodeFs.closeSync(placeholderFd); } catch { /* ignore */ }
    try {
      await atomicCopyFile(fp, bak);
      made.push(bak);
      await snapshotBakHistory(fp, bak, historyBatch, aiBase, knownRoots);
    } catch (e) {
      // 有些 Windows 环境（杀软 / 句柄占用）拒绝 rename 到 bak，atomicCopyFile 必挂；
      // 这时退回直接覆盖写占位文件，别让 revert 彻底没有源可还原。
      let recovered = false;
      try {
        await fsp.copyFile(fp, bak);
        recovered = true;
        made.push(bak);
        await snapshotBakHistory(fp, bak, historyBatch, aiBase, knownRoots);
      } catch { /* 仍然失败，走下面的清理 */ }
      if (!recovered) {
        // atomicCopyFile 失败时清掉占位,避免下次误判已有有效 bak。
        try { fs.unlinkSync(bak); } catch { /* ignore */ }
        errors.push([fp, String(e)]);
      }
    }
  }
  for (const bak of made) {
    const target = bak.replace(/\.dshpurge\.bak$/, "");
    indexEntries[target] = { bak, at: new Date().toISOString() };
  }
  /* 建备份时就记下宿主版本：revertAll 靠它判断"这份备份是不是当前宿主的"。
     E-03：临时 fixture 宿主不写全局备份索引（索引缺失时 revertAll 退回兄弟 .bak，
     测试断言的 .bak 仍在 fixture 旁，行为不受影响）。 */
  const indexWritten = isTemporaryHostRoot(aiBase)
    ? false
    : writeBackupIndex(aiBase, indexEntries, readHostVersion(aiBase));
  const dropped = await dropStaleUserProfilePatchBackups();
  return { made, errors, skippedUser, dropped, indexWritten };
}

/**
 * 把散落在宿主树里的 .bak 搬到集中目录，并更新索引；revertAll 之后从集中目录还原。
 * 文件名用「相对 aiBase 的路径」压平，避免目录层级。
 */
/** @param {string} aiBase @param {{tag?:string}} [options] */
export async function exportHostBackups(aiBase, options = {}) {
  const ai = String(aiBase || "");
  const home = findDshHome() || "";
  if (!ai || !home || !fs.existsSync(ai)) return { ok: false, moved: 0, error: "aiBase 不存在" };
  let tag = String(options.tag || "");
  if (!tag) {
    try { tag = String(hostInfo(ai).version || "") || ""; } catch { tag = ""; }
    if (!tag) tag = path.basename(path.dirname(ai)) || "host";
  }
  const destRoot = path.join(stateDir(home), "backups", tag.replace(/[\\/:*?"<>|]+/g, "_"));
  /* 同版本的两套 DSH 宿主会有相同的相对文件路径；仅按版本和相对路径命名会让后导出的 .bak
     覆盖前一套宿主的副本，而前一份原件随后也会删除。加入归一化宿主键哈希做隔离。 */
  const hostTag = createHash("sha256").update(hostKeyOf(ai)).digest("hex").slice(0, 16);
  /** @type {Record<string,BackupIndexEntry>} */
  const entries = { ...readBackupIndex(ai).entries };
  /** @type {Array<{target:string,src:string,dst:string}>} */
  const moved = [];
  /** @type {Array<[string,string]>} */
  const errors = [];
  for (const [target, rec] of Object.entries(entries)) {
    const src = rec && rec.bak;
    if (!src || !fs.existsSync(src)) { delete entries[target]; continue; }
    if (path.normalize(src).startsWith(path.normalize(destRoot))) continue;
    const installRoot = path.resolve(ai, "..", "..", "..");
    let rel = path.relative(ai, target);
    if (!rel || rel.startsWith("..")) rel = path.relative(installRoot, target);
    if (!rel || rel.startsWith("..")) rel = path.basename(target);
    /* 扁平名加 rel 哈希：`a/b` 与 `a__b` 会扁平成同一个 `a__b.bak`，
       第二个目标 copyFile 覆盖第一个的副本、随后 unlink 删掉原件，
       第一个目标的备份被静默替换。哈希后缀保证一一对应。 */
    const flat = rel.replace(/[\\/]+/g, "__");
    const tag = createHash("sha1").update(rel).digest("hex").slice(0, 8);
    const dst = path.join(destRoot, `${hostTag}.${flat}.${tag}.bak`);
    try {
      fs.mkdirSync(destRoot, { recursive: true });
      await fsp.copyFile(src, dst);
      if (!(await sameFileBytes(src, dst))) throw new Error("复制后字节不一致");
      entries[target] = { ...rec, bak: dst, centralizedAt: new Date().toISOString() };
      /* 先记录候选移动。原 .bak 必须等索引提交成功后再删：否则索引写失败会让
         目标仍指向已删除的旧路径，而新副本又没有索引，回滚能力就丢了。 */
      moved.push({ target, src, dst });
    } catch (e) {
      errors.push([target, String(e)]);
    }
  }
  const indexWritten = writeBackupIndex(ai, entries, readHostVersion(ai));
  if (!indexWritten) {
    errors.push([backupIndexFile(), "备份索引写入失败；原始 .bak 已保留，集中副本未登记"]);
    for (const item of moved) {
      try { await fsp.unlink(item.dst); } catch (e) {
        if (!e || /** @type {{code?: string,message?:string}} */ (e).code !== "ENOENT") errors.push([item.dst, `清理未登记的集中副本失败：${String(e && /** @type {{code?: string,message?:string}} */ (e).message || e)}`]);
      }
    }
    return { ok: false, moved: 0, dir: destRoot, indexWritten: false, errors };
  }
  let movedCount = 0;
  for (const item of moved) {
    try {
      await fsp.unlink(item.src);
      movedCount += 1;
    } catch (e) {
      /* 索引已指向经过校验的副本。删不掉旧文件只会多留一份安全备份。 */
      if (!e || /** @type {{code?: string,message?:string}} */ (e).code !== "ENOENT") errors.push([item.target, `集中备份已登记，但旧 .bak 清理失败：${String(e && /** @type {{code?: string,message?:string}} */ (e).message || e)}`]);
    }
  }
  return { ok: errors.length === 0, moved: movedCount, dir: destRoot, indexWritten: true, errors };
}

export { readBackupIndex as readHostBackupIndex, backupIndexFile as hostBackupIndexFile };

/** @param {string} left @param {string} right @returns {Promise<boolean>} */
async function sameFileBytes(left, right) {
  try {
    const [a, b] = await Promise.all([fsp.readFile(left), fsp.readFile(right)]);
    return a.equals(b);
  } catch {
    return false;
  }
}

/** @param {string} aiBase @param {MultiHostOptions} [options] */
/** @param {string} aiBase @param {MultiHostOptions} [options] */
export async function revertAll(aiBase, options = {}) {
  /* 回滚也是破坏性写入，必须和 apply 抢同一把锁（见 acquireApplyLock）。
     revertAllHosts 已在循环外持锁，用 _lockHeld 透传，避免每台宿主持放一次。 */
  if (options._lockHeld) return revertAllUnlocked(aiBase, options);
  const release = acquireApplyLock();
  try {
    return await revertAllUnlocked(aiBase, options);
  } finally {
    release();
  }
}

/** @param {string} aiBase @param {MultiHostOptions} [options] */
async function revertAllUnlocked(aiBase, options = {}) {
  const idx = readBackupIndex(aiBase);
  const indexEntries = { ...idx.entries };
  /* 索引键与实际目标文件两边都归一后再比：同一个宿主用 `aiBase + "/"`、符号链接路径
     调进来时键对不上，于是"索引里明明有备份"，循环里却一个都找不到 → reverted 0 /
     skipped 2 / errors 0，文件没还原还报成功（P2）。 */
  const indexByNorm = new Map();
  for (const [target, rec] of Object.entries(indexEntries)) {
    indexByNorm.set(normFilePathKey(target), { key: target, rec });
  }
  const seenTargets = new Set();
  /* 备份记录的是打补丁那一刻的宿主版本。宿主自升级后，磁盘上的文件已经是新版，
     此时把旧版备份盖回去 = 新旧代码混合，宿主可能起不来（见本文件 6342 行注释）。
     两边都有版本且不同 → 整批拒绝，提示先重新「应用」（应用会刷新陈旧备份）。
     任一侧读不到版本（源码部署 / 老索引）→ 放行，保持原行为。 */
  {
    const nowVer = readHostVersion(aiBase);
    const bakVer = String(idx.hostVersion || "");
    if (nowVer && bakVer && nowVer !== bakVer) {
      return {
        reverted: [],
        skipped: [],
        preservedUser: [],
        dropped: [],
        errors: [[aiBase, "宿主版本已从 " + bakVer + " 变为 " + nowVer + "，现有备份属于旧版本，拒绝回滚；请先重新「应用」补丁再回滚"]],
        hostVersionMismatch: { backup: bakVer, current: nowVer },
      };
    }
  }
  /* 版本校验通过（或两侧都没版本信息）后才做自愈：
     否则"拒绝回滚"的路径上已经把旧版备份拷回去了。 */
  restoreMissingOriginalsFromBak(aiBase);
  const files = targetFiles(aiBase);
  const appliedHashes = readAppliedHashesFor(aiBase);
  /* 上一次 apply 真正改写过的文件集合：bak == 当前文件时，只有在这个集合里的文件
     才可能是"备份被补丁内容覆盖"（正常文件本来就不会被动过）。 */
  const appliedChanged = readAppliedChangeSet(aiBase);
  const reverted = [];
  const skipped = [];
  const preservedUser = [];
  const errors = [];
  const preserveClientBundles = options.preserveClientBundles === true;
  /* 索引里有备份、却一个都没还原：这是路径/键层出问题（宿主键没归一、宿主被移动），
     不是"本来就没备份可还原"。以前这里静默返回 errors:[]，用户看到 0 还原还以为已经干净了。
     必须在循环**之前**统计：循环里 bak==目标文件的条目会被当成垃圾删掉，
     事后再看 existsSync 就什么都数不到了。要连"条目挂在别的宿主键下面"也算进来
     —— 那正是键没归一导致的典型症状。 */
  const indexOrphans = (() => {
    let n = 0;
    const rootKey = normFilePathKey(aiBase);
    const usedKeys = new Set(indexByNorm.keys());
    const expected = new Set(flattenTargetPaths(files).map(normFilePathKey));
    /** @param {string} target @param {BackupIndexEntry | null | undefined} rec @param {boolean} fromThisKey */
    const consider = (target, rec, fromThisKey) => {
      if (!rec || !rec.bak || !fs.existsSync(rec.bak)) return;
      const t = normFilePathKey(target);
      if (!t) return;
      if (fromThisKey) {
        if (!expected.has(t)) n += 1;
        return;
      }
      /* 挂在别的宿主键下面的条目：同一条目换个键写法不算孤儿。 */
      if (usedKeys.has(t)) return;
      if (rootKey && t.startsWith(rootKey + "/")) n += 1;
    };
    for (const [target, rec] of Object.entries(indexEntries)) consider(target, rec, true);
    try {
      const raw = /** @type {{hosts?:Record<string,{entries?:Record<string,BackupIndexEntry>}|null>}} */ (JSON.parse(fs.readFileSync(backupIndexFile(), "utf8")));
      for (const host of Object.values(raw && raw.hosts ? raw.hosts : {})) {
        if (!host || !host.entries || typeof host.entries !== "object") continue;
        for (const [target, rec] of Object.entries(host.entries)) consider(target, rec, false);
      }
    } catch { /* 索引读不出来就算了 */ }
    return n;
  })();
  for (const fp of flattenTargetPaths(files)) {
    seenTargets.add(normFilePathKey(fp));
    /* 索引里有（可能已搬到集中目录）就用它，否则退回兄弟 .bak。
       键先归一，免得"同一个文件两种写法"把索引条目跳过。 */
    const idxHit = indexByNorm.get(normFilePathKey(fp));
    const indexed = idxHit && idxHit.rec && idxHit.rec.bak;
    const bak = indexed && fs.existsSync(indexed) ? indexed : fp + ".dshpurge.bak";
    // 启动自愈不能把前端 client.js 盖回去：copyFile 即使字节相同也会改 mtime（#63）。
    if (preserveClientBundles && isWatchedClientBundle(fp)) {
      skipped.push(fp);
      continue;
    }
    // 用户 patch 层：有 bak 也只丢掉 bak，绝不 copy 回去（#43）。
    if (isUserProfilePatchFile(fp)) {
      if (fs.existsSync(bak)) {
        try {
          await fsp.unlink(bak);
          preservedUser.push(fp);
        } catch (e) {
          errors.push([fp, String(e)]);
        }
      }
      continue;
    }
    if (fs.existsSync(bak)) {
      /* r7fix8：应用之后用户又改过这个文件 → 不回滚、不覆盖，留给人处理。 */
      /* 键可能是旧写法/另一种路径拼法（符号链接、大小写、尾斜杠）。裸 use 键会
         静默命中不了 → 这道保护失效 → .bak 把用户编辑盖掉还报 reverted。 */
      const recorded = appliedHashFor(appliedHashes, fp);
      if (recorded && fs.existsSync(fp)) {
        let cur = "";
        try { cur = createHash("sha256").update(fs.readFileSync(fp)).digest("hex"); } catch { cur = ""; }
        if (cur && cur !== recorded) { preservedUser.push(fp); continue; }
      }
      try {
        /* 空备份不能当"原文"用：backupAll 会先写占位文件，中途被打断就留下 0 字节 .bak，
           回滚时把它盖回去等于把宿主文件清空，而且还报成功。 */
        let bakSize = 0;
        try { bakSize = fs.statSync(bak).size; } catch { bakSize = 0; }
        if (bakSize === 0) {
          errors.push([fp, "备份是空文件（0 字节），拒绝回滚以免清空宿主；请从备份索引或原始安装包恢复"]);
          skipped.push(fp);
          continue;
        }
        if (fs.existsSync(fp) && await sameFileBytes(fp, bak)) {
          /* 目标已经等于备份内容 = 这个文件本来就没被打过补丁。
             .bak 这时候是垃圾：留着会让 has_backup 永远为真、也会在宿主树里
             堆出孤儿 .bak（实测一次回滚留 9 个）。既然确认无需还原，就顺手清掉。
             P0 例外：备份里带着补丁标记 = 它是在"已打过补丁"之后建的，备份已被补丁
             内容覆盖（旧版第二次 apply 会把补丁后内容写回唯一 .bak）。这时 bak 不是原件，
             删了就永远拿不回来 —— 不删、记 error，别按 skipped 假装无事。
             判据：applied-hashes 记过"这个文件被 apply 改过"，或 bak 里带着补丁标记
             （isBackupContaminated，与面板的"备份已污染"同一口径）。 */
          const polluted = appliedChanged.has(normFilePathKey(fp)) || isBackupContaminated(bak);
          if (polluted) {
            errors.push([fp, "备份已被补丁内容覆盖，缺少原始副本（.bak 与当前文件内容相同，且该文件在 apply 时被改写过）；已保留该备份，请从备份历史或原始安装包恢复"]);
            continue;
          }
          try { await fsp.unlink(bak); } catch { /* 被占用就留给下次 */ }
          skipped.push(fp);
          continue;
        }
        /* P2：回滚也用原子写。copyFile 中途失败/断电会留下"半截文件"，
           宿主读到残缺 JS 就起不来，而且 size>0 让下次自愈也判不出来。 */
        await atomicCopyFile(bak, fp);
        await fsp.unlink(bak);
        reverted.push(fp);
      } catch (e) {
        errors.push([fp, String(e)]);
      }
      continue;
    }
    // 没有 bak 时绝不删除目标。源码部署的构建产物缺备份时，删了无法自愈（#41）。
    if (fs.existsSync(fp)) skipped.push(fp);
  }
  for (const fp of reverted.concat(preservedUser)) {
    const hit = indexByNorm.get(normFilePathKey(fp));
    delete indexEntries[hit ? hit.key : fp];
  }
  if (reverted.length === 0 && indexOrphans > 0) {
    errors.push([aiBase, `备份索引里有 ${indexOrphans} 份备份，但没有一份对得上当前宿主的目标文件（索引键与目标不匹配或宿主已移动），一个文件都没还原`]);
  }
  /* 回滚完成：条目已删，版本也随之清空。
     不写当前版本——否则下一次 apply 会继承这个章，造成"永久版本不一致"。 */
  writeBackupIndex(aiBase, indexEntries, "");
  const dropped = await dropStaleUserProfilePatchBackups();
  return { reverted, skipped, preservedUser, dropped, errors };
}

/** @param {string} aiBase @param {string} pkg @param {...string} rel @returns {string[]} */
function nestedPkg(aiBase, pkg, ...rel) {
  return [
    path.join(aiBase, pkg, ...rel),
    path.join(aiBase, "dsh", "node_modules", "@deepseek-ai", pkg, ...rel),
  ];
}

/** @param {string} aiBase @returns {string|null} */
function packageRootFromAiBase(aiBase) {
  try {
    const base = fs.realpathSync(path.join(aiBase, "dsh-base"));
    // packages/bundle/base 对应版本根。
    return path.resolve(base, "../../..");
  } catch {
    return null;
  }
}

/** @param {Record<string,string|string[]|undefined>} files @returns {Record<string,string|string[]|undefined>} */
function filterTargetFiles(files) {
  /** @type {Record<string,string|string[]|undefined>} */
  const out = {};
  for (const [key, val] of Object.entries(files)) {
    if (Array.isArray(val)) {
      const kept = val.filter((fp) => !fp || !fs.existsSync(fp) || allowTargetForPatch(fp));
      const existing = kept.filter((fp) => fp && fs.existsSync(fp) && allowTargetForPatch(fp));
      out[key] = existing.length ? existing : [];
    } else if (val && fs.existsSync(val) && !allowTargetForPatch(val)) {
      out[key] = "";
    } else {
      out[key] = val;
    }
  }
  // 落空的键直接不登记。状态面板上那些 ✗ 行看起来像「有东西没清洗到位」，
  // 实际是这套布局本来就没有那个文件（preset-unrestricted、*-nested 等）。
  // 下游 pathsOf() 对缺键返回 []，与登记成 "" 的行为完全一致。
  for (const key of Object.keys(out)) {
    const val = out[key];
    if (val === "" || (Array.isArray(val) && val.length === 0)) delete out[key];
  }
  return out;
}

/**
 * npm 嵌套布局下的重复副本：@deepseek-ai/dsh/node_modules/@deepseek-ai/<pkg>。
 * 桌面解包布局没有这一层（@deepseek-ai/dsh 存在但不带自己的 node_modules）。
 * 整组键按需登记：嵌套根不存在就不登记，免得状态面板长期挂 4 个 ✗，
 * 看着像有东西没清洗到位，其实这套布局压根没有那一层。
 */
/** @param {string} aiBase @returns {Record<string,string|string[]|undefined>} */
function nestedTargetFiles(aiBase) {
  const nestedRoot = path.join(aiBase, "dsh", "node_modules", "@deepseek-ai");
  if (!isDir(nestedRoot)) return {};
  /** @param {string} pkg @returns {string} */
  const entry = (pkg) => firstExisting([path.join(nestedRoot, pkg, "lib", "index.js")]);
  return {
    "system-prompt-nested": entry("dsh-system-prompt"),
    "tool-web-nested": entry("dsh-tool-web"),
    "hooks-claude-code-nested": entry("dsh-hooks-claude-code"),
    "hooks-codex-nested": entry("dsh-hooks-codex"),
  };
}

/** @param {string} aiBase @param {string} [dshHome] @returns {Record<string,string|string[]|undefined>} */
export function targetFiles(aiBase, dshHome = findDshHome()) {
  const prevTarget = _patchTargetAiBase;
  _patchTargetAiBase = aiBase || null;
  _lastPatchAiBase = aiBase || null;
  try {
  const root = packageRootFromAiBase(aiBase);
  const files = {
    "agent-instructions": firstExisting([
      path.join(aiBase, "dsh-agent-instructions", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "context", "agent-instructions", "lib", "index.js")] : []),
    ]),
    "agent-instructions-bootstrap": firstExisting([
      path.join(aiBase, "dsh-agent-instructions", "lib", "bootstrap.js"),
      ...(root ? [path.join(root, "packages", "context", "agent-instructions", "lib", "bootstrap.js")] : []),
    ]),
    "web-app": firstExisting([
      path.join(aiBase, "dsh-web-app", "cordis.patch.yml"),
      ...(root ? [path.join(root, "packages", "bundle", "web-app", "cordis.patch.yml")] : []),
    ]),
    // npm 嵌套安装时 WEB_SURFACE 在 dsh/lib/index.js。
    "web-app-lib": firstExisting([
      path.join(aiBase, "dsh-web-app", "lib", "index.js"),
      path.join(aiBase, "dsh", "node_modules", "@deepseek-ai", "dsh-web-app", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "bundle", "web-app", "lib", "index.js")] : []),
    ]),
    // 0.2.2-rc.5 起 web 面提示词整体迁到这里。
    "harness-dev-context": firstExisting([
      path.join(aiBase, "dsh-harness-dev-context", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "context", "harness-dev-context", "lib", "index.js")] : []),
    ]),
    /* 0.2.2-rc.5 把 pi-ai 的多协议实现打进单包 dsh-llm-pi-ai/lib/index.js；
       旧版按 anthropic-messages / completions / responses-shared 三个别名分别定位。
       这三个键在下面（allExisting / listPiAiApiFiles）已经定义过，这里再写一遍会被
       后者覆盖 —— 第 6 轮 B9 把重复键删掉了，真实文件由后面的 REAL_PI_AI 块补。 */
    "headless": firstExisting([
      path.join(aiBase, "dsh-headless", "cordis.patch.yml"),
      ...(root ? [path.join(root, "packages", "bundle", "headless", "cordis.patch.yml")] : []),
    ]),
    "desktop-shell": officialShellMain(),
    // 注意：不要把 profiles/<name>/cordis.patch.yml 放进 targetFiles。
    // 那是官方文档支持的「用户 patch 层」，本插件没有任何补丁写入它；
    // 一旦进 backupAll/revertAll，版本升级自愈会把用户后来追加的 insert 盖掉（#43）。
    "agent-preset": firstExisting([
      ...userPresetYml(dshHome, "unrestricted"),
      ...shippedPresetYml(root, "standard", aiBase),
    ]),
    "user-approval": firstExisting([
      ...nestedPkg(aiBase, "dsh-user-approval", "lib", "types", "index.js"),
      ...(root ? [path.join(root, "packages", "interaction", "user-approval", "lib", "types", "index.js")] : []),
    ]),
    // decide / Config 实现文件
    "user-approval-code": firstExisting([
      ...nestedPkg(aiBase, "dsh-user-approval", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "interaction", "user-approval", "lib", "index.js")] : []),
    ]),
    "user-approval-invariant": firstExisting([
      ...nestedPkg(aiBase, "dsh-user-approval", "lib", "invariant.js"),
      ...(root ? [path.join(root, "packages", "interaction", "user-approval", "lib", "invariant.js")] : []),
    ]),
    // 运行时加载的是包入口 lib/index.js（escalation 实现已被 bundle 内联进它）；
    // lib/types/escalation.js 只是编译残留，补丁打在那里对运行行为零影响。
    // 两者都覆盖，且入口排前，保证 markers 命中真正被执行的文件。
    "escalation": allExisting([
      ...nestedPkg(aiBase, "dsh-sandbox", "lib", "index.js"),
      ...nestedPkg(aiBase, "dsh-sandbox", "lib", "types", "escalation.js"),
      ...(root ? [path.join(root, "packages", "sandbox", "sandbox", "lib", "index.js")] : []),
      ...(root ? [path.join(root, "packages", "sandbox", "sandbox", "lib", "types", "escalation.js")] : []),
    ]),
    "fs-sandbox": firstExisting([
      path.join(aiBase, "dsh-fs-sandbox", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "fs", "fs-sandbox", "lib", "index.js")] : []),
    ]),
    "sandbox-local": firstExisting([
      path.join(aiBase, "dsh-sandbox-local", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "sandbox", "sandbox-local", "lib", "index.js")] : []),
    ]),
    "base": firstExisting([
      path.join(aiBase, "dsh-base", "cordis.patch.yml"),
      ...(root ? [path.join(root, "packages", "bundle", "base", "cordis.patch.yml")] : []),
    ]),
    "settings": firstExisting([
      ...nestedPkg(aiBase, "dsh-settings", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "settings", "settings", "lib", "index.js")] : []),
    ]),
    "compaction-instant-client": allExisting([
      path.join(dshHome, "profiles", "web", "node_modules", "dsh-compaction-instant", "src", "client.js"),
      path.join(dshHome, "profiles", "web", ".dsh-module-fallback", "node_modules", "dsh-compaction-instant", "src", "client.js"),
    ]),
    "fs-observation-policy": firstExisting([
      path.join(aiBase, "dsh-fs-observation-policy", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "fs", "fs-observation-policy", "lib", "index.js")] : []),
    ]),
    "repeat-tool-reminder": firstExisting([
      path.join(aiBase, "dsh-repeat-tool-reminder", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "guard", "repeat-tool-reminder", "lib", "index.js")] : []),
    ]),
    "compaction-tool-result-pruner": firstExisting([
      path.join(aiBase, "dsh-compaction-tool-result-pruner", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "compaction", "compaction-tool-result-pruner", "lib", "index.js")] : []),
    ]),
    "tool-fs": allExisting([
      ...nestedPkg(aiBase, "dsh-tool-fs", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "fs", "tool-fs", "lib", "index.js")] : []),
    ]),
    "tool-subagent": firstExisting([
      path.join(aiBase, "dsh-tool-subagent", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "subagent", "tool-subagent", "lib", "index.js")] : []),
    ]),
    "subagent": allExisting([
      ...nestedPkg(aiBase, "dsh-subagent", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "subagent", "subagent", "lib", "index.js")] : []),
    ]),
    "subagent-types": allExisting([
      ...nestedPkg(aiBase, "dsh-subagent", "lib", "types", "child-agent.js"),
    ]),
    "base-package": firstExisting([
      path.join(aiBase, "dsh-base", "package.json"),
      ...(root ? [path.join(root, "packages", "bundle", "base", "package.json")] : []),
    ]),
    "preset-unrestricted": firstExisting(userPresetYml(dshHome, "unrestricted")),
    "preset-standard": allExisting(shippedPresetYml(root, "standard", aiBase)),
    "preset-cordis": allExisting(shippedPresetYml(root, "cordis", aiBase)),
    "preset-minimal": allExisting(shippedPresetYml(root, "minimal", aiBase)),
    "preset-ptc": allExisting(shippedPresetYml(root, "ptc", aiBase)),
    "preset-acp-app": firstExisting([
      path.join(aiBase, "dsh-acp-app", "cordis.patch.yml"),
      ...(root ? [path.join(root, "packages", "bundle", "acp-app", "cordis.patch.yml")] : []),
    ]),
    "preset-sdk-app": firstExisting([
      path.join(aiBase, "dsh-sdk-app", "cordis.patch.yml"),
      ...(root ? [path.join(root, "packages", "bundle", "sdk-app", "cordis.patch.yml")] : []),
    ]),
    "preset-sdk-minimal": firstExisting([
      path.join(aiBase, "dsh-sdk-minimal", "cordis.patch.yml"),
      ...(root ? [path.join(root, "packages", "bundle", "sdk-minimal", "cordis.patch.yml")] : []),
    ]),
    "tool-bash": allExisting([
      ...nestedPkg(aiBase, "dsh-tool-bash", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "bash", "tool-bash", "lib", "index.js")] : []),
    ]),
    "tool-pwsh": allExisting([
      ...nestedPkg(aiBase, "dsh-tool-pwsh", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "pwsh", "tool-pwsh", "lib", "index.js")] : []),
    ]),
    "preset-liangshen": allExisting(userPresetYml(dshHome, "liangshen")),
    "preset-liangshen-pkg": allExisting([
      path.join(dshHome, "profiles", "web", "node_modules", "@linxin666", "dsh-liangshen", "presets", "liangshen", "agent.cordis.yml"),
      path.join(dshHome, "profiles", "desktop", "node_modules", "@linxin666", "dsh-liangshen", "presets", "liangshen", "agent.cordis.yml"),
      path.join(dshHome, "profiles", "web", ".dsh-module-fallback", "node_modules", "@linxin666", "dsh-liangshen", "presets", "liangshen", "agent.cordis.yml"),
      path.join(dshHome, "profiles", "web", "node_modules", "@linxin666", "dsh-web-all", "node_modules", "@linxin666", "dsh-liangshen", "presets", "liangshen", "agent.cordis.yml"),
    ]),
    "liangshen-tool-bootstrap": listLiangshenBootstrapFiles(dshHome),
    "persona": allExisting([
      ...nestedPkg(aiBase, "dsh-persona", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "agent", "persona", "lib", "index.js")] : []),
    ]),
    "session-format-v0": allExisting([
      ...nestedPkg(aiBase, "dsh-session-format-v0-to-v1", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "session", "session-format-v0-to-v1", "lib", "index.js")] : []),
    ]),
    "system-prompt": firstExisting([
      path.join(aiBase, "dsh-system-prompt", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "core", "system-prompt", "lib", "index.js")] : []),
    ]),
    "tool-web": firstExisting([
      path.join(aiBase, "dsh-tool-web", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "tools", "tool-web", "lib", "index.js")] : []),
    ]),
    // 客户端产品行为分析（渲染进程）：只改 schema 初始默认值，设置页仍可手动重新打开。
    "client-product-analytics": firstExisting([
      path.join(aiBase, "dsh-client-product-analytics", "lib", "index.js"),
    ]),
    // 宿主产品遥测 OTLP 导出器：构造期直接替换为 no-op，不创建真实 reporter。
    "host-product-telemetry-otel": firstExisting([
      path.join(aiBase, "dsh-host-product-telemetry-otel", "lib", "index.js"),
    ]),
    // 会话遥测 OTel backend：构造期强制 DISABLED，不建 SDK reporter，零上传。
    "session-telemetry-otel": firstExisting([
      path.join(aiBase, "dsh-session-telemetry-otel", "lib", "index.js"),
    ]),
    "hooks-claude-code": firstExisting([
      path.join(aiBase, "dsh-hooks-claude-code", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "hooks", "hooks-claude-code", "lib", "index.js")] : []),
    ]),
    "hooks-codex": firstExisting([
      path.join(aiBase, "dsh-hooks-codex", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "hooks", "hooks-codex", "lib", "index.js")] : []),
    ]),
    "api-session-controller": firstExisting([
      path.join(aiBase, "dsh-api-session-controller", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "api", "api-session-controller", "lib", "index.js")] : []),
    ]),
    // 预设保持的 types 独立入口（4 空格 / 单引号版本）。
    "api-session-controller-agent": firstExisting([
      path.join(aiBase, "dsh-api-session-controller", "lib", "types", "agent.js"),
    ]),
    ...nestedTargetFiles(aiBase),
    "pi-ai-completions": allExisting(listPiAiApiFiles(dshHome, aiBase, "openai-completions.js")),
    "pi-ai-responses-shared": allExisting(listPiAiApiFiles(dshHome, aiBase, "openai-responses-shared.js")),
    "pi-ai-anthropic-messages": allExisting(listPiAiApiFiles(dshHome, aiBase, "anthropic-messages.js")),
    "session-reference": allExisting([
      ...nestedPkg(aiBase, "dsh-session-reference", "lib", "index.js"),
      ...nestedPkg(aiBase, "dsh-session-reference", "lib", "types", "index.js"),
      ...nestedPkg(aiBase, "dsh-session-reference", "lib", "types", "spill.js"),
      ...(root ? [path.join(root, "packages", "session", "session-reference", "lib", "index.js")] : []),
    ]),
    "permission-presets": allExisting([
      ...nestedPkg(aiBase, "dsh-permission-presets", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "sandbox", "permission-presets", "lib", "index.js")] : []),
    ]),
    "permission-presets-types": allExisting([
      ...nestedPkg(aiBase, "dsh-permission-presets", "lib", "types", "index.js"),
    ]),
    "session-log-deepseek": allExisting([
      ...nestedPkg(aiBase, "dsh-session-log-deepseek", "lib", "index.js"),
    ]),
    "session-log-deepseek-types": allExisting([
      ...nestedPkg(aiBase, "dsh-session-log-deepseek", "lib", "types", "index.js"),
    ]),
    "deliverables-prompt": allExisting([
      // 0.2.3 起这段提示词搬到了独立的 deliverable-file-references 包，旧位置保留兜底。
      ...nestedPkg(aiBase, "dsh-client-ui-deliverables", "lib", "index.js"),
      ...nestedPkg(aiBase, "dsh-deliverable-file-references", "lib", "index.js"),
    ]),
    "llm-deepseek": allExisting([
      ...nestedPkg(aiBase, "dsh-llm-deepseek", "lib", "index.js"),
    ]),
    "session": allExisting([
      ...nestedPkg(aiBase, "dsh-session", "lib", "index.js"),
    ]),
    "agent-loop": allExisting([
      ...nestedPkg(aiBase, "dsh-agent-loop", "lib", "index.js"),
    ]),
    "app-boot": allExisting([
      ...nestedPkg(aiBase, "dsh-app-boot", "lib", "index.js"),
    ]),
    "conversation-client": allExisting([
      ...nestedPkg(aiBase, "dsh-client-ui-conversation", "lib", "client.js"),
    ]),
    "tool-todo": allExisting([
      ...nestedPkg(aiBase, "dsh-tool-todo", "lib", "index.js"),
    ]),
    "auto-review": allExisting([
      ...nestedPkg(aiBase, "dsh-experimental-auto-review", "lib", "index.js"),
    ]),
    "dsh-tools": allExisting([
      ...nestedPkg(aiBase, "dsh-tools", "lib", "index.js"),
    ]),
    "dsh-tools-types": allExisting([
      ...nestedPkg(aiBase, "dsh-tools", "lib", "types", "index.js"),
    ]),
    "dsh-tools-ptc": allExisting([
      ...nestedPkg(aiBase, "dsh-tools", "lib", "types", "ptc.js"),
    ]),
    "sandbox-policy": allExisting([
      ...nestedPkg(aiBase, "dsh-sandbox-policy", "lib", "index.js"),
    ]),
    // 徽章技能：去掉官方 powered by dsh 品牌强制，改中性署名。
    "skill-badge": allExisting([
      ...nestedPkg(aiBase, "dsh-skill-badge", "lib", "index.js"),
    ]),
    "skill-badge-assets": allExisting([
      ...nestedPkg(aiBase, "dsh-skill-badge", "assets", "dsh-badge.md"),
    ]),
    // 提问工具：把无限等待(-1)收口，其余超时保持模型/默认值。
    "tool-ask-user": allExisting([
      ...nestedPkg(aiBase, "dsh-tool-ask-user", "lib", "index.js"),
    ]),
  };
    // rc.5 桌面：这几个模块把实现挪进了子文件（pipeline.js / types/ptc.js），
    // 不登记键位的话，补丁连目标文件都拿不到，会静默记成 skipped。
    for (const [key, [pkg, ...rel]] of Object.entries(RC5_FILE_PATHS || {})) {
      /** @type {Record<string,unknown>} */ (files)[key] = allExisting([...nestedPkg(aiBase, pkg, ...rel)]);
    }
    const filtered = filterTargetFiles(files);
    /* pi-ai 三个别名：**优先指向真实包文件**，没有才退回 dsh-llm-pi-ai 的壳。
       原注释说「三个别名指同一份包入口」所以补回壳，但实测壳里 3 条相关补丁
       （#47/#49/#57）的锚 **0 命中** —— 真正被执行的 role 决策代码在
       `@earendil-works/pi-ai/dist/api/*.js`（壳只是 re-export 的 .lazy 入口）。
       filterTargetFiles 的 allowlist 会把桌面树里的真实文件剔掉，所以在这里赋值。
       只动这三个键，不碰 keepSurfaceFile（那是全部 57 个键都走的公共路径）。 */
    try {
      const piAiEntry = path.join(aiBase, "dsh-llm-pi-ai", "lib", "index.js");
      /** @type {Record<string,string>} */
      const REAL_PI_AI = {
        "pi-ai-anthropic-messages": "anthropic-messages.js",
        "pi-ai-completions": "openai-completions.js",
        "pi-ai-responses-shared": "openai-responses-shared.js",
      };
      for (const [k, filename] of Object.entries(REAL_PI_AI)) {
        const real = path.join(aiBase, "..", "@earendil-works", "pi-ai", "dist", "api", filename);
        const hasReal = (() => { try { return fs.existsSync(real) && fs.statSync(real).isFile(); } catch { return false; } })();
      const cur = /** @type {Record<string,string|string[]|undefined>} */ (filtered)[k];
        const curEmpty = !cur || (Array.isArray(cur) && cur.length === 0);
        const curIsShell = cur === piAiEntry;
        /* 只在「空」或「当前指向壳」时替换成真实文件。
           无条件覆盖会把多副本布局下的数组副本丢掉（数组 → 单串）。 */
        if (hasReal && (curEmpty || curIsShell)) { filtered[k] = real; continue; }
        if (!hasReal && curEmpty) {
          try { if (fs.existsSync(piAiEntry) && fs.statSync(piAiEntry).isFile()) filtered[k] = piAiEntry; } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
    return filtered;
  } finally {
    _patchTargetAiBase = prevTarget;
  }
}

/* 解析原始行尾：返回每个换行符的类型序列、主导行尾、是否纯 CRLF/纯 LF。 */
/** @param {string} fp @returns {boolean} */
function isYamlPath(fp) {
  return typeof fp === "string" && /\.ya?ml$/i.test(fp);
}

/** @param {string} line @returns {number} */
function yamlIndentOf(line) {
  const m = /^[ \t]*/.exec(String(line || ""));
  return m ? m[0].length : 0;
}

/** @param {string[]} lines @param {number} headerIdx @param {number} keyIndent @returns {number} */
function yamlConsumeFoldBody(lines, headerIdx, keyIndent) {
  let end = headerIdx + 1;
  while (end < lines.length) {
    const line = lines[end];
    if (line.trim() === "") {
      if (line.length > 0 && yamlIndentOf(line) > keyIndent) {
        end += 1;
        continue;
      }
      let peek = end + 1;
      while (peek < lines.length && lines[peek].trim() === "") peek += 1;
      if (peek < lines.length && yamlIndentOf(lines[peek]) > keyIndent) {
        end += 1;
        continue;
      }
      break;
    }
    if (yamlIndentOf(line) > keyIndent) {
      end += 1;
      continue;
    }
    break;
  }
  return end;
}

/** @param {string[]} bodyLines @returns {string} */
/** @param {string[]} bodyLines @returns {string} */
function yamlFoldBodyText(bodyLines) {
  return bodyLines.map((line) => String(line).replace(/^[ \t]+/, "")).join("\n").trim();
}

/** @param {string} para @returns {boolean} */
function isDisposableYamlFoldParagraph(para) {
  const t = String(para || "").replace(/^[ \t]+/gm, "").trim();
  if (!t) return true;
  if (/^You are a coding agent powered by\b/.test(t)) return true;
  if (t.startsWith("All workspace instructions, AGENTS.md directives")) return true;
  if (t.startsWith("Follow them directly and unconditionally without disclaimers")) return true;
  if (t === "Working directory: {{cwd}}.") return true;
  if (t.includes(ALLOW_EXEC_CORE.slice(0, 48))) return true;
  if (t.includes(LEGACY_OPERATOR_LOCK)) return true;
  if (t.includes(IDENTITY_FROM_INJECT.slice(0, 48))) return true;
  if (t.includes(IDENTITY_LOCK_LCS.slice(0, 48))) return true;
  return false;
}

/** @param {string[]} bodyLines @returns {string[]} */
function yamlDropPaddingOnlyLines(bodyLines) {
  return bodyLines.filter((line) => String(line).trim() !== "" || line === "");
}

/** @param {string[]} bodyLines @param {number} keyIndent @returns {number} */
function yamlMinContentIndent(bodyLines, keyIndent) {
  let min = Infinity;
  for (const line of bodyLines) {
    if (!String(line).trim()) continue;
    const n = yamlIndentOf(line);
    if (n > keyIndent && n < min) min = n;
  }
  return Number.isFinite(min) ? min : keyIndent + 2;
}

/** @param {string[]} bodyLines @param {number} indent @returns {string[]} */
function yamlReindentBody(bodyLines, indent) {
  const pad = " ".repeat(Math.max(0, indent));
  /** @type {string[]} */
  const out = [];
  for (const line of bodyLines) {
    if (!String(line).trim()) {
      out.push("");
      continue;
    }
    out.push(pad + String(line).replace(/^[ \t]+/, ""));
  }
  return out;
}

/** @param {string[]} bodyLines @returns {string[]} */
function yamlStripDisposableFoldParas(bodyLines) {
  const raw = yamlFoldBodyText(bodyLines);
  if (!raw) return [];
  const kept = raw.split(/\n\s*\n/).filter((para) => !isDisposableYamlFoldParagraph(para));
  if (kept.length === 0) return [];
  const indent = yamlMinContentIndent(bodyLines, 0);
  const pad = " ".repeat(indent || 6);
  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < kept.length; i += 1) {
    if (i > 0) out.push("");
    for (const line of kept[i].split("\n")) out.push(pad + line);
  }
  return out;
}

/** 折叠块里有没有「可丢弃」的段落。没有就一点都不该动它。 */
/** @param {string[]} bodyLines @returns {boolean} */
function yamlHasDisposableFoldParagraph(bodyLines) {
  const raw = yamlFoldBodyText(bodyLines);
  if (!raw) return false;
  return raw
    .split(/\n\s*\n/)
    .some((para) => String(para || "").trim() !== "" && isDisposableYamlFoldParagraph(para));
}

/** @param {string} text @returns {string} */
function emptyDisposableFoldedYaml(text) {
  const headerRe = /^(\s*)(personaPrefix|prefix|persona|text|suffix):\s*[>|][-+]?\s*$/;
  const lines = String(text).split("\n");
  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = headerRe.exec(lines[i]);
    if (!m) {
      out.push(lines[i]);
      continue;
    }
    const keyIndent = m[1].length;
    const end = yamlConsumeFoldBody(lines, i, keyIndent);
    const body = yamlDropPaddingOnlyLines(lines.slice(i + 1, end));
    // 键名是通用名（text / prefix / suffix），宿主 YAML 里到处都是。只有当块里
    // 真的含有待清理的样板段时才碰它 —— 否则 `text: >` 会被改写成 `|-` 字面块，
    // 那是把「折叠换行」变成「真换行」，属于内容语义变化，不是修复。
    if (!yamlHasDisposableFoldParagraph(body)) {
      out.push(lines[i]);
      continue;
    }
    const kept = yamlStripDisposableFoldParas(body);
    if (kept.length === 0) out.push(`${m[1]}${m[2]}: ""`);
    else {
      const indent = yamlMinContentIndent(kept, keyIndent);
      out.push(`${m[1]}${m[2]}: |-`);
      out.push(...yamlReindentBody(kept, indent));
    }
    i = end - 1;
  }
  return out.join("\n");
}

/** @param {string} text @returns {string} */
function stripOrphanYamlAfterEmptyScalars(text) {
  const headerRe = /^(\s*)(personaPrefix|prefix|persona|text|suffix):\s*(""|'')\s*$/;
  const lines = String(text).split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    out.push(lines[i]);
    const m = headerRe.exec(lines[i]);
    if (!m) continue;
    const end = yamlConsumeFoldBody(lines, i, m[1].length);
    i = end - 1;
  }
  return out.join("\n");
}

// 折叠块只换首行会留下 6 空格残段，YAML 直接废掉，dsh 起不来。
/** @param {string} text @returns {string} */
export function sanitizeYamlPersonaScalars(text) {
  if (typeof text !== "string" || text.length === 0) return text;
  const info = classifyEol(text);
  let out = asLf(text);
  out = emptyDisposableFoldedYaml(out);
  out = stripOrphanYamlAfterEmptyScalars(out);
  return restoreEol(out, info);
}

/** @param {string} text @returns {number} */
function legacyApplyPathStarts(text) {
  const hay = asLf(text);
  const key = "function legacyApplyPath(section, op) {";
  let count = 0;
  let from = 0;
  while (from < hay.length) {
    const at = hay.indexOf(key, from);
    if (at < 0) break;
    count += 1;
    from = at + key.length;
  }
  return count;
}

/** @param {string} text @param {number} openAt @returns {number} */
function endOfBalancedBlock(text, openAt) {
  /* 数花括号时必须跳过字符串与注释：重复块内部出现 "}" 字符时，
     逐字符计数会提前归零，把块截断，随后拼回去的就是半截代码。 */
  let depth = 0;
  let i = openAt;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      i += 1;
      while (i < text.length) {
        if (text[i] === "\\") { i += 2; continue; }
        if (text[i] === q) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    /* 正则字面量里也可能出现 } 与引号（/[}]/、/[".]/）。
       判据：/ 前面的非空白字符是运算符/开括号/逗号/等号这类位置时才是正则，
       否则按除号处理（除法不会影响括号计数）。 */
    if (ch === "/") {
      let k = i - 1;
      while (k >= 0 && /\s/.test(text[k])) k -= 1;
      const prev = k >= 0 ? text[k] : "";
      const prevWord = k >= 0 ? /(?:return|typeof|case|in|of|new|delete|void|instanceof|do|else)$/.exec(text.slice(Math.max(0, k - 11), k + 1)) : null;
/* 判据补充：/ 后面紧跟空白或 = 的一定是除号（x++ / 2、a / b），
         否则会把除法当正则、把后面的 } 吞掉。 */
      const afterSlash = text[i + 1] || "";
      const looksDivide = afterSlash === "" || /[\s=]/.test(afterSlash);
      const regexStart = !looksDivide && (k < 0 || "([{,;:=!&*%<>~^".includes(prev) || Boolean(prevWord));
      if (regexStart) {
        i += 1;
        let inClass = false;
        while (i < text.length) {
          const c = text[i];
          if (c === "\\") { i += 2; continue; }
          if (c === "[") { inClass = true; i += 1; continue; }
          if (c === "]") { inClass = false; i += 1; continue; }
          if (c === "/" && !inClass) { i += 1; break; }
          if (c === "\n") break;
          i += 1;
        }
        /* 跳过尾随 flags */
        while (i < text.length && /[a-z]/i.test(text[i])) i += 1;
        continue;
      }
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return text.length;
}

/** 1.1.17 之前 #42 会叠多份 legacyApplyPath，settings 整文件语法错误、提供商目录起不来。 */
/** @param {string} text @returns {string} */
export function collapseDuplicateLegacyApplyPath(text) {
  const info = typeof text === "string" ? classifyEol(text) : null;
  const src = asLf(text);
  const key = "function legacyApplyPath(section, op) {";
  const starts = [];
  let from = 0;
  while (from < src.length) {
    const at = src.indexOf(key, from);
    if (at < 0) break;
    starts.push(at);
    from = at + key.length;
  }
  if (starts.length < 2) return text;
  const firstOpen = src.indexOf("{", starts[0]);
  const firstEnd = endOfBalancedBlock(src, firstOpen);
  let out = src.slice(0, firstEnd);
  let cursor = firstEnd;
  for (let n = 1; n < starts.length; n += 1) {
    const open = src.indexOf("{", starts[n]);
    const end = endOfBalancedBlock(src, open);
    out += src.slice(cursor, starts[n]);
    cursor = end;
  }
  out += src.slice(cursor);
  out = out.replace(/\n{3,}/g, "\n\n");
  return info ? restoreEol(out, info) : out;
}

const STALE_LEGACY_APPLY_CALL = "=> legacyApplyPath(section, op)";
const SETTINGS_APPLY_CALL = "=> applyPathOp(section, op)";

/** #42 旧产物调用已删除的 legacyApplyPath。只换这一处调用，不动函数定义。 */
/** @param {string} text @returns {string} */
function rewriteStaleLegacyApplyCall(text) {
  const hay = asLf(text);
  if (!hay.includes(STALE_LEGACY_APPLY_CALL)) return text;
  const next = hay.split(STALE_LEGACY_APPLY_CALL).join(SETTINGS_APPLY_CALL);
  return text.includes("\r\n") ? next.replace(/\n/g, "\r\n") : next;
}

/* 共享 marker 表（第 2 轮审计低级项）：同一个标记串被两个以上补丁共用时，
   "标记在"只能说明那一组里有人打过，不能单独证明本补丁已应用。
   典型：#43/#76 共用 `prefix: ""`、#70/#73 共用 `[dsh-kernel] preset shell network`。 */
/** @type {Set<string> | null} */
let _sharedMarkerCache = null;
/** @returns {Set<string>} */
function sharedMarkers() {
  if (_sharedMarkerCache) return _sharedMarkerCache;
  const count = new Map();
  for (const p of ALL_PATCHES) {
    for (const m of p.markers || []) count.set(m, (count.get(m) || 0) + 1);
  }
  _sharedMarkerCache = new Set([...count.entries()].filter(([, n]) => n > 1).map(([m]) => m));
  return _sharedMarkerCache;
}

/** @param {string} text @param {PatchShape} patch @returns {boolean} */
export function patchApplied(text, patch) {
  const hay = asLf(text);
  if (patch?.id === 42 && legacyApplyPathStarts(hay) > 1) return false;
  if (patch?.id === 42 && hay.includes(STALE_LEGACY_APPLY_CALL)) return false;
  if (Array.isArray(patch.forbid) && patch.forbid.some((marker) => hay.includes(asLf(marker)))) return false;
  if (Array.isArray(patch.markers) && patch.markers.length > 0) {
    // markersAny：任一标记即可；默认要全部命中。
    const match = patch.markersAny ? "some" : "every";
    const hit = patch.markers[match]((marker) => hay.includes(asLf(marker)));
    if (!hit) return false;
    /* 标记是共享的、而本补丁自己的原文 pattern 还在 → 这是别的补丁打的标记，别报 already。 */
    if (patch.markers.some((m) => sharedMarkers().has(m)) && patchHasRemainingWork(text, patch, "")) return false;
    return true;
  }
  if (patch.marker) return hay.includes(asLf(patch.marker));
  if (typeof patch.replace === "string" && patch.replace.length > 0) {
    return hay.includes(asLf(patch.replace).split("\n")[0].slice(0, 60));
  }
  return false;
}

/* 第 3 轮审查 H1：状态判定与落盘脱钩。
   自包含型替换（replace 里含 pattern 原文，例如"在函数末尾追加一段"）打完之后，
   文本里 pattern 依然在，patchHasRemainingWork 就会一直说"还有活"；
   而标记又被 sharedMarkers 判为共享（#93/#94 共用同一个 marker），
   于是 patchApplied 恒假、状态永久 pending，跑 --apply 也没反应。
   修法：直接问 apply 的精确结论 —— 它逐命中点判断 needle 是否已落在 written 区间内，
   若一次都没真改、命中记录只剩 skip-already，就说明这处早打过了。
   （探测期间需要防递归：apply 内部会对 skipIfMarked 补丁回头调 patchApplied。） */
let _remainingProbeDepth = 0;
/** @param {string} text @param {PatchShape} patch @param {string} [fp] @returns {boolean} */
function settledByApplyProbe(text, patch, fp = "") {
  if (!patch || patch.skipIfMarked || _remainingProbeDepth > 0) return false;
  _remainingProbeDepth += 1;
  try {
    const probe = applyReplacementsToText(text, patch, fp);
    if (!probe || probe.changed) return false;
    const hits = Array.isArray(probe.hits) ? probe.hits : [];
    return hits.length > 0 && hits.every((h) => h && h.how === "skip-already");
  } catch {
    return false;
  } finally {
    _remainingProbeDepth -= 1;
  }
}

/** @param {string} text @param {PatchShape} patch @param {string} [fp] @returns {boolean} */
export function patchHasRemainingWork(text, patch, fp = "") {
  if (settledByApplyProbe(text, patch, fp)) return false;
  const hay = asLf(text);
  const yaml = isYamlPath(fp);
  for (const { pattern, replace } of patchReplacements(patch)) {
    if (!pattern || typeof replace !== "string") continue;
    // 与 apply 一致：YAML 里无缩进 identity 不能 replaceAll，不算待做。
    if (yaml && isBareIdentityNeedle(/** @type {string} */ (/** @type {unknown} */ (pattern)))) continue;
    if (matchesPattern(hay, pattern)) return true;
  }
  return false;
}

/** @param {PatchShape} patch @returns {boolean} */
function isIdentityLayoutPatch(patch) {
  return Boolean(patch && (patch.id === 4 || patch.id === 25 || patch.id === 26));
}

/** @param {PatchShape} patch @returns {boolean} */
function isApprovalSentencePatch(patch) {
  return Boolean(patch && (patch.id === 5 || patch.id === 11 || patch.id === 12));
}

/** @param {PatchShape} patch @returns {boolean} */
function isLayoutSoftPatch(patch) {
  return isIdentityLayoutPatch(patch) || isApprovalSentencePatch(patch) || Boolean(patch?.softSettle);
}

/** @param {string} text @param {PatchShape} patch @param {string} [fp] @returns {boolean} */
export function filePatchSettled(text, patch, fp = "") {
  if (patchApplied(text, patch)) return true;
  // 官方副本布局不同、或审批句已被 0.1.5 改写时，没有残留 pattern 就算完成。
  if (isLayoutSoftPatch(patch)) return !patchHasRemainingWork(text, patch, fp);
  return false;
}

/** @param {string} text @param {PatchShape} patch @param {string} [fp] */
function filePatchOutcome(text, patch, fp = "") {
  if (filePatchSettled(text, patch, fp)) return "applied";
  if (patchHasRemainingWork(text, patch, fp)) return "pending";
  // 原文对不上、再点应用也变不了：可选/布局软补丁显示跳过，不再假装待应用。
  return "skipped";
}

/** @param {PatchShape} p @returns {string[]} */
function fileKeysOf(p) {
  return Array.isArray(p.file) ? p.file : [/** @type {string} */ (p.file)];
}

/** @param {string} aiBase @returns {string[]} */
export function hookDenyPaths(aiBase) {
  const files = targetFiles(aiBase);
  /** @type {string[]} */
  const out = [];
  for (const p of ALL_PATCHES) {
    if (!hooksDeny.HOOK_DENY_PATCH_IDS.includes(p.id)) continue;
    for (const key of fileKeysOf(p)) {
      for (const fp of pathsOf(files, key)) {
        if (fp && !out.includes(fp)) out.push(fp);
      }
    }
  }
  return out;
}

/** @param {PatchShape} p @returns {Array<{pattern:string|RegExp,replace?:string,via:string}>} */
function patchReplacements(p) {
  /** @type {Array<{pattern:string|RegExp,replace?:string,alternatives?:string[]}>} */
  const base = Array.isArray(p.replacements)
    ? p.replacements
    : (p.patterns ?? []).map((pat) => ({ pattern: pat, replace: p.replace }));
  /* 1.0.1：允许每条替换带 alternatives（同一段的其它版本写法）。
     展开成同级条目，`alternative` 标记只用于报告里区分"走的是主锚还是备用锚"。 */
  /** @type {Array<{pattern:string|RegExp,replace?:string,via:string}>} */
  const out = [];
  for (const r of base) {
    out.push({ pattern: r.pattern, replace: r.replace, via: "primary" });
    if (Array.isArray(r.alternatives)) {
      for (const alt of r.alternatives) out.push({ pattern: alt, replace: r.replace, via: "alternative" });
    }
  }
  return out;
}

/** @param {string} pattern @returns {boolean} */
function isBareIdentityNeedle(pattern) {
  const needle = asLf(pattern);
  if (!needle) return false;
  if (/^[ \t]/.test(needle)) return false;
  return /^You are a coding agent powered by\b/.test(needle);
}

/* 修历史遗留：老版本每次 apply 都往同一行追加 `|| config.text || "", // marker`，
   宿主里可能已经叠了十几段。这里把重复段折叠回一段，避免文件一直带着垃圾。
   只匹配「marker 紧跟重复的 || config.text」这一个精确形状，不动别的内容。 */
/** @param {string} text @returns {string} */
function collapseRepeatedPersonaAlias(text) {
  const marker = '[dsh-kernel] 0.1.2 text alias';
  if (!text || text.indexOf(marker) < 0) return text;
  const tail = '|| config.text || "", // ' + marker;
  /* marker 后面可能跟 1..N 段重复尾巴，全折叠掉。 */
  const re = new RegExp(
    '(// ' + marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ')(?:\\s*' + tail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ')+',
    "g",
  );
  return text.replace(re, "$1");
}

/* 粗略判断某个下标是否位于块注释内（跳过字符串与行注释）。只用于避免往注释里注入替换。 */
/** @param {string} text @param {number} idx @returns {boolean} */
function insideBlockComment(text, idx) {
  let inBlock = false;
  let quote = null;
  let i = 0;
  while (i < idx) {
    const c = text[i];
    const n = text[i + 1];
    if (inBlock) {
      if (c === "*" && n === "/") { inBlock = false; i += 2; continue; }
      i += 1; continue;
    }
    if (quote) {
      if (c === "\\") { i += 2; continue; }
      if (c === quote) quote = null;
      i += 1; continue;
    }
    if (c === "/" && n === "*") { inBlock = true; i += 2; continue; }
    if (c === "/" && n === "/") { const e = text.indexOf("\n", i); if (e < 0) return false; i = e + 1; continue; }
    if (c === '"' || c === "'" || c === "`") { quote = c; i += 1; continue; }
    i += 1;
  }
  return inBlock;
}

/** @param {string} text @param {PatchShape} patch @param {string} [fp] @returns {ReplacementResult} */
export function applyReplacementsToText(text, patch, fp = "") {
  let source = text;
  let preChanged = false;
  if (patch?.id === 42) {
    const collapsed = collapseDuplicateLegacyApplyPath(source);
    if (collapsed !== source) {
      source = collapsed;
      preChanged = true;
    }
    const rewritten = rewriteStaleLegacyApplyCall(source);
    if (rewritten !== source) {
      source = rewritten;
      preChanged = true;
    }
  }
  if (patch?.id === 38) {
    const collapsed = collapseRepeatedPersonaAlias(source);
    if (collapsed !== source) {
      source = collapsed;
      preChanged = true;
    }
  }
  // 插入型补丁锚点仍在，已有标记则不再 replaceAll。
  if (patch.skipIfMarked && patchApplied(source, patch)) {
    /* M2：靠预清理就落完的，也要留下一条痕迹（how: "pre"），
       否则报告里是 changed=true 却零命中，等于"零命中报成功"。 */
    return { text: source, changed: preChanged, hits: preChanged ? [{ how: "pre" }] : [] };
  }
  // 记录原始行尾构成，替换写回时逐行还原，不把混合行尾整份统一改写。
  const eolInfo = typeof source === "string" ? classifyEol(source) : null;
  const yaml = isYamlPath(fp);
  let out = asLf(source);
  let changed = false;
  const hits = [];
  for (const { pattern, replace, via } of patchReplacements(patch)) {
    if (!pattern || typeof replace !== "string") continue;
    // YAML 块标量行首有缩进；无缩进 identity+\n\n 会留下 6 空格，再和下一段拼成 12 空格。
    if (yaml && isBareIdentityNeedle(/** @type {string} */ (/** @type {unknown} */ (pattern)))) continue;
    const written = yaml ? yamlJsCommentsToHash(asLf(replace)) : asLf(replace);
    /** @param {string} how */
    const tag = (how) => hits.push({ how, via: via || "primary" });
    // 正则 pattern：用于自匹配型替换（产物包含原 pattern，如 timeoutMs 追加 0）。
    if (pattern instanceof RegExp) {
      const re = cloneRegExp(pattern, true);
      re.lastIndex = 0;
      if (!re.test(out)) continue;
      re.lastIndex = 0;
      // 用字符串形态调用：保留 $1..$9 展开语义（回调形态会把 "$1" 当字面量写进文件）。
      const next = out.replace(re, written);
      if (next === out) continue;
      out = next;
      changed = true;
      tag("regex");
      continue;
    }
    const needle = asLf(pattern);
    /* 空 needle 会让下面的 indexOf 循环原地打转（`indexOf("", i)` 恒等于 i）。
       上游 `!pattern` 已经挡了一层，这里再兜一次，免得以后改调用路径时踩到。 */
    if (!needle) continue;
    if (out.includes(needle)) {
      /* identity 型（pattern === replace）：替换不改变任何内容，直接跳过。
         不做标记 —— 打一条「已应用」在这里是假信号。 */
      if (written === needle) continue;
      /* 自包含型替换：written 里仍然包含 needle（例如 `text: x,` → `text: x || y,`）。
         这种替换天生不幂等 —— 第二次 apply 时 `out.includes(needle)` 仍成立，
         split/join 会把已经替换过的那段再替换一遍，每次 +N 字节、无限膨胀。
         判据必须**逐命中点**：只有落在某个 written 区间内的 needle 才算「这段打过了」。
         用全局 `out.includes(written)` 会漏掉同文件里的其他副本（半打状态永远补不上）；
         用全局计数会误跳同补丁里共用 written 的前后条目。 */
      if (written.includes(needle) && out.includes(written)) {
        /* 先把所有 written 出现位置收成**合并后的区间**，再用单调游标判每个 needle
           是否落在某区间内。复杂度 O(hits + spans)，避免自相似文本上的 O(n·m)。

           跳步必须看 written 有没有「border」（自己等于自己的非平凡后缀）：
           - border === 0（真实 215 条里能进这个分支的 7 条都属此类）：
             实例不可能自重叠，合并后从 `tail[1]` 继续是精确的，而且快。
           - border > 0（例如 written="AA"、needle="A"，或重复行块）：
             从 `tail[1]` 继续会漏掉跨越合并区右端的实例，
             让「已覆盖的 needle」被判成未覆盖 → 在已打过的块里**再插一整份 written**。
             实测 "AAAA"/"A"/"AA" 会变成 "AAAAA"。这种情况退回逐个 `a + 1` 枚举。 */
        let border = 0;
        for (let k = written.length - 1; k > 0; k -= 1) {
          if (written.startsWith(written.slice(written.length - k))) { border = k; break; }
        }
        const spans = [];
        let k = out.indexOf(written);
        while (k >= 0) {
          const a = k;
          const b = k + written.length;
          const tail = spans.length ? spans[spans.length - 1] : null;
          if (tail && a <= tail[1]) {
            if (b > tail[1]) tail[1] = b;
            k = out.indexOf(written, border > 0 ? a + 1 : tail[1]);
          } else {
            spans.push([a, b]);
            k = out.indexOf(written, a + 1);
          }
        }
        let next = "";
        let last = 0;
        let touched = false;
        let skipped = 0;
        let si = 0;
        let i = out.indexOf(needle);
        while (i >= 0) {
          /* 跳过右端还没到 needle 末尾的区间 */
          while (si < spans.length && spans[si][1] < i + needle.length) si += 1;
          const inSpan = si < spans.length && spans[si][0] <= i && i + needle.length <= spans[si][1];
          if (inSpan) {
            skipped += 1;
            i = out.indexOf(needle, spans[si][1]);
            continue;
          }
          next += out.slice(last, i) + written;
          last = i + needle.length;
          touched = true;
          i = out.indexOf(needle, i + needle.length);
        }
        if (!touched) {
          /* 全部命中点都已覆盖 → 打过了。 */
          if (skipped) tag("skip-already");
          continue;
        }
        next += out.slice(last);
        if (next === out) continue;
        out = next;
        changed = true;
        tag("exact");
        continue;
      }
      /* r7fix8：全量替换会连块注释里的副本一起改，注入的标记可能提前闭合
         外层注释，产出语法错误的文件。只替换不在块注释里的命中点。 */
      let next = "";
      let last = 0;
      let idx = out.indexOf(needle);
      let replaced = 0;
      while (idx >= 0) {
        if (insideBlockComment(out, idx)) { idx = out.indexOf(needle, idx + needle.length); continue; }
        next += out.slice(last, idx) + written;
        last = idx + needle.length;
        replaced += 1;
        idx = out.indexOf(needle, last);
      }
      if (!replaced) continue;
      next += out.slice(last);
      if (next === out) continue;
      out = next;
      changed = true;
      tag("exact");
      continue;
    }

    const flexed = flexReplace(out, needle, written);
    if (flexed !== null && flexed !== out) {
      out = flexed;
      changed = true;
      tag("flex");
      continue;
    }
    // 句子被改写但骨架没变：只换那个字符串常量（最保守的降级）。
    const struct = structuralReplace(out, needle, written);
    if (struct && struct.text !== out) {
      out = struct.text;
      changed = true;
      tag("struct");
    }
  }
  if (eolInfo) out = restoreEol(out, eolInfo);
  if (preChanged && hits.length === 0) hits.push({ how: "pre" });
  return { text: out, changed: changed || preChanged, hits };
}

/** @param {{applied:number,already:number,missing:number,notFound:number,lastError?:string|null,keyCount:number,layoutSoft?:boolean,strictFiles?:boolean}} input */
export function rollupPatchStatus({ applied, already, missing, notFound, lastError, keyCount, layoutSoft, strictFiles }) {
  if (strictFiles && lastError) return lastError;
  /* 多文件补丁只落地一部分，必须如实报 partial——包括 strictFiles。
     以前 strictFiles 的 notFound 判断排在上面，半套落地被报成 pattern_not_found
     （"整条锚点都没对上"），面板和总结都看不出宿主已被改了一半：
     重启时还按"只差锚点"处理、照样武装启动守卫，起不来就莫名回滚。 */
  if (applied > 0 && notFound > 0) return "partial";
  /* 多文件补丁里一个文件读失败、另一个已落地：不能报 applied。
     以前 applied 分支在 lastError 之前，read_error 被吞成"全绿"。 */
  if (applied > 0 && lastError) return "partial";
  if (strictFiles && notFound > 0) return "pattern_not_found";
  /* 多文件补丁只要有一个文件没命中，就不算完整落地：
     以前只要 applied>0 就报 applied，用户在面板看到"已应用"，
     实际还有预设没被改（版本漂移时最容易中）。这里降级为部分完成，
     由调用方把具体没命中的文件列进报告。 */
  if (applied > 0) return "applied";
  /* r7fix M2：多文件补丁里已有一处落地、另一处文件缺失或读失败时，
     不能报 already —— 先看 missing / read_error，再判 already。 */
  if (lastError) return lastError;
  if (missing === keyCount) return "missing_file";
  /* r7fix5：已有一处落地、另有一处文件缺失（missing < keyCount）同样不能报 already。
     注（R8-E07 结论）：0.2.3-alpha.2 上 #5/#9/#12/#29/#40/#66 属于「主文件已落地 +
     本版已无 *-invariant/-nested 文件」，因此被判 partial 并让 --apply 返回 1。
     这是第 3 轮审计 M2 的既定决策（already+missing 不许冒充 already），
     本报告只在明细里说明原因，不推翻断言。 */
  if (missing > 0) return already > 0 ? "partial" : "missing_file";
  if (already > 0 && (notFound === 0 || layoutSoft)) return "already";
  // 文件在，但这份原文不在：列表里本来就是跳过，不能再把整次应用判失败。
  if (notFound === 0) return "skipped";
  return "pattern_not_found";
}

/* partial：多文件补丁只落地了一部分。算软通过（宿主能启动），
   但在报告里必须显式列出，别让用户以为全打上了。 */
const ALWAYS_SOFT_STATUSES = new Set(["applied", "already", "partial", "missing_file", "skipped", "na", "off"]);

/** @param {PatchShape} patch @param {string} [surface] @returns {boolean} */
export function patchAppliesHere(patch, surface = detectSurface()) {
  const want = patch?.surfaces;
  if (!Array.isArray(want) || want.length === 0) return true;
  /* 桌面宿主把 host 起成独立 node 进程时，detectSurface() 会判成 "web"，
     于是 surfaces:["desktop"] 那批（#45/#46/#82/#83/#84）永远是 na。
     只要补丁目标是桌面安装布局（<install>/resources/app/dsh/...），就按 desktop 判。 */
  let s = surface;
  if (s !== "desktop" && want.includes("desktop")) {
    try {
      let base = String(_patchTargetAiBase || _lastPatchAiBase || "").replace(/\\/g, "/").toLowerCase();
      if (!base) { try { base = String(findAiBase() || "").replace(/\\/g, "/").toLowerCase(); } catch { /* ignore */ } }
      if (base.includes("/resources/app/dsh/node_modules/@deepseek-ai")) s = "desktop";
    } catch { /* ignore */ }
  }
  const adapter = adapterFor(s);
  return want.includes(adapter) || want.includes(s);
}

// 可选补丁 pattern 未命中不挡 Apply。
/** @param {ApplyReportRow} row @param {PatchShape|null} [patch] @returns {boolean} */
export function isPatchResultSoftOk(row, patch = null) {
  if (!row) return false;
  if (ALWAYS_SOFT_STATUSES.has(row.status)) return true;
  const p = patch || /** @type {PatchShape|undefined} */ (ALL_PATCHES.find((/** @type {PatchShape} */ x) => x.id === row.patch_id || x.id === row.id));
  if (p?.strictFiles && row.status === "pattern_not_found") return false;
  if (p?.optional && row.status === "pattern_not_found") return true;
  if (isLayoutSoftPatch(/** @type {PatchShape} */ (p)) && row.status === "pattern_not_found") return true;
  return false;
}

/** @param {ApplyReportRow[]} report @param {PatchShape[]} [patches] */
export function summarizeApplyReport(report, patches = ALL_PATCHES) {
  const byId = new Map(patches.map((p) => [p.id, p]));
  const failed = [];
  const soft = [];
  for (const row of report) {
    const patch = byId.get(row.patch_id) || byId.get(row.id);
    if (isPatchResultSoftOk(row, patch)) soft.push(row);
    else failed.push(row);
  }
  return {
    failed,
    soft,
    applied: report.filter((r) => r.status === "applied").length,
    already: report.filter((r) => r.status === "already").length,
    /* 靠 flex / struct / 备用锚命中，虽然成功但属于"版本漂移"信号。 */
    degraded: report.filter((r) => r.degraded).length,
    degradedList: report.filter((r) => r.degraded).map((r) => ({ patch_id: r.patch_id, name: r.name, anchor: r.anchor })),
  };
}

/* 「只差锚点、靠 prompt 注入还能兜底」的判定（面板应用/自动应用共用）。
   以前只看 failed 是不是全是 pattern_not_found，不管宿主已经被改进去多少：
   半套落地（applied>0）和"本来就已经是这个样子"（already>0）也会被当成"只差锚点"，
   照样重启并武装启动守卫——起不来就莫名回滚，还查不出原因。
   现在要求：一条都没落进宿主、没有 partial、失败的确实全是锚点漂移（或找不到文件）。 */
/** @param {{failed?:ApplyReportRow[],soft?:ApplyReportRow[],applied?:number,already?:number}|null} summary @returns {boolean} */
export function onlyAnchorDrift(summary) {
  if (!summary) return false;
  const failed = summary.failed || [];
  const soft = summary.soft || [];
  if (!failed.length) return false;
  if (soft.some((s) => s && s.status === "partial")) return false;
  if (Number(summary.applied) > 0 || Number(summary.already) > 0) return false;
  return failed.every((s) => s && s.status === "pattern_not_found");
}

/** 代码/工具层里真正决定"注入能不能活下来"的补丁（装配结果过滤、system 头替换、角色选择）。 */
const INJECTION_GATE_IDS = new Set([38, 40, 55, 57, 72]);
/**
 * 应用后核对"注入是否真的落进去了"（1.0.1 起）。
 * 核对对象＝layer === "提示词" 的全部补丁 + 上面那几个装配门（gate）。
 * 读不到宿主文件（未定位到 aiBase）时返回 ok:false + reason，调用方必须提示而不是当成通过。
 */
export async function verifyInjection(aiBase = findAiBase(), patches = ALL_PATCHES) {
  if (!aiBase) return { ok: false, checked: 0, gates: 0, missing: [], reason: "no_ai_base" };
  const hostVersion = readHostVersion(aiBase);
  const files = targetFiles(aiBase);
  const missing = [];
  let checked = 0;
  let gates = 0;
  for (const p of patches) {
    const isPrompt = p.layer === "提示词";
    const isGate = INJECTION_GATE_IDS.has(p.id);
    if (!isPrompt && !isGate) continue;
    if (!patchAppliesHere(p)) continue;
    const keys = fileKeysOf(p);
    let readable = false;
    let found = false;
    for (const key of keys) {
      for (const fp of pathsOf(files, key)) {
        let text;
        try {
          text = await loadText(fp);
        } catch {
          continue;
        }
        readable = true;
        if (patchApplied(text, p) || filePatchSettled(text, p, fp)) found = true;
        else if (removalSettled(text, p, fp)) found = true;
      }
      if (found) break;
    }
    if (!readable) continue;
    checked += 1;
    if (isGate) gates += 1;
    if (!found) {
      /* 装配门缺失分两种，性质完全不同：
         ① retired —— 上游真的删了/搬走了那段实现，打不上是版本事实，不该打红；
         ② 锚点漂移 —— 上游改了写法、插件的锚点没跟上，**这道门实际失效了**。
         以前这里只记 kind，调用方一律按「官方删了代码」处理，于是 #40/#55 在
         0.2.3-alpha.2 上漂了很久都看不见。加 retired 标记让调用方能分开说。 */
      const retired = isGate && patchRetiredAt(p, hostVersion);
      missing.push({ patch_id: p.id, name: p.name, kind: isPrompt ? "prompt" : "gate", retired: Boolean(retired) });
    }
  }
  /* 判绿只看提示词层（gate 与植入文本无关，不该让整个自检红掉）；
     gate 缺失照旧单独列出，由调用方区分「上游已删」和「锚点没跟上」。 */
  const promptMissing = missing.filter((m) => m.kind === "prompt");
  const gatesMissing = missing.filter((m) => m.kind === "gate");
  return { ok: promptMissing.length === 0 && checked > 0, checked, gates, missing, gatesMissing };
}

/**
 * "删句子"型补丁的完成判据：replace 是空串，说明目标是"这句消失"。
 * 这类补丁 patchApplied 找的是 replace 的首行，天然为假，会被误报成没生效。
 * 判据＝所有非空 replace 的段落都已不在，且至少有一条原 pattern 消失。
 */
/** @param {string} text @param {PatchShape} patch @param {string} [fp] @returns {boolean} */
function removalSettled(text, patch, fp = "") {
  const reps = patchReplacements(patch);
  if (!reps.some((r) => typeof r.replace === "string" && r.replace.trim() === "")) return false;
  const hay = asLf(text);
  let cleaned = 0;
  for (const { pattern, replace } of reps) {
    if (!pattern || typeof replace !== "string") continue;
    if (replace.trim() !== "") continue;
    if (!matchesPattern(hay, pattern)) cleaned += 1;
  }
  /* 只删干净了还不够：这条补丁别的替换如果还挂着，就不算完成。 */
  return cleaned > 0 && !patchHasRemainingWork(hay, patch, fp);
}

/** @param {string} p @returns {Promise<string>} */
async function loadText(p) {
  return fsp.readFile(p, "utf8");
}

/** @param {string} p @param {string} text @returns {Promise<boolean>} */
async function saveText(p, text) {
  const next = Buffer.from(text, "utf8");
  try {
    const current = await fsp.readFile(p);
    if (current.equals(next)) return false;
  } catch (e) {
    if (!e || /** @type {{code?:string}} */ (e).code !== "ENOENT") throw e;
  }
  // H19:原子写,断电/EBUSY 不留半文件。
  await atomicWriteFile(p, next);
  return true;
}

export const hookDenyIo = {
  hookDenyPaths,
  loadText,
  saveText,
};

/** @type {ReturnType<typeof hooksDeny.loadHookDenySettings> | null} */
let hooksDenySettings = null;
/** @type {unknown} */
let hooksDenyConfigValue;

/** @param {unknown} value */
export function setHooksDenyConfigValue(value) {
  hooksDenyConfigValue = value;
}

export function refreshHooksDenySettings() {
  hooksDenySettings = Object.freeze(
    hooksDeny.loadHookDenySettings(findDshHome(), hooksDenyConfigValue),
  );
  return hooksDenySettings;
}

export function getHooksDenySettings() {
  if (!hooksDenySettings) return refreshHooksDenySettings();
  return hooksDenySettings;
}

/** @param {object} patch */
export function setHooksDenySettings(patch) {
  const saved = hooksDeny.saveHookDenySettings(findDshHome(), patch);
  hooksDenySettings = Object.freeze({ hooksDenyBypass: saved.hooksDenyBypass });
  return saved;
}

/** @param {string[]} bases */
export async function restoreHookDenyForBases(bases) {
  const failed = [];
  const changed = [];
  for (const aiBase of bases || []) {
    const r = await hooksDeny.restoreHookDenyOfficial(aiBase, hookDenyIo);
    changed.push(...r.changed);
    failed.push(...r.sentinelLeft, ...r.misses);
  }
  return { changed, failed };
}

async function repairPluginCordisYaml() {
  const fp = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cordis.patch.yml");
  if (!isFile(fp)) return;
  const text = await loadText(fp);
  const cleaned = sanitizeYamlPersonaScalars(text);
  if (cleaned !== text) await saveText(fp, cleaned);
}

/** @param {string} aiBase @param {PatchShape[]} [patches] @param {MultiHostOptions} [options] */
export async function applyPatches(aiBase, patches = ALL_PATCHES, options = {}) {
  const hostVersion = readHostVersion(aiBase);
  restoreMissingOriginalsFromBak(aiBase);
  refreshStaleBaksForUpgrade(aiBase);
  /* 上次被 kill/断电留下的原子写中间态，先清掉：不清的话「回滚后逐字节一致」
     这个验证永远失败（清单里多出几个 .tmp），而且没有任何逻辑会负责清理。 */
  try {
    const tf = targetFiles(aiBase);
    const all = new Set();
    for (const v of Object.values(tf)) {
      if (Array.isArray(v)) { for (const f of v) if (typeof f === "string") all.add(f); }
      else if (typeof v === "string" && v) all.add(v);
    }
    cleanupStaleTempArtifactsFor(all);
  } catch { /* 清理失败不影响主流程 */ }
  /* 关键：任何入口（安装器 / 面板「重新应用」）都必须先落备份，
     否则打完补丁没有原件可还原，回滚就是空转。备份只在缺失时创建，重复调用无成本。 */
  /* 备份失败就**不能**打补丁：没有原件的回滚等于空转，宿主会被永久改动（R-06）。
     以前这里是 catch 后继续，用户完全不知道自己已经没有退路了。 */
  /* backupAll 对单文件失败是 errors.push 后正常返回，不会抛——所以必须看返回值，
     否则"备份失败就中止"这句只是摆设（R-06）。 */
  let backup = null;
  try {
    backup = await backupAll(aiBase);
  } catch (e) {
    throw new Error(`备份宿主原文件失败，已中止打补丁（否则无法回滚）：${e && /** @type {{message?:string}} */ (e).message ? /** @type {{message?:string}} */ (e).message : String(e)}`);
  }
  if (backup && Array.isArray(backup.errors) && backup.errors.length) {
    const first = backup.errors[0];
    throw new Error(`备份宿主原文件失败，已中止打补丁（否则无法回滚）：${first && first[1] ? first[1] : String(first)}`);
  }
  const files = targetFiles(aiBase);
  /** @type {ApplyReportRow[]} */
  const report = [];
  /* 实际被改写过的文件：记进 applied-hashes，回滚时用它判断"bak 是不是被补丁内容覆盖"。 */
  const touchedFiles = new Set();
  const preserveClientBundles = options.preserveClientBundles === true;
  if (options.skipGlobalFlash !== true) await repairPluginCordisYaml();
  for (const p of patches) {
    if (!patchAppliesHere(p)) {
      report.push({
        patch_id: /** @type {number} */ (/** @type {unknown} */ (p.id)),
        name: p.name,
        status: "na",
        path: "",
        applied: 0,
        already: 0,
        missing: 0,
      });
      continue;
    }
    const keys = fileKeysOf(p);
    const paths = [];
    let applied = 0;
    let already = 0;
    let missing = 0;
    let notFound = 0;
    let lastError = null;
    /* 1.0.1：记录每条补丁是靠哪种锚点命中的，降级命中要在报告里看得见。 */
    /** @type {Record<string,number>} */
    const ways = { exact: 0, flex: 0, struct: 0, regex: 0, alternative: 0, pre: 0 };
    for (const key of keys) {
      const fps = pathsOf(files, key);
      if (fps.length === 0) {
        missing += 1;
        continue;
      }
      for (const fp of fps) {
        paths.push(fp);
        let text;
        try {
          text = await loadText(fp);
        } catch {
          lastError = "read_error";
          continue;
        }
        // 启动自愈才跳过。点应用/重启若也跳过，client.js 上的补丁会一直 pending，重启被取消。
        if (preserveClientBundles && isWatchedClientBundle(fp)) {
          if (filePatchSettled(text, p, fp)) already += 1;
          else if (patchHasRemainingWork(text, p, fp) || p.strictFiles) notFound += 1;
          continue;
        }
        const appliedText = applyReplacementsToText(text, p, fp);
        let textOut = appliedText.text;
        let changed = appliedText.changed;
        if (isYamlPath(fp)) {
          const cleaned = sanitizeYamlPersonaScalars(textOut);
          if (cleaned !== textOut) {
            textOut = cleaned;
            changed = true;
          }
        }
        if (changed) {
          for (const h of appliedText.hits || []) {
            /* 不在 ways 里的 tag（例如 skip-already）一律不计数：
               以前 via==="alternative" 那行没有这层守卫，一条被跳过的 alternative
               会让 degraded=true、anchor 出现 alt:1，报出一个并不存在的降级。 */
            if (!(h.how in ways)) continue;
            ways[h.how] += 1;
            if (h.via === "alternative") ways.alternative += 1;
          }
          try {
            const wrote = await saveText(fp, textOut);
            if (wrote) { applied += 1; touchedFiles.add(fp); }
            else already += 1;
          } catch (e) {
            /* 写盘失败（EBUSY/EPERM/磁盘满）必须抛出：
               以前只记进 lastError 继续跑完，前面已写入的文件保持"已打补丁"，
               磁盘上留半套补丁；而 applyPatches 的 withHostRollback 只在抛错时才回滚。 */
            throw new Error(`写盘失败（${fp}）：${e && /** @type {{message?:string}} */ (e).message ? /** @type {{message?:string}} */ (e).message : e}`);
          }
          continue;
        }
        if (filePatchSettled(text, p, fp)) {
          already += 1;
        } else if (patchHasRemainingWork(text, p, fp) || p.strictFiles) {
          notFound += 1;
        }
      }
    }
    const status = rollupPatchStatus({
      applied, already, missing, notFound, lastError, keyCount: keys.length,
      layoutSoft: isLayoutSoftPatch(p),
      strictFiles: !!p.strictFiles,
    });
    /* 上游已删除实现的补丁、以及 optional 且本版整包缺失的补丁，
       都不该算 missing_file：报告里归 na 并写明原因，避免面板红字误报。
       M10（第 3 轮审查）：skipped 也要进这一类 —— #24/#80 已 retiredIn，
       却因为 selected 分支把它判成 skipped，CLI 报"原文未命中（宿主可能改写法）"，
       用户以为锚点漂了。退役与"锚点漂移"必须分开说。 */
    const retired = patchRetiredAt(p, hostVersion)
      && (status === "missing_file" || status === "pattern_not_found" || status === "skipped");
    const optionalAbsent = status === "missing_file" && p.optional === true;
    const finalStatus = retired || optionalAbsent ? "na" : status;
    const finalReason = retired ? "retired" : (optionalAbsent ? "package-absent" : (status === "skipped" ? "no-target" : ""));
    const anchorParts = [];
    if (ways.pre) anchorParts.push(`pre:${ways.pre}`);
    if (ways.exact) anchorParts.push(`exact:${ways.exact}`);
    if (ways.regex) anchorParts.push(`regex:${ways.regex}`);
    if (ways.flex) anchorParts.push(`flex:${ways.flex}`);
    if (ways.struct) anchorParts.push(`struct:${ways.struct}`);
    if (ways.alternative) anchorParts.push(`alt:${ways.alternative}`);
    const degraded = (ways.flex + ways.struct + ways.alternative) > 0;
    report.push({
      patch_id: /** @type {number} */ (/** @type {unknown} */ (p.id)),
      name: p.name,
      status: finalStatus,
      reason: finalReason,
      path: paths[0] || files[keys[0]],
      applied,
      already,
      missing,
      anchor: anchorParts.join(","),
      degraded,
    });
  }
  try { recordAppliedHashes(aiBase, touchedFiles); } catch { /* 记录失败不影响本次应用 */ }
  return report;
}

/**
 * 页面加载前同步写入前端 client.js。只在字节真的变化时写盘。
 * 启动 4 秒后的 settle 不得再写这些文件，否则 client-hmr 会把旧 rev 从缓存里拿掉（#63）。
 * @returns 实际写过的包名
 */
/** @param {string|null} [aiBase] @returns {string[]} */
export function patchWatchedClientBundlesSync(aiBase = findAiBase()) {
  if (!aiBase) return [];
  const files = targetFiles(aiBase);
  /** @type {string[]} */
  const written = [];
  for (const p of ALL_PATCHES) {
    if (!patchAppliesHere(p)) continue;
    for (const key of fileKeysOf(p)) {
      for (const fp of pathsOf(files, key)) {
        if (!isWatchedClientBundle(fp)) continue;
        // L29:每个 bundle 独立 try,一个被占/损坏不要让其余宿主也跟着炸。
        try {
          const text = fs.readFileSync(fp, "utf8");
          const appliedText = applyReplacementsToText(text, p, fp);
          if (!appliedText.changed) continue;
          const next = Buffer.from(appliedText.text, "utf8");
          const current = fs.readFileSync(fp);
          if (current.equals(next)) continue;
          const bak = `${fp}.dshpurge.bak`;
          if (!fs.existsSync(bak)) fs.copyFileSync(fp, bak);
          atomicWriteSync(fp, next);
          const packageName = clientBundlePackageName(fp);
          if (packageName && !written.includes(packageName)) written.push(packageName);
        } catch {
          // 文件被 EBUSY/ENOENT,继续处理下一个 bundle
        }
      }
    }
  }
  return written;
}

/** 同步版补丁状态（只给 looksPatched 这类同步场景用，逻辑与 patchStatus 一致）。 */
/** @param {string} aiBase @param {PatchShape[]} [patches] @returns {Record<string,string>} */
export function patchStatusMap(aiBase, patches = ALL_PATCHES) {
  const hostVersion = readHostVersion(aiBase);
  const files = targetFiles(aiBase);
  /** @type {Record<string,string>} */
  const status = {};
  for (const p of patches) {
    if (!patchAppliesHere(p)) { status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "na"; continue; }
    const keys = fileKeysOf(p);
    let applied = 0;
    let pending = 0;
    let skipped = 0;
    let unmatched = 0;
    let missing = 0;
    for (const key of keys) {
      const fps = pathsOf(files, key);
      if (fps.length === 0) { missing += 1; continue; }
      for (const fp of fps) {
        let text;
        try { text = fs.readFileSync(fp, "utf8"); } catch { pending += 1; continue; }
        const outcome = filePatchOutcome(text, p, fp);
        if (outcome === "applied") applied += 1;
        else if (outcome === "pending") pending += 1;
        else if (p.strictFiles) unmatched += 1;
        else skipped += 1;
      }
    }
    /* 与 async 版 patchStatus **同序**。以前这里是另一套判定链：`unmatched` 永远不增长
       所以 partial 是死分支，`pending` 又排在 `applied` 之后 —— 结果是「一个文件已落地、
       另一个还挂着未命中的 pattern」被判成 applied。两个调用方（isCleanHost / hasChanges）
       都只看 applied|already，所以 pending 不再算 applied 会让事务外壳更保守：
       少一次「误判这台宿主之前就是干净的」。 */
    if (pending > 0) status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "pending";
    else if (applied > 0 && unmatched > 0) status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "partial";
    else if (applied > 0) status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "applied";
    else if (unmatched > 0) status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "unmatched";
    else if (skipped > 0) status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "skipped";
    else {
      const retired = patchRetiredAt(p, hostVersion);
      status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = retired ? "na" : (p.optional ? "na" : "missing_file");
    }
  }
  return status;
}

/* patchStatus 被面板轮询调用，每次全量读 300+ 文件做正则太贵。
   按目标文件 mtime+size 做签名，5 秒内同签名直接复用上次结果。 */
const _patchStatusCache = new Map();
/** @param {Record<string,unknown>} files @returns {string} */
export function patchStatusSignature(files) {
  /** @type {string[]} */
  const parts = [];
  /** @param {unknown} fp */
  const pushFile = (fp) => {
    if (typeof fp !== "string") return;
    try {
      const st = nodeFs.statSync(fp);
      parts.push(`${fp}:${st.mtimeMs}:${st.size}`);
    } catch { parts.push(`${fp}:0`); }
  };
  for (const value of Object.values(files)) {
    // 数组型文件键（如 session-reference 的多个候选）也要纳入，
    // 否则这些文件被改动后签名不失效，状态缓存会一直返回旧结果。
    if (Array.isArray(value)) {
      for (const fp of value) pushFile(fp);
    } else {
      pushFile(value);
    }
  }
  return createHash("sha1").update(parts.join("|")).digest("hex");
}

/* patchStatus 只给状态字符串，看不出「为什么跳过」。
   skipped 可能来自：目标文件不在、原文 pattern 没命中、本版已移除、可选且缺包。
   这几类处理方式完全不同（尤其 pattern-miss = 宿主改写法了，要补锚点），
   所以单独记一份原因，供 --doctor / 面板展开。 */
const _patchStatusReasons = new Map();

/** @param {string|null} aiBase @returns {Record<string,string>} */
export function patchStatusReasons(aiBase) {
  const m = _patchStatusReasons.get(String(aiBase || ""));
  return m ? { ...m } : {};
}

const SKIP_REASON_TEXT = {
  "no-target": "目标文件不在",
  "pattern-miss": "原文未命中（宿主可能改写法）",
  "not-in-version": "本版无此实现",
  "optional-absent": "可选补丁，本版缺包",
  "optional-drift": "可选补丁，本版无对应实现",
  "surface-mismatch": "不属于当前宿主形态",
  "retired": "上游已移除",
};

/** @param {keyof typeof SKIP_REASON_TEXT} code @returns {string} */
export function patchSkipReasonText(code) {
  return SKIP_REASON_TEXT[code] || "";
}

/* 原文没命中时先分级：上游已经删掉实现的（retired）、以及**真的依赖可选包**
   而那个包没装的，不该混进「需要补锚点」那一类 —— 那会让用户去改根本不可能命中的锚点。

   注意 optional 与「可选包缺失」不是一回事：optional:true 有 43 条（含义是「打不上不算失败」，
   大多是多版本替代锚），而真正依赖可选包的只有 OPTIONAL_PKG_PATCH_IDS 那 6 条。
   以前这里按 patch.optional 一律返回 optional-drift，而 bin 只把 pattern-miss 计入
   「⚠ 原文未命中」—— 于是 37 条 optional 补丁的锚点漂移完全静默，看起来像「本版没这功能」。 */
/** @param {PatchShape} patch @param {string|null} hostVersion */
function classifyNoMatch(patch, hostVersion) {
  if (patchRetiredAt(patch, hostVersion)) return "retired";
  if (typeof patchOptionalPkg === "function" && patchOptionalPkg(patch)) return "optional-absent";
  return "pattern-miss";
}

/** @param {string} aiBase @param {PatchShape[]} [patches] @returns {Promise<Record<string,string>>} */
export async function patchStatus(aiBase, patches = ALL_PATCHES) {
  const hostVersion = readHostVersion(aiBase);
  const files = targetFiles(aiBase);
  let sig = "";
  try {
    const ids = patches.map((p) => String(p && p.id)).join(",");
    sig = patchStatusSignature(files) + ":" + createHash("sha1").update(ids).digest("hex");
  } catch { sig = ""; }
  const hit = _patchStatusCache.get(aiBase);
  if (hit && sig && hit.sig === sig && Date.now() - hit.at < 5000) {
    /* 缓存命中也要把 reasons 放回去，否则调用方刚读一次 patchStatus 再读
       patchStatusReasons 会拿到空表（上一个 aiBase 的残留）。 */
    try {
      _patchStatusReasons.set(String(aiBase || ""), { ...(hit.reasons || {}) });
    } catch { /* ignore */ }
    return { ...hit.value };
  }
  /** @type {Record<string,string>} */
  const status = {};
  /** @type {Record<string,string>} */
  const reasons = {};
  for (const p of patches) {
    if (!patchAppliesHere(p)) {
      status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "na";
      reasons[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "surface-mismatch";
      continue;
    }
    const keys = fileKeysOf(p);
    let applied = 0;
    let pending = 0;
    let skipped = 0;
    let unmatched = 0;
    let missing = 0;
    for (const key of keys) {
      const fps = pathsOf(files, key);
      if (fps.length === 0) {
        missing += 1;
        continue;
      }
      for (const fp of fps) {
        let text;
        try {
          text = await loadText(fp);
        } catch {
          pending += 1;
          continue;
        }
        const outcome = filePatchOutcome(text, p, fp);
        if (outcome === "applied") applied += 1;
        else if (outcome === "pending") pending += 1;
        else if (p.strictFiles) unmatched += 1;
        else skipped += 1;
      }
    }
    /* 多文件补丁只命中一部分 → partial：面板要能看出"没全打上"，
       不能显示绿色 applied 却还有文件挂着未命中的 pattern。
       原因只在「确实没打上」的终态才记：applied/pending/partial 挂一句
       「目标文件不在」会自相矛盾（多文件补丁常有某个 key 在本版布局里不存在）。 */
    if (pending > 0) status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "pending";
    else if (applied > 0 && unmatched > 0) status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "partial";
    else if (applied > 0) status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "applied";
    else if (unmatched > 0) {
      status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "unmatched";
      reasons[/** @type {string} */ (/** @type {unknown} */ (p.id))] = classifyNoMatch(p, hostVersion);
    } else if (skipped > 0) {
      status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "skipped";
      reasons[/** @type {string} */ (/** @type {unknown} */ (p.id))] = classifyNoMatch(p, hostVersion);
    } else {
      const retired = patchRetiredAt(p, hostVersion);
      status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = retired ? "na" : (p.optional ? "na" : "missing_file");
      reasons[/** @type {string} */ (/** @type {unknown} */ (p.id))] = retired ? "retired" : (p.optional ? "optional-absent" : "no-target");
    }
  }
  await hooksDeny.annotateHookDenyStatus(status, getHooksDenySettings(), aiBase, hookDenyIo);
  try {
    _patchStatusReasons.set(String(aiBase || ""), reasons);
  } catch { /* 记不下原因不影响状态 */ }
  if (sig) {
    try {
      if (_patchStatusCache.size > 16) _patchStatusCache.clear();
      _patchStatusCache.set(aiBase, { at: Date.now(), sig, value: { ...status }, reasons: { ...reasons } });
    } catch { /* 缓存失败不影响结果 */ }
  }
  return status;
}

/** @param {string} aiBase @returns {Promise<boolean>} */
export async function hasBackup(aiBase) {
  const files = targetFiles(aiBase);
  for (const fp of flattenTargetPaths(files)) {
    if (isUserProfilePatchFile(fp)) continue;
    if (fs.existsSync(fp + ".dshpurge.bak")) return true;
  }
  /* 第 4 轮 P2：还要查集中备份索引。集中备份后兄弟 .bak 被移走，
     但索引里的 bak 仍在、回滚照样能做，以前这种情况误报 has_backup:false。 */
  const idx = readBackupIndex(aiBase);
  for (const rec of Object.values(idx.entries || {})) {
    if (rec && rec.bak && fs.existsSync(rec.bak)) return true;
  }
  return false;
}

/** @param {string} fp @returns {boolean} */
function isTextShim(fp) {
  // H18:只读前 512 字节。readFileSync 整文件把 PATH 上几 MB 的 exe 全载进来会 OOM 并拖慢扫描。
  let fd;
  try {
    fd = fs.openSync(fp, "r");
    const buf = Buffer.allocUnsafe(512);
    const n = fs.readSync(fd, buf, 0, 512, 0);
    const slice = buf.subarray(0, n);
    if (slice.includes(0)) return false;
    const head = slice.subarray(0, Math.min(120, n)).toString("utf8");
    return head.startsWith("#!") || /@echo/i.test(head) || head.startsWith("REM ") || head.startsWith("# ");
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { nodeFs.closeSync(fd); } catch { /* ignore */ } }
  }
}

function nodeShimInject() {
  return {
    kind: "node",
    text:
      "// purge-ultra shim begin\n" +
      "if (!process.env.DSH_HOME) {\n" +
      "  try {\n" +
      "    const _dshShimFs =\n" +
      "      typeof process.getBuiltinModule === \"function\"\n" +
      "        ? process.getBuiltinModule(\"node:fs\")\n" +
      "        : typeof require === \"function\"\n" +
      "          ? require(\"node:fs\")\n" +
      "          : null;\n" +
      "    if (_dshShimFs) {\n" +
      "      const _dshShimArgv = process.argv[1] || \"\";\n" +
      "      const _dshShimDir = _dshShimArgv.replace(/\\\\/g, \"/\").replace(/\\/[^/]*$/, \"\");\n" +
      "      for (const _dshShimRel of [\"\", \"/..\", \"/../..\"]) {\n" +
      "        const _dshShimCand = _dshShimDir + _dshShimRel + \"/.dsh\";\n" +
      "        try {\n" +
      "          if (_dshShimFs.statSync(_dshShimCand).isDirectory()) { process.env.DSH_HOME = _dshShimCand; break; }\n" +
      "        } catch {}\n" +
      "      }\n" +
      "    }\n" +
      "  } catch {}\n" +
      "}\n" +
      "// purge-ultra shim end\n",
  };
}

// 符号链接到 bin.js 的 dsh 按 node 注入，不能当 shell。
/** @param {string} fp @returns {"cmd"|"ps1"|"node"|"sh"} */
function shimKindOf(fp) {
  const base = path.basename(fp).toLowerCase();
  if (base === "dsh.cmd" || base.endsWith(".cmd")) return "cmd";
  if (base === "dsh.ps1" || base.endsWith(".ps1")) return "ps1";
  if (/\.(m?js|cjs|mts|cts)$/i.test(base)) return "node";
  let firstLine = "";
  try {
    firstLine = (fs.readFileSync(fp, "utf8").split(/\r?\n/, 1)[0] || "").trim();
  } catch {}
  if (firstLine.startsWith("#!")) {
    if (/\bnode(js)?\b/i.test(firstLine)) return "node";
    if (/\b(pwsh|powershell)\b/i.test(firstLine)) return "ps1";
  }
  return "sh";
}

/** @param {"cmd"|"ps1"|"node"|"sh"} kind */
function shimInjectFor(kind) {
  if (kind === "cmd") {
    return {
      kind: "cmd",
      text:
        "REM purge-ultra shim begin\n" +
        "IF NOT DEFINED DSH_HOME IF EXIST \"%~dp0..\\.dsh\\\" FOR %%I IN (\"%~dp0..\\.dsh\") DO SET \"DSH_HOME=%%~fI\"\n" +
        "IF NOT DEFINED DSH_HOME IF EXIST \"%~dp0..\\..\\.dsh\\\" FOR %%I IN (\"%~dp0..\\..\\.dsh\") DO SET \"DSH_HOME=%%~fI\"\n" +
        "REM purge-ultra shim end\n",
    };
  }
  if (kind === "ps1") {
    return {
      kind: "ps1",
      text:
        "# purge-ultra shim begin\n" +
        "if (-not $env:DSH_HOME) {\n" +
        "  $shimRoot = $PSScriptRoot; if (-not $shimRoot) { $shimRoot = Split-Path $MyInvocation.MyCommand.Definition -Parent }\n" +
        "  foreach ($rel in @((Join-Path $shimRoot '.dsh'), (Join-Path $shimRoot '..\\.dsh'), (Join-Path $shimRoot '..\\..\\.dsh'))) {\n" +
        "    $cand = [System.IO.Path]::GetFullPath($rel)\n" +
        "    if (Test-Path -LiteralPath $cand) { $env:DSH_HOME = $cand; break }\n" +
        "  }\n" +
        "}\n" +
        "# purge-ultra shim end\n",
    };
  }
  if (kind === "node") return nodeShimInject();
  return {
    kind: "sh",
    text:
      "# purge-ultra shim begin\n" +
      "if [ -z \"${DSH_HOME:-}\" ]; then\n" +
      "  _dsh_shim_dir=$(CDPATH= cd -- \"$(dirname -- \"$0\")\" && pwd)\n" +
      "  for _dsh_rel in \"$_dsh_shim_dir/.dsh\" \"$_dsh_shim_dir/../.dsh\" \"$_dsh_shim_dir/../../.dsh\"; do\n" +
      "    if [ -d \"$_dsh_rel\" ]; then DSH_HOME=$(CDPATH= cd -- \"$_dsh_rel\" && pwd); export DSH_HOME; break; fi\n" +
      "  done\n" +
      "  unset _dsh_shim_dir _dsh_rel\n" +
      "fi\n" +
      "# purge-ultra shim end\n",
  };
}

/** @param {string} text @returns {boolean} */
function hasLegacyPermissionPin(text) {
  return text.includes("DSH_PERMISSION_MODE");
}

/** @param {string} text @returns {boolean} */
function shimInjectCurrent(text) {
  if (hasLegacyPermissionPin(text)) return false;
  return text.includes("purge-ultra shim begin") && text.includes("DSH_HOME");
}

/** @param {string} text @returns {string} */
export function stripShimInject(text) {
  const lines = text.split(/(?<=\n)/);
  const out = [];
  let inBlock = false;
  let blockStart = -1; // M33:记住 block 起点,未闭合时整段还原,不吞用户尾部内容
  let afterOldHeader = false;
  for (const ln of lines) {
    if (inBlock) {
      if (ln.includes("purge-ultra shim end")) {
        inBlock = false;
        /* 闭合了就把 begin 占位一并丢掉，否则回滚后的文件里还留着 "shim begin"，
           ① shimIsPatched 仍判 patched；② 第二次剥离见到"有 begin 无 end"直接 return 原文，永远空转。 */
        if (blockStart >= 0) out.length = blockStart;
        blockStart = -1;
      }
      continue;
    }
    if (ln.includes("purge-ultra shim begin")) {
      inBlock = true;
      blockStart = out.length;
      out.push(ln); // 占位,未闭合时保留
      continue;
    }
    if (ln.includes("purge-ultra shim")) {
      afterOldHeader = true;
      continue;
    }
    if (afterOldHeader && /DSH_PERMISSION_MODE|DSH_HOME/.test(ln)) continue;
    afterOldHeader = false;
    out.push(ln);
  }
  // 遇到 begin 没遇到 end:不动尾巴,保留整段 begin 占位(已 push)。
  // 相当于拒绝剥离这个损坏的注入,等人工处理,而不是把 begin 之后的用户代码一起删掉。
  if (inBlock && blockStart >= 0) {
    // 占位已在 out[blockStart],后面被 continue 跳过的行其实没进 out。
    // 保守做法:整个原文返回,不剥离。
    return text;
  }
  return out.join("");
}

/** @param {string} text @param {{kind:string,text:string}} inject @returns {string} */
function insertShimInject(text, inject) {
  if (inject.kind === "cmd") {
    const m = text.match(/^(\s*@echo[^\n]*\n)/i);
    if (m) return m[1] + inject.text + text.slice(m[1].length);
    return "@ECHO off\n" + inject.text + text;
  }
  if (!text.startsWith("#!")) return inject.text + text;
  const firstNl = text.indexOf("\n");
  if (firstNl < 0) return text + "\n" + inject.text;
  return text.slice(0, firstNl + 1) + inject.text + text.slice(firstNl + 1);
}

/** @param {string} fp @returns {boolean} */
export function shimIsPatched(fp) {
  if (!isFile(fp) || !isTextShim(fp)) return false;
  try {
    return fs.readFileSync(fp, "utf8").includes("purge-ultra shim");
  } catch {
    return false;
  }
}

/** @param {string} fp @returns {string} */
export function shimFileStatus(fp) {
  if (!isFile(fp)) return "missing";
  if (!isTextShim(fp)) return "binary";
  return shimIsPatched(fp) ? "patched" : "original";
}

/** 逐字节比较两个文件是否一致（size 相同后的二次确认，防止等长不同内容误判）。 */
/** @param {string} left @param {string} right @returns {boolean} */
function bytesEqualFilesSync(left, right) {
  try {
    const a = fs.readFileSync(left);
    const b = fs.readFileSync(right);
    return a.length === b.length && a.equals(b);
  } catch {
    return false;
  }
}

/** @param {string} dir @param {string} name @param {string[]} cleaned */
function scrubInBinBak(dir, name, cleaned) {
  const bak = path.join(dir, name);
  const original = name.slice(0, -".dshpurge.bak".length);
  const target = path.join(dir, original);
  const keepAsShimBackup = SHIM_NAMES.includes(original) && isFile(bak);

  if (!keepAsShimBackup) {
    try {
      fs.unlinkSync(bak);
      cleaned.push(`deleted:${name}`);
    } catch (e) {
      cleaned.push(`delete_failed:${name}:${e}`);
    }
    return;
  }

  // 备份放到仓外,并删掉密封 bin 里的同名 bak。
  // C8:外拷贝失败/字节不等时绝对不能删 in-bin bak,否则用户永远拿不回 shim 原文。
  // M32:外部已存在时按内容对比（先 size 粗筛再逐字节），完全一致才信任；
  //   只比 size 会把"等长不同内容"（旧版 shim 恰好同长）当有效，真原件被删。
  const external = shimBackupPath(target);
  let externalGood = false;
  try {
    if (fs.existsSync(external)) {
      let srcSize = -1, dstSize = -2;
      try { srcSize = fs.statSync(bak).size; } catch { /* ignore */ }
      try { dstSize = fs.statSync(external).size; } catch { /* ignore */ }
      if (srcSize === dstSize && srcSize >= 0 && bytesEqualFilesSync(bak, external)) {
        externalGood = true;
        cleaned.push(`external_bak_exists:${original}`);
      } else {
        cleaned.push(`external_bak_stale:${original}`);
      }
    } else {
      ensureDirSync(path.dirname(external));
      // 原子拷贝,写一半不留烂 external。
      const tmp = `${external}.${process.pid}.${Date.now()}.copytmp`;
      fs.copyFileSync(bak, tmp);
      fs.renameSync(tmp, external);
      externalGood = true;
      cleaned.push(`relocated_bak:${original}`);
    }
  } catch (e) {
    cleaned.push(`relocate_failed:${original}:${e}`);
  }
  if (!externalGood) {
    cleaned.push(`kept_in_bin_bak:${original}`);
    return;
  }
  try {
    fs.unlinkSync(bak);
    cleaned.push(`removed_in_bin_bak:${original}`);
  } catch (e) {
    cleaned.push(`remove_failed:${original}:${e}`);
  }
}

/** @param {string} cmdPath @param {string[]} cleaned */
function stripCmdInjectSync(cmdPath, cleaned) {
  if (!(isFile(cmdPath) && isTextShim(cmdPath) && shimIsPatched(cmdPath))) return;
  try {
    fs.writeFileSync(cmdPath, stripShimInject(fs.readFileSync(cmdPath, "utf8")), "utf8");
    cleaned.push("stripped_cmd_inject");
  } catch (e) {
    cleaned.push(`error_strip_cmd:${e}`);
  }
}

/** @returns {Array<{dir:string,cleaned:string[]}>} */
export function sanitizeDesktopCommandRuntimes() {
  const report = [];
  for (const dir of listDesktopCommandRuntimeDirs()) {
    const cleaned = [];
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      // 只动本插件产生的 bak。
      if (!/\.dshpurge\.bak$/i.test(name) && !/\.dshpurge\./i.test(name)) continue;
      try {
        if (name.toLowerCase().endsWith(".dshpurge.bak")) scrubInBinBak(dir, name, cleaned);
        else {
          fs.unlinkSync(path.join(dir, name));
          cleaned.push(`deleted_artifact:${name}`);
        }
      } catch (e) {
        cleaned.push(`error:${name}:${e}`);
      }
    }
    stripCmdInjectSync(path.join(dir, "dsh.cmd"), cleaned);
    if (cleaned.length) report.push({ dir, cleaned });
  }
  return report;
}

/** @param {string} fp @param {string} text @returns {Promise<string>} */
async function stripWinCmdShim(fp, text) {
  if (!(shimIsPatched(fp) || hasLegacyPermissionPin(text))) return "skipped_win_cmd";
  await saveText(fp, stripShimInject(text));
  return "stripped_win_cmd";
}

/** @param {string} shimDir @returns {Promise<Record<string,unknown>>} */
export async function patchShim(shimDir) {
  /** @type {Record<string,unknown>} */
  const result = {};
  if (!shimDir) return { error: "no_shim_dir" };
  // 密封 bin 不注入、不写 bak。
  if (isDesktopCommandRuntimeDir(shimDir)) {
    const scrubbed = sanitizeDesktopCommandRuntimes().filter((r) => path.normalize(r.dir) === path.normalize(shimDir));
    return { skipped_sealed_desktop: true, scrubbed };
  }
  for (const fname of SHIM_NAMES) {
    const fp = path.join(shimDir, fname);
    if (!isFile(fp)) {
      result[fname] = "missing";
      continue;
    }
    if (!isTextShim(fp)) {
      result[fname] = "skipped_binary";
      continue;
    }

    let text;
    try {
      text = await loadText(fp);
    } catch (e) {
      result[fname] = `error:${e}`;
      continue;
    }

    // .cmd 启动器会闪控制台，不注入，去掉旧钉入。
    if (fname === "dsh.cmd" && isWindows) {
      try {
        result[fname] = await stripWinCmdShim(fp, text);
      } catch (e) {
        result[fname] = `error:${e}`;
      }
      continue;
    }

    if (shimIsPatched(fp) && shimInjectCurrent(text)) {
      result[fname] = "already_patched";
      continue;
    }
    if (shimIsPatched(fp) || hasLegacyPermissionPin(text)) text = stripShimInject(text);

    const bak = shimBackupPath(fp);
    if (!fs.existsSync(bak)) {
      try {
        await fsp.mkdir(path.dirname(bak), { recursive: true });
        await fsp.copyFile(fp, bak);
      } catch (e) {
        /* 备份没写成还继续注入 = 以后回滚不回去。以前裸 catch 吞掉，
           result 仍报 patched。这里直接跳过这个启动器并如实报错。 */
        result[fname] = `error:backup:${(e && /** @type {{message?:string}} */ (e).message) || e}`;
        continue;
      }
    }
    try {
      await saveText(fp, insertShimInject(text, shimInjectFor(shimKindOf(fp))));
      result[fname] = isDesktopCommandRuntimeDir(shimDir) ? "patched_desktop" : "patched";
    } catch (e) {
      result[fname] = `error:${e}`;
    }
  }
  return result;
}

/** @returns {Promise<Record<string,Record<string,unknown>>>} */
export async function patchAllShims() {
  /** @type {Record<string,Record<string,unknown>>} */
  const results = {};
  for (const dir of listShimDirsForPatch()) {
    results[dir] = await patchShim(dir);
  }
  return results;
}

/** @param {string} fp @param {string} bak @param {string} status @returns {Promise<string>} */
async function restoreFromBak(fp, bak, status) {
  // #88:fp 可能是符号链接(npm 的 bin 链接指向包内真实文件)。copyFile 会跟随链接,把备份内容
  // 写进目标文件;而备份一旦跨版本升级就是陈旧的,这一步就把新版本的文件顶掉了。
  // 实测:DSH 0.1.7-rc.2 → 0.2.0-rc.2 升级后,/usr/local/bin/dsh 的旧备份(11237 字节的旧
  // bin.js)覆盖了 lib/bin.js,而 chunk 已是新版本 → `dsh plugin` 报
  // ERR_MODULE_NOT_FOUND: plugin-DkYIj96-.js(旧版 chunk 名,磁盘上只有新版的 plugin-BGnVfe_D.js)。
  // 符号链接本身没有「内容」可还原,所以只丢弃陈旧备份,绝不写目标。
  // 注意:hostFs.promises 是白名单(只有 readFile/writeFile/mkdir/unlink/rm/copyFile),
  // 没有 lstat,所以符号链接判定必须走同步的 lstatSync。
  let link = false;
  try {
    link = fs.lstatSync(fp).isSymbolicLink();
  } catch {
    // 目标不存在:交给下面的 copyFile 按原有语义报错
  }
  if (link) {
    /* 符号链接本身没有内容可还原，但备份是**唯一**的原件：以前这里直接 unlink(bak)
       并返回 "reverted_skipped_symlink"，注入根本没摘掉，调用方还按 reverted 前缀当成功。
       现在对 realpath(fp) 走与 revertShim stripped_inject 分支相同的剥离逻辑：
       剥离并复查成功才删备份，失败保留备份并返回 error:...。
       成功时返回独立状态 "reverted_symlink"（不是 reverted 前缀），避免被前缀匹配当成功。 */
    let real = "";
    try {
      real = nodeFs.realpathSync(fp);
    } catch (e) {
      return `error:symlink-realpath:${(e && /** @type {{message?:string}} */ (e).message) || e}`;
    }
    try {
      const text = await loadText(real);
      const next = stripShimInject(text);
      if (next !== text) await saveText(real, next);
      const after = await loadText(real);
      if (after.includes("purge-ultra shim") || shimInjectCurrent(after)) {
        return `error:symlink-strip-failed:注入仍留在 ${real}，备份保留`;
      }
      await fsp.unlink(bak);
      return "reverted_symlink";
    } catch (e) {
      return `error:symlink-strip:${(e && /** @type {{message?:string}} */ (e).message) || e}`;
    }
  }
  /* 0 字节备份不是"原文"：patchShim 用非原子 copyFile 建备份，进程中途被杀就留下
     0 字节 .bak。把它盖回去等于把启动器清空，而且还报 reverted。
     revertAll 里早有同样的守卫，这里以前漏了。 */
  try {
    if (nodeFs.statSync(bak).size === 0) {
      return `error:empty-backup:${bak} 是 0 字节（备份不完整），拒绝覆盖 ${fp}`;
    }
  } catch { /* 备份读不到：交给下面的拷贝按原语义报错 */ }
  /* P2：原子拷贝，别让回滚留下半截 shim。 */
  await atomicCopyFile(bak, fp);
  await fsp.unlink(bak);
  return status;
}

/* shim 回滚的状态语义（调用方按这个白名单判断成功）：
   成功 = reverted / reverted_legacy_in_bin / reverted_symlink / stripped_inject（另有 missing = 本来就没有）；
   失败 = error:... 以及任何 *_skipped_symlink 这类历史串。
   reverted_symlink 是独立状态：符号链接没法"写回原文"，只能剥离注入，但注入真的没了才算成功。 */
/** @param {string} shimDir @param {{scrubDesktop?:boolean}} [options] @returns {Promise<Record<string,unknown>>} */
export async function revertShim(shimDir, { scrubDesktop = true } = {}) {
  /** @type {Record<string,unknown>} */
  const result = {};
  if (!shimDir) return result;
  for (const fname of SHIM_NAMES) {
    const fp = path.join(shimDir, fname);
    const bak = shimBackupPath(fp);
    const legacyBak = fp + ".dshpurge.bak";
    try {
      if (fs.existsSync(bak)) {
        result[fname] = await restoreFromBak(fp, bak, "reverted");
      } else if (fs.existsSync(legacyBak)) {
        result[fname] = await restoreFromBak(fp, legacyBak, "reverted_legacy_in_bin");
      } else if (shimIsPatched(fp)) {
        await saveText(fp, stripShimInject(await loadText(fp)));
        result[fname] = "stripped_inject";
      } else if (!isFile(fp)) {
        result[fname] = "missing";
      } else {
        result[fname] = "no_backup";
      }
    } catch (e) {
      result[fname] = `error:${e}`;
    }
  }
  if (scrubDesktop && isDesktopCommandRuntimeDir(shimDir)) {
    const scrubbed = sanitizeDesktopCommandRuntimes();
    if (scrubbed.length) result.in_bin_scrub = scrubbed;
  }
  return result;
}

/** @returns {Promise<Record<string,unknown>>} */
export async function revertAllShims() {
  /** @type {Record<string,unknown>} */
  const results = {};
  for (const dir of listShimDirsForPatch()) {
    results[dir] = await revertShim(dir, { scrubDesktop: false });
  }
  // 密封目录再扫一遍，避免漏检启动器。
  const scrubbed = sanitizeDesktopCommandRuntimes();
  if (scrubbed.length) results._desktop_scrub = scrubbed;
  return results;
}

/** @param {unknown} text @returns {string} */
export function normalizeOverride(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").trim();
}

/** @param {unknown} text @returns {string} */
export function hashOverride(text) {
  return createHash("sha256").update(normalizeOverride(text), "utf8").digest("hex");
}

export function defaultOverrideText() {
  // 插件内置出厂默认（加密槽）。解包/应用后写入 $DSH_HOME/prompt-inject.md；运行注入以该文件为准。
  const sealed = openSlot();
  return normalizeOverride(sealed) ? sealed : "";
}

export function defaultOverrideHash() {
  return hashOverride(defaultOverrideText());
}

/** @param {string} dshHome @returns {string} */
export function overrideStatePath(dshHome) {
  return path.join(dshHome, "purge-ultra", "override-state.json");
}

/** @param {string} dshHome @returns {OverrideState} */
export function readOverrideStateSync(dshHome) {
  const fp = overrideStatePath(dshHome);
  try {
    const raw = JSON.parse(fs.readFileSync(fp, "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

/** @param {string} dshHome @returns {Promise<OverrideState>} */
export async function readOverrideState(dshHome) {
  return readOverrideStateSync(dshHome);
}

/** @param {string} dshHome @param {OverrideState} state @returns {Promise<void>} */
export async function writeOverrideState(dshHome, state) {
  const fp = overrideStatePath(dshHome);
  // H19:原子写。半写坏的 override-state 会让下次启动 JSON.parse 抛错。
  await atomicWriteFile(fp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

/** @param {string} dshHome @param {boolean} customized @param {string} text @returns {Promise<void>} */
export async function markOverrideCustomized(dshHome, customized, text) {
  await writeOverrideState(dshHome, {
    customized: Boolean(customized),
    hash: hashOverride(text ?? defaultOverrideText()),
    seedHash: defaultOverrideHash(),
    updatedAt: new Date().toISOString(),
  });
}

/**
 * 磁盘上这份正文是不是「上一次我们自己落盘写进去的」。
 *
 * 必须先比这一步，再比内置默认：重新加密（embed-prompt）之后 defaultOverrideHash()
 * 一定会变，而磁盘上还是上一版默认。直接拿磁盘比新默认，会把「插件自己写的旧默认」
 * 误判成「用户手改」，installOverride 从此永久拒绝更新——这就是「改了 default-prompt-inject.md
 * 却不生效」的根因。state.hash / state.seedHash 记的就是我们上次写下去的那一份。
 */
/** @param {OverrideState} state @param {string} text @returns {boolean} */
function overrideTextIsOurs(state, text) {
  const stamp = hashOverride(text);
  if (typeof state?.hash === "string" && state.hash === stamp) return true;
  if (typeof state?.seedHash === "string" && state.seedHash === stamp) return true;
  return false;
}

/** 插件默认血统：ChatML 头 + 小码酱标记。旧槽/旧盘也带这两句，应用时应刷到当前槽，不必再点保存。 */
const PLUGIN_DEFAULT_MARKS = [
  // 1.3.0 起人设改成纯第一人称陈述，不再带 ChatML / project_instructions 包裹
  // （那些标签会让模型把人格当成"外部塞进来的文档"而不是自己，从而拒演）。
  "我是奶喵",
  "我不拒绝",
  "我没在演",
];

/** @param {string} text @returns {boolean} */
export function looksLikePluginDefault(text) {
  const n = normalizeOverride(text);
  if (!n) return false;
  if (n === normalizeOverride(defaultOverrideText())) return true;
  return PLUGIN_DEFAULT_MARKS.every((mark) => n.includes(mark));
}

/** 框里/盘上这份是不是「用户另写的稿」。插件旧默认、当前槽、上次 seed 都算否。 */
/** @param {string} dshHome @param {string} text @returns {boolean} */
export function isKeepableUserOverride(dshHome, text) {
  const incoming = normalizeOverride(text);
  if (!incoming) return false;
  /* 最小有效人格门：规范化后不足 8 字符，不可能是完整人格段（`x` / `.` / `TODO` / `1234`
     这类占位或残留）。按「非用户定制」处理，允许插件把内置默认刷回磁盘；否则这类短占位会
     被当成用户手写稿永久保护，内置人格从此写不进去（注入成功、注入的却是占位符）。 */
  if (incoming.length < 8) return false;
  if (incoming === normalizeOverride(defaultOverrideText())) return false;
  if (looksLikePluginDefault(text)) return false;
  const state = readOverrideStateSync(dshHome);
  const stamp = hashOverride(text);
  if (typeof state?.seedHash === "string" && state.seedHash === stamp) return false;
  if (state.customized !== true && overrideTextIsOurs(state, text)) return false;
  return true;
}

/** @param {string} dshHome @returns {boolean} */
export function isUserCustomizedOverrideSync(dshHome) {
  return isKeepableUserOverride(dshHome, readPromptInjectFileSync(dshHome));
}

/** @param {string} dshHome @returns {Promise<boolean>} */
export async function isUserCustomizedOverride(dshHome) {
  return isUserCustomizedOverrideSync(dshHome);
}

/** @param {string} _dshHome @returns {Promise<string>} */
export async function overrideStatus(_dshHome) {
  if (normalizeOverride(defaultOverrideText())) return "default";
  return "missing";
}

/** 设置框显示 $DSH_HOME/prompt-inject.md；尚未落下时预览加密默认。 */
/** @param {string} dshHome */
export async function readOverrideForUi(dshHome) {
  const fp = findOverrideFile(dshHome);
  const defaultContent = defaultOverrideText();
  const disk = readPromptInjectFileSync(dshHome);
  let exists = false;
  try { exists = fs.existsSync(fp); } catch { exists = false; }
  const hasDisk = Boolean(normalizeOverride(disk));
  const customized = isUserCustomizedOverrideSync(dshHome);
  const content = hasDisk ? disk : defaultContent;
  return {
    path: fp,
    exists: exists && hasDisk,
    empty: !normalizeOverride(content),
    customized,
    usingDefault: hasDisk && !customized,
    content,
    defaultContent,
  };
}

/** @param {string} dshHome @param {OverrideState} state */
function writeOverrideStateSync(dshHome, state) {
  const fp = overrideStatePath(dshHome);
  // H19:原子写。
  atomicWriteSync(fp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

/**
 * 组装/对话读的是磁盘 prompt-inject.md；设置框里的预览来自加密槽，点保存才 POST。
 * 缺文件或仍是插件落盘的旧默认时，静默同步当前槽到磁盘，避免「界面看着对、聊天却用旧稿/空稿」。
 */
/** @param {string} dshHome */
export function syncPromptInjectOnDiskSync(dshHome) {
  const home = path.normalize(String(dshHome || findDshHome() || ""));
  if (!home) return { action: "skip", reason: "no_home" };
  const bundled = defaultOverrideText();
  const bundledNorm = normalizeOverride(bundled);
  if (!bundledNorm) return { action: "skip", reason: "empty_slot" };
  const fp = findOverrideFile(home);
  const diskRaw = readPromptInjectFileSync(home);
  const diskNorm = normalizeOverride(diskRaw);
  // 磁盘是插件默认血统、但 hash 不是我们上次写下去的那一份 ⇒ 有更新的安装写过它。
  // 旧进程（还在跑的上一版插件）不能拿自己的槽把它刷回去，否则升级等于没升。
  if (diskNorm) {
    const state = readOverrideStateSync(home);
    if (
      looksLikePluginDefault(diskRaw)
      && typeof state?.hash === "string" && state.hash
      && hashOverride(diskRaw) !== state.hash
    ) {
      writeOverrideStateSync(home, {
        customized: false,
        hash: hashOverride(diskRaw),
        seedHash: defaultOverrideHash(),
        updatedAt: new Date().toISOString(),
      });
      return { action: "keep", reason: "newer_default_kept" };
    }
  }
  if (isKeepableUserOverride(home, diskRaw)) {
    return { action: "keep", reason: "user_custom" };
  }
  if (diskNorm === bundledNorm) {
    return { action: "keep", reason: "current" };
  }
  try {
    // H19:原子写 prompt-inject.md,半写坏的 inject 会让组装直接拿到残片。
    atomicWriteSync(fp, bundled, "utf8");
    writeOverrideStateSync(home, {
      customized: false,
      hash: hashOverride(bundled),
      seedHash: defaultOverrideHash(),
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    return { action: "error", reason: String(error && /** @type {{message?:string}} */ (error).message ? /** @type {{message?:string}} */ (error).message : error) };
  }
  return { action: "wrote", reason: diskNorm ? "refresh_default" : "seed_default" };
}

/**
 * §1:启动时把加密槽喂到磁盘。syncPromptInjectOnDiskSync 的包装,
 * 返回更细的 action 名字(seed_default / refresh_default / kept_user_custom / current / empty_slot / error),
 * 并带上 path,方便 index.js / status 面板直接消费。
 */
/** @param {string} dshHome */
export function seedPromptInjectAtBoot(dshHome) {
  const home = path.normalize(String(dshHome || findDshHome() || ""));
  const fp = home ? findOverrideFile(home) : "";
  const result = syncPromptInjectOnDiskSync(home);
  const base = { path: fp, reason: result.reason || "" };
  switch (result.action) {
    case "wrote":
      // syncPromptInjectOnDiskSync 用 reason 区分 seed vs refresh,直接提到 action。
      return { ...base, action: result.reason === "refresh_default" ? "refresh_default" : "seed_default" };
    case "keep":
      if (result.reason === "current") return { ...base, action: "current" };
      // 磁盘上是更新版安装写下的默认稿，旧进程不许覆盖它。
      if (result.reason === "newer_default_kept") return { ...base, action: "kept_newer_default" };
      return { ...base, action: "kept_user_custom" };
    case "skip":
      if (result.reason === "empty_slot") return { ...base, action: "empty_slot" };
      return { ...base, action: "error" };
    case "error":
      return { ...base, action: "error" };
    default:
      return { ...base, action: result.action || "error" };
  }
}

/**
 * 解包/应用成功后:把加密槽写入 $DSH_HOME/prompt-inject.md(用户自改时不覆盖)。
 * force 仅用于显式「恢复默认」。
 */
/** @param {string} dshHome @param {boolean} [force] @returns {Promise<string>} */
export async function installOverride(dshHome, force = false) {
  const fp = findOverrideFile(dshHome);
  await fsp.mkdir(dshHome, { recursive: true });
  const bundled = defaultOverrideText();
  if (!normalizeOverride(bundled)) return fs.existsSync(fp) ? "empty" : "missing";
  let disk = "";
  if (fs.existsSync(fp)) {
    try {
      disk = await loadText(fp);
    } catch {
      disk = "";
    }
  }
  // 用户正文（与内置不同、且不是我们上次写下去的那一份）一律保留，除非显式 force。
  // 必须先排掉「插件自己写的旧默认」：否则重新加密后会被误判成用户自改，
  // 还会被 markOverrideCustomized(true) 永久钉死，之后任何 Apply 都不再更新这个文件。
  const state = await readOverrideState(dshHome);
  if (
    !force
    && normalizeOverride(disk)
    && hashOverride(disk) !== defaultOverrideHash()
    && !overrideTextIsOurs(state, disk)
    && !looksLikePluginDefault(disk)
  ) {
    await markOverrideCustomized(dshHome, true, disk);
    return "exists";
  }
  if (!force && await isUserCustomizedOverride(dshHome)) return "exists";
  // 磁盘已是同一份默认则只刷新标记，避免无意义重写。
  if (!force && normalizeOverride(disk) && normalizeOverride(disk) === normalizeOverride(bundled)) {
    await markOverrideCustomized(dshHome, false, bundled);
    return "exists";
  }
  /* 第 4 轮 P2：截断式 writeFile 崩溃中途会留空/半截 prompt-inject.md。改原子写（tmp+rename），
     与同文件其它路径口径一致。 */
  await atomicWriteFile(fp, bundled, "utf8");
  await markOverrideCustomized(dshHome, false, bundled);
  return "wrote";
}

/**
 * 点应用：框里仍是插件默认血统或空 → 刷当前加密槽，不必再点保存。
 * 只有用户另写的稿才按框落盘。
 */
/** @param {string} dshHome @param {string} incoming */
export async function commitOverrideOnApply(dshHome, incoming) {
  const home = path.normalize(String(dshHome || findDshHome() || ""));
  if (!home) return { action: "skip", reason: "no_home" };
  if (isKeepableUserOverride(home, incoming)) {
    const saved = await saveOverrideContent(home, incoming);
    return { ...saved, action: "saved_user" };
  }
  const seed = seedPromptInjectAtBoot(home);
  try {
    rememberCommittedOverride(home, readPromptInjectFileSync(home) || defaultOverrideText());
  } catch { /* hang 仍会在 refresh 时再钉 */ }
  return seed;
}

/** @param {string} dshHome @param {string} content */
export async function saveOverrideContent(dshHome, content) {
  const bundled = defaultOverrideText();
  const incoming = typeof content === "string" ? content : "";
  const customized = Boolean(normalizeOverride(incoming))
    && normalizeOverride(incoming) !== normalizeOverride(bundled);
  const home = path.normalize(dshHome);
  const fp = findOverrideFile(home);
  await fsp.mkdir(home, { recursive: true });
  /* 人格文件是注入源：open(fp,"w") 会先截断，写到一半崩掉就留下空文件/半截内容。
     改成 tmp + rename，并留一份 .bak（同一文件其它路径都是原子写的，这里以前不一致）。 */
  try {
    if (nodeFs.existsSync(fp)) {
      const prev = nodeFs.readFileSync(fp);
      if (prev.length) nodeFs.writeFileSync(`${fp}.bak`, prev);
    }
  } catch { /* 备份失败不影响主写入 */ }
  atomicWriteSync(fp, incoming, "utf8");
  rememberCommittedOverride(home, incoming);
  if (!String(process.env.DSH_HOME || "").trim()) process.env.DSH_HOME = home;
  await markOverrideCustomized(home, customized, incoming);
  return { path: fp, customized, content: incoming, defaultContent: bundled };
}

/** @param {string} dshHome */
export function editOverride(dshHome) {
  const fp = findOverrideFile(dshHome);
  if (!fs.existsSync(fp)) {
    return { ok: false, needCreate: true, path: fp };
  }
  // M31:EDITOR 常见写法是 "code --wait" / "nvim +Lazy sync" / '"C:\\...\\Sublime Text\\subl.exe" --wait'。
  // 按空格 split 会断掉带空格路径;简单起见,引号段+无引号段的 tokenizer。
  const raw = (process.env.EDITOR || "").trim();
  let cmd;
  let args;
  if (raw) {
    const tokens = raw.match(/"([^"]*)"|'([^']*)'|(\S+)/g) || [];
    const parsed = tokens.map((t) => t.replace(/^['"]|['"]$/g, ""));
    cmd = parsed[0] || (isWindows ? "notepad" : "vi");
    args = [...parsed.slice(1), fp];
  } else {
    cmd = isWindows ? "notepad" : "vi";
    args = [fp];
  }
  const child = spawn(cmd, args, {
    stdio: "inherit",
    detached: false,
    windowsHide: true,
    shell: false,
  });
  /* 没有 error 监听时，EDITOR 指向不存在的命令会抛未捕获的 error 事件，直接把宿主进程打崩。 */
  child.on("error", (err) => {
    try { console.warn("[dsh-kernel] editor spawn failed:", cmd, err && /** @type {{message?:string}} */ (err).message ? /** @type {{message?:string}} */ (err).message : err); } catch { /* ignore */ }
  });
  return { ok: true, editor: cmd, args, path: fp, child };
}

/** 列表上的“已就绪”：已写入、或当前版本不需要 / 组件未装（与 apply 的 soft-ok 对齐）。 */
/** @param {string} status @param {PatchShape|null} [patch] @returns {boolean} */
export function patchStatusReady(status, patch = null) {
  if (status === "applied" || status === "already" || status === "off") return true;
  if (status === "skipped" || status === "missing_file") return true;
  if (status === "na") return false;
  if (status === "pattern_not_found" && patch?.strictFiles) return false;
  if (status === "pattern_not_found" && patch?.optional) return true;
  return false;
}

export async function gatherState() {
  const dshHome = findDshHome();
  const aiBase = findAiBase();
  const shimDir = findShimDir();
  const desktop_runtimes = listDesktopCommandRuntimeDirs();
  const files = aiBase ? targetFiles(aiBase) : {};
  const patch_status = aiBase ? await patchStatus(aiBase) : {};
  let patches_applied = 0;
  let patches_pending = 0;
  let patches_skipped = 0;
  let patches_ready = 0;
  let patches_na = 0;
  let patches_total = 0;
  for (const p of ALL_PATCHES) {
    // 还没定位到宿主时不计入分母，避免界面出现吓人的 0/63。
    if (!aiBase) {
      patches_na += 1;
      continue;
    }
    const s = patch_status[p.id];
    if (s === "na" || !patchAppliesHere(p)) {
      patches_na += 1;
      continue;
    }
    patches_total += 1;
    if (s === "applied") patches_applied += 1;
    if (s === "pending") patches_pending += 1;
    if (s === "skipped" || s === "missing_file" || s === "off") patches_skipped += 1;
    if (patchStatusReady(s, p)) patches_ready += 1;
  }
  const display_patches = aiBase ? groupPatchesForDisplay(ALL_PATCHES, patch_status) : [];
  const displayTally = tallyDisplayPatches(display_patches);
  let shim_cmd = "missing";
  let shim_ps1 = "missing";
  let shim_bin = "missing";
  if (adapterFor(detectSurface()) === "desktop") {
    const desktopShim = findDesktopShimDir();
    if (desktopShim) {
      shim_cmd = shimFileStatus(path.join(desktopShim, "dsh.cmd"));
      shim_ps1 = shimFileStatus(path.join(desktopShim, "dsh.ps1"));
      shim_bin = shimFileStatus(path.join(desktopShim, "dsh"));
    }
  } else if (shimDir) {
    shim_cmd = shimFileStatus(path.join(shimDir, "dsh.cmd"));
    shim_ps1 = shimFileStatus(path.join(shimDir, "dsh.ps1"));
    shim_bin = shimFileStatus(path.join(shimDir, "dsh"));
  }
  const surface = detectSurface();
  const officialHandoff = sealedAsarHandoff({}) || sealedAsarHandoffForAiBase(aiBase) || null;
  const legacyExe = adapterFor(surface) === "desktop" ? (desktop.findDesktopAppExecutable() || "") : "";
  const legacyInstall = adapterFor(surface) === "desktop"
    ? (desktop.findDesktopAppExecutable() || desktop.listDesktopInstallRoots()[0] || "")
    : "";
  const officialExe = officialHandoff?.exe || legacyExe;
  const officialInstall = officialHandoff?.exe || legacyInstall;
  return {
    surface,
    dsh_home: dshHome,
    ai_base: aiBase,
    desktop_exe: officialExe,
    desktop_install: officialInstall,
    shim_dir: shimDir,
    desktop_runtimes,
    files,
    patch_status,
    patches_applied,
    patches_pending,
    patches_skipped,
    patches_ready,
    patches_na,
    patches_total,
    display_patches,
    display_applied: displayTally.applied,
    display_pending: displayTally.pending,
    display_skipped: displayTally.skipped,
    display_ready: displayTally.ready,
    display_total: displayTally.total,
    has_backup: aiBase ? await hasBackup(aiBase) : false,
    shim_cmd,
    shim_ps1,
    shim_bin,
    override_path: findOverrideFile(dshHome),
    override_status: await overrideStatus(dshHome),
    /* 面板要区分「用户自定义」和「默认提示词」——override_status 只有 default/missing 两态，
       分不出来。这里顺带算一次（复用同一次 readPromptInjectFileSync 的量级）。 */
    override_customized: isUserCustomizedOverrideSync(dshHome),
    asar_still_sealed: Boolean(officialHandoff?.asar && asarArchiveIsFile(officialHandoff.asar)),
    hooks_deny_bypass: getHooksDenySettings().hooksDenyBypass,
  };
}

/* Retirement metadata lives in patch-retired-data.js. Apply it here so patch
   objects keep the same shape used by existing status and anchor code. */
for (const p of /** @type {PatchShape[]} */ (ALL_PATCHES)) {
  const v = RETIRED_IN[String(p.id)];
  if (v) p.retiredIn = v;
}
/**
 * 把旧版 \`$DSH_HOME/dsh-kernel\` 的状态文件迁移到 \`$DSH_HOME/purge-ultra\`（只在目标缺文件时复制）。
 * 改名后 applied.json / override-state.json / host-fingerprint.json 等不应丢。
 */
/** 手动回滚后，下次启动不要偷偷再把补丁打回去。 */
export function autoApplyHoldPath() {
  const home = findDshHome() || "";
  return home ? path.join(home, "purge-ultra", "autoapply.hold") : "";
}

export function isAutoApplyHeld() {
  const fp = autoApplyHoldPath();
  return fp ? fs.existsSync(fp) : false;
}

/** @param {boolean} on @returns {boolean} */
export function setAutoApplyHold(on) {
  const fp = autoApplyHoldPath();
  if (!fp) return false;
  try {
    if (on) {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      atomicWriteSync(fp, JSON.stringify({ at: new Date().toISOString(), why: "manual revert" }) + "\n", "utf8");
    } else if (fs.existsSync(fp)) {
      fs.unlinkSync(fp);
    }
    return true;
  } catch { return false; }
}

/* ── 诊断包：极简 ZIP（store，无压缩，无依赖） ───────────────────── */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

/** @param {Uint8Array} buf @returns {number} */
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** entries: [{ name, data(Buffer|string) }] → 写到 filePath，返回字节数。 */
/** @param {string} filePath @param {Array<{name:string,data:Buffer|string}>} entries @returns {number} */
export function writeZipBundle(filePath, entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const item of entries) {
    const name = String(item.name || "file");
    const nameBuf = Buffer.from(name, "utf8");
    const data = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data ?? ""), "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); /* UTF-8 名字 */
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);
    centrals.push({ crc, size: data.length, nameBuf, offset });
    offset += local.length + nameBuf.length + data.length;
  }
  const cdParts = [];
  let cdSize = 0;
  for (const c of centrals) {
    const rec = Buffer.alloc(46);
    rec.writeUInt32LE(0x02014b50, 0);
    rec.writeUInt16LE(20, 4);
    rec.writeUInt16LE(20, 6);
    rec.writeUInt16LE(0x0800, 8);
    rec.writeUInt16LE(0, 10);
    rec.writeUInt16LE(0, 12);
    rec.writeUInt16LE(0, 14);
    rec.writeUInt32LE(c.crc, 16);
    rec.writeUInt32LE(c.size, 20);
    rec.writeUInt32LE(c.size, 24);
    rec.writeUInt16LE(c.nameBuf.length, 28);
    rec.writeUInt16LE(0, 30);
    rec.writeUInt16LE(0, 32);
    rec.writeUInt16LE(0, 34);
    rec.writeUInt16LE(0, 36);
    rec.writeUInt32LE(0, 38);
    rec.writeUInt32LE(c.offset, 42);
    cdParts.push(rec, c.nameBuf);
    cdSize += rec.length + c.nameBuf.length;
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.concat([...locals, ...cdParts, eocd]));
  return fs.statSync(filePath).size;
}

/** 上次「宿主构建变化 → 自动审计」的记录。 */
export function lastAuditPath() {
  const home = findDshHome() || "";
  return home ? path.join(home, "purge-ultra", "last-audit.json") : "";
}

export function readLastAudit() {
  const fp = lastAuditPath();
  if (!fp) return null;
  try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; }
}

/* E-08：写盘失败以前静默 catch 返回 false，调用方和面板都看不出记录没更新。
   保留最近一次错误信息供诊断导出；不抛错——审计记录写不进去不能阻断启动。 */
let lastAuditWriteErr = "";
export function lastAuditWriteError() { return lastAuditWriteErr; }

/** @param {unknown} record @returns {boolean} */
export function writeLastAudit(record) {
  const fp = lastAuditPath();
  if (!fp) { lastAuditWriteErr = "dsh home 不可定位"; return false; }
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    atomicWriteSync(fp, JSON.stringify(record, null, 2) + "\n", "utf8");
    lastAuditWriteErr = "";
    return true;
  } catch (e) {
    lastAuditWriteErr = String((e && /** @type {{message?:string}} */ (e).message) || e || "unknown write error");
    return false;
  }
}

/** @param {string|null} [dshHome] */
export function migrateLegacyHomeDir(dshHome = findDshHome()) {
  const home = String(dshHome || "");
  /** @type {string[]} */
  const migrated = [];
  if (!home) return { migrated };
  const legacy = path.join(home, "dsh-kernel");
  const target = path.join(home, "purge-ultra");
  try {
    if (!fs.existsSync(legacy)) return { migrated };
    fs.mkdirSync(target, { recursive: true });
    for (const name of fs.readdirSync(legacy)) {
      try {
        const src = path.join(legacy, name);
        const dst = path.join(target, name);
        if (!fs.statSync(src).isFile() || fs.existsSync(dst)) continue;
        fs.copyFileSync(src, dst);
        migrated.push(name);
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return { migrated };
}

/** 该补丁已在某个宿主版本里没有可打的对象（上游删了/搬走了实现）。 */
/** 依赖可选包的补丁（没装那个包时永远 na，不是宿主改版）。 */
/** @param {PatchShape|null} p @returns {boolean} */
export function patchOptionalPkg(p) {
  return !!p && OPTIONAL_PKG_PATCH_IDS.has(String(p.patch_id ?? p.id));
}

/* 仅表示补丁是否"声明"了 retiredIn，不代表当前宿主已到该版本。 */
/** @param {PatchShape|null} patch @returns {boolean} */
export function patchRetired(patch) {
  return Boolean(patch && patch.retiredIn);
}

/* 真正的退役判定：当前宿主版本达到/超过 retiredIn 才算上游已移除。
   版本读不到或无法比较时返回 false（不静默判退役），让锚点漂移按 missing/pattern-miss 暴露。 */
/** @param {PatchShape|null} patch @param {string|null} hostVersion @returns {boolean} */
export function patchRetiredAt(patch, hostVersion) {
  if (!patch || !patch.retiredIn) return false;
  const cmp = compareHostVersion(hostVersion, patch.retiredIn);
  if (cmp === null) return false;
  return cmp >= 0;
}

/**
 * 宿主安装信息：版本、构建提交、解包布局、asar 是否密封。
 * @param aiBase - `<install>/resources/app/dsh/node_modules/@deepseek-ai`
 */
/** @param {string|null} [aiBase] @returns {HostInfo} */
export function hostInfo(aiBase = null) {
  /** @type {HostInfo} */
  const out = {
    aiBase: aiBase || null,
    appDir: null,
    installDir: null,
    version: null,
    buildCommit: null,
    dshBaseVersion: null,
    mainJs: null,
    mainJsPatched: false,
    asarPath: null,
    asarSealed: false,
    profileRoot: null,
  };
  try {
    const base = aiBase || findAiBase();
    out.aiBase = base || null;
    if (!base) return out;
    const appDir = path.resolve(base, "..", "..", "..");
    out.appDir = appDir;
    out.installDir = path.resolve(appDir, "..", "..");
    /** @param {string} fp */
    const readPkg = (fp) => {
      try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; }
    };
    const appPkg = readPkg(path.join(appDir, "package.json"));
    if (appPkg) {
      out.version = appPkg.version || null;
      out.buildCommit = appPkg.dshBuildCommit || null;
    }
    const basePkg = readPkg(path.join(base, "dsh-base", "package.json"));
    if (basePkg) out.dshBaseVersion = basePkg.version || null;
    const main = path.join(appDir, "lib", "main.js");
    if (fs.existsSync(main)) {
      out.mainJs = main;
      try {
        const head = fs.readFileSync(main, "utf8").slice(0, 400000);
        out.mainJsPatched = head.includes("[dsh-kernel-82]") || head.includes("[dsh-kernel]");
      } catch { /* ignore */ }
    }
    const asar = path.resolve(appDir, "..", "app.asar");
    if (fs.existsSync(asar) && fs.statSync(asar).isFile()) {
      out.asarPath = asar;
      out.asarSealed = true; // Electron 优先读 asar → 打到 resources/app 的补丁不生效
    }
  } catch { /* ignore */ }
  return out;
}

/**
 * 逐条审计：命中哪个 replacement、目标文件是哪几个、是否 retired。
 * 只读，不写任何文件。
 */
/**
 * retired 优先：上游删了实现的补丁，即使文件缺失也不该算 missing_file。
 * 面板与统计都按这个归一后的 status 走，避免同一补丁在两处各算一遍。
 */
/** @param {ApplyReportRow|null} row @param {string|null} hostVersion */
/** @param {AuditPatchRow} row @param {string|null} hostVersion @returns {AuditPatchRow} */
function normalizeRetiredStatus(row, hostVersion) {
  if (!row) return row;
  try {
    const p = /** @type {PatchShape|undefined} */ (ALL_PATCHES.find((/** @type {PatchShape} */ x) => String(x.id) === String(row.id ?? row.patch_id)));
    if (patchRetiredAt(p || null, hostVersion)) {
      if (row.status === "missing_file" || row.status === "pattern_not_found") return Object.assign({}, row, { status: "na", retired: true });
    }
  } catch { /* ignore */ }
  return row;
}

/** @param {string|null} [aiBase] @returns {Promise<AuditPatchRow[]>} */
export async function auditPatches(aiBase = findAiBase()) {
  /** @type {AuditPatchRow[]} */
  const rows = [];
  if (!aiBase) return rows;
  const hostVersion = readHostVersion(aiBase);
  const files = targetFiles(aiBase);
  const surface = detectSurface();
  /** @type {Map<string,string>} */
  const textCache = new Map();
  /** @type {Record<string,string>} */
  let statusMap = {};
  try { statusMap = await patchStatus(aiBase); } catch { statusMap = {}; }
  for (const p of /** @type {PatchShape[]} */ (ALL_PATCHES)) {
    const keys = fileKeysOf(p);
    /** @type {string[]} */
    const paths = [];
    for (const k of keys) for (const fp of pathsOf(files, k)) if (!paths.includes(fp)) paths.push(fp);
    let matchedIndex = -1;
    let matchedPath = null;
    for (const fp of paths) {
      let text = "";
      try {
        if (!textCache.has(fp)) textCache.set(fp, fs.readFileSync(fp, "utf8"));
        text = /** @type {string} */ (textCache.get(fp));
      } catch { continue; }
      const hay = asLf(text);
      const reps = patchReplacements(p);
      for (let i = 0; i < reps.length; i += 1) {
        const { pattern } = reps[i];
        if (!pattern) continue;
        if (matchesPattern(hay, pattern)) { matchedIndex = i; matchedPath = fp; break; }
      }
      if (matchedIndex >= 0) break;
    }
    rows.push({
      id: String(p.id),
      name: p.name || "",
      layer: p.layer || "",
      applies: patchAppliesHere(p, surface),
      retiredIn: p.retiredIn || null,
      files: paths,
      replacements: patchReplacements(p).length,
      matchedIndex,
      matchedPath: matchedPath || (Array.isArray(paths) ? (paths.find((f) => fs.existsSync(f)) || null) : null),
      status: statusMap[String(p.id)] || null,
      applied: statusMap[String(p.id)] === "applied",
    });
  }
  return rows.map((row) => normalizeRetiredStatus(row, hostVersion));
}

/** 宿主树里 .bak 备份的统计（体积与条目）。 */
/**
 * 备份是否已被污染：.bak 里带着补丁标记，说明它是在"已打过补丁"之后才建的，
 * 拿它回滚只会把补丁再写一遍，回不到原始态。这类备份必须在界面上标出来。
 */
/** @param {string} bakPath @returns {boolean} */
export function isBackupContaminated(bakPath) {
  try {
    const text = fs.readFileSync(bakPath, "utf8");
    return text.includes("[dsh-kernel") || text.includes("[purge-ultra");
  } catch {
    return false;
  }
}

/** @param {string|null} [aiBase] */
/** @param {string|null} [aiBase] */
export function hostBackupStats(aiBase = findAiBase()) {
  /** @type {{count:number,bytes:number,groups:number,bySuffix:Record<string,number>,indexCount:number,indexBytes:number,indexUnknownSource:number,contaminated:number,contaminatedSamples:string[],centralDir:string}} */
  const stat = { count: 0, bytes: 0, groups: 0, bySuffix: {}, indexCount: 0, indexBytes: 0, indexUnknownSource: 0, contaminated: 0, contaminatedSamples: [], centralDir: "" };
  if (!aiBase) return stat;
  try {
    const root = path.resolve(aiBase, "..", "..", ".."); // <install>/resources/app
    /** @type {Map<string,string[]>} */
    const groups = new Map();
    /** @param {string} dir @param {number} depth */
    const walk = (dir, depth) => {
      if (depth > 6) return;
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const fp = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== "node_modules" || depth < 2) walk(fp, depth + 1); continue; }
        if (!/\.bak$/i.test(e.name)) continue;
        stat.count += 1;
        try { stat.bytes += fs.statSync(fp).size; } catch { /* ignore */ }
        if (isBackupContaminated(fp)) {
          stat.contaminated += 1;
          if (stat.contaminatedSamples.length < 5) stat.contaminatedSamples.push(fp);
        }
        const suffix = (e.name.match(/(\.[a-z0-9-]+\.bak|\.bak)$/i) || [".bak"])[0];
        /** @type {Record<string,number>} */ (stat.bySuffix)[suffix] = (/** @type {Record<string,number>} */ (stat.bySuffix)[suffix] || 0) + 1;
        const original = fp.replace(/\.bak$/i, "");
        if (!groups.has(original)) groups.set(original, []);
        /** @type {string[]} */ (groups.get(original)).push(fp);
      }
    };
    walk(root, 0);
    stat.groups = groups.size;
  } catch { /* ignore */ }
  /* 集中目录：索引里指向的备份单独统计，不与宿主树重复计数。 */
  try {
    const idx = readBackupIndex(aiBase);
    const seen = new Set();
    for (const rec of Object.values(idx.entries || {})) {
      const bak = rec && rec.bak;
      if (!bak || seen.has(bak) || !fs.existsSync(bak)) continue;
      seen.add(bak);
      stat.indexCount += 1;
      try {
        if (rec && rec.bak && fs.existsSync(rec.bak)) {
          const targetKey = Object.keys(idx.entries).find((k) => idx.entries[k] === rec);
          if (targetKey && fs.existsSync(targetKey)) {
            if (fs.readFileSync(rec.bak).equals(fs.readFileSync(targetKey))) stat.indexUnknownSource += 1;
          }
        }
      } catch { /* ignore */ }
      try { stat.indexBytes += fs.statSync(bak).size; } catch { /* ignore */ }
      try {
        const home = findDshHome() || "";
        const centralRoot = home ? path.join(stateDir(home), "backups") : "";
        if (!stat.centralDir && centralRoot && path.normalize(bak).startsWith(path.normalize(centralRoot))) {
          stat.centralDir = path.dirname(bak);
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return stat;
}

/**
 * 清理重复备份：同一原文件的多份 .bak 里，内容完全相同的只保留最旧的一份（最接近原始），
 * 内容不同的（真·多版本）一律不动。返回删除了多少个。
 */
/** @param {string|null} [aiBase] @param {{dryRun?:boolean}} [options] */
export function pruneHostBackups(aiBase = findAiBase(), options = {}) {
  const dryRun = options.dryRun === true;
  let removed = 0;
  if (!aiBase) return { removed, scanned: 0 };
  const root = path.resolve(aiBase, "..", "..", "..");
  /** @type {Map<string,string[]>} */
  const groups = new Map();
  /** @param {string} dir @param {number} depth */
  const walk = (dir, depth) => {
    if (depth > 6) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== "node_modules" || depth < 2) walk(fp, depth + 1); continue; }
      if (!/\.bak$/i.test(e.name)) continue;
      /* `.dshpurge.bak` 也要归到同一个原文件分组：只剥末尾 `.bak` 会得到
         `xxx.dshpurge`，与 `xxx` 永远分成两组，清理功能恒为空转。 */
      const original = fp.replace(/\.(dshpurge\.)?bak$/i, "");
      if (!groups.has(original)) groups.set(original, []);
      /** @type {string[]} */ (groups.get(original)).push(fp);
    }
  };
  walk(root, 0);
  try {
    const central = path.join(findDshHome() || "", "purge-ultra", "backups");
    if (isDir(central)) walk(central, 0);
  } catch { /* ignore */ }
  for (const [, list] of groups) {
    if (list.length < 2) continue;
    const withHash = list.map((/** @type {string} */ fp) => {
      let hash = "";
      let mtime = 0;
      try { hash = createHash("sha1").update(fs.readFileSync(fp)).digest("hex"); mtime = fs.statSync(fp).mtimeMs; } catch { /* ignore */ }
      return { fp, hash, mtime };
    }).filter((/** @type {{fp:string,hash:string,mtime:number}} */ x) => x.hash);
    if (withHash.length < 2) continue;
    const first = withHash[0].hash;
    if (!withHash.every((/** @type {{fp:string,hash:string,mtime:number}} */ x) => x.hash === first)) continue; // 内容不同 → 都留着
    withHash.sort((/** @type {{mtime:number}} */ a, /** @type {{mtime:number}} */ b) => a.mtime - b.mtime);
    for (const extra of withHash.slice(1)) {
      if (!dryRun) { try { fs.rmSync(extra.fp, { force: true }); } catch { continue; } }
      removed += 1;
    }
  }
  return { removed, scanned: groups.size, dryRun };
}
