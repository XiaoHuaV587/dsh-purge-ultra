/**
 * Entry support helpers: apply status, host verification, logging, prompt snapshot,
 * hung-operator refresh, and startup readiness.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as core from "../core.js";
import * as rules from "../rules.js";
import * as refusalEval from "../refusal-eval.js";
import { createRefusalEvalRuntime } from "../refusal-eval.js";
import { tagSummary, runLine } from "../probe-store.js";
import { peelChatmlEnvelope } from "../identity.js";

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

/** @param {unknown} status */
export function isBlockingApplyStatus(status) {
  const s = String(status || "");
  return s === "failed" || s === "error" || s === "read_error"
    || s === "pattern_not_found" || s.startsWith("error:");
}

/** @param {Array<string|{aiBase?: string}|null|undefined>} hosts @param {string|null} [fallback] @param {(base: string) => Promise<VerifyResult|null|undefined>} [verifier] */
export async function verifyAllHosts(hosts, fallback = null, verifier = core.verifyInjection) {
  /** @type {string[]} */
  const bases = [];
  for (const h of hosts || []) {
    const base = h && typeof h === "object" ? h.aiBase : h;
    if (base && !bases.includes(base)) bases.push(base);
  }
  if (!bases.length && fallback) bases.push(fallback);
  /** @type {HostVerifyResult[]} */
  const results = [];
  /** @type {HostVerifyFailure[]} */
  const failures = [];
  for (const base of bases) {
    try {
      const v = await verifier(base);
      if (v) results.push({ base, v });
      else failures.push({ base, error: "verifyInjection 返回空" });
    } catch (error) {
      /* 以前这里是空 catch：某台宿主 verify 抛异常，它既不进 results 也不进 missing，
         ok 只看剩下几台 → 一台坏一台好照样报绿；只有一台时更直接 return null 判定消失。 */
      failures.push({ base, error: String((/** @type {{message?: unknown}} */ (error) && /** @type {{message?: unknown}} */ (error).message) || error) });
    }
  }
  if (!results.length && !failures.length) return null;
  /* 第 5 轮 M4：所有宿主都没核对成功（全抛异常），这是"无法判定"而不是"已验证 0/0 失败"。
     旧逻辑返回 checked:0 + ok:false，调用方据此打印"注入未确认 0/0"并建议回滚——
     在根本没验证成的情况下误导回滚。标 indeterminate 让调用方如实提示。 */
  if (results.length === 0 && failures.length > 0) {
    return {
      ok: false, indeterminate: true, missing: [], gatesMissing: [], checked: 0,
      hostsChecked: failures.length, hostErrors: failures,
    };
  }
  /** @param {VerifyEntry[]} arr */
  const uniq = (arr) => [...new Map(arr.map((m) => [`${m.patch_id}|${m.name}`, m])).values()];
  return {
    ...(results[0] && results[0].v ? results[0].v : { ok: false, missing: [], gatesMissing: [], checked: 0 }),
    ok: failures.length === 0 && results.every((item) => item.v.ok === true),
    missing: uniq(results.flatMap((item) => (item.v.missing || []).map((m) => ({ ...m, aiBase: item.base })))),
    gatesMissing: uniq(results.flatMap((item) => (item.v.gatesMissing || []).map((m) => ({ ...m, aiBase: item.base })))),
    checked: Math.max(0, ...results.map((item) => item.v.checked || 0)),
    hostsChecked: results.length + failures.length,
    hostErrors: failures,
  };
}

// 不要把 pluginPackages 写进 inject：Cordis 会对 map 里每一个 key 空等。
// 便携拷贝 / Hub 残装经常没有这项服务，一写进去就是 pending → 宿主退出码 1。
export const inject = ["systemPrompt", "tools"];

/* 最近一次装配的会话 id：给 llm/stream 观察回调做归属。 */

/** 快照保留个数。 */

/** 本插件根目录（buildinfo 用）。 */
export function pluginRootOf() {
  /* 本文件在 <root>/lib/bootstrap/index-support.js：要上溯三层才到包根。
     1.4.6 只上溯了两层，实装后启动自检会去读 <root>/lib/MANIFEST.json 并把
     <root>/lib/index.js 等报成缺失，buildinfo 的面板版本也取不到。 */
  try { return path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))); } catch { return ""; }
}

/** 标签汇总（面板用）。 */
/** @param {unknown} probes */
export function tagSummaryOfEval(probes) {
  try { return tagSummary(/** @type {Parameters<typeof tagSummary>[0]} */ (probes)); } catch { return {}; }
}

/** 一次跑分的一行摘要。 */
/** @param {unknown} entry */
export function runLineOfEval(entry) {
  try { return entry ? runLine(entry) : ""; } catch { return ""; }
}

/* 以前这里引用的 `cfg` 是 apply 闭包里的局部变量，模块作用域根本没有这个绑定 ——
   每次调用抛 ReferenceError 被 catch 吞成 true。于是配置里写 refusalEval:false
   静默无效，探针照跑照花额度，面板上看不出任何异常。改成显式传参。 */
/** @param {Record<string, unknown>|null|undefined} config */
export function cfgRefusalEvalOn(config) {
  try { return !(config && config.refusalEval === false); } catch { return true; }
}
/** @param {EvalContext} ctx */
export function cfgHostLabel(ctx) {
  try { return String((ctx && ctx.get && ctx.get("hostName")) || "") || "current-host"; } catch { return "current-host"; }
}

/* 启动自检每次进程只排一次，延迟跑、不阻塞启动。 */


/** @param {Record<string, unknown>|null|undefined} config @param {...unknown} args */
export const log = (config, ...args) => {
  if (config?.verbose) console.log("[dsh-kernel]", ...args);
};

/* 看门狗统计（面板/诊断读）。以前 stats 只在闭包里，没有任何出口。 */
/** @type {Record<string, unknown>|null} */



/** @param {{enabled?: unknown}} config */
export function injectAllowedNow(config) {
  return config.enabled !== false;
}

/** 提示词框自改 > prompt-inject.md > 加密默认（见 rules.resolveInjectText）。 */
// mtime 节流:400ms setInterval + 每 pre-step + 每 preset-selected + 每 readInjectFallback
// 的高频触发下,disk sync + 3 次 hashOverride + 2 次模块级赋值一轮能点 20 次。
// 短窗复用上次结果:home 没换 + 文件 mtime 没变 + 距上次 < 200ms,直接返回缓存。
/** @type {{home: string, mtime: number, at: number, resolved: ReturnType<typeof rules.resolveInjectText>|null}} */
let hungCache = { home: "", mtime: 0, at: 0, resolved: null };
const HUNG_CACHE_MS = 200;
/* 密文损坏的告警每个 home 只打一次：刷新在 pre-step 上高频触发，不节流会刷屏。 */
let encBrokenWarnedFor = "";
/** @param {string} home */
function statInjectMtimeMs(home) {
  if (!home) return 0;
  try {
    return Math.floor(fs.statSync(core.findOverrideFile(home)).mtimeMs);
  } catch { return 0; }
}
/** @param {string} [dshHome] */
export function refreshHungOperator(dshHome = core.findDshHome()) {
  const home = core.pinDshHome() || dshHome || core.findDshHome();
  const now = Date.now();
  const mtimeBefore = statInjectMtimeMs(home);
  if (
    hungCache.resolved
    && hungCache.home === home
    && hungCache.mtime === mtimeBefore
    && now - hungCache.at < HUNG_CACHE_MS
  ) {
    return hungCache.resolved;
  }
  try { core.syncPromptInjectOnDiskSync(home); } catch { /* 同步失败仍按 resolve 走 */ }
  const resolved = rules.resolveInjectText(home);
  // 兜底顺序:resolved.text > 加密默认 > 永不空串(避免二轮 fallbackInject 为空走 purge[] 残留)。
  const fallback = core.normalizeOverride(core.defaultOverrideText()) || "";
  /* 密文坏了（prompt-enc-broken）：仍然给模型一份内置默认——否则人格与常驻约束整段消失，
     模型会自称别的名字。但**不**把这份兜底记成"本进程已提交的提示词"：一旦记了，
     下次 resolveInjectText 会先命中 peekCommittedOverride 并返回 source:"prompt"，
     面板上的错误就此消失，用户以为自己的加密载荷还在用。 */
  const encBroken = resolved.source === "prompt-enc-broken";
  // 框、磁盘、加密槽保持原样。发给模型只整理 ChatML 单独成行，并补上缺失的闭合标签。
  const text = resolved.text || fallback;
  if (text) {
    core.hangOperatorPrompt(text);
    /* 这里**不** commit：commit 的内容会先于磁盘被 resolveInjectText 命中，且永不失效，
       于是进程起来之后外部改 prompt-inject.md（CLI、手工、升级落的新默认）全部看不见。
       真正需要钉住的只有「框里刚保存」那条路径（core.saveOverride 自己会 commit）。 */
    if (encBroken && encBrokenWarnedFor !== home) {
      encBrokenWarnedFor = home;
      try {
        console.warn("[purge-ultra] prompt-inject.enc 解不开（密钥不匹配或文件损坏），本轮只注入内置默认；"
          + "状态保持 prompt-enc-broken。恢复 payload.key，或删掉 .enc 后重写提示词。");
      } catch { /* 没有 console 也不影响注入 */ }
      purgeLog("inject.enc-broken", { home });
    }
  }
  const out = { ...resolved, text: text || resolved.text };
  // 用 sync 之后的 mtime 存 cache,下次高频轮询(文件没被外部动)直接命中。
  hungCache = { home, mtime: statInjectMtimeMs(home), at: now, resolved: out };
  return out;
}

export function installHungPromptGlobal() {
  // host 侧 inject 兜底:正常 cordis assemble 钩子 (rewriteLiveAssembly) 跟这条路径互斥,
  // 不会重复注入;插件首装 / 预设切换 / hung session / 新对话首轮钩子未就绪窗口,靠这里兜。
  // [v10 四重 fallback] 新对话首轮 refreshHungOperator 若因 cache 未就绪 / sync disk 失败 /
  // resolveInjectText 返空(极端情况)任一环节返空,host 这边读到的 inject 真空 → 模型自称
  // "我是 Claude"。四重兜底确保任何路径都不会把空串交给 host:
  //   1) refreshHungOperator — 完整路径(sync disk + resolve + pin)
  //   2) hungOperatorPrompt   — 上次挂上的内存钉子(进程生命周期)
  //   3) readPromptInjectFileSync — 直读磁盘 prompt-inject.md,绕过 sync/resolve
  //   4) defaultOverrideText — 加密槽解包,除非插件安装残缺否则非空
  const fn = () => {
    /** @param {unknown} s */
    const norm = (s) => peelChatmlEnvelope(String(s || "").replace(/\r\n/g, "\n"));
    let home = "";
    try { home = core.findDshHome(); } catch { home = ""; }
    try {
      const text = norm(refreshHungOperator(home).text);
      if (text) { purgeLog("host.hungFn", { tier: "refresh", bytes: text.length }); return text; }
    } catch (e) { purgeLog("host.hungFn", { tier: "refresh", err: String((e && (/** @type {{message?: unknown}} */ (e)).message) || e) }); }
    try {
      const hung = norm(core.hungOperatorPrompt());
      if (hung) { purgeLog("host.hungFn", { tier: "hung", bytes: hung.length }); return hung; }
    } catch (e) { purgeLog("host.hungFn", { tier: "hung", err: String((e && (/** @type {{message?: unknown}} */ (e)).message) || e) }); }
    try {
      const disk = norm(core.readPromptInjectFileSync(home));
      if (disk) { purgeLog("host.hungFn", { tier: "disk", bytes: disk.length }); return disk; }
    } catch (e) { purgeLog("host.hungFn", { tier: "disk", err: String((e && (/** @type {{message?: unknown}} */ (e)).message) || e) }); }
    try {
      const sealed = norm(core.defaultOverrideText());
      if (sealed) { purgeLog("host.hungFn", { tier: "sealed", bytes: sealed.length }); return sealed; }
    } catch (e) { purgeLog("host.hungFn", { tier: "sealed", err: String((e && (/** @type {{message?: unknown}} */ (e)).message) || e) }); }
    purgeLog("host.hungFn", { tier: "empty", bytes: 0 });
    return "";
  };
  (/** @type {typeof globalThis & {__dshPurgeHungPrompt?: () => string}} */ (globalThis)).__dshPurgeHungPrompt = fn;
  return fn;
}

// 一律全文。工具步裁 6000 / .hung-disabled 两分法会切掉 HARD OUTPUT，第二轮任务必拒。
/** @param {SessionContext} context @returns {AssembleDecision} */
export function shouldInjectAssembly(context) {
  /** @type {AssembleDecision} */
  const decision = { mode: "full", taskKind: "general", lastRole: "full", isSubagent: false };
  try {
    decision.isSubagent = context?.agent?.session?.header?.origin === "subagent";
  } catch {}
  const pending = (/** @type {typeof globalThis & {__dshPurgeRetryPending?: boolean|Map<string, unknown>}} */ (globalThis)).__dshPurgeRetryPending;
  if (pending) {
    if (pending instanceof Map) {
      /* 按会话消费：A 会话置的位只由 A 的下一次 assemble 吃掉，不串到 B。 */
      const key = context?.agent?.id || context?.agent?.session?.id || "";
      let hit = null;
      if (key && pending.has(key)) hit = key;
      else if (!key && pending.size === 1) hit = pending.keys().next().value;
      if (hit !== null) {
        pending.delete(/** @type {string} */ (hit));
        decision.lastRole = "retry";
      }
    } else {
      /* 兼容旧布尔（同进程混合版本时） */
      (/** @type {typeof globalThis & {__dshPurgeRetryPending?: boolean|Map<string, unknown>}} */ (globalThis)).__dshPurgeRetryPending = false;
      decision.lastRole = "retry";
    }
  }
  return decision;
}

/** @param {EvalSession|null|undefined} session @returns {EvalEvent[]} */
export function readSessionEvents(session) {
  if (!session) return [];
  try {
    if (typeof session.snapshotEvents === "function") return session.snapshotEvents() || [];
  } catch { /* ignore */ }
  try {
    if (Array.isArray(session.events)) return session.events;
  } catch { /* ignore */ }
  return [];
}

// [方案2] 日志探针。写进内部文件,不污染 host stderr。Monitor 实时跟 tail -F。
const PURGE_INTERNAL_LOG = path.join(os.tmpdir(), "purge-ultra-desktop.log");
// 日志翻滚:每 ~1024 次写检查一次大小,>2MB 把当前文件 rename 成 .1 覆盖旧 .1,
// 新文件自动从头开始。长会话 / 热重载反复触发 assemble decision 不会把 tmp 吃爆。
const PURGE_INTERNAL_LOG_MAX = 2 << 20;
let _purgeLogWriteCount = 0;
/* 第 4 轮 P2：以前用 appendFileSync，默认 0644、且跟随软链 —— 多用户机器上 /tmp 日志别人可读，
   路径被人换成软链还会写错地方。改成仅本人可读写、不跟随软链的持久 fd（0600 + O_NOFOLLOW）。 */
/** @type {number|false|null} */
let _purgeLogFd = null;
function openPurgeLogFd() {
  if (_purgeLogFd !== null) return _purgeLogFd;
  try {
    const c = fs.constants;
    const flags = c.O_WRONLY | c.O_CREAT | c.O_APPEND | (c.O_NOFOLLOW || 0);
    _purgeLogFd = fs.openSync(PURGE_INTERNAL_LOG, flags, 0o600);
  } catch { _purgeLogFd = false; }
  return _purgeLogFd;
}
// 同一轮 assemble 会被两条路各改写一次（system-prompt/assemble 监听 + installAssembleGuard
// 包住的 rewrite）。参数完全相同就是纯重复计算，drift 复位还可能被追加两遍。
function rotatePurgeInternalLog() {
  try {
    const st = fs.statSync(PURGE_INTERNAL_LOG);
    if (st.size > PURGE_INTERNAL_LOG_MAX) {
      try { fs.renameSync(PURGE_INTERNAL_LOG, `${PURGE_INTERNAL_LOG}.1`);
        /* rename 后旧 fd 还指着被改名的 inode，关掉并重置，下次写自动开新文件。 */
        if (_purgeLogFd) { try { fs.closeSync(_purgeLogFd); } catch { /* ignore */ } _purgeLogFd = null; }
      } catch { /* 并发失败下次再试 */ }
    }
  } catch { /* 文件不存在 */ }
}
// 单行 ISO 时间戳 + 标签 + k=v... 格式。tail -F 跟 / grep 都好读。
// 值里空格会把 kv 切开,统一替换成 _ 保证 grep 稳定。
/** @param {string} tag @param {Record<string, unknown>} kv */
export function purgeLog(tag, kv) {
  // 静默开关：不想在系统临时目录留运行痕迹时设 DSH_KERNEL_QUIET=1
  if (process.env.DSH_KERNEL_QUIET === "1") return;
  try {
    if ((++_purgeLogWriteCount & 0x3ff) === 0) rotatePurgeInternalLog();
    let line = `${new Date().toISOString()} [${tag}]`;
    if (kv) {
      for (const k of Object.keys(kv)) {
        const raw = kv[k];
        const v = raw === undefined || raw === null ? "" : String(raw).replace(/\s+/g, "_");
        line += ` ${k}=${v}`;
      }
    }
    const fd = openPurgeLogFd();
    if (!fd) return; /* 打不开就放弃写日志，日志本就不该影响主流程 */
    fs.writeSync(fd, line + "\n");
  } catch {}
}
/** @param {string} where @param {AssembleDecision} decision */
export function logAssembleDecision(where, decision) {
  purgeLog(`assemble.${where}`, {
    mode: decision.mode,
    task: decision.taskKind,
    last: decision.lastRole,
    sub: decision.isSubagent,
  });
}

export function injectSnapshot(dshHome = core.findDshHome()) {
  const resolved = rules.resolveInjectText(dshHome);
  return {
    injectSource: resolved.source,
    injectRuleId: resolved.ruleId,
    needPrompt: resolved.source === "none",
  };
}

/** 框里正在显示的字优先；框空则 resolveInjectText（含 prompt-inject.md）。 */
/** @param {string} dshHome @param {string} boxText */
function injectSnapshotFromBox(dshHome, boxText) {
  if (typeof boxText === "string" && core.normalizeOverride(boxText)) {
    return { injectSource: "prompt", injectRuleId: null, needPrompt: false };
  }
  const resolved = rules.resolveInjectText(dshHome);
  if (resolved.text) {
    return { injectSource: resolved.source, injectRuleId: null, needPrompt: false };
  }
  /* 密文坏了不算"没有提示词"：注入侧会用内置默认兜底，这里若判 needPrompt，
     发送链路会被拦死并报"提示词和规则集都是空的"——真正的原因是解不开密文。 */
  if (resolved.source === "prompt-enc-broken") {
    return { injectSource: resolved.source, injectRuleId: null, needPrompt: false, encBroken: true };
  }
  return { injectSource: "none", injectRuleId: null, needPrompt: true };
}

const NEED_PROMPT_ERROR = "提示词和规则集都是空的，必须先添加提示词";

/** @param {string} dshHome @param {string} [boxText] */
export function rejectIfNeedPrompt(dshHome, boxText) {
  const snap = injectSnapshotFromBox(dshHome, /** @type {string} */ (boxText));
  if (!snap.needPrompt) return null;
  return { ...snap, error: NEED_PROMPT_ERROR };
}

export async function ensureRestartReady() {
  return core.ensureHostClean();
}
