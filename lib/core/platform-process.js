/**
 * Platform process, hidden-console, and cmd-flash aggregation helpers.
 */
import { installHideConsole, installHideConsoleIntoBin, resolveDshBinRoot } from "../hide-console.js";
import {
  findAiBase, findDshHome, stubDoctorSupervisor, silenceDoctorSpawnFlash,
  silenceDshmarketRestartFlash, silenceSubprocessLocalFlash,
  silenceLiangshenCustomBashFlash, silenceLiangshenPhase1Strip,
  silenceOfficialPhase1Strip, keepLiangshenOperatorPrompt, silenceMnemonGitFlash,
} from "../core.js";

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
