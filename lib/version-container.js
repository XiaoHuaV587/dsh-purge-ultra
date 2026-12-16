/**
 * 版本容器 + 回滚（C3）
 *
 * 现有做法是把插件目录原地覆盖，升级就毁掉上一版；回滚只能整体 --revert。
 * 这里改成：
 *
 *   plugins/
 *     purge-ultra              → 软链，指向容器里的某个版本（对外路径不变）
 *     purge-ultra-versions/
 *       1.3.2/                 ← 实体
 *       1.3.3/                 ← 实体
 *
 * 好处：升级不毁旧版；`--rollback <版本>` 一条命令切回去，不是只能退到底。
 *
 * 纯函数 + 显式 fs 操作，便于在临时目录里单测，不碰真实安装。
 */
import { removeTreeNoFollowSync } from "./safe-remove.js";
import { copyTreeSync } from "./fs-copy.js";
import fs from "node:fs";
import path from "node:path";

/** 容器目录：插件目录的同级 <name>-versions。 */
/** @param {string} pluginPath @returns {string} */
export function containerDir(pluginPath) {
  const abs = path.resolve(pluginPath);
  return path.join(path.dirname(abs), `${path.basename(abs)}-versions`);
}

/** @param {string} pluginPath @returns {string} */
export function versionsRoot(pluginPath) {
  return path.join(containerDir(pluginPath), "versions");
}

/** @param {string} pluginPath @returns {boolean} */
export function isManaged(pluginPath) {
  try {
    const st = fs.lstatSync(pluginPath);
    if (!st.isSymbolicLink()) return false;
    const target = fs.realpathSync(pluginPath);
    return target.startsWith(fs.realpathSync(containerDir(pluginPath)));
  } catch {
    return false;
  }
}

/** @param {string} pluginPath @returns {string[]} */
export function listVersions(pluginPath) {
  const root = versionsRoot(pluginPath);
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

/** 当前生效版本（未纳管时返回 null）。 */
/** @param {string} pluginPath @returns {string | null} */
export function currentVersion(pluginPath) {
  if (!isManaged(pluginPath)) return null;
  return path.basename(fs.realpathSync(pluginPath));
}

/**
 * 移动路径，跨设备时自动降级成「复制 + 删除」。
 *
 * 本模块所有路径都是兄弟目录，正常情况下同分区不会触发 EXDEV；
 * 但用户可能把 DSH_HOME 跨挂载点布置（例如容器落在 /sdcard），
 * 那时 rename 会抛 EXDEV。降级比直接失败好，但必须把降级本身报出来。
 * @param {string} src
 * @param {string} dest
 * @returns {{moved:true,copied:boolean}}
 */
function movePath(src, dest) {
  try {
    fs.renameSync(src, dest);
    return { moved: true, copied: false };
  } catch (e) {
    if (/** @type {{code?:unknown}} */ (e)?.code !== "EXDEV") throw e;
    /* Node 22 的 fs.cpSync 在 Windows 上会 EIO，统一走 fs-copy.js 的逐文件复制 */
    copyTreeSync(src, dest);
    removeTreeNoFollowSync(src, { fs });
    return { moved: true, copied: true };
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

/** 把 sourceDir 作为 version 存进容器。同名已存在则拒绝（不覆盖旧版）。 */
/** @param {string} pluginPath @param {string} version @param {string} sourceDir @param {{overwrite?:boolean}} [options] */
export function installVersion(pluginPath, version, sourceDir, { overwrite = false } = {}) {
  if (!/^[0-9A-Za-z._+-]+$/.test(version)) throw new Error(`版本号不合法：${version}`);
  const dest = path.join(versionsRoot(pluginPath), version);
  if (fs.existsSync(dest) && !overwrite) throw new Error(`版本 ${version} 已存在；要覆盖请显式 overwrite`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;
  removeTreeNoFollowSync(tmp, { fs });
  copyTreeSync(path.resolve(sourceDir), tmp, { filter: (name) => name !== ".git" });
  removeTreeNoFollowSync(dest, { fs });
  const r = movePath(tmp, dest);
  return r.copied ? { dir: dest, crossDevice: true } : dest;
}

/** 原子地把插件路径指向指定版本。 */
/** @param {string} pluginPath @param {string} version @returns {string} */
export function switchTo(pluginPath, version) {
  const dir = path.join(versionsRoot(pluginPath), version);
  if (!fs.existsSync(dir)) throw new Error(`版本 ${version} 不存在`);
  const abs = path.resolve(pluginPath);
  const tmp = `${abs}.link-${process.pid}`;
  fs.rmSync(tmp, { force: true });
  linkDirSync(dir, tmp);
  try {
    fs.renameSync(tmp, abs);
  } catch (e) {
    const error = /** @type {{code?:unknown,message?:unknown}} */ (e);
    fs.rmSync(tmp, { force: true });
    if (error?.code === "EXDEV") {
      // 软链本身不复制数据，跨设备时改用「先删后建」
      const link = path.relative(path.dirname(abs), dir);
      removeTreeNoFollowSync(abs, { fs });
      linkDirSync(dir, abs);
      return version;
    }
    /* Windows 非管理员替换实体目录同样返回 EPERM（不只是 EISDIR）：
       以前这条落到最后一行「切换失败（EPERM）」，用户只看到错误码，
       既不知道该先 migrate，也不知道可能是目录被宿主占用。 */
    if (error?.code === "EPERM") {
      throw new Error(
        `切换失败：没有权限替换 ${abs}。两种可能：(1) 它是实体目录而不是软链 —— 先跑一次 migrate() 把它纳管，再切换；(2) 目录或文件正被 DSH/编辑器占用 —— 先完全退出宿主再试。`
      );
    }
    if (error?.code === "EISDIR" || error?.code === "ENOTEMPTY" || error?.code === "EEXIST") {
      throw new Error(
        `切换失败：${abs} 是实体目录而不是软链。先跑一次 migrate() 把它纳管，再切换。`
      );
    }
    throw new Error(`切换失败（${error?.code || error?.message}）`);
  }
  return version;
}

/**
 * 把已有实体目录迁移成容器布局。
 * 原目录整体搬进 versions/<version>/，原位置替换成软链。
 * @param {string} pluginPath
 * @param {string} version
 */
export function migrate(pluginPath, version) {
  const abs = path.resolve(pluginPath);
  if (isManaged(abs)) return { migrated: false, version: currentVersion(abs) };
  const dest = path.join(versionsRoot(abs), version);
  fs.mkdirSync(versionsRoot(abs), { recursive: true });
  if (fs.existsSync(dest)) throw new Error(`容器里已有 ${version}，拒绝迁移覆盖`);
  const r = movePath(abs, dest);
  linkDirSync(dest, abs);
  return { migrated: true, version, crossDevice: r.copied };
}
