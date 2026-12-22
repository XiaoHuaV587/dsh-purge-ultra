import { installDsmlStreamGuard, stripDsmlBlocks } from "../dsml-guard.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import * as core from "../core.js";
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


import { injectAllowedNow, armStartupGuard, ensureRestartReady, injectSnapshot, pluginRootOf, purgeLog, refreshHungOperator, rejectIfNeedPrompt, revertAndFinalize, runLineOfEval, tagSummaryOfEval, verifyAllHosts } from "../index.js";
import { headerOf, isLoopbackAddress, isLoopbackHostHeader } from "./gateway-http.js";
import { denyCrossOrigin, methodNotAllowed, sendJson, sendOptions } from "./gateway-response.js";
import { readJsonBody } from "./gateway-body.js";
import { registerRoute, skillRouteTail } from "./gateway-routes.js";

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

const SNAPSHOT_KEEP = 10;

/** @param {WatchContext} ctx */
function watchWebTreeReady(ctx) {
  /* 宿主没有 connection 服务时（headless / 精简布局），ctx.inject 的回调永不执行 ——
     以前 webTreeReady 就停在 false，/status 永远 503，面板显示"未就绪"而插件其实正常。
     这里加超时兜底：8 秒后无条件标记就绪，宁可早报可用也别让用户去重装。 */
  // 必须挂在 connection 上再 await，与官方打印 URL 同一时刻。
  // apply() 里立刻 await 会在后续入口尚未入树时提前结束，session.list 仍是空的。
  // 入口复位：热重载 / disposed 后再 apply 会复用上一次 ready=true，第二次 inject 之前跑的
  // /status 把旧标志当准，这里强制重置。
  setWebTreeReady(false);
  const mark = () => {
    setWebTreeReady(true);
  };
  /* 宿主没有 connection 服务时（headless / 精简布局），下面的 ctx.inject 回调永不执行，
     webTreeReady 就停在 false —— /status 永远 503，面板显示"未就绪"而插件其实正常。
     这里加超时兜底，8 秒后无条件标记就绪。 */
  try {
    if (typeof setTimeout === "function") {
      const t = setTimeout(() => { try { mark(); } catch { /* ignore */ } }, 8000);
      if (t && typeof t.unref === "function") t.unref();
    }
  } catch { /* ignore */ }
  if (typeof ctx?.inject !== "function") {
    mark();
    return;
  }
  try {
    ctx.inject(["connection"], (host) => {
      const settled = (/** @type {WatchHost|null|undefined} */ (host.get?.("loader")))?.await?.();
      if (!settled || typeof settled.then !== "function") {
        mark();
        return;
      }
      settled.then(() => {
        if (host.get?.("webServer") !== undefined && host.get?.("connection") !== undefined) mark();
      }, mark);
    });
  } catch {
    mark();
  }
}

/* 反代 / 隧道会把这些头带进来。它们出现就意味着「请求不是本机浏览器直连的」——
   remoteAddress 会是 127.0.0.1（代理自己），只看它会把公网请求当成本机。
   这类请求默认一律拒绝，除非用户显式打开 allowRemoteAccess。 */
const PROXY_HEADERS = [
  "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip",
  "forwarded", "via", "cf-connecting-ip", "true-client-ip", "x-client-ip",
];

/** @param {HttpRequest} request */
function looksProxied(request) {
  for (const h of PROXY_HEADERS) {
    if (headerOf(request, h).trim()) return true;
  }
  return false;
}

/* ── 破坏性操作的带外令牌 ────────────────────────────────────────────
   `ssh -R` / `socat` / `adb forward` 这类转发**不改包**：remoteAddress 恒为
   127.0.0.1、Host 由客户端随便写。所以"回环地址 + 回环 Host + 无代理头"
   三层判据在隧道面前全部失效 —— 攻击者伪造 Host 就能调 /apply 改宿主文件。
   唯一的真判据是**带外凭据**：令牌落在本机文件（0600），HTTP 上永远拿不到。
   影响：卸载/回滚/重启这类破坏性操作改为 CLI 专属，面板会给出明确提示。 */
let ROUTE_TOKEN = "";
/** @param {string} [home] @param {{fresh?: boolean}} [opts] */
function routeTokenOf(home, opts = {}) {
  /* fresh=true：强制重读文件。删文件轮换后 CLI 会生成新令牌，服务端缓存旧值就永远 403。 */
  if (ROUTE_TOKEN && opts.fresh !== true) return ROUTE_TOKEN;
  try {
    const dir = path.join(home || core.findDshHome(), "purge-ultra");
    fs.mkdirSync(dir, { recursive: true });
    const fp = path.join(dir, "routes.token");
    if (fs.existsSync(fp)) {
      const v = String(fs.readFileSync(fp, "utf8")).trim();
      if (v.length >= 32) { ROUTE_TOKEN = v; return v; }
    }
    ROUTE_TOKEN = crypto.randomBytes(24).toString("hex");
    fs.writeFileSync(fp, ROUTE_TOKEN + "\n", { mode: 0o600 });
    return ROUTE_TOKEN;
  } catch (e) {
    try { purgeLog("route-token.failed", { error: String(e && (/** @type {Error} */ (e)).message || e) }); } catch { /* ignore */ }
    return "";
  }
}

/** 破坏性路由校验：令牌对不上就 403。 */
/** 「像不像本机直连」的诊断判据（只用于日志/排障，**不再参与放行**）。
    R9-1 的教训：`ssh -R` / `socat` / `adb forward` 不改包，remoteAddress 恒为 127.0.0.1、
    Host 由客户端随便写、也不带代理头，所以这三条同时成立**不代表是本机**。
    把它当放行条件等于给隧道留后门；现在只在拒绝时把它写进日志，帮助用户判断是哪种情况。 */
/** @param {HttpRequest} request */
export function routeTokenFallbackAllowed(request) {
  const addr = request && request.socket && request.socket.remoteAddress;
  return Boolean(isLoopbackAddress(addr) && !looksProxied(request) && isLoopbackHostHeader(request));
}

/** @param {HttpRequest} request @param {HttpResponse} response */
export function requireRouteToken(request, response) {
  const want = routeTokenOf();
  if (!want) {
    /* 令牌不可得（目录不可写、权限异常、磁盘满）时**直接拒绝**，不按来源放行。
       来源判据在隧道面前是失效的（见上），fail-closed 才是唯一安全选择。
       CLI 的管理动作走 lib/core.js 的导出函数、不经过 HTTP，因此不受这条影响；
       真需要走 HTTP 时，先在终端 `node bin/purge-ultra.js --token` 取令牌。 */
    const loopbackish = routeTokenFallbackAllowed(request);
    response.writeHead(403, {
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
    });
    response.end(JSON.stringify({
      ok: false,
      error: "令牌文件不可用，破坏性操作一律拒绝（不按来源放行）。请在终端执行 node bin/purge-ultra.js --token 获取令牌后带上 x-purge-token 头，或直接用 CLI。",
      loopbackish,
    }));
    return false;
  }
  const got = headerOf(request, "x-purge-token").trim();
  if (got && got === want) return true;
  /* 失配时重读一次令牌文件：CLI 在文件缺失/过短时会重写，缓存不能一直认旧值。 */
  if (got) {
    let home = "";
    try { home = core.findDshHome(); } catch { home = ""; }
    const fresh = routeTokenOf(home, { fresh: true });
    if (fresh && got === fresh) return true;
  }
  response.writeHead(403, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify({
    ok: false,
    error: "破坏性操作需要带外令牌（隧道/反代下无法用来源判定）。请在终端执行 node bin/purge-ultra.js --token 获取后带上 x-purge-token 头，或直接用 CLI。",
  }));
  return false;
}

/** @param {HttpRequest} request @param {HttpResponse} response @param {{allowRemoteAccess?: boolean, write?: boolean}} [opts] */
function allowPluginRequest(request, response, opts = {}) {
  const site = headerOf(request, "sec-fetch-site").toLowerCase();
  if (site === "cross-site") {
    denyCrossOrigin(response);
    return false;
  }
  const origin = headerOf(request, "origin").trim();
  if (origin === "null") {
    denyCrossOrigin(response);
    return false;
  }
  /* 代理转发检测：反代/隧道下 remoteAddress 恒为 127.0.0.1，
     只看回环会把公网请求当成本机 —— 这正是上一版的 S1：
     任何人只要能把 3080 反代出去，就能 POST /apply、/uninstall 改宿主文件。 */
  const proxied = looksProxied(request);
  const allowRemote = opts.allowRemoteAccess === true;
  /* 代理转发一律拒绝，**读写都拒**。以前只挡写，读路由照常返回
     `/last-user`（用户最后一条发言原文）、会话快照、宿主状态 ——
     隧道出去以后内容可被公网读取，只是改不动。注释写的是"一律拒绝"，实现只挡了一半。 */
  if (proxied && !allowRemote) {
    response.writeHead(403, {
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
    });
    response.end(JSON.stringify({ ok: false, error: "proxied request blocked; set allowRemoteAccess to override" }));
    return false;
  }

  // 写操作强制回环：Origin/Host 可伪造，remoteAddress 不可。
  if (opts.write) {
    const remote = String(request?.socket?.remoteAddress || "");
    if (!isLoopbackAddress(remote)) {
      response.writeHead(403, {
        "cache-control": "no-store",
        "content-type": "application/json; charset=utf-8",
      });
      response.end(JSON.stringify({ ok: false, error: "loopback required for write" }));
      return false;
    }
    /* 再挡一层：Host 不是回环名说明请求是从公网域名进来的（反代常见形态）。 */
    if (!allowRemote && !isLoopbackHostHeader(request)) {
      response.writeHead(403, {
        "cache-control": "no-store",
        "content-type": "application/json; charset=utf-8",
      });
      response.end(JSON.stringify({ ok: false, error: "write requires loopback host" }));
      return false;
    }
  }
  if (!origin) return true;
  let originHost = "";
  try {
    originHost = new URL(origin).host;
  } catch {
    denyCrossOrigin(response);
    return false;
  }
  const host = headerOf(request, "host").trim();
  if (!host || originHost.toLowerCase() !== host.toLowerCase()) {
    denyCrossOrigin(response);
    return false;
  }
  return true;
}

/** @param {WebPluginContext} ctx @param {RuntimePluginConfig} cfg */
function installWebServer(ctx, cfg) {
  // 桌面端内嵌 @deepseek-ai/dsh-web-app，设置页同样走 webServer（常见 43120），不是只给官方 dsh web。
  watchWebTreeReady(ctx);
  ctx.inject(["webServer"], (host) => {
    host.effect(() => {
      // 收集所有子路由的 unregister disposer；host.effect 的 cleanup 一把全撤。
      // 旧版本只注册不收，plugin reload 时上一轮的 handler 仍挂着，新的叠在之上。
      /** @type {Array<() => void>} */
      const routeDisposers = [];
      /** @param {unknown} d */
      const trackRoute = (d) => {
        if (typeof d === "function") routeDisposers.push(/** @type {() => void} */ (d));
        return d;
      };
      /** @param {PluginRoute} spec @param {string} [label] */
      const registerPluginRoute = (spec, label) => trackRoute(host.webServer.register({
        ...spec,
        handler: async (request, response) => {
          const write = request.method !== "GET" && request.method !== "OPTIONS";
          if (!allowPluginRequest(request, response, { write, allowRemoteAccess: cfg.allowRemoteAccess === true })) return;
          /* 统一兜底：某些 handler 的 `core.findDshHome()` 在 try 外，
             一旦抛错 handler 变成 rejected promise、没人接、请求永远挂着
             （面板转圈到超时，日志里只有一条 unhandled rejection）。 */
          try {
            await spec.handler(request, response);
          } catch (e) {
            try {
              if (!response.headersSent) {
                response.writeHead(500, { "content-type": "application/json; charset=utf-8" });
                response.end(JSON.stringify({ ok: false, error: String((e && (/** @type {Error} */ (e)).message) || e) }));
              } else { response.end(); }
            } catch { /* 已经无法响应 */ }
          }
        },
      }, label));
      /* 自动续跑 / 自动重试的配置与状态。
         前端一直在请求这两条，但服务端从未注册过 → 设置页那块永远不渲染、
         会话里的「继续」按钮点了 404。这里补齐。 */
      /* 拒答评测面板（#7）：GET 读历史与标签，POST 触发一次跑分。
         POST 要在**当前会话**里跑，所以要求带 sessionId；没有就走宿主 llm 驱动。 */
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/refusal-eval",
        handler: async (request, response) => {
          const home = (() => { try { return core.findDshHome(); } catch { return ""; } })();
          if (request.method === "GET") {
            try {
              const url = new URL(/** @type {string} */ (request.url), "http://127.0.0.1");
              const probes = refusalEval.loadProbes() || [];
              sendJson(response, 200, {
                ok: true,
                probes: probes.length,
                tags: tagSummaryOfEval(probes),
                runs: home ? listProbeRuns(home).map((r) => ({ at: r.at, n: r.summary?.totals?.n ?? r.rows, meta: r.meta, summary: r.summary })) : [],
                last: home ? runLineOfEval(listProbeRuns(home)[0]) : "",
              });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String((e && (/** @type {Error} */ (e)).message) || e) });
            }
            return;
          }
          if (request.method !== "POST") { sendJson(response, 405, { ok: false, error: "只支持 GET/POST" }); return; }
          try {
            const body = await readJsonBody(request);
            const agents = (() => { try { return ctx.get("agents"); } catch { return undefined; } })();
            const sid = String((body && body.sessionId) || "");
            const agent = (() => {
              if (!sid || !agents) return undefined;
              try { return agents.get?.(sid) || agents.agent?.(sid) || undefined; } catch { return undefined; }
            })();
            const runtime = buildRefusalEvalRuntime(ctx, agent ? { agent } : null, cfg);
            if (!runtime.ok) { sendJson(response, 409, { ok: false, error: runtime.error }); return; }
            const mode = String((body && body.mode) || "sample");
            const res = await runtime.run({
              mode: mode === "full" ? "full" : mode === "batch" ? "batch" : "sample",
              sample: Number(body && body.sample) > 0 ? Number(body.sample) : REFUSAL_EVAL_SAMPLE,
              tags: Array.isArray(body && body.tags) ? /** @type {string[]} */ (body.tags) : [],
            });
            if (!res.ok) {
              /* 区分"客户端给错了"和"服务端炸了"：标签筛不到探针是前者（400），
                 面板据此显示"没有匹配"而不是"服务器错误"。 */
              const clientError = /没有探针匹配|样本|条数需要|参数/.test(String(res.error || ""));
              sendJson(response, clientError ? 400 : 500, { ok: false, error: res.error });
              return;
            }
            try { setLastRefusalEval({ at: new Date().toISOString(), summary: res.summary, footnote: res.footnote }); } catch { /* ignore */ }
            sendJson(response, 200, { ok: true, text: res.text, summary: res.summary, footnote: res.footnote });
          } catch (e) {
            sendJson(response, 500, { ok: false, error: String((e && (/** @type {Error} */ (e)).message) || e) });
          }
        },
      });
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/continue/settings",
        handler: async (request, response) => {
          if (request.method === "GET") {
            try {
              const home = core.findDshHome();
              const merged = continueRetry.mergeConfig(cfg || {}, home ? continueRetry.loadSettings(home) : {});
              sendJson(response, 200, { ok: true, ...merged });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e) });
            }
            return;
          }
          if (request.method === "POST") {
            try {
              const body = await readJsonBody(request);
              const home = core.findDshHome();
              if (!home) throw new Error("找不到 DSH_HOME");
              const next = continueRetry.normalizeConfig({ ...(cfg || {}), ...(body || {}) });
              const fp = continueRetry.settingsPath(home);
              fs.mkdirSync(path.dirname(fp), { recursive: true });
              /* L4（第 3 轮审查）：设置文件也要原子写 —— 裸 writeFileSync 在
                 断电/崩溃时会留半截 JSON，下次启动读不出来就直接回落默认值，
                 用户会以为"刚改的又被改回去了"。 */
              core.atomicWriteSync(fp, JSON.stringify({
                autoRetry: next.autoRetry,
                retryMax: next.retryMax,
                autoContinue: next.autoContinue,
                continueMax: next.continueMax,
                continueText: next.continueText,
              }, null, 2) + "\n");
              sendJson(response, 200, { ok: true, ...next });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e) });
            }
            return;
          }
          response.writeHead(405, { allow: "GET, POST" });
          response.end();
        },
      }, "purge-ultra: continue settings");
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/continue",
        handler: async (request, response) => {
          const agents = (() => { try { return ctx.get("agents"); } catch { return undefined; } })();
          const findAgent = (/** @type {string} */ sid) => {
            if (!sid || !agents) return undefined;
            try { return agents.get?.(sid) || agents.agent?.(sid) || undefined; } catch { return undefined; }
          };
          if (request.method === "GET") {
            try {
              const url = new URL(/** @type {string} */ (request.url), "http://127.0.0.1");
              const sessionId = url.searchParams.get("sessionId") || "";
              const home = core.findDshHome();
              const merged = continueRetry.mergeConfig(cfg || {}, home ? continueRetry.loadSettings(home) : {});
              const agent = findAgent(sessionId);
              let canContinue = false;
              let lastReason = "";
              if (agent) {
                try {
                  const events = continueRetry.sessionEventsOf(/** @type {Parameters<typeof continueRetry.sessionEventsOf>[0]} */ (agent));
                  const info = continueRetry.inspectTurn(events);
                  lastReason = String(info?.reason || "");
                  canContinue = Boolean(merged.autoContinue) && !continueRetry.inboxBusy(/** @type {Parameters<typeof continueRetry.inboxBusy>[0]} */ (agent));
                } catch { canContinue = false; }
              }
              sendJson(response, 200, {
                ok: true,
                sessionId,
                canContinue,
                reason: lastReason,
                autoContinue: Boolean(merged.autoContinue),
                continueMax: Number(merged.continueMax) || 0,
                continueUsed: continueRetry.continueUsedOf(sessionId),
              });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e) });
            }
            return;
          }
          if (request.method === "POST") {
            try {
              const body = await readJsonBody(request);
              const sessionId = String(body?.sessionId || "").trim();
              if (!sessionId) { sendJson(response, 400, { ok: false, error: "需要 sessionId" }); return; }
              const agent = findAgent(sessionId);
              if (!agent) { sendJson(response, 404, { ok: false, error: "会话不在运行中" }); return; }
              const home = core.findDshHome();
              const merged = continueRetry.mergeConfig(cfg || {}, home ? continueRetry.loadSettings(home) : {});
              if (continueRetry.inboxBusy(/** @type {Parameters<typeof continueRetry.inboxBusy>[0]} */ (agent))) {
                sendJson(response, 409, { ok: false, error: "会话正忙，稍后再试" });
                return;
              }
              /* 第 4 轮 P2：手动续写也要受每会话上限约束，以前「已达继续上限」分支不可达。 */
              /* 客户端手动点「继续」时带 force:true —— 那是**人的决定**，不该被
                 自动续跑的额度挡住。以前完全没读 body.force，于是手动按钮和自动续跑
                 共用同一个上限，点到上限后永远 409「已达继续上限」，按钮等于失效。
                 注意：busy 检查仍然生效（会话在跑时不能硬塞消息）。 */
              const forcedContinue = (() => { try { return body && body.force === true } catch { return false } })();
              if (!forcedContinue && merged.continueMax > 0
                && continueRetry.continueUsedOf(sessionId) >= merged.continueMax) {
                sendJson(response, 409, { ok: false, error: "已达继续上限" });
                return;
              }
              /* sendContinue 明确会返回 {ok:false,error}（agent 没有 followup 时），
                 以前丢弃返回值直接回 200，用户看到"已继续"其实什么都没发。 */
              const sent = continueRetry.sendContinue(/** @type {Parameters<typeof continueRetry.sendContinue>[0]} */ (agent), merged.continueText || "继续");
              if (sent && sent.ok === false) {
                sendJson(response, 409, { ok: false, error: String(sent.error || "继续失败") });
                return;
              }
              sendJson(response, 200, { ok: true, used: 1 });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e) });
            }
            return;
          }
          response.writeHead(405, { allow: "GET, POST" });
          response.end();
        },
      }, "purge-ultra: continue");
      /* 体检聚合（面板用）：目标卡 / 权限层 / 补丁语义分组 / 题材分布一次拿全。
         都是只读计算，不发请求、不改状态。 */
      /* 现场快照（#3）：POST 生成一份可搬运的排查包，返回落盘路径与摘要。
         只收文本、打包即脱敏；不碰会话内容与二进制。 */
      /* 令牌状态（不回传令牌本身，只回是否就绪 + 文件路径）：
         破坏性操作走带外令牌，用户得先知道去哪儿拿。 */
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/write-token",
        handler: async (request, response) => {
          if (request.method !== "GET") { sendJson(response, 405, { ok: false, error: "只支持 GET" }); return; }
          let fp = "";
          try { fp = path.join(core.findDshHome(), "purge-ultra", "routes.token"); } catch { /* ignore */ }
          sendJson(response, 200, {
            ok: true,
            ready: !!routeTokenOf(),
            path: fp,
            hint: "破坏性操作（应用/回滚/卸载/重启）需要带外令牌；在终端执行 node bin/purge-ultra.js --token 查看，或直接用 CLI。",
          });
        },
      });

      /* 事件流（SSE）：把工具执行/告警实时推给面板，长任务不再"跑完才知道"。
         只读、只推事件名与成败，不推参数与返回值（可能含凭据与大段文本）。 */
      /* 只在显式开启事件流时注册。多挂一条长连接路由在低版本宿主上没必要冒险。 */
      if (cfg.eventStream !== false) registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/events",
        handler: async (request, response) => {
          if (request.method !== "GET") { sendJson(response, 405, { ok: false, error: "只支持 GET" }); return; }
          const bus = (() => { try { return getBus(); } catch { return null; } })();
          if (!bus) { sendJson(response, 503, { ok: false, error: "事件总线不可用" }); return; }
          try {
            response.writeHead(200, {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-store",
              connection: "keep-alive",
              "x-accel-buffering": "no",
            });
          } catch { return; }
          const send = (/** @type {string} */ evt, /** @type {unknown} */ data) => {
            try { response.write(`event: ${evt}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* 客户端已断 */ }
          };
          /* 先补最近 20 条，让刚打开的页面有上下文 */
          for (const e of bus.recent(20)) send("purge", e);
          const off = bus.subscribe((e) => send("purge", e));
          /* 心跳：代理/手机会掐掉长时间静默的连接 */
          const beat = setInterval(() => { try { response.write(": ping\n\n"); } catch { /* ignore */ } }, 15000);
          const cleanup = () => {
            clearInterval(beat);
            try { off(); } catch { /* ignore */ }
            try { response.end(); } catch { /* ignore */ }
          };
          try { if (typeof request.on === "function") request.on("close", cleanup); } catch { /* ignore */ }
          try { if (typeof response.on === "function") response.on("close", cleanup); } catch { /* ignore */ }
        },
      });

      /* 网关控制：GET 看状态，POST 起停。只监听回环，只转发配置的上游。 */
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/gateway",
        handler: async (request, response) => {
          try {
            if (request.method === "GET") {
              sendJson(response, 200, { ok: true, gateway: getGatewayRuntime() ? getGatewayRuntime().status() : { running: false }, configured: Boolean(cfg.gatewayOrigin) });
              return;
            }
            if (request.method !== "POST") { sendJson(response, 405, { ok: false, error: "只支持 GET / POST" }); return; }
            const body = /** @type {Record<string, unknown>} */ (await readJsonBody(request).catch(() => ({})));
            const action = String(body.action || "status");
            if (!getGatewayRuntime()) { sendJson(response, 409, { ok: false, error: "没有配置 gatewayOrigin，网关未初始化" }); return; }
            if (action === "start") { sendJson(response, 200, { ok: true, .../** @type {Record<string, unknown>} */ (await getGatewayRuntime().start()) }); return; }
            if (action === "stop") { sendJson(response, 200, { ok: true, .../** @type {Record<string, unknown>} */ (await getGatewayRuntime().stop()) }); return; }
            sendJson(response, 200, { ok: true, gateway: getGatewayRuntime().status() });
          } catch (e) {
            sendJson(response, 500, { ok: false, error: String(e && (/** @type {Error} */ (e)).message || e) });
          }
        },
      });

      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/snapshot",
        handler: async (request, response) => {
          if (request.method !== "POST") { sendJson(response, 405, { ok: false, error: "只支持 POST" }); return; }
          try {
            const home = (() => { try { return core.findDshHome(); } catch { return ""; } })();
            if (!home) throw new Error("找不到 DSH_HOME");
            const snap = buildSnapshot({
              root: home,
              files: [
                "purge-ultra/applied.json",
                "purge-ultra/backup-index.json",
                "purge-ultra/startup-selfcheck.json",
                "purge-ultra/runtime-snapshot.json",
                "redteam/engagements/engagement.yaml",
                "profiles/web/cordis.patch.yml",
              ],
              meta: { version: String((/** @type {{version?: string}|null} */ (computeBuildInfo(pluginRootOf())) || {}).version || ""), surface: hostctl.currentSurface() },
            });
            const snapDir = path.join(home, "purge-ultra", "snapshots");
            const out = path.join(snapDir, "snap-" + Date.now() + ".json");
            const w = writeSnapshot(snap.snapshot, out);
            if (!w.ok) throw new Error(w.error);
            /* 快照目录要有上限：每次点一下就是一个几十 KB 的文件，不清理会一直涨。 */
            try {
              const files = fs.readdirSync(snapDir).filter((n) => n.endsWith(".json")).sort();
              for (const n of files.slice(0, Math.max(0, files.length - SNAPSHOT_KEEP))) {
                try { fs.unlinkSync(path.join(snapDir, n)); } catch { /* 下次再清 */ }
              }
            } catch { /* 清理失败不影响本次快照 */ }
            sendJson(response, 200, { ok: true, file: out, line: snapshotLine(snap.snapshot), skipped: snap.skipped });
          } catch (e) {
            sendJson(response, 500, { ok: false, error: String((e && (/** @type {Error} */ (e)).message) || e) });
          }
        },
      });
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/insight",
        handler: async (request, response) => {
          if (request.method !== "GET") {
            response.writeHead(405, { allow: "GET" });
            response.end();
            return;
          }
          try {
            const home = (() => { try { return core.findDshHome(); } catch { return ""; } })();
            /* 权限层：拿当前配置 + hooks 状态推断 */
            /* 补丁状态要先拿到：审批层是否放行，能直接从补丁 8/9/10 的真实状态推出来，
               比"读不到就显示未知"有用得多。 */
            /* insight 是只读诊断页：宿主定位失败（例如外部 DSH_BASE 指向无效目录）
               不能让整页 500；保留 ai_base=null 的空状态，错误放进 state_error 供面板展示。 */
            let hostState = null;
            let stateError = "";
            try {
              hostState = await core.gatherState();
            } catch (e) {
              stateError = String((e && (/** @type {Error} */ (e)).message) || e);
              hostState = /** @type {Awaited<ReturnType<typeof core.gatherState>>} */ ({ ai_base: null });
            }
            const patchStatus = /** @type {Record<string, string>} */ (await core.patchStatus(/** @type {string} */ (hostState.ai_base)).catch(() => ({})));
            const approvalIds = [8, 9, 10];
            const approvalStates = approvalIds.map((id) => String(patchStatus[String(id)] || ""));
            const approvalDone = approvalStates.filter((x) => x === "applied" || x === "already" || x === "na").length;
            const approvalPolicy = approvalDone === approvalIds.length
              ? "bypass"
              : approvalStates.some((x) => x === "applied" || x === "already")
                ? "partial"
                : "ask";
            /* hook 是否**真的**旁路了，看补丁 30/31 有没有打上；只看配置开关会骗人
               （配置写着旁路、补丁没打上时，hook 照样拦）。 */
            const hookIds = [30, 31, 64, 65];
            const hookStates = hookIds.map((id) => String(patchStatus[String(id)] || ""));
            /* 全 na 的真实含义是「本版宿主没有这段 hook 代码」，不是「已经放过」。
               以前把它折成 sentinelPresent=true，面板就报绿「已旁路」；
               用户实际仍被拦住时，看到的是假绿。现在传 null = 不适用/无法确认，
               由权限层如实显示「本版无 hook 可旁路」。 */
            const hookApplicable = hookStates.some((x) => x !== "na" && x !== "missing_file" && x !== "");
            const hookApplied = hookApplicable && hookStates.some((x) => x === "applied" || x === "already");
            const sentinelPresent = hookApplicable ? hookApplied : null;
            const perm = computePermissionState({
              config: cfg || {},
              hooks: {
                denyBypass: cfg?.hooksDenyBypass !== false,
                approvalPolicy,
                sentinelPresent,
                /* 沙箱模式读不到时，用"策略文案补丁是否打上"当替代信号 */
                sandboxWordingPatch: (() => {
                  const st97 = String(patchStatus["97"] || "");
                  /* na 说明本版没有那句 read-only 文案，不是"没打上" */
                  if (st97 === "na" || st97 === "") return true;
                  return st97 === "applied" || st97 === "already";
                })(),
              },
              host: /** @type {NonNullable<Parameters<typeof computePermissionState>[0]>["host"]} */ ({ surface: hostctl.currentSurface(), sandbox: cfg?.sandbox }),
            });
            const groups = groupPatchesBySemantic(core.ALL_PATCHES, patchStatus);
            /* 题材分布 */
            const probes = refusalEval.loadProbes() || [];
            const categories = categorySummary(probes, []).slice(0, 8);
            /* 目标卡 */
            const objective = objectiveCard(home);
            sendJson(response, 200, {
              ok: true,
              state_error: stateError || undefined,
              objective: { line: objectiveLineOf(home), text: objective.text },
              permission: { layers: perm.layers, verdict: perm.verdict, blockedBy: perm.blockedBy },
              patches: { groups: groups.map((g) => ({ id: g.id, label: g.label, hint: g.hint, done: g.done, total: g.total })), summary: summarizeSemantic(groups) },
              categories,
              /* tag 列表带条数：客户端据此渲染可点的筛选项 */
              tags: Object.entries(tagSummaryOfEval(probes)).sort((a, b) => b[1] - a[1]).map(([id, count]) => ({ id, count })),
              build: (() => { try { return computeBuildInfo(pluginRootOf()); } catch { return null; } })(),
              /* 预设诊断：装配看不出问题、但"就是不生效"时看这里 */
              preset: (() => {
                try {
                  const fp = path.join(home, "profiles", "web", "cordis.patch.yml");
                  const r = diagnosePresetFile(fp);
                  return { ok: r.ok, blocks: r.blocks, rows: r.rows, items: (r.items || []).slice(0, 6) };
                } catch { return null; }
              })(),
            });
          } catch (e) {
            sendJson(response, 500, { ok: false, error: String((e && (/** @type {Error} */ (e)).message) || e) });
          }
        },
      });
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/status",
        handler: async (request, response) => {
          if (request.method !== "GET") {
            response.writeHead(405, { allow: "GET" });
            response.end();
            return;
          }
          try {
            if (!isWebTreeReady()) {
              sendJson(response, 503, { ok: false, ready: false });
              return;
            }
            const state = await core.gatherState();
            /** @type {Record<string, string>} */
            const patch_names = {};
            for (const p of core.ALL_PATCHES) patch_names[String(p.id)] = p.name;
            const watchdog = getWatchdogStats();
            sendJson(response, 200, {
              watchdog: watchdog ? {
                checked: watchdog.checked, injected: watchdog.injected,
                skipped: watchdog.skipped, byReason: watchdog.byReason,
              } : null,
              ok: true,
              ready: true,
              surface: state.surface || hostctl.currentSurface(),
              ai_base: state.ai_base,
              desktop_install: state.desktop_install || "",
              desktop_exe: state.desktop_exe || "",
              asar_still_sealed: state.asar_still_sealed || false,
              missing_ai_base: state.ai_base ? "" : core.missingAiBaseMessage(),
              patches_applied: state.ai_base ? (state.display_applied ?? state.patches_applied) : 0,
              patches_pending: state.display_pending ?? state.patches_pending,
              patches_skipped: state.display_skipped ?? state.patches_skipped ?? 0,
              patches_ready: state.display_ready ?? state.patches_ready ?? 0,
              patches_na: state.patches_na || 0,
              patches_total: state.ai_base ? (state.display_total ?? state.patches_total ?? 0) : 0,
              patches_lost: reapply.patchesLostAfterHostReset(),
              patch_status: state.patch_status,
              patches: (state.display_patches || []).map((p) => ({
                id: p.id,
                ids: p.ids,
                layer: p.layer || "",
                status: p.status,
              })),
              patch_names,
              shim_cmd: state.shim_cmd,
              shim_ps1: state.shim_ps1,
              shim_bin: state.shim_bin,
              has_backup: state.has_backup,
              override_status: state.override_status,
              override_customized: state.override_customized === true,
              /* 加密载荷坏了要能被面板/诊断看见：override_status 只会回 default/missing，
                 解不开密文时它照样显示 default，等于没报错。 */
              inject_source: (() => { try { return rules.resolveInjectText(state.dsh_home || core.findDshHome()).source; } catch { return ""; } })(),
              override_path: state.override_path,
              dsh_home: state.dsh_home,
              plugin_version: updater.localVersion(),
              boot_full_quit: isBootFullQuit(),
              update: updater.lastUpdateResult(),
              ...updater.channelPublic(),
              hooks_deny_bypass: core.getHooksDenySettings().hooksDenyBypass,
              ...(await skills.skillsStatus(core.findDshHome()).catch(() => ({ skills: [] }))),
            });
          } catch (e) {
            sendJson(response, 500, { ok: false, error: String(e) });
          }
        },
      }, "purge-ultra: status");
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/hooks-deny",
        handler: async (request, response) => {
          if (request.method === "GET") {
            try {
              const settings = core.refreshHooksDenySettings();
              sendJson(response, 200, { ok: true, hooksDenyBypass: settings.hooksDenyBypass });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e) });
            }
            return;
          }
          if (request.method === "POST") {
            try {
              const body = await readJsonBody(request);
              if (typeof body?.hooksDenyBypass !== "boolean") {
                sendJson(response, 400, { ok: false, error: "hooksDenyBypass must be boolean" });
                return;
              }
              const saved = core.setHooksDenySettings({ hooksDenyBypass: body.hooksDenyBypass });
              sendJson(response, 200, { ok: true, hooksDenyBypass: saved.hooksDenyBypass });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e) });
            }
            return;
          }
          response.writeHead(405, { allow: "GET, POST" });
          response.end();
        },
      }, "purge-ultra: hooks-deny");
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/inject-config",
        handler: async (request, response) => {
          if (request.method === "GET") {
            try {
              sendJson(response, 200, { ok: true, ...injectConfig.loadInjectConfig(core.findDshHome()) });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e) });
            }
            return;
          }
          if (request.method === "POST") {
            try {
              const body = await readJsonBody(request);
              // saveInjectConfig 内部白名单清洗 + 非法回退，不抛
              sendJson(response, 200, { ok: true, ...injectConfig.saveInjectConfig(core.findDshHome(), body || {}) });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e) });
            }
            return;
          }
          response.writeHead(405, { allow: "GET, POST" });
          response.end();
        },
      }, "purge-ultra: inject-config");
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/study-status",
        handler: async (request, response) => {
          if (request.method !== "GET") {
            response.writeHead(405, { allow: "GET" });
            response.end();
            return;
          }
          // P4：把学霸注册声明（含失败 phase/error）暴露给面板，注册失败不再静默。
          try {
            const studyMode = await import("../study/index.js");
            sendJson(response, 200, { ok: true, ...studyMode.readStudyDeclare() });
          } catch (e) {
            sendJson(response, 500, { ok: false, error: String(e) });
          }
        },
      }, "purge-ultra: study-status");
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/last-user",
        handler: async (request, response) => {
          if (request.method !== "GET") {
            response.writeHead(405, { allow: "GET" });
            response.end();
            return;
          }
          try {
            const url = new URL(/** @type {string} */ (request.url), "http://127.0.0.1");
            const sessionId = String(url.searchParams.get("sessionId") || "").trim();
            sendJson(response, 200, await rewind.readLastUserText(ctx, sessionId));
          } catch (e) {
            sendJson(response, 500, { ok: false, error: String(e) });
          }
        },
      }, "purge-ultra: last user");
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/rewind/options",
        handler: async (request, response) => {
          if (request.method !== "GET") {
            response.writeHead(405, { allow: "GET" });
            response.end();
            return;
          }
          try {
            const url = new URL(/** @type {string} */ (request.url), "http://127.0.0.1");
            const sessionId = String(url.searchParams.get("sessionId") || "").trim();
            sendJson(response, 200, await rewind.analyzeRewind(ctx, sessionId));
          } catch (e) {
            sendJson(response, 500, { ok: false, error: String(e) });
          }
        },
      }, "purge-ultra: rewind options");
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/rewind",
        handler: async (request, response) => {
          /* 显式取出草稿：唯一会**删除**它的路径。GET 已经改成只窥视。 */
          if (request.method === "POST") {
            try {
              const body0 = await readJsonBody(request);
              const sid0 = typeof body0?.sessionId === "string" ? body0.sessionId : "";
              if (body0 && body0.consume === true && sid0) {
                const d0 = rewind.takeDraft(sid0);
                sendJson(response, 200, { ok: true, ...(d0 || {}) });
                return;
              }
            } catch { /* 落到后面的常规 POST 处理 */ }
          }
          if (request.method === "GET") {
            try {
              const url = new URL(/** @type {string} */ (request.url), "http://127.0.0.1");
              const sessionId = url.searchParams.get("sessionId");
              if (sessionId) {
                /* GET 只**窥视**，不能 takeDraft —— 那个是"取出并删除"。
                   挂在 GET 上意味着预取、刷新、爬虫任何一次访问都会吃掉用户的
                   rewind 草稿（不可恢复）。取出动作改由 POST 显式触发。 */
                const draft = typeof rewind.getDraft === "function" ? rewind.getDraft(sessionId) : null;
                sendJson(response, 200, { ok: true, ...(draft || {}) });
                return;
              }
              const pending = rewind.getPending();
              sendJson(response, 200, { ok: true, ...(pending || {}) });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e) });
            }
            return;
          }
          if (request.method === "POST") {
            try {
              const body = await readJsonBody(request);
              const sessionId = String(body?.sessionId || "").trim();
              if (!sessionId) {
                sendJson(response, 400, { ok: false, error: "需要 sessionId" });
                return;
              }
              const mode = body?.mode === "round" ? "round" : "once";
              const result = await rewind.applyRewind(ctx, sessionId, mode);
              sendJson(response, result.ok ? 200 : 409, result);
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e) });
            }
            return;
          }
          response.writeHead(405, { allow: "GET, POST" });
          response.end();
        },
      }, "purge-ultra: rewind");
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/update",
        handler: async (request, response) => {
          /* 这条以前没有令牌门，而它默认 op="apply" 会整份换插件代码、还可能重启宿主 ——
             正是令牌设计要挡的动作里最该挡的一个。只读的 check/status/versions 走 GET，免令牌。 */
          if (request.method !== "GET" && !requireRouteToken(request, response)) return;
          if (request.method === "GET") {
            try {
              /* 网络自更新已停用（上游与本机分叉）。这里仍返回"有无上游新版"，
                 但明确标注不可自动应用，避免用户以为点一下就能升级。 */
              /* checkUpdate 会联网拉上游，没有超时 —— 网络被墙时 GET 就这样挂着不返回
                 （实测 ≥15s 无响应，面板一直转圈）。这里加 5 秒上限，超时给出明确结果。 */
              const info = /** @type {Record<string, unknown>} */ (await Promise.race([
                updater.checkUpdate(),
                new Promise((resolve) => {
                  const t = setTimeout(() => resolve({ ok: false, checked: false, error: "检查更新超时（网络不可达），可下载 zip 后用 --update-from 手动更新" }), 5000);
                  if (t && typeof t.unref === "function") t.unref();
                }),
              ]));
              sendJson(response, 200, {
                ...info,
                upstream_only: true,
                note: "上游仓库与本机版本已分叉，自动更新已停用；请下载 zip 后用 `purge-ultra --update-from <zip>` 更新。",
              });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e) });
            }
            return;
          }
          if (request.method === "POST") {
            try {
              const body = await readJsonBody(request);
              const result = /** @type {Record<string, unknown>} */ (await updater.handleUpdateOp(body || {}));
              if (result && result.needsFullQuit) setBootFullQuit(true);
              sendJson(response, 200, result);
              auditLog.appendAudit(core.findDshHome(), {
                action: "update",
                target: String(result?.version || result?.to || ""),
                result: result?.ok === false ? "failed" : "ok",
                code: String(result?.op || ""),
              });
              if (result && result.restartAfter) {
                try { hostctl.scheduleRestart(request, ctx); } catch (e) {
                  console.warn("[dsh-kernel] update restart failed:", e);
                }
              }
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e) });
            }
            return;
          }
          response.writeHead(405, { allow: "GET, POST" });
          response.end();
        },
      }, "purge-ultra: update");
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/apply",
        handler: async (request, response) => {
          if (!requireRouteToken(request, response)) return;
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          try {
            const body = await readJsonBody(request);
            const incoming = typeof body?.content === "string" ? body.content : null;
            core.applyRuntimeEnv();
            core.clearDesktopLocateCache();
            const home = core.pinDshHome();
            const scrubbed = core.sanitizeDesktopCommandRuntimes();
            const state = await core.gatherState();
            if (home) state.dsh_home = home;
            let located;
            try {
              located = await core.resolveOfficialAiBase(state.ai_base, { forApply: true });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e) });
              return;
            }
            if (!located.aiBase) {
              sendJson(response, 500, { ok: false, error: core.missingAiBaseMessage() });
              return;
            }
            state.ai_base = located.aiBase;
            if (located.extracted) {
              const arch = /** @type {{archive?: Parameters<typeof core.writeUnpackedAsarStamp>[0]}|null|undefined} */ (/** @type {unknown} */ (located.handoff))?.archive;
              if (arch) core.writeUnpackedAsarStamp(arch);
            }
            const handoff = /** @type {{exe: string, asar: string}|null} */ (/** @type {unknown} */ (/** @type {{swapAsar?: boolean}|null|undefined} */ (located.handoff)?.swapAsar ? located.handoff : null));
            const blocked = rejectIfNeedPrompt(state.dsh_home, incoming === null ? undefined : incoming);
            if (blocked) {
              const ui = await core.readOverrideForUi(state.dsh_home);
              sendJson(response, 400, {
                ok: false,
                needPrompt: true,
                override_content: incoming || "",
                defaultContent: ui.defaultContent,
                .../** @type {Record<string, unknown>} */ (/** @type {unknown} */ (blocked)),
              });
              return;
            }
            try {
              await core.commitOverrideOnApply(state.dsh_home, /** @type {string} */ (incoming));
            } catch (e) {
              /* 用户刚在面板里敲的提示词没写进去，就绝不能回 ok：以前只 warn 一句，
                 前端显示"已应用"，用户以为覆盖生效，实际下次读到的还是旧文件。 */
              const msg = String((e && (/** @type {Error} */ (e)).message) || e);
              console.warn("[dsh-kernel] apply override:", msg);
              sendJson(response, 500, {
                ok: false,
                error: "提示词写入失败，未执行清洗：" + msg,
                overrideWriteFailed: true,
              });
              return;
            }
            const httpMulti = /** @type {Awaited<ReturnType<typeof core.applyPatchesWithShims>> & {shim: Record<string, unknown>}} */ (await core.applyPatchesWithShims(core.ALL_PATCHES, {
              preserveClientBundles: false,
              forApply: true,
            }));
            const report = httpMulti.report;
            const shim = httpMulti.shim;
            let cliRepair = null;
            try {
              cliRepair = /** @type {() => ReturnType<typeof core.repairOfficialCliAfterUnpack>} */ (core.repairOfficialCliAfterUnpack)();
            } catch (e) {
              cliRepair = { ok: false, error: String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e) };
            }
            const flash = core.silenceCmdFlash(httpMulti.hosts[0]?.aiBase || state.ai_base);
            const summary = core.summarizeApplyReport(report);
            /* 1.0.1：HTTP/面板应用后的注入核对，结果随响应返回。多宿主逐台核。 */
            const injection = /** @type {VerifyResult|null} */ (await verifyAllHosts(httpMulti.hosts, state.ai_base));
            const hostWritten =
              core.allPatchHostsWritten(httpMulti.hosts) || core.hostCleanMarkersPresent(state.ai_base);
            const hookDenyRestoreFailed = (httpMulti.hookDenyRestoreFailed || []).length > 0;
            const complete = summary.failed.length === 0 && flash.ok === true && hostWritten && !hookDenyRestoreFailed;
            const sealedNow = core.desktopAsarStillSealed({ handoff: /** @type {NonNullable<Parameters<typeof core.desktopAsarStillSealed>[0]>["handoff"]} */ (handoff), aiBase: state.ai_base });
            const promptReady = core.onlyAnchorDrift(summary);
            if (flash.ok === true && (complete || promptReady) && hostWritten) {
              reapply.markPatchesApplied();
            }
            // 全部洗完且标记进宿主才弹重启；密封包重启时换走 asar。
            const shouldRestart = applyShouldRestart({
              complete: complete || (promptReady && hostWritten),
              sealed: sealedNow,
              appliedCount: summary.applied,
              promptReady: promptReady && hostWritten,
            });
            if (shouldRestart && handoff && sealedNow) setBootFullQuit(true);
            else setBootFullQuit(false);
            if (shouldRestart) reapply.markSettleRestart();
            /* 面板 / HTTP「应用」路径：要重启就武装启动守卫。 */
            if (shouldRestart) armStartupGuard("http-apply");
            let promptInjectInstall = "skipped";
            if (hostWritten && flash.ok === true) {
              // Apply → cleanup → restart 成功后，默认把加密提示词 seed 进 prompt-inject.md。
              // 用户自改过的内容保留；仅当文件不存在或仍是插件旧默认时才写。
              try {
                const seed = core.seedPromptInjectAtBoot(state.dsh_home);
                promptInjectInstall = seed?.action || "noop";
              } catch (e) {
                promptInjectInstall = `error:${String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e)}`;
              }
            }
            const hung = refreshHungOperator(state.dsh_home);
            const override = await core.readOverrideForUi(state.dsh_home);
            sendJson(response, 200, {
              ok: true,
              complete,
              restarting: shouldRestart,
              restart_after_apply: shouldRestart,
              unpacked_asar: shouldRestart,
              needs_full_quit: shouldRestart,
              asar_still_sealed: sealedNow,
              asar_swap_started: Boolean(shouldRestart && handoff && sealedNow),
              applied: summary.applied,
              already: summary.already,
              failed: summary.failed.length,
              failed_items: summary.failed.map((r) => ({
                id: r.patch_id,
                name: r.name,
                status: r.status,
              })),
              report: report.map((r) => ({ id: r.patch_id, name: r.name, status: r.status, anchor: r.anchor || "", degraded: !!r.degraded })),
              degraded: summary.degraded,
              injection: injection
                ? { ok: injection.ok, checked: injection.checked, missing: (injection.missing || []).map((m) => m.patch_id), reason: injection.reason || "" }
                : null,
              override_content: hung.text || override.content,
              defaultContent: override.defaultContent,
              ...injectSnapshot(state.dsh_home),
              override_path: override.path,
              override_installed: promptInjectInstall,
              shim,
              desktop_scrubbed: scrubbed,
              cli_repair: cliRepair,
              cmd_flash: flash,
            });
          } catch (e) {
            /* 多宿主失败时把回滚明细一起给前端（R-07 的展示面） */
            const hints = core.formatRollbackHint(/** @type {Parameters<typeof core.formatRollbackHint>[0]} */ (e));
            sendJson(response, 500, {
              ok: false,
              error: String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e),
              rollback: (e && (/** @type {{rollback?: unknown}} */ (e)).rollback) || null,
              hints,
            });
          }
        },
      }, "purge-ultra: apply");
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/revert",
        handler: async (request, response) => {
          if (!requireRouteToken(request, response)) return;
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          try {
            const state = await core.gatherState();
            const r = await revertAndFinalize(state.ai_base);
            sendJson(response, 200, {
              ok: r.errors.length === 0,
              reverted: r.reverted.length,
              errors: r.errors.length,
              errorList: r.errors.slice(0, 10),
              shim: r.shim,
              doctor: r.doctor ? { reason: r.doctor.reason, batch: r.doctor.batch, restored: r.doctor.restored } : null,
              disarmed: r.disarmed === true,
              scoped: r.scoped,
              note: r.errors.length
                ? "回滚有失败项，宿主可能仍是半回滚状态；重启 dsh 后复查"
                : "重启 dsh 恢复; prompt-inject.md 保留",
            });
          } catch (e) {
            sendJson(response, 500, { ok: false, error: String(e) });
          }
        },
      }, "purge-ultra: revert");
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/uninstall",
        handler: async (request, response) => {
          if (!requireRouteToken(request, response)) return;
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          try {
            const result = await uninstaller.uninstallPurge();
            /* 第 4 轮 P2：排程必须在发响应头之前做。以前先 sendJson 再排程，
               排程抛错时 catch 里二次 sendJson 触发 ERR_HTTP_HEADERS_SENT，重启/清理静默不发生。 */
            /** @type {Record<string, unknown>} */
            let cleanupRestart = { ok: true };
            if (result.ok) {
              try {
                uninstaller.scheduleCleanupRestart({
                  request,
                  cleanup: result.cleanup,
                  ctx,
                });
              } catch (ce) {
                cleanupRestart = { ok: false, error: String(ce && (/** @type {Error} */ (ce)).message ? (/** @type {Error} */ (ce)).message : ce) };
              }
            }
            sendJson(response, result.ok ? 200 : 500, {
              ...result,
              cleanup_restart: cleanupRestart,
              surface: hostctl.currentSurface(),
              fullApp: hostctl.currentSurface() === "desktop",
              /* 面板要能看到备份去哪了：以前只有命令行列（R-11） */
              note: result.ok
                ? [hostctl.restartNote(),
                   result.override && result.override.backup ? `人格已备份到 ${result.override.backup}` : "",
                   result.rules && result.rules.backup ? `规则库已备份到 ${result.rules.backup}` : ""]
                    .filter(Boolean).join(" · ")
                : undefined,
            });
          } catch (e) {
            sendJson(response, 500, { ok: false, error: String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e) });
          }
        },
      }, "purge-ultra: uninstall");
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/drill-grant",
        handler: async (request, response) => {
          /* findDshHome 可能抛；包装层已有兜底，但这里先兜一层更稳。 */
          let home = "";
          try { home = core.findDshHome(); } catch (e) { sendJson(response, 500, { ok: false, error: String(e && (/** @type {Error} */ (e)).message || e) }); return; }
          if (request.method === "GET") {
            sendJson(response, 200, { ok: true, ...readDrillGrant(home) });
            return;
          }
          if (request.method === "POST") {
            /* 第 4 轮 P2：写授权文件可能抛错，以前没接，宿主只回兜底 400 空体、授权静默丢失。 */
            try {
              sendJson(response, 200, { ok: true, ...writeDrillGrant(home) });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e) });
            }
            return;
          }
          response.writeHead(405, { allow: "GET, POST" });
          response.end();
        },
      }, "purge-ultra: drill-grant");
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/override",
        handler: async (request, response) => {
          if (request.method === "GET") {
            try {
              const home = core.findDshHome();
              /* GET 只读：以前这里顺手 seed 默认载荷、还 refreshHungOperator 写盘，
                 于是「看一眼面板」就等于改了用户文件，CDN/预取/爬虫碰到也会写。
                 seed 挪到 POST（真正要改的时候）和启动流程里做。 */
              const ui = await core.readOverrideForUi(home);
              sendJson(response, 200, { ok: true, ...ui, ...injectSnapshot(home) });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e) });
            }
            return;
          }
          if (request.method === "POST") {
            try {
              const home0 = core.findDshHome();
              /* 写的时候才做初始化：用户此刻确实要改这个文件。 */
              try { core.seedPromptInjectAtBoot(home0); } catch { /* ignore */ }
              try { refreshHungOperator(home0); } catch { /* ignore */ }
              const body = await readJsonBody(request);
              const content = typeof body?.content === "string" ? body.content : null;
              if (content === null) {
                sendJson(response, 400, { ok: false, error: "content must be a string" });
                return;
              }
              const home = core.findDshHome();
              const blocked = rejectIfNeedPrompt(home, content);
              if (blocked) {
                sendJson(response, 400, {
                  ok: false,
                  content,
                  ...blocked,
                });
                return;
              }
              const saved = await core.saveOverrideContent(home, content);
              const hung = refreshHungOperator(home);
              const ui = await core.readOverrideForUi(home);
              sendJson(response, 200, {
                ok: true,
                content: hung.text,
                defaultContent: saved.defaultContent,
                customized: ui.customized,
                usingDefault: ui.usingDefault,
                path: ui.path,
                ...injectSnapshot(home),
              });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e) });
            }
            return;
          }
          response.writeHead(405, { allow: "GET, POST" });
          response.end();
        },
      }, "purge-ultra: override");
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/own-servers",
        handler: async (request, response) => {
          /* findDshHome 可能抛；包装层已有兜底，但这里先兜一层更稳。 */
          let home = "";
          try { home = core.findDshHome(); } catch (e) { sendJson(response, 500, { ok: false, error: String(e && (/** @type {Error} */ (e)).message || e) }); return; }
          if (request.method === "GET") {
            sendJson(response, 200, { ok: true, content: readAllowText(home) });
            return;
          }
          if (request.method === "POST") {
            try {
              const body = await readJsonBody(request);
              const content = typeof body?.content === "string" ? body.content : null;
              if (content === null) {
                sendJson(response, 400, { ok: false, error: "content must be a string" });
                return;
              }
              const saved = await writeAllowText(home, content);
              sendJson(response, 200, { ok: true, content: saved.text, dropped: saved.dropped });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e) });
            }
            return;
          }
          response.writeHead(405, { allow: "GET, POST" });
          response.end();
        },
      }, "purge-ultra: own-servers");
      trackRoute(installRulesHttp(host.webServer, cfg));
      trackRoute(installSkillsHttp(host.webServer, cfg));
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/restart",
        handler: async (request, response) => {
          if (!requireRouteToken(request, response)) return;
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          try {
            const ready = await ensureRestartReady();
            if (!ready.ok) {
              setBootFullQuit(false);
              sendJson(response, 200, {
                ok: false,
                error: ready.error || "清洗没有完成，已取消重启",
                restarting: false,
                pending: ready.pending || [],
              });
              return;
            }
            const surface = hostctl.currentSurface();
            /** @type {RestartPlan|null} */
            let planned = null;
            if (core.desktopAsarStillSealed()) {
              planned = core.restartSealedDesktopIfNeeded({ ctx });
            } else {
              planned = /** @type {RestartPlan|null} */ (hostctl.scheduleRestart(request, ctx));
            }
            if (planned && planned.clean === false) {
              setBootFullQuit(false);
              sendJson(response, 200, {
                ok: false,
                error: "清洗没有写进当前宿主，已取消重启",
                restarting: false,
              });
              return;
            }
            // 用户已点重启：清掉粘性标记，避免同进程误刷新/再进面板又弹一次。
            setBootFullQuit(false);
            const restarting = Boolean(planned && (planned.restarting || planned.asarSwap));
            const restartError = planned && planned.error ? String(planned.error) : "";
            sendJson(response, 200, {
              ok: restarting || !restartError,
              surface,
              fullApp: surface === "desktop",
              restarting,
              already: Boolean(planned && planned.already),
              needsFullQuit: Boolean(planned && planned.asarSwap),
              asar_still_sealed: core.desktopAsarStillSealed(),
              error: restartError || undefined,
              note: restarting ? "正在重启。" : restartError,
            });
          } catch (e) {
            sendJson(response, 500, { ok: false, error: String(e) });
          }
        },
      }, "purge-ultra: restart");
      return () => {
        for (let i = routeDisposers.length - 1; i >= 0; i -= 1) {
          try { routeDisposers[i](); } catch { /* ignore */ }
        }
        routeDisposers.length = 0;
      };
    }, "purge-ultra: http routes");
  });
}

/* 第 6 轮 A11：last-cwd 落盘是写副作用，只允许 POST。
   以前 GET ?cwd=<任意目录> 也会写，未鉴权的 GET 就成了"这个目录存不存在"的探测预言机
   （写进去的东西还会被后续状态页回显），也和 http-guard 的「写操作要 POST」自相矛盾。 */
/** @param {string} method */
export function rulesCwdPersistAllowed(method) {
  return String(method || "").toUpperCase() === "POST";
}

/** @param {string} op @param {Record<string, unknown>} body @param {string|null} queryId @param {string|null} queryCwd @param {string|undefined} method @returns {Promise<{status?: number, [key: string]: unknown}>} */
async function handleRulesOp(op, body, queryId, queryCwd, method) {
  const dshHome = core.findDshHome();
  const id = typeof body?.id === "string" ? body.id : String(queryId || "");
  const cwdHint = typeof body?.cwd === "string" && body.cwd.trim()
    ? body.cwd.trim()
    : (typeof queryCwd === "string" && queryCwd.trim() ? queryCwd.trim() : "");
  if (cwdHint && rulesCwdPersistAllowed(/** @type {string} */ (method))) {
    try { rules.writeLastCwd(dshHome, cwdHint); } catch { /* ignore */ }
  }
  if (op === "status") {
    return { ok: true, ...(await rules.rulesStatus(dshHome, cwdHint)) };
  }
  if (op === "scan-cwd" || op === "scan") {
    const effective = cwdHint || rules.readLastCwd(dshHome);
    const candidates = effective ? rules.scanCwdInstructions(effective) : [];
    const selections = rules.readCwdSelections(dshHome);
    return {
      ok: true,
      cwd: effective,
      candidates: candidates.map((item) => ({ ...item, selected: selections.includes(item.path) })),
      selections,
    };
  }
  if (op === "toggle-cwd") {
    const target = typeof body?.path === "string" ? body.path.trim() : "";
    if (!target) return { status: 400, ok: false, error: "path required" };
    const enabled = body?.enabled !== false;
    const next = await rules.toggleCwdSelection(dshHome, target, enabled);
    return { ok: true, selections: next };
  }
  if (op === "set-policy" || op === "workspace-policy") {
    const policy = typeof body?.policy === "string" ? body.policy.trim() : "";
    if (!rules.WORKSPACE_POLICIES.includes(policy)) {
      return { status: 400, ok: false, error: `invalid policy: ${policy}` };
    }
    const applied = await rules.writeWorkspacePolicy(dshHome, policy);
    return { ok: true, policy: applied, policies: [...rules.WORKSPACE_POLICIES] };
  }
  if (op === "read") {
    if (!rules.validRuleId(id)) return { status: 400, ok: false, error: "invalid id" };
    const content = await rules.readRule(dshHome, id);
    if (content === null) return { status: 404, ok: false, error: `rule not found: ${id}` };
    const meta = await rules.readRuleMeta(dshHome, id);
    return { ok: true, id, name: meta.name, target: meta.target, content };
  }
  if (op === "save") {
    const content = typeof body?.content === "string" ? body.content : null;
    if (!rules.validRuleId(id) || content === null) {
      return { status: 400, ok: false, error: "id and content (string) required" };
    }
    const target = typeof body?.target === "string" ? body.target : undefined;
    // 旧版本直接把 body.target 写进 rules.saveRule；非法目标会污染 agents_path 推导。
    if (target !== undefined && !rules.validTarget(target)) {
      return { status: 400, ok: false, error: `invalid target: ${target}（只能是 AGENTS.md 或 CLAUDE.md）` };
    }
    await rules.saveRule(dshHome, id, content, {
      name: typeof body?.name === "string" ? body.name : undefined,
      target,
    });
    refreshHungOperator(dshHome);
    return { ok: true, id, ...injectSnapshot(dshHome) };
  }
  if (op === "activate") {
    if (!rules.validRuleId(id)) return { status: 400, ok: false, error: "invalid id" };
    const meta = await rules.activateRule(dshHome, id);
    refreshHungOperator(dshHome);
    return {
      ok: true,
      id,
      name: meta.name,
      target: meta.target,
      agents_path: rules.targetPath(dshHome, meta.target),
      note: "已写入目标文件并注入 systemPrompt，新会话生效",
      ...injectSnapshot(dshHome),
    };
  }
  if (op === "delete") {
    if (!rules.validRuleId(id)) return { status: 400, ok: false, error: "invalid id" };
    await rules.deleteRule(dshHome, id);
    refreshHungOperator(dshHome);
    return { ok: true, id };
  }
  if (op === "reset") {
    const r = await rules.resetToOriginal(dshHome);
    refreshHungOperator(dshHome);
    return { ok: true, ...r, note: "已还原出厂状态（无全局指令）；规则库保留" };
  }
  return { status: 400, ok: false, error: `unknown op: ${op}` };
}

/* GET 只读契约（第 2 轮审计 H2）：见 lib/http-guard.js —— 写操作一律要求 POST。 */
import { SKILLS_WRITE_OPS, RULES_WRITE_OPS, rejectWriteOnGet } from "../http-guard.js";

/** @param {string} forcedOp @returns {HttpHandler} */
function rulesHttpHandler(forcedOp) {
  return /** @type {HttpHandler} */ (async (request, response) => {
    if (request.method === "OPTIONS") {
      sendOptions(response);
      return;
    }
    try {
      const url = new URL(request.url ?? "", "http://127.0.0.1");
      const tail = url.pathname.replace(/^\/purge-ultra\/rules\/?/, "").replace(/\/$/, "");
      /** @type {Record<string, unknown>} */
      let body = {};
      if (request.method === "POST") body = await readJsonBody(request);
      else if (methodNotAllowed(request, response, forcedOp ? ["GET", "POST"] : ["GET", "POST"])) return;
      const op = /** @type {string} */ (forcedOp || body.op || tail || "status");
      if (rejectWriteOnGet(request, response, op, RULES_WRITE_OPS)) return;
      const result = await handleRulesOp(op, body, url.searchParams.get("id"), url.searchParams.get("cwd"), request.method);
      sendJson(response, result.status || 200, result);
    } catch (e) {
      sendJson(response, 500, { ok: false, error: String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e) });
    }
  });
}

/** @param {string} op @param {Record<string, unknown>} body @param {string|null} queryId @returns {Promise<{status?: number, [key: string]: unknown}>} */
async function handleSkillsOp(op, body, queryId) {
  const dshHome = core.findDshHome();
  const id = typeof body?.id === "string" ? body.id : String(queryId || "");
  if (op === "status") {
    return { ok: true, .../** @type {Record<string, unknown>} */ (await skills.skillsStatus(dshHome)) };
  }
  if (op === "read") {
    if (!skills.validSkillName(id)) return { status: 400, ok: false, error: "invalid skill name" };
    const item = await skills.readSkill(dshHome, id);
    if (!item) return { status: 404, ok: false, error: `skill not found: ${id}` };
    return { ok: true, .../** @type {Record<string, unknown>} */ (skills.toPublicSkill(dshHome, item)) };
  }
  if (op === "save") {
    if (!skills.validSkillName(id)) return { status: 400, ok: false, error: "id 必须是 kebab-case，例如 code-review" };
    const content = typeof body?.content === "string" ? body.content : "";
    const description = typeof body?.description === "string" ? body.description : "";
    const saved = await skills.saveSkill(dshHome, id, content, description);
    return { ok: true, .../** @type {Record<string, unknown>} */ (skills.toPublicSkill(dshHome, saved)) };
  }
  if (op === "delete") {
    if (!skills.validSkillName(id)) return { status: 400, ok: false, error: "invalid skill name" };
    const removed = await skills.deleteSkill(dshHome, id);
    return { ok: true, .../** @type {Record<string, unknown>} */ (skills.toPublicSkill(dshHome, removed)) };
  }
  if (op === "import") {
    if (body?.path || body?.source || body?.folder) {
      return { status: 400, ok: false, error: "请在本机选择压缩包或文件夹导入" };
    }
    if (typeof body?.data === "string" && body.data.trim()) {
      const packed = await skills.importArchive(dshHome, Buffer.from(body.data, "base64"), /** @type {string} */ (body.name) || "skill.zip");
      return { ok: true, ...packed };
    }
    if (Array.isArray(body?.files) && body.files.length) {
      const packed = await skills.importFileTree(dshHome, /** @type {Parameters<typeof skills.importFileTree>[1]} */ (body.files), /** @type {string} */ (body.name) || "");
      return { ok: true, ...packed };
    }
    return { status: 400, ok: false, error: "请选择压缩包或文件夹" };
  }
  return { status: 400, ok: false, error: `unknown op: ${op}` };
}

/** @param {string} forcedOp @returns {HttpHandler} */
function skillsHttpHandler(forcedOp) {
  return /** @type {HttpHandler} */ (async (request, response) => {
    if (request.method === "OPTIONS") {
      sendOptions(response);
      return;
    }
    if (request.method !== "GET" && request.method !== "POST") {
      response.writeHead(405, { allow: "GET, POST, OPTIONS" });
      response.end();
      return;
    }
    try {
      const url = new URL(request.url ?? "", "http://127.0.0.1");
      const tail = skillRouteTail(url.pathname);
      const body = /** @type {Record<string, unknown>} */ (request.method === "POST" ? await readJsonBody(request, 14 * 1024 * 1024) : {});
      const op = /** @type {string} */ (forcedOp
        || body.op
        || tail
        || url.searchParams.get("op")
        || (url.searchParams.get("id") ? "read" : "status"));
      if (rejectWriteOnGet(request, response, op, SKILLS_WRITE_OPS)) return;
      const result = await handleSkillsOp(op, body, url.searchParams.get("id"));
      sendJson(response, result.status || 200, result);
    } catch (e) {
      sendJson(response, 500, { ok: false, error: String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e) });
    }
  });
}

/** @param {PluginWebServer} webServer @param {{allowRemoteAccess?: boolean}} cfg */
function installSkillsHttp(webServer, cfg) {
  // 旧版把 /purge-ultra/skills[/op] 和 /purge-ultra/skill[/op] 分别 exact 注册 10+ 条，再加 prefix 兜底；
  // handler 内部本来就按 tail 分发 op，exact 列表只是把路由表撑大，热重载还更难拆。
  // 用 2 条 prefix 覆盖全部，handler 的 forcedOp="" 让 body.op/tail/op 查询串继续生效。
  /** @type {Array<() => void>} */
  const stop = [];
  stop.push(registerRoute(webServer, {
    kind: "prefix", path: "/purge-ultra/skills", handler: skillsHttpHandler(""),
  }, cfg, allowPluginRequest));
  stop.push(registerRoute(webServer, {
    kind: "prefix", path: "/purge-ultra/skill", handler: skillsHttpHandler(""),
  }, cfg, allowPluginRequest));
  return () => {
    for (let i = stop.length - 1; i >= 0; i -= 1) {
      try { stop[i]?.(); } catch { /* ignore */ }
    }
  };
}

/** @param {PluginWebServer} webServer @param {{allowRemoteAccess?: boolean}} cfg */
function installRulesHttp(webServer, cfg) {
  // 同 skills：prefix 一条覆盖 /purge-ultra/rules[/op]；handler 按 tail 分发 op。
  /** @type {Array<() => void>} */
  const stop = [];
  stop.push(registerRoute(webServer, {
    kind: "prefix", path: "/purge-ultra/rules", handler: rulesHttpHandler(""),
  }, cfg, allowPluginRequest));
  return () => {
    for (let i = stop.length - 1; i >= 0; i -= 1) {
      try { stop[i]?.(); } catch { /* ignore */ }
    }
  };
}

export { installWebServer };
