/**
 * 插件版本仓：保留多个已装版本，一条命令切回旧版。
 *
 * 为什么需要：升级出问题时，现在的做法是"重装上一个版本"——要重新下载、重新装、
 * 中间还可能因为网络失败卡在半路。有版本仓就可以直接切回，不碰网络。
 *
 * 设计要点：
 *  - **默认不启用**。是否保留版本、保留几个，由安装参数决定；不传就还是老行为
 *    （只装一份），不改变现有用户的磁盘布局。
 *  - 版本目录里放**完整副本**而不是硬链接：硬链接在跨盘/容器 overlay 上不可靠，
 *    而且用户可能直接改版本目录里的文件做调试。
 *  - 切换只改挂载点（符号链接）指向，**不动 profile 依赖**——profile 里的名字不变。
 *  - 版本目录名用 package.json 的 version；非 semver 的脏版本名直接拒绝，
 *    否则 `../../` 这种能写到仓外。
 */

import fs from "node:fs";
import path from "node:path";
import { removeTreeNoFollowSync } from "./safe-remove.js";
import { copyTreeSync } from "./fs-copy.js";

/** 版本仓默认保留个数。 */
export const KEEP_VERSIONS = 3;

/** 版本号只允许 semver + 预发布后缀。 */
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** @param {unknown} v @returns {boolean} */
export function isValidVersion(v) {
  const s = String(v || "");
  return VERSION_RE.test(s) && !s.includes("..");
}

/** 版本仓根目录。 */
/** @param {string} pluginsDir @returns {string} */
export function versionsRoot(pluginsDir) {
  return path.join(String(pluginsDir || ""), "purge-ultra-versions");
}

/** 版本目录。 */
/** @param {string} pluginsDir @param {string} version @returns {string} */
export function versionDir(pluginsDir, version) {
  if (!isValidVersion(version)) throw new Error("版本号不合法：" + version);
  return path.join(versionsRoot(pluginsDir), String(version));
}

/** 列出已保留的版本（新到旧，按 semver 数值排序）。 */
/** @param {string} pluginsDir @returns {{version:string,dir:string}[]} */
export function listVersions(pluginsDir) {
  const root = versionsRoot(pluginsDir);
  let names = [];
  try { names = fs.readdirSync(root); } catch { return []; }
  /** @param {string} a @param {string} b @returns {number} */
  const cmp = (a, b) => {
    const pa = a.split(/[.-]/).map((/** @type {string} */ x) => Number(x) || 0);
    const pb = b.split(/[.-]/).map((/** @type {string} */ x) => Number(x) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
      const d = (pb[i] || 0) - (pa[i] || 0);
      if (d) return d;
    }
    return 0;
  };
  return names
    .filter((n) => isValidVersion(n))
    .filter((n) => {
      try { return fs.statSync(path.join(root, n)).isDirectory(); } catch { return false; }
    })
    .sort(cmp)
    .map((n) => ({ version: n, dir: path.join(root, n) }));
}

/**
 * 把一份插件源码复制进版本仓。
 * @param {string} src 源码目录
 * @param {string} pluginsDir 插件根目录
 * @param {string} version
 * @returns {{ok:boolean, dir?:string, error?:string}}
 */
export function installVersion(src, pluginsDir, version) {
  try {
    if (!isValidVersion(version)) return { ok: false, error: "版本号不合法：" + version };
    const dst = versionDir(pluginsDir, version);
    fs.mkdirSync(versionsRoot(pluginsDir), { recursive: true });
    /* 同版本已存在：先删再用新内容覆盖（重装同版本是常见动作） */
    if (fs.existsSync(dst)) removeTreeNoFollowSync(dst);
    /* Node 22 的 fs.cpSync 在 Windows %TEMP% 等卷上稳定 EIO（Access is denied），
       仓库里 fs-copy.js 就是为绕这个坑写的，这里走它逐文件复制。 */
    copyTreeSync(src, dst);
    return { ok: true, dir: dst };
  } catch (e) {
    return { ok: false, error: String((e && /** @type {{message?:unknown}} */ (e).message) || e) };
  }
}

/** 挂载点当前指向哪个版本（读不到返回空串）。 */
/** @param {string} pluginsDir @param {string} mountPath @returns {string} */
export function mountedVersion(pluginsDir, mountPath) {
  try {
    const target = fs.realpathSync(mountPath);
    const root = fs.realpathSync(versionsRoot(pluginsDir));
    if (!target.startsWith(root + path.sep)) return "";
    return path.basename(target);
  } catch {
    return "";
  }
}

/* Windows 上 "dir" 符号链接要开发者模式或管理员；junction 不需要特权。
   非 Windows 仍用普通相对软链。 */
/** @param {string} targetAbs @param {string} linkPath @returns {void} */
function linkDirSync(targetAbs, linkPath) {
  if (process.platform === "win32") {
    const abs = path.resolve(targetAbs);
    try {
      fs.symlinkSync(abs, linkPath, "junction");
      return;
    } catch (e1) {
      try {
        fs.symlinkSync(abs, linkPath, "dir");
        return;
      } catch (e2) {
        throw e1;
      }
    }
  }
  fs.symlinkSync(path.relative(path.dirname(linkPath), targetAbs), linkPath, "dir");
}

/**
 * 把挂载点切到某个已保留的版本。
 * @param {{pluginsDir:string, mountPath:string, version:string, profileDir?:string, pkgName?:string}} options
 */
export function switchVersion({ pluginsDir, mountPath, version, profileDir = "", pkgName = "" }) {
  const dst = versionDir(pluginsDir, version);
  if (!fs.existsSync(dst)) {
    return { ok: false, error: `版本 ${version} 不在仓里；现有：` + (listVersions(pluginsDir).map((v) => v.version).join(", ") || "（空）") };
  }
  try {
    /* 只拆链接，绝不动真目录 */
    try {
      const st = fs.lstatSync(mountPath);
      if (st.isSymbolicLink()) fs.unlinkSync(mountPath);
      else if (st.isDirectory()) {
        const aside = mountPath + ".old-" + Date.now();
        fs.renameSync(mountPath, aside);
      } else fs.rmSync(mountPath, { force: true });
    } catch (e) {
      if (e && /** @type {{code?:unknown}} */ (e).code !== "ENOENT") throw e;
    }
    fs.mkdirSync(path.dirname(mountPath), { recursive: true });
    linkDirSync(dst, mountPath);
    /* profile 的依赖也要跟着改：否则下一次 pnpm install 会按依赖把链接
       重置回原来的目标，**把这次回滚静默撤销**。改不动不算失败（挂载点已经切好）。 */
    let depUpdated = false;
    if (profileDir && pkgName) {
      try {
        const pjPath = path.join(String(profileDir), "package.json");
        const raw = fs.readFileSync(pjPath, "utf8");
        const pj = JSON.parse(raw.replace(/^\uFEFF/, ""));
        pj.dependencies = pj.dependencies || {};
        const next = "link:" + dst.replace(/\\/g, "/");
        if (pj.dependencies[pkgName] !== next) {
          pj.dependencies[pkgName] = next;
          /* 原子写：直接 writeFileSync 崩在半路会留下半截 JSON，
             宿主下次启动直接起不来，而这里还会返回 ok:true。
             同字段在 install.mjs 里用的是 writeFileAtomic，两边口径要一致。 */
          const tmpPj = pjPath + ".tmp-" + process.pid + "-" + Date.now();
          fs.writeFileSync(tmpPj, JSON.stringify(pj, null, 2) + "\n");
          try { fs.renameSync(tmpPj, pjPath); }
          catch (e2) { try { fs.rmSync(tmpPj, { force: true }); } catch { /* ignore */ } throw e2; }
          depUpdated = true;
        }
      } catch { /* 依赖改写失败不影响切换本身 */ }
    }
    return { ok: true, dir: dst, mountPath, depUpdated };
  } catch (e) {
    return { ok: false, error: String((e && /** @type {{message?:unknown}} */ (e).message) || e) };
  }
}

/** 只保留最近 keep 个版本（不动当前挂载的那个）。 */
/** @param {string} pluginsDir @param {number} [keep] @param {string} [protect] @returns {string[]} */
export function pruneVersions(pluginsDir, keep = KEEP_VERSIONS, protect = "") {
  const list = listVersions(pluginsDir);
  const limit = Number.isFinite(Number(keep)) ? Math.max(1, Math.floor(Number(keep))) : KEEP_VERSIONS;
  const removed = [];
  for (const item of list.slice(limit)) {
    if (item.version === protect) continue;
    try { removeTreeNoFollowSync(item.dir); removed.push(item.version); } catch { /* 下次再清 */ }
  }
  return removed;
}

/** 一行状态（面板/CLI 用）。 */
/** @param {string} pluginsDir @param {string} [mountPath] @returns {string} */
export function renderVersionStatus(pluginsDir, mountPath = "") {
  const list = listVersions(pluginsDir);
  const mounted = mountedVersion(pluginsDir, mountPath);
  if (!list.length) return "版本仓：空（用 --keep-versions N 安装才会保留旧版本）";
  const lines = [`版本仓：${list.length} 个`];
  for (const v of list) lines.push(`  ${v.version === mounted ? "*" : " "} ${v.version}`);
  lines.push(mounted ? `当前挂载：${mounted}` : "当前挂载：不是版本仓里的版本");
  return lines.join("\n");
}
