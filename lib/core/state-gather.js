/**
 * Panel state aggregation and auto-apply hold state,
 * extracted from lib/core.js.
 */
import path from "node:path";
import { hostFs as fs } from "../extract-asar.js";
import { atomicWriteSync } from "./fs-atomic.js";
import * as desktop from "../desktop.js";
import { adapterFor, detectSurface } from "../surface.js";
import { listDesktopCommandRuntimeDirs } from "./host-discovery.js";
import { findAiBase, findDshHome, findShimDir, findDesktopShimDir } from "./host-resolve.js";
import { ALL_PATCHES } from "../core.js";
import { targetFiles } from "./target-files.js";
import { patchStatus, hasBackup } from "./apply-status.js";
import { patchAppliesHere } from "./patch-match.js";
import { groupPatchesForDisplay, tallyDisplayPatches } from "./patch-display.js";
import { shimFileStatus } from "./shim-patch.js";
import { sealedAsarHandoff, sealedAsarHandoffForAiBase } from "./asar-handoff.js";
import { asarArchiveIsFile } from "../extract-asar.js";
import { findOverrideFile } from "./override-prompt.js";
import { getHooksDenySettings } from "./io-hooks.js";
import { RETIRED_IN } from "../patch-retired-data.js";
import { overrideStatus, isUserCustomizedOverrideSync } from "./override-store.js";

/** @typedef {{id?:string|number,file?:string|string[],markers?:string[],forbid?:string[],markersAny?:boolean,marker?:string,replace?:string,replacements?:Array<{pattern:string|RegExp,replace?:string,alternatives?:string[]}>,patterns?:Array<string|RegExp>,skipIfMarked?:boolean,optional?:boolean,strictFiles?:boolean,softSettle?:boolean,surfaces?:string[],layer?:string,name?:string,patch_id?:string|number,retiredIn?:string,mainAnchor?:string}} PatchShape */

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
