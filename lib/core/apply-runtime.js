/**
 * Multi-host apply/revert orchestration, locks, and rollback helpers,
 * extracted from lib/core.js.
 */
import path from "node:path";
import nodeFs from "node:fs";
import * as desktop from "../desktop.js";
import * as hooksDeny from "../hooks-deny.js";
import { adapterFor, detectSurface } from "../surface.js";
import { asarArchiveIsFile } from "../extract-asar.js";
import { isAiBase } from "./host-discovery.js";
import { findDshHome, enumeratePatchAiBases } from "./host-resolve.js";
import { hostCleanMarkersPresent, resolveOfficialAiBase } from "./sealed-desktop.js";
import { silenceCmdFlash } from "./platform-process.js";
import { ALL_PATCHES, applyPatches, backupAll, findAiBase, getHooksDenySettings, isBackupCopyAiBase, patchAllShims, patchStatusMap, recordedAiBase, restoreHookDenyForBases, revertAll, revertAllShims, stateDir, summarizeApplyReport } from "../core.js";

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
