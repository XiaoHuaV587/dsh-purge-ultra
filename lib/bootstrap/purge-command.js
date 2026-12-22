/**
 * /purge command handlers and finalization helpers, extracted from lib/index.js.
 */
import path from "node:path";
import * as core from "../core.js";
import * as reapply from "../reapply.js";
import * as auditLog from "../audit-log.js";
import * as injectConfig from "../inject-config.js";
import * as startupGuard from "../startup-guard.js";
import * as uninstaller from "../uninstall.js";
import { renderStatus } from "./status-report.js";
import { applyShouldRestart } from "../settle-policy.js";
import * as refusalEval from "../refusal-eval.js";
import { createRefusalEvalRuntime } from "../refusal-eval.js";
import { armStartupGuard, refreshHungOperator, rejectIfNeedPrompt, scheduleApplyRestart, verifyAllHosts } from "../index.js";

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

/** @param {unknown} rawInput @param {RuntimePluginConfig} config @param {RuntimeHookContext|null} [ctx] */
export async function handlePurgeCommand(rawInput, config, ctx = null) {
  try {
    return await handlePurgeCommandInner(/** @type {string} */ (rawInput), config, ctx);
  } catch (e) {
    /* 多宿主应用失败时把回滚结果一起显示（R-07） */
    const hints = core.formatRollbackHint(/** @type {Parameters<typeof core.formatRollbackHint>[0]} */ (e));
    const base = String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e);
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
/** @param {string|null|undefined} aiBase */
export async function revertAndFinalize(aiBase) {
  /** @type {RevertFinalization} */
  const out = { reverted: [], errors: [], shim: null, doctor: null, disarmed: null, scoped: false };
  /* 显式宿主 != 已记录的宿主 → scoped，跳过 doctor/disarm 这类全局动作。 */
  try {
    const recorded = typeof core.recordedAiBase === "function" ? core.recordedAiBase() : "";
    if (aiBase && recorded) {
      out.scoped = path.normalize(aiBase).replace(/\\/g, "/").toLowerCase()
        !== path.normalize(recorded).replace(/\\/g, "/").toLowerCase();
    }
  } catch { /* 判不出来就当非 scoped，与 CLI 的失败方向一致（宁可还原 doctor） */ }

  let release = null;
  try {
    release = core.acquireApplyLock();
  } catch (e) {
    out.errors.push(["apply-lock", String((e && (/** @type {Error} */ (e)).message) || e)]);
    return out;
  }
  try {
    if (aiBase) {
      try {
        const r = await core.revertAll(aiBase, { _lockHeld: true });
        out.reverted = r.reverted || [];
        for (const [p, e] of (r.errors || [])) out.errors.push([p, e]);
      } catch (e) {
        out.errors.push(["revertAll", String((e && (/** @type {Error} */ (e)).message) || e)]);
      }
    }
    /* 第 4 轮 P2：shim 回滚以前在 scoped 判断之外，显式宿主回滚也会全局撤 shim，
       与下面「显式宿主：跳过 shim/Doctor/守卫收尾」的提示和 CLI 口径矛盾。收进 scoped 分支。 */
    if (!out.scoped) {
      try { out.shim = await core.revertAllShims(); } catch (e) {
        out.errors.push(["shim", String((e && (/** @type {Error} */ (e)).message) || e)]);
      }
      try {
        if (typeof core.restoreDoctorSupervisor === "function") {
          const back = core.restoreDoctorSupervisor();
          out.doctor = back;
          if (back && (back.reason === "partial" || back.reason === "all-rejected" || back.reason === "dest-not-writable")) {
            out.errors.push(["doctor", String(back.reason)]);
          }
        }
      } catch (e) { out.errors.push(["doctor", String((e && (/** @type {Error} */ (e)).message) || e)]); }
      try {
        const home = core.findDshHome();
        if (home) out.disarmed = startupGuard.disarm(home, "manual-revert");
      } catch (e) { out.errors.push(["disarm", String((e && (/** @type {Error} */ (e)).message) || e)]); }
    } else {
      out.shim = {};
    }
    return out;
  } finally {
    release();
  }
}

/* 把收尾结果翻成人话（三条路径共用）。 */
/** @param {RevertFinalization} r */
function finalizeNotes(r) {
  const lines = [];
  if (r.scoped) {
    lines.push("  - 显式宿主：跳过 shim/Doctor/守卫收尾，只还原这一份");
  } else {
    const d = r.doctor;
    if (d && d.reason === "ok" && (d.restored || []).length) {
      lines.push(`  ✓ DSH Doctor 自启动已还原（批次 ${d.batch}）：${/** @type {string[]} */ (d.restored).join(", ")}`);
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

/** @param {string} rawInput @param {RuntimePluginConfig} config @param {RuntimeHookContext|null} [ctx] */
async function handlePurgeCommandInner(rawInput, config, ctx = null) {
  const args = (rawInput || "").trim().split(/\s+/).filter(Boolean);
  const sub = (args[0] || "status").toLowerCase();

  switch (sub) {
    case "status":
    case "s": {
      const state = await core.gatherState();
      return { kind: "success", text: renderStatus(/** @type {StatusState} */ (state)) };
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
        return { kind: "error", text: String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e) };
      }
      if (!located.aiBase) return { kind: "error", text: core.missingAiBaseMessage() };
      state.ai_base = located.aiBase;
      if (located.extracted && /** @type {{archive?: Parameters<typeof core.writeUnpackedAsarStamp>[0]}|null|undefined} */ (/** @type {unknown} */ (located.handoff))?.archive) {
        core.writeUnpackedAsarStamp(/** @type {{archive: Parameters<typeof core.writeUnpackedAsarStamp>[0]}} */ (/** @type {unknown} */ (located.handoff)).archive);
      }
      const blocked = rejectIfNeedPrompt(state.dsh_home);
      if (blocked) return { kind: "error", text: blocked.error };
      const applyMulti = /** @type {Awaited<ReturnType<typeof core.applyPatchesWithShims>> & {shim: Record<string, unknown>}} */ (await core.applyPatchesWithShims(core.ALL_PATCHES, {
        preserveClientBundles: false,
        forApply: true,
      }));
      const report = applyMulti.report;
      const shimResult = applyMulti.shim;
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
      const injection = /** @type {VerifyResult|null} */ (await verifyAllHosts(applyMulti.hosts, state.ai_base));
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
      /* applied 只表示"检测到补丁"，不代表回滚成功：版本不一致/提前中止时
         reverted=false，同屏还会打「未回滚」错误行。不能再说"已还原回原版"。 */
      if (result.reverted === true && result.ok !== false) lines.push("已还原回原版。");
      else if (result.applied) lines.push("检测到已应用的补丁，但未回滚成功（宿主补丁仍在，见下方错误/partial）。");
      else lines.push("未检测到已应用补丁，仍会清除插件文件。");
      if (result.patches) {
        lines.push(`  还原文件 ${result.patches.reverted?.length || 0} 个`);
      }
      if (result.override?.removed) lines.push(`  已删除 ${result.override.path}`);
      /* 备份路径要在面板里也能看到：命令行列了、Web UI 没列，用户会以为数据没了（R-11） */
      for (const [label, rec] of [["人格", result.override], ["规则库", result.rules]]) {
        if (rec && /** @type {{backup?: string}} */ (/** @type {unknown} */ (rec)).backup) lines.push(`  ${label}已备份到 ${/** @type {{backup: string}} */ (/** @type {unknown} */ (rec)).backup}`);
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
        return { kind: "error", text: /** @type {typeof r & {error?: string}} */ (r).error || "打开编辑器失败" };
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
      const fmt = (/** @type {ReturnType<typeof injectConfig.loadInjectConfig>} */ cfg) =>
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
