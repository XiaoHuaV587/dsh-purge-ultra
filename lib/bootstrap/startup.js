/**
 * Startup self-check, installed-patch settling, auto-apply, and restart scheduling,
 * extracted from lib/index.js.
 */
import * as core from "../core.js";
import * as desktop from "../desktop.js";
import * as hostctl from "../host.js";
import * as reapply from "../reapply.js";
import * as startupGuard from "../startup-guard.js";
import * as startupSelfcheck from "../startup-selfcheck.js";
import * as updater from "../update.js";
import * as officialUpdate from "../official-update.js";
import { settleMayRestart } from "../settle-policy.js";
import { revertAndFinalize } from "./purge-command.js";
import { log, pluginRootOf, purgeLog } from "../index.js";
import { setBootFullQuit } from "./runtime-state.js";
import { pluginVersion } from "./status-report.js";
import * as refusalEval from "../refusal-eval.js";
import { createRefusalEvalRuntime } from "../refusal-eval.js";

/** @typedef {{patch_id?: string|number, name?: string, aiBase?: string, [key: string]: unknown}} VerifyEntry */
/** @typedef {{ok?: boolean, checked?: number, missing?: VerifyEntry[], gatesMissing?: VerifyEntry[], [key: string]: unknown}} VerifyResult */
/** @typedef {{base: string, v: VerifyResult}} HostVerifyResult */
/** @typedef {{base: string, error: string}} HostVerifyFailure */
/** @typedef {{type: string, seq?: number, data?: {id?: string|number, message?: unknown, turnEnds?: {error?: {message?: unknown, code?: unknown}|string}}}} EvalEvent */
/** @typedef {{id?: string, snapshotEvents?: () => EvalEvent[], events?: EvalEvent[], on?: (event: string, callback: () => void) => (() => void)|null}} EvalSession */
/** @typedef {{id?: string, session?: EvalSession, followup?: (message: unknown) => unknown, inject?: (message: unknown) => unknown}} EvalAgent */
/** @typedef {{ok: false, error: string}|({ok: true, rows: unknown[]} & ReturnType<typeof refusalEval.renderResult>)} EvalRunResult */
/** @typedef {{ok: false, error: string}|{ok: true, run: (options: Parameters<ReturnType<typeof createRefusalEvalRuntime>["run"]>[0]) => Promise<EvalRunResult>}} EvalRuntime */
/** @typedef {{get?: (name: string) => unknown}} EvalContext */
/** @typedef {{get?: (name: string) => unknown, await?: () => {then?: (resolve: () => void, reject: () => void) => unknown}}} WatchHost */
/** @typedef {{inject?: (services: string[], callback: (host: WatchHost) => void) => void}} WatchContext */
/** @typedef {{surface: string, dsh_home: string, desktop_install?: string, ai_base?: string, files: Record<string, string|string[]>, shim_dir?: string, desktop_runtimes?: string[], has_backup: boolean, override_path: string, override_status: string, asar_still_sealed?: boolean, display_patches?: Array<{id: number|string, status?: string, layer?: string}>, patch_status?: Record<number, string>, shim_cmd: string, shim_ps1: string, shim_bin: string}} StatusState */
/** @typedef {{mode: string, taskKind: string, lastRole: string, isSubagent: boolean}} AssembleDecision */
/** @typedef {{set: (session: unknown, preset: string) => unknown, permissionState?: (session: unknown) => {preset?: string}|null}} PermissionService */
/** @typedef {{agent?: {id?: string, options?: {provider?: string}, session?: {id?: string, sessionId?: string, key?: string, preset?: string, header?: {id?: string, preset?: string, presetId?: string, cwd?: string, origin?: string}}}, modelSelection?: {provider?: string}}} SessionContext */
/** @typedef {{systemPrompt: {section: (section: unknown) => unknown}}} PromptSectionHost */
/** @typedef {{systemPrompt?: {ctx?: PromptSectionHost, section?: (section: unknown) => unknown}, effect?: (fn: () => () => void) => unknown}} PromptSectionContext */
/** @typedef {{enabled?: unknown, promptLayers?: boolean, layerSpread?: string, capabilityProtocol?: boolean, stripMnemon?: boolean, driftReset?: boolean, autoBoost?: boolean, postPromptEnabled?: boolean, postPrompt?: string, postPromptOrder?: number, excludePresets?: unknown, excludeSessions?: unknown, layers?: unknown}} PromptPluginConfig */
/** @typedef {{messages?: unknown[], [key: string]: unknown}} PreStepDecision */
/** @typedef {{on: (event: string, callback: Function, options?: Record<string, unknown>) => unknown, effect: (fn: () => unknown) => unknown, get?: (name: string, create?: boolean) => unknown, [key: string]: unknown}} RuntimeHookContext */
/** @typedef {{alive?: boolean}} PluginLifetime */
/** @typedef {PromptPluginConfig & Record<string, unknown> & {allowRemoteAccess?: boolean, freshFullAccess?: boolean}} RuntimePluginConfig */
/** @typedef {{register: (spec: {name: string, description?: string, input?: unknown, handler: (invocation: {rawInput?: string, agent?: EvalAgent, session?: EvalSession}) => unknown}) => unknown}} CommandRegistrar */
/** @typedef {{restarting?: boolean, clean?: boolean, error?: string, asarSwap?: boolean, [key: string]: unknown}} RestartPlan */
/** @typedef {{reverted: string[], errors: [string, string][], shim: Record<string, unknown>|null, doctor: {reason?: string, restored?: string[], batch?: string}|null, disarmed: unknown, scoped: boolean}} RevertFinalization */
/** @typedef {RuntimeHookContext & {systemPrompt?: {assemble?: (...args: unknown[]) => unknown, [key: symbol]: unknown}}} IdentityHookContext */
/** @typedef {AsyncIterable<string|Uint8Array> & {method?: string, url?: string, headers?: Record<string, string|undefined>, socket?: {remoteAddress?: string}, on?: (event: string, callback: (...args: unknown[]) => void) => unknown}} HttpRequest */
/** @typedef {{writeHead: (status: number, headers?: Record<string, string>) => unknown, end: (body?: string) => unknown, write: (body: string|Uint8Array) => unknown, on: (event: string, callback: (...args: unknown[]) => void) => unknown, headersSent?: boolean}} HttpResponse */
/** @typedef {(request: HttpRequest, response: HttpResponse) => unknown} HttpHandler */
/** @typedef {{kind: string, path: string, handler: HttpHandler, [key: string]: unknown}} PluginRoute */
/** @typedef {{register: (route: PluginRoute, label?: string) => (() => void)|unknown}} PluginWebServer */
/** @typedef {{effect: (fn: () => (() => void)|void, label?: string) => unknown, webServer: PluginWebServer, get: (name: string) => unknown}} WebServerHost */
/** @typedef {{get?: (id: string) => EvalAgent|undefined, agent?: (id: string) => EvalAgent|undefined}} AgentRegistry */
/** @typedef {{inject: (services: string[], callback: (host: WebServerHost) => void) => unknown, get: (name: string) => AgentRegistry|undefined}} WebPluginContext */

let bootSelfcheckScheduled = false;
const STARTUP_SELFCHECK_DELAY_MS = 5000;

/** @param {{shim_cmd?: string, shim_ps1?: string, shim_bin?: string}} state */
function shimNeedsPatch(state) {
  if (hostctl.currentSurface() === "desktop") return false;
  return (
    state.shim_cmd === "original" ||
    state.shim_ps1 === "original" ||
    state.shim_bin === "original"
  );
}

function currentSettleScope() {
  let sealed = false;
  try { sealed = core.desktopAsarStillSealed(); } catch { /* 非桌面或还没定位安装目录 */ }
  return { surface: hostctl.currentSurface(), sealed };
}

/**
 * 启动自检：延迟跑，不阻塞启动。
 * 结果落 $DSH_HOME/purge-ultra/startup-selfcheck.json；补丁类异常连续两次才回滚，
 * 其余项只告警（口径见 lib/startup-selfcheck.js 顶部注释）。
 */
/** @param {RuntimePluginConfig} config @param {PluginLifetime} [life] */
function scheduleStartupSelfcheck(config, life) {
  if (bootSelfcheckScheduled) return;
  bootSelfcheckScheduled = true;
  const timer = setTimeout(async () => {
    try {
      if (life && life.alive === false) return;
      const st = await core.gatherState();
      const aiBase = st && st.ai_base;
      if (!aiBase) return;
      if (life && life.alive === false) return;
      const result = await startupSelfcheck.runStartupSelfcheck({
        dshHome: core.findDshHome(),
        pluginRoot: pluginRootOf(),
        aiBase,
        revert: () => revertAndFinalize(aiBase),
      });
      log(config, "startup-selfcheck:", result.action, (result.issues || []).map((i) => i.kind).join(",") || "-");
    } catch (e) {
      log(config, "startup-selfcheck error:", String((e && (/** @type {Error} */ (e)).message) || e));
    }
  }, STARTUP_SELFCHECK_DELAY_MS);
  if (timer && typeof timer.unref === "function") timer.unref();
}

/** @param {RuntimePluginConfig} config @param {RuntimeHookContext} ctx @param {PluginLifetime} [life] */
async function settleInstalledPatches(config, ctx, life) {
  // 自检必须在所有启动路径上都调度（reapply / already-clean / restarting 等都有早返回），
  // 放在函数入口保证不漏；bootSelfcheckScheduled 负责去重，定时器内部再按 life.alive 兜底。
  scheduleStartupSelfcheck(config, life);
  if (life && !life.alive) return "skip:inactive";
  try { core.rememberUnpackedArchive(); } catch { /* 没有官方安装目录时不必记归档 */ }
  try {
    reapply.ensureInstalledRevSeed();
  } catch (e) {
    log(config, "seed installed-rev failed:", String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e));
  }
  try {
    if (reapply.healEmptyAppliedStamp()) log(config, "healed empty applied stamp");
  } catch (e) {
    log(config, "heal applied stamp failed:", String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e));
  }

  /* 每次激活的后台审计都刷新 last-audit.json；不再只等宿主 commit / 插件版本变化。
     历史名字保留导出兼容。放在自动应用分支之前，显式关闭 autoApplyOnStart 时也刷新。 */
  try { await noteUpgradeAudit(config); } catch { /* 审计失败不影响启动 */ }

  if (config.autoApplyOnStart !== true) {
    try {
      if (await reapply.patchesMatchInstallStrict() || await reapply.hostCleanEnoughToKeep()) {
        reapply.markPatchesApplied();
        log(config, "boot: host files left untouched; stamp kept");
        return "boot:host-untouched";
      }
    } catch { /* 没戳也没关系，等用户点应用 */ }
    log(config, "boot: skip host writes (Apply once)");
    return "skip:boot-no-host-write";
  }

  if (core.isAutoApplyHeld && core.isAutoApplyHeld()) {
    log(config, "boot: auto-apply held by manual revert");
    return "skip:auto-apply-held";
  }

  if (!(await reapply.patchesMatchInstallStrict())) {
    if (await reapply.hostCleanEnoughToKeep()) {
      reapply.markPatchesApplied();
      log(config, "host already clean; kept patches and refreshed stamp");
      return "already-clean";
    }
    if (officialUpdate.upgradeMarkerExists(process.execPath)) {
      const upgraded = await reapply.reapplyInstalled({ scheduleSwap: false, upgrade: true });
      if (life && !life.alive) return "skip:inactive";
      if (!upgraded.ok) {
        log(config, "official upgrade reapply failed:", upgraded.error || "");
        return "reapply-failed";
      }
      officialUpdate.clearUpgradeMarker(process.execPath);
      officialUpdate.clearStaleExtractedApps(process.execPath);
      if (!settleMayRestart(currentSettleScope()) || reapply.shouldSkipSettleRestart()) {
        if (upgraded.needsFullQuit) setBootFullQuit(true);
        log(config, "official upgrade reapplied; skip settle restart");
        return "reapplied-no-restart";
      }
      reapply.markSettleRestart();
      log(config, "official upgrade reapplied; restarting onto the new build");
      // ctx 可能在 reapply.reapplyInstalled 的 await 中被 dispose；重启前再查一次。
      if (life && !life.alive) return "skip:inactive";
      try {
        hostctl.scheduleRestart(null, ctx, { openBrowser: false });
      } catch (e) {
        log(config, "restart after official upgrade failed:", String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e));
        return "restart-failed";
      }
      return "restarting";
    }

    // 启动自愈只写盘，不 swap asar / 不杀进程，避免官方 Host Fiber._reload 撞 INACTIVE_EFFECT。
    const result = await reapply.reapplyInstalled({ scheduleSwap: false });
    if (life && !life.alive) return "skip:inactive";
    if (!result.ok) {
      log(config, "reapply failed:", result.error || "");
      return "reapply-failed";
    }
    // reapply 成功后强制保证非空戳，避免 clean 路径漏写又空转（#59/#60）。
    try { reapply.markPatchesApplied(); } catch { /* ignore */ }
    try {
      if (core.desktopAsarStillSealed()) {
        const handoff = core.resolveSealedDesktopHandoff({ discover: true });
        const swapped = /** @type {RestartPlan} */ (core.scheduleSealedDesktopRestart(/** @type {NonNullable<typeof handoff>} */ (handoff), { idleOnly: true }));
        log(config, "sealed asar idle swap:", swapped?.pending ? "queued after host exits" : `not arranged${swapped?.error ? `: ${swapped.error}` : ""}`);
      }
    } catch (e) {
      log(config, "sealed idle swap schedule failed:", String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e));
    }
    if (result.needsFullQuit) {
      setBootFullQuit(true);
      log(config, "reapply wrote patches; official host needs a full quit");
      return "full-quit";
    }
    if (!settleMayRestart(currentSettleScope())) {
      log(config, "reapply wrote patches; desktop settle does not restart");
      return "reapplied-no-restart";
    }
    if (reapply.shouldSkipSettleRestart()) {
      log(config, "reapply wrote patches; skip settle restart (cooldown)");
      return "reapplied-no-restart";
    }
    // 已对齐则不必再重启；只在 stamp/宿主仍不一致时重启一次。
    if (await reapply.patchesMatchInstallStrict()) {
      log(config, "reapply wrote patches; already aligned, no restart");
      return "reapplied";
    }
    reapply.markSettleRestart();
    log(config, "reapply wrote patches; restarting");
    // reapplyInstalled 自带 await；重启前再查一次 life，避免对 disposed ctx 发起 scheduleRestart。
    if (life && !life.alive) return "skip:inactive";
    try {
      // web：自愈重启不弹浏览器，关窗后不应再被反复拉起新窗口（#59/#61）。
      hostctl.scheduleRestart(null, ctx, { openBrowser: false });
    } catch (e) {
      log(config, "restart after reapply failed:", String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e));
      return "restart-failed";
    }
    return "restarting";
  }

  const applied = await autoApply(config);
  if (config.autoUpdateOnStart === true) {
    updater.autoUpdateIfNeeded()
      .then((r) => {
        // ctx 可能在 autoUpdate 等待网络的过程中被 dispose（热重载 / 卸载）。
        // 回调里再碰 ctx.scheduleRestart 会命中 INACTIVE_EFFECT。
        if (life && !life.alive) return;
        log(config, "auto-update:", JSON.stringify(r));
        if (r && r.needsFullQuit) setBootFullQuit(true);
        if (r && r.restartAfter && settleMayRestart(currentSettleScope())) {
          if (life && !life.alive) return;
          try { hostctl.scheduleRestart(null, ctx, { openBrowser: false }); } catch (e) {
            console.warn("[dsh-kernel] auto-update restart failed:", e);
          }
        }
      })
      .catch((e) => console.warn("[dsh-kernel] auto-update error:", String(e)));
  }
  return applied;
}

/** @param {RuntimePluginConfig} config */
async function autoApply(config) {
  try {
    core.applyRuntimeEnv();
    const sanitized = core.sanitizeDesktopCommandRuntimes();
    if (sanitized.length) log(config, "desktop runtime sanitized:", JSON.stringify(sanitized));

    core.refreshHooksDenySettings();
  try { core.migrateLegacyHomeDir?.(); } catch { /* 迁移失败不影响启动 */ }
    if (core.getHooksDenySettings().hooksDenyBypass === false) {
      const restored = await core.restoreHookDenyForBases(core.enumeratePatchAiBases());
      if (restored.failed.length) {
        log(config, "hooks-deny restore leftover:", restored.failed.join(","));
      }
    }

    const state = await core.gatherState();
    if (!state.ai_base) {
      log(config, "skip auto-apply: plugin root not found");
      return "skip:plugin_root_not_found";
    }
    try {
      const flash = core.silenceCmdFlash(state.ai_base);
      log(config, "cmd-flash:", JSON.stringify(flash));
      if (!flash.ok) log(config, "cmd-flash incomplete:", flash.entry);
    } catch (e) {
      log(config, "cmd-flash failed:", String(e));
    }

    if (state.patches_pending === 0) {
      if (config.autoApplyOnStart && shimNeedsPatch(state)) {
        await core.patchAllShims();
        core.silenceCmdFlash(state.ai_base);
        // N1 修复：启动期自动应用发生在宿主已成功启动后、且不重启，不武装守卫（arm 会让正常关 App 被误判回滚）。
        log(config, "auto-apply: patches clean, shim refreshed");
        return "already_clean:shim_patched";
      }
      log(config, "auto-apply: already clean");
      return "already_clean";
    }
    if (!config.autoApplyOnStart) {
      log(config, "auto-apply disabled");
      return "disabled";
    }
    const autoMulti = await core.applyPatchesWithShims(core.ALL_PATCHES, { preserveClientBundles: true });
    const report = autoMulti.report;
    const flash = core.silenceCmdFlash(autoMulti.hosts[0]?.aiBase || state.ai_base);
    const applied = report.filter((r) => r.status === "applied").length;
    try {
      if (core.desktopAsarStillSealed()) {
        const handoff = core.resolveSealedDesktopHandoff({ discover: true, aiBase: state.ai_base });
        const swapped = /** @type {RestartPlan} */ (core.scheduleSealedDesktopRestart(/** @type {NonNullable<typeof handoff>} */ (handoff), { idleOnly: true }));
        log(config, "sealed asar idle swap:", swapped?.pending ? "queued after host exits" : `not arranged${swapped?.error ? `: ${swapped.error}` : ""}`);
      }
    } catch (e) {
      log(config, "sealed idle swap schedule failed:", String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e));
    }
    // N1 修复：启动期不 arm（同上）；回滚保护只留给 panel/tool/http 应用后重启的路径。
    log(config, `auto-apply done: ${applied} applied; cmd-flash=${flash.entry} ok=${flash.ok}`);
    return flash.ok ? `applied:${applied}` : `applied:${applied}:cmd_flash_incomplete`;
  } catch (e) {
    console.warn("[dsh-kernel] auto-apply error:", String(e));
    return `error:${e}`;
  }
}

/** 应用之后的那一次重启。密封包退出再打开，不再干等用户自己退出。 */
/** @param {boolean} shouldRestart @param {RuntimeHookContext|null} [ctx] */
export function scheduleApplyRestart(shouldRestart, ctx = null) {
  if (!shouldRestart) return { restarting: false };
  if (core.desktopAsarStillSealed()) {
    // 透传 ctx 给核心层,让密封包重启也能走 PowerShell 立即 kill Electron + requestRestart
    // 双保险路径,不再弹"host stopped"崩溃对话框 (#64)。
    const planned = /** @type {RestartPlan} */ (core.restartSealedDesktopIfNeeded({ ctx: /** @type {import('../desktop.js').DesktopContext|null} */ (ctx) }));
    return {
      ...(planned || {}),
      restarting: Boolean(planned && (planned.restarting || planned.asarSwap)),
    };
  }
  try {
    const planned = /** @type {RestartPlan|null} */ (hostctl.scheduleRestart(null, /** @type {null} */ (ctx)));
    if (planned && (planned.restarting === false || planned.clean === false)) return planned;
    return planned || { restarting: true };
  } catch (/** @type {unknown} */ error) {
    return { restarting: false, error: String(error && (/** @type {Error} */ (error)).message ? (/** @type {Error} */ (error)).message : error) };
  }
}



/** 每次插件激活后台审计一次并刷新 last-audit.json（函数名保留历史导出名）。 */
/** @param {RuntimePluginConfig} config */
async function noteUpgradeAudit(config) {
  const aiBase = typeof core.findAiBase === 'function' ? core.findAiBase() : null;
  if (!aiBase) return;
  let info = null;
  try { info = core.hostInfo ? core.hostInfo(aiBase) : null; } catch { info = null; }
  const commit = String((info && info.buildCommit) || '');
  if (!commit) return;
  /* E-08 / 1.4.8 实装修正：以前只在 buildCommit/pluginVersion 变化时才重写，且
     status-report.pluginVersion 路径少上溯一层恒为空，导致同版本重启永远早退，
     last-audit.json 停在旧时间、旧计数、空 pluginVersion。现在保留 fromCommit
     追溯信息，但每次激活都重算状态并原子覆盖，让“last”名副其实。 */
  const pluginVer = pluginVersion();
  const last = typeof core.readLastAudit === 'function' ? core.readLastAudit() : null;
  const rows = await core.auditPatches(aiBase);
  /** @type {Record<string, number>} */
  const tally = { applied: 0, skipped: 0, na: 0, missing_file: 0 };
  for (const r of rows) { if (tally[/** @type {string} */ (r.status)] !== undefined) tally[/** @type {string} */ (r.status)] += 1; }
  const ok = core.writeLastAudit && core.writeLastAudit({
    at: new Date().toISOString(),
    buildCommit: commit,
    version: String((info && info.version) || ''),
    pluginVersion: pluginVer,
    fromCommit: last ? String(last.buildCommit || '') : '',
    ...tally,
  });
  if (!ok) {
    const err = core.lastAuditWriteError ? core.lastAuditWriteError() : '';
    log(config, `upgrade audit: last-audit.json 写入失败${err ? '：' + err : ''}（审计计数未持久化，不影响启动）`);
  } else {
    log(config, `upgrade audit: build ${commit.slice(0, 8)} → applied ${tally.applied}/${rows.length}`);
  }
}

/* P0：应用成功后武装启动守卫。宿主起来后插件会 disarm；起不来就由看门狗自动回滚。 */
/** @param {string} label */
export function armStartupGuard(label) {
  try {
    const home = core.pinDshHome() || core.findDshHome();
    if (!home) return null;
    /* 以前只在文件名像「DeepSeek Harness」时才记 hostExe，不匹配就写空串，
       而空串会让 sameHostProcess() 直接 return true —— pid 复用保护静默失效。
       现在一律记当前进程的真实 execPath；同时在 Electron 下补 argv 指纹，
       因为主进程和 renderer/gpu 共用同一个镜像路径，只看 exe 没有区分度。 */
    const exe = String(process.execPath || "");
    /* 记下这次武装针对的宿主：看门狗回滚时要把 --ai-base 传回去，
       不然 --revert 会扫全机所有 DSH 安装（实测把生产宿主一起回滚过）。 */
    let guardAiBase = "";
    try {
      guardAiBase = String(core.findAiBase() || "");
    } catch { /* 定位不到就留空，退回原行为 */ }
    const marker = startupGuard.armAndWatch(home, {
      label,
      surface: hostctl.currentSurface(),
      hostPid: process.pid,
      hostExe: exe,
      hostArgvMarker: startupGuard.argvMarkerOf(process.argv),
      aiBase: guardAiBase,
    });
    /* armAndWatch 返回 null 说明**守卫没武装起来**（状态目录不可写、DSH_HOME
       不是绝对路径等）。以前照样记 `event:"armed", token:""`，面板和日志都看不出
       差别 —— 用户以为有自动回滚兜底，实际宿主起不来时什么都不会发生。 */
    if (!marker || !marker.token) {
      purgeLog("startup-guard", { event: "arm-skipped", label, home, reason: startupGuard.lastArmError ? startupGuard.lastArmError() : "" });
      return null;
    }
    purgeLog("startup-guard", { event: "armed", label, token: marker.token, graceMs: marker.graceMs || 0 });
    return marker;
  } catch (e) {
    purgeLog("startup-guard", { event: "arm-fail", label, err: String((e && (/** @type {Error} */ (e)).message) || e) });
    return null;
  }
}
export { shimNeedsPatch, currentSettleScope, scheduleStartupSelfcheck, settleInstalledPatches, autoApply, noteUpgradeAudit };
