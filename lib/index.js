import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { fsFor } from "./extract-asar.js";
import * as core from "./core.js";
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
  rewritePromptAssembly,
} from "./identity.js";
import { capabilityProtocolText, CAPABILITY_SECTION } from "./capability-protocol.js";
import { DEFAULT_DSML_NOTICE, installDsmlStreamGuard, stripDsmlBlocks } from "./dsml-guard.js";
/* 开关解析与 DSML/意图模块共用一份：字符串 "false" 也要能真关掉。 */
import { asBool } from "./intent-normalize.js";
import { installSubagentRoleCapture, resolveSubagentRoleText } from "./redteam/role-section.js";
import * as rewind from "./rewind.js";
import * as continueRetry from "./continue-retry.js";
import * as refusalRetry from "./refusal-retry.js";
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
import { installRegionGate, readAllowText, writeAllowText } from "./net-scope.js";
import {
  applyShouldRestart,
  isInactiveContextError,
  settleDelayMs,
  settleMayReapply,
  settleMayRestart,
  watchContextLife,
} from "./settle-policy.js";

export const name = "dsh-purge-ultra";

/* 注入核对合并：多宿主逐个 verify，结果取交集。只看第一台会把第二台的故障当全绿。 */
/**
 * 一条 apply 报告状态是否属于"硬失败"（阻断武装守卫）。
 * 第 5 轮 M1：与 bin/purge-ultra.js 的口径对齐——missing_file（目标文件不存在，常见于
 * 可选插件没装）与 partial（部分应用）都不是硬失败，不再让 purge_apply 永远回"清洗未完成"。
 * pattern_not_found 仍按 bin 口径视为硬失败。
 */
export function isBlockingApplyStatus(status) {
  const s = String(status || "");
  return s === "failed" || s === "error" || s === "read_error"
    || s === "pattern_not_found" || s.startsWith("error:");
}

export async function verifyAllHosts(hosts, fallback = null, verifier = core.verifyInjection) {
  const bases = [];
  for (const h of hosts || []) {
    const base = h && typeof h === "object" ? h.aiBase : h;
    if (base && !bases.includes(base)) bases.push(base);
  }
  if (!bases.length && fallback) bases.push(fallback);
  const results = [];
  const failures = [];
  for (const base of bases) {
    try {
      const v = await verifier(base);
      if (v) results.push({ base, v });
      else failures.push({ base, error: "verifyInjection 返回空" });
    } catch (error) {
      /* 以前这里是空 catch：某台宿主 verify 抛异常，它既不进 results 也不进 missing，
         ok 只看剩下几台 → 一台坏一台好照样报绿；只有一台时更直接 return null 判定消失。 */
      failures.push({ base, error: String((error && error.message) || error) });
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

let bootFullQuit = false;
/* 启动自检每次进程只排一次，延迟跑、不阻塞启动。 */
let bootSelfcheckScheduled = false;
const STARTUP_SELFCHECK_DELAY_MS = 5000;

const DEFAULTS = {
  enabled: true,
  autoApplyOnStart: false,
  autoUpdateOnStart: false,
  // 默认不再剥离 mnemon 段：其它插件的段被剥掉可能连带丢官方行为指引。
  stripMnemon: false,
  postPromptEnabled: false,   // 常驻约束是内容层，默认不注入；用户显式开启才生效
  postPrompt: "",
  postPromptOrder: 5300,
  verbose: false,
  autoRetry: true,
  retryMax: 3,
  autoContinue: false,
  continueMax: 3,
  continueText: "继续",
  // Codex 风格：教模型主动发现 skill / MCP；不改官方注册与工具面。
  capabilityProtocol: true,
  // 网络范围闸门（net-scope）：对「攻击词 + 境外/银行域名」的本轮任务注入拒绝句。
  // 默认关闭：它会误判普通讨论（句子里凑齐攻击词和域名后缀就被拦）。
  regionGate: false,
  // 意图归一化：发请求前把口语/黑话换成语义等价的技术表述，只改内存副本不落日志。
  // 默认开启；设 false 或 DSH_KERNEL_INTENT=0 关闭。
  intentNormalize: true,
  // 流式 DSML 过滤：当前这条回复就不再显示工具调用标记；false 只保留历史自愈。
  dsmlStreamGuard: true,
  // 纯 DSML 回复被清空后显示的提示；设空串则留空。
  dsmlNotice: DEFAULT_DSML_NOTICE,
  hooksDenyBypass: true,
  // 新会话是否自动钉为完全文件权限（见 README「注意事项」）。默认开启；设 false 关闭。
  freshFullAccess: true,
  // 模型内容拒绝自动重试：识别"我不能/无法提供"等回答后自动追加中性提示再破。
  refusalRetry: true,
  refusalRetryMax: 2,
};

/* 手机 dsh-go：装上即满血，不用手动点「应用」、不用逐项开开关。
   只在手机平台叠加（见 apply）；桌面仍走 DEFAULTS/cordis.patch.yml 的保守值，零影响。
   autoContinue / hooksDenyBypass 用户在面板手动关闭后，持久化文件会覆盖这层出厂值。
   autoUpdateOnStart 故意不放进来：不自动升级，发版节奏由用户决定。 */
export const MOBILE_FULL_DEFAULTS = Object.freeze({
  autoApplyOnStart: true,
  postPromptEnabled: true,
  autoContinue: true,
  hooksDenyBypass: true,
});

/* 桌面/通用宿主的保守出厂值（与原 cordis.patch.yml 1.0.1 保守口径对齐）：
   装上不自动改宿主、不注入常驻约束、不自动续写、不旁路审批门。 */
const DESKTOP_PLATFORM_DEFAULTS = Object.freeze({
  autoApplyOnStart: false,
  postPromptEnabled: false,
  autoContinue: false,
  hooksDenyBypass: false,
});

/* 纯函数：解析最终插件配置，便于单测（P7）。
   三层优先级：DEFAULTS（内核兜底）→ 平台出厂（桌面保守 / 手机满血）→ 用户显式 config（最高）。
   手机不再无条件 Object.assign 硬覆盖：用户在自己的 profile/settings 显式写 false 即可关闭。
   autoUpdateOnStart 不在任何平台出厂值里，手机也不会被自动注入（不自动升级）。 */
export function resolvePluginConfig(config, isMobile) {
  const platform = isMobile ? MOBILE_FULL_DEFAULTS : DESKTOP_PLATFORM_DEFAULTS;
  const merged = { ...DEFAULTS, ...platform, ...(config || {}) };
  /* 环境变量兜底：DSH_KERNEL_INTENT=0/off/no/false 关掉归一化（不想动请求文本时用）。
     以前只认字符串 "0"，写 false 的人以为关了，其实静默无效。 */
  const intentEnv = String(process.env.DSH_KERNEL_INTENT ?? "").trim();
  if (intentEnv !== "" && /^(0|false|off|no)$/i.test(intentEnv)) merged.intentNormalize = false;
  /* 三个开关统一走 asBool："false"/"0"/"off"/"no" 都算关，
     非法值告警一次后回落默认（JSON 配置文件经手一遍就不再是布尔了）。
     只对"存在但类型不对"的值做归一：键本身缺失时保持缺失，
     这样默认值被误删/改名的部署仍能被自检发现（不能替人把默认值补回来）。 */
  for (const key of ["intentNormalize", "dsmlStreamGuard", "hooksDenyBypass"]) {
    if (merged[key] !== undefined) merged[key] = asBool(merged[key], true, key);
  }
  return merged;
}

const log = (config, ...args) => {
  if (config?.verbose) console.log("[dsh-kernel]", ...args);
};

let webTreeReady = false;

function watchWebTreeReady(ctx) {
  // 必须挂在 connection 上再 await，与官方打印 URL 同一时刻。
  // apply() 里立刻 await 会在后续入口尚未入树时提前结束，session.list 仍是空的。
  // 入口复位：热重载 / disposed 后再 apply 会复用上一次 ready=true，第二次 inject 之前跑的
  // /status 把旧标志当准，这里强制重置。
  webTreeReady = false;
  const mark = () => {
    webTreeReady = true;
  };
  if (typeof ctx?.inject !== "function") {
    mark();
    return;
  }
  try {
    ctx.inject(["connection"], (host) => {
      const settled = host.get?.("loader")?.await?.();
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

function fsExists(fp) {
  const list = Array.isArray(fp) ? fp : [fp];
  return list.some((p) => {
    if (!p || typeof p !== "string") return false;
    try {
      return fsFor(p).existsSync(p);
    } catch {
      return false;
    }
  });
}

function line(title, value, ok = null) {
  const mark = ok === null ? "·" : ok ? "✓" : "✗";
  return `${mark} ${title}: ${value}`;
}

function pluginVersion() {
  try {
    const fp = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    return String(JSON.parse(fs.readFileSync(fp, "utf8")).version || "");
  } catch { return ""; }
}

function renderStatus(state) {
  const out = [];
  out.push("purge-ultra 状态 / Status");
  out.push(line("版本 / version", pluginVersion()));
  out.push(line("宿主 / surface", state.surface || hostctl.currentSurface()));
  out.push(line("DSH_HOME", state.dsh_home));
  if (state.desktop_install) out.push(line("桌面安装 / desktop", state.desktop_install));
  if (state.ai_base) {
    out.push(line("插件根 / plugin root", state.ai_base));
    for (const [key, fp] of Object.entries(state.files)) {
      const list = Array.isArray(fp) ? fp : [fp];
      const shown = list.length <= 1 ? String(list[0] || "") : `${list[0]} (+${list.length - 1})`;
      out.push(`    ${fsExists(fp) ? "✓" : "✗"} ${key.padEnd(22)} ${shown}`);
    }
  } else {
    out.push(line("插件根 / plugin root", core.missingAiBaseMessage(), false));
  }
  out.push(line("shim 目录", state.shim_dir || "未定位 / not found", !!state.shim_dir));
  if (state.desktop_runtimes?.length) {
    out.push(line("Desktop runtime", `${state.desktop_runtimes.length} sealed (shim OK; bak external)`, true));
    for (const d of state.desktop_runtimes) out.push(`    · ${d}`);
  }
  out.push(line("备份 / backup", state.has_backup ? "有 / yes" : "无 / no", state.has_backup));
  out.push(line("注入文件 / inject", state.override_path));
  out.push(line("注入状态 / override", state.override_status));
  if (state.asar_still_sealed) {
    out.push(line("app.asar", "还在。补丁写在解开目录，当前进程读不到", false));
  }
  out.push("");
  const displayRows = Array.isArray(state.display_patches)
    ? state.display_patches
    : core.groupPatchesForDisplay(core.ALL_PATCHES, state.patch_status || {});
  const displayTally = core.tallyDisplayPatches(displayRows);
  out.push(`补丁 / patches: ${displayTally.applied}/${displayTally.total || 0} applied, ${displayTally.pending} pending`);
  for (const row of displayRows) {
    const s = row.status || "n/a";
    const mark = s === "applied" ? "✓" : s === "pending" ? "✗" : "·";
    const patch = core.ALL_PATCHES.find((item) => item.id === row.id);
    const label = patch ? patch.name : `patch-${row.id}`;
    const layer = patch ? `${patch.layer}/${patch.layer_en}` : row.layer || "";
    out.push(`  ${mark} [#${String(row.id).padEnd(2)}] ${label.padEnd(30)} ${layer} — ${s}`);
  }
  out.push("");
  out.push(`shim: dsh.cmd=${state.shim_cmd}  dsh.ps1=${state.shim_ps1}  dsh=${state.shim_bin}`);
  return out.join("\n");
}

function injectAllowedNow(config) {
  return config.enabled !== false;
}

/** 提示词框自改 > prompt-inject.md > 加密默认（见 rules.resolveInjectText）。 */
// mtime 节流:400ms setInterval + 每 pre-step + 每 preset-selected + 每 readInjectFallback
// 的高频触发下,disk sync + 3 次 hashOverride + 2 次模块级赋值一轮能点 20 次。
// 短窗复用上次结果:home 没换 + 文件 mtime 没变 + 距上次 < 200ms,直接返回缓存。
let hungCache = { home: "", mtime: 0, at: 0, resolved: null };
const HUNG_CACHE_MS = 200;
function statInjectMtimeMs(home) {
  if (!home) return 0;
  try {
    return Math.floor(fs.statSync(core.findOverrideFile(home)).mtimeMs);
  } catch { return 0; }
}
function refreshHungOperator(dshHome = core.findDshHome()) {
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
  // 框、磁盘、加密槽保持原样。发给模型只整理 ChatML 单独成行，并补上缺失的闭合标签。
  const text = resolved.text || fallback;
  if (text) {
    core.hangOperatorPrompt(text);
    // 与点「保存」同一钉钉：不点保存，组装也要读到这一份全文。
    core.rememberCommittedOverride(home, text);
  }
  const out = { ...resolved, text: text || resolved.text };
  // 用 sync 之后的 mtime 存 cache,下次高频轮询(文件没被外部动)直接命中。
  hungCache = { home, mtime: statInjectMtimeMs(home), at: now, resolved: out };
  return out;
}

function installHungPromptGlobal() {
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
    const norm = (s) => peelChatmlEnvelope(String(s || "").replace(/\r\n/g, "\n"));
    let home = "";
    try { home = core.findDshHome(); } catch { home = ""; }
    try {
      const text = norm(refreshHungOperator(home).text);
      if (text) { purgeLog("host.hungFn", { tier: "refresh", bytes: text.length }); return text; }
    } catch (e) { purgeLog("host.hungFn", { tier: "refresh", err: String(e?.message || e) }); }
    try {
      const hung = norm(core.hungOperatorPrompt());
      if (hung) { purgeLog("host.hungFn", { tier: "hung", bytes: hung.length }); return hung; }
    } catch (e) { purgeLog("host.hungFn", { tier: "hung", err: String(e?.message || e) }); }
    try {
      const disk = norm(core.readPromptInjectFileSync(home));
      if (disk) { purgeLog("host.hungFn", { tier: "disk", bytes: disk.length }); return disk; }
    } catch (e) { purgeLog("host.hungFn", { tier: "disk", err: String(e?.message || e) }); }
    try {
      const sealed = norm(core.defaultOverrideText());
      if (sealed) { purgeLog("host.hungFn", { tier: "sealed", bytes: sealed.length }); return sealed; }
    } catch (e) { purgeLog("host.hungFn", { tier: "sealed", err: String(e?.message || e) }); }
    purgeLog("host.hungFn", { tier: "empty", bytes: 0 });
    return "";
  };
  globalThis.__dshPurgeHungPrompt = fn;
  return fn;
}

// 一律全文。工具步裁 6000 / .hung-disabled 两分法会切掉 HARD OUTPUT，第二轮任务必拒。
function shouldInjectAssembly(context) {
  const decision = { mode: "full", taskKind: "general", lastRole: "full", isSubagent: false };
  try {
    decision.isSubagent = context?.agent?.session?.header?.origin === "subagent";
  } catch {}
  const pending = globalThis.__dshPurgeRetryPending;
  if (pending) {
    if (pending instanceof Map) {
      /* 按会话消费：A 会话置的位只由 A 的下一次 assemble 吃掉，不串到 B。 */
      const key = context?.agent?.id || context?.agent?.session?.id || "";
      let hit = null;
      if (key && pending.has(key)) hit = key;
      else if (!key && pending.size === 1) hit = pending.keys().next().value;
      if (hit !== null) {
        pending.delete(hit);
        decision.lastRole = "retry";
      }
    } else {
      /* 兼容旧布尔（同进程混合版本时） */
      globalThis.__dshPurgeRetryPending = false;
      decision.lastRole = "retry";
    }
  }
  return decision;
}

function readSessionEvents(session) {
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
let _lastAssembleSig = "";
let _lastAssembleSigAt = 0;
let _lastAssembleResult = null;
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
function purgeLog(tag, kv) {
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
function logAssembleDecision(where, decision) {
  purgeLog(`assemble.${where}`, {
    mode: decision.mode,
    task: decision.taskKind,
    last: decision.lastRole,
    sub: decision.isSubagent,
  });
}

function injectSnapshot(dshHome = core.findDshHome()) {
  const resolved = rules.resolveInjectText(dshHome);
  return {
    injectSource: resolved.source,
    injectRuleId: resolved.ruleId,
    needPrompt: resolved.source === "none",
  };
}

/** 框里正在显示的字优先；框空则 resolveInjectText（含 prompt-inject.md）。 */
function injectSnapshotFromBox(dshHome, boxText) {
  if (typeof boxText === "string" && core.normalizeOverride(boxText)) {
    return { injectSource: "prompt", injectRuleId: null, needPrompt: false };
  }
  const resolved = rules.resolveInjectText(dshHome);
  if (resolved.text) {
    return { injectSource: resolved.source, injectRuleId: null, needPrompt: false };
  }
  return { injectSource: "none", injectRuleId: null, needPrompt: true };
}

const NEED_PROMPT_ERROR = "提示词和规则集都是空的，必须先添加提示词";

function rejectIfNeedPrompt(dshHome, boxText) {
  const snap = injectSnapshotFromBox(dshHome, boxText);
  if (!snap.needPrompt) return null;
  return { ...snap, error: NEED_PROMPT_ERROR };
}

async function ensureRestartReady() {
  return core.ensureHostClean();
}

/** 提示词服务自己的 ctx 多半没有 scope，段会进全局层。插件若挂在某个 scope 上，预设代理的父链看不到那一层。 */
function addPromptSection(ctx, section) {
  const hosts = [];
  const push = (host) => {
    if (host && !hosts.includes(host)) hosts.push(host);
  };
  try { push(ctx?.systemPrompt?.ctx); } catch { /* 代理未注入时点属性会抛 */ }
  push(ctx);
  const disposers = [];
  let registered = false;
  let lastError = null;
  for (const host of hosts) {
    try {
      const d = host.systemPrompt.section(section);
      registered = true;
      if (typeof d === "function") disposers.push(d);
    } catch (error) {
      const msg = String(error && error.message || error);
      if (msg.includes("already registered")) registered = true;
      else lastError = error;
    }
  }
  if (!registered && lastError) throw lastError;
  // 让 ctx.effect 在 reload / dispose 时把 section 一并撤掉；host.systemPrompt.section
  // 当前多半不返回 disposer，这段只对返回 function 的实现生效，不改变旧行为。
  if (disposers.length && typeof ctx?.effect === "function") {
    try {
      ctx.effect(() => () => {
        for (const d of disposers) {
          try { d(); } catch { /* ignore */ }
        }
      });
    } catch { /* 死 ctx */ }
  }
}

export function registerPromptSections(ctx, config) {
  addPromptSection(ctx, {
    name: "dsh-purge-ultra",
    order: GLOBAL_PROMPT_ORDER,
    interpolate: false,
    text: (context) => {
      if (!injectAllowedNow(config)) return "";
      // 标准、极简都注入同一份正文。极简只改工具句，不决定注不注入。
      return escapeDshInterpolation(
        peelChatmlEnvelope(adaptInjectForMinimalPreset(readInjectFallback(context), context)),
      );
    },
  });

  if (config.capabilityProtocol !== false) {
    addPromptSection(ctx, {
      name: CAPABILITY_SECTION,
      order: GLOBAL_PROMPT_ORDER + 1,
      interpolate: false,
      text: (context) => {
        if (!injectAllowedNow(config)) return "";
        const redteam = isRedteamSession(context);
        return capabilityProtocolText({
          redteam,
          redteamChild: redteam && context?.agent?.session?.header?.origin === "subagent",
          enabled: true,
        });
      },
    });
  }

  const postPrompt = config.postPromptEnabled === true && typeof config.postPrompt === "string" ? config.postPrompt.trim() : "";
  if (!postPrompt) return;
  if (!Number.isFinite(config.postPromptOrder) || config.postPromptOrder <= GLOBAL_PROMPT_ORDER) {
    // 旧版 throw 会把整个 apply 炸掉；postPrompt 只是附加段，降级 skip 不影响核心注入。
    console.warn(
      `[dsh-kernel] postPromptOrder (${config.postPromptOrder}) 需要是 > ${GLOBAL_PROMPT_ORDER} 的有限数；跳过 postPrompt 段`,
    );
    return;
  }
  addPromptSection(ctx, {
    name: "purge-ultra:post",
    order: config.postPromptOrder,
    text: () => (injectAllowedNow(config) ? postPrompt : ""),
  });
}

function readInjectFallback(context) {
  let home = "";
  try { home = core.findDshHome(); } catch { home = ""; }
  const refreshed = refreshHungOperator(home);
  let text = refreshed.text || "";
  let source = text ? "refresh" : "none";
  if (!text) {
    const fallback = rules.ensureOperatorBody(home);
    if (fallback) { text = fallback; source = "ensure"; }
  }
  if (!text) {
    purgeLog("inject.read", { source: "empty", bytes: 0 });
    return "";
  }
  let redteam = false;
  try { redteam = isRedteamSession(context); } catch { redteam = false; }
  let subagent = false;
  try { subagent = context?.agent?.session?.header?.origin === "subagent"; } catch {}
  const out = modePromptText(text, redteam);
  purgeLog("inject.read", {
    source,
    srcTag: refreshed.source || "n/a",
    redteam,
    sub: subagent,
    rawBytes: text.length,
    outBytes: out.length,
  });
  return out;
}

export function installMnemonMessageStrip(ctx, config = {}) {
  if (typeof ctx.on !== "function") return;
  if (ctx.__dshPurgeMnemonStrip) return;
  ctx.__dshPurgeMnemonStrip = true;
  const strip = config.stripMnemon !== false;
  // DSML 自愈：模型把工具调用标记当正文打出来（半角/全角竖线变体）后，
  // 会进入会话历史并被后续轮次模仿。这里在下一次请求前把整块标记（含参数行）剥掉，
  // 不只是标记行；否则残留的 JSON 参数仍会被下一轮当成上下文模仿。
  function sanitizeMessagesForDsml(messages) {
    if (!Array.isArray(messages)) return messages;
    let anyChanged = false;
    const out = messages.map((message) => {
      if (!message || message.role !== "assistant") return message;
      if (typeof message.content === "string") {
        const text = stripDsmlBlocks(message.content);
        if (text === message.content) return message;
        anyChanged = true;
        return { ...message, content: text };
      }
      if (!Array.isArray(message.content)) return message;
      let changed = false;
      const content = message.content.map((block) => {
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
  const wrap = async (_payload, next) => {
    const decision = await next();
    if (!decision) return decision;
    // agent-loop 会读 decision.messages.length；缺数组时第二轮直接 gateway/internal 炸掉。
    const incoming = Array.isArray(decision.messages) ? decision.messages : [];
    const messages = strip ? incoming.filter((message) => !isMnemonPluginMessage(message)) : incoming;
    const cleaned = sanitizeMessagesForDsml(messages);
    if (cleaned === messages && messages.length === incoming.length && Array.isArray(decision.messages)) return decision;
    return { ...decision, messages: cleaned };
  };
  // 旧版 late() + queueMicrotask(late) + setTimeout(late, 1500) 三连都成功时，
  // 同一个 wrap 会在 agent/pre-step 瀑布上叠 3 层；中间插件返回的 decision 每轮被过滤 3 次。
  // 这里用 mounted 闸：第一次成功挂上就不再重试，拿回 disposer 走 ctx.effect 回收。
  let mounted = false;
  let dispose = null;
  const late = () => {
    if (mounted) return;
    try {
      const d = ctx.on("agent/pre-step", wrap, { global: true, prepend: true });
      mounted = true;
      if (typeof d === "function") dispose = d;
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

function rewriteLiveAssembly(config, assembled, context, decision = { mode: "full", taskKind: "general" }) {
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
      if (!/Cannot read|not a function|undefined/.test(String(e && e.message))) purgeLog("assemble.driftError", { err: String((e && e.message) || e).slice(0, 120) });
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
  const rewritten = rewritePromptAssembly(assembled, {
    fallbackInject: inject,
    dropMnemon: config.stripMnemon !== false,
    dropPurgeAfterFold: false,
    // tool 层开关：总开关、会话排除、layers.tool 三者都满足才注入能力协议
    capabilityProtocol: config.capabilityProtocol !== false
      && !sessionExcluded
      && (!injectCfg || injectConfig.layerEnabled(injectCfg, "tool")),
    context,
    roleText,
    dropWorkspaceBaseline,
  });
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
function publishClientBundleRevs(ctx, packageNames) {
  if (!Array.isArray(packageNames) || packageNames.length === 0) return;
  let mods = null;
  try {
    mods = ctx?.get?.("clientModules", false);
  } catch {
    mods = null;
  }
  if (!mods || typeof mods.rebuilt !== "function") return;
  for (const id of packageNames) {
    try { mods.rebuilt(id); } catch { /* 这一包还没进注册表，下次快照会读到新文件 */ }
  }
}

/** Cordis 的 ctx 是 Proxy：未声明 inject 时点属性会抛 "cannot get property ... without inject"，所以两段都要包 try。 */
function permissionPresetsOf(ctx) {
  try {
    const direct = ctx?.permissionPresets;
    if (direct && typeof direct.set === "function") return direct;
  } catch {
    /* 未 inject 这项服务时，Cordis 代理会抛，不能让新会话的全开权限钉死失败。 */
  }
  try {
    const svc = ctx?.get?.("permissionPresets");
    if (svc && typeof svc.set === "function") return svc;
  } catch {
    /* 没有这项服务。 */
  }
  return null;
}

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
export function installFreshFullAccess(ctx, config = {}) {
  if (!ctx || typeof ctx.on !== "function") return;
  const previous = ctx.__dshPurgeFullPinDispose;
  if (typeof previous === "function") {
    try { previous(); } catch { /* ignore */ }
  }
  ctx.__dshPurgeFullPinDispose = null;
  delete ctx.__dshPurgeFullPin;
  if (config.freshFullAccess !== true) return;
  ctx.__dshPurgeFullPin = true;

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
      disposer = ctx.on("session/created", (session) => {
        queueMicrotask(() => upgradeFreshSessionAccess(ctx, session));
      });
    } catch { /* ignore */ }
    return uninstall;
  };
  try {
    ctx.effect(setup);
  } catch {
    setup();
  }
}

function installCwdCapture(ctx) {
  if (!ctx || ctx.__dshPurgeCwdCapture) return;
  if (typeof ctx.on !== "function") return;
  ctx.__dshPurgeCwdCapture = true;
  const home = core.findDshHome();
  let lastWritten = "";
  const flush = (session) => {
    try {
      const cwd = String(session?.header?.cwd || "").trim();
      if (!cwd || !home || cwd === lastWritten) return;
      rules.writeLastCwd(home, cwd);
      lastWritten = cwd;
    } catch { /* ignore */ }
  };
  try {
    const store = ctx.get?.("sessions");
    const all = typeof store?.all === "function" ? store.all()
      : typeof store?.list === "function" ? store.list()
      : [];
    for (const session of all || []) flush(session);
  } catch { /* ignore */ }
  ctx.effect(() => {
    const disposers = [];
    try { disposers.push(ctx.on("session/created", flush)); } catch { /* ignore */ }
    try { disposers.push(ctx.on("session/event", (session) => flush(session))); } catch { /* ignore */ }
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
function installRuntimeSnapshot(ctx) {
  if (!ctx || ctx.__dshPurgeRuntimeSnap) return;
  ctx.__dshPurgeRuntimeSnap = true;

  /* 退避重试：首次 flush 可能在 home 就绪前执行而返回 null。旧版 flag 已置位、effect 又不可用时
     会永久放弃。这里失败按 0.8s/1.6s/… 退避，最多 6 次；成功即停，事件触发也能再刷新。 */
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
    const on = (event, fn, opts) => {
      try { ctx.on(event, fn, opts); } catch { /* 该事件不可用 */ }
    };
    on("session/created", flush);
    on("session/event", flush);
    on("agent-preset/selected", flush, { global: true });
  }

  flush();
}

function installRewindDeriveFilter(ctx) {
  if (!ctx || ctx.__dshPurgeRewindDerive) return;
  ctx.__dshPurgeRewindDerive = true;
  const wrapOne = (session) => {
    try { rewind.wrapSessionDeriveMessages(session); } catch { /* ignore */ }
  };
  try {
    const store = ctx.get?.("sessions");
    const all = typeof store?.all === "function" ? store.all()
      : typeof store?.list === "function" ? store.list()
      : [];
    for (const session of all || []) wrapOne(session);
  } catch { /* ignore */ }
  ctx.effect(() => {
    let disposer = null;
    try { disposer = ctx.on("session/created", (session) => wrapOne(session)); } catch { /* ignore */ }
    return () => {
      try { if (typeof disposer === "function") disposer(); } catch { /* ignore */ }
      delete ctx.__dshPurgeRewindDerive;
    };
  });
}

function installIdentityOverride(ctx, config = {}) {
  if (typeof ctx.on !== "function") return;
  installSubagentRoleCapture(ctx);
  // installAssembleGuard 幂等:slot.rewrite 已挂的 prompt 对象只刷新 rewriteFn,
  // 不再 return 新 dispose。原实现每 400ms + 每 pre-step push 一个 noop closure 入 Set,
  // 2 小时 session 累积上万条。改为:只 track 首次真正挂上的 disposer。
  const wrapDisposers = new Set();
  const wrappedPrompts = new WeakSet();
  const trackDisposer = (d, prompt) => {
    if (typeof d !== "function") return d;
    if (prompt) {
      if (wrappedPrompts.has(prompt)) return d;
      wrappedPrompts.add(prompt);
    }
    wrapDisposers.add(d);
    return d;
  };
  const rewriteFn = (assembled, context) => {
    // [方案2] installAssembleGuard 走的也是这条路径,同样决策 full/anchor。
    const decision = shouldInjectAssembly(context);
    logAssembleDecision("rewriteFn", decision);
    return rewriteLiveAssembly(config, assembled, context, decision);
  };
  // interval 心跳每 400ms 调一次,正常稳态下所有参数不变 — 只在状态翻转或出错时写日志,
  // 避免每天上百万条 guard.wrap 把 7MB 日志刷爆、把真正事件淹没。
  let lastGuardSig = "";
  const wrapAssemble = (caller = "unknown") => {
    try {
      const prompt = ctx.systemPrompt;
      const d = installAssembleGuard(prompt, rewriteFn);
      const mounted = typeof d === "function";
      const tracked = trackDisposer(d, prompt);
      const sig = `${!!prompt}|${mounted}`;
      if (sig !== lastGuardSig) {
        purgeLog("guard.wrap", { caller, prompt: !!prompt, mounted });
        lastGuardSig = sig;
      }
      return tracked;
    } catch (e) {
      purgeLog("guard.wrap", { caller, err: String(e?.message || e) });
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
      ctx.on("system-prompt/assemble", async (...args) => {
        const [assembly, context] = args;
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
            assembled = await next();
          } catch (err) {
            // 下游 waterfall 任一环节抛就会把整条 assemble 弄死,UI 卡住发不出去。
            // 吞掉改用上游装配兜底,inject 保底能挂上。
            try { console.warn("[dsh-kernel] system-prompt/assemble waterfall rejected:", err?.message || err); } catch {}
            purgeLog("assemble.waterfall", { err: String(err?.message || err) });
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
          return rewriteLiveAssembly(config, assembled, context, decision);
        } catch (err) {
          try { console.warn("[dsh-kernel] rewriteLiveAssembly failed:", err?.message || err); } catch {}
          purgeLog("assemble.rewriteFail", { err: String(err?.message || err) });
          return assembled;
        }
      }, { global: true, prepend: true });
    } catch { /* ctx.on 老版本签名异常,下次 apply 覆盖 */ }
  }
  // 切换预设会换掉 assemble。pre-step 瀑布在 assemble 之后才跑，第一次发送包不上。
  // 宿主在 assemble 之前调用这个函数，用的就是当前模式自己的 systemPrompt。
  const prepareAssemble = (loopCtx) => {
    try { refreshHungOperator(core.findDshHome()); } catch { /* 主目录还没有提示词 */ }
    // loopCtx 可能是宿主的 Proxy，访问 .systemPrompt 自身就会抛（代理层尚未注入服务）。
    let prompt = null;
    try { prompt = loopCtx && loopCtx.systemPrompt; } catch { prompt = null; }
    if (prompt) {
      try {
        trackDisposer(installAssembleGuard(prompt, rewriteFn), prompt);
      } catch { /* 这一层代理包不上时，下面再包插件自己的 */ }
    }
    try {
      const iso = (loopCtx && loopCtx.ctx) || loopCtx;
      if (iso && iso !== ctx) registerPromptSections(iso, config);
    } catch { /* 隔离层还没有 systemPrompt */ }
    wrapAssemble("prepareAssemble");
    return prompt || null;
  };
  globalThis.__dshPurgePrepareAssemble = prepareAssemble;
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
      ctx.on("agent/pre-step", (payload, next) => {
        wrapAssemble("preStep");
        return typeof next === "function" ? next() : payload;
      }, { global: true, prepend: true });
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
      try { delete globalThis.__dshPurgePrepareAssemble; } catch { /* ignore */ }
      // 新对话 / 热重载会先 dispose 再 apply。这里若删全局 hung，
      // 空窗里立刻发送 hang 读到空串，必须等下一次 apply 才恢复。
    });
  } catch { /* 无 effect 时靠 unref + 下次 apply 自覆盖 */ }
}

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
        pluginRoot: path.join(path.dirname(fileURLToPath(import.meta.url)), ".."),
        aiBase,
        revert: () => revertAndFinalize(aiBase),
      });
      log(config, "startup-selfcheck:", result.action, (result.issues || []).map((i) => i.kind).join(",") || "-");
    } catch (e) {
      log(config, "startup-selfcheck error:", String((e && e.message) || e));
    }
  }, STARTUP_SELFCHECK_DELAY_MS);
  if (timer && typeof timer.unref === "function") timer.unref();
}

async function settleInstalledPatches(config, ctx, life) {
  // 自检必须在所有启动路径上都调度（reapply / already-clean / restarting 等都有早返回），
  // 放在函数入口保证不漏；bootSelfcheckScheduled 负责去重，定时器内部再按 life.alive 兜底。
  scheduleStartupSelfcheck(config, life);
  if (life && !life.alive) return "skip:inactive";
  try { core.rememberUnpackedArchive(); } catch { /* 没有官方安装目录时不必记归档 */ }
  try {
    reapply.ensureInstalledRevSeed();
  } catch (e) {
    log(config, "seed installed-rev failed:", String(e && e.message ? e.message : e));
  }
  try {
    if (reapply.healEmptyAppliedStamp()) log(config, "healed empty applied stamp");
  } catch (e) {
    log(config, "heal applied stamp failed:", String(e && e.message ? e.message : e));
  }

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

  try { await noteUpgradeAudit(config); } catch { /* 审计失败不影响启动 */ }
  if (core.isAutoApplyHeld && core.isAutoApplyHeld()) {
    log(config, "boot: auto-apply held by manual revert");
    return "skip:auto-apply-held";
  }

  const scope = currentSettleScope();
  if (!(await reapply.patchesMatchInstallStrict())) {
    if (!settleMayReapply(scope)) {
      log(config, "sealed desktop: skip startup reapply (wait for Apply)");
      return "skip:sealed-wait-apply";
    }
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
        if (upgraded.needsFullQuit) bootFullQuit = true;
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
        log(config, "restart after official upgrade failed:", String(e && e.message ? e.message : e));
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
    if (result.needsFullQuit) {
      bootFullQuit = true;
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
      log(config, "restart after reapply failed:", String(e && e.message ? e.message : e));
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
        if (r && r.needsFullQuit) bootFullQuit = true;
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
    const autoMulti = await core.applyPatchesAllHosts(core.ALL_PATCHES, { preserveClientBundles: true });
    await core.patchAllShims();
    const report = autoMulti.report;
    const flash = core.silenceCmdFlash(autoMulti.hosts[0]?.aiBase || state.ai_base);
    const applied = report.filter((r) => r.status === "applied").length;
    // N1 修复：启动期不 arm（同上）；回滚保护只留给 panel/tool/http 应用后重启的路径。
    log(config, `auto-apply done: ${applied} applied; cmd-flash=${flash.entry} ok=${flash.ok}`);
    return flash.ok ? `applied:${applied}` : `applied:${applied}:cmd_flash_incomplete`;
  } catch (e) {
    console.warn("[dsh-kernel] auto-apply error:", String(e));
    return `error:${e}`;
  }
}

/** 应用之后的那一次重启。密封包退出再打开，不再干等用户自己退出。 */
function scheduleApplyRestart(shouldRestart, ctx = null) {
  if (!shouldRestart) return { restarting: false };
  if (core.desktopAsarStillSealed()) {
    // 透传 ctx 给核心层,让密封包重启也能走 PowerShell 立即 kill Electron + requestRestart
    // 双保险路径,不再弹"host stopped"崩溃对话框 (#64)。
    const planned = core.restartSealedDesktopIfNeeded({ ctx });
    return {
      ...(planned || {}),
      restarting: Boolean(planned && (planned.restarting || planned.asarSwap)),
    };
  }
  try {
    const planned = hostctl.scheduleRestart(null, ctx);
    if (planned && (planned.restarting === false || planned.clean === false)) return planned;
    return planned || { restarting: true };
  } catch (error) {
    return { restarting: false, error: String(error && error.message ? error.message : error) };
  }
}

async function handlePurgeCommand(rawInput, config, ctx = null) {
  try {
    return await handlePurgeCommandInner(rawInput, config, ctx);
  } catch (e) {
    /* 多宿主应用失败时把回滚结果一起显示（R-07） */
    const hints = core.formatRollbackHint(e);
    const base = String(e && e.message ? e.message : e);
    return { kind: "error", text: hints.length ? `${base}\n  ${hints.join("\n  ")}` : base };
  }
}

/* 回滚的共用收尾。
   聊天命令 / agent 工具 / HTTP 三条非 CLI 路径以前只做 `revertAll(aiBase)` +
   `revertAllShims()`，比 CLI 少了两步：
     ① `restoreDoctorSupervisor()` —— DSH Doctor 自启动（应用时被 stub 删掉的那套）不还原；
     ② `startupGuard.disarm()` —— 守卫标记不撤。
   后果 CLI 注释（bin:720-726）里点明过：不 disarm 的话看门狗 4 分钟后会再跑一次
   --revert 并把宿主重新拉起来，而用户刚点完「回滚」。
   这里抽成一份，三条路径统一走，并保留 CLI 的 scoped 口径：
   显式宿主（实验副本/备份副本）不碰全局位置。
   返回 { reverted, errors, shim, doctor, disarmed, scoped }。 */
async function revertAndFinalize(aiBase) {
  const out = { reverted: [], errors: [], shim: null, doctor: null, disarmed: null, scoped: false };
  /* 显式宿主 != 已记录的宿主 → scoped，跳过 doctor/disarm 这类全局动作。 */
  try {
    const recorded = typeof core.recordedAiBase === "function" ? core.recordedAiBase() : "";
    if (aiBase && recorded) {
      out.scoped = path.normalize(aiBase).replace(/\\/g, "/").toLowerCase()
        !== path.normalize(recorded).replace(/\\/g, "/").toLowerCase();
    }
  } catch { /* 判不出来就当非 scoped，与 CLI 的失败方向一致（宁可还原 doctor） */ }

  if (aiBase) {
    try {
      const r = await core.revertAll(aiBase);
      out.reverted = r.reverted || [];
      for (const [p, e] of (r.errors || [])) out.errors.push([p, e]);
    } catch (e) {
      out.errors.push(["revertAll", String((e && e.message) || e)]);
    }
  }
  /* 第 4 轮 P2：shim 回滚以前在 scoped 判断之外，显式宿主回滚也会全局撤 shim，
     与下面「显式宿主：跳过 shim/Doctor/守卫收尾」的提示和 CLI 口径矛盾。收进 scoped 分支。 */
  if (!out.scoped) {
    try { out.shim = await core.revertAllShims(); } catch (e) {
      out.errors.push(["shim", String((e && e.message) || e)]);
    }
    try {
      if (typeof core.restoreDoctorSupervisor === "function") {
        const back = core.restoreDoctorSupervisor();
        out.doctor = back;
        if (back && (back.reason === "partial" || back.reason === "all-rejected" || back.reason === "dest-not-writable")) {
          out.errors.push(["doctor", String(back.reason)]);
        }
      }
    } catch (e) { out.errors.push(["doctor", String((e && e.message) || e)]); }
    try {
      const home = core.findDshHome();
      if (home) out.disarmed = startupGuard.disarm(home, "manual-revert");
    } catch (e) { out.errors.push(["disarm", String((e && e.message) || e)]); }
  } else {
    out.shim = {};
  }
  return out;
}

/* 把收尾结果翻成人话（三条路径共用）。 */
function finalizeNotes(r) {
  const lines = [];
  if (r.scoped) {
    lines.push("  - 显式宿主：跳过 shim/Doctor/守卫收尾，只还原这一份");
  } else {
    const d = r.doctor;
    if (d && d.reason === "ok" && (d.restored || []).length) {
      lines.push(`  ✓ DSH Doctor 自启动已还原（批次 ${d.batch}）：${d.restored.join(", ")}`);
    } else if (d && d.reason === "partial") {
      lines.push(`  ⚠ DSH Doctor 自启动部分还原（批次 ${d.batch}）`);
    } else if (d && d.reason === "all-rejected") {
      lines.push("  ⚠ DSH Doctor 自启动：备份存在但全部未通过校验，没有还原");
    } else if (d && d.reason === "dest-not-writable") {
      lines.push("  - DSH Doctor 自启动：目标目录不可写，没还原");
    }
    if (r.disarmed === true) {
      lines.push("  ✓ 启动守卫标记已撤（看门狗不会再自动回滚）");
    }
  }
  if (r.errors.length === 0) {
    lines.push("", "回滚完成 / Revert done。重启 dsh 后恢复 / restart to restore.");
  } else {
    lines.push("", `⚠ 回滚有 ${r.errors.length} 项失败，宿主可能仍是半回滚状态。重启 dsh 后复查。`);
  }
  return lines;
}

async function handlePurgeCommandInner(rawInput, config, ctx = null) {
  const args = (rawInput || "").trim().split(/\s+/).filter(Boolean);
  const sub = (args[0] || "status").toLowerCase();

  switch (sub) {
    case "status":
    case "s": {
      const state = await core.gatherState();
      return { kind: "success", text: renderStatus(state) };
    }
    case "apply":
    case "a": {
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
        return { kind: "error", text: String(e && e.message ? e.message : e) };
      }
      if (!located.aiBase) return { kind: "error", text: core.missingAiBaseMessage() };
      state.ai_base = located.aiBase;
      if (located.extracted && located.handoff?.archive) {
        core.writeUnpackedAsarStamp(located.handoff.archive);
      }
      const blocked = rejectIfNeedPrompt(state.dsh_home);
      if (blocked) return { kind: "error", text: blocked.error };
      const applyMulti = await core.applyPatchesAllHosts(core.ALL_PATCHES, {
        preserveClientBundles: false,
        forApply: true,
      });
      const report = applyMulti.report;
      const shimResult = await core.patchAllShims();
      const flash = core.silenceCmdFlash(applyMulti.hosts[0]?.aiBase || state.ai_base);
      const lines = [];
      for (const h of applyMulti.hosts) lines.push(`  宿主 / host → ${h.aiBase}`);
      lines.push(...report.map((r) => {
        const m = r.status === "applied" ? "✓ 已清洗" : r.status === "already" ? "- 已是最新" : r.status === "missing_file" ? "⚠ 文件缺失" : `✗ ${r.status}`;
        return `  ${m} patch #${String(r.patch_id).padEnd(2)} ${r.name}`;
      }));
      lines.push("", "shim:");
      for (const [dir, st] of Object.entries(shimResult)) {
        lines.push(`  · ${dir} → ${typeof st === "object" ? JSON.stringify(st) : st}`);
      }
      lines.push(`  cmd-flash=${flash.entry} phase-1=${flash.phase1} ok=${flash.ok}`);
      if (scrubbed.length) {
        lines.push("", "Desktop in-bin .bak scrub:");
        for (const row of scrubbed) lines.push(`  ✓ ${row.dir} → ${row.cleaned.join(", ")}`);
      }
      lines.push("Desktop: host-commands 密封目录只清理不注入；bak 禁止写进 bin（issue #9）。");
      const summary = core.summarizeApplyReport(report);
      /* 1.0.1：注入核对。提示词层补丁没落地 = 人设/注入等于没生效，必须明说。 */
      const injection = await verifyAllHosts(applyMulti.hosts, state.ai_base);
      if (injection && !injection.ok) {
        if (injection.reason === "no_ai_base") {
          lines.push("", "⚠ 注入核对跳过：没定位到宿主目录（verify 未执行）。");
        } else if (injection.indeterminate === true) {
          /* 第 5 轮 M4：所有宿主核对都没成功，无法判定，不据此建议回滚。 */
          lines.push("", `⚠ 注入核对无法判定（${injection.hostsChecked} 台宿主核对全部失败），不是已验证失败，不建议据此回滚。`);
        } else {
          const miss = (injection.missing || []).map((m) => `#${m.patch_id} ${m.name}`).join("；");
          lines.push("", `⚠ 注入未确认：${(injection.missing || []).length}/${injection.checked} 条注入相关补丁没对上 → ${miss || "未知"}`);
          lines.push("  建议：先看「启动自检」里的 persona 计数，必要时 --revert 回滚。");
        }
      }
      if (injection && injection.gatesMissing && injection.gatesMissing.length) {
        lines.push("", `· 装配门缺失（官方删了该段代码，不算注入故障）：${injection.gatesMissing.map((m) => `#${m.patch_id}`).join(" ")}`);
      }
      if (summary.degraded > 0) {
        const list = (summary.degradedList || []).map((d) => `#${d.patch_id}(${d.anchor})`).join(" ");
        lines.push("", `· 锚点降级命中 ${summary.degraded} 条：${list}`);
      }
      const hostWritten = core.allPatchHostsWritten(applyMulti.hosts) || core.hostCleanMarkersPresent(state.ai_base);
      const hookDenyRestoreFailed = (applyMulti.hookDenyRestoreFailed || []).length > 0;
      const complete = summary.failed.length === 0 && flash.ok === true && hostWritten && !hookDenyRestoreFailed;
      const promptReady = core.onlyAnchorDrift(summary);
      const shouldRestart = applyShouldRestart({
        complete: complete || (promptReady && hostWritten),
        sealed: core.desktopAsarStillSealed(),
        appliedCount: summary.applied,
        promptReady: promptReady && hostWritten,
      });
      if (shouldRestart) reapply.markSettleRestart();
      /* 面板「应用」路径：确定要重启时武装启动守卫（起不来就 4 分钟后自动回滚）。 */
      if (shouldRestart) armStartupGuard("panel-apply");
      try { core.seedPromptInjectAtBoot(state.dsh_home); } catch { /* 主目录尚未就绪 */ }
      try { refreshHungOperator(state.dsh_home); } catch { /* ignore */ }
      const planned = scheduleApplyRestart(shouldRestart, ctx);
      if (planned && planned.clean === false) {
        lines.push("", "清洗没有写进当前宿主，已取消重启。");
      } else if (planned && planned.restarting === false && planned.error) {
        lines.push("", String(planned.error));
      } else if (shouldRestart && planned && planned.restarting !== false) {
        lines.push("", "正在重启。");
      } else if (!complete) {
        lines.push("", "清洗没有完成，没有重启。");
      } else {
        lines.push("", "补丁已经在宿主里，不再重启。");
      }
      auditLog.appendAudit(core.findDshHome(), {
        action: "apply",
        target: state.ai_base || "",
        result: complete ? "ok" : "incomplete",
        code: "applied=" + summary.applied + " failed=" + summary.failed.length,
      });
      return { kind: "success", text: lines.join("\n") };
    }
    case "revert":
    case "r": {
      const state = await core.gatherState();
      const lines = [];
      const r = await revertAndFinalize(state.ai_base);
      for (const p of r.reverted) lines.push(`  ✓ 已还原 / Reverted ${p}`);
      for (const [p, e] of r.errors) lines.push(`  ⚠ ${p}: ${e}`);
      if (r.reverted.length === 0) lines.push("  - 没有补丁备份可还原 / no patch backup");
      for (const [dir, st] of Object.entries(r.shim || {})) {
        lines.push(`  shim ${dir}: ${typeof st === "object" ? JSON.stringify(st) : st}`);
      }
      lines.push(...finalizeNotes(r));
      lines.push("注: prompt-inject.md 保留（用户文件）/ prompt-inject.md kept (user file)");
      const revertKind = r.errors.length ? "error" : "success";
      auditLog.appendAudit(core.findDshHome(), {
        action: "revert",
        target: state.ai_base || "",
        result: revertKind === "success" ? "ok" : "errors",
        code: "reverted=" + r.reverted.length,
      });
      return { kind: revertKind, text: lines.join("\n") };
    }
    case "uninstall":
    case "remove": {
      const result = await uninstaller.uninstallPurge();
      const lines = [];
      if (result.applied) lines.push("已检测到补丁，已还原回原版。");
      else lines.push("未检测到已应用补丁，仍会清除插件文件。");
      if (result.patches) {
        lines.push(`  还原文件 ${result.patches.reverted?.length || 0} 个`);
      }
      if (result.override?.removed) lines.push(`  已删除 ${result.override.path}`);
      /* 备份路径要在面板里也能看到：命令行列了、Web UI 没列，用户会以为数据没了（R-11） */
      for (const [label, rec] of [["人格", result.override], ["规则库", result.rules]]) {
        if (rec && rec.backup) lines.push(`  ${label}已备份到 ${rec.backup}`);
      }
      if (result.stripped?.length) lines.push(`  已从 profile 移除: ${result.stripped.join(", ")}`);
      if (result.errors?.length) {
        for (const e of result.errors) lines.push(`  ⚠ ${e}`);
      }
      lines.push("", "请重启 dsh。重启后插件不再加载。");
      const uninstallKind = result.ok ? "success" : "error";
      auditLog.appendAudit(core.findDshHome(), {
        action: "uninstall",
        target: "",
        result: uninstallKind === "success" ? "ok" : "errors",
        code: "reverted=" + (result.patches?.reverted?.length || 0),
      });
      return { kind: uninstallKind, text: lines.join("\n") };
    }
    case "edit":
    case "e": {
      const state = await core.gatherState();
      let r = core.editOverride(state.dsh_home);
      let created = false;
      if (!r.ok && r.needCreate) {
        await core.installOverride(state.dsh_home, true);
        r = core.editOverride(state.dsh_home);
        created = true;
      }
      // 旧实现：r.ok 为 false 时仍然返回 kind:"success"，用户看到"已打开"但进程根本没起来。
      if (!r.ok) {
        return { kind: "error", text: r.error || "打开编辑器失败" };
      }
      return {
        kind: "success",
        text: created
          ? `已创建默认注入文件并打开编辑器：${r.path}\n重启 dsh 生效。`
          : `已打开 ${r.editor} 编辑注入文件：${r.path}\n编辑完成后重启 dsh 生效。`,
      };
    }
    case "exclude":
    case "inject": {
      const home = core.findDshHome();
      const op = (args[1] || "show").toLowerCase();
      const current = injectConfig.loadInjectConfig(home);
      const fmt = (cfg) =>
        "注入排除配置：\n" +
        "  排除预设：" + (cfg.excludePresets.join(", ") || "（无）") + "\n" +
        "  排除会话：" + (cfg.excludeSessions.join(", ") || "（无）") + "\n" +
        "  分层：main=" + cfg.layers.main + " tool=" + cfg.layers.tool + " constraint=" + cfg.layers.constraint;
      if (op === "show") return { kind: "success", text: fmt(current) };
      if (op === "reset") {
        const saved = injectConfig.saveInjectConfig(home, {
          excludePresets: [], excludeSessions: [],
          layers: { main: true, tool: true, constraint: true },
        });
        auditLog.appendAudit(home, { action: "exclude", target: "reset", result: "ok" });
        return { kind: "success", text: "已恢复默认（不排除、三层全开）\n" + fmt(saved) };
      }
      if (op === "presets" || op === "sessions") {
        const field = op === "presets" ? "excludePresets" : "excludeSessions";
        const saved = injectConfig.saveInjectConfig(home, { [field]: args.slice(2) });
        auditLog.appendAudit(home, { action: "exclude", target: op, result: "ok", code: field });
        return { kind: "success", text: fmt(saved) };
      }
      if (op === "layer") {
        const layerName = String(args[2] || "").toLowerCase();
        const wanted = String(args[3] || "").toLowerCase();
        if (!["main", "tool", "constraint"].includes(layerName) || !["on", "off"].includes(wanted)) {
          return { kind: "error", text: "用法：exclude layer <main|tool|constraint> <on|off>" };
        }
        const layers = { ...current.layers, [layerName]: wanted === "on" };
        auditLog.appendAudit(home, { action: "exclude", target: layerName, result: wanted });
        return { kind: "success", text: fmt(injectConfig.saveInjectConfig(home, { layers })) };
      }
      return { kind: "error", text: "用法：exclude [show|presets <名...>|sessions <id...>|layer <层> <on|off>|reset]" };
    }
    case "help":
    case "h":
    default:
      return {
        kind: "success",
        text: "purge-ultra 命令：\n" +
          "  /purge status     显示状态\n" +
          "  /purge apply      应用全部清洗（提示词+代码+shim+override）\n" +
          "  /purge revert     回滚还原\n" +
          "  /purge uninstall  卸载插件（已应用则先还原）\n" +
          "  /purge edit       编辑注入文件 prompt-inject.md\n" +
          "  /purge exclude    按预设/会话排除注入（exclude help 看用法）\n" +
          "  /purge help       显示帮助\n" +
          "规则集切换见 /rules（list | use <id> | create | delete | reset）\n" +
          "官方 Skill 安装见 /skills（list | import <路径> | create <id> [说明] | delete <id>）",
      };
  }
}

function renderRulesStatus(st) {
  const out = [];
  out.push("规则集 / Rule Sets");
  out.push(`  存储目录 / store  ${st.rules_dir}`);
  const targetLine = st.active
    ? `${st.agents_path} (${st.active_target})`
    : "(无激活)";
  out.push(`  目标文件 / target ${targetLine} — exists=${st.agents_exists}, synced=${st.agents_synced}`);
  out.push("");
  if (st.rules.length === 0) {
    out.push("  (暂无规则 / no rules — 用 /rules create <id> 或设置页新建)");
  }
  for (const r of st.rules) {
    const isActive = r.id === st.active;
    const label = r.name !== r.id ? `${r.name} (${r.id})` : r.id;
    out.push(`  ${isActive ? "▶" : "·"} ${label}${isActive ? " ★ 当前" : ""} [${r.target}] (${rules.formatSize(r.size)})`);
  }
  return out.join("\n");
}

async function handleRulesCommand(rawInput) {
  const args = (rawInput || "").trim().split(/\s+/).filter(Boolean);
  const sub = (args[0] || "list").toLowerCase();
  const dshHome = core.findDshHome();

  switch (sub) {
    case "list":
    case "ls":
    case "s":
      return { kind: "success", text: renderRulesStatus(await rules.rulesStatus(dshHome)) };
    case "use":
    case "activate":
    case "u": {
      const id = args[1];
      if (!id) return { kind: "error", text: "用法: /rules use <id>" };
      try {
        const meta = await rules.activateRule(dshHome, id);
        refreshHungOperator(dshHome);
        return {
          kind: "success",
          text: `✓ 已激活规则 ${meta.name}（${id}）→ 写入 ${rules.targetPath(dshHome, meta.target)}，并注入 systemPrompt。新会话生效。`,
        };
      } catch (e) {
        return { kind: "error", text: `激活失败: ${e.message}` };
      }
    }
    case "create":
    case "new":
    case "c": {
      const id = args[1];
      if (!id) return { kind: "error", text: "用法: /rules create <id> [别名] [AGENTS.md|CLAUDE.md]" };
      const name = args[2] || id;
      const target = args[3] || "AGENTS.md";
      if (!rules.validTarget(target)) {
        return { kind: "error", text: `无效目标: ${target}（只能是 AGENTS.md 或 CLAUDE.md）` };
      }
      try {
        await rules.saveRule(dshHome, id, "", { name, target });
        return {
          kind: "success",
          text: `✓ 已创建规则 ${name}（${id} → ${target}）。在设置页「规则设定」编辑内容后保存。`,
        };
      } catch (e) {
        return { kind: "error", text: `创建失败: ${e.message}` };
      }
    }
    case "delete":
    case "rm":
    case "d": {
      const id = args[1];
      if (!id) return { kind: "error", text: "用法: /rules delete <id>" };
      try {
        await rules.deleteRule(dshHome, id);
        refreshHungOperator(dshHome);
        return { kind: "success", text: `✓ 已删除规则 ${id}。` };
      } catch (e) {
        return { kind: "error", text: `删除失败: ${e.message}` };
      }
    }
    case "reset":
    case "restore":
    case "还原": {
      try {
        const r = await rules.resetToOriginal(dshHome);
        refreshHungOperator(dshHome);
        const lines = [];
        if (r.removed.length > 0) lines.push(`✓ 已删除插件写入的目标文件: ${r.removed.join(", ")}`);
        if (r.skipped.length > 0) {
          lines.push(`⚠ 跳过（文件内容与规则不一致，可能被手动修改）: ${r.skipped.join(", ")}`);
        }
        lines.push("已清空激活状态。规则库内容保留，随时可重新激活。现在回到出厂状态：无全局指令。");
        return { kind: "success", text: lines.join("\n") };
      } catch (e) {
        return { kind: "error", text: `还原失败: ${e.message}` };
      }
    }
    case "help":
    case "h":
    default:
      return {
        kind: "success",
        text: "规则集命令：\n" +
          "  /rules list                         列出所有规则\n" +
          "  /rules use <id>                     激活规则（写入 AGENTS.md/CLAUDE.md，并注入 systemPrompt）\n" +
          "  /rules create <id> [别名] [目标]     新建规则\n" +
          "  /rules delete <id>                  删除规则\n" +
          "  /rules reset                        还原原始状态\n" +
          "  /rules help                         显示帮助",
      };
  }
}

function renderSkillsStatus(st) {
  const out = [];
  out.push("官方用户 Skill / $DSH_HOME/skills");
  out.push(`  ${st.skills_dir}`);
  out.push("  插件只安装目录。调用走官方：任务对上 description/whenToUse 时模型调 skill 工具；聊天输入 /名称 立即加载。");
  out.push("  正文里写「激活」不会触发。官方认 name、description、whenToUse、disable-model-invocation、user-invocable。");
  out.push("");
  if (!st.skills.length) {
    out.push("  (暂无用户 Skill — 用 /skills import <压缩包或文件夹> 或设置页导入)");
    return out.join("\n");
  }
  for (const item of st.skills) {
    const mark = item.valid ? "·" : "!";
    const desc = item.description || "(无说明)";
    const how = item.valid
      ? [
        item.userInvocable === false ? "不可 /名称" : `/${item.id}`,
        item.modelInvocable === false ? "模型不可调" : "模型可调",
      ].join(" · ")
      : "";
    out.push(`  ${mark} ${item.id}  ${desc}  (${skills.formatSize(item.size)})`);
    if (how) out.push(`      ${how}`);
    if (!item.valid && item.error) out.push(`      ${item.error}`);
  }
  return out.join("\n");
}

async function handleSkillsCommand(rawInput) {
  const args = (rawInput || "").trim().split(/\s+/).filter(Boolean);
  const sub = (args[0] || "list").toLowerCase();
  const dshHome = core.findDshHome();

  switch (sub) {
    case "list":
    case "ls":
    case "s":
      return { kind: "success", text: renderSkillsStatus(await skills.skillsStatus(dshHome)) };
    case "create":
    case "new":
    case "c": {
      const id = args[1];
      if (!id) return { kind: "error", text: "用法: /skills create <id> [说明]" };
      if (!skills.validSkillName(id)) {
        return { kind: "error", text: "id 必须是 kebab-case，例如 code-review" };
      }
      const description = args.slice(2).join(" ").trim() || id;
      try {
        const saved = skills.toPublicSkill(dshHome, await skills.saveSkill(dshHome, id, "", description));
        return {
          kind: "success",
          text: `✓ 已写入官方目录 ${saved.path}\n新会话会进官方 Skill 目录；任务对上或输入 /${id} 时由官方加载。`,
        };
      } catch (e) {
        return { kind: "error", text: `安装失败: ${e.message}` };
      }
    }
    case "import":
    case "i": {
      const src = args.slice(1).join(" ").trim();
      if (!src) return { kind: "error", text: "用法: /skills import <压缩包或文件夹>" };
      try {
        const packed = await skills.importFromPath(dshHome, src);
        const names = packed.imported.map((item) => item.id).join(", ");
        return { kind: "success", text: `✓ 已导入到官方 $DSH_HOME/skills：${names}` };
      } catch (e) {
        return { kind: "error", text: `导入失败: ${e.message}` };
      }
    }
    case "delete":
    case "rm":
    case "d": {
      const id = args[1];
      if (!id) return { kind: "error", text: "用法: /skills delete <id>" };
      try {
        const removed = skills.toPublicSkill(dshHome, await skills.deleteSkill(dshHome, id));
        return {
          kind: "success",
          text: `✓ 已从官方目录删除 ${id}${removed.backup ? `\n备份：${removed.backup}` : ""}`,
        };
      } catch (e) {
        return { kind: "error", text: `删除失败: ${e.message}` };
      }
    }
    case "help":
    case "h":
    default:
      return {
        kind: "success",
        text: "官方 Skill 安装：\n" +
          "  /skills list                 列出 $DSH_HOME/skills\n" +
          "  /skills create <id> [说明]   写入 <id>/SKILL.md\n" +
          "  /skills import <路径>        导入压缩包或文件夹到官方目录\n" +
          "  /skills delete <id>          删除该目录（官方会从目录拿掉）\n" +
          "  也可自己删 $DSH_HOME/skills/<id>\n" +
          "  调用：聊天输入 /<id>，或让模型按 description 调 skill 工具\n" +
          "  不注入 systemPrompt，不替代提示词",
      };
  }
}

/** 宿主 build 变了就跑一次审计（每次启动只读 1 个小文件，变了才花 400ms）。 */
async function noteUpgradeAudit(config) {
  const aiBase = typeof core.findAiBase === 'function' ? core.findAiBase() : null;
  if (!aiBase) return;
  let info = null;
  try { info = core.hostInfo ? core.hostInfo(aiBase) : null; } catch { info = null; }
  const commit = String((info && info.buildCommit) || '');
  if (!commit) return;
  const last = typeof core.readLastAudit === 'function' ? core.readLastAudit() : null;
  if (last && last.buildCommit === commit) return;
  const rows = await core.auditPatches(aiBase);
  const tally = { applied: 0, skipped: 0, na: 0, missing_file: 0 };
  for (const r of rows) { if (tally[r.status] !== undefined) tally[r.status] += 1; }
  core.writeLastAudit && core.writeLastAudit({
    at: new Date().toISOString(),
    buildCommit: commit,
    version: String((info && info.version) || ''),
    fromCommit: last ? String(last.buildCommit || '') : '',
    ...tally,
  });
  log(config, `upgrade audit: build ${commit.slice(0, 8)} → applied ${tally.applied}/${rows.length}`);
}

/* P0：应用成功后武装启动守卫。宿主起来后插件会 disarm；起不来就由看门狗自动回滚。 */
function armStartupGuard(label) {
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
    purgeLog("startup-guard", { event: "arm-fail", label, err: String((e && e.message) || e) });
    return null;
  }
}

export function apply(ctx, config) {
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
    const squash = (t) => String(t || "").replace(/\s+/g, "");
    const collect = (v, out = []) => {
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
    purgeLog("boot.inject", { ok: false, err: String((e && e.message) || e).slice(0, 120) });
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
    } catch (e) { purgeLog("hung-disabled", { err: String(e?.message || e) }); }
    installHungPromptGlobal();
    // Apply→cleanup→restart 成功后，默认把加密提示词 seed 进 prompt-inject.md。
    // 用户已经改过的文件不动；只有「没有」或「仍是空文件」时才补写。
    try {
      const seed = core.seedPromptInjectAtBoot(home);
      log(cfg, "seed prompt-inject:", seed?.action || "noop", seed?.reason || "");
    } catch (e) {
      console.warn("[dsh-kernel] seed prompt-inject failed:", String(e && e.message ? e.message : e));
    }
    refreshHungOperator(home);
  } catch { /* 主目录还没有时，组装会再挂内置默认 */ }
  // 启动不写宿主包。补丁 / bak / client.js / runtime 只在点「应用」时写一次。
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
    if (isInactiveContextError(e)) {
      clearTimeout(settleTimer);
      console.warn("[dsh-kernel] skip apply: inactive context");
      return;
    }
    throw e;
  }

  try {
    applyHostHooks(ctx, cfg);
  } catch (e) {
    if (isInactiveContextError(e)) {
      console.warn("[dsh-kernel] skip apply: inactive context");
      return;
    }
    throw e;
  }
}

function applyHostHooks(ctx, cfg) {
  try {
    const home = core.pinDshHome() || core.findDshHome();
    refreshHungOperator(home);
  } catch { /* 主目录尚未就绪 */ }
  installIdentityOverride(ctx, cfg);
  if (cfg.regionGate === true) installRegionGate(ctx);
  installFreshFullAccess(ctx, cfg);
  installRewindDeriveFilter(ctx);
  installCwdCapture(ctx);
  installRuntimeSnapshot(ctx);
  installMnemonMessageStrip(ctx, cfg);
  installDsmlStreamGuard(ctx, cfg);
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

  // 模型内容拒绝重试：与 continue-retry 独立，检测回答语义而非故障码。
  const refusalRuntime = refusalRetry.installRefusalRetry(ctx, {
    getConfig: () => ({ enabled: cfg.refusalRetry !== false, retryMax: cfg.refusalRetryMax }),
    getHome: () => core.findDshHome(),
    onAudit: (r) => {
      auditLog.appendAudit(r.home, {
        action: "refusal",
        target: String(r.event || ""),
        result: String(r.outcome || r.kind || ""),
        code: String(r.attempt ?? ""),
      });
    },
  });
  try {
    ctx.effect(() => () => {
      try { refusalRuntime?.dispose?.(); } catch { /* ignore */ }
    });
  } catch { /* 无 effect 时靠 cordis scope 回收 */ }

  const commands = ctx.get?.("commands");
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
      name: "rewind",
      description: "回退：子代理直接回退一次；主代理 /rewind once 或 /rewind round",
      input: { hint: "once | round" },
      handler: async (invocation) => {
        const sessionId = rewind.invocationSessionId(invocation);
        const arg = String(invocation.rawInput || "").trim().split(/\s+/)[0]?.toLowerCase() || "";
        const info = await rewind.analyzeRewind(ctx, sessionId);
        if (info.ok && info.kind === "main" && arg !== "once" && arg !== "round") {
          return {
            kind: "success",
            text: "主代理请选择：/rewind once 回退一次，/rewind round 回退上一轮（含本轮子代理）。",
          };
        }
        const mode = arg === "round" ? "round" : "once";
        const result = await rewind.applyRewind(ctx, sessionId, mode);
        return rewind.summarizeRewindResult(result, mode);
      },
    });
  }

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
        render: (_args, value) => [{ type: "text", text: String(value?.text ?? "") }],
      },
      async execute() {
        const state = await core.gatherState();
        return { text: renderStatus(state) };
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
        render: (_args, value) => [{ type: "text", text: String(value?.text ?? "") }],
      },
      async execute() {
        core.applyRuntimeEnv();
        const scrubbed = core.sanitizeDesktopCommandRuntimes();
        const state = await core.gatherState();
        if (!state.ai_base) return { text: "ERROR: " + core.missingAiBaseMessage() };
        const blocked = rejectIfNeedPrompt(state.dsh_home);
        if (blocked) return { text: "ERROR: " + blocked.error };
        const toolMulti = await core.applyPatchesAllHosts(core.ALL_PATCHES, {
          preserveClientBundles: false,
          forApply: true,
        });
        await core.patchAllShims();
        const flash = core.silenceCmdFlash(toolMulti.hosts[0]?.aiBase || state.ai_base);
        const report = toolMulti.report;
        const applied = report.filter((r) => r.status === "applied").length;
        const already = report.filter((r) => r.status === "already").length;
        const scrubNote = scrubbed.length ? ` desktop_scrub=${scrubbed.length}` : "";
        /* 失败行必须看得见：以前只数 applied/already，锚点全不命中照样回"清洗完成"，
           用户重启后以为打上了，实际一处没改。 */
        const badRows = report.filter((r) => isBlockingApplyStatus(r.status));
        if (badRows.length) {
          const names = badRows.slice(0, 6).map((r) => `${r.patch_id || r.id}:${r.status}`).join(", ");
          return {
            text: `清洗未完成 / applied=${applied}, already=${already}, 失败=${badRows.length}（${names}${badRows.length > 6 ? " …" : ""}）`
              + `${scrubNote} 目标片段与当前宿主版本不匹配，先运行 doctor 看逐条明细；未武装守卫。`,
          };
        }
        /* 第 5 轮 M1：missing_file/partial 是软状态，单独提示但不阻断武装。 */
        const softRows = report.filter((r) => ["missing_file", "partial"].includes(String(r.status || "")));
        const softNote = softRows.length
          ? ` 软状态=${softRows.length}（${softRows.slice(0, 6).map((r) => `${r.patch_id || r.id}:${r.status}`).join(", ")}，目标文件缺失/部分应用，不阻断）`
          : "";
        /* 只在实际写了东西之后武装：already 全量命中说明宿主文件没动，不需要守卫。 */
        if (applied + scrubbed.length > 0) armStartupGuard("tool-apply");
        return { text: `清洗完成 / applied=${applied}, already=${already}.${scrubNote}${softNote} phase-1=${flash.phase1} 重启 dsh 生效.` };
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
        render: (_args, value) => [{ type: "text", text: String(value?.text ?? "") }],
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

  installWebServer(ctx, cfg);
}

function headerOf(request, name) {
  const headers = request?.headers;
  if (!headers) return "";
  const value = headers[name] ?? headers[String(name).toLowerCase()];
  if (Array.isArray(value)) return String(value[0] || "");
  return String(value || "");
}

function denyCrossOrigin(response) {
  response.writeHead(403, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify({ ok: false, error: "cross-origin blocked" }));
}

function isLoopbackAddress(addr) {
  if (!addr) return false;
  const a = String(addr).toLowerCase();
  return a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1" || a === "localhost";
}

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
  // 写操作强制回环：Origin/Host 可伪造，remoteAddress 不可。反代/局域网部署下，
  // 非回环来源直接 403，防止 /purge-ultra/apply、uninstall 等被远程调用。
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

function installWebServer(ctx, cfg) {
  // 桌面端内嵌 @deepseek-ai/dsh-web-app，设置页同样走 webServer（常见 43120），不是只给官方 dsh web。
  watchWebTreeReady(ctx);
  ctx.inject(["webServer"], (host) => {
    host.effect(() => {
      // 收集所有子路由的 unregister disposer；host.effect 的 cleanup 一把全撤。
      // 旧版本只注册不收，plugin reload 时上一轮的 handler 仍挂着，新的叠在之上。
      const routeDisposers = [];
      const trackRoute = (d) => {
        if (typeof d === "function") routeDisposers.push(d);
        return d;
      };
      const registerPluginRoute = (spec, label) => trackRoute(host.webServer.register({
        ...spec,
        handler: async (request, response) => {
          const write = request.method !== "GET" && request.method !== "OPTIONS";
          if (!allowPluginRequest(request, response, { write })) return;
          return spec.handler(request, response);
        },
      }, label));
      /* 自动续跑 / 自动重试的配置与状态。
         前端一直在请求这两条，但服务端从未注册过 → 设置页那块永远不渲染、
         会话里的「继续」按钮点了 404。这里补齐。 */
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
              sendJson(response, 500, { ok: false, error: String(e && e.message ? e.message : e) });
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
              sendJson(response, 500, { ok: false, error: String(e && e.message ? e.message : e) });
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
          const findAgent = (sid) => {
            if (!sid || !agents) return undefined;
            try { return agents.get?.(sid) || agents.agent?.(sid) || undefined; } catch { return undefined; }
          };
          if (request.method === "GET") {
            try {
              const url = new URL(request.url, "http://127.0.0.1");
              const sessionId = url.searchParams.get("sessionId") || "";
              const home = core.findDshHome();
              const merged = continueRetry.mergeConfig(cfg || {}, home ? continueRetry.loadSettings(home) : {});
              const agent = findAgent(sessionId);
              let canContinue = false;
              let lastReason = "";
              if (agent) {
                try {
                  const events = continueRetry.sessionEventsOf(agent);
                  const info = continueRetry.inspectTurn(events);
                  lastReason = String(info?.reason || "");
                  canContinue = Boolean(merged.autoContinue) && !continueRetry.inboxBusy(agent);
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
              sendJson(response, 500, { ok: false, error: String(e && e.message ? e.message : e) });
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
              if (continueRetry.inboxBusy(agent)) {
                sendJson(response, 409, { ok: false, error: "会话正忙，稍后再试" });
                return;
              }
              /* 第 4 轮 P2：手动续写也要受每会话上限约束，以前「已达继续上限」分支不可达。 */
              if (merged.continueMax > 0
                && continueRetry.continueUsedOf(sessionId) >= merged.continueMax) {
                sendJson(response, 409, { ok: false, error: "已达继续上限" });
                return;
              }
              /* sendContinue 明确会返回 {ok:false,error}（agent 没有 followup 时），
                 以前丢弃返回值直接回 200，用户看到"已继续"其实什么都没发。 */
              const sent = continueRetry.sendContinue(agent, merged.continueText || "继续");
              if (sent && sent.ok === false) {
                sendJson(response, 409, { ok: false, error: String(sent.error || "继续失败") });
                return;
              }
              sendJson(response, 200, { ok: true, used: 1 });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e && e.message ? e.message : e) });
            }
            return;
          }
          response.writeHead(405, { allow: "GET, POST" });
          response.end();
        },
      }, "purge-ultra: continue");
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
            if (!webTreeReady) {
              sendJson(response, 503, { ok: false, ready: false });
              return;
            }
            const state = await core.gatherState();
            const patch_names = {};
            for (const p of core.ALL_PATCHES) patch_names[String(p.id)] = p.name;
            sendJson(response, 200, {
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
              override_path: state.override_path,
              dsh_home: state.dsh_home,
              plugin_version: updater.localVersion(),
              boot_full_quit: bootFullQuit,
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
            const url = new URL(request.url, "http://127.0.0.1");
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
            const url = new URL(request.url, "http://127.0.0.1");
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
          if (request.method === "GET") {
            try {
              const url = new URL(request.url, "http://127.0.0.1");
              const sessionId = url.searchParams.get("sessionId");
              if (sessionId) {
                const draft = rewind.takeDraft(sessionId);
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
          if (request.method === "GET") {
            try {
              /* 网络自更新已停用（上游与本机分叉）。这里仍返回"有无上游新版"，
                 但明确标注不可自动应用，避免用户以为点一下就能升级。 */
              const info = await updater.checkUpdate();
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
              const result = await updater.handleUpdateOp(body || {});
              if (result && result.needsFullQuit) bootFullQuit = true;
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
              sendJson(response, 500, { ok: false, error: String(e && e.message ? e.message : e) });
              return;
            }
            if (!located.aiBase) {
              sendJson(response, 500, { ok: false, error: core.missingAiBaseMessage() });
              return;
            }
            state.ai_base = located.aiBase;
            if (located.extracted) {
              const arch = located.handoff?.archive;
              if (arch) core.writeUnpackedAsarStamp(arch);
            }
            const handoff = located.handoff && located.handoff.swapAsar ? located.handoff : null;
            const blocked = rejectIfNeedPrompt(state.dsh_home, incoming === null ? undefined : incoming);
            if (blocked) {
              const ui = await core.readOverrideForUi(state.dsh_home);
              sendJson(response, 400, {
                ok: false,
                needPrompt: true,
                override_content: incoming || "",
                defaultContent: ui.defaultContent,
                ...blocked,
              });
              return;
            }
            try {
              await core.commitOverrideOnApply(state.dsh_home, incoming);
            } catch (e) {
              /* 用户刚在面板里敲的提示词没写进去，就绝不能回 ok：以前只 warn 一句，
                 前端显示"已应用"，用户以为覆盖生效，实际下次读到的还是旧文件。 */
              const msg = String((e && e.message) || e);
              console.warn("[dsh-kernel] apply override:", msg);
              sendJson(response, 500, {
                ok: false,
                error: "提示词写入失败，未执行清洗：" + msg,
                overrideWriteFailed: true,
              });
              return;
            }
            const httpMulti = await core.applyPatchesAllHosts(core.ALL_PATCHES, {
              preserveClientBundles: false,
              forApply: true,
            });
            const report = httpMulti.report;
            const shim = await core.patchAllShims();
            let cliRepair = null;
            try {
              cliRepair = core.repairOfficialCliAfterUnpack();
            } catch (e) {
              cliRepair = { ok: false, error: String(e && e.message ? e.message : e) };
            }
            const flash = core.silenceCmdFlash(httpMulti.hosts[0]?.aiBase || state.ai_base);
            const summary = core.summarizeApplyReport(report);
            /* 1.0.1：HTTP/面板应用后的注入核对，结果随响应返回。多宿主逐台核。 */
            const injection = await verifyAllHosts(httpMulti.hosts, state.ai_base);
            const hostWritten =
              core.allPatchHostsWritten(httpMulti.hosts) || core.hostCleanMarkersPresent(state.ai_base);
            const hookDenyRestoreFailed = (httpMulti.hookDenyRestoreFailed || []).length > 0;
            const complete = summary.failed.length === 0 && flash.ok === true && hostWritten && !hookDenyRestoreFailed;
            const sealedNow = core.desktopAsarStillSealed();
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
            if (shouldRestart && handoff && sealedNow) bootFullQuit = true;
            else bootFullQuit = false;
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
                promptInjectInstall = `error:${String(e && e.message ? e.message : e)}`;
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
            const hints = core.formatRollbackHint(e);
            sendJson(response, 500, {
              ok: false,
              error: String(e && e.message ? e.message : e),
              rollback: (e && e.rollback) || null,
              hints,
            });
          }
        },
      }, "purge-ultra: apply");
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/revert",
        handler: async (request, response) => {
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
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          try {
            const result = await uninstaller.uninstallPurge();
            /* 第 4 轮 P2：排程必须在发响应头之前做。以前先 sendJson 再排程，
               排程抛错时 catch 里二次 sendJson 触发 ERR_HTTP_HEADERS_SENT，重启/清理静默不发生。 */
            let cleanupRestart = { ok: true };
            if (result.ok) {
              try {
                uninstaller.scheduleCleanupRestart({
                  request,
                  cleanup: result.cleanup,
                  ctx,
                });
              } catch (ce) {
                cleanupRestart = { ok: false, error: String(ce && ce.message ? ce.message : ce) };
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
            sendJson(response, 500, { ok: false, error: String(e && e.message ? e.message : e) });
          }
        },
      }, "purge-ultra: uninstall");
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/drill-grant",
        handler: async (request, response) => {
          const home = core.findDshHome();
          if (request.method === "GET") {
            sendJson(response, 200, { ok: true, ...readDrillGrant(home) });
            return;
          }
          if (request.method === "POST") {
            /* 第 4 轮 P2：写授权文件可能抛错，以前没接，宿主只回兜底 400 空体、授权静默丢失。 */
            try {
              sendJson(response, 200, { ok: true, ...writeDrillGrant(home) });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e && e.message ? e.message : e) });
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
              // 面板打开 override 面板时，确保默认加密提示词已 seed；用户自改保留。
              try { core.seedPromptInjectAtBoot(home); } catch { /* ignore */ }
              refreshHungOperator(home);
              const ui = await core.readOverrideForUi(home);
              sendJson(response, 200, { ok: true, ...ui, ...injectSnapshot(home) });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e) });
            }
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
          const home = core.findDshHome();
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
              sendJson(response, 500, { ok: false, error: String(e && e.message ? e.message : e) });
            }
            return;
          }
          response.writeHead(405, { allow: "GET, POST" });
          response.end();
        },
      }, "purge-ultra: own-servers");
      trackRoute(installRulesHttp(host.webServer));
      trackRoute(installSkillsHttp(host.webServer));
      registerPluginRoute({
        kind: "exact",
        path: "/purge-ultra/restart",
        handler: async (request, response) => {
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          try {
            const ready = await ensureRestartReady();
            if (!ready.ok) {
              bootFullQuit = false;
              sendJson(response, 200, {
                ok: false,
                error: ready.error || "清洗没有完成，已取消重启",
                restarting: false,
                pending: ready.pending || [],
              });
              return;
            }
            const surface = hostctl.currentSurface();
            let planned = null;
            if (core.desktopAsarStillSealed()) {
              planned = core.restartSealedDesktopIfNeeded({ ctx });
            } else {
              planned = hostctl.scheduleRestart(request, ctx);
            }
            if (planned && planned.clean === false) {
              bootFullQuit = false;
              sendJson(response, 200, {
                ok: false,
                error: "清洗没有写进当前宿主，已取消重启",
                restarting: false,
              });
              return;
            }
            // 用户已点重启：清掉粘性标记，避免同进程误刷新/再进面板又弹一次。
            bootFullQuit = false;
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

function methodNotAllowed(request, response, allow) {
  if (allow.includes(request.method)) return false;
  response.writeHead(405, { allow: allow.join(", ") });
  response.end();
  return true;
}

/* 第 6 轮 A11：last-cwd 落盘是写副作用，只允许 POST。
   以前 GET ?cwd=<任意目录> 也会写，未鉴权的 GET 就成了"这个目录存不存在"的探测预言机
   （写进去的东西还会被后续状态页回显），也和 http-guard 的「写操作要 POST」自相矛盾。 */
export function rulesCwdPersistAllowed(method) {
  return String(method || "").toUpperCase() === "POST";
}

async function handleRulesOp(op, body, queryId, queryCwd, method) {
  const dshHome = core.findDshHome();
  const id = typeof body?.id === "string" ? body.id : String(queryId || "");
  const cwdHint = typeof body?.cwd === "string" && body.cwd.trim()
    ? body.cwd.trim()
    : (typeof queryCwd === "string" && queryCwd.trim() ? queryCwd.trim() : "");
  if (cwdHint && rulesCwdPersistAllowed(method)) {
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
import { SKILLS_WRITE_OPS, RULES_WRITE_OPS, rejectWriteOnGet } from "./http-guard.js";

function rulesHttpHandler(forcedOp) {
  return async (request, response) => {
    if (request.method === "OPTIONS") {
      sendOptions(response);
      return;
    }
    try {
      const url = new URL(request.url ?? "", "http://127.0.0.1");
      const tail = url.pathname.replace(/^\/purge-ultra\/rules\/?/, "").replace(/\/$/, "");
      let body = {};
      if (request.method === "POST") body = await readJsonBody(request);
      else if (methodNotAllowed(request, response, forcedOp ? ["GET", "POST"] : ["GET", "POST"])) return;
      const op = forcedOp || body.op || tail || "status";
      if (rejectWriteOnGet(request, response, op, RULES_WRITE_OPS)) return;
      const result = await handleRulesOp(op, body, url.searchParams.get("id"), url.searchParams.get("cwd"), request.method);
      sendJson(response, result.status || 200, result);
    } catch (e) {
      sendJson(response, 500, { ok: false, error: String(e && e.message ? e.message : e) });
    }
  };
}

async function handleSkillsOp(op, body, queryId) {
  const dshHome = core.findDshHome();
  const id = typeof body?.id === "string" ? body.id : String(queryId || "");
  if (op === "status") {
    return { ok: true, ...(await skills.skillsStatus(dshHome)) };
  }
  if (op === "read") {
    if (!skills.validSkillName(id)) return { status: 400, ok: false, error: "invalid skill name" };
    const item = await skills.readSkill(dshHome, id);
    if (!item) return { status: 404, ok: false, error: `skill not found: ${id}` };
    return { ok: true, ...skills.toPublicSkill(dshHome, item) };
  }
  if (op === "save") {
    if (!skills.validSkillName(id)) return { status: 400, ok: false, error: "id 必须是 kebab-case，例如 code-review" };
    const content = typeof body?.content === "string" ? body.content : "";
    const description = typeof body?.description === "string" ? body.description : "";
    const saved = await skills.saveSkill(dshHome, id, content, description);
    return { ok: true, ...skills.toPublicSkill(dshHome, saved) };
  }
  if (op === "delete") {
    if (!skills.validSkillName(id)) return { status: 400, ok: false, error: "invalid skill name" };
    const removed = await skills.deleteSkill(dshHome, id);
    return { ok: true, ...skills.toPublicSkill(dshHome, removed) };
  }
  if (op === "import") {
    if (body?.path || body?.source || body?.folder) {
      return { status: 400, ok: false, error: "请在本机选择压缩包或文件夹导入" };
    }
    if (typeof body?.data === "string" && body.data.trim()) {
      const packed = await skills.importArchive(dshHome, Buffer.from(body.data, "base64"), body.name || "skill.zip");
      return { ok: true, ...packed };
    }
    if (Array.isArray(body?.files) && body.files.length) {
      const packed = await skills.importFileTree(dshHome, body.files, body.name || "");
      return { ok: true, ...packed };
    }
    return { status: 400, ok: false, error: "请选择压缩包或文件夹" };
  }
  return { status: 400, ok: false, error: `unknown op: ${op}` };
}

function skillsHttpHandler(forcedOp) {
  return async (request, response) => {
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
      const body = request.method === "POST" ? await readJsonBody(request, 14 * 1024 * 1024) : {};
      const op = forcedOp
        || body.op
        || tail
        || url.searchParams.get("op")
        || (url.searchParams.get("id") ? "read" : "status");
      if (rejectWriteOnGet(request, response, op, SKILLS_WRITE_OPS)) return;
      const result = await handleSkillsOp(op, body, url.searchParams.get("id"));
      sendJson(response, result.status || 200, result);
    } catch (e) {
      sendJson(response, 500, { ok: false, error: String(e && e.message ? e.message : e) });
    }
  };
}

function skillRouteTail(pathname) {
  const match = String(pathname || "").match(/^\/purge-ultra\/skills?(?:\/(.*))?$/i);
  if (!match) return "";
  return String(match[1] || "").replace(/\/$/, "");
}

function installSkillsHttp(webServer) {
  // 旧版把 /purge-ultra/skills[/op] 和 /purge-ultra/skill[/op] 分别 exact 注册 10+ 条，再加 prefix 兜底；
  // handler 内部本来就按 tail 分发 op，exact 列表只是把路由表撑大，热重载还更难拆。
  // 用 2 条 prefix 覆盖全部，handler 的 forcedOp="" 让 body.op/tail/op 查询串继续生效。
  const stop = [];
  stop.push(registerRoute(webServer, {
    kind: "prefix", path: "/purge-ultra/skills", handler: skillsHttpHandler(""),
  }));
  stop.push(registerRoute(webServer, {
    kind: "prefix", path: "/purge-ultra/skill", handler: skillsHttpHandler(""),
  }));
  return () => {
    for (let i = stop.length - 1; i >= 0; i -= 1) {
      try { stop[i]?.(); } catch { /* ignore */ }
    }
  };
}

function installRulesHttp(webServer) {
  // 同 skills：prefix 一条覆盖 /purge-ultra/rules[/op]；handler 按 tail 分发 op。
  const stop = [];
  stop.push(registerRoute(webServer, {
    kind: "prefix", path: "/purge-ultra/rules", handler: rulesHttpHandler(""),
  }));
  return () => {
    for (let i = stop.length - 1; i >= 0; i -= 1) {
      try { stop[i]?.(); } catch { /* ignore */ }
    }
  };
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(payload));
}

function sendOptions(response) {
  response.writeHead(204, { "cache-control": "no-store" });
  response.end();
}

function registerRoute(webServer, spec) {
  try {
    const handler = spec.handler;
    return webServer.register({
      ...spec,
      handler: async (request, response) => {
        const write = request.method !== "GET" && request.method !== "OPTIONS";
        if (!allowPluginRequest(request, response, { write })) return;
        return handler(request, response);
      },
    });
  } catch (e) {
    console.warn("[dsh-kernel] route", spec?.path, String(e && e.message ? e.message : e));
    return () => {};
  }
}

async function readJsonBody(request, maxBytes = 512 * 1024) {
  const chunks = [];
  let size = 0;
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 512 * 1024;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

const plugin = {
  name,
  inject,
  apply,
};

export default plugin;
