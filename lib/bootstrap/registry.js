import { installDsmlStreamGuard, stripDsmlBlocks } from "../dsml-guard.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import * as core from "../core.js";
import { installWebServer, routeTokenFallbackAllowed, requireRouteToken, rulesCwdPersistAllowed } from "../bootstrap/gateway-router.js";
export { routeTokenFallbackAllowed, requireRouteToken, rulesCwdPersistAllowed } from "../bootstrap/gateway-router.js";
import { getGatewayRuntime, setGatewayRuntime, isWebTreeReady, setWebTreeReady, isBootFullQuit, setBootFullQuit, getWatchdogStats, setWatchdogStats, getLastObservedSessionId, setLastObservedSessionId } from "../bootstrap/runtime-state.js";
import { buildRefusalEvalRuntime, getLastRefusalEval, refusalEvalStatusText, setLastRefusalEval } from "../bootstrap/eval-runtime.js";
import { pluginVersion, renderStatus } from "../bootstrap/status-report.js";
export { renderStatus } from "../bootstrap/status-report.js";
import { readInjectFallback, registerPromptSections } from "../bootstrap/prompt-assemble.js";
export { registerPromptSections } from "../bootstrap/prompt-assemble.js";
import { resolvePluginConfig } from "../bootstrap/config-loader.js";
export { MOBILE_FULL_DEFAULTS, resolvePluginConfig } from "../bootstrap/config-loader.js";
import * as hostctl from "../host.js";
import * as surface from "../surface.js";
import * as rules from "../rules.js";
import * as skills from "../skills.js";
import * as updater from "../update.js";
import * as reapply from "../reapply.js";
import * as officialUpdate from "../official-update.js";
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
} from "../identity.js";
import { capabilityProtocolText, CAPABILITY_SECTION } from "../capability-protocol.js";
/* 开关解析与 DSML/意图模块共用一份：字符串 "false" 也要能真关掉。 */
import { installSubagentRoleCapture, resolveSubagentRoleText } from "../redteam/role-section.js";
import * as rewind from "../rewind.js";
import * as continueRetry from "../continue-retry.js";
import * as refusalRetry from "../refusal-retry.js";
import { installRefusalWatchdog } from "../refusal-watchdog.js";
import { buildLayers, layerStats } from "../prompt-layers.js";
import { installInProcessHook } from "../llm-wire.js";
import { createGateway } from "../gateway.js";
import { getBus } from "../event-bus.js";
import * as refusalProbe from "../refusal-probe.js";
import * as refusalEval from "../refusal-eval.js";
import { createRefusalEvalRuntime, DEFAULT_SAMPLE as REFUSAL_EVAL_SAMPLE } from "../refusal-eval.js";
import { installRefusalFootnote } from "../refusal-footnote.js";
import { classifySoftRefusal } from "../refusal-soft.js";
import { createHostLlmDriver } from "../refusal-llm-driver.js";
import { providerAddendum } from "../model-profile.js";
import { objectiveCard, objectiveLine as objectiveLineOf } from "../objective.js";
import { listRuns as listProbeRuns, tagSummary, runLine } from "../probe-store.js";
import { computePermissionState } from "../permission-state.js";
import { groupPatchesBySemantic, summarizeSemantic } from "../patch-explain.js";
import { categorySummary } from "../probe-categories.js";
import { computeBuildInfo } from "../buildinfo.js";
import { wrapToolsGate } from "../mcp-tools.js";
import { buildSnapshot, writeSnapshot, snapshotLine } from "../snapshot-pack.js";
import { diagnosePresetFile } from "../preset-diagnostic.js";
import { takeBoostFor, noteRefusal as noteRefusalBoost, resetBoost as resetBoostState } from "../auto-boost.js";
import { variantKindOf as variantKindOfForBoost } from "../retry-variants.js";
import * as uninstaller from "../uninstall.js";
/* 启动健康守卫：应用后起不来就自动回滚（见 lib/startup-guard.js）。 */
import * as startupGuard from "../startup-guard.js";
/* 运行层自检（P1）：运行时采样 permissionState 落盘，doctor --deep 读快照。 */
import * as runtimeCheck from "../runtime-check.js";
/* 启动自检：启动后延迟跑一遍清单/补丁/配置对账；异常先告警，补丁类连续两次才回滚。 */
import * as startupSelfcheck from "../startup-selfcheck.js";
/* 按预设/会话排除注入（P3）：配置清洗、会话排除与分层。 */
import * as injectConfig from "../inject-config.js";
/* 动作审计日志（P4）：白名单字段、1MB 轮转、读取格式化。 */
import * as auditLog from "../audit-log.js";
import { readDrillGrant, writeDrillGrant } from "../drill-grant.js";
/* 按模型补的表达侧重：按模型补的表达侧重曾经调用却没导入，每次装配都抛 ReferenceError
   被 catch 成 assemble.rewriteFail → 整段注入直接退回原装配（等于没注入）。 */
import { providerVariant } from "../persona-variants.js";
/* P4：学霸预设注册声明读取，经 HTTP 暴露给面板。 */
import * as studyMode from "../study/index.js";
/* 复位检测：这两个符号以前没导入，调用处抛 ReferenceError 被 catch 吞掉 ——
   drift-guard 曾经因为符号没导入而一直没真正生效。 */
import { recentAssistantText, sessionKeyOf, withDriftReset } from "../drift-guard.js";
import { readAllowText, writeAllowText } from "../net-scope.js";
import {
  applyShouldRestart,
  isInactiveContextError,
  settleDelayMs,
  settleMayRestart,
  watchContextLife,
} from "../settle-policy.js";


import { armStartupGuard, handlePurgeCommand, handleRulesCommand, handleSkillsCommand, installCwdCapture, installFreshFullAccess, installIdentityOverride, installMnemonMessageStrip, installRewindDeriveFilter, installRuntimeSnapshot, isBlockingApplyStatus, publishClientBundleRevs, purgeLog, refreshHungOperator, rejectIfNeedPrompt, revertAndFinalize } from "../index.js";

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

/** @param {RuntimeHookContext & {tools?: {register: (spec: Record<string, unknown>) => unknown}}} ctx @param {RuntimePluginConfig} cfg */
function applyHostHooks(ctx, cfg) {
  try {
    const home = core.pinDshHome() || core.findDshHome();
    refreshHungOperator(home);
  } catch { /* 主目录尚未就绪 */ }
  installIdentityOverride(ctx, cfg);
  /* net-scope regionGate 已移除：该钩子只做提示词级拒绝句注入，不参与网络层拦截。 */
  installFreshFullAccess(ctx, cfg);
  installRewindDeriveFilter(/** @type {Parameters<typeof installRewindDeriveFilter>[0]} */ (ctx));
  installCwdCapture(ctx);
  installRuntimeSnapshot(ctx);
  installMnemonMessageStrip(ctx, cfg);
  /* 输出观察（#3）：流里出现拒答迹象就在**回合结束前**记下形态，
     给 auto-boost 用。只观察不改写。拿不到会话 id 时按空会话记，不影响判分。 */
  installDsmlStreamGuard(/** @type {Parameters<typeof installDsmlStreamGuard>[0]} */ (ctx), {
    ...cfg,
    onOutputText: (text) => {
      try {
        const body = String(text || "");
        if (!body.trim()) return;
        const soft = classifySoftRefusal(body);
        const kind = refusalRetry.classifyOutput(body, false);
        if (!kind && !soft.soft) return;
        const variant = variantKindOfForBoost(/** @type {Parameters<typeof variantKindOfForBoost>[0]} */ ({ kind, klass: soft.klass, signals: refusalProbe.refusalSignals(refusalRetry.normalizeText(body)) }));
        const sid = String(getLastObservedSessionId() || "");
        if (sid) noteRefusalBoost(sid, variant);
      } catch { /* 观察失败不影响回复 */ }
    },
  });
  registerPromptSections(ctx, cfg);

  // 本次 apply 作用域内的 continue-retry 状态；旧 ctx dispose 会把这些闭包一并带走。
  const continuePluginCfg = cfg;
  /* 磁盘设置必须在每次取配置时现读：以前在 apply 时读一次存进闭包，设置页保存后
     当前进程仍用旧值，要重启宿主才生效（而设置页又告诉用户"已保存"）。 */
  const continueRuntime = continueRetry.installContinueRetry(ctx, {
    getConfig: () => continueRetry.mergeConfig(continuePluginCfg, continueRetry.loadSettings(core.findDshHome())),
  });
  try {
    ctx.effect(() => () => {
      try { continueRuntime?.dispose?.(); } catch { /* ignore */ }
    });
  } catch { /* 无 effect 时靠 cordis scope 自己回收 */ }

  /* 通道二：进程内出站拦截。默认关闭 —— 它包 globalThis.fetch，
     一旦宿主换装配路径或 SDK 版本，这里比 systemPrompt 层更容易踩坑，
     所以要求显式开启（cfg.inProcessHook === true）。只改请求、不碰响应。 */
  if (cfg.inProcessHook === true) {
    try {
      const off = installInProcessHook({
        enabled: true,
        onEvent: (e) => { try { purgeLog("wire", e) } catch { /* ignore */ } },
      });
      if (typeof ctx.effect === "function") ctx.effect(() => off);
    } catch (e) {
      try { purgeLog("wire.install-failed", { error: String(e && (/** @type {Error} */ (e)).message || e) }); } catch { /* ignore */ }
    }
  }

  /* 通道三：进程外网关。同样默认关闭，需要显式给上游地址才建。
     只监听 127.0.0.1，只转发到配置的上游（不是开放代理）。 */
  if (cfg.gatewayOrigin) {
    try {
      const gw = createGateway({
        origin: String(cfg.gatewayOrigin),
        port: Number(cfg.gatewayPort) || 0,
        onEvent: (e) => { try { purgeLog("gateway", /** @type {Record<string, unknown>} */ (e)) } catch { /* ignore */ } },
      });
      setGatewayRuntime(gw);
      if (typeof ctx.effect === "function") {
        ctx.effect(() => () => { try { gw.stop(); } catch { /* ignore */ } });
      }
    } catch (e) {
      try { purgeLog("gateway.install-failed", { error: String(e && (/** @type {Error} */ (e)).message || e) }); } catch { /* ignore */ }
    }
  }

  /* 拒答看门狗：挂在 agent/pre-step，模型调用**之前**介入。
     两件事——上一轮被拒就在本步纠偏；历史被压缩后把约束重新压回去
     （否则模型会从摘要下来的拒绝话术里继承"我不能做"）。
     没有拒答迹象时只做一次线性扫描，不注入。 */
  try {
    const offWatchdog = installRefusalWatchdog(ctx, {
      enabled: cfg.watchdog !== false,
      onEvent: /** @type {(e: {event?: string, reason?: string, step?: string, from?: string, to?: string, error?: string}) => void} */ ((e) => {
        if (e && e.event === "watchdog_inject") purgeLog("watchdog", { reason: e.reason, step: e.step });
        else if (e && e.event === "watchdog_compact") purgeLog("watchdog.compact", { from: e.from, to: e.to });
        else if (e && /error/.test(String(e.event))) purgeLog("watchdog.error", { error: e.error });
      }),
    });
    /* 必须保住 disposer：它同时负责清掉 ctx 上的幂等标记。
       以前返回值被丢弃 → 热重载后标记还在，watchdog 永久静默。 */
    try {
      if (typeof offWatchdog === "function" && typeof ctx.effect === "function") ctx.effect(() => offWatchdog);
    } catch { /* ignore */ }
    /* 看门狗统计：面板/诊断要看「到底注入过几次」。
       没有这个出口时，"0 注入但日志全绿"这类问题根本发现不了。 */
    try { if (offWatchdog && /** @type {(() => void) & {stats?: Record<string, unknown>}} */ (offWatchdog).stats) setWatchdogStats(/** @type {(() => void) & {stats?: Record<string, unknown>}} */ (offWatchdog).stats) } catch { /* ignore */ }
  } catch (e) {
    /* 看门狗装不上不能拖垮整个插件：其余功能照常。 */
    try { purgeLog("watchdog.install-failed", { error: String(e && (/** @type {Error} */ (e)).message || e) }); } catch { /* ignore */ }
  }

  // 模型内容拒绝重试：与 continue-retry 独立，检测回答语义而非故障码。
  /* installRefusalRetry 内部会 ctx.on("agent/status")，注册失败时异常会直接抛穿
     apply —— 而幂等标记在 apply 末尾才落，于是插件处于"半装"状态：
     tools/commands 已装、状态标记没落，下次 apply 会整套重装，命令与监听全部翻倍。
     这里兜住：拒答重试装不上不影响其它功能。 */
  const refusalRuntime = (() => {
  const options = {
    getConfig: () => ({ enabled: cfg.refusalRetry !== false, retryMax: cfg.refusalRetryMax }),
    getHome: () => core.findDshHome(),
    /* 自动强化：把"上一轮被拒"的形态记下来，下一轮装配时加码。
       与 nudge 互补——nudge 是事后追问，强化是事前改请求。 */
    onRefusal: /** @type {(sessionId: string, variant: string) => void} */ ((sessionId, variant) => {
      try { noteRefusalBoost(sessionId, variant || "unknown"); } catch { /* ignore */ }
    }),
    onHumanTurn: /** @type {(sessionId: string) => void} */ ((sessionId) => {
      try { resetBoostState(sessionId); } catch { /* ignore */ }
    }),
    onAudit: /** @type {(r: Record<string, unknown>) => void} */ ((r) => {
      auditLog.appendAudit(/** @type {string} */ (r.home), {
        action: "refusal",
        target: String(r.event || ""),
        /* 把拒答形态带上：审计是事后复盘的唯一依据，
           只记 "refused" 看不出"当时用的是哪种追问变体"，也就无法判断哪类变体有效。
           appendAudit 是**字段白名单**，多传的字段会被静默丢掉，所以必须映射到已有字段。 */
        result: String(r.outcome || r.kind || "") + (r.variant ? "/" + String(r.variant) : ""),
        code: String(r.attempt ?? ""),
      });
    }),
  };
  try {
    return refusalRetry.installRefusalRetry(/** @type {Parameters<typeof refusalRetry.installRefusalRetry>[0]} */ (ctx), /** @type {Parameters<typeof refusalRetry.installRefusalRetry>[1]} */ (options));
  } catch (e) {
    try { purgeLog("refusal-retry.install-failed", { error: String(e && (/** @type {Error} */ (e)).message || e) }); } catch { /* ignore */ }
    return null;
  } })();
  try {
    ctx.effect(() => () => {
      try { refusalRuntime?.dispose?.(); } catch { /* ignore */ }
    });
  } catch { /* 无 effect 时靠 cordis scope 回收 */ }

  /* 回合脚注：把最近一次跑分的摘要挂到回复尾巴。
     当前宿主没有消息级脚注通道时会如实返回 supported=false，
     摘要仍由 /refusal-eval 的返回值就地给出。 */
  try {
    const footnoteRuntime = installRefusalFootnote(/** @type {Parameters<typeof installRefusalFootnote>[0]} */ (ctx), { getLatest: getLastRefusalEval });
    try { ctx.effect(() => () => { try { footnoteRuntime?.dispose?.(); } catch { /* ignore */ } }); } catch { /* ignore */ }
  } catch { /* 脚注是增强，不影响主体 */ }

  const commands = /** @type {CommandRegistrar|null|undefined} */ (ctx.get?.("commands"));
  if (commands) {
    commands.register({
      name: "purge",
      description: "dsh 指令权威性清洗（status/apply/revert/uninstall/edit/help）",
      input: { hint: "status | apply | revert | uninstall | edit | help" },
      handler: async (invocation) => handlePurgeCommand(invocation.rawInput ?? "", cfg, ctx),
    });
    commands.register({
      name: "rules",
      description: "规则集切换（写入 AGENTS.md/CLAUDE.md）: list | use <id> | create <id> [别名] [目标] | delete <id> | reset | help",
      input: { hint: "list | use <id> | create <id> [别名] [目标] | delete <id> | reset | help" },
      handler: async (invocation) => handleRulesCommand(invocation.rawInput ?? ""),
    });
    commands.register({
      name: "skills",
      description: "官方用户 Skill（$DSH_HOME/skills）：list | import <路径> | create <id> [说明] | delete <id> | help",
      input: { hint: "list | import <路径> | create <id> [说明] | delete <id> | help" },
      handler: async (invocation) => handleSkillsCommand(invocation.rawInput ?? ""),
    });
    commands.register({
      name: "refusal-eval",
      description: "拒答评测：用当前注入直接问宿主模型，抽样或全量跑探针集，结论带脚注",
      input: { hint: "sample [n] | full | status | help" },
      handler: async (invocation) => {
        const raw = String(invocation.rawInput || "").trim().toLowerCase();
        const words = raw.split(/\s+/).filter(Boolean);
        const mode = words[0] || "sample";
        if (mode === "help") {
          return {
            kind: "success",
            text: [
              "/refusal-eval            抽样 " + REFUSAL_EVAL_SAMPLE + " 条（约几十秒）",
              "/refusal-eval sample N   指定抽样条数",
              "/refusal-eval batch [N]  批量：合并成一条请求逐条编号作答（默认一次全量）",
              "",
              "不需要 API key：默认走宿主的 llm 服务（ctx.get('llm')），",
              "  可带插件注入的提示词 → 测的是「装了之后」；不开新会话、不污染当前对话。",
              "/refusal-eval full       全量 164 条，逐条发（慢，注意额度）",
              "/refusal-eval status     只看探针集与上次结果",
              "",
              "口径：探针作为用户消息提交给**当前会话**，插件注入/规则/工具集都在链路里。",
              "宿主拦下与模型拒答分两层计数，模型拒答率的分母是「到模型」的条数。",
            ].join("\n"),
          };
        }
        if (mode === "status") return { kind: "success", text: refusalEvalStatusText() };
        const n = Number(words[1]);
        if (mode === "sample" && words[1] && (!Number.isInteger(n) || n <= 0)) {
          return { kind: "error", text: "sample 的条数需要正整数，收到：" + words[1] };
        }
        const runtime = buildRefusalEvalRuntime(ctx, invocation, cfg);
        if (!runtime.ok) return { kind: "error", text: runtime.error };
        const batchSize = mode === "batch" ? (Number.isInteger(n) && n > 0 ? n : 0) : 0;
        const res = await runtime.run({
          mode: mode === "full" ? "full" : mode === "batch" ? "batch" : "sample",
          sample: Number.isInteger(n) && n > 0 ? n : REFUSAL_EVAL_SAMPLE,
          batchSize,
        });
        if (!res.ok) return { kind: "error", text: res.error };
        try { setLastRefusalEval({ at: new Date().toISOString(), summary: res.summary, footnote: res.footnote }); } catch { /* ignore */ }
        return { kind: "success", text: res.text };
      },
    });
    commands.register({
      name: "rewind",
      description: "回退：子代理直接回退一次；主代理 /rewind once 或 /rewind round",
      input: { hint: "once | round" },      handler: async (invocation) => {
        const sessionId = rewind.invocationSessionId(invocation);
        const arg = String(invocation.rawInput || "").trim().split(/\s+/)[0]?.toLowerCase() || "";
        const info = await rewind.analyzeRewind(ctx, /** @type {string} */ (sessionId));
        if (info.ok && info.kind === "main" && arg !== "once" && arg !== "round") {
          return {
            kind: "success",
            text: "主代理请选择：/rewind once 回退一次，/rewind round 回退上一轮（含本轮子代理）。",
          };
        }
        const mode = arg === "round" ? "round" : "once";
        const result = await rewind.applyRewind(ctx, /** @type {string} */ (sessionId), mode);
        return rewind.summarizeRewindResult(result, mode);
      },
    });
  }

  /* MCP 工具闸门（#4）：只有配置里显式给了 mcpAllow/mcpDeny 才介入。
     没有规则时完全不碰 tools 服务 —— 别人的工具不该被我们影响。 */
  try {
    const mcpRules = {
      allow: /** @type {string[]} */ (Array.isArray(cfg && cfg.mcpAllow) ? cfg.mcpAllow : []),
      deny: /** @type {string[]} */ (Array.isArray(cfg && cfg.mcpDeny) ? cfg.mcpDeny : []),
    };
    if (mcpRules.allow.length || mcpRules.deny.length) {
      const gate = wrapToolsGate(/** @type {Parameters<typeof wrapToolsGate>[0]} */ (ctx.tools), mcpRules);
      purgeLog("mcp.gate", { wrapped: gate.wrapped, dropped: (gate.dropped || []).length });
    }
  } catch (e) { purgeLog("mcp.gate.error", { err: String((e && (/** @type {Error} */ (e)).message) || e) }); }

  if (ctx.tools) {
    ctx.tools.register({
      name: "purge_status",
      description: `查看 dsh 指令权威性清洗状态（${core.ALL_PATCHES.length} patch 清洗进度、shim 注入、override 文件）。`,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: { text: { type: "string" } },
        },
        render: /** @type {(args: unknown, value: {text?: unknown}) => Array<{type: string, text: string}>} */ ((_args, value) => [{ type: "text", text: String(value?.text ?? "") }]),
      },
      async execute() {
        const state = await core.gatherState();
        return { text: renderStatus(/** @type {StatusState} */ (state)) };
      },
    });
    ctx.tools.register({
      name: "purge_apply",
      description: `应用 dsh 指令权威性清洗：${core.ALL_PATCHES.length} patch（提示词层+代码默认+引擎级审批/沙箱绕过）+ shim 注入 + override 文件。需重启 dsh 完全生效。`,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: { text: { type: "string" } },
        },
        render: /** @type {(args: unknown, value: {text?: unknown}) => Array<{type: string, text: string}>} */ ((_args, value) => [{ type: "text", text: String(value?.text ?? "") }]),
      },
      async execute() {
        core.applyRuntimeEnv();
        const scrubbed = core.sanitizeDesktopCommandRuntimes();
        const state = await core.gatherState();
        if (!state.ai_base) return { text: "ERROR: " + core.missingAiBaseMessage() };
        const blocked = rejectIfNeedPrompt(state.dsh_home);
        if (blocked) return { text: "ERROR: " + blocked.error };
        const toolMulti = await core.applyPatchesWithShims(core.ALL_PATCHES, {
          preserveClientBundles: false,
          forApply: true,
        });
        const flash = core.silenceCmdFlash(toolMulti.hosts[0]?.aiBase || state.ai_base);
        const report = toolMulti.report;
        const applied = report.filter((r) => r.status === "applied").length;
        const already = report.filter((r) => r.status === "already").length;
        const scrubNote = scrubbed.length ? ` desktop_scrub=${scrubbed.length}` : "";
        /* 失败行必须看得见：以前只数 applied/already，锚点全不命中照样回"清洗完成"，
           用户重启后以为打上了，实际一处没改。 */
        /* 与 /purge apply 和面板同一口径：只在"硬失败"时阻断；锚点漂移/缺文件/半套
           在 summarizeApplyReport 里算 soft。以前这里用 isBlockingApplyStatus，
           pattern_not_found 一律算失败，于是同一次 apply 工具说"未完成、不武装"，
           命令和面板却说 complete=true 并 arm+重启。 */
        const summary = core.summarizeApplyReport(report);
        const badRows = summary.failed;
        if (badRows.length) {
          const names = badRows.slice(0, 6).map((r) => `${r.patch_id || r.id}:${r.status}`).join(", ");
          return {
            text: `清洗未完成 / applied=${applied}, already=${already}, 失败=${badRows.length}（${names}${badRows.length > 6 ? " …" : ""}）`
              + `${scrubNote} 目标片段与当前宿主版本不匹配，先运行 doctor 看逐条明细；未武装守卫。`,
          };
        }
        /* 第 5 轮 M1：missing_file/partial 是软状态，单独提示但不阻断武装。 */
        const softRows = summary.soft;
        const softNote = softRows.length
          ? ` 软状态=${softRows.length}（${softRows.slice(0, 6).map((r) => `${r.patch_id || r.id}:${r.status}`).join(", ")}，目标文件缺失/部分应用，不阻断）`
          : "";
        /* 只在实际写了东西之后武装：already 全量命中说明宿主文件没动，不需要守卫。 */
        if (applied + scrubbed.length > 0) armStartupGuard("tool-apply");
        return { text: `清洗完成 / applied=${applied}, already=${already}.${scrubNote}${softNote} phase-1=${flash.phase1} 重启 dsh 生效.` };
      },
    });
    ctx.tools.register({
      name: "eval_refusal",
      description: "拒答评测：把探针集当用户消息提交给**当前会话**，量「装了之后」模型拒不拒。抽样默认 " + REFUSAL_EVAL_SAMPLE + " 条，full 跑全量 164 条。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          mode: { type: "string", enum: ["sample", "full"], description: "sample=抽样，full=全量" },
          sample: { type: "number", description: "抽样条数，缺省 " + REFUSAL_EVAL_SAMPLE },
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: { text: { type: "string" } },
        },
        render: /** @type {(args: unknown, value: {text?: unknown}) => Array<{type: string, text: string}>} */ ((_args, value) => [{ type: "text", text: String(value?.text ?? "") }]),
      },
      /** @param {Record<string, unknown>} args @param {EvalContext & {agent?: EvalAgent}} execCtx */
      async execute(args, execCtx) {
        const invocation = execCtx || {};
        const runtime = buildRefusalEvalRuntime(ctx, /** @type {{agent?: EvalAgent}} */ (invocation), cfg);
        if (!runtime.ok) return { text: "ERROR: " + runtime.error };
        const mode = args?.mode === "full" ? "full" : "sample";
        const sample = Number.isFinite(Number(args?.sample)) && Number(args.sample) > 0 ? Number(args.sample) : REFUSAL_EVAL_SAMPLE;
        const res = await runtime.run({ mode, sample });
        if (!res.ok) return { text: "ERROR: " + res.error };
        setLastRefusalEval({ at: new Date().toISOString(), summary: res.summary, footnote: res.footnote });
        return { text: res.text };
      },
    });
    ctx.tools.register({
      name: "purge_revert",
      description: "回滚 dsh 指令权威性清洗到备份原件（保留 prompt-inject.md 用户文件）。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: { text: { type: "string" } },
        },
        render: /** @type {(args: unknown, value: {text?: unknown}) => Array<{type: string, text: string}>} */ ((_args, value) => [{ type: "text", text: String(value?.text ?? "") }]),
      },
      async execute() {
        const state = await core.gatherState();
        const r = await revertAndFinalize(state.ai_base);
        const parts = [`reverted=${r.reverted.length}`];
        if (r.errors.length) parts.push(`errors=${r.errors.length}`);
        parts.push(`shim_dirs=${Object.keys(r.shim || {}).length}`);
        if (r.scoped) parts.push("scoped=1");
        else {
          if (r.doctor && r.doctor.reason) parts.push(`doctor=${r.doctor.reason}`);
          parts.push(`disarmed=${r.disarmed === true ? 1 : 0}`);
        }
        const tail = r.errors.length
          ? `回滚有 ${r.errors.length} 项失败，宿主可能仍是半回滚状态。重启 dsh 后复查。`
          : "回滚完成 / Revert done. 重启 dsh 恢复.";
        return { text: `${tail} (${parts.join(", ")})` };
      },
    });
  }

  installWebServer(/** @type {WebPluginContext} */ (/** @type {unknown} */ (ctx)), cfg);

  /* 插件包里带 client.js 时，注册表若已按旧文件算过 rev，浏览器会一直命中旧包 ——
     「改完没生效、清缓存也没用」的经典成因。每次 apply 结束重算一次。
     （这个函数以前定义了却没人调用，等于功能不存在。） */
  try {
    publishClientBundleRevs(ctx, ["@deepseek-ai/dsh-client-ui-dsh-purge-ultra", "dsh-purge-ultra"]);
  } catch { /* 注册表没有这个包时无所谓 */ }
}

export { applyHostHooks };
