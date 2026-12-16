/**
 * 安全删树：只删目录项，绝不进入符号链接/junction 指向的内容。
 *
 * 为什么不能直接用 `fs.rmSync(p, {recursive:true})`：
 *  - 传进去一个 `/` 或 `C:\` 会把整个盘删掉。本插件的删除路径里有一部分来自
 *    配置、环境变量、宿主返回的目录，不能假设它们一定是对的。
 *  - 目标目录里若有一个指向 `~` 的符号链接，跟随进去删就是把用户主目录清了。
 *    `rmSync` 的 recursive 在多数平台不会跟随符号链接，但这条**不该靠默认行为赌**，
 *    而且 Windows junction 的行为与符号链接不同。
 *
 * 三条硬规则：
 *  1. 拒绝文件系统根（`/`、`C:\`）与空路径。
 *  2. 逐级 `lstat`，遇到符号链接/junction **只解链，不进去**。
 *  3. EBUSY / EPERM / ENOTEMPTY 这类"暂时被占用"的错误可重试；其它错误照抛。
 */

import fs from "node:fs";
import nodeFs from "node:fs";
import path from "node:path";

const RETRYABLE = new Set(["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"]);

/** 同步睡眠：Atomics.wait 不占 CPU；不支持时直接返回（宁可立即重试也不空转）。 */
/** @param {number} ms */
function sleepSync(ms) {
  try {
    if (typeof SharedArrayBuffer === "function" && typeof Atomics === "object") {
      const sab = new SharedArrayBuffer(4);
      Atomics.wait(new Int32Array(sab), 0, 0, Math.max(0, Math.floor(ms)));
    }
  } catch { /* 拿不到就立即重试 */ }
}

/** Windows 上 lstat 的 isSymbolicLink() 对 junction 也返回 true（Node ≥ 18），够用。 */
/** @param {any} st @returns {boolean} */
function isLinkStat(st) {
  return Boolean(st && typeof st.isSymbolicLink === "function" && st.isSymbolicLink());
}

/**
 * 删一个目录树，不跟随符号链接。
 * @param {string} target
 * @param {{fs?:any, maxRetries?:number, retryDelayMs?:number, onError?:(p:string,e:any)=>void}} [options]
 * @returns {{removed:number, skipped:number, linked:number}}
 */
export function removeTreeNoFollowSync(target, options = {}) {
  const io = options.fs || fs;
  const maxRetries = Number.isFinite(options.maxRetries) ? Math.max(0, /** @type {number} */ (options.maxRetries)) : 2;
  const retryDelayMs = Number.isFinite(options.retryDelayMs) ? Math.max(0, /** @type {number} */ (options.retryDelayMs)) : 50;
  const stats = { removed: 0, skipped: 0, linked: 0 };

  if (typeof target !== "string" || target.trim() === "") {
    throw new Error("removeTree: 目标为空，拒绝执行");
  }
  const root = path.resolve(target);
  /* 规则 1：文件系统根 */
  if (root === path.parse(root).root) {
    throw new Error(`removeTree: 拒绝删除文件系统根 ${root}`);
  }

  /** @param {() => any} fn @param {string} p */
  const withRetry = (fn, p) => {
    /** @type {any} */
    let last = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try { return fn(); } catch (e) {
        last = e;
        const err = /** @type {any} */ (e)
        const code = String(err && err.code || "");
        if (!RETRYABLE.has(code) || attempt === maxRetries) break;
        /* 同步函数里等一个间隔：**不能用空转**（while + Date.now 会把事件循环占满，
           在手机上表现为整体卡顿）。用 Atomics.wait 做真正的阻塞睡眠；
           环境不支持（没有 SharedArrayBuffer）时退化为立即重试，绝不空转。 */
        if (retryDelayMs > 0) sleepSync(retryDelayMs);
      }
    }
    if (typeof options.onError === "function") { options.onError(p, last); return undefined; }
    throw last;
  };

  /** @param {string} p */
  const walk = (p) => {
    let st;
    try {
      st = io.lstatSync(p);
    } catch (e) {
      const err = /** @type {any} */ (e)
      if (err && err.code === "ENOENT") { stats.skipped += 1; return; }
      throw e;
    }

    /* 规则 2：符号链接/junction 只解链 */
    if (isLinkStat(st)) {
      withRetry(() => io.unlinkSync(p), p);
      stats.linked += 1;
      return;
    }

    if (st.isDirectory()) {
      let entries = [];
      try {
        entries = io.readdirSync(p);
      } catch (e) {
        const err = /** @type {any} */ (e)
        if (err && err.code === "ENOENT") { stats.skipped += 1; return; }
        throw e;
      }
      for (const name of entries) walk(path.join(p, name));
      /* hostFs 白名单里没有 rmdirSync（官方升级清 prev 目录时传入的就是它）：
         直接调会 TypeError 被上层 catch 吞掉 —— 文件删了、空目录留下，
         被掏了一半的 prev 还可能被当成"可用旧目录"放回去。 */
      const rmdir = typeof io.rmdirSync === "function"
        ? io.rmdirSync.bind(io)
        : nodeFs.rmdirSync.bind(nodeFs);
      withRetry(() => rmdir(p), p);
      stats.removed += 1;
      return;
    }

    withRetry(() => io.unlinkSync(p), p);
    stats.removed += 1;
  };

  walk(root);
  return stats;
}

/**
 * 在删除前做一次"这个路径看着合理吗"的粗筛。
 * 用于路径来自配置/环境变量、又没法完全信任的场景：路径层级太浅时拒绝。
 * @param {string} target
 * @param {{minDepth?:number}} [opts]
 */
export function assertRemovable(target, opts = {}) {
  const minDepth = Number.isFinite(opts.minDepth) ? Math.max(1, /** @type {number} */ (opts.minDepth)) : 2;
  if (typeof target !== "string" || !target.trim()) throw new Error("路径为空");
  const abs = path.resolve(target);
  if (abs === path.parse(abs).root) throw new Error(`拒绝删除文件系统根：${abs}`);
  const parts = abs.split(path.sep).filter(Boolean);
  if (parts.length < minDepth) throw new Error(`路径层级过浅（${parts.length} < ${minDepth}），拒绝删除：${abs}`);
  return abs;
}
