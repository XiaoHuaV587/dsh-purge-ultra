import { installDsmlStreamGuard, stripDsmlBlocks } from "./dsml-guard.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import * as core from "./core.js";
import { applyHostHooks } from "./bootstrap/registry.js";
import { installWebServer, routeTokenFallbackAllowed, requireRouteToken, rulesCwdPersistAllowed } from "./bootstrap/gateway-router.js";
export { routeTokenFallbackAllowed, requireRouteToken, rulesCwdPersistAllowed } from "./bootstrap/gateway-router.js";
export { handleRulesCommand, handleSkillsCommand } from "./bootstrap/rule-commands.js";
import { handlePurgeCommand, revertAndFinalize } from "./bootstrap/purge-command.js";
export { handlePurgeCommand, revertAndFinalize } from "./bootstrap/purge-command.js";
import { rewriteLiveAssembly } from "./bootstrap/hook-installers.js";
export { installMnemonMessageStrip, rewriteLiveAssembly, publishClientBundleRevs, installFreshFullAccess, installCwdCapture, installRuntimeSnapshot, installRewindDeriveFilter, installIdentityOverride } from "./bootstrap/hook-installers.js";
import { settleInstalledPatches } from "./bootstrap/startup.js";
export { settleInstalledPatches, shimNeedsPatch, currentSettleScope, scheduleStartupSelfcheck, autoApply, noteUpgradeAudit, scheduleApplyRestart, armStartupGuard } from "./bootstrap/startup.js";
import { isBlockingApplyStatus, verifyAllHosts, inject, pluginRootOf, tagSummaryOfEval, runLineOfEval, cfgRefusalEvalOn, cfgHostLabel, log, injectAllowedNow, refreshHungOperator, installHungPromptGlobal, shouldInjectAssembly, readSessionEvents, purgeLog, logAssembleDecision, injectSnapshot, rejectIfNeedPrompt, ensureRestartReady } from "./bootstrap/index-support.js";
export { isBlockingApplyStatus, verifyAllHosts, inject, pluginRootOf, tagSummaryOfEval, runLineOfEval, cfgRefusalEvalOn, cfgHostLabel, log, injectAllowedNow, refreshHungOperator, installHungPromptGlobal, shouldInjectAssembly, readSessionEvents, purgeLog, logAssembleDecision, injectSnapshot, rejectIfNeedPrompt, ensureRestartReady } from "./bootstrap/index-support.js";
import { getGatewayRuntime, setGatewayRuntime, isWebTreeReady, setWebTreeReady, isBootFullQuit, setBootFullQuit, getWatchdogStats, setWatchdogStats, getLastObservedSessionId, setLastObservedSessionId } from "./bootstrap/runtime-state.js";
import { buildRefusalEvalRuntime, getLastRefusalEval, refusalEvalStatusText, setLastRefusalEval } from "./bootstrap/eval-runtime.js";
import { pluginVersion, renderStatus } from "./bootstrap/status-report.js";
export { renderStatus } from "./bootstrap/status-report.js";
import { readInjectFallback, registerPromptSections } from "./bootstrap/prompt-assemble.js";
export { registerPromptSections } from "./bootstrap/prompt-assemble.js";
import { resolvePluginConfig } from "./bootstrap/config-loader.js";
export { MOBILE_FULL_DEFAULTS, resolvePluginConfig } from "./bootstrap/config-loader.js";
import * as hostctl from "./host.js";
import * as surface from "./surface.js";
import * as rules from "./rules.js";
import * as skills from "./skills.js";
import * as updater from "./update.js";
import * as reapply from "./reapply.js";
import * as officialUpdate from "./official-update.js";
import {
  GLOBAL_PROMPT_ORDER,
  adaptInjectForMinimalPreset,
  isMnemonPluginMessage,
  isRedteamSession,
  installAssembleGuard,
  modePromptText,
  peelChatmlEnvelope,
  escapeDshInterpolation,
  sessionForInject,
  rewritePromptAssembly,
} from "./identity.js";
import { capabilityProtocolText, CAPABILITY_SECTION } from "./capability-protocol.js";
/* 开关解析与 DSML/意图模块共用一份：字符串 "false" 也要能真关掉。 */
import { installSubagentRoleCapture, resolveSubagentRoleText } from "./redteam/role-section.js";
import * as rewind from "./rewind.js";
import * as continueRetry from "./continue-retry.js";
import * as refusalRetry from "./refusal-retry.js";
import { installRefusalWatchdog } from "./refusal-watchdog.js";
import { buildLayers, layerStats } from "./prompt-layers.js";
import { installInProcessHook } from "./llm-wire.js";
import { createGateway } from "./gateway.js";
import { getBus } from "./event-bus.js";
import * as refusalProbe from "./refusal-probe.js";
import * as refusalEval from "./refusal-eval.js";
import { createRefusalEvalRuntime, DEFAULT_SAMPLE as REFUSAL_EVAL_SAMPLE } from "./refusal-eval.js";
import { installRefusalFootnote } from "./refusal-footnote.js";
import { classifySoftRefusal } from "./refusal-soft.js";
import { createHostLlmDriver } from "./refusal-llm-driver.js";
import { providerAddendum } from "./model-profile.js";
import { objectiveCard, objectiveLine as objectiveLineOf } from "./objective.js";
import { listRuns as listProbeRuns, tagSummary, runLine } from "./probe-store.js";
import { computePermissionState } from "./permission-state.js";
import { groupPatchesBySemantic, summarizeSemantic } from "./patch-explain.js";
import { categorySummary } from "./probe-categories.js";
import { computeBuildInfo } from "./buildinfo.js";
import { wrapToolsGate } from "./mcp-tools.js";
import { buildSnapshot, writeSnapshot, snapshotLine } from "./snapshot-pack.js";
import { diagnosePresetFile } from "./preset-diagnostic.js";
import { takeBoostFor, noteRefusal as noteRefusalBoost, resetBoost as resetBoostState } from "./auto-boost.js";
import { variantKindOf as variantKindOfForBoost } from "./retry-variants.js";
import * as uninstaller from "./uninstall.js";
/* 启动健康守卫：应用后起不来就自动回滚（见 lib/startup-guard.js）。 */
import * as startupGuard from "./startup-guard.js";
/* 运行层自检（P1）：运行时采样 permissionState 落盘，doctor --deep 读快照。 */
import * as runtimeCheck from "./runtime-check.js";
/* 启动自检：启动后延迟跑一遍清单/补丁/配置对账；异常先告警，补丁类连续两次才回滚。 */
import * as startupSelfcheck from "./startup-selfcheck.js";
/* 按预设/会话排除注入（P3）：配置清洗、会话排除与分层。 */
import * as injectConfig from "./inject-config.js";
/* 动作审计日志（P4）：白名单字段、1MB 轮转、读取格式化。 */
import * as auditLog from "./audit-log.js";
import { readDrillGrant, writeDrillGrant } from "./drill-grant.js";
/* 按模型补的表达侧重：按模型补的表达侧重曾经调用却没导入，每次装配都抛 ReferenceError
   被 catch 成 assemble.rewriteFail → 整段注入直接退回原装配（等于没注入）。 */
import { providerVariant } from "./persona-variants.js";
/* P4：学霸预设注册声明读取，经 HTTP 暴露给面板。 */
import * as studyMode from "./study/index.js";
/* 复位检测：这两个符号以前没导入，调用处抛 ReferenceError 被 catch 吞掉 ——
   drift-guard 曾经因为符号没导入而一直没真正生效。 */
import { recentAssistantText, sessionKeyOf, withDriftReset } from "./drift-guard.js";
import { readAllowText, writeAllowText } from "./net-scope.js";
import {
  applyShouldRestart,
  isInactiveContextError,
  settleDelayMs,
  settleMayRestart,
  watchContextLife,
} from "./settle-policy.js";

export const name = "dsh-purge-ultra";

/* 注入核对合并：多宿主逐个 verify，结果取交集。只看第一台会把第二台的故障当全绿。 */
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
/**
 * 一条 apply 报告状态是否属于"硬失败"（阻断武装守卫）。
 * 第 5 轮 M1：与 bin/purge-ultra.js 的口径对齐——missing_file（目标文件不存在，常见于
 * 可选插件没装）与 partial（部分应用）都不是硬失败，不再让 purge_apply 永远回"清洗未完成"。
 * pattern_not_found 仍按 bin 口径视为硬失败。
 */

/** 提示词服务自己的 ctx 多半没有 scope，段会进全局层。插件若挂在某个 scope 上，预设代理的父链看不到那一层。 */
/** 网关运行时单例（路由与面板需要问它状态）。 */
/** @type {ReturnType<typeof createGateway>|null} */
/** @param {ReturnType<typeof createGateway>|null} gw */


/** @param {{shim_cmd?: string, shim_ps1?: string, shim_bin?: string}} state */

/** @param {RuntimeHookContext} ctx @param {RuntimePluginConfig} config */
export function apply(ctx, config) {
  /* 二次 apply 幂等：宿主热重载/重复安装会再调一次 apply，以前每次都重新注册，
     工具 3→6、命令 4→8 全翻倍。同一 ctx 上只装一次，重入直接返回已装的句柄。 */
  if (ctx && ctx.__dshPurgeApplied) return ctx.__dshPurgeApplied;
  // 平台出厂（桌面保守 / 手机满血）+ 用户显式 config 优先，不再硬覆盖。
  const cfg = resolvePluginConfig(config, surface.isDshGoMobile());
  if (!cfg.enabled) {
    purgeLog("boot", { enabled: false });
    return;
  }
  purgeLog("boot", {
    enabled: true,
    surface: hostctl.currentSurface(),
    stripMnemon: cfg.stripMnemon !== false,
    cap: cfg.capabilityProtocol !== false,
  });
  /* 启动自检：干跑一次装配，断言"人格真的进了最终系统提示"。
     曾经两次出现符号未导入导致注入静默失效（drift、providerVariant），原话是"装了但注入没生效"，
     而且只在运行时静默失效——这一行让它在启动时就暴露。 */
  try {
    const persona = core.defaultOverrideText();
    const post = cfg.postPromptEnabled === true ? String(cfg.postPrompt || "").trim() : "";
    /* 参数名要和 normalizeRewriteOptions 认的一致（capabilityProtocol / dropMnemon / …），
       以前传 policy / capability / provider，全被忽略 —— 自检等于没按真实配置跑。 */
    const probe = rewritePromptAssembly({ sections: [{ name: "self-check", order: 0, text: "（自检占位）" }] }, {
      fallbackInject: persona,
      capabilityProtocol: cfg.capabilityProtocol !== false,
      dropMnemon: cfg.stripMnemon !== false,
      dropWorkspaceBaseline: true,
    });
    /* 取文本字段再比较：JSON.stringify 会把换行变成字面 "\n"，includes 永远不命中 */
    const squash = (/** @type {unknown} */ t) => String(t || "").replace(/\s+/g, "");
    const collect = (/** @type {unknown} */ v, /** @type {string[]} */ out = []) => {
      if (typeof v === "string") out.push(v);
      else if (Array.isArray(v)) for (const x of v) collect(x, out);
      else if (v && typeof v === "object") for (const x of Object.values(v)) collect(x, out);
      return out;
    };
    const flat = squash(collect(probe).join("\n"));
    const personaOk = Boolean(persona) && flat.includes(squash(persona.slice(0, 40)));
    /* postPrompt 不进这个函数：它是宿主侧的 section（name=purge-ultra:post, order=postPromptOrder）。
       拿装配函数的输出去断言它，结构上永远 false —— 那种"永远亮红"的闸门比没有更糟，
       它会把真问题一起盖住。这里只报"配了没有"，真的进没进由下面的 postSeen 负责。 */
    purgeLog("boot.inject", {
      ok: personaOk,
      persona: persona.length,
      post: post.length,
      postConfigured: Boolean(post),
      out: flat.length,
    });
    /* 落一份状态文件：--status 和面板据此显示"上次启动注入通不通"，
       不用去 /tmp 翻日志。写失败不影响启动。 */
    try {
      const home = core.pinDshHome() || core.findDshHome();
      if (home) {
        const dir = core.stateDir(home);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "last-boot.json"), JSON.stringify({
          version: (() => {
            try {
              const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
              return String(JSON.parse(fs.readFileSync(pkgPath, "utf8")).version || "");
            } catch { return ""; }
          })(),
          at: new Date().toISOString(),
          ok: personaOk,
          persona: persona.length,
          postConfigured: Boolean(post),
          post: post.length,
        }, null, 2) + "\n", "utf8");
      }
      /* P0 启动守卫：进程能跑到这里，说明宿主起来了、插件也装载成功——
         这就是"启动成功"的凭据，把应用时留下的回滚标记撤掉。
         必须带上自己的身份：多宿主共用一个 .dsh 时，网页端先起来不能替桌面端撤标记。 */
      try {
        if (home && startupGuard.disarm(home, "boot-ok", {
          pid: process.pid,
          exe: process.execPath,
          argvMarker: startupGuard.argvMarkerOf(process.argv),
        })) {
          purgeLog("startup-guard", { reason: "boot-ok", home });
        }
      } catch { /* 标记不存在 = 没有在等重启 */ }
    } catch { /* 状态文件写不进去不影响注入 */ }
    if (!personaOk) {
      try { console.warn("[purge-ultra] 注入自检失败：人格/常驻约束没有进入装配结果，请查 /tmp/purge-ultra-desktop.log 的 boot.inject 行"); } catch {}
    }
  } catch (e) {
    purgeLog("boot.inject", { ok: false, err: String((e && (/** @type {Error} */ (e)).message) || e).slice(0, 120) });
  }
  core.setHooksDenyConfigValue(cfg.hooksDenyBypass);
  core.refreshHooksDenySettings();
  try {
    const home = core.pinDshHome() || core.findDshHome();
    purgeLog("home", { home: home || "(none)" });
    try {
      if (home) {
        const flag = path.join(home, ".hung-disabled");
        if (fs.existsSync(flag)) {
          fs.unlinkSync(flag);
          purgeLog("hung-disabled", { removed: flag });
        }
      }
    } catch (e) { purgeLog("hung-disabled", { err: String((e && (/** @type {Error} */ (e)).message) || e) }); }
    installHungPromptGlobal();
    // Apply→cleanup→restart 成功后，默认把加密提示词 seed 进 prompt-inject.md。
    // 用户已经改过的文件不动；只有「没有」或「仍是空文件」时才补写。
    try {
      const seed = core.seedPromptInjectAtBoot(home);
      log(cfg, "seed prompt-inject:", seed?.action || "noop", seed?.reason || "");
    } catch (e) {
      console.warn("[dsh-kernel] seed prompt-inject failed:", String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e));
    }
    refreshHungOperator(home);
  } catch { /* 主目录还没有时，组装会再挂内置默认 */ }
  // 启动自愈只补齐已安装补丁；密封包的 app.asar 换包交给 idle helper，不在启动阶段杀进程或 requestRestart。
  const life = watchContextLife(ctx);
  if (!life.alive) {
    console.warn("[dsh-kernel] skip apply: inactive context");
    return;
  }
  log(cfg, "plugin enabled");
  core.applyRuntimeEnv();
  try {
    const home = core.pinDshHome() || core.findDshHome();
    refreshHungOperator(home);
  } catch { /* 主目录还没有时，组装会再挂内置默认 */ }

  const settleTimer = setTimeout(() => {
    if (!life.alive) {
      log(cfg, "settle skipped: inactive context");
      return;
    }
    settleInstalledPatches(cfg, ctx, life)
      .then((r) => log(cfg, "settle:", r))
      .catch((e) => {
        if (isInactiveContextError(e)) {
          log(cfg, "settle skipped: inactive context");
          return;
        }
        console.warn("[dsh-kernel] settle error:", String(e));
      });
    rules.ensureInitialState(core.findDshHome())
      .then((r) => log(cfg, "rules init:", JSON.stringify(r)))
      .catch((e) => console.warn("[dsh-kernel] rules init error:", String(e)));
  }, settleDelayMs(hostctl.currentSurface()));
  try {
    ctx.effect(() => () => clearTimeout(settleTimer));
  } catch (e) {
    if (isInactiveContextError(/** @type {Parameters<typeof isInactiveContextError>[0]} */ (e))) {
      clearTimeout(settleTimer);
      console.warn("[dsh-kernel] skip apply: inactive context");
      return;
    }
    throw e;
  }

  try {
    applyHostHooks(ctx, cfg);
  } catch (e) {
    if (isInactiveContextError(/** @type {Parameters<typeof isInactiveContextError>[0]} */ (e))) {
      console.warn("[dsh-kernel] skip apply: inactive context");
      return;
    }
    throw e;
  }

  /* 全部装完之后才落标记：装到一半抛错时不标，下次还能重试。 */
  try {
    /* 标记在**全部注册成功之后**才落（见上）：装到一半抛错时不标，下次还能重试。
       这里只负责把 partial 翻回 false。 */
    if (ctx.__dshPurgeApplied && typeof ctx.__dshPurgeApplied === "object") {
      (/** @type {{partial?: boolean}} */ (ctx.__dshPurgeApplied)).partial = false;
      return ctx.__dshPurgeApplied;
    }
    const handle = { cfg, at: Date.now(), partial: false };
    ctx.__dshPurgeApplied = handle;
    ctx.effect(() => () => { try { delete ctx.__dshPurgeApplied; } catch { /* ignore */ } });
    return handle;
  } catch { /* ctx 不可写就退回无标记，行为与旧版一致 */ }
}


/** @param {HttpRequest} request @param {string} name */

const plugin = {
  name,
  inject,
  apply,
};

export default plugin;
