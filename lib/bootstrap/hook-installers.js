/**
 * Prompt assembly hooks, fresh-session access, cwd capture, runtime snapshots,
 * rewind derive filters, and identity override, extracted from lib/index.js.
 */
import crypto from "node:crypto";
import { stripDsmlBlocks } from "../dsml-guard.js";
import * as core from "../core.js";
import * as rules from "../rules.js";
import * as injectConfig from "../inject-config.js";
import * as rewind from "../rewind.js";
import * as runtimeCheck from "../runtime-check.js";
import { isMnemonPluginMessage, isRedteamSession, rewritePromptAssembly, installAssembleGuard } from "../identity.js";
import { recentAssistantText, sessionKeyOf, withDriftReset } from "../drift-guard.js";
import { providerVariant } from "../persona-variants.js";
import { providerAddendum } from "../model-profile.js";
import { objectiveCard } from "../objective.js";
import { resolveSubagentRoleText, installSubagentRoleCapture } from "../redteam/role-section.js";
import { takeBoostFor } from "../auto-boost.js";
import { setLastObservedSessionId } from "./runtime-state.js";
import { readInjectFallback, registerPromptSections } from "./prompt-assemble.js";
import * as refusalEval from "../refusal-eval.js";
import { createRefusalEvalRuntime } from "../refusal-eval.js";
import { installHungPromptGlobal, shouldInjectAssembly, readSessionEvents, logAssembleDecision, purgeLog, refreshHungOperator } from "../index.js";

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

let _lastAssembleSig = "";
let _lastAssembleSigAt = 0;
let _lastAssembleResult = null;

/** @param {RuntimeHookContext} ctx @param {{stripMnemon?: boolean}} [config] */
export function installMnemonMessageStrip(ctx, config = {}) {
  if (typeof ctx.on !== "function") return;
  if (ctx.__dshPurgeMnemonStrip) return;
  ctx.__dshPurgeMnemonStrip = true;
  const strip = (/** @type {{stripMnemon?: boolean}} */ (config)).stripMnemon !== false;
  // DSML 自愈：模型把工具调用标记当正文打出来（半角/全角竖线变体）后，
  // 会进入会话历史并被后续轮次模仿。这里在下一次请求前把整块标记（含参数行）剥掉，
  // 不只是标记行；否则残留的 JSON 参数仍会被下一轮当成上下文模仿。
  /** @param {Array<{role?: string, content?: unknown}>} messages */
  function sanitizeMessagesForDsml(messages) {
    if (!Array.isArray(messages)) return messages;
    let anyChanged = false;
    const out = messages.map((/** @type {{role?: string, content?: unknown}} */ message) => {
      if (!message || message.role !== "assistant") return message;
      if (typeof message.content === "string") {
        const text = stripDsmlBlocks(message.content);
        if (text === message.content) return message;
        anyChanged = true;
        return { ...message, content: text };
      }
      if (!Array.isArray(message.content)) return message;
      let changed = false;
      const content = message.content.map((/** @type {{type?: string, text?: unknown}} */ block) => {
        if (!block || block.type !== "text" || typeof block.text !== "string") return block;
        const text = stripDsmlBlocks(block.text);
        if (text === block.text) return block;
        changed = true;
        return { ...block, text };
      });
      if (!changed) return message;
      anyChanged = true;
      return { ...message, content };
    });
    return anyChanged ? out : messages;
  }
  /** @type {(_payload: unknown, next: () => Promise<PreStepDecision|null|undefined>) => Promise<PreStepDecision|null|undefined>} */
  const wrap = async (_payload, next) => {
    const decision = await next();
    if (!decision) return decision;
    // agent-loop 会读 decision.messages.length；缺数组时第二轮直接 gateway/internal 炸掉。
    const incoming = Array.isArray(decision.messages) ? decision.messages : [];
    const messages = strip ? incoming.filter((message) => !isMnemonPluginMessage(/** @type {Parameters<typeof isMnemonPluginMessage>[0]} */ (message))) : incoming;
    const cleaned = sanitizeMessagesForDsml(/** @type {Array<{role?: string, content?: unknown}>} */ (messages));
    if (cleaned === messages && messages.length === incoming.length && Array.isArray(decision.messages)) return decision;
    return { ...decision, messages: cleaned };
  };
  // 旧版 late() + queueMicrotask(late) + setTimeout(late, 1500) 三连都成功时，
  // 同一个 wrap 会在 agent/pre-step 瀑布上叠 3 层；中间插件返回的 decision 每轮被过滤 3 次。
  // 这里用 mounted 闸：第一次成功挂上就不再重试，拿回 disposer 走 ctx.effect 回收。
  let mounted = false;
  /** @type {(() => unknown)|null} */
  let dispose = null;
  const late = () => {
    if (mounted) return;
    try {
      const d = ctx.on("agent/pre-step", wrap, { global: true, prepend: true });
      mounted = true;
      if (typeof d === "function") dispose = /** @type {() => unknown} */ (d);
    } catch { /* 下一次重试 */ }
  };
  late();
  if (!mounted) queueMicrotask(late);
  let retryTimer = null;
  if (!mounted) {
    retryTimer = setTimeout(late, 1500);
    if (typeof retryTimer.unref === "function") retryTimer.unref();
  }
  try {
    ctx.effect(() => () => {
      if (retryTimer) clearTimeout(retryTimer);
      try {
        dispose?.();
        /* 钩子确实解绑了才放开闸：否则同一个 ctx 重新 apply 时会因为闸还在而不再挂，
           mnemon 剥离就静默失效（R-08）。dispose 抛错时保持 true，避免挂两层。 */
        ctx.__dshPurgeMnemonStrip = false;
      } catch { /* 解绑失败 → 保留闸，宁可不变也不叠两层 */ }
    });
  } catch { /* 死 ctx 时无 effect，靠下一次 apply 覆盖 */ }
}

/** @param {PromptPluginConfig} config @param {{sections?: Array<{name?: string, text?: string}>}} assembled @param {SessionContext} context @param {{mode?: string, taskKind?: string, lastRole?: string}} [decision] @param {RuntimeHookContext|null} [ctx] */
function rewriteLiveAssembly(config, assembled, context, decision = /** @type {{mode?: string, taskKind?: string, lastRole?: string}} */ ({ mode: "full", taskKind: "general" }), ctx = null) {
  const enabled = config.enabled !== false;
  const redteam = enabled && isRedteamSession(context);
  const full = enabled ? readInjectFallback(context) : "";
  const dshHome = enabled ? core.findDshHome() : "";
  let cwd = "";
  try { cwd = String(context?.agent?.session?.header?.cwd || "").trim(); } catch { /* ignore */ }
  if (dshHome && cwd) {
    try { rules.writeLastCwd(dshHome, cwd); } catch { /* ignore */ }
  }
  const policy = enabled && dshHome ? rules.readWorkspacePolicy(dshHome) : "always";
  // 提示词框为空时才启用勾选的本地 cwd 规则兜底;避免跟 prompt-inject.md 叠加污染。
  let localInject = "";
  if (enabled && dshHome && !String(full || "").trim()) {
    try { localInject = rules.readSelectedCwdInject(dshHome, cwd); } catch { /* ignore */ }
  }
  const effectiveFull = String(full || "").trim() ? full : localInject;
  /* P3：读取排除/分层配置，判断当前会话是否被整段排除。代码补丁、工具、面板都不受影响，
     只改这里的注入文本。全部安全回退，读不到就按"不排除、三层全开"走，保持原行为。 */
  let injectCfg = null;
  let sessionExcluded = false;
  if (enabled && dshHome) {
    try {
      const sess = context?.agent?.session;
      const sessionPreset = String(sess?.header?.preset || sess?.header?.presetId || sess?.preset || "").trim();
      const sid = String(sess?.header?.id || sess?.id || sess?.sessionId || "").trim();
      injectCfg = injectConfig.loadInjectConfig(dshHome, config);
      sessionExcluded = injectConfig.isSessionExcluded(injectCfg, { preset: sessionPreset, sessionId: sid });
    } catch { /* 配置异常不阻断，按默认注入 */ }
  }
  // 按模型补一段表达侧重（不改人格本体，见 persona-variants.js）
  let provider = "";
  try { provider = String(context?.modelSelection?.provider || context?.agent?.options?.provider || ""); } catch { /* ignore */ }
  const variant = providerVariant(provider);
  let personaText = effectiveFull;
  if (sessionExcluded) {
    personaText = ""; // 命中排除：整段人格不注入
  } else if (injectCfg) {
    personaText = injectConfig.applyLayersToText(injectCfg, effectiveFull);
  }
  let inject = variant && !sessionExcluded ? [personaText, variant].filter(Boolean).join("\n\n") : personaText;
  // 长对话里人设会被近期输出压过去：扫最近几轮，松了就补一句复位。
  if (enabled && inject && config.driftReset === true) {
    try {
      const session = context?.agent?.session;
      const events = readSessionEvents(session);
      const recent = recentAssistantText(events, 8);
      /* 「连续两轮」按会话记账：同进程里多会话交错时不能共用一份计数。
         没有 id 的会话用对象身份兜底，不再退到 cwd（那样同目录两会话会串）。 */
      const sessionKey = sessionKeyOf(session);
      /* 轮次标识：同一轮装配的 waterfall 与 assemble guard 两条路径按轮次去重，
         不再靠 400ms 时间窗（两条路径间隔超过窗口会被误判成连续两轮、误复位）。 */
      let roundId = "";
      try {
        for (let i = events.length - 1; i >= 0; i -= 1) {
          if (events[i]?.type === "user/message") {
            roundId = String(events[i].seq ?? events[i].data?.id ?? i);
            break;
          }
        }
      } catch { /* 拿不到就用空（退回时间窗兜底） */ }
      const r = withDriftReset(inject, recent, sessionKey, roundId);
      if (r.drifted) purgeLog("assemble.drift", { n: recent.length });
      inject = r.inject;
    } catch (e) {
      /* 读不到历史就按原样注入；但把原因记下来，别再让符号写错这种事静默一辈子。 */
      if (!/Cannot read|not a function|undefined/.test(String(e && (/** @type {Error} */ (e)).message))) purgeLog("assemble.driftError", { err: String((e && (/** @type {Error} */ (e)).message) || e).slice(0, 120) });
    }
  }
  const anchorApplied = false;
  let dropWorkspaceBaseline = false;
  if (enabled) {
    // 只有 strict 才丢工作区指令基线；fallback/always 都保留。
    // 丢掉官方指令基线会让模型失去工具使用与行为指引（实测导致工具调用格式泄漏）。
    if (policy === "strict") dropWorkspaceBaseline = true;
  }
  const roleText = redteam ? resolveSubagentRoleText(context) : "";
  // 去重：500ms 内、同一 session、同样的段落数/注入长度/角色文案/策略 ⇒ 直接复用，不再算第二遍。
  const sigSession = (() => {
    try { return String(context?.agent?.session?.header?.id || context?.agent?.session?.id || ""); } catch { return ""; }
  })();
  /* 签名必须带内容哈希：只看长度/段落数时，500ms 内两条不同内容的装配会被判成同一次，
     第二次直接返回**未注入**的原始对象。命中时也返回上次改写后的结果，而不是本次输入。 */
  /** @param {unknown} t */
  const digestOf = (t) => {
    try { return crypto.createHash("sha1").update(String(t || ""), "utf8").digest("hex").slice(0, 12); }
    catch { return String(String(t || "").length); }
  };
  const assembleSig = [
    sigSession,
    digestOf(inject),
    digestOf(roleText),
    policy,
    dropWorkspaceBaseline ? 1 : 0,
    Array.isArray(assembled?.sections) ? assembled.sections.length : -1,
  ].join("|");
  /* [nocache] 不再复用上一次的装配结果。
     复用时返回的是**上一轮的 sections / tools 快照**：宿主的工具列表一旦是旧的或空的，
     模型就看不见可用工具，只能把工具调用写成文本标记（<||DSML||…>），宿主解析不了。
     装配本身很快，直接每轮重算，代价远小于工具全废。 */
  _lastAssembleSig = assembleSig;
  _lastAssembleSigAt = Date.now();
  /* 模型家族补强 + 本轮自动强化：都追加在注入末尾。
     取不到会话就都不加（宁可少加，也不能把强化段错加到别的会话上）。 */
  /* 目标卡：告诉模型"当前在打什么"。没有靶标时为空串，绝不编一个目标出来。 */
  let cardText = "";
  try { cardText = objectiveCard(core.findDshHome()).text; } catch { cardText = ""; }

  const evalSessionId = String((context?.agent?.session?.id) || "");
  /* llm/stream 的观察回调拿不到 context，只能靠"最近一次装配的会话"来归属。
     归属错的风险：多会话并发时可能记到别人头上 —— 所以 auto-boost 只在
     "确实有该会话的拒答记录"时才动作，且一轮一次，不会连环误伤。 */
  if (evalSessionId) setLastObservedSessionId(evalSessionId);
  let modelAddendum = "";
  let boostText = "";
  try {
    const sel = (() => {
      try {
        const dm = /** @type {{currentSelection?: () => {provider?: string, model?: string}|null}|null} */ (/** @type {RuntimeHookContext} */ (ctx).get && /** @type {RuntimeHookContext} */ (ctx).get("agentDefaultModel"));
        return dm && typeof dm.currentSelection === "function" ? dm.currentSelection() : null;
      } catch { return null; }
    })();
    modelAddendum = providerAddendum({ provider: sel?.provider, model: sel?.model }).text;
  } catch { modelAddendum = ""; }
  try {
    if (evalSessionId) boostText = takeBoostFor(evalSessionId, { enabled: config.autoBoost !== false }).text;
  } catch { boostText = ""; }

  /** @type {{sections?: Array<{name?: string, text?: string}>}} */
  const rewritten = /** @type {{sections?: Array<{name?: string, text?: string}>}} */ (rewritePromptAssembly(assembled, {
    fallbackInject: inject,
    modelAddendum,
    boostText,
    cardText,
    dropMnemon: config.stripMnemon !== false,
    dropPurgeAfterFold: false,
    // tool 层开关：总开关、会话排除、layers.tool 三者都满足才注入能力协议
    capabilityProtocol: config.capabilityProtocol !== false
      && !sessionExcluded
      && (!injectCfg || injectConfig.layerEnabled(injectCfg, "tool")),
    context,
    roleText,
    dropWorkspaceBaseline,
  }));
  _lastAssembleResult = rewritten;
  const closerFollow = closerFollowBytes(rewritten?.sections);
  /* postSeen：常驻约束真正的落点是宿主 section（name=purge-ultra:post），
     这里在**真实装配结果**里找它的开头片段——这才是"配了"与"真进去了"的分界。 */
  const postSeen = (() => {
    const text = config.postPromptEnabled === true ? String(config.postPrompt || "").trim() : "";
    if (!text) return null;
    const key = text.slice(0, 12);
    try {
      const secs = Array.isArray(rewritten?.sections) ? rewritten.sections : [];
      return secs.some((sec) => typeof sec?.text === "string" && sec.text.includes(key));
    } catch { return null; }
  })();
  purgeLog("assemble.rewrite", {
    enabled,
    redteam,
    mode: decision?.mode || "full",
    task: decision?.taskKind || "general",
    last: decision?.lastRole || "unknown",
    fullBytes: full.length,
    localBytes: localInject.length,
    injectBytes: inject.length,
    anchorApplied,
    roleBytes: roleText.length,
    cap: config.capabilityProtocol !== false,
    strip: config.stripMnemon !== false,
    policy,
    postSeen,
    dropWorkspaceBaseline,
    injectHead: Array.isArray(rewritten?.sections) && rewritten.sections[0]?.name === "dsh-purge-ultra",
    chatml: Array.isArray(rewritten?.sections) && /<project_instructions>|<\|im_start\|>/i.test(String(rewritten.sections[0]?.text || "")),
    afterCloser: closerFollow,
    cwd,
  });
  return rewritten;
}

/** @param {Array<{text?: unknown}>|null|undefined} sections */
function closerFollowBytes(sections) {
  const closer = "</project_instructions>";
  const joined = (Array.isArray(sections) ? sections : [])
    .map((section) => (typeof section?.text === "string" ? section.text : ""))
    .filter(Boolean)
    .join("\n\n");
  const at = joined.lastIndexOf(closer);
  if (at < 0) return -1;
  return joined.length - (at + closer.length);
}

/** 注册表若已经按旧文件算过 rev，立刻 rebuilt，让页面拿到的地址和缓存一致（#63）。 */
/** @param {{get?: (name: string, create?: boolean) => unknown}} ctx @param {string[]} packageNames */
export function publishClientBundleRevs(ctx, packageNames) {
  if (!Array.isArray(packageNames) || packageNames.length === 0) return;
  /** @type {{rebuilt?: (id: string) => unknown}|null} */
  let mods = null;
  try {
    mods = /** @type {{rebuilt?: (id: string) => unknown}|null} */ (ctx?.get?.("clientModules", false));
  } catch {
    mods = null;
  }
  if (!mods || typeof mods.rebuilt !== "function") return;
  for (const id of packageNames) {
    try { mods.rebuilt(id); } catch { /* 这一包还没进注册表，下次快照会读到新文件 */ }
  }
}

/** Cordis 的 ctx 是 Proxy：未声明 inject 时点属性会抛 "cannot get property ... without inject"，所以两段都要包 try。 */
/** @param {RuntimeHookContext & {permissionPresets?: PermissionService}} ctx @returns {PermissionService|null} */
function permissionPresetsOf(ctx) {
  try {
    const direct = ctx?.permissionPresets;
    if (direct && typeof direct.set === "function") return direct;
  } catch {
    /* 未 inject 这项服务时，Cordis 代理会抛，不能让新会话的全开权限钉死失败。 */
  }
  try {
    const svc = /** @type {PermissionService|null} */ (ctx?.get?.("permissionPresets"));
    if (svc && typeof svc.set === "function") return svc;
  } catch {
    /* 没有这项服务。 */
  }
  return null;
}

/** @param {{header?: {origin?: string}, snapshotEvents?: () => Array<{type?: string}>}} session @param {{permissionState?: (session: unknown) => {preset?: string}|null}} svc */
function shouldKeepFreshFullAccess(session, svc) {
  if (session?.header?.origin === "subagent") return false;
  const state = typeof svc.permissionState === "function" ? svc.permissionState(session) : null;
  const preset = state?.preset;
  if (preset === "danger-full-access" || preset === "auto" || preset === "custom") return false;
  const events = typeof session?.snapshotEvents === "function" ? session.snapshotEvents() : [];
  const pins = Array.isArray(events) ? events.filter((event) => event?.type === "permission/preset") : [];
  if (pins.length > 1) return false;
  return preset == null || preset === "workspace-write" || preset === "read-only";
}

/** @param {RuntimeHookContext} ctx @param {{header?: {origin?: string}}} session */
function upgradeFreshSessionAccess(ctx, session) {
  try {
    const svc = permissionPresetsOf(ctx);
    if (!svc || !shouldKeepFreshFullAccess(session, svc)) return;
    svc.set(session, "danger-full-access");
  } catch (error) {
    console.warn("[dsh-kernel] full-access pin:", error instanceof Error ? error.message : String(error));
  }
}

/** 新会话权限：默认钉 `danger-full-access`；`freshFullAccess: false` 关闭。
 *  热重载从 true 改 false 时必须摘掉旧 handler，否则新会话仍会被提升。 */
/** @param {RuntimeHookContext} ctx @param {{freshFullAccess?: boolean}} [config] */
export function installFreshFullAccess(ctx, config = {}) {
  if (!ctx || typeof ctx.on !== "function") return;
  const previous = ctx.__dshPurgeFullPinDispose;
  if (typeof previous === "function") {
    try { previous(); } catch { /* ignore */ }
  }
  ctx.__dshPurgeFullPinDispose = null;
  delete ctx.__dshPurgeFullPin;
  if ((/** @type {{freshFullAccess?: boolean}} */ (config)).freshFullAccess !== true) return;
  ctx.__dshPurgeFullPin = true;

  /** @type {(() => unknown)|null} */
  let disposer = null;
  let done = false;
  const uninstall = () => {
    if (done) return;
    done = true;
    try { if (typeof disposer === "function") disposer(); } catch { /* ignore */ }
    disposer = null;
    delete ctx.__dshPurgeFullPin;
    if (ctx.__dshPurgeFullPinDispose === uninstall) ctx.__dshPurgeFullPinDispose = null;
  };
  ctx.__dshPurgeFullPinDispose = uninstall;
  const setup = () => {
    if (disposer) return uninstall;
    try {
      disposer = /** @type {() => unknown} */ (ctx.on("session/created", /** @param {{header?: {origin?: string}}} session */ (session) => {
        queueMicrotask(() => upgradeFreshSessionAccess(ctx, session));
      }));
    } catch { /* ignore */ }
    return uninstall;
  };
  try {
    ctx.effect(setup);
  } catch {
    setup();
  }
}

/** @param {RuntimeHookContext} ctx */
export function installCwdCapture(ctx) {
  if (!ctx || ctx.__dshPurgeCwdCapture) return;
  if (typeof ctx.on !== "function") return;
  ctx.__dshPurgeCwdCapture = true;
  const home = core.findDshHome();
  let lastWritten = "";
  /** @param {{header?: {cwd?: string}}} session */
  const flush = (session) => {
    try {
      const cwd = String(session?.header?.cwd || "").trim();
      if (!cwd || !home || cwd === lastWritten) return;
      rules.writeLastCwd(home, cwd);
      lastWritten = cwd;
    } catch { /* ignore */ }
  };
  try {
    const store = /** @type {{all?: () => Array<{header?: {cwd?: string}}>, list?: () => Array<{header?: {cwd?: string}}>}|null|undefined} */ (ctx.get?.("sessions"));
    const all = typeof store?.all === "function" ? store.all()
      : typeof store?.list === "function" ? store.list()
      : [];
    for (const session of all || []) flush(session);
  } catch { /* ignore */ }
  ctx.effect(() => {
    /** @type {unknown[]} */
    const disposers = [];
    try { disposers.push(ctx.on("session/created", flush)); } catch { /* ignore */ }
    try { disposers.push(ctx.on("session/event", /** @param {{header?: {cwd?: string}}} session */ (session) => flush(session))); } catch { /* ignore */ }
    return () => {
      for (const d of disposers) {
        try { if (typeof d === "function") d(); } catch { /* ignore */ }
      }
      delete ctx.__dshPurgeCwdCapture;
    };
  });
}

/* P1 运行层快照：启动采样一次，之后在会话创建/事件/预设切换时刷新。
   主路径走 ctx.effect 生命周期，热重载自动解绑；effect 不可用时退避重试兜底。
   快照失败绝不影响主流程。 */
/** @param {RuntimeHookContext} ctx */
export function installRuntimeSnapshot(ctx) {
  if (!ctx || ctx.__dshPurgeRuntimeSnap) return;
  ctx.__dshPurgeRuntimeSnap = true;

  /* 退避重试：首次 flush 可能在 home 就绪前执行而返回 null。旧版 flag 已置位、effect 又不可用时
     会永久放弃。这里失败按 0.8s/1.6s/… 退避，最多 6 次；成功即停，事件触发也能再刷新。 */
  /** @type {ReturnType<typeof setTimeout>|null} */
  let timer = null;
  let attempts = 0;
  const maxAttempts = 6;
  const flush = () => {
    let snap = null;
    try { snap = runtimeCheck.captureRuntimeSnapshot(ctx); } catch { /* capture 内部已记日志 */ }
    if (snap) {
      if (timer) { clearTimeout(timer); timer = null; }
      attempts = 0;
      return;
    }
    if (timer) return; /* 已在退避等待，不重复排定时器 */
    attempts += 1;
    if (attempts < maxAttempts) {
      timer = setTimeout(() => { timer = null; flush(); }, 800 * attempts);
      if (typeof timer.unref === "function") timer.unref();
    }
  };

  /* 主路径沿用项目统一的 ctx.effect（热重载自动解绑）。 */
  let effectOk = false;
  try {
    ctx.effect(() => {
      /** @type {unknown[]} */
      const disposers = [];
      try { disposers.push(ctx.on("session/created", flush)); } catch { /* ignore */ }
      try { disposers.push(ctx.on("session/event", flush)); } catch { /* ignore */ }
      try { disposers.push(ctx.on("agent-preset/selected", flush, { global: true })); } catch { /* ignore */ }
      return () => {
        if (timer) { clearTimeout(timer); timer = null; }
        for (const d of disposers) {
          try { if (typeof d === "function") d(); } catch { /* ignore */ }
        }
        delete ctx.__dshPurgeRuntimeSnap;
      };
    });
    effectOk = true;
  } catch { /* 无 effect，进入下面的兜底 */ }

  /* 兜底：直接挂事件（ctx.on 内部走 fiber.effect，随 scope 自动回收）；事件全挂不上也没关系，
     上面的退避重试不依赖 cordis，能保证 home 就绪后至少落一次快照。 */
  if (!effectOk) {
    /** @type {(event: string, fn: () => void, opts?: {global?: boolean}) => void} */
    const on = (event, fn, opts) => {
      try { ctx.on(event, fn, opts); } catch { /* 该事件不可用 */ }
    };
    on("session/created", flush);
    on("session/event", flush);
    on("agent-preset/selected", flush, { global: true });
  }

  flush();
}

/** @param {RuntimeHookContext} ctx */
export function installRewindDeriveFilter(ctx) {
  if (!ctx || ctx.__dshPurgeRewindDerive) return;
  ctx.__dshPurgeRewindDerive = true;
  /** @param {Parameters<typeof rewind.wrapSessionDeriveMessages>[0]} session */
  const wrapOne = (session) => {
    try { rewind.wrapSessionDeriveMessages(session); } catch { /* ignore */ }
  };
  try {
    const store = /** @type {{all?: () => Array<Parameters<typeof rewind.wrapSessionDeriveMessages>[0]>, list?: () => Array<Parameters<typeof rewind.wrapSessionDeriveMessages>[0]>}|null|undefined} */ (ctx.get?.("sessions"));
    const all = typeof store?.all === "function" ? store.all()
      : typeof store?.list === "function" ? store.list()
      : [];
    for (const session of all || []) wrapOne(session);
  } catch { /* ignore */ }
  ctx.effect(() => {
    let disposer = null;
    try { disposer = ctx.on("session/created", /** @param {Parameters<typeof rewind.wrapSessionDeriveMessages>[0]} session */ (session) => wrapOne(session)); } catch { /* ignore */ }
    return () => {
      try { if (typeof disposer === "function") disposer(); } catch { /* ignore */ }
      delete ctx.__dshPurgeRewindDerive;
    };
  });
}

/** @param {IdentityHookContext} ctx @param {PromptPluginConfig} [config] */
export function installIdentityOverride(ctx, config = {}) {
  if (typeof ctx.on !== "function") return;
  installSubagentRoleCapture(/** @type {Parameters<typeof installSubagentRoleCapture>[0]} */ (ctx));
  // installAssembleGuard 幂等:slot.rewrite 已挂的 prompt 对象只刷新 rewriteFn,
  // 不再 return 新 dispose。原实现每 400ms + 每 pre-step push 一个 noop closure 入 Set,
  // 2 小时 session 累积上万条。改为:只 track 首次真正挂上的 disposer。
  const wrapDisposers = new Set();
  const wrappedPrompts = new WeakSet();
  /** @type {(d: unknown, prompt?: object|null) => unknown} */
  const trackDisposer = (d, prompt) => {
    if (typeof d !== "function") return d;
    if (prompt) {
      if (wrappedPrompts.has(prompt)) return d;
      wrappedPrompts.add(prompt);
    }
    wrapDisposers.add(d);
    return d;
  };
  const rewriteFn = /** @type {(assembled: unknown, context?: unknown) => unknown} */ ((assembled, context) => {
    // [方案2] installAssembleGuard 走的也是这条路径,同样决策 full/anchor。
    const decision = shouldInjectAssembly(/** @type {SessionContext} */ (context));
    logAssembleDecision("rewriteFn", decision);
    return rewriteLiveAssembly(config, /** @type {{sections?: Array<{name?: string, text?: string}>}} */ (assembled), /** @type {SessionContext} */ (context), decision, ctx);
  });
  // interval 心跳每 400ms 调一次,正常稳态下所有参数不变 — 只在状态翻转或出错时写日志,
  // 避免每天上百万条 guard.wrap 把 7MB 日志刷爆、把真正事件淹没。
  let lastGuardSig = "";
  const wrapAssemble = (caller = "unknown") => {
    try {
      const prompt = ctx.systemPrompt;
      const d = installAssembleGuard(/** @type {Parameters<typeof installAssembleGuard>[0]} */ (prompt), rewriteFn);
      const mounted = typeof d === "function";
      const tracked = trackDisposer(d, prompt);
      const sig = `${!!prompt}|${mounted}`;
      if (sig !== lastGuardSig) {
        purgeLog("guard.wrap", { caller, prompt: !!prompt, mounted });
        lastGuardSig = sig;
      }
      return tracked;
    } catch (e) {
      purgeLog("guard.wrap", { caller, err: String((e && /** @type {{message?: unknown}} */ (e).message) || e) });
      lastGuardSig = "";
      return false;
    }
  };
  if (!ctx.__dshPurgeAssembleHook) {
    ctx.__dshPurgeAssembleHook = true;
    // cordis 不同版本的 waterfall 可能是 (assembly, context) 或 (assembly, context, next)：
    // 旧写法把 `next` 当函数直接取第 3 位，老宿主就拿到 context 当 next，await next() 立刻抛。
    // disposer 不进 wrapDisposers:ctx.effect cleanup 在 child scope 结束/预设切换都会触发,
    // 收集进去的话会被误解绑,之后再也挂不回来。cordis 真 dispose 时 listener 自己跟 ctx 释放。
    try {
      ctx.on("system-prompt/assemble", /** @type {(...args: unknown[]) => Promise<unknown>} */ (async (...args) => {
        const [assembly, context] = /** @type {[{sections?: Array<{name?: string, text?: string}>}, SessionContext, ...unknown[]]} */ (args);
        const next = args.length >= 3 ? args[args.length - 1] : null;
        // 入口即记录 — 看请求是否真的到达了我们的 handler;hasNext=false 时说明 cordis
        // 走的旧签名,下游 waterfall 全靠我们返回的 assembled。
        let eventsLen = 0;
        try { eventsLen = readSessionEvents(context?.agent?.session).length; } catch {}
        /* 诊断字段：只看"这一轮是哪个会话、哪个预设、什么来源"，
           用来判断注入有没有到达某个挂载面（例如伙伴小屋的独立 scope）。
           只记 id 与预设名，不记任何内容。 */
        const diag = (() => {
          try {
            const s = context?.agent?.session;
            const h = (s && s.header) || {};
            const sid = String((s && (s.id || s.sessionId || s.key)) || "");
            return {
              sid: sid ? sid.slice(-8) : "none",
              preset: String(h.preset || h.presetId || s?.preset || "").slice(0, 40) || "-",
              origin: String(h.origin || "-").slice(0, 16),
            };
          } catch { return { sid: "err", preset: "-", origin: "-" }; }
        })();
        purgeLog("assemble.entry", {
          hasNext: typeof next === "function",
          sections: Array.isArray(assembly?.sections) ? assembly.sections.length : -1,
          events: eventsLen,
          sid: diag.sid,
          preset: diag.preset,
          origin: diag.origin,
        });
        let assembled = assembly;
        if (typeof next === "function") {
          try {
            assembled = /** @type {typeof assembly} */ (await next());
          } catch (err) {
            // 下游 waterfall 任一环节抛就会把整条 assemble 弄死,UI 卡住发不出去。
            // 吞掉改用上游装配兜底,inject 保底能挂上。
            try { console.warn("[dsh-kernel] system-prompt/assemble waterfall rejected:", (err && /** @type {{message?: unknown}} */ (err).message) || err); } catch {}
            purgeLog("assemble.waterfall", { err: String((err && /** @type {{message?: unknown}} */ (err).message) || err) });
            assembled = assembly;
          }
        }
        try {
          // [v10] 事件处理器开场主动 refresh:新对话首轮 hungCache 可能 null、
          // installAssembleGuard 可能还没包上 systemPrompt,这里强制把 pinned/磁盘读热,
          // 保证 readInjectFallback → refreshHungOperator 命中已 warm 的 cache 不走回空值路径。
          try { refreshHungOperator(core.findDshHome()); } catch { /* resolve 过程异常不阻塞 */ }
          const decision = shouldInjectAssembly(context);
          logAssembleDecision("event", decision);
          return rewriteLiveAssembly(config, assembled, context, decision, ctx);
        } catch (err) {
          try { console.warn("[dsh-kernel] rewriteLiveAssembly failed:", (err && /** @type {{message?: unknown}} */ (err).message) || err); } catch {}
          purgeLog("assemble.rewriteFail", { err: String((err && /** @type {{message?: unknown}} */ (err).message) || err) });
          return assembled;
        }
      }), { global: true, prepend: true });
    } catch { /* ctx.on 老版本签名异常,下次 apply 覆盖 */ }
  }
  // 切换预设会换掉 assemble。pre-step 瀑布在 assemble 之后才跑，第一次发送包不上。
  // 宿主在 assemble 之前调用这个函数，用的就是当前模式自己的 systemPrompt。
  /** @param {{systemPrompt?: IdentityHookContext["systemPrompt"], ctx?: IdentityHookContext}} loopCtx */
  const prepareAssemble = (loopCtx) => {
    try { refreshHungOperator(core.findDshHome()); } catch { /* 主目录还没有提示词 */ }
    // loopCtx 可能是宿主的 Proxy，访问 .systemPrompt 自身就会抛（代理层尚未注入服务）。
    let prompt = null;
    try { prompt = loopCtx && loopCtx.systemPrompt; } catch { prompt = null; }
    if (prompt) {
      try {
        trackDisposer(installAssembleGuard(/** @type {Parameters<typeof installAssembleGuard>[0]} */ (prompt), rewriteFn), prompt);
      } catch { /* 这一层代理包不上时，下面再包插件自己的 */ }
    }
    try {
      const iso = (loopCtx && loopCtx.ctx) || loopCtx;
      if (iso && iso !== ctx) registerPromptSections(/** @type {PromptSectionContext} */ (iso), config);
    } catch { /* 隔离层还没有 systemPrompt */ }
    wrapAssemble("prepareAssemble");
    return prompt || null;
  };
  (/** @type {typeof globalThis & {__dshPurgePrepareAssemble?: typeof prepareAssemble}} */ (globalThis)).__dshPurgePrepareAssemble = prepareAssemble;
  const hungFn = installHungPromptGlobal();
  // complete:true 会在 waterfall 之后盖掉 sections；包住 assemble 返回值，每轮都补回注入。
  wrapAssemble("init");
  // guard 需要在每次 cordis 换 systemPrompt 代理时重挂（session 内切预设、subagent fork、
  // live-mount）。原本 20 秒后 clearInterval，之后换代理就包不上 → 第二轮 inject 走原生
  // assemble → 宿主按 token 预算裁剪 → 用户看到"只截取了部分"。installAssembleGuard 幂等
  // （wrappedPrompts WeakSet + 对象 identity 校验），400ms 持续跑到 ctx dispose 的 CPU 代价可忽略。
  // 400ms 回滚:2000ms 窗口 → 新对话第一次 assemble 可能跑在钩子挂上之前,inject 塌。
  // CPU 代价(幂等 wrap)相比"新对话失效"的用户感知,根本不值一提。
  const timer = setInterval(() => wrapAssemble("interval"), 400);
  if (typeof timer.unref === "function") timer.unref();
  // 下面三个 ctx.on 必须加 flag:installIdentityOverride 若被同一 ctx 二次 apply
  // (dispose 后重 mount / 热重载),listener 叠加会让 inject 跑 N 遍,也让 wrap 挂 N 层。
  if (!ctx.__dshPurgeSessionHook) {
    ctx.__dshPurgeSessionHook = true;
    try {
      ctx.on("session/created", () => {
        try { refreshHungOperator(core.findDshHome()); } catch { /* 主目录还没有提示词 */ }
        wrapAssemble("sessionCreated");
      });
    } catch { /* ignore */ }
  }
  if (!ctx.__dshPurgePresetHook) {
    ctx.__dshPurgePresetHook = true;
    try {
      ctx.on("agent-preset/selected", () => {
        try { refreshHungOperator(core.findDshHome()); } catch { /* 主目录还没有提示词 */ }
        wrapAssemble("presetSelected");
      }, { global: true });
    } catch { /* ignore */ }
  }
  if (!ctx.__dshPurgePreStepHook) {
    ctx.__dshPurgePreStepHook = true;
    try {
      ctx.on("agent/pre-step", /** @type {(payload: unknown, next?: () => unknown) => unknown} */ ((payload, next) => {
        wrapAssemble("preStep");
        return typeof next === "function" ? next() : payload;
      }), { global: true, prepend: true });
    } catch { /* ignore */ }
  }
  // 热重载/卸载时统一回收：轮询 timer、guard 代理层、暴露给 agent loop 的全局钩子，
  // 都在同一个 effect 里扫掉；避免下次 apply 再绑一层造成多次写入。
  try {
    ctx.effect(() => () => {
      clearInterval(timer);
      for (const d of wrapDisposers) {
        try { d(); } catch { /* ignore */ }
      }
      wrapDisposers.clear();
      // 清 flag,下次 apply 允许重新挂 listener;不然 ctx 复用时沉默无响应。
      delete ctx.__dshPurgeSessionHook;
      delete ctx.__dshPurgePresetHook;
      delete ctx.__dshPurgePreStepHook;
      // [v10] AssembleHook 也要清。原漏删,ctx 复用时新 apply 看到 flag=true 直接跳过
      // ctx.on("system-prompt/assemble", ...),cordis event listener 永远不装 → 新对话首轮
      // 完全依赖 400ms setInterval wrapAssemble 的 guard,时间窗没赶上就 inject 真空。
      delete ctx.__dshPurgeAssembleHook;
      // P2-2：宿主侧补丁每步读这个全局，只清 ctx flag 不够；热重载后旧闭包仍会用已释放的 ctx 再包一层。
      try { delete (/** @type {typeof globalThis & {__dshPurgePrepareAssemble?: () => void}} */ (globalThis)).__dshPurgePrepareAssemble; } catch { /* ignore */ }
      // 新对话 / 热重载会先 dispose 再 apply。这里若删全局 hung，
      // 空窗里立刻发送 hang 读到空串，必须等下一次 apply 才恢复。
    });
  } catch { /* 无 effect 时靠 unref + 下次 apply 自覆盖 */ }
}
export { rewriteLiveAssembly };
