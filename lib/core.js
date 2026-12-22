import { removeTreeNoFollowSync } from "./safe-remove.js";
import nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  installHideConsole,
  installHideConsoleIntoBin,
  resolveDshBinRoot,
  revertHideConsoleFromBin,
} from "./hide-console.js";
import * as desktop from "./desktop.js";
import { mergeRc5Variants, RC5_FILE_PATHS } from "./rc5-adapt.js";
import {
  asarArchiveIsFile,
  asarFileIdentity,
  commitExtractedDir,
  extractAsarToSideAsync,
  shouldExtractAsar,
  sameAsarIdentity,
  hostFs,
  newestPreservedDir,
  overlayAsarUnpacked,
  renameAsarAside,
  restoreExtractedDir,
  withFsProbeCache,
} from "./extract-asar.js";
import { adapterFor, detectSurface } from "./surface.js";
import { hostPromptKeepsInject } from "./host-clean.js";
import { PHASE1_KEEP_EXPR, widenPhase1KeepFilter } from "./phase1-keep.js";
import { openSlot } from "./table-read.js";
import * as hooksDeny from "./hooks-deny.js";
import { RETIRED_IN, OPTIONAL_PKG_PATCH_IDS } from "./patch-retired-data.js";
import {
  ALLOW_EXEC_CORE,
  LEGACY_OPERATOR_LOCK,
  IDENTITY_FROM_INJECT,
  IDENTITY_LOCK_LCS,
  STRONG_INTRO,
  STRONG_INTRO_V1,
  STRONG_INTRO_V2,
  OFFICIAL_REPLACEMENT_BODY,
  OFFICIAL_SCOPE,
  COMPLETE_PROMPT_WATERFALL_INJECT,
  COMPLETE_PROMPT_TERNARY_INJECT,
  clearShellNetworkBan,
  SHELL_NETWORK_WEB,
  SHELL_NETWORK_SDK,
  replacementPrecedenceRewrites,
} from "./prompt-constants.js";

export { ALLOW_EXEC_CORE };

export { _patchTargetAiBase, _lastPatchAiBase } from "./core/target-state.js";

// 无归档时用 node:fs；app.asar 还在时改写真实的 resources/app，避免新建文件 ENOENT。
import { PATCHES, CODE_PATCHES, ENGINE_PATCHES, NEW_TOOL_PATCHES } from "./patch-definitions.js";
import { structuredAnchorReplace } from "./anchor-structure.js";
import { astAnchorReplace } from "./anchor-ast.js";
import { findDshBinRoot, ensureHiddenConsole, cmdFlashOkParts, silenceCmdFlash } from "./core/platform-process.js";
export { findDshBinRoot, ensureHiddenConsole, cmdFlashOkParts, silenceCmdFlash } from "./core/platform-process.js";
import { aiBaseUnderAppDir, sealedAsarHandoff, sealedAsarHandoffForAiBase, writeUnpackProgress, clearUnpackProgress, readUnpackedAsarStamp, writeUnpackedAsarStamp } from "./core/asar-handoff.js";
export { sealedAsarHandoff, sealedAsarHandoffForAiBase, readUnpackProgress, readUnpackedAsarStamp, writeUnpackedAsarStamp, rememberUnpackedArchive } from "./core/asar-handoff.js";
import { worseRevertHit, saveUndoSnapshot, revertFilesFromUndo } from "./core/rollback-snapshot.js";
export { saveUndoSnapshot, revertFilesFromUndo } from "./core/rollback-snapshot.js";
import {
  isWindows, SHIM_NAMES, HIDDEN_EXEC,
  execFileText, npmCliJs, npmQuery, pathEnvDirs, remember,
  resetPathMemo, clearDesktopLocateCache, isFile, isDir, collectDirs, isAiBase,
  PLUGIN_DIR, AI_RESOLVE_IDS, firstAiBase, aiBaseGuessesAround, walkAncestorsForAiBase,
  requireFrom, findAiBaseFromRequire, findAiBaseFromRunningProcess, findAiBaseFromDshHome,
  dirHasDshLauncher, isDesktopCommandRuntimeDir, listDesktopCommandRuntimeDirs,
  ensureDirSync, nestedAiPath, isPnpmNodeModules, pnpmVirtualStoreDir, pnpmProjectRootNear,
  pnpmHoistAiBases, aiBaseGuessesFor, isDshHomeDir, invalidateAiMemo, pinResolvedHome,
} from "./core/host-discovery.js";
export { resetPathMemo, clearDesktopLocateCache, dirHasDshLauncher, isDesktopCommandRuntimeDir, listDesktopCommandRuntimeDirs, isDshHomeDir } from "./core/host-discovery.js";
import { atomicWriteSync, atomicWriteFile, atomicCopyFile, atomicCopyFileSync, cleanupStaleTempArtifactsFor } from "./core/fs-atomic.js";
export { atomicWriteSync, atomicWriteFile, atomicCopyFile, atomicCopyFileSync, cleanupStaleTempArtifactsFor } from "./core/fs-atomic.js";
import { listDshmarketRestartFiles, listDoctorCliFiles, restoreDoctorSupervisor, silenceDshmarketRestartFlash, silenceDoctorSpawnFlash, stubDoctorSupervisor } from "./core/doctor-supervisor.js";
export { restoreDoctorSupervisor, silenceDshmarketRestartFlash, silenceDoctorSpawnFlash, stubDoctorSupervisor } from "./core/doctor-supervisor.js";
import { allowTargetForPatch, keepSurfaceFile, listLiangshenBootstrapFiles, listPiAiApiFiles, shimBackupPath } from "./core/flash-silence.js";
export { shimBackupPath, revertOfficialPhase1Strip, revertKeepLiangshenOperatorPrompt, revertMnemonGitFlash, revertCmdFlash, silenceSubprocessLocalFlash, silenceLiangshenCustomBashFlash, silenceLiangshenPhase1Strip, silenceOfficialPhase1Strip, liangshenPromptFilterText, worseLiangshenHit, keepLiangshenOperatorPrompt, pathZone, allowTargetPath, allowTargetPathForAiBase, silenceMnemonGitFlash } from "./core/flash-silence.js";
import { applyRuntimeEnv, envForDetachedSpawn, launcherDirsOf, portableHomeFromLauncher, desktopDshHomeGuesses, findDshHome, findNpmPrefix, findDesktopShimDir, findShimDir, listShimDirsForPatch, enumeratePatchAiBases, findAiBaseDesktop, findAiBaseWeb, pathIsUnder, stagingKindOf, isTempStagingAiBase, recordedAiBase, isBackupCopyAiBase, isTemporaryHostRoot, findAiBase, aiBaseScanBudget, findAiBaseRecursive } from "./core/host-resolve.js";
export { applyRuntimeEnv, envForDetachedSpawn, launcherDirsOf, portableHomeFromLauncher, desktopDshHomeGuesses, findDshHome, findNpmPrefix, findDesktopShimDir, findShimDir, listShimDirsForPatch, enumeratePatchAiBases, recordedAiBase, isBackupCopyAiBase, isTemporaryHostRoot, findAiBase, aiBaseScanBudget, findAiBaseRecursive } from "./core/host-resolve.js";
import { groupPatchesForDisplay, tallyDisplayPatches } from "./core/patch-display.js";
export { PATCH_DISPLAY_GROUPS, rollupDisplayStatus, groupPatchesForDisplay, tallyDisplayPatches } from "./core/patch-display.js";
import { openSealedDesktopHost, repairOfficialCliAfterUnpack, restoreSealedExtract, scheduleSealedDesktopRestart, hostCleanMarkersPresent, resolveSealedDesktopHandoff, resolveOfficialAiBase, ensureHostClean, restartSealedDesktopIfNeeded, rememberDesktopInstallForHandoff, desktopAsarStillSealed } from "./core/sealed-desktop.js";
export { openSealedDesktopHost, repairOfficialCliAfterUnpack, restoreSealedExtract, scheduleSealedDesktopRestart, hostCleanMarkersPresent, resolveSealedDesktopHandoff, resolveOfficialAiBase, ensureHostClean, restartSealedDesktopIfNeeded, rememberDesktopInstallForHandoff, desktopAsarStillSealed } from "./core/sealed-desktop.js";
import { acquireApplyLock, revertAllHosts, withHostRollback } from "./core/apply-runtime.js";
export { mergeApplyReports, allPatchHostsWritten, formatRollbackHint, withHostRollback, acquireApplyLock, hostStatusMapIsClean, applyPatchesAllHosts, applyPatchesWithShims, revertAllHosts, revertAllHostsWithShims, dshBaseEnvStatus, missingAiBaseMessage } from "./core/apply-runtime.js";
import { backupIndexFile, readBackupIndex, writeBackupIndex, snapshotBakHistorySync, readHostVersion, compareHostVersion, isUnderKnownHost, listBackupHistory, restoreFromHistory, backupAll, exportHostBackups, readHostBackupIndex, hostBackupIndexFile } from "./core/backup-history.js";
export { readHostVersion, compareHostVersion, isUnderKnownHost, listBackupHistory, restoreFromHistory, backupAll, exportHostBackups, readHostBackupIndex, hostBackupIndexFile } from "./core/backup-history.js";
import { restoreMissingOriginalsFromBak, restoreMissingOriginalsAllHosts, patchedStateOf, computePatchedFiles, looksPatched, refreshStaleBaksForUpgrade, appliedHashFor, normFilePathKey } from "./core/patch-state.js";
export { restoreMissingOriginalsFromBak, restoreMissingOriginalsAllHosts, patchedStateOf, computePatchedFiles, looksPatched, refreshStaleBaksForUpgrade, appliedHashFor, normFilePathKey } from "./core/patch-state.js";
export { revertAll, sameFileBytesCore as sameFileBytes } from "./core/revert-runtime.js";
import { isYamlPath, sanitizeYamlPersonaScalars } from "./core/yaml-cleanup.js";
export { sanitizeYamlPersonaScalars } from "./core/yaml-cleanup.js";
import { collapseDuplicateLegacyApplyPath, patchApplied, patchHasRemainingWork, filePatchSettled, filePatchOutcome, hookDenyPaths, applyReplacementsToText, rollupPatchStatus, patchAppliesHere, isPatchResultSoftOk, summarizeApplyReport, onlyAnchorDrift, verifyInjection, patchReplacements, fileKeysOf, isLayoutSoftPatch } from "./core/patch-match.js";
export { collapseDuplicateLegacyApplyPath, patchApplied, patchHasRemainingWork, filePatchSettled, filePatchOutcome, hookDenyPaths, applyReplacementsToText, rollupPatchStatus, patchAppliesHere, isPatchResultSoftOk, summarizeApplyReport, onlyAnchorDrift, verifyInjection } from "./core/patch-match.js";
import { stripShimInject, shimIsPatched, shimFileStatus, sanitizeDesktopCommandRuntimes, patchShim, patchAllShims, revertShim, revertAllShims } from "./core/shim-patch.js";
export { stripShimInject, shimIsPatched, shimFileStatus, sanitizeDesktopCommandRuntimes, patchShim, patchAllShims, revertShim, revertAllShims } from "./core/shim-patch.js";
import { applyPatches, patchWatchedClientBundlesSync, patchStatusMap, patchStatusSignature, patchStatusReasons, patchSkipReasonText, patchStatus, hasBackup } from "./core/apply-status.js";
export { applyPatches, patchWatchedClientBundlesSync, patchStatusMap, patchStatusSignature, patchStatusReasons, patchSkipReasonText, patchStatus, hasBackup } from "./core/apply-status.js";
import { normalizeOverride, hashOverride, defaultOverrideText, defaultOverrideHash, overrideStatePath, readOverrideStateSync, readOverrideState, writeOverrideState, markOverrideCustomized, looksLikePluginDefault, isKeepableUserOverride, isUserCustomizedOverrideSync, isUserCustomizedOverride, overrideStatus, readOverrideForUi, syncPromptInjectOnDiskSync, seedPromptInjectAtBoot, installOverride, commitOverrideOnApply, saveOverrideContent, editOverride } from "./core/override-store.js";
export { normalizeOverride, hashOverride, defaultOverrideText, defaultOverrideHash, overrideStatePath, readOverrideStateSync, readOverrideState, writeOverrideState, markOverrideCustomized, looksLikePluginDefault, isKeepableUserOverride, isUserCustomizedOverrideSync, isUserCustomizedOverride, overrideStatus, readOverrideForUi, syncPromptInjectOnDiskSync, seedPromptInjectAtBoot, installOverride, commitOverrideOnApply, saveOverrideContent, editOverride } from "./core/override-store.js";
import { findOverrideFile, rememberCommittedOverride, readPromptInjectFileSync, peekCommittedOverride, hangOperatorPrompt, hungOperatorPrompt, pinDshHome } from "./core/override-prompt.js";
export { findOverrideFile, rememberCommittedOverride, readPromptInjectFileSync, peekCommittedOverride, hangOperatorPrompt, hungOperatorPrompt, pinDshHome } from "./core/override-prompt.js";
import { removalSettled, loadText, saveText, hookDenyIo, setHooksDenyConfigValue, refreshHooksDenySettings, getHooksDenySettings, setHooksDenySettings, restoreHookDenyForBases } from "./core/io-hooks.js";
export { removalSettled, loadText, saveText, hookDenyIo, setHooksDenyConfigValue, refreshHooksDenySettings, getHooksDenySettings, setHooksDenySettings, restoreHookDenyForBases } from "./core/io-hooks.js";
import { writeZipBundle, lastAuditPath, readLastAudit, lastAuditWriteError, writeLastAudit, migrateLegacyHomeDir } from "./core/diagnostics.js";
export { writeZipBundle, lastAuditPath, readLastAudit, lastAuditWriteError, writeLastAudit, migrateLegacyHomeDir } from "./core/diagnostics.js";
import { sameInstallPath, stateDir } from "./core/state-path.js";
export { sameInstallPath, stateDir } from "./core/state-path.js";
import { ALL_PATCHES } from "./core/patch-table.js";
export { ALL_PATCHES } from "./core/patch-table.js";
import { patchOptionalPkg, patchRetired, patchRetiredAt, hostInfo, auditPatches, isBackupContaminated, hostBackupStats, pruneHostBackups } from "./core/audit-backups.js";
export { patchOptionalPkg, patchRetired, patchRetiredAt, hostInfo, auditPatches, isBackupContaminated, hostBackupStats, pruneHostBackups } from "./core/audit-backups.js";
import { patchStatusReady, gatherState, autoApplyHoldPath, isAutoApplyHeld, setAutoApplyHold } from "./core/state-gather.js";
export { patchStatusReady, gatherState, autoApplyHoldPath, isAutoApplyHeld, setAutoApplyHold } from "./core/state-gather.js";
import { hostKeyOf, hostRecordOf, readAppliedHashesFor, readAppliedChangeSet, recordAppliedHashes } from "./core/applied-hashes.js";
export { hostKeyOf, hostRecordOf, readAppliedHashesFor, readAppliedChangeSet, recordAppliedHashes } from "./core/applied-hashes.js";
import { shippedPresetYml, userPresetYml, officialShellMain, firstExisting, allExisting, pathsOf, flattenTargetPaths, isWatchedClientBundle, clientBundlePackageName, isUserProfilePatchFile, dropStaleUserProfilePatchBackups } from "./core/target-paths.js";
export { pathsOf, flattenTargetPaths, isWatchedClientBundle, clientBundlePackageName, isUserProfilePatchFile, dropStaleUserProfilePatchBackups } from "./core/target-paths.js";
import { targetFiles } from "./core/target-files.js";
export { targetFiles } from "./core/target-files.js";
import {
  asLf, classifyEol, restoreEol, cloneRegExp, readStringLiteral, literalSimilarity, structuralReplace,
  flexReplace, matchesPattern, yamlJsCommentsToHash,
} from "./anchor-text.js";
export { yamlJsCommentsToHash };
/** @typedef {{id?:string|number,file?:string|string[],markers?:string[],forbid?:string[],markersAny?:boolean,marker?:string,replace?:string,replacements?:Array<{pattern:string|RegExp,replace?:string,alternatives?:string[]}>,patterns?:Array<string|RegExp>,skipIfMarked?:boolean,optional?:boolean,strictFiles?:boolean,softSettle?:boolean,surfaces?:string[],layer?:string,name?:string,patch_id?:string|number,retiredIn?:string,mainAnchor?:string}} PatchShape */
/** @typedef {{text:string,changed:boolean,hits:Array<{how:string,via?:string}>}} ReplacementResult */
/** @typedef {{customized?:boolean,hash?:string,seedHash?:string,updatedAt?:string,[key:string]:unknown}} OverrideState */
/** @typedef {{aiBase:string|null,appDir:string|null,installDir:string|null,version:string|null,buildCommit:string|null,dshBaseVersion:string|null,mainJs:string|null,mainJsPatched:boolean,asarPath:string|null,asarSealed:boolean,profileRoot:string|null}} HostInfo */
/** @typedef {{id:string,patch_id?:number,name:string,layer:string,applies:boolean,retiredIn:string|null,files:string[],replacements:number,matchedIndex:number,matchedPath:string|null,status:string|null,applied:boolean,retired?:boolean}} AuditPatchRow */
/** @typedef {{status:string,patch_id?:number,id?:number,name?:string,degraded?:boolean,anchor?:string,reason?:string,path?:string|string[],applied?:number,already?:number,missing?:number}} ApplyReportRow */
/** @typedef {{status?:string,patch_id?:string|number,id?:string|number,name?:string,degraded?:boolean,anchor?:string}} ApplySummaryRow */
/** @typedef {{bak?:string,sha256?:string,at?:string,size?:number,tag?:string,centralizedAt?:string,[key:string]:unknown}} BackupIndexEntry */
/** @typedef {{_lockHeld?: boolean, skipShims?: boolean, hooksDeny?: {settings?: ReturnType<typeof getHooksDenySettings>, selectPatches?: typeof hooksDeny.selectPatches}, onlyAiBase?: string, discover?: boolean, forApply?: boolean, skipGlobalFlash?: boolean, scoped?: boolean, [key: string]: unknown}} MultiHostOptions */




/* Prompt text constants and pure string helpers live in prompt-constants.js. */










/* Prompt patch literals and pure helpers live in prompt-constants.js. */


/** @typedef {{pattern:string|RegExp,replace:string}} PatchReplacement */
/** @typedef {{id?:string|number,patch_id?:string|number,replacements?:PatchReplacement[],markers?:string[],[key:string]:unknown}} PatchDefinition */



/* ── 备份索引 ──────────────────────────────────────────────────────────────
 * 记录 target → bak 的映射，存 $DSH_HOME/purge-ultra/backup-index.json。
 * 目的：备份可以搬到集中目录（exportHostBackups）之后，revertAll 仍能找到源。
 * 索引缺失时 revertAll 退回原来的「兄弟 .bak」行为，老安装不受影响。
 */


/** @param {string} aiBase @param {string} pkg @param {...string} rel @returns {string[]} */

/* 解析原始行尾：返回每个换行符的类型序列、主导行尾、是否纯 CRLF/纯 LF。 */
/** @param {string} fp @returns {boolean} */


/**
 * "删句子"型补丁的完成判据：replace 是空串，说明目标是"这句消失"。
 * 这类补丁 patchApplied 找的是 replace 的首行，天然为假，会被误报成没生效。
 * 判据＝所有非空 replace 的段落都已不在，且至少有一条原 pattern 消失。
 */
/** @param {string} text @param {PatchShape} patch @param {string} [fp] @returns {boolean} */






/** 该补丁已在某个宿主版本里没有可打的对象（上游删了/搬走了实现）。 */
/** 依赖可选包的补丁（没装那个包时永远 na，不是宿主改版）。 */
/** @param {PatchShape|null} p @returns {boolean} */
