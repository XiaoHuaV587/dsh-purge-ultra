import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

/** @typedef {{autoRetry: boolean, retryMax: number, autoContinue: boolean, continueMax: number, continueText: string}} RetryConfig */
/** @typedef {{kind?: string, reason?: unknown, error?: {code?: unknown}, failure?: {code?: unknown}, code?: unknown}} FailureReason */
/** @typedef {{type?: string, seq?: number, data?: {reason?: FailureReason, turn?: number, source?: {kind?: string}}}} TurnEvent */
/** @typedef {{retry: number, continue: number, lastContinueSeq: number, lastRetryKey: string, failStreak?: number, takeWindowStart?: number, failedSeqs?: Set<number>}} TrackerSlot */
/** @typedef {{takeRetry: (sessionId: unknown, key: string, max: number) => boolean, takeContinue: (sessionId: unknown, seq: number, max: number, maxFailStreak?: number) => boolean, refundContinue: (sessionId: unknown, seq: number) => void, reset: (sessionId: unknown) => void, usedContinueOf: (sessionId: unknown) => number, resetIfCompleted: (sessionId: unknown, reason: FailureReason | null | undefined) => void}} ContinueTracker */
/** @typedef {{id?: string | number, status?: string, session?: {id?: string | number, snapshotEvents?: () => TurnEvent[], events?: TurnEvent[]}, inbox?: {hasPending?: boolean | (() => boolean), nextTurn?: unknown[], nextStep?: unknown[]}, followup?: (message: Record<string, unknown>) => unknown}} RetryAgent */
/** @typedef {{on?: (event: string, handler: (...args: never[]) => unknown, options?: {global?: boolean}) => unknown}} RetryContext */
/** @typedef {{config?: unknown, getConfig?: () => RetryConfig, tracker?: ContinueTracker, setTimeout?: typeof setTimeout, clearTimeout?: typeof clearTimeout}} RetryOptions */
/** @typedef {{id: string, role: string, content: Array<{type: string, text: string}>, source: {kind: string, form: string, summary: string}}} ContinueMessage */
/** @typedef {{agent?: RetryAgent, turn?: number, step?: number, failure?: {code?: unknown}, signal?: {aborted?: boolean}}} RequestErrorPayload */
/** @typedef {{agent?: RetryAgent, status?: string}} AgentStatusPayload */

export const DEFAULT_CONTINUE_RETRY = Object.freeze({
  autoRetry: true,
  retryMax: 3,
  // [dsh-kernel] 二轮立刻发被拒根因之一:idle 后 280ms 自动续跑与用户 submit 竞态。
  // 关自动续跑,只保留 autoRetry(request-error 自动重试)。
  autoContinue: false,
  continueMax: 3,
  continueText: "继续",
});

const PERMANENT_CODES = new Set([
  "AUTH",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "INVALID",
  "INVALID_REQUEST",
  "QUOTA",
  "ACCOUNT_QUOTA",
  "BILLING",
  "MODEL_NOT_FOUND",
  "CONTEXT_OVERFLOW",
  "CONTEXT_LENGTH",
  "CONTEXT_WINDOW_EXCEEDED",
  "NO_ADAPTER",
  "MISSING_CREDENTIAL",
  "INVALID_CREDENTIAL",
]);

/** Official already retried these; a new "继续" turn cannot clear them. */
const NO_CONTINUE_CODES = new Set([
  ...PERMANENT_CODES,
  "RATE_LIMIT",
  "TRANSPORT",
]);

const ABNORMAL_KINDS = new Set(["error", "aborted", "interrupted", "max-tokens"]);

/* P1 全局续写预算（1.0.1）：
   单会话有 continueMax 还不够——"每个会话各续 3 次"在上百个会话里等于没有上限，
   一次 429 风暴就能把续写预算吃光并刷出成片的自动"继续"。
   这里再加一道按小时的时间窗闸门；可用 PURGE_ULTRA_CONTINUE_MAX_HOUR 覆盖。 */
const GLOBAL_CONTINUE_WINDOW_MS = 3600000;
const GLOBAL_CONTINUE_MAX = (() => {
  const n = Number(process.env.PURGE_ULTRA_CONTINUE_MAX_HOUR);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 12;
})();
/** @type {{windowStart: number, count: number}} */
const globalContinue = { windowStart: 0, count: 0 };

/** @returns {boolean} */
function takeGlobalContinue() {
  const now = Date.now();
  if (now - globalContinue.windowStart >= GLOBAL_CONTINUE_WINDOW_MS) {
    globalContinue.windowStart = now;
    globalContinue.count = 0;
  }
  if (globalContinue.count >= GLOBAL_CONTINUE_MAX) return false;
  globalContinue.count += 1;
  return true;
}

export function globalContinueStats() {
  return {
    windowStart: globalContinue.windowStart,
    count: globalContinue.count,
    max: GLOBAL_CONTINUE_MAX,
    windowMs: GLOBAL_CONTINUE_WINDOW_MS,
  };
}

/** @param {unknown} value @param {number} [fallback] @returns {number} */
export function clampCount(value, fallback = 3) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(20, Math.trunc(n)));
}

/** @param {unknown} [raw] @returns {RetryConfig} */
export function normalizeConfig(raw = {}) {
  const src = /** @type {Record<string, unknown>} */ (raw && typeof raw === "object" ? raw : {});
  const retryMax = clampCount(src.retryMax, DEFAULT_CONTINUE_RETRY.retryMax);
  const continueMax = clampCount(src.continueMax, DEFAULT_CONTINUE_RETRY.continueMax);
  const text = typeof src.continueText === "string" ? src.continueText.trim() : "";
  /* 缺省必须回落到 DEFAULT，不能"没写就等于开"：
     原实现 autoContinue 缺省即 true，与常量里的 false 相反；
     一旦有人走 normalizeConfig(options.config) 这条分支，默认关掉的自动续写会被悄悄打开，
     二轮"idle 280ms 自动续跑与用户 submit 竞态"的老问题就会复发。 */
  const autoRetryOn = src.autoRetry === undefined ? DEFAULT_CONTINUE_RETRY.autoRetry : src.autoRetry !== false;
  const autoContinueOn = src.autoContinue === undefined ? DEFAULT_CONTINUE_RETRY.autoContinue : src.autoContinue !== false;
  return {
    autoRetry: autoRetryOn && retryMax > 0,
    retryMax,
    autoContinue: autoContinueOn && continueMax > 0,
    continueMax,
    continueText: text || DEFAULT_CONTINUE_RETRY.continueText,
  };
}

/** @param {unknown} dshHome @returns {string} */
export function settingsPath(dshHome) {
  const home = String(dshHome || "");
  return path.join(home, "purge-ultra", "continue-retry.json");
}

/** @param {unknown} dshHome @returns {Record<string, unknown>} */
export function loadSettings(dshHome) {
  const fp = settingsPath(dshHome);
  try {
    if (!fs.existsSync(fp)) return {};
    const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** @param {unknown} pluginCfg @param {unknown} saved @returns {RetryConfig} */
export function mergeConfig(pluginCfg, saved) {
  return normalizeConfig({ ...DEFAULT_CONTINUE_RETRY, .../** @type {Record<string, unknown>} */ (/** @type {unknown} */ (pluginCfg)), .../** @type {Record<string, unknown>} */ (/** @type {unknown} */ (saved)) });
}

/** @param {unknown} events @returns {TurnEvent | null} */
export function lastTurnEnd(events) {
  const list = Array.isArray(events) ? /** @type {TurnEvent[]} */ (events) : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const event = list[i];
    if (event?.type === "turn/end") return event;
  }
  return null;
}

/** @param {unknown} reason @returns {boolean} */
export function isUserAbort(reason) {
  if (!reason || /** @type {FailureReason} */ (reason).kind !== "aborted") return false;
  const cause = /** @type {FailureReason & {kind: string}} */ (reason).reason;
  if (cause === "user" || cause === "cancel") return true;
  if (cause && typeof cause === "object") {
    return /** @type {{kind?: unknown}} */ (cause).kind === "user" || /** @type {{kind?: unknown}} */ (cause).kind === "cancel";
  }
  return false;
}

/** @param {unknown} reason @returns {boolean} */
export function isAbnormalReason(reason) {
  return Boolean(reason && ABNORMAL_KINDS.has(/** @type {string} */ (/** @type {FailureReason} */ (reason).kind)));
}

/** @param {unknown} reason @returns {string} */
export function failureCodeOf(reason) {
  const raw = /** @type {FailureReason | null | undefined} */ (reason)?.error?.code ?? /** @type {FailureReason | null | undefined} */ (reason)?.failure?.code ?? /** @type {FailureReason | null | undefined} */ (reason)?.code;
  return String(raw || "").toUpperCase();
}

/** @param {unknown} reason @returns {boolean} */
export function shouldAutoContinue(reason) {
  if (!isAbnormalReason(reason) || isUserAbort(reason)) return false;
  const code = failureCodeOf(reason);
  return !code || !NO_CONTINUE_CODES.has(code);
}

/** @param {unknown} code @returns {boolean} */
export function isPermanentFailure(code) {
  return PERMANENT_CODES.has(String(code || "").toUpperCase());
}

/** @param {{code?: unknown} | null | undefined} failure @param {{aborted?: boolean} | null | undefined} signal @returns {boolean} */
export function shouldAutoRetry(failure, signal) {
  if (signal?.aborted) return false;
  return !isPermanentFailure(failure?.code);
}

/** @param {unknown} text @returns {ContinueMessage} */
export function makeContinueMessage(text) {
  const body = String(text || DEFAULT_CONTINUE_RETRY.continueText).trim() || DEFAULT_CONTINUE_RETRY.continueText;
  return {
    id: `purge-ultra-continue-${randomUUID()}`,
    role: "user",
    content: [{ type: "text", text: body }],
    source: {
      kind: "dsh-purge-ultra",
      form: "notice",
      summary: "continue",
    },
  };
}

// cordis 没有 session/removed 事件可挂,长开进程 session 一直累积。
// 用 Map 插入顺序做 FIFO 兜底:超过 CAP 就丢最早的一批。
const TRACKER_SESSION_CAP = 200;
const TRACKER_SESSION_EVICT = 50;

/* 第 4 轮 P2：登记当前安装的 tracker，供路由查询每会话已用续写次数。 */
/** @type {ContinueTracker | null} */
let activeTracker = null;
/** @param {unknown} sessionId @returns {number} */
export function continueUsedOf(sessionId) {
  return activeTracker ? activeTracker.usedContinueOf(sessionId) : 0;
}

/** @returns {ContinueTracker} */
export function createTracker() {
  const bySession = new Map();

  /** @param {unknown} sessionId @returns {TrackerSlot | null} */
  function slot(sessionId) {
    const id = String(sessionId || "");
    if (!id) return null;
    let cur = bySession.get(id);
    if (!cur) {
      if (bySession.size >= TRACKER_SESSION_CAP) {
        let i = 0;
        for (const k of bySession.keys()) {
          if (i >= TRACKER_SESSION_EVICT) break;
          bySession.delete(k);
          i += 1;
        }
      }
      cur = { retry: 0, continue: 0, lastContinueSeq: 0, lastRetryKey: "" };
      bySession.set(id, cur);
    }
    return cur;
  }

  return {
    takeRetry(sessionId, key, max) {
      const cur = slot(sessionId);
      if (!cur || max <= 0) return false;
      if (key && cur.lastRetryKey === key) return false;
      if (cur.retry >= max) return false;
      cur.retry += 1;
      cur.lastRetryKey = key || "";
      return true;
    },
    takeContinue(sessionId, seq, max, maxFailStreak = 3) {
      const cur = slot(sessionId);
      if (!cur || max <= 0) return false;
      if (seq && cur.lastContinueSeq === seq) return false;
      if (cur.continue >= max) return false;
      if ((cur.failStreak || 0) >= maxFailStreak) return false;
      if (!takeGlobalContinue()) return false;
      cur.continue += 1;
      cur.lastContinueSeq = seq || 0;
      /* 记录 take 时的窗口起点：refund 只在同一窗口内退，跨窗时窗口已重置，
         -1 会扣掉别的会话刚拿到的额度。 */
      cur.takeWindowStart = globalContinue.windowStart;
      return true;
    },
    refundContinue(sessionId, seq) {
      const cur = slot(sessionId);
      if (!cur || cur.continue <= 0) return;
      cur.continue -= 1;
      /* 全局预算也要退：这次续写没成功，不该占掉整小时的额度。
         只退同一窗口内的：take 在窗口 A、refund 落在窗口 B 时，扣 B 的计数
         等于把别的会话刚拿到的额度退掉（预算放大）。 */
      if (globalContinue.count > 0 && globalContinue.windowStart === cur.takeWindowStart) {
        globalContinue.count -= 1;
      }
      cur.takeWindowStart = undefined;
      // 关键:不清 lastContinueSeq —— 同一 seq 的失败不再重复消耗 continue 预算
      // 关键:记录连续失败次数,达到 maxFailStreak 永久停手(Issue #85)
      cur.failStreak = (cur.failStreak || 0) + 1;
      if (seq) {
        cur.failedSeqs = cur.failedSeqs || new Set();
        // cap:长会话 failedSeqs 永不清(resetIfCompleted 只在 completed/blocked 时清),
        // 失败 seq 累积几千几万 → Set 内存涨。cap 256,超了删最老的(Set 保持 insertion order)。
        if (cur.failedSeqs.size >= 256) {
          const oldest = cur.failedSeqs.values().next().value;
          if (oldest !== undefined) cur.failedSeqs.delete(oldest);
        }
        cur.failedSeqs.add(seq);
      }
    },
    reset(sessionId) {
      const id = String(sessionId || "");
      if (id) bySession.delete(id);
    },
    /* 第 4 轮 P2：路由要如实回「该会话已续过几次」，以前外面拿不到这个计数。 */
    usedContinueOf(sessionId) {
      const cur = bySession.get(String(sessionId || ""));
      return cur ? cur.continue : 0;
    },
    resetIfCompleted(sessionId, reason) {
      if (reason?.kind === "completed" || reason?.kind === "blocked") {
        const cur = bySession.get(String(sessionId || ""));
        if (cur) { cur.failStreak = 0; cur.failedSeqs = undefined; }
        this.reset(sessionId);
      }
    },
  };
}

/** @param {RetryAgent | null | undefined} agent @returns {TurnEvent[]} */
export function sessionEventsOf(agent) {
  const session = agent?.session;
  if (!session) return [];
  try {
    if (typeof session.snapshotEvents === "function") return session.snapshotEvents() || [];
  } catch { /* ignore */ }
  try {
    if (Array.isArray(session.events)) return session.events;
  } catch { /* ignore */ }
  return [];
}

/** @param {unknown} events */
export function inspectTurn(events) {
  const end = lastTurnEnd(events);
  const reason = end?.data?.reason || null;
  return {
    seq: end?.seq || 0,
    turn: end?.data?.turn || 0,
    reason,
    abnormal: isAbnormalReason(reason),
    userAbort: isUserAbort(reason),
    auto: shouldAutoContinue(reason),
  };
}

/** @param {unknown} events @returns {boolean} */
export function hasFreshHumanTurn(events) {
  const list = Array.isArray(events) ? /** @type {TurnEvent[]} */ (events) : [];
  const end = lastTurnEnd(list);
  const after = end ? list.filter((event) => (event?.seq || 0) > /** @type {number} */ (end.seq)) : list;
  return after.some((event) => {
    if (event?.type !== "user/message") return false;
    const kind = event.data?.source?.kind;
    return kind !== "plugin" && kind !== "dsh-purge-ultra";
  });
}

/** @param {RetryAgent | null | undefined} agent @returns {boolean} */
export function inboxBusy(agent) {
  try {
    const inbox = agent?.inbox;
    if (!inbox) return false;
    /* 宿主 Inbox 的 hasPending 是 **getter 返回布尔**（dsh-agent-loop: `get hasPending()`），
       不是方法；inbox 也没有 size / length（只有 nextTurn / nextStep getter）。
       以前只认 typeof === "function"，三行探测全落空 → 恒 false，
       续跑消息会在 inbox 还压着东西时就发出去。 */
    const pending = inbox.hasPending;
    if (pending === true) return true;
    if (typeof pending === "function" && pending.call(inbox)) return true;
    const turn = inbox.nextTurn;
    if (Array.isArray(turn) && turn.length > 0) return true;
    const step = inbox.nextStep;
    if (Array.isArray(step) && step.length > 0) return true;
  } catch { /* ignore */ }
  return false;
}

/** @param {RetryAgent | null | undefined} agent @param {unknown} text */
export function sendContinue(agent, text) {
  if (!agent || typeof agent.followup !== "function") {
    return { ok: false, error: "当前会话没有可续跑的 agent" };
  }
  try {
    agent.followup(makeContinueMessage(text));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e && /** @type {{message?: unknown}} */ (e).message ? /** @type {{message?: unknown}} */ (e).message : e) };
  }
}

/** @param {RetryContext} ctx @param {RetryOptions} [options] */
export function installContinueRetry(ctx, options = {}) {
  const getConfig = typeof options.getConfig === "function" ? options.getConfig : () => normalizeConfig(options.config);
  const tracker = options.tracker || createTracker();
  activeTracker = tracker;
  /* 第 6 轮 B14：idle 事件会重复触发，以前每次 idle 都排一根 280ms 定时器，
     同一会话短时间连续 idle 就攒一堆 timer（每个都跑一遍完整判定）。
     现在按会话去重：同一会话只留一根，重复 idle 直接重排（以最新一次为准）。
     定时器可注入，便于用例验证"只排一根"。 */
  /** @type {Set<ReturnType<typeof setTimeout>>} */
  const timers = new Set();
  const setT = typeof options.setTimeout === "function" ? options.setTimeout : setTimeout;
  const clearT = typeof options.clearTimeout === "function" ? options.clearTimeout : clearTimeout;
  /** @type {Map<string | number, ReturnType<typeof setTimeout>>} */
  const pendingBySession = new Map();

  /** @param {RetryAgent | null | undefined} agent */
  function sessionIdOf(agent) {
    return agent?.id || agent?.session?.id || "";
  }

  /** 同一会话只保留一根延时判定：已有就取消重排。 */
  /** @param {string | number} sessionId @param {() => unknown} fn @param {number} ms */
  function scheduleFor(sessionId, fn, ms) {
    const prev = pendingBySession.get(sessionId);
    if (prev !== undefined) {
      clearT(prev);
      timers.delete(prev);
      pendingBySession.delete(sessionId);
    }
    const timer = setT(() => {
      timers.delete(timer);
      if (pendingBySession.get(sessionId) === timer) pendingBySession.delete(sessionId);
      fn();
    }, ms);
    timers.add(timer);
    pendingBySession.set(sessionId, timer);
    return timer;
  }

  /** @param {string} event @param {(...args: never[]) => unknown} handler @returns {(() => void) | null} */
  function listen(event, handler) {
    if (typeof ctx?.on !== "function") return null;
    try {
      return /** @type {() => void} */ (ctx.on(event, handler, { global: true }));
    } catch {
      try {
        return /** @type {() => void} */ (ctx.on(event, handler));
      } catch {
        return null;
      }
    }
  }

  /** @param {RetryAgent} agent */
  function maybeAutoContinue(agent) {
    const cfg = getConfig();
    if (!cfg.autoContinue) return;
    const id = sessionIdOf(agent);
    if (!id) return;
    if (agent.status === "running" || inboxBusy(agent)) return;
    const events = sessionEventsOf(agent);
    if (hasFreshHumanTurn(events)) return;
    const info = inspectTurn(events);
    if (!info.auto) return;
    if (!tracker.takeContinue(id, info.seq, cfg.continueMax)) return;
    const sent = sendContinue(agent, cfg.continueText);
    if (!sent.ok) {
      tracker.refundContinue(id, info.seq);
      console.warn(`[dsh-kernel] auto-continue send failed (session=${id}, seq=${info.seq}):`, sent.error);
    }
  }

  const offError = listen("agent/request-error", async (/** @type {RequestErrorPayload} */ payload, /** @type {(() => unknown) | undefined} */ next) => {
    const downstream = typeof next === "function" ? await next() : undefined;
    if (/** @type {{kind?: string} | null | undefined} */ (downstream)?.kind === "retry") return downstream;
    const cfg = getConfig();
    if (!cfg.autoRetry) return downstream;
    if (!shouldAutoRetry(payload?.failure, payload?.signal)) return downstream;
    const id = sessionIdOf(payload?.agent);
    const key = `${payload?.turn || 0}:${payload?.step || 0}:${payload?.failure?.code || ""}`;
    if (!tracker.takeRetry(id, key, cfg.retryMax)) return downstream;
    // [方案2] 标记 retry pending,让下次 system-prompt/assemble 强制塞 inject
    // (消费一次后由 shouldInjectAssembly 清掉)。user 发消息自然塞,不需要;
    // retry 不是 user 触发,messages 结构没变,必须靠这个 flag 让 assemble 吃到。
    // 按会话 key 记录：以前是全局布尔，多会话并发（web 多标签）时 A 会话置位、
    // B 会话的 assemble 先消费掉，A 的强化注入丢失、B 反而被误注入。
    const pendingMap = /** @type {Map<string | number, boolean> | boolean | undefined} */ ((/** @type {typeof globalThis & {__dshPurgeRetryPending?: Map<string | number, boolean> | boolean}} */ (globalThis)).__dshPurgeRetryPending || ((/** @type {typeof globalThis & {__dshPurgeRetryPending?: Map<string | number, boolean> | boolean}} */ (globalThis)).__dshPurgeRetryPending = new Map()));
    if (pendingMap instanceof Map) pendingMap.set(id, true);
    else (/** @type {typeof globalThis & {__dshPurgeRetryPending?: Map<string | number, boolean> | boolean}} */ (globalThis)).__dshPurgeRetryPending = true;
    return { kind: "retry" };
  });

  const offStatus = listen("agent/status", (/** @type {AgentStatusPayload} */ payload) => {
    const agent = payload?.agent;
    if (!agent) return;
    const id = sessionIdOf(agent);
    const events = sessionEventsOf(agent);
    if (payload.status === "running" && hasFreshHumanTurn(events)) tracker.reset(id);
    if (payload.status !== "idle") return;
    tracker.resetIfCompleted(id, inspectTurn(events).reason);
    scheduleFor(id, () => maybeAutoContinue(agent), 280);
  });

  return {
    dispose() {
      for (const timer of timers) clearT(timer);
      timers.clear();
      pendingBySession.clear();
      try { offError?.(); } catch { /* ignore */ }
      try { offStatus?.(); } catch { /* ignore */ }
    },
  };
}
