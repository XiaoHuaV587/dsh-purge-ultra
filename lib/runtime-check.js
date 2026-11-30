import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findDshHome, stateDir, atomicWriteSync } from "./core.js";

/* 运行层自检（P1）。
   doctor 是独立进程，拿不到运行时 ctx，所以由插件在运行时采样、快照落盘，doctor 只读快照。
   探针不主动发起工具调用，只做只读的会话权限事件分析，零副作用、可中断。 */

const SNAPSHOT_FILE = "runtime-snapshot.json";

/* 容错取服务：Cordis 对未在插件 inject 声明的服务，直接属性访问和 ctx.get 都可能抛
   "without inject"。两种取法都 try 住，取不到返回 null —— 让快照降级而不是整段失效。 */
function safeService(ctx, name) {
  try {
    const v = ctx?.get?.(name);
    if (v) return v;
  } catch { /* 未声明 inject 或服务未就绪 */ }
  try {
    const v = ctx?.[name];
    if (v) return v;
  } catch { /* 直接属性访问被 Cordis 拦 */ }
  return null;
}

function permissionService(ctx) {
  const svc = safeService(ctx, "permissionPresets");
  return svc && typeof svc.permissionState === "function" ? svc : null;
}

function sessionsOf(ctx) {
  const store = safeService(ctx, "sessions");
  try {
    if (typeof store?.all === "function") return store.all() || [];
    if (typeof store?.list === "function") return store.list() || [];
  } catch { /* sessions 读取异常 */ }
  return [];
}

function eventsOf(session) {
  try {
    if (typeof session.snapshotEvents === "function") return session.snapshotEvents() || [];
    if (Array.isArray(session.events)) return session.events;
  } catch { /* ignore */ }
  return [];
}

function sessionId(session) {
  return String(session?.id || session?.sessionId || session?.key || "").slice(-8);
}

/* 轻量读宿主版本：只认显式 DSH_BASE 下的 package.json，纯文件读取。
   绝不调用 findAiBase/hostInfo——那会递归扫描文件系统，在受限环境会挂起。读不到就留空。 */
function readHostVersion() {
  try {
    const base = String(process.env.DSH_BASE || "").trim();
    if (!base) return "";
    const fp = path.join(base, "dsh-base", "package.json");
    return String(JSON.parse(fs.readFileSync(fp, "utf8")).version || "");
  } catch { return ""; }
}

/* 只读判断会话是否出现过权限拒绝事件：这是"运行期仍在拦截"最硬的证据。 */
function sessionDenied(session) {
  for (const e of eventsOf(session)) {
    if (/permission\/(deny|reject)|(^|\/)(deny|reject)$/.test(String(e?.type || ""))) return true;
  }
  return false;
}

export function captureRuntimeSnapshot(ctx) {
  try {
    const home = findDshHome();
    if (!home || !ctx) return null;
    const svc = permissionService(ctx);
    const rows = [];
    const presetCounts = {};
    let anyDeny = false;
    for (const session of sessionsOf(ctx)) {
      let preset = null;
      try {
        const st = svc ? svc.permissionState(session) : null;
        preset = st?.preset ?? null;
      } catch { /* 该会话读不到 */ }
      const denied = sessionDenied(session);
      if (denied) anyDeny = true;
      const key = preset || "(unknown)";
      presetCounts[key] = (presetCounts[key] || 0) + 1;
      rows.push({
        sid: sessionId(session),
        preset,
        origin: String(session?.header?.origin || "main").slice(0, 16),
        denied,
      });
    }
    const pluginVersion = (() => {
      try {
        const here = path.dirname(fileURLToPath(import.meta.url));
        return String(JSON.parse(fs.readFileSync(path.join(here, "..", "package.json"), "utf8")).version || "");
      } catch { return ""; }
    })();
    const snapshot = {
      at: new Date().toISOString(),
      pluginVersion,
      hostVersion: readHostVersion(),
      sessionCount: rows.length,
      presetCounts,
      anyDeny,
      sessions: rows,
    };
    atomicWriteSync(path.join(stateDir(home), SNAPSHOT_FILE), JSON.stringify(snapshot, null, 2) + "\n");
    return snapshot;
  } catch (e) {
    /* 不再静默：旧版这里吞掉异常只返回 null，快照失效却无任何线索。
       落一行警告后仍返回 null 保持降级行为，绝不阻断主流程。 */
    try { console.warn("[purge-ultra] 运行层快照采集失败：" + String(e?.message || e)); } catch { /* ignore */ }
    return null;
  }
}

export function readRuntimeSnapshot() {
  try {
    const home = findDshHome();
    if (!home) return null;
    return JSON.parse(fs.readFileSync(path.join(stateDir(home), SNAPSHOT_FILE), "utf8"));
  } catch {
    return null;
  }
}

/* 健康判定：
   1) 出现拒绝事件 → 运行期在拦截，硬失败；
   2) 主会话（非 subagent）停在 read-only/workspace-write/空 → 自动钉全开未生效，
      这正是沙箱/审批补丁被 revert 后的典型表现；auto/custom 是用户主动选择，不报。 */
export function evaluateRuntimeLayer(snapshot) {
  if (!snapshot) {
    return { ok: false, details: ["无运行时快照：先用当前插件启动一次宿主，再跑 --doctor --deep"] };
  }
  const sessions = snapshot.sessions || [];
  const details = [];
  const denied = sessions.filter((s) => s.denied).map((s) => s.sid);
  if (snapshot.anyDeny) {
    details.push("发生权限拒绝事件（会话 " + (denied.join(" ") || "?") + "），运行期仍在拦截");
  }
  const stuck = sessions.filter((s) =>
    s.origin !== "subagent" &&
    (s.preset === "workspace-write" || s.preset === "read-only" || s.preset == null));
  if (stuck.length) {
    details.push("主会话未提升到全开（" + stuck.map((s) => `${s.sid}=${s.preset || "?"}`).join(" ") + "），自动钉权限可能失效");
  }
  const ok = details.length === 0 && sessions.length > 0;
  if (ok) details.push(`全部 ${sessions.length} 个会话放行正常，无拒绝事件`);
  return { ok, details };
}
