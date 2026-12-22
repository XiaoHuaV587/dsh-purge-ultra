/**
 * Preset path resolution, target path helpers, and stale profile backup cleanup,
 * extracted from lib/core.js.
 */
import path from "node:path";
import { hostFs as fs } from "../extract-asar.js";
import { isDir, isFile } from "./host-discovery.js";
import { adapterFor, detectSurface } from "../surface.js";
import * as desktop from "../desktop.js";
import { allowTargetForPatch } from "./flash-silence.js";
import { findDshHome, desktopDshHomeGuesses } from "./host-resolve.js";
import { _patchTargetAiBase } from "../core.js";

const fsp = fs.promises;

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
export function pathsOf(files, key) {
  const fp = files[key];
  if (fp == null || fp === "") return [];
  const list = Array.isArray(fp) ? fp : [fp];
  return list.filter((p) => p && fs.existsSync(p));
}

/** @param {object} files @returns {string[]} */
export function flattenTargetPaths(files) {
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

export { shippedPresetYml, userPresetYml, officialShellMain, firstExisting, allExisting };
