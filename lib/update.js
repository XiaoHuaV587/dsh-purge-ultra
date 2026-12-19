import { removeTreeNoFollowSync } from "./safe-remove.js";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import os from "node:os";
import path from "node:path";
import { copyTree } from "./fs-copy.js";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { atomicWriteSync, findDshHome, acquireApplyLock } from "./core.js";
import { versionIsNewer as cmpNewer, compareVersions } from "./version.js";
import { extractZipBuffer, extractTgzFile } from "./zip-extract.js";
import { verifyFileChecksum } from "./source-integrity.js";

const REPO = "XiaoHuaV587/dsh-purge-ultra";
const STABLE_REF = "main";
const BETA_REF = "beta";
const PLUGIN_ROOT = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
/** --update-from 解压安全上限：解压后总量 512MB、压缩输入 64MB。 */
const UPDATE_UNPACK_MAX_BYTES = 512 * 1024 * 1024;
const UPDATE_UNPACK_MAX_INPUT = 64 * 1024 * 1024;
const CHANNELS = {
  stable: { id: "stable", ref: STABLE_REF, label: "正式版" },
  beta: { id: "beta", ref: BETA_REF, label: "测试版" },
};
/** @typedef {{id: string, ref: string, label: string}} ChannelMeta */
/** @typedef {{channel: "stable" | "beta", pin: string}} ChannelState */
/** @typedef {{version?: string, ref?: string, id?: string, channel?: string, sha?:string, label?:string, kind?:string, [key: string]: unknown}} VersionEntry */
/** @typedef {{dependencies?:Record<string,string>,devDependencies?:Record<string,string>,optionalDependencies?:Record<string,string>,[key:string]:unknown}} PackageData */
/** @typedef {{kind: "socks5" | "http", host: string, port: number, username: string, password: string}} ProxyConfig */
/** @typedef {{type: "exact", n: number, resolve: (value: Buffer) => void, reject: (error: Error) => void} | {type: "until", sep: Buffer, endedMsg?: string, resolve: (value: Buffer) => void, reject: (error: Error) => void}} ProxyWaiter */
/** @typedef {{versions: VersionEntry[], hasBeta: boolean, stableSha: string, betaSha: string}} ListedVersions */
/** @typedef {{kind: "git" | "zip", dir: string, profile?: string} | {kind: "dsh", dir: string, profile: string, spec: string, profileDir: string}} UpdateJob */
/** @typedef {{ref?: string, force?: boolean, pin?: string | false, channel?: string, internalHooks?: {remoteHeadSha?:typeof remoteHeadSha,gitResetTo?:typeof gitResetTo}}} UpdateOptions */
const COPY_NAMES_FALLBACK = [
  "lib", "bin", "docs", "presets", "skills", "scripts", "test",
  "client.js", "cordis.patch.yml", "screenshots.json", "package.json",
  "MANIFEST.json", "install.mjs", "install.ps1", "install-for-ai.md",
  "README.md", "README.zh-CN.md", "CHANGELOG.md", "INSTALL.md", "LICENSE",
  "NOTICE.md", ".github", ".gitignore", ".npmignore", "eslint.config.mjs",
];

/** 复制清单以 package.json 的 files 为准：两处各写一份必然漂移
 *  （以前漏了 MANIFEST.json / presets / skills / scripts，更新后清单与包不符）。 */
/**
 * 要复制进暂存的顶层条目。
 *
 * 以前以 `package.json#files` 为白名单，但 MANIFEST 是打包时按"包内所有文件"生成的
 * （含 `.github/`、`.gitignore` 这类不在 files 里的），于是校验必然报"缺失"。
 * 现在直接列**解压包根目录下的所有条目**，与 MANIFEST 的口径保持一致：
 * 包里有啥就装啥，MANIFEST 校验的就是这些。
 */
const STAGE_SKIP_NAMES = new Set([".git", "node_modules", "dist", "package-lock.json", ".DS_Store", "debug.log"]);

/** @param {string} [fromRoot] @returns {string[]} */
function copyNames(fromRoot) {
  const root = fromRoot || PLUGIN_ROOT;
  try {
    const names = fs.readdirSync(root).filter((n) => !STAGE_SKIP_NAMES.has(n) && !n.endsWith(".bak") && !n.endsWith(".tmp"));
    if (names.length) return names;
  } catch { /* 读不到就走兜底 */ }
  return COPY_NAMES_FALLBACK;
}

/** @param {string} root @returns {string[]} */
function filesOf(root) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    return Array.isArray(pkg.files) ? pkg.files.filter(/** @param {unknown} x */ (x) => typeof x === "string" && x && !x.startsWith("!")) : [];
  } catch { return []; }
}

/** 校验一个暂存目录：MANIFEST 里列的每个文件哈希都要对得上。 */
/* 更新包里允许存在、但不进清单的运行时文件（安装器产物 / 本地装依赖的残留）。 */
const STAGE_ALLOW_EXTRA = new Set(["node_modules", "package-lock.json", ".DS_Store", ".git"]);
const STAGE_ALLOW_SUFFIX = [".dshpurge.bak", ".tmp", ".log"];

/** @param {string} dir @returns {{ok: boolean, bad: string[], checked: number}} */
export function verifyStaged(dir) {
  const fp = path.join(dir, "MANIFEST.json");
  /** @type {string[]} */
  const bad = [];
  let checked = 0;
  try {
    const manifest = JSON.parse(fs.readFileSync(fp, "utf8"));
    /* 反向检查：清单里没列的文件一律视为可疑（以前只单向校验，塞一个清单外的
       lib/evil.js 就能随更新落进插件目录 —— S-01）。 */
    const listed = new Set(Object.keys(manifest.files || {}).map((x) => x.replace(/\\/g, "/")));
    /** @param {string} d @param {string} rel */
    const walk = (d, rel) => {
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const ent of ents) {
        const childRel = rel ? `${rel}/${ent.name}` : ent.name;
        /* 只允许包根出现 node_modules/.git 这类运行时残留；子目录里的同名目录
           必须按“清单外文件”拒绝，否则 lib/node_modules/evil.js 能绕过更新校验。 */
        if (!rel && STAGE_ALLOW_EXTRA.has(ent.name)) continue;
        /* .tmp/.log/.dshpurge.bak 只在包根豁免：子目录里的 lib/payload.tmp 不是安装器残留，
           以前任意层级都放过，等于给清单外文件留了一个后缀后门。 */
        if (!rel && STAGE_ALLOW_SUFFIX.some((suf) => ent.name.endsWith(suf))) continue;
        if (ent.isDirectory()) { walk(path.join(d, ent.name), childRel); continue; }
        if (ent.name === "MANIFEST.json") continue;
        if (!listed.has(childRel)) bad.push(childRel + "（清单外文件）");
      }
    };
    walk(dir, "");
    for (const [rel, want] of Object.entries(manifest.files || {})) {
      /* 键直接 path.join：含 ../ 的键会读到 stage 目录外做哈希比较（只读逃逸）。
         校验 rel 是包内相对路径、解析后仍落在 dir 内，越界键按清单异常处理。 */
      const resolved = path.resolve(dir, rel);
      const rootWithSep = path.resolve(dir) + path.sep;
      if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..") || !resolved.startsWith(rootWithSep)) {
        bad.push(rel + "（路径越界）");
        continue;
      }
      const f = path.join(dir, rel);
      if (!fs.existsSync(f)) { bad.push(rel + "（缺失）"); continue; }
      const got = createHash("sha256").update(fs.readFileSync(f)).digest("hex");
      checked += 1;
      if (got !== String(want).toLowerCase()) bad.push(rel + "（内容不符）");
    }
  } catch (e) {
    return { ok: false, bad: ["MANIFEST 读取失败：" + (e && (/** @type {Error} */ (e)).message)], checked: 0 };
  }
  return { ok: bad.length === 0, bad, checked };
}


/** @type {import("node:child_process").ExecFileSyncOptions} */
const HIDDEN = {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "ignore"],
  windowsHide: true,
  timeout: 20000,
};

// 只允许来自 GitHub / jsdelivr 的 302 跳转落地,阻挡中间人把下载指向任意主机。
const UPDATE_REDIRECT_ALLOWED_HOSTS = new Set([
  "github.com",
  "codeload.github.com",
  "api.github.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "cdn.jsdelivr.net",
]);
const MAX_UPDATE_BYTES = 50 * 1024 * 1024;

/** @returns {string} */
export function pluginRoot() {
  return PLUGIN_ROOT;
}

/** @returns {string} */
export function localVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
    return String(pkg.version || "");
  } catch {
    return "";
  }
}

function channelStatePath() {
  return path.join(findDshHome(), "purge-ultra", "channel.json");
}

function historyPath() {
  return path.join(findDshHome(), "purge-ultra", "version-history.json");
}

function stampPath() {
  return path.join(findDshHome(), "purge-ultra", "installed-rev");
}

function autoUpdateGuardPath() {
  return path.join(findDshHome(), "purge-ultra", "auto-update-guard.json");
}

/** @param {string} ref @param {string} [sha] */
function markAutoUpdateGuard(ref, sha = "") {
  atomicWriteSync(autoUpdateGuardPath(), `${JSON.stringify({
    ref: String(ref || ""),
    sha: String(sha || ""),
    at: new Date().toISOString(),
  }, null, 2)}\n`);
}

/** @param {unknown} value @returns {"stable" | "beta"} */
export function normalizeChannel(value) {
  /* trim 不能少：手改 channel.json 写成 "beta " / " BETA" 时，以前会静默回落到 stable，
     而且文件不被纠正，用户以为自己在测试通道上。 */
  return String(value || "").trim().toLowerCase() === "beta" ? "beta" : "stable";
}

/** @param {string | null | undefined} name @returns {boolean} */
function isBetaName(name) {
  return /(?:^|[-._])(beta|rc|pre|preview|test)(?:\d|$|[-._])/i.test(String(name || ""));
}

/** @param {VersionEntry | null | undefined} item @returns {boolean} */
function withdrawnVersion(item) {
  const text = [item?.version, item?.ref, item?.id].filter(Boolean).join(" ");
  return /(?:^|[\sv])1\.1\.11-beta/i.test(String(text).replace(/^v/i, " "));
}

/** @param {string} raw @returns {{core: number[], pre: string}} */
function splitVersion(raw) {
  const text = String(raw || "").trim().replace(/^v/i, "");
  const cut = text.split("-");
  const core = String(cut[0] || "").split(".").map((n) => parseInt(n, 10) || 0);
  return { core: [core[0] || 0, core[1] || 0, core[2] || 0], pre: cut.slice(1).join("-") };
}

/** @param {string} remote @param {string} local @returns {boolean} */
export function versionIsNewer(remote, local) {
  /* 统一走 lib/version.js：以前这里是字符串比较，beta.9 会被判成比 beta.10 新（N-06）。 */
  return cmpNewer(remote, local);
}

/** @param {VersionEntry[]} versions @returns {string} */
export function latestStableVersion(versions) {
  let best = "";
  for (const item of versions || []) {
    if (!item || item.channel === "beta") continue;
    const ver = String(item.version || "").replace(/^v/i, "");
    if (!/^\d+\.\d+\.\d+/.test(ver) || isBetaName(ver)) continue;
    if (!best || versionIsNewer(ver, best)) best = ver;
  }
  return best;
}

/** 测试通道只认 beta 分支头。旧的 beta/rc/pre 标签不列出。 */
/** @param {VersionEntry | null | undefined} item @param {string} [_stableVersion] @returns {boolean} */
export function hideListedVersion(item, _stableVersion = "") {
  if (!item || withdrawnVersion(item)) return true;
  if (item.ref === BETA_REF && item.channel === "beta") return false;
  return item.channel === "beta" || isBetaName(item.version) || isBetaName(item.ref) || isBetaName(item.id);
}

/** @returns {ChannelState} */
export function readChannelState() {
  const raw = readJson(channelStatePath()) || {};
  const stored = String(raw.channel || "").trim().toLowerCase();
  const pin = typeof raw.pin === "string" ? raw.pin.trim() : "";
  const channel = /** @type {"stable" | "beta"} */ (stored === "beta" ? "beta" : "stable");
  const state = {
    channel,
    pin: isBetaName(pin) || pin === BETA_REF ? "" : pin,
  };
  if ((stored === "beta") !== (channel === "beta") || state.pin !== pin) writeChannelState(state);
  return state;
}

/** @param {Partial<ChannelState>} next @returns {ChannelState} */
function writeChannelState(next) {
  const state = {
    channel: normalizeChannel(next?.channel),
    pin: typeof next?.pin === "string" ? next.pin.trim() : "",
  };
  atomicWriteSync(channelStatePath(), `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

/** @param {ChannelState} [state] */
export function channelPublic(state = readChannelState()) {
  const meta = CHANNELS[state.channel] || CHANNELS.stable;
  return {
    channel: meta.id,
    channelLabel: meta.label,
    pin: state.pin || "",
  };
}

/** @param {ChannelState} [state] @returns {string} */
function currentChannelRef(state = readChannelState()) {
  return (CHANNELS[state.channel] || CHANNELS.stable).ref;
}

/** @returns {VersionEntry[]} */
function readHistory() {
  const raw = readJson(historyPath());
  const rows = Array.isArray(raw) ? raw : [];
  return rows.filter((item) => item && !withdrawnVersion(item));
}

/** @param {VersionEntry} entry */
function pushHistory(entry) {
  const next = [entry, ...readHistory().filter((item) => item && item.ref !== entry.ref)].slice(0, 20);
  atomicWriteSync(historyPath(), `${JSON.stringify(next, null, 2)}\n`);
}

/** 直连 codeload，避免 github.com/archive → 302 在 Electron/部分 Node 下变成 http 302 / fetch failed。 */
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

/**
 * 已解析出 commit 时，下载与 profile spec 都钉到 commit；否则保留原始 ref。
 * @param {string} ref
 * @param {string} [sha]
 * @returns {string}
 */
export function resolvedSourceRef(ref, sha) {
  const resolved = String(sha || "").trim().toLowerCase();
  return COMMIT_SHA_RE.test(resolved) ? resolved : String(ref || "").trim();
}

/**
 * 浮动分支/标签必须先解析成 commit；解析不到就 fail-closed，不直接按浮动 ref 安装。
 * @param {string} ref
 * @param {string} [sha]
 * @returns {string}
 */
export function requireResolvedSourceRef(ref, sha) {
  const sourceRef = resolvedSourceRef(ref, sha);
  if (!COMMIT_SHA_RE.test(String(ref || "").trim()) && !COMMIT_SHA_RE.test(sourceRef)) {
    throw new Error("无法解析远端 commit；为避免按浮动分支或标签安装，更新已中止。");
  }
  return sourceRef;
}

/** @param {string} ref @returns {string} */
function archiveZipUrl(ref) {
  const value = String(ref || STABLE_REF);
  if (COMMIT_SHA_RE.test(value)) return `https://codeload.github.com/${REPO}/zip/${value}`;
  if (/^v?\d/.test(value)) return `https://codeload.github.com/${REPO}/zip/refs/tags/${encodeURIComponent(value)}`;
  return `https://codeload.github.com/${REPO}/zip/refs/heads/${encodeURIComponent(value)}`;
}

/** @param {string} ref @returns {string} */
function archiveTarballUrl(ref) {
  const value = String(ref || STABLE_REF);
  if (/^[0-9a-f]{40}$/i.test(value)) return `https://codeload.github.com/${REPO}/tar.gz/${value}`;
  if (/^v?\d/.test(value)) return `https://codeload.github.com/${REPO}/tar.gz/refs/tags/${encodeURIComponent(value)}`;
  return `https://codeload.github.com/${REPO}/tar.gz/refs/heads/${encodeURIComponent(value)}`;
}

function readStamp() {
  try {
    return fs.readFileSync(stampPath(), "utf8").trim();
  } catch {
    return "";
  }
}

/** @param {string} value */
function writeStamp(value) {
  if (!value) return;
  atomicWriteSync(stampPath(), `${value}\n`);
}

/** @param {string} a @param {string} b @returns {boolean} */
function sameRev(a, b) {
  if (!a || !b) return false;
  return a === b || a.startsWith(b) || b.startsWith(a);
}

/** @param {string} dir @returns {string} */
export function realPath(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** @param {string} fp @returns {Record<string, unknown> | null} */
function readJson(fp) {
  try {
    /* 第 6 轮 A4：与 install/uninstall 统一去 BOM，否则带 BOM 的 profile/配置
       会被判成"读不到"，更新链路静默跳过。 */
    return /** @type {Record<string,unknown>} */ (JSON.parse(String(fs.readFileSync(fp, "utf8")).replace(/^\uFEFF/, "")));
  } catch {
    return null;
  }
}

/** @param {string} dir @returns {boolean} */
function isGitCheckout(dir) {
  return fs.existsSync(path.join(dir, ".git"));
}

/** @param {string} dir @returns {boolean} */
function canGit(dir) {
  if (!isGitCheckout(dir)) return false;
  try {
    execFileSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], HIDDEN);
    return true;
  } catch {
    return false;
  }
}

function gitOk() {
  return canGit(PLUGIN_ROOT);
}

/** @param {string} dir @returns {string} */
function gitHead(dir) {
  try {
    return /** @type {string} */ (execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], HIDDEN)).trim();
  } catch {
    return "";
  }
}

/** @param {string} spec @returns {boolean} */
export function isLinkSpec(spec) {
  const s = String(spec || "");
  return /^(link|file):/i.test(s) || s === "." || /^\.\.?(?:[/\\]|$)/.test(s);
}

/** @param {string} profileDir @param {string} spec @returns {string} */
export function resolveLinkDir(profileDir, spec) {
  const raw = String(spec).replace(/^(link|file):/i, "");
  return path.resolve(profileDir, raw);
}

/** @returns {{name: string, dir: string, spec: string}[]} */
export function findPurgeProfiles() {
  const root = path.join(findDshHome(), "profiles");
  if (!fs.existsSync(root)) return [];
  /** @type {string[]} */
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  /** @type {{name: string, dir: string, spec: string}[]} */
  const out = [];
  for (const name of names) {
    const dir = path.join(root, name);
    const pkg = /** @type {PackageData|null} */ (readJson(path.join(dir, "package.json")));
    const spec = pkg?.dependencies?.["dsh-purge-ultra"] || pkg?.devDependencies?.["dsh-purge-ultra"];
    if (!spec) continue;
    out.push({ name, dir, spec: String(spec) });
  }
  return out;
}

/** @param {string} profileDir @returns {string} */
export function profilePluginDir(profileDir) {
  const nm = path.join(profileDir, "node_modules", "dsh-purge-ultra");
  return fs.existsSync(nm) ? realPath(nm) : "";
}

/** 把 profile 里的安装地址改成 codeload。github.com/archive 会 302，pnpm 的 fetch 接着失败。 */
/** @param {string} profileDir @param {string} ref */
function pinInstalledSpec(profileDir, ref) {
  if (!profileDir) return;
  const url = archiveTarballUrl(ref);
  const pkgPath = path.join(profileDir, "package.json");
  const pkg = /** @type {PackageData|null} */ (readJson(pkgPath));
  if (pkg) {
    let changed = false;
    for (const key of /** @type {Array<"dependencies"|"devDependencies"|"optionalDependencies">} */ (["dependencies", "devDependencies", "optionalDependencies"])) {
      if (pkg[key] && Object.prototype.hasOwnProperty.call(pkg[key], "dsh-purge-ultra") && pkg[key]["dsh-purge-ultra"] !== url) {
        pkg[key]["dsh-purge-ultra"] = url;
        changed = true;
      }
    }
    if (changed) atomicWriteSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  }
  // 这里曾经用正则把 pnpm-lock.yaml 里 importer 的 specifier/version 两行换成新地址，
  // 却没有写 packages:/snapshots: 条目。锁文件于是自相矛盾，pnpm 在任何命令之前校验
  // 锁文件就失败：
  //   ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY / Broken lockfile: no entry for 'purge-ultra@…'
  // dsh 又给子进程带 CI=1（frozen-lockfile 默认开），于是 profile 里连紧随其后、
  // 本来能修好它的 pnpm add --force 都起不来 —— 整个 profile 从此不可安装。
  // 这个手改并不需要：pin 完 package.json 后，pnpm 自己会在 add --force 时按新地址
  // 重新解析，把 importer / packages / snapshots 一次写一致。锁文件只能由解析出这些
  // 字段的解析器来写。
}

/** @returns {UpdateJob[]} */
function planUpdates() {
  const profiles = findPurgeProfiles();
  /** @type {UpdateJob[]} */
  const jobs = [];
  const seen = new Set();
  /** @param {string} dir @returns {boolean} */
  const remember = (dir) => {
    const key = realPath(dir).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };

  for (const p of profiles) {
    if (isLinkSpec(p.spec)) {
      const dir = resolveLinkDir(p.dir, p.spec);
      if (!remember(dir)) continue;
      jobs.push(canGit(dir) ? { kind: "git", dir, profile: p.name } : { kind: "zip", dir, profile: p.name });
      continue;
    }
    const dir = profilePluginDir(p.dir) || PLUGIN_ROOT;
    jobs.push({ kind: "dsh", profile: p.name, spec: p.spec, dir, profileDir: p.dir });
    remember(dir);
  }

  if (!jobs.length) {
    jobs.push(canGit(PLUGIN_ROOT) ? { kind: "git", dir: PLUGIN_ROOT } : { kind: "zip", dir: PLUGIN_ROOT });
    return jobs;
  }
  if (remember(PLUGIN_ROOT)) {
    jobs.push(canGit(PLUGIN_ROOT) ? { kind: "git", dir: PLUGIN_ROOT } : { kind: "zip", dir: PLUGIN_ROOT });
  }
  return jobs;
}

function detectVia() {
  if (gitOk()) {
    const extra = findPurgeProfiles().some((p) => !isLinkSpec(p.spec));
    return extra ? "mixed" : "git";
  }
  if (findPurgeProfiles().some((p) => !isLinkSpec(p.spec))) return "dsh";
  if (findPurgeProfiles().length) return "dsh";
  return "zip";
}

/** @param {unknown} e @returns {boolean} */
function isAbortError(e) {
  const err = /** @type {{message?: unknown, name?: unknown} | null | undefined} */ (e);
  const msg = String((err && err.message) || e || "");
  return (err && (err.name === "AbortError" || err.name === "TimeoutError")) || /aborted|abort|超时/i.test(msg);
}

/* ── 更新链路代理（P0）──────────────────────────────────────
   自己实现，不依赖第三方包：
   - HTTP/HTTPS 代理 http://[user:pass@]host:port：对目标走 CONNECT 隧道
   - SOCKS5 代理 socks5://[user:pass@]host:port：手写 RFC1928 握手，
     用户名密码走 RFC1929
   本插件更新目标都是 https，隧道建立后再交给 TLS 层包裹，证书校验保持默认。
   边界：http 目标经 http 代理也统一走 CONNECT（现代代理均支持），不做明文绝对路径转发。 */

const PROXY_ENV_ORDER = [
  "HTTPS_PROXY", "https_proxy",
  "ALL_PROXY", "all_proxy",
  "HTTP_PROXY", "http_proxy",
];

/** @param {string | undefined} raw @returns {ProxyConfig | null} */
function parseProxy(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  let u;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  const proto = u.protocol.replace(/:$/, "").toLowerCase();
  const isSocks = proto === "socks5" || proto === "socks5h" || proto === "socks" || proto === "socksh";
  const isHttpProxy = proto === "http" || proto === "https";
  if (!isSocks && !isHttpProxy) return null;
  return {
    kind: isSocks ? "socks5" : "http",
    host: u.hostname,
    port: Number(u.port) || (isSocks ? 1080 : 8080),
    username: u.username ? decodeURIComponent(u.username) : "",
    password: u.password ? decodeURIComponent(u.password) : "",
  };
}

export function proxyFromEnv() {
  for (const name of PROXY_ENV_ORDER) {
    const parsed = parseProxy(process.env[name]);
    if (parsed) return parsed;
  }
  return null;
}

/** @param {string} hostname @returns {boolean} */
function noProxyMatches(hostname) {
  const raw = process.env.NO_PROXY || process.env.no_proxy;
  if (!raw) return false;
  const host = String(hostname || "").toLowerCase();
  if (!host) return false;
  /** @param {string} entry @returns {string} */
  const hostOfEntry = (entry) => {
    /* NO_PROXY 允许 host:port / [v6]:port（curl/requests 通用），以前整串比对，
       带端口的条目永远不命中，本机/内网目标被强推给代理。 */
    const m = /^\[([^\]]+)\](?::\d+)?$/.exec(entry);
    if (m) return m[1];
    if ((entry.match(/:/g) || []).length > 1) return entry; /* 裸 IPv6，不剥端口 */
    return entry.replace(/:\d+$/, "");
  };
  return raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean).some((rawEntry) => {
    if (rawEntry === "*") return true;
    const entry = hostOfEntry(rawEntry);
    if (!entry) return false;
    return host === entry || host.endsWith(entry.startsWith(".") ? entry : "." + entry);
  });
}

/* 安全标签：只暴露协议/主机/端口，绝不带账号密码，用于 doctor 与报错。 */
/** @param {ProxyConfig | null} proxy @returns {string} */
export function safeProxyLabel(proxy) {
  if (!proxy) return "直连";
  const scheme = proxy.kind === "socks5" ? "socks5" : "http";
  return `${scheme}://${proxy.host}:${proxy.port}`;
}

export function describeUpdateChannel() {
  const proxy = proxyFromEnv();
  if (!proxy) return "直连（未检测到 HTTPS_PROXY/ALL_PROXY/HTTP_PROXY）";
  return `${safeProxyLabel(proxy)}（来自环境变量）`;
}

/* 代理协议读取器：自己持有 leftover 缓冲，按字节数或分隔符读取。
   不依赖 socket.unshift —— flowing 模式下 unshift 回去的数据不会重新触发 data 事件，会静默丢字节。 */
class ProxyReader {
  /** @param {import("node:net").Socket} socket */
  constructor(socket) {
    this.socket = socket;
    this.leftover = Buffer.alloc(0);
    /** @type {ProxyWaiter[]} */
    this.waiters = [];
    /** @type {Error | null} */
    this.error = null;
    this.ended = false;
    /** @type {(chunk: Buffer) => void} */
    this._onData = (c) => this._push(c);
    /** @type {(error: Error) => void} */
    this._onError = (e) => this._fail(e);
    this._onEnd = () => { this.ended = true; this._pump(); };
    socket.on("data", this._onData);
    socket.on("error", this._onError);
    socket.on("end", this._onEnd);
  }
  /* 握手完成后把读取器从 socket 上摘除，让 socket 干净地交给 TLS，不再和它抢数据。 */
  detach() {
    this.socket.removeListener("data", this._onData);
    this.socket.removeListener("error", this._onError);
    this.socket.removeListener("end", this._onEnd);
  }
  /** @param {Buffer} chunk */
  _push(chunk) {
    this.leftover = Buffer.concat([this.leftover, chunk]);
    this._pump();
  }
  /** @param {Error} e */
  _fail(e) {
    this.error = e;
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) w.reject(e);
  }
  _pump() {
    while (this.waiters.length) {
      const w = this.waiters[0];
      if (w.type === "exact") {
        if (this.leftover.length < w.n) break;
        this.waiters.shift();
        w.resolve(this.leftover.subarray(0, w.n));
        this.leftover = this.leftover.subarray(w.n);
      } else {
        const idx = this.leftover.indexOf(w.sep);
        if (idx >= 0) {
          this.waiters.shift();
          w.resolve(this.leftover.subarray(0, idx));
          this.leftover = this.leftover.subarray(idx + w.sep.length);
        } else if (this.ended) {
          this._fail(new Error(w.endedMsg || "代理在读取时提前关闭连接"));
        } else break;
      }
    }
  }
  /* 精确读 n 字节；数据不足时排队，后续数据到达自动续上。 */
  /** @param {number} n @returns {Promise<Buffer>} */
  read(n) {
    return new Promise((resolve, reject) => {
      if (this.error) { reject(this.error); return; }
      this.waiters.push({ type: "exact", n, resolve, reject });
      this._pump();
    });
  }
  /* 读到 sep 为止，返回不含 sep 的片段；sep 之前的内容被消费，剩余留在缓冲。 */
  /** @param {Buffer} sep @param {string} endedMsg @returns {Promise<Buffer>} */
  readUntil(sep, endedMsg) {
    return new Promise((resolve, reject) => {
      if (this.error) { reject(this.error); return; }
      this.waiters.push({ type: "until", sep, endedMsg, resolve, reject });
      this._pump();
    });
  }
}

/** @param {number} code @returns {string} */
function socksRepText(code) {
  /** @type {Record<number, string>} */
  const map = {
    1: "常规失败", 2: "规则不允许", 3: "网络不可达", 4: "主机不可达",
    5: "连接被拒绝", 6: "TTL 过期", 7: "命令不支持", 8: "地址类型不支持",
  };
  return map[code] ? "，" + map[code] : "";
}

/** @param {string} host @returns {Buffer} */
function ipv6ToBytes(host) {
  let groups = host.split(":");
  const idx = groups.indexOf("");
  if (idx >= 0) {
    const left = groups.slice(0, idx);
    const right = groups.slice(idx + 1).filter((g) => g !== "");
    const missing = 8 - left.length - right.length;
    groups = [...left, ...Array(missing).fill("0"), ...right];
  }
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g || "0", 16), i * 2));
  return out;
}

/* 在已连接到 SOCKS5 服务器的 socket 上完成握手，成功后即可当到目标的明文隧道用。 */
/** @param {ProxyReader} reader @param {string} targetHost @param {number} targetPort @param {ProxyConfig} proxy @returns {Promise<void>} */
function socks5Handshake(reader, targetHost, targetPort, proxy) {
  const socket = reader.socket;
  return (async () => {
    const hasUser = proxy.username.length > 0;
    socket.write(hasUser ? Buffer.from([0x05, 0x01, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    const sel = await reader.read(2);
    if (sel[0] !== 0x05) throw new Error("SOCKS5：返回版本不是 0x05");
    if (sel[1] === 0x02) {
      if (!hasUser) throw new Error("SOCKS5：代理要求用户名密码，但未提供");
      const u = Buffer.from(proxy.username, "utf8");
      const p = Buffer.from(proxy.password, "utf8");
      if (u.length > 255 || p.length > 255) throw new Error("SOCKS5：用户名或密码过长");
      socket.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
      const ar = await reader.read(2);
      if (ar[0] !== 0x01 || ar[1] !== 0x00) throw new Error("SOCKS5：用户名密码认证失败");
    } else if (sel[1] !== 0x00) {
      throw new Error("SOCKS5：代理拒绝了所有认证方式");
    }

    let atyp;
    let addr;
    if (net.isIPv4(targetHost)) {
      atyp = 0x01;
      addr = Buffer.from(targetHost.split(".").map(Number));
    } else if (net.isIPv6(targetHost)) {
      atyp = 0x04;
      addr = ipv6ToBytes(targetHost);
    } else {
      const hostBuf = Buffer.from(targetHost, "utf8");
      if (hostBuf.length > 255) throw new Error("SOCKS5：域名过长");
      atyp = 0x03;
      addr = Buffer.concat([Buffer.from([hostBuf.length]), hostBuf]);
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), addr, portBuf]));

    const head = await reader.read(4);
    if (head[0] !== 0x05) throw new Error("SOCKS5：响应版本错误");
    if (head[1] !== 0x00) throw new Error("SOCKS5：连接被拒绝（代码 " + head[1] + "）" + socksRepText(head[1]));
    let skip = 0;
    if (head[3] === 0x01) skip = 4;
    else if (head[3] === 0x04) skip = 16;
    else if (head[3] === 0x03) skip = (await reader.read(1))[0];
    else throw new Error("SOCKS5：响应地址类型未知");
    if (skip) await reader.read(skip);
    await reader.read(2);
  })();
}

/* 在已连接到 HTTP 代理的 socket 上发 CONNECT 建立隧道。 */
/** @param {ProxyReader} reader @param {string} targetHost @param {number} targetPort @param {ProxyConfig} proxy @returns {Promise<void>} */
function httpConnectHandshake(reader, targetHost, targetPort, proxy) {
  const socket = reader.socket;
  return (async () => {
    let head = `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n`;
    if (proxy.username) {
      const token = Buffer.from(`${proxy.username}:${proxy.password}`, "utf8").toString("base64");
      head += `Proxy-Authorization: Basic ${token}\r\n`;
    }
    head += "Proxy-Connection: keep-alive\r\n\r\n";
    socket.write(head);
    const resHeadBuf = await reader.readUntil(Buffer.from("\r\n\r\n"), "HTTP 代理：在响应头前关闭连接");
    const line = resHeadBuf.toString("utf8").split("\r\n")[0] || "";
    const m = line.match(/HTTP\/1\.[01]\s+(\d{3})/);
    if (!m) throw new Error("HTTP 代理：CONNECT 响应无法解析");
    if (m[1] !== "200") throw new Error(`HTTP 代理：CONNECT 返回 ${m[1]}`);
  })();
}

/* 连到代理并完成握手，返回一条到目标的明文 socket；带超时与失败清理。 */
/** @param {string} targetHost @param {number} targetPort @param {ProxyConfig} proxy @param {number} handshakeMs @returns {Promise<import("node:net").Socket>} */
function openTunnel(targetHost, targetPort, proxy, handshakeMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    /** @type {NodeJS.Timeout | null} */
    let timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("代理连接/握手超时"));
    }, handshakeMs);
    if (typeof timer.unref === "function") timer.unref();
    /** @param {Error | null} err */
    const finish = (err) => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (err) { socket.destroy(); reject(err); } else resolve(socket);
    };
    socket.once("error", (e) => finish(e));
    socket.once("connect", () => {
      const reader = new ProxyReader(socket);
      const work = proxy.kind === "socks5"
        ? socks5Handshake(reader, targetHost, targetPort, proxy)
        : httpConnectHandshake(reader, targetHost, targetPort, proxy);
      work.then(() => { reader.detach(); finish(null); }).catch((e) => finish(e));
    });
  });
}

/* 给 http(s).request 用的 createConnection：决定直连还是走代理，https 再包 TLS。 */
/** @param {URL} parsed @param {number} targetPort @param {ProxyConfig | null} proxy @param {number} handshakeMs */
function buildCreateConnection(parsed, targetPort, proxy, handshakeMs) {
  const isHttps = parsed.protocol === "https:";
  /** @param {import("node:http").ClientRequestArgs} options @param {(err: Error | null, socket?: import("node:stream").Duplex) => void} cb */
  return (options, cb) => {
    (async () => {
      /** @type {import("node:net").Socket} */
      let raw;
      if (proxy && !noProxyMatches(parsed.hostname)) {
        raw = await openTunnel(parsed.hostname, targetPort, proxy, handshakeMs);
      } else {
        raw = net.connect({ host: parsed.hostname, port: targetPort });
        await new Promise((res, rej) => {
          raw.once("connect", res);
          raw.once("error", rej);
        });
      }
      if (!isHttps) {
        cb(null, raw);
        return;
      }
      const secure = tls.connect({ socket: raw, servername: parsed.hostname });
      await new Promise((res, rej) => {
        secure.once("secureConnect", res);
        secure.once("error", rej);
      });
      cb(null, secure);
    })().catch((e) => cb(e));
  };
}

/** @param {string} url @returns {string} */
function rewriteDownloadUrl(url) {
  const value = String(url || "");
  let match = value.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/archive\/refs\/(tags|heads)\/(.+)\.(zip|tar\.gz)$/i);
  if (match) {
    const kind = match[4].toLowerCase() === "zip" ? "zip" : "tar.gz";
    return `https://codeload.github.com/${match[1]}/${kind}/refs/${match[2]}/${decodeURIComponent(match[3])}`;
  }
  match = value.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/archive\/([0-9a-f]{7,40})\.(zip|tar\.gz)$/i);
  if (match) {
    const kind = match[3].toLowerCase() === "zip" ? "zip" : "tar.gz";
    return `https://codeload.github.com/${match[1]}/${kind}/${match[2]}`;
  }
  return "";
}

/** @param {string} url @param {number} ms @param {Record<string, string>} headers @param {number} [redirectsLeft] @param {ProxyConfig | null} [proxy] @returns {Promise<{status: number, body: Buffer}>} */
export function requestBuffer(url, ms, headers, redirectsLeft = 5, proxy = proxyFromEnv()) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (e) {
      reject(e);
      return;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      reject(new Error(`update: unsupported protocol ${parsed.protocol}`));
      return;
    }
    const lib = parsed.protocol === "http:" ? http : https;
    const targetPort = Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80);
    /* 必须用自定义 Agent 并重写 createConnection：直接在 options 里给 createConnection
       且 agent:false 时，node 会另起默认 Agent，不调用我们的函数（代理会被静默绕过）。 */
    const agent = new lib.Agent({ keepAlive: false });
    agent.createConnection = /** @type {typeof agent.createConnection} */ (buildCreateConnection(parsed, targetPort, proxy, Math.min(ms, 15000)));
    const req = lib.request(parsed, {
      method: "GET",
      headers: { "user-agent": "purge-ultra-update", accept: "*/*", ...headers },
      agent,
    }, (res) => {
      const status = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        res.resume();
        if (redirectsLeft <= 0) {
          reject(new Error("http redirect loop"));
          return;
        }
        const loc = Array.isArray(res.headers.location) ? res.headers.location[0] : res.headers.location;
        /* new URL 必须包在 try 里：Location 头是服务端给的，非法值（空格、坏编码、
           相对到无法解析）会抛 TypeError，而这里在 response 回调里，
           以前就是未捕获异常直接打死宿主进程。 */
        let candidate;
        try {
          candidate = loc ? new URL(loc, url).href : rewriteDownloadUrl(url);
        } catch {
          reject(new Error(`http ${status}: bad location ${String(loc || "").slice(0, 80)}`));
          return;
        }
        if (!candidate || candidate === url) {
          reject(new Error(`http ${status}`));
          return;
        }
        let nextUrl;
        try {
          nextUrl = new URL(candidate);
        } catch (e) {
          reject(e);
          return;
        }
        if (nextUrl.protocol !== "https:") {
          reject(new Error(`update: redirect rejected (non-https: ${nextUrl.protocol})`));
          return;
        }
        if (!UPDATE_REDIRECT_ALLOWED_HOSTS.has(nextUrl.hostname)) {
          reject(new Error(`update: redirect rejected (host not allowed: ${nextUrl.hostname})`));
          return;
        }
        requestBuffer(nextUrl.href, ms, headers, redirectsLeft - 1, proxy).then(resolve, reject);
        return;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        const rewritten = rewriteDownloadUrl(url);
        if (rewritten && rewritten !== url && redirectsLeft > 0) {
          requestBuffer(rewritten, ms, headers, redirectsLeft - 1, proxy).then(resolve, reject);
          return;
        }
        reject(new Error(`http ${status}`));
        return;
      }
      /** @type {Buffer[]} */
    /** @type {Buffer[]} */
    const chunks = [];
      let received = 0;
      let aborted = false;
      res.on("data", (chunk) => {
        if (aborted) return;
        received += chunk.length;
        if (received > MAX_UPDATE_BYTES) {
          aborted = true;
          req.destroy(new Error(`update: response exceeds ${MAX_UPDATE_BYTES} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        if (!aborted) {
          /* 成功收完必须清掉外层硬计时器：
             否则慢速但健康的下载会在 ms+5000 到点被 req.destroy 掐断，
             报的还是"连接阶段超时"，把真实的慢速下载误判成连不上。 */
          settled = true;
          clearTimeout(hardTimer);
          resolve({ status, body: Buffer.concat(chunks) });
        }
      });
      res.on("error", (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        reject(e);
      });
    });
    /* settled / hardTimer 需要在 res 回调里引用，先声明。 */
    /* req.setTimeout 只在 socket 分配之后才计时：DNS 解析与 TCP 握手阶段不受它约束。
       断网、或代理退出但系统 DNS 仍指向它时，这里会挂到 OS 级超时，
       checkUpdate 永不 resolve，面板一直转圈且没有报错。
       外层补一道硬计时（略大于 socket 超时，避免抢在正常超时前面）。 */
    let settled = false;
    const hardTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { req.destroy(new Error("GitHub 超时（连接阶段）")); } catch { /* ignore */ }
      reject(new Error("GitHub 超时（连接阶段）"));
    }, ms + 5000);
    if (typeof hardTimer.unref === "function") hardTimer.unref();
    req.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      reject(e);
    });
    req.setTimeout(ms, () => {
      if (settled) return;
      clearTimeout(hardTimer);
      /* 不能先置 settled 再 destroy：destroy 触发的 error 事件会被
         "if (settled) return" 挡掉，reject 一次都不执行，promise 永久悬着。
         先 destroy 让 error handler 收尾，没触发再自己 reject。 */
      try { req.destroy(new Error("GitHub 超时")); } catch { /* ignore */ }
      if (!settled) { settled = true; reject(new Error("GitHub 超时")); }
    });
    /* 底层连接关闭后释放自定义 Agent，避免 socket 句柄泄漏。 */
    req.on("close", () => { try { agent.destroy(); } catch { /* ignore */ } });
    req.end();
  });
}

/** @param {string} url @param {number} [ms] @param {Record<string, string>} [headers] @param {ProxyConfig | null} [proxy] */
export async function fetchRes(url, ms = 20000, headers = {}, proxy = proxyFromEnv()) {
  const started = rewriteDownloadUrl(url) || url;
  const channel = safeProxyLabel(proxy);
  try {
    const result = await requestBuffer(started, ms, headers, 5, proxy);
    return {
      ok: true,
      status: result.status,
      async text() {
        return result.body.toString("utf8");
      },
      async arrayBuffer() {
        return result.body.buffer.slice(
          result.body.byteOffset,
          result.body.byteOffset + result.body.byteLength,
        );
      },
    };
  } catch (e) {
    if (isAbortError(e)) throw new Error(`更新失败（${channel}）：已中止`);
    const raw = String((e && (/** @type {Error} */ (e)).message) || e);
    const reason = /超时/.test(raw) ? "连接超时" : raw;
    throw new Error(`更新失败（${channel}）：${reason}`);
  }
}

/** @param {string} url @param {number} [ms] @param {Record<string, string>} [headers] @param {ProxyConfig | null} [proxy] @returns {Promise<string>} */
async function fetchText(url, ms = 20000, headers = {}, proxy = proxyFromEnv()) {
  return (await fetchRes(url, ms, headers, proxy)).text();
}

/** @param {string} url @param {number} [ms] @param {Record<string, string>} [headers] @param {ProxyConfig | null} [proxy] @returns {Promise<unknown>} */
async function fetchJson(url, ms = 20000, headers = {}, proxy = proxyFromEnv()) {
  return JSON.parse(await fetchText(url, ms, headers, proxy));
}

/** @param {string} text @returns {string} */
function versionFromPackageText(text) {
  const pkg = JSON.parse(text);
  return pkg && pkg.version ? String(pkg.version) : "";
}

// 远端 package.json 版本号查询:5 分钟 memo,频繁刷新面板时不重复打 raw.github / jsdelivr。
const _remotePkgVerCache = new Map();
const REMOTE_PKG_VER_TTL = 300_000;
async function remotePackageVersion(sha = "", fallbackRef = STABLE_REF) {
  const ref = sha || fallbackRef;
  const key = sha || `ref:${ref}`;
  const now = Date.now();
  const hit = _remotePkgVerCache.get(key);
  if (hit && now - hit.at < REMOTE_PKG_VER_TTL) return hit.value;
  const urls = [
    sha ? `https://cdn.jsdelivr.net/gh/${REPO}@${sha}/package.json` : "",
    `https://raw.githubusercontent.com/${REPO}/${ref}/package.json`,
    `https://cdn.jsdelivr.net/gh/${REPO}@${ref}/package.json`,
    `https://api.github.com/repos/${REPO}/contents/package.json?ref=${encodeURIComponent(ref)}`,
  ].filter(Boolean);
  for (const url of urls) {
    try {
      if (url.includes("api.github.com/repos/")) {
        const data = await fetchJson(url, 20000, { accept: "application/vnd.github.raw" });
        let ver = "";
        if (typeof data === "string") ver = versionFromPackageText(data);
        else if (data && /** @type {Record<string,unknown>} */ (data).version) ver = String(/** @type {Record<string,unknown>} */ (data).version);
        else if (data && /** @type {Record<string,unknown>} */ (data).content && /** @type {Record<string,unknown>} */ (data).encoding === "base64") {
          ver = versionFromPackageText(Buffer.from(/** @type {string} */ (/** @type {Record<string,unknown>} */ (data).content).replace(/\s/g, ""), "base64").toString("utf8"));
        }
        if (ver) { _remotePkgVerCache.set(key, { value: ver, at: now }); return ver; }
        continue;
      }
      const ver = versionFromPackageText(await fetchText(url));
      if (ver) { _remotePkgVerCache.set(key, { value: ver, at: now }); return ver; }
    } catch {
      // 换下一个源。
    }
  }
  // 失败也记短缓存 30 秒,避免反复打空请求。
  _remotePkgVerCache.set(key, { value: "", at: now - (REMOTE_PKG_VER_TTL - 30_000) });
  return "";
}

async function remoteHeadSha(ref = STABLE_REF) {
  const target = encodeURIComponent(ref || STABLE_REF);
  const fromApi = fetchJson(`https://api.github.com/repos/${REPO}/commits/${target}`)
    .then((data) => (/** @type {{sha?:unknown}} */ (data)?.sha ? String((/** @type {{sha?:unknown}} */ (data)).sha) : ""))
    .catch(() => "");
  const fromAtom = fetchText(`https://github.com/${REPO}/commits/${ref}.atom`)
    .then((atom) => {
      const hit = atom.match(/<id>tag:github\.com,2008:Grit::Commit\/([0-9a-f]{40})<\/id>/);
      return hit ? hit[1] : "";
    })
    .catch(() => "");
  const [apiSha, atomSha] = await Promise.all([fromApi, fromAtom]);
  return apiSha || atomSha || "";
}

/** @param {string | null | undefined} version @param {string | null | undefined} channel @param {string} [sha] @returns {string} */
function versionLabel(version, channel, sha = "") {
  const ver = String(version || "").replace(/^v/, "") || (sha ? String(sha).slice(0, 7) : "");
  const mark = channel === "beta" ? "测试" : "正式";
  return ver ? `${ver}（${mark}）` : mark;
}

/** @param {VersionEntry | null | undefined} item @param {Set<string>} seen @returns {VersionEntry | null} */
function rememberVersion(item, seen) {
  if (!item || !item.ref) return null;
  const key = `${item.sha || ""}|${item.ref}`.toLowerCase();
  if (seen.has(key)) return null;
  seen.add(key);
  return item;
}

const UPDATE_REF_RE = /^(?:v?\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?|master|main|beta|[0-9a-f]{7,40})$/i;

/** @param {string} ref @returns {string} */
export function safeUpdateRef(ref) {
  const target = String(ref || "").trim();
  if (!target) return "";
  if (!UPDATE_REF_RE.test(target)) return "";
  return target;
}

/** @param {VersionEntry[]} versions @param {ChannelState} state @param {string} localVer @param {string} localSha @returns {VersionEntry[]} */
export function markCurrent(versions, state, localVer, localSha) {
  const pin = String(state?.pin || "");
  const rows = versions || [];
  const ver = String(localVer || "").replace(/^v/i, "");
  const channel = state?.channel || "stable";
  /** @param {VersionEntry} item */
  const sameVersion = (item) => ver && String(item?.version || "").replace(/^v/i, "") === ver && item.channel === channel;
  /** @param {VersionEntry} item */
  const sameSha = (item) => Boolean(localSha && item?.sha && sameRev(localSha, /** @type {string} */ (item.sha)));
  let chosen = null;
  if (pin) {
    chosen = rows.find((item) => item.ref === pin) || null;
  } else {
    const pool = rows.filter(sameVersion);
    // 安装记录里的旧提交号不能把较低版本标成当前。只认和正在跑的 package.json 相同的版本。
    chosen = pool.find((item) => sameSha(item) && (item.latest || item.ref === STABLE_REF || item.kind === "head"))
      || pool.find((item) => item.latest || item.ref === STABLE_REF || item.kind === "head")
      || pool.find((item) => sameSha(item))
      || pool[0]
      || null;
  }
  return rows.map((item) => ({
    ...item,
    shaShort: item.shaShort || (item.sha ? String(item.sha).slice(0, 7) : ""),
    current: Boolean(chosen && item === chosen),
  }));
}

/** @returns {Promise<VersionEntry[]>} */
async function listGithubTags() {
  try {
    const rows = await fetchJson(`https://api.github.com/repos/${REPO}/tags?per_page=50`);
    if (!Array.isArray(rows)) return [];
    return /** @type {VersionEntry[]} */ (rows.map((/** @type {Record<string,unknown>} */ row) => {
      const name = String(row?.name || "").trim();
      if (!name || !/^v?\d+\.\d+/.test(name)) return null;
      const sha = /** @type {{sha?:unknown}|undefined} */ (row?.commit)?.sha ? String((/** @type {{sha?:unknown}} */ (/** @type {{sha?:unknown}|undefined} */ (row?.commit))).sha) : "";
      const channel = isBetaName(name) ? "beta" : "stable";
      return {
        id: name,
        ref: name,
        sha,
        version: name.replace(/^v/, ""),
        channel,
        label: versionLabel(name, channel, sha),
        kind: "tag",
      };
    }).filter(Boolean));
  } catch {
    return [];
  }
}

/** @param {VersionEntry[]} versions @param {ChannelState} state @param {string} localVer @param {string} localSha @returns {VersionEntry[]} */
function ensureRunningVersion(versions, state, localVer, localSha) {
  const ver = String(localVer || "").replace(/^v/i, "");
  if (!ver || isBetaName(ver) || state?.channel === "beta") return versions;
  if ((versions || []).some((item) => item.channel === "stable" && String(item.version || "").replace(/^v/i, "") === ver)) {
    return versions;
  }
  /* 第 4 轮 P2：默认分支已改 main，不能再造 ref:"master" 的伪行（指向不存在的分支）。
     本地伪行统一用 local-<ver>，它不指向真实分支、也会被 safeUpdateRef 拒绝。 */
  const ref = `local-${ver}`;
  return [{
    id: ref,
    ref,
    sha: localSha || "",
    version: ver,
    channel: "stable",
    label: versionLabel(ver, "stable", localSha),
    kind: "local",
    latest: !(versions || []).some((item) => item.channel === "stable" && item.latest),
  }, ...(versions || [])];
}

/** @returns {Promise<ListedVersions>} */
async function listRemoteVersions() {
  const state = readChannelState();
  const seen = new Set();
  /** @type {VersionEntry[]} */
  const out = [];
  /** @param {VersionEntry} item */
  const add = (item) => {
    const next = rememberVersion(item, seen);
    if (next) out.push(next);
  };

  const [stableSha, betaSha, tags] = await Promise.all([
    remoteHeadSha(STABLE_REF),
    remoteHeadSha(BETA_REF),
    listGithubTags(),
  ]);

  if (stableSha) {
    const version = await remotePackageVersion(stableSha, STABLE_REF).catch(() => "");
    add({
      id: STABLE_REF,
      ref: STABLE_REF,
      sha: stableSha,
      version: version || "",
      channel: "stable",
      label: `${versionLabel(version, "stable", stableSha)} · 最新`,
      kind: "head",
      latest: true,
    });
  }
  if (betaSha) {
    const version = await remotePackageVersion(betaSha, BETA_REF).catch(() => "");
    add({
      id: BETA_REF,
      ref: BETA_REF,
      sha: betaSha,
      version: version || "",
      channel: "beta",
      label: `${versionLabel(version, "beta", betaSha)} · 最新`,
      kind: "head",
      latest: true,
    });
  }
  for (const tag of tags) {
    if (!withdrawnVersion(tag)) add(tag);
  }
  for (const item of readHistory()) {
    if (!item || !item.ref || withdrawnVersion(item)) continue;
    add({
      ...item,
      label: item.label || versionLabel(item.version, item.channel, item.sha || ""),
      kind: item.kind || "history",
    });
  }

  const localVer = localVersion();
  const localSha = (gitOk() ? gitHead(PLUGIN_ROOT) : "") || readStamp();
  const withLocal = ensureRunningVersion(out, state, localVer, localSha);
  const ceiling = latestStableVersion(/** @type {VersionEntry[]} */ ([
    ...withLocal,
    localVer && !isBetaName(localVer) ? { channel: "stable", version: localVer } : null,
  ].filter(Boolean)));
  const visible = withLocal.filter((item) => !hideListedVersion(item, ceiling));
  return {
    versions: markCurrent(visible, state, localVer, localSha),
    hasBeta: Boolean(betaSha),
    stableSha,
    betaSha: betaSha || "",
  };
}

/** @param {"stable" | "beta"} id @param {ListedVersions & {versions: VersionEntry[]}} listed @param {ChannelState} state @param {string} localVer @param {string} localRev */
function describeLane(id, listed, state, localVer, localRev) {
  const sha = id === "beta" ? listed.betaSha : listed.stableSha;
  const versions = listed.versions.filter((item) => item.channel === id);
  const latest = versions.find((item) => item.latest);
  const version = latest?.version || "";
  const onLane = state.channel === id;
  const matchesHead = Boolean(localRev && sha && sameRev(localRev, sha));
  const current = matchesHead || versions.some((item) => item.current && (item.latest || (state.pin && item.ref === state.pin)));
  let hasUpdate = false;
  /* 本地是带修补后缀的构建（如 1.1.0-patched.4）时，一律不提示「有更新」。
     理由：自动更新是整目录替换，任何上游版本（1.1.0 / 1.1.1 / 1.2.0）装上来
     都会把这些修复清掉。以前只挡了「同 core 段」的情况，上游发 1.1.1 时
     面板照样提示更新，点下去补丁全没。
     要更新就显式 `--update-from <zip>`，那里有版本闸门和 --force。 */
  /* 只认"我们自己打的修补后缀"。以前是 /[-+].+/，任何预发布号（上游自己发的
     1.3.2-beta.1 / rc.1）都被当成"本地修补版"，hasUpdate 被永久钉成 false，
     上游发了新版本也永远提示不了更新。 */
  const localIsPatched = isPatchedVersion(localVer);
  const sameCore = (() => {
    if (!localIsPatched || !version) return false;
    const a = /^(\d+)\.(\d+)\.(\d+)/.exec(String(localVer));
    const b = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version));
    if (!a || !b) return false;
    return a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
  })();
  if (localIsPatched) {
    hasUpdate = false;
  } else if (onLane && state.pin) {
    hasUpdate = Boolean(sha && localRev && !sameRev(localRev, sha));
  } else if (onLane && !sameCore && versionIsNewer(version, localVer)) {
    // 只跟版本号。提交号对不上就再 add --force，会在 dsh 杀掉宿主后形成无限重启。
    hasUpdate = true;
  } else if (onLane && !localVer && sha && localRev && !sameRev(localRev, sha)) {
    hasUpdate = true;
  }
  return {
    id,
    ref: CHANNELS[id].ref,
    version,
    sha: sha ? String(sha).slice(0, 7) : "",
    current,
    hasUpdate,
    patched: localIsPatched,
    /* 本地伪行（kind:"local"，远端全失败时由 ensureRunningVersion 注入）不算"有远端"：
       否则断网时 lanes.stable.hasRemote 恒 true，checkUpdate 永不抛"无法读取 GitHub main"，
       面板把"连不上"显示成"已是最新"。 */
    hasRemote: Boolean(sha || versions.some((item) => item.kind !== "local")),
  };
}

/** @param {ListedVersions} listed @param {ChannelState} state @param {string} localVer @param {string} localRev */
function lanesOf(listed, state, localVer, localRev) {
  return {
    stable: describeLane("stable", listed, state, localVer, localRev),
    beta: describeLane("beta", listed, state, localVer, localRev),
  };
}

export async function checkUpdate() {
  let state = readChannelState();
  const localVer = localVersion();
  const listed = await listRemoteVersions();
  const gitSha = gitOk() ? gitHead(PLUGIN_ROOT) : "";
  const stamp = readStamp();
  const localRev = gitSha || stamp;
  listed.versions = markCurrent(listed.versions, state, localVer, localRev);
  const channelRef = currentChannelRef(state);
  const lanes = lanesOf(listed, state, localVer, localRev);
  const lane = lanes[state.channel] || lanes.stable;
  if (!lane.hasRemote && state.channel === "beta") {
    return rememberUpdate({
      ok: true,
      hasUpdate: false,
      hasBeta: false,
      error: "还没有测试版",
      localVersion: localVer,
      remoteVersion: "",
      localSha: localRev ? localRev.slice(0, 7) : "",
      remoteSha: "",
      updateTarget: channelRef,
      via: detectVia(),
      versions: listed.versions,
      lanes,
      ...channelPublic(state),
    });
  }
  if (!lanes.stable.hasRemote) throw new Error("无法读取 GitHub main");
  const result = {
    ok: true,
    hasUpdate: Boolean(lane.hasUpdate),
    hasBeta: listed.hasBeta,
    updateTarget: channelRef,
    pinned: Boolean(state.pin),
    localVersion: localVer,
    remoteVersion: lane.version || lane.sha,
    localSha: localRev ? localRev.slice(0, 7) : "",
    remoteSha: lane.sha,
    via: detectVia(),
    versions: listed.versions,
    lanes,
    ...channelPublic(state),
  };
  rememberUpdate(result);
  return result;
}

/** @param {string} dir @returns {boolean} */
function gitTrackedDirty(dir) {
  try {
    /* 不加 pathspec：以前只查 copyNames() 白名单里的文件，而 copyNames() 故意跳过
       `package-lock.json` / `node_modules` / `dist` —— 这些路径**如果被跟踪**，
       改动了也不算脏：force:false 不拦，force:true 直接 reset --hard 冲掉且不进 stash
       （实测 package-lock.json 整个消失、stash 为空）。
       --untracked-files=no 已经排除未跟踪文件，所以全仓库查不会把 node_modules 算进来。 */
    const out = /** @type {string} */ (execFileSync(
      "git",
      ["-C", dir, "status", "--porcelain", "--untracked-files=no"],
      HIDDEN,
    )).trim();
    return Boolean(out);
  } catch {
    return true;
  }
}

/** @type {Record<string, unknown> | null} */
let lastUpdate = null;

/** @param {Record<string, unknown>} result @returns {Record<string, unknown> | null} */
function rememberUpdate(result) {
  lastUpdate = result && typeof result === "object" ? result : lastUpdate;
  return lastUpdate;
}

export function lastUpdateResult() {
  return lastUpdate;
}

/** @param {string} dir @param {string[]} args @param {number} [timeout] @returns {string} */
function runGit(dir, args, timeout = 20000) {
  try {
    return /** @type {string} */ (execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout,
    }));
  } catch (e) {
    const err = /** @type {{stderr?: unknown, stdout?: unknown, message?: unknown}} */ (e);
    const detail = [err.stderr, err.stdout, err.message].filter(Boolean).join("\n").trim();
    throw new Error(detail || `git ${args.join(" ")}`);
  }
}

/** @param {string} dir @param {string} ref @param {{force?: boolean}} [options] */
function gitResetTo(dir, ref, { force = false } = {}) {
  const dirty = gitTrackedDirty(dir);
  if (!force && dirty) {
    throw new Error("本地插件文件有未提交改动，未覆盖");
  }
  /* force=true 会一路 reset --hard，本地已跟踪的改动直接消失，**没有任何备份**
     （zip 路径有 aside，git 路径没有）。切通道/切版本确实该强制 —— 脏工作区不该
     永远切不了 —— 但强制不等于丢用户的改动：动手前先 stash 一次，留一个
     `git stash pop` 的落点。
     没有可 stash 的东西 / git 太老 / 不是 git 仓库，都不影响主流程。 */
  let stashed = false;
  if (force && dirty) {
    try {
      const label = `purge-ultra: auto-stash before switching to ${safeUpdateRef(ref) || ref}`;
      const out = runGit(dir, ["stash", "push", "--include-untracked", "-m", label], 30000);
      stashed = !/No local changes/i.test(String(out || ""));
    } catch { /* 没 stash 成功也继续；至少 zip 路径还有 aside */ }
  }
  const target = safeUpdateRef(ref || STABLE_REF);
  if (!target) throw new Error("未知版本");
  try {
    runGit(dir, ["fetch", "origin", "--tags"], 60000);
  } catch {
    runGit(dir, ["fetch", "origin", "--tags", target], 60000);
  }
  if (COMMIT_SHA_RE.test(target)) {
    try {
      runGit(dir, ["fetch", "origin", target], 60000);
    } catch {
      // 解析出的 commit 可能已在本地对象库中；fetch 不到时交由 reset 校验对象是否存在。
    }
    runGit(dir, ["reset", "--hard", target]);
    return { stashed };
  }
  if (target === STABLE_REF || target === BETA_REF) {
    try {
      runGit(dir, ["checkout", "-B", target, `origin/${target}`]);
      return { stashed };
    } catch {
      runGit(dir, ["reset", "--hard", `origin/${target}`]);
      return { stashed };
    }
  }
  try {
    runGit(dir, ["fetch", "origin", "--tags", target], 60000);
  } catch {
    // 上面已经 fetch 过全部分支。
  }
  runGit(dir, ["reset", "--hard", target]);
  return { stashed };
}

/** @param {string} zip @param {string} dest */
function extractZip(zip, dest) {
  // 纯 Node 解压（安全路径 + maxBytes），不再依赖外部 tar/unzip/powershell。
  const st = fs.statSync(zip);
  if (st.size > UPDATE_UNPACK_MAX_INPUT) {
    throw new Error(`压缩包超过上限 ${Math.floor(UPDATE_UNPACK_MAX_INPUT / 1024 / 1024)}MB`);
  }
  extractZipBuffer(fs.readFileSync(zip), dest, { maxBytes: UPDATE_UNPACK_MAX_BYTES });
}

/**
 * 把一个目录更新到新版：**先建完整暂存 → 校验 MANIFEST → 旧目录改名让位 → 新目录就位**。
 * 任一步失败都能回到更新前的样子（旧目录改名不动内容，失败再改回来）。
 * 以前是"先 rm -rf 再 cp"，中途失败就留下半个新版。
 */
/**
 * 上次更新在「旧目录改名让位」与「新目录就位」之间崩溃（进程被杀/断电）时，
 * target 消失、旧版完整留在 .purge-ultra-old-*。这里把最新一份旧目录放回，
 * 否则插件目录永久消失，宿主下次启动直接加载不到插件。
 * @returns {boolean} 是否执行了恢复
 */
/** @param {string} target @returns {Promise<boolean>} */
export async function recoverOrphanTarget(target) {
  const parent = path.dirname(target);
  try {
    if (fs.existsSync(target)) return false;
    const orphans = fs.readdirSync(parent)
      .filter((n) => n.startsWith(".purge-ultra-old-"))
      .sort();
    if (orphans.length === 0) return false;
    await fsp.rename(path.join(parent, orphans[orphans.length - 1]), target);
    return true;
  } catch {
    return false; /* 恢复不了就按缺失走后面的正常报错路径 */
  }
}

/** @param {string} dest @param {string} unpacked */
export async function overlayOne(dest, unpacked) {
  const target = realPath(dest);
  if (target === realPath(unpacked)) return { skipped: "same-path" };
  const parent = path.dirname(target);
  await recoverOrphanTarget(target);
  const stamp = `${Date.now()}-${process.pid}`;
  const stage = path.join(parent, `.purge-ultra-new-${stamp}`);
  const aside = path.join(parent, `.purge-ultra-old-${stamp}`);
  /* 清掉之前失败留下的 stage 目录。失败路径里 rm(stage) 自己也可能被同一个占用挡住，
     于是 `.purge-ultra-new-*` 会永久留着（实测再成功更新一次也不会清，每次约 4MB）。
     只清「不是本次 stamp」的那些，且要求 mtime 老于 10 分钟，避免误删并发的另一次更新。 */
  try {
    for (const name of fs.readdirSync(parent)) {
      if (!name.startsWith(".purge-ultra-new-") || name === path.basename(stage)) continue;
      const full = path.join(parent, name);
      try {
        const st = fs.statSync(full);
        if (Date.now() - st.mtimeMs < 10 * 60 * 1000) continue;
        removeTreeNoFollowSync(full, { fs });
      } catch { /* 被占用就留给下次 */ }
    }
  } catch { /* 读不了父目录就算了 */ }
  try {
    await fsp.rm(stage, { recursive: true, force: true });
    /* 从解压目录重建 stage：插件目录里没有用户数据（人格/规则都在 DSH_HOME），
       所以"复制旧目录再覆盖"只会把旧版残留文件带进来，反而会被反向校验判成清单外。 */
    await fsp.mkdir(stage, { recursive: true });
    const names = copyNames(unpacked);
    for (const name of names) {
      const from = path.join(unpacked, name);
      if (!fs.existsSync(from)) continue;
      const to = path.join(stage, name);
      await fsp.rm(to, { recursive: true, force: true });
      await copyTree(from, to);
    }
    /* 从解压目录重建后不存在"旧版残留"，这段只保留用于新增条目缺失的兜底检查 */
    const newSet = new Set(names);
    for (const name of newSet) {
      if (name === "MANIFEST.json") continue;
      if (!fs.existsSync(path.join(stage, name))) {
        throw new Error(`更新包缺少 ${name}（package.json#files 里声明了）`);
      }
    }
    /* git 检出（link / 开发安装）不能整目录换掉：.git 会跟着旧目录进 aside，
       换进来的 zip 树没有 .git，用户之后再 git pull / 切分支全废。
       这里把 .git 原样搬进 stage，版本控制元数据不属"旧版残留"。 */
    let preservedGit = false;
    {
      const gitPath = path.join(target, ".git");
      try {
        if (fs.existsSync(gitPath)) {
          await fsp.rm(path.join(stage, ".git"), { recursive: true, force: true });
          await copyTree(gitPath, path.join(stage, ".git"));
          preservedGit = true;
        }
      } catch (e) {
        throw new Error(`更新中止：无法保留 ${gitPath}（${(/** @type {Error} */ (e)).message || e}），这是 git 检出，请用 git pull 更新。`);
      }
    }
    const check = verifyStaged(stage);
    if (!check.ok) {
      await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
      throw new Error("更新包与 MANIFEST 不一致：" + check.bad.slice(0, 3).join("、")
        + "。多半是下载不完整，重试或改用手动安装。");
    }
    await fsp.rename(target, aside);
    try {
      await fsp.rename(stage, target);
    } catch (e) {
      /* 回滚这一步也可能失败（文件被占用/权限）。以前 `.catch(() => {})` 把
         回滚失败吞掉，照样抛「已回滚到更新前的目录」—— 实际 dest 已经不在了，
         旧目录留在 .purge-ultra-old-*，用户看到一个消失的插件目录加一句假话。 */
      let restored = false;
      try {
        await fsp.rename(aside, target);
        restored = true;
      } catch { /* 下面如实报 */ }
      if (restored) {
        throw new Error(`新版本就位失败（${(/** @type {Error} */ (e)).message || e}），已回滚到更新前的目录。请完全退出宿主后重试。`);
      }
      throw new Error(
        `新版本就位失败（${(/** @type {Error} */ (e)).message || e}），回滚也失败了。`
        + `原目录还在 ${aside}，请手动把它改回 ${target}（或先完全退出宿主再重试）。`,
      );
    }
    /* 保留最近 3 份旧目录。以前只留 1 份：第二次更新成功就把上一次的回滚点
       裁掉了，用户手里永远只有最新那一次；一旦新版有问题，退不回到"上一个好用版"。
       3 份 ≈ 3MB，够用也不至于无限堆积（aside 名带 Date.now()-pid，字典序即时间序）。 */
    try {
      const olds = fs.readdirSync(parent).filter((n) => n.startsWith(".purge-ultra-old-")).sort();
      const KEEP_OLD_DIRS = 3;
      while (olds.length > KEEP_OLD_DIRS) {
      const victim = /** @type {string} */ (olds.shift());
        await fsp.rm(path.join(parent, victim), { recursive: true, force: true }).catch(() => {});
      }
    } catch { /* 清理失败不影响更新结果 */ }
    return { ok: true, backup: aside, preservedGit };
  } catch (e) {
    await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
    /* 兜底：如果 aside 在、target 不在，说明 dest 还没回来（上面那次回滚
       或更早的步骤断了）。尽力放回去，别让插件目录凭空消失。 */
    try {
      if (fs.existsSync(aside) && !fs.existsSync(target)) {
        await fsp.rename(aside, target);
      }
    } catch { /* 放不回去就让上层报错信息里的路径指路 */ }
    throw e;
  }
}

/** P1-14：把已成功覆盖的目录还原到各自更新前。
 *  成功更新的目录其旧版还在 backup（.purge-ultra-old-*）。这里把当前新版移开、旧版放回。
 *  返回没能还原的目录列表（空数组表示全部回滚成功）。 */
/** @param {{dest: string, backup?: string}[]} committed @returns {Promise<{dest: string, backup?: string, reason: string}[]>} */
async function rollbackCommitted(committed) {
  const failedBack = [];
  for (const { dest, backup } of committed) {
    const target = realPath(dest);
    let moveNew = "";
    try {
      if (!backup || !fs.existsSync(backup)) throw new Error("旧版备份目录已不在");
      if (!fs.existsSync(target)) {
        // target 已经缺失，直接把旧版放回
        await fsp.rename(backup, target);
        continue;
      }
      moveNew = path.join(
        path.dirname(target),
        `.purge-ultra-rollback-new-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
      );
      await fsp.rename(target, moveNew);
      try {
        await fsp.rename(backup, target);
      } catch (e) {
        // 旧版放回失败：先把新版恢复，避免 target 凭空消失，再如实记录
        try { await fsp.rename(moveNew, target); } catch { /* 下面统一报 */ }
        throw e;
      }
      await fsp.rm(moveNew, { recursive: true, force: true }).catch(() => {});
    } catch (e) {
      failedBack.push({ dest, backup, reason: String(e && (/** @type {Error} */ (e)).message || e) });
    }
  }
  return failedBack;
}

/** @param {string[]} dests @param {string} [ref] */
export async function overlayFromZip(dests, ref = STABLE_REF) {
  const unique = [...new Set(dests.filter(Boolean).map((d) => realPath(d)))];
  if (!unique.length) return;
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "purge-ultra-upd-"));
  try {
    const zip = path.join(tmp, "plugin.zip");
    const res = await fetchRes(archiveZipUrl(ref), 45000);
    await fsp.writeFile(zip, Buffer.from(await res.arrayBuffer()));
    extractZip(zip, tmp);
    const names = await fsp.readdir(tmp);
    const unpacked = names
      .map((n) => path.join(tmp, n))
      .find((p) => fs.existsSync(path.join(p, "package.json")));
    if (!unpacked) throw new Error("zip 里没有 package.json");
    const committed = [];
    try {
      for (const dest of unique) {
        const r = await overlayOne(dest, unpacked);
        if (!r.skipped && r.backup) committed.push({ dest, backup: r.backup });
      }
    } catch (e) {
      /* 与 updateFromArchive 同口径：任一 dest 失败，把已成功覆盖的 dest 全部还原，
         否则多 profile 版本不一致，错误信息里也看不出哪些目录已经改了。 */
      if (committed.length === 0) throw e;
      const failedBack = await rollbackCommitted(committed);
      if (failedBack.length) {
        throw new Error(
          `多目录更新在「${(/** @type {Error} */ (e)).message || e}」处中止，自动回滚有 ${failedBack.length} 个目录没还原成功，`
          + `请手动把备份改回：` + failedBack.map((x) => `${x.dest}（备份在 ${x.backup}）`).join("；"),
        );
      }
      throw new Error(`多目录更新已中止，所有目录都回滚到了更新前（失败点：${(/** @type {Error} */ (e)).message || e}）`);
    }
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/** @param {string} text @returns {Record<string, unknown> | null} */
function parseReapplyOutput(text) {
  const line = String(text || "")
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter((item) => item.startsWith("{"))
    .pop();
  if (!line) return null;
  try {
    return /** @type {Record<string,unknown>} */ (JSON.parse(line));
  } catch {
    return null;
  }
}

/** 用刚写好的插件文件在新进程里还原并重打，避免还在跑旧补丁列表。 */
/** @returns {Record<string, unknown>} */
function runReapplyChild() {
  const cli = path.join(PLUGIN_ROOT, "lib", "reapply-cli.js");
  if (!fs.existsSync(cli)) return { ok: false, error: "缺少重新应用脚本" };
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  delete env.DSH_KERNEL_RESTART;
  let run;
  try {
    run = spawnSync(process.execPath, ["--expose-internals", cli], {
      cwd: PLUGIN_ROOT,
      env,
      encoding: "utf8",
      windowsHide: true,
      timeout: 180000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (e) {
    return { ok: false, error: String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e) };
  }
  const parsed = parseReapplyOutput(`${run.stdout || ""}\n${run.stderr || ""}`);
  if (parsed) return parsed;
    const detail = String(run.stderr || run.stdout || (run.error && (/** @type {Error} */ (run.error)).message) || "重新应用失败").trim();
  return { ok: false, error: detail.slice(0, 500) || "重新应用失败" };
}

/** @type {Promise<Record<string, unknown> | null> | null} */
let applyUpdateInflight = null;


/**
 * 从本地 zip 更新（S-01 方案 A）：
 * 更新源只可能是用户手上那个包，不走网络、不需要公开仓库。
 * 校验：解压 → 找根 → overlayOne（内部含 MANIFEST 正反双向校验）→ 失败回滚。
 */
/** @param {string} zipPath @param {{expectedSha256?: string, checksumPath?: string, dests?: string[], force?: boolean}} [options] */
export async function updateFromArchive(zipPath, options = {}) {
  const src = path.resolve(String(zipPath || ""));
  /* r7fix3b：覆盖开始之前的失败一律带 UPDATE_NOT_STARTED，CLI 才能如实说"目录没动"。 */
  /** @param {string} msg */
  const notStarted = (msg) => Object.assign(new Error(msg), { code: "UPDATE_NOT_STARTED" });
  if (!src || !fs.existsSync(src)) throw notStarted(`找不到更新包：${zipPath}`);
  let checksum;
  try {
    checksum = verifyFileChecksum(src, {
      expectedSha256: options.expectedSha256,
      sidecarPath: options.checksumPath,
    });
  } catch (e) {
    if (e && !(/** @type {{code?: string}} */ (e)).code) (/** @type {{code?: string}} */ (e)).code = "UPDATE_NOT_STARTED";
    throw e;
  }
  if (!checksum.ok) throw notStarted(`更新包 SHA-256 校验失败：${checksum.reason}`);
  const dests = options.dests || installedDests();
  if (!dests.length) throw notStarted("没有找到已安装的插件目录（先跑 install.mjs --profile web|desktop 安装）");
  // P1-13：跨进程/跨入口互斥。复用 apply 文件锁——更新在改插件目录，与打补丁、另一次更新都不能并发。
  /* 锁必须先拿到，但 mkdtemp 也可能抛（TMPDIR 不可写/不存在）：
     以前它在 try 之外，抛了之后 releaseLock 永不执行 —— 长驻宿主进程里之后所有
     apply/更新都会报「本进程已有应用任务在跑」，只能重启。这里挪进 try。 */
  const releaseLock = acquireApplyLock();
  let tmp = "";
  try {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "purge-ultra-zip-"));
    /* 解包失败也算"还没开始覆盖"：overlayOne 之前没有任何文件被改。 */
    let unpacked;
    try {
      unpacked = await extractArchiveToDir(src, tmp);
    } catch (e) {
      if (e && !(/** @type {{code?: string}} */ (e)).code) (/** @type {{code?: string}} */ (e)).code = "UPDATE_NOT_STARTED";
      throw e;
    }
    const ver = (() => {
      try { return JSON.parse(fs.readFileSync(path.join(unpacked, "package.json"), "utf8")).version || ""; } catch { return ""; }
    })();
    /* 版本闸门。三个要点：
       ① 必须按**每个 dest 自己的版本**判，不能拿 PLUGIN_ROOT 的版本 —— 检出目录和
          安装目录可能不是同一版（本机就出现过检出 patched.6、已装 patched.4，
          拿检出比会把「对 dest 是升级」误判成降级）。
       ② fail-closed：包或 dest 读不出版本号就拒绝。以前空值直接跳过校验，
          读不出 version 的包能一路装进去。
       ③ 同版本判断用 semver 比较，不用字符串全等 —— 否则 `v1.1.0`、
          `1.1.0+meta` 这类等价写法会被判成「降级」。
       先全部校验、再动手覆盖，避免第一个 dest 改完、第二个被拒的半成品。 */
    /* 这里**不能**用 `versionOfDir(dest) || localVersion()` 兜底：
       那等于把 PLUGIN_ROOT 的版本当成 dest 的。实测两个后果 ——
         · dest 的 package.json 损坏时，拿检出目录的版本去比 → 把内容为 13 的目录
           静默装成 10（降级却判成升级）；
         · dest 读不出、检出比包新时，正常升级被误判成降级拦下，报错里的 dest 版本
           还是假的。
       读不出就交给下面的 fail-closed 分支抛错（有 --force 出口）。 */
    const gate = dests.map((dest) => ({ dest, local: versionOfDir(dest) }));
    /* r7fix3：闸门错误带 code，CLI 不再靠中文文案猜"到底动没动文件"。 */
  /** @param {string} msg @param {string} code */
  const gateErr = (msg, code) => Object.assign(new Error(msg), { code });
    if (!options.force) {
      for (const { dest, local } of gate) {
        if (!ver) {
          throw gateErr(`更新包里没有可读的 version 字段，拒绝安装（${path.basename(src)}）。确认要装就加 --force。`, "GATE_NO_VERSION");
        }
        if (!local) {
          throw gateErr(`读不到已安装目录的版本号，无法判断升降级：${dest}。确认要装就加 --force。`, "GATE_NO_LOCAL");
        }
        const cmp = compareVersions(ver, local);
        /* H5：比不出来（坏版本号）不能再当"同版本"放行。fail-closed，留 --force 出口。 */
        if (cmp === null) {
          throw gateErr(`版本号无法比较（更新包 ${JSON.stringify(ver)}，${dest} 是 ${JSON.stringify(local)}）。确认要装就加 --force。`, "GATE_UNCOMPARABLE");
        }
        /* 第 6 轮 A7：同版本号也要过修补版闸门。以前 cmp===0 直接 continue，
           官方 1.3.1 会把 1.3.1-patched.2 整目录替换、修复全丢，还一声不响。 */
        if (cmp === 0) {
          if (isPatchedVersion(local) && !samePatchFamily(ver, local)) {
            throw gateErr(`当前是本地修补版 ${local}，装 ${ver} 会把整目录替换掉、修复全丢。确认接受就加 --force。`, "GATE_PATCHED");
          }
          continue;
        }
        if (cmp < 0) {
          throw gateErr(`拒绝降级：更新包是 ${ver}，${dest} 是 ${local}。确认要降级就加 --force。`, "GATE_DOWNGRADE");
        }
        /* 目标是修补版、包是别的版本 → 会覆盖掉本地修复。同族（1.1.0-patched.x）除外。 */
        if (isPatchedVersion(local) && !samePatchFamily(ver, local)) {
          throw gateErr(`当前是本地修补版 ${local}，装 ${ver} 会覆盖掉这些修复。确认接受就加 --force。`, "GATE_PATCHED");
        }
      }
    }
    /** @type {Record<string, unknown>[]} */
    const results = [];
    /** @type {{dest: string, backup?: string}[]} */
    const committed = [];
    try {
      for (const dest of dests) {
        const r = await overlayOne(dest, unpacked);
        results.push({ dest, ...r });
        committed.push({ dest, backup: r.backup });
      }
    } catch (e) {
      /* r7fix6：一个 dest 都还没开始覆盖（暂存/校验阶段失败）时，别再说「已回滚」。 */
      if (committed.length === 0) {
        const err = new Error(`更新在暂存/校验阶段中止，插件目录未做任何改动：${e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e}`);
        (/** @type {Error & {code?: string}} */ (err)).code = "UPDATE_NOT_STARTED";
        throw err;
      }
      // P1-14：任一 dest 失败，把已成功覆盖的 dest 全部还原到各自更新前，避免多 profile 版本不一致。
      const failedBack = await rollbackCommitted(committed);
      if (failedBack.length) {
        throw new Error(
          `多目录更新在「${(/** @type {Error} */ (e)).message || e}」处中止，自动回滚有 ${failedBack.length} 个目录没还原成功，`
          + `请手动把备份改回：` + failedBack.map((x) => `${x.dest}（备份在 ${x.backup}）`).join("；"),
        );
      }
      throw new Error(`多目录更新已中止，所有目录都回滚到了更新前（失败点：${(/** @type {Error} */ (e)).message || e}）`);
    }
    return { ok: true, version: ver, results };
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    releaseLock();
  }
}

/** 读某个目录自己的 package.json 版本；读不到返回空串。 */
/** @param {string} dir @returns {string} */
function versionOfDir(dir) {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version || "");
  } catch { return ""; }
}

/** 带修补/本地构建后缀的版本（1.1.0-patched.6、1.1.0+build）。 */
/** @param {string} v @returns {boolean} */
export function isPatchedVersion(v) {
  /* 只认我们自己打的修补标签，不能把上游的 1.3.2-beta.1 / rc.1 当成本地修补，
     否则 hasUpdate 永久 false、更新闸门误拒正常升级。
     但第 5 轮 M7：旧正则只枚举 4 个关键字，漏掉 `+build` 这类本地构建元数据。
     semver 中 `+` 后是 build metadata，官方正式发布不携带，带它即本地构建，
     必须同样纳入更新闸门保护。 */
  const s = String(v || "");
  const m = /^\d+\.\d+\.\d+(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?/.exec(s);
  if (!m) return false;
  const pre = m[1] || "";
  const build = m[2] || "";
  const LOCAL_KEYWORDS = /^(?:patched|dshpurge|local|fork)/i;
  if ((pre && LOCAL_KEYWORDS.test(pre)) || (build && LOCAL_KEYWORDS.test(build))) return true;
  // 任意 build metadata 都视为本地构建（官方正式版不带 + 号）。
  return Boolean(build);
}

/** 同一 patch 族：1.1.0-patched.5 与 1.1.0-patched.6 算同族，1.1.1-patched.1 不算。
    第 6 轮 A7：光比 core 段不够 —— 1.3.1（官方）与 1.3.1-patched.2 的 core 相同，
    以前算"同族"，官方包就静默盖掉了本地修复。现在两边都必须是修补版才算同族。 */
/** @param {string} a @param {string} b @returns {boolean} */
export function samePatchFamily(a, b) {
  /** @param {string} v @returns {string} */
  const core = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || ""));
    return m ? `${m[1]}.${m[2]}.${m[3]}` : "";
  };
  const ca = core(a), cb = core(b);
  if (!ca || ca !== cb) return false;
  return isPatchedVersion(a) && isPatchedVersion(b);
}

/** 解压到临时目录并返回"这一层里有 package.json"的目录。纯 Node 解压，带路径校验与总量上限。 */
/** @param {string} zipPath @param {string} tmp @returns {Promise<string>} */
async function extractArchiveToDir(zipPath, tmp) {
  const target = path.join(tmp, "unpacked");
  await fsp.mkdir(target, { recursive: true });
  const maxBytes = UPDATE_UNPACK_MAX_BYTES;
  if (/\.(tgz|tar\.gz)$/i.test(zipPath)) {
    extractTgzFile(zipPath, target, { maxBytes });
  } else {
    const st = fs.statSync(zipPath);
    const maxInput = UPDATE_UNPACK_MAX_INPUT;
    if (st.size > maxInput) throw new Error(`压缩包超过上限 ${Math.floor(maxInput / 1024 / 1024)}MB`);
    extractZipBuffer(fs.readFileSync(zipPath), target, { maxBytes });
  }
  /* 允许包里多包一层（purge-ultra-1.0.x/…） */
  /** @param {string} dir @param {number} depth @returns {string | null} */
  const find = (dir, depth) => {
    if (depth > 3) return null;
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const ent of ents) {
      if (!ent.isDirectory() || STAGE_ALLOW_EXTRA.has(ent.name)) continue;
      const hit = find(path.join(dir, ent.name), depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  const root = find(target, 0);
  if (!root) throw new Error("更新包里没有 package.json");
  return root;
}

/** 已安装的插件目录（从各 profile 的 node_modules/<pkg> 推断）。 */
/** @returns {string[]} */
function installedDests() {
  /** @type {Set<string>} */
  const out = new Set();
  const home = findDshHome();
  if (!home) return [];
  const profiles = path.join(home, "profiles");
  /** @type {string[]} */
  let names = [];
  try { names = fs.readdirSync(profiles); } catch { names = []; }
  for (const name of names) {
    const dir = path.join(profiles, name, "node_modules", "dsh-purge-ultra");
    try {
      if (fs.lstatSync(dir)) out.add(realPath(dir));
    } catch { /* 没装 */ }
  }
  return [...out];
}

/** @param {UpdateJob[] | UpdateOptions} [jobs] @param {UpdateOptions} [options] @returns {Promise<Record<string, unknown> | null>} */
export async function applyUpdate(jobs = planUpdates(), options = {}) {
  /* 仓库已指向本分支（XiaoHuaV587/purge-ultra）。默认仍不自动拉取：
     仓库 HEAD 不等于"可用的发行包"，误点会覆盖本机已安装的版本：
     自动跟随上游会把本机所有修复整体换掉。所以网络更新默认关闭，
     更新只走 `--update-from <zip>`（本地包，正反双向校验 + 回滚）。
     确实要拉上游时显式设 PURGE_ULTRA_ALLOW_UPSTREAM_UPDATE=1。 */
  if (process.env.PURGE_ULTRA_ALLOW_UPSTREAM_UPDATE !== "1") {
    throw new Error(
      "已停用网络自更新：上游仓库与本机版本已分叉，拉取会覆盖本机修复。"
      + "请用 `purge-ultra --update-from <更新包.zip>` 手动更新；确需拉上游请设 PURGE_ULTRA_ALLOW_UPSTREAM_UPDATE=1",
    );
  }
  // 同一时刻只能有一次 applyUpdate 在跑。第二次调用在第一次完成前共享同一个 Promise,
  // 避免两条 overlayFromZip 同时往同一目录写出一半文件,或两次 writeStamp 竞争。
  if (applyUpdateInflight) return applyUpdateInflight;
  applyUpdateInflight = (async () => {
    try {
      return await _applyUpdateImpl(jobs, options);
    } finally {
      applyUpdateInflight = null;
    }
  })();
  return applyUpdateInflight;
}

/** @param {UpdateJob[] | UpdateOptions} jobs @param {UpdateOptions} options @returns {Promise<Record<string, unknown> | null>} */
async function _applyUpdateImpl(jobs, options) {
  if (!Array.isArray(jobs)) {
    options = jobs && typeof jobs === "object" ? jobs : {};
    jobs = planUpdates();
  }
  const state = readChannelState();
  const ref = safeUpdateRef(options.ref || currentChannelRef(state) || STABLE_REF);
  if (!ref) throw new Error("未知版本");
  /* force 默认必须是 false：以前写 `options.force !== false`，等于默认就强制，
     gitResetTo 的「脏工作区保护」成了死代码，用户本地改动会被直接冲掉。
     现有调用方（switchChannel / switchVersion / handleUpdateOp）都显式传了 true，
     所以收紧只影响「忘了传」的路径 —— 那正是需要保护的地方。 */
  const force = options.force === true;
  const pin = options.pin === false ? "" : (options.pin || state.pin || "");
  const channel = normalizeChannel(options.channel || state.channel);
  const hooks = options.internalHooks || {};
  const resolveRemoteSha = /** @type {typeof remoteHeadSha} */ (hooks.remoteHeadSha || remoteHeadSha);
  const resetGit = /** @type {typeof gitResetTo} */ (hooks.gitResetTo || gitResetTo);
  const resolvedRemoteSha = await resolveRemoteSha(ref).catch(() => "");
  const sourceRef = requireResolvedSourceRef(ref, resolvedRemoteSha);
  const zipDirs = [];
  const specProfiles = [];
  const vias = new Set();
  for (const job of /** @type {UpdateJob[]} */ (jobs)) {
    if (job.kind === "git") {
      try {
        resetGit(job.dir, sourceRef, { force });
        vias.add("git");
        continue;
      } catch (e) {
        if (!force && /未提交改动/.test(String(e && (/** @type {Error} */ (e)).message))) throw e;
        zipDirs.push(job.dir);
      }
      continue;
    }
    if (job.kind === "dsh") {
      // exe 和 web 都走 dsh plugin add → pnpm。pnpm 拉 GitHub 包会 302 或 fetch failed，
      // 而且 add --force 会先杀掉宿主。这里改为自己下载再覆盖。
      if (job.dir) zipDirs.push(job.dir);
      if (job.profileDir) specProfiles.push(job.profileDir);
      continue;
    }
    zipDirs.push(job.dir);
  }
  if (zipDirs.length) {
    await overlayFromZip(zipDirs, sourceRef);
    vias.add("zip");
  }
  for (const dir of specProfiles) pinInstalledSpec(dir, sourceRef);
  const sha = (gitOk() ? gitHead(PLUGIN_ROOT) : "") || sourceRef;
  const via = vias.size > 1 ? "mixed" : [...vias][0] || detectVia();
  const saved = writeChannelState({ channel, pin });
  const localVer = localVersion();
  const listed = await listRemoteVersions().catch(() => /** @type {ListedVersions} */ (/** @type {unknown} */ ({ versions: [], hasBeta: saved.channel === "beta" })));
  const reapplied = runReapplyChild();
  // reapply 真的成功才能承认这次升级：写 stamp / guard / history。
  // 失败就不写,下次 checkUpdate 还能发现没完成的升级,而不是误标为"已是最新"。
  if (reapplied.ok === true) {
    if (sha) markAutoUpdateGuard(ref, sha);
    if (sha) writeStamp(sha);
    pushHistory({
      ref,
      sha: sha || "",
      version: localVer,
      channel,
      label: versionLabel(localVer, channel, sha),
      at: new Date().toISOString(),
    });
  }
  const restartAfter = reapplied.ok === true && !reapplied.needsFullQuit;
  const needsFullQuit = reapplied.ok === true && Boolean(reapplied.needsFullQuit);
  return rememberUpdate({
    ok: reapplied.ok !== false,
    applied: reapplied.ok === true,
    hasUpdate: reapplied.ok !== true,
    hasBeta: listed.hasBeta,
    pinned: Boolean(saved.pin),
    localVersion: localVer,
    remoteVersion: localVer,
    localSha: sha ? String(sha).slice(0, 7) : "",
    remoteSha: sha ? String(sha).slice(0, 7) : "",
    needRestart: false,
    reloadClient: !restartAfter && !needsFullQuit,
    restartAfter,
    needsFullQuit,
    reapplied: reapplied.ok === true,
    needsRetry: reapplied.ok === false,
    error: reapplied.ok === false ? `文件已更新，但还原并重新应用失败: ${reapplied.error || "未知错误"}` : undefined,
    via,
    versions: listed.versions,
    lanes: lanesOf(listed, saved, localVer, sha),
    ...channelPublic(saved),
  });
}

/** @param {string} channel @param {{apply?: boolean}} [options] */
export async function switchChannel(channel, { apply = true } = {}) {
  const next = normalizeChannel(channel);
  if (!apply) {
    writeChannelState({ channel: next, pin: "" });
    return checkUpdate();
  }
  return applyUpdate(planUpdates(), { ref: CHANNELS[next].ref, channel: next, pin: false, force: true });
}

/** @param {string} target @param {ListedVersions} listed @returns {string} */
function listedUpdateRef(target, listed) {
  const safe = safeUpdateRef(target);
  if (!safe) return "";
  const hit = (listed?.versions || []).find((item) => (
    item.ref === safe
    || item.id === safe
    || item.sha === safe
    || (item.sha && safe.length >= 7 && (item.sha.startsWith(safe) || safe.startsWith(item.sha)))
  ));
  return safeUpdateRef(hit?.ref || "");
}

/** @param {string} ref */
export async function switchVersion(ref) {
  const raw = String(ref || "").trim();
  if (withdrawnVersion({ ref: raw, version: raw })) throw new Error("该版本已下线");
  const target = safeUpdateRef(raw);
  if (!target) throw new Error("请选择要回退的版本");
  const listed = await listRemoteVersions();
  const resolved = listedUpdateRef(target, listed);
  if (!resolved) throw new Error("未知版本");
  const hit = listed.versions.find((item) => item.ref === resolved);
  const channel = hit?.channel || readChannelState().channel;
  const pin = hit?.latest ? "" : resolved;
  return applyUpdate(planUpdates(), { ref: resolved, channel, pin, force: true });
}

/** @param {{op?:string,auto?:boolean,channel?:string,apply?:boolean,ref?:string,version?:string,id?:string}} [body] */
export async function handleUpdateOp(body = {}) {
  const op = String(body.op || (body.auto ? "auto" : "apply")).toLowerCase();
  if (op === "check" || op === "status" || op === "versions") return checkUpdate();
  if (op === "channel") return switchChannel(/** @type {string} */ (body.channel), { apply: body.apply !== false });
  if (op === "switch" || op === "rollback") return switchVersion(/** @type {string} */ (body.ref || body.version || body.id));
  if (op === "auto") return autoUpdateIfNeeded();
  const state = readChannelState();
  const requested = body.ref || currentChannelRef(state);
  const ref = safeUpdateRef(requested);
  if (!ref) throw new Error("未知版本");
  if (ref !== BETA_REF && isBetaName(ref)) throw new Error("该测试标签已不再提供");
  if (ref !== STABLE_REF && ref !== BETA_REF) {
    const listed = await listRemoteVersions();
    if (!listedUpdateRef(ref, listed)) throw new Error("未知版本");
  }
  const channel = ref === BETA_REF ? "beta" : (ref === STABLE_REF ? "stable" : normalizeChannel(body.channel || state.channel));
  return applyUpdate(planUpdates(), { ref, channel, pin: false, force: true });
}

export async function autoUpdateIfNeeded() {
  // 插件只允许用户在面板手动更新；启动路径永不自动升（版本适配依赖本机宿主）。
  return rememberUpdate({
    auto: true,
    skipped: "manual-only",
    hasUpdate: false,
    error: "",
    ...channelPublic(),
  });
}
