/**
 * 递归复制（同步 + 异步）。
 *
 * 为什么不用 fs.cpSync / fsp.cp：Node 22 的递归 cp 在部分 Windows 环境（%TEMP%、
 * 带文件过滤驱动的卷）直接 EIO，安装/更新/卸载备份会整条链路失败。
 * 这里逐文件复制，符号链接尽量保留，失败只影响单个文件。
 */
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";

/** @typedef {{filter?:(name:string, entry:import('node:fs').Dirent)=>boolean}} CopyTreeOptions */

/** @param {string} from @param {string} to @param {CopyTreeOptions} [options] @returns {void} */
export function copyTreeSync(from, to, options = {}) {
  const st = fs.lstatSync(from);
  if (st.isDirectory()) {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (options.filter && !options.filter(entry.name, entry)) continue;
      copyTreeSync(path.join(from, entry.name), path.join(to, entry.name), options);
    }
    return;
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (st.isSymbolicLink()) {
    try {
      const link = fs.readlinkSync(from);
      try { fs.unlinkSync(to); } catch { /* 不存在 */ }
      fs.symlinkSync(link, to);
      return;
    } catch { /* 退化成普通文件 */ }
  }
  fs.copyFileSync(from, to);
}

/** @param {string} from @param {string} to @param {CopyTreeOptions} [options] @returns {Promise<void>} */
export async function copyTree(from, to, options = {}) {
  const st = await fsp.lstat(from);
  if (st.isDirectory()) {
    await fsp.mkdir(to, { recursive: true });
    const entries = await fsp.readdir(from, { withFileTypes: true });
    for (const entry of entries) {
      if (options.filter && !options.filter(entry.name, entry)) continue;
      await copyTree(path.join(from, entry.name), path.join(to, entry.name), options);
    }
    return;
  }
  await fsp.mkdir(path.dirname(to), { recursive: true });
  if (st.isSymbolicLink()) {
    try {
      const link = await fsp.readlink(from);
      try { await fsp.unlink(to); } catch { /* 不存在 */ }
      await fsp.symlink(link, to);
      return;
    } catch { /* 退化成普通文件 */ }
  }
  await fsp.copyFile(from, to);
}
