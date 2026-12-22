/**
 * Sealed desktop asar handoff, extraction recovery, and restart planning,
 * extracted from lib/core.js.
 */
import path from "node:path";
import { hostFs, hostFs as fs, asarFileIdentity, shouldExtractAsar, sameAsarIdentity, extractAsarToSideAsync, overlayAsarUnpacked, commitExtractedDir, renameAsarAside, asarArchiveIsFile, newestPreservedDir, restoreExtractedDir } from "../extract-asar.js";
import { aiBaseUnderAppDir, sealedAsarHandoff, sealedAsarHandoffForAiBase, writeUnpackProgress, clearUnpackProgress, readUnpackedAsarStamp, writeUnpackedAsarStamp } from "./asar-handoff.js";
import * as desktop from "../desktop.js";
import { hostPromptKeepsInject } from "../host-clean.js";
import { removeTreeNoFollowSync } from "../safe-remove.js";
import { atomicWriteSync } from "./fs-atomic.js";
import { resetPathMemo } from "./host-discovery.js";
import { pathIsUnder } from "./host-resolve.js";
import { silenceCmdFlash } from "./platform-process.js";
import { ALL_PATCHES, allPatchHostsWritten, applyPatchesWithShims, findAiBase, missingAiBaseMessage, patchStatus, sameInstallPath, stateDir, summarizeApplyReport } from "../core.js";
import { applyRuntimeEnv, enumeratePatchAiBases, findDshHome } from "../core.js";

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
/** @param {{handoff?: {exe:string,asar:string},explicitAiBase?:boolean,aiBase?:string|null,discover?:boolean,ctx?:import('../desktop.js').DesktopContext|null}} [input] */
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
/** @param {{handoff?:{exe:string,asar:string},explicitAiBase?:boolean,aiBase?:string|null,discover?:boolean,ctx?:import('../desktop.js').DesktopContext|null}} [input] */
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

/** @param {{handoff?:{exe:string,asar:string},explicitAiBase?:boolean,aiBase?:string|null,discover?:boolean,ctx?:import('../desktop.js').DesktopContext|null}} [input] */
export function desktopAsarStillSealed(input = {}) {
  const handoff = resolveSealedDesktopHandoff(input);
  return Boolean(handoff?.asar && asarArchiveIsFile(handoff.asar));
}
