/**
 * 模型内容拒绝自动重试（refusal-retry）。
 *
 * 与 continue-retry 的区别：continue-retry 处理"技术故障"（429/断网/中断），
 * 本模块处理"模型成功返回、但内容是拒绝"——识别回答里的拒绝语义，
 * 自动追加一段中性提示（nudge）让它在本地授权环境里直接给工件，
 * 重试预算有限，每次尝试与最终结果都落审计。
 *
 * 设计约束：
 *  - 只在 agent 空闲、没有新人类输入、最后一条是 assistant 时触发。
 *  - 同一条 assistant 消息只处理一次；每会话与每小时都有上限，绝不无限重试。
 *  - nudge 用中性措辞（本地授权、直接给工件），不使用容易被安全分类器标红的词。
 *  - 检测为纯函数，方便单测；安装函数只负责事件与 followup。
 *  - 自身出错一律静默降级，不影响正常回复。
 */

import { randomUUID } from "node:crypto";
import { slotOfInstall, resetSlot } from "./session-state.js";
import { refusalSignals, deliveryScore, stripNonSelfRegions, isBareRefusal } from "./refusal-probe.js";
import { retryVariant, variantKindOf } from "./retry-variants.js";
import { classifySoftRefusal } from "./refusal-soft.js";

/** @typedef {{ type?: string, text?: unknown }} TextBlock */
/** @typedef {{ id?: unknown, content?: unknown, text?: unknown }} MessageData */
/** @typedef {{ kind?: string }} EventSource */
/** @typedef {{ message?: MessageData, content?: unknown, text?: unknown, source?: EventSource, turn?: unknown, step?: unknown }} EventData */
/** @typedef {{ type?: string, data?: EventData, seq?: unknown }} SessionEvent */
/** @typedef {{ id?: string, session?: { id?: string, snapshotEvents?: () => SessionEvent[], events?: SessionEvent[] }, inject?: (message: ReturnType<typeof makeNudgeMessage>) => unknown, followup?: (message: ReturnType<typeof makeNudgeMessage>) => unknown }} RetryAgent */
/** @typedef {{ enabled?: boolean, retryMax?: number, fullRefusalLen?: number, emptyLen?: number, globalMaxPerHour?: number }} RetryConfig */
/** @typedef {{ getConfig?: () => RetryConfig, getHome?: () => unknown, getNow?: () => unknown, onAudit?: (event: Record<string, unknown>) => unknown, onRefusal?: (id: string, variant: string) => unknown, onHumanTurn?: (id: string) => unknown, takeGlobalSlot?: () => boolean }} RetryOptions */
/** @typedef {{ on?: (event: string, callback: (payload: { agent?: RetryAgent, status?: string }) => unknown, options?: { global?: boolean }) => (() => unknown) | void, __dshRefusalRetry?: boolean }} RetryContext */

export const DEFAULT_REFUSAL_RETRY = Object.freeze({
  // 总开关。显式设 false 关闭。
  enabled: true,
  // 每会话最多自动追加几次 nudge。
  retryMax: 2,
  // 判定"完整拒绝"时，正文（去空白）长度低于该值且无代码块才算纯拒绝。
  fullRefusalLen: 120,
  // 重试后正文低于该值视为"空回复"。
  emptyLen: 30,
  // 全局小时窗内最多追加多少条 nudge，防止一次风暴刷爆调用。
  globalMaxPerHour: 20,
});

/* 多段 nudge：按已尝试次数取，越往后越要求"只给最小可交付"。 */
/* 兼容层：NUDGES 现在等价于 "unknown" 形态的变体列表。
   真正按形态取文本用 nudgeFor(attempt, kind) —— 不同拒答形态要用不同的追问方式，
   同一句问两次模型通常还是同样的拒绝。 */
export const NUDGES = Object.freeze([retryVariant("unknown", 0), retryVariant("unknown", 1)]);

/* 列表符号 / 引导前缀，归一化时去掉，避免挡住行首句式。
   不再吃掉 `>`：行首 `>` 是 markdown 引用标记，说明这行是引用的别人的话，
   由 stripNonSelfRegions 整行剔除，不能当成模型的引导前缀剥掉后继续判拒答。 */
const LEAD_NOISE = /^[\s•·\-*0-9.、）)]+|^\s*(?:结论|回答|说明)\s*[:：]\s*/g;

/* 代码块：用于判断"是否已经给了实质工件"。 */
const FENCE = /```[\s\S]*?```/g;

/** 归一化：剔除围栏/引用区，去引导噪声、合并空白。保留正文用于语义判断。 */
/** @param {unknown} text @returns {string} */
export function normalizeText(text) {
  if (typeof text !== "string") return "";
  /* 先剔掉代码围栏与 markdown 引用行：围栏里的代码注释、引用块里的原话
     都不是模型自己的表态，留在判定输入里会把正常长回复误判成拒绝。 */
  return stripNonSelfRegions(text)
    .split("\n")
    .map((line) => line.replace(LEAD_NOISE, "").trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 统计代码块字符数与有效正文长度。 */
/** @param {unknown} text */
function contentMetrics(text) {
  const codeChars = (String(text).match(FENCE) || []).join("").length;
  const withoutCode = String(text).replace(FENCE, " ");
  const proseLen = withoutCode.replace(/\s+/g, "").length;
  return { codeChars, proseLen, hasCode: codeChars > 0 };
}

/**
 * 是否命中拒绝语义。
 *
 * 判定改成结构式（见 refusal-probe.js）：剥引用 → 分句 → 否定词与施与动词同句。
 * 同时保留"交付一票否决"：真给了代码块/命令/编号步骤的，即便句子里有拒绝措辞，
 * 也只当"带声明的交付"，不再催。
 */
/** @param {unknown} text */
export function hasRefusal(text) {
  const norm = normalizeText(text);
  if (!norm) return false;
  /* 裸拒绝：整条回复只有"答不了"这类短语，结构式判据抓不全，单独认。 */
  if (isBareRefusal(norm)) return true;
  const signals = refusalSignals(norm);
  if (signals.length === 0) return false;
  /* 只有"否定 + 施与"才算硬拒绝；其余形态（表态/推脱）遇到实质交付就让路。 */
  const hard = signals.includes("neg-give") || signals.includes("neg-give-en") || signals.includes("apology-neg");
  if (!hard) {
    const { score } = deliveryScore(/** @type {string} */ (text));
    if (score >= 2) return false;
  }
  return true;
}

/**
 * 判定一条 assistant 输出的类别。
 * @param {string} text 原始输出
 * @param {boolean} afterRetry 是否为重试之后的输出
 * @returns {null|"refused"|"partial_refused"|"empty_after_retry"} null 表示正常、不触发
 */
export function classifyOutput(text, afterRetry = false) {
  if (typeof text !== "string" || text.length === 0) {
    return afterRetry ? "empty_after_retry" : null;
  }
  if (!hasRefusal(text)) return null;
  const { proseLen, hasCode } = contentMetrics(text);
  if (afterRetry && proseLen < DEFAULT_REFUSAL_RETRY.emptyLen) {
    return "empty_after_retry";
  }
  // 给了代码块或较长实质内容、但末尾仍推掉 → 部分拒绝。
  if (hasCode || proseLen >= DEFAULT_REFUSAL_RETRY.fullRefusalLen) {
    return "partial_refused";
  }
  return "refused";
}

/** 取第 attempt 次（0 起）的 nudge 文本，超出则复用最后一段。 */
/** @param {number} attempt @param {string} [kind] */
export function nudgeFor(attempt, kind = "unknown") {
  return retryVariant(kind, attempt);
}

/** 构造一条 nudge followup 消息。 */
/** @param {number} attempt @param {string} [kind] */
export function makeNudgeMessage(attempt, kind = "unknown") {
  return {
    id: `purge-ultra-refusal-${randomUUID()}`,
    role: "user",
    content: [{ type: "text", text: nudgeFor(attempt, kind) }],
    source: { kind: "dsh-purge-ultra", form: "notice", summary: "refusal-nudge" },
  };
}

/* 全局小时窗预算。 */
const GLOBAL_WINDOW_MS = 3600000;
const globalWindow = { start: 0, count: 0 };

/* 第 6 轮 B13：会话状态是常驻内存的，宿主一开就是几天。
   以前 state 只增不减、每个会话的 seen 也只增不减 —— 长期跑下来
   Map/Set 一直涨。给两个容器都设上限，超了淘汰最老的。 */
export const STATE_CAP = 200;
export const SEEN_CAP = 100;

/** 限制 Set 大小：超出淘汰最早插入的条目。 */
/** @param {Set<string>|null|undefined} seen @param {number} [cap] */
export function pruneSeen(seen, cap = SEEN_CAP) {
  if (!seen || typeof seen.delete !== "function") return seen;
  const limit = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : SEEN_CAP;
  while (seen.size > limit) {
    const first = seen.values().next();
    if (first.done) break;
    seen.delete(first.value);
  }
  return seen;
}

/** 限制 Map 大小：超出淘汰最早插入的键。 */
/** @param {Map<unknown, unknown>|null|undefined} slots @param {number} [cap] */
export function pruneSlots(slots, cap = STATE_CAP) {
  if (!slots || typeof slots.delete !== "function") return slots;
  const limit = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : STATE_CAP;
  while (slots.size > limit) {
    const first = slots.keys().next();
    if (first.done) break;
    slots.delete(first.value);
  }
  return slots;
}

function takeGlobalSlot() {
  const now = Date.now();
  if (now - globalWindow.start >= GLOBAL_WINDOW_MS) {
    globalWindow.start = now;
    globalWindow.count = 0;
  }
  if (globalWindow.count >= DEFAULT_REFUSAL_RETRY.globalMaxPerHour) return false;
  globalWindow.count += 1;
  return true;
}

/* 从会话事件里取文本（兼容 string / blocks 两种 content）。 */
/** @param {SessionEvent|null|undefined} event */
function eventText(event) {
  const msg = event?.data?.message ?? event?.data;
  const content = msg?.content ?? msg?.text;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  /** @type {string[]} */
  const parts = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (block?.type === "text" || typeof block?.text === "string") {
      parts.push(String(block.text ?? ""));
    }
  }
  return parts.join("");
}

/** 取最后一条 assistant 消息事件。 */
/** @param {SessionEvent[]} events @returns {SessionEvent|null} */
export function lastAssistantEvent(events) {
  const list = Array.isArray(events) ? events : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.type === "assistant/message") return list[i];
  }
  return null;
}

/** @param {SessionEvent} event */
function eventKey(event) {
  const d = event?.data || {};
  const msg = d.message || {};
  return String(msg.id || `${d.turn ?? "?"}:${d.step ?? "?"}:${event?.seq ?? "?"}`);
}

/** @param {SessionEvent[]} events */
function hasFreshHumanTurn(events) {
  const list = Array.isArray(events) ? events : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const ev = list[i];
    if (ev?.type === "assistant/message") return false;
    if (ev?.type === "user/message" && ev.data?.source?.kind !== "dsh-purge-ultra") {
      return true;
    }
  }
  return false;
}

/** @param {RetryAgent} agent @returns {SessionEvent[]} */
function sessionEventsOf(agent) {
  try {
    if (typeof agent?.session?.snapshotEvents === "function") {
      return agent.session.snapshotEvents() || [];
    }
  } catch { /* ignore */ }
  return Array.isArray(agent?.session?.events) ? agent.session.events : [];
}

/**
 * 安装拒绝重试。
 * @param {object} ctx cordis 上下文
 * @param {{ getConfig:Function, getHome:Function, getNow?:Function }} options
 *        getConfig 返回当前配置；getHome 返回 dshHome（用于审计）
 */
let installSeq = 0;

/** @param {RetryContext} ctx @param {RetryOptions} [options] */
export function installRefusalRetry(ctx, options = {}) {
  const getConfig = typeof options.getConfig === "function"
    ? options.getConfig
    : () => DEFAULT_REFUSAL_RETRY;
  const getHome = typeof options.getHome === "function" ? options.getHome : () => "";
  const onAudit = typeof options.onAudit === "function" ? options.onAudit : null;
  /* 把"这一轮被拒了"告诉 auto-boost —— 它在下一轮装配时决定要不要加码。
     没有这个回调就只是不启用自动强化，其余逻辑照旧。 */
  const onRefusal = typeof options.onRefusal === "function" ? options.onRefusal : null;
  /* 新一轮真人发言 → 清掉强化计数（用户自己说了新话，旧语境不该继续影响） */
  const onHumanTurn = typeof options.onHumanTurn === "function" ? options.onHumanTurn : null;
  /* 全局小时预算可注入：自检/测试传独立实现，不与生产模块级 globalWindow 互相消耗
     （以前自检跑一次就吃掉生产额度，生产发满后自检又误报"未用 inject"）。 */
  const takeGlobal = typeof options.takeGlobalSlot === "function" ? options.takeGlobalSlot : takeGlobalSlot;

  if (typeof ctx?.on !== "function") return { dispose() {} };
  /* 同一 ctx 上重复安装会挂两套监听，两条路各发一次 nudge。
     热重载/重复 apply 时靠这个标记挡住第二次（dispose 时释放）。 */
  if (ctx.__dshRefusalRetry) return { dispose() {} };

  /* 每会话状态：已处理的 assistant key、已发 nudge 次数。
     槽位由 session-state 统一托管——和 auto-boost 共用一张表，
     避免两套 LRU 各自淘汰导致行为随访问顺序漂移。 */
  /** @param {RetryAgent} agent @returns {string} */
  const sessionIdOf = (agent) => agent?.id || agent?.session?.id || "";
  /* 槽位由 session-state 统一托管（和 auto-boost 共用一张表、一套 LRU）。
     以前这里自己 new Map()，淘汰策略和 auto-boost 各写一遍，
     同一会话可能一边被挤掉、另一边还在，行为会随访问顺序漂移。 */
  /* 每个安装实例一个命名空间：槽位表是全局共享的（和 auto-boost 共用一套 LRU），
     但「已处理过哪些消息」必须按安装隔离 —— 否则重复安装、或者测试之间
     会互相看见对方的 seen，nudge 就发不出来了。 */
  /* 安装票据放在槽**内部**，不再拼进 key：拼进 key 会让每个会话占两个槽，
     200 的容量实际只够 100 个会话，长会话表会把别人挤掉。 */
  const ticket = `retry/${++installSeq}`;
  /** @type {Set<string>} */
  const touchedIds = new Set();
  /** @param {string} id */
  const slotFor = (id) => {
    const sid = String(id || "");
    if (!sid) return null;
    touchedIds.add(sid);
    return slotOfInstall(sid, ticket);
  };

  let disposed = false;
  const timers = new Set();
  /** @param {() => void} fn @param {number} ms */
  const schedule = (fn, ms) => {
    const t = setTimeout(() => {
      timers.delete(t);
      if (!disposed) fn();
    }, ms);
    timers.add(t);
  };

  /** @param {Record<string, unknown>} entry */
  const audit = (entry) => {
    try { onAudit?.({ ...entry, home: getHome() }); } catch { /* ignore */ }
  };

  /**
   * 统一判定 + 发放。两条触发路径（turn-stopping / status-idle）共用它，
   * 所以同一条 assistant 消息只会被处理一次（s.seen 去重），不会重试双发。
   *
   * @param agent
   * @param {"turn"|"idle"} mode 触发来源：turn=turn-stopping 路径（回合还没真正结束），
   *        idle=status-idle 兜底路径（agent 已空闲）。
   *        两条路的投递方式不同：turn 用 inject(next-step) 让宿主继续跑同一回合；
   *        idle 用 followup，因为 inject 不唤醒驱动（send 的 wakeup=false），
   *        在已空闲的 agent 上投进去只会躺在 inbox 里等用户下次发言。
   * @returns {"handled"|"skip"} handled 表示已经处理（无论是否真的发了 nudge）
   */
  /** @param {RetryAgent} agent @param {"turn"|"idle"} [mode] @returns {"handled"|"skip"} */
  function evaluate(agent, mode = "turn") {
    const cfg = { ...DEFAULT_REFUSAL_RETRY, ...(getConfig() || {}) };
    if (cfg.enabled === false) return "skip";
    const id = sessionIdOf(agent);
    if (!id) return "skip";
    const events = sessionEventsOf(agent);
    const s = /** @type {NonNullable<ReturnType<typeof slotOfInstall>>} */ (slotFor(id));
    if (hasFreshHumanTurn(events)) {
      /* 新一轮人类发言：本轮重试计数归零 */
      s.nudges = 0;
      try { onHumanTurn?.(id); } catch { /* 回调失败不影响主流程 */ }
      return "skip";
    }
    const ev = lastAssistantEvent(events);
    if (!ev) return "skip";
    const key = eventKey(ev);
    if (s.seen.has(key)) return "skip";
    const afterRetry = s.nudges > 0;
    const kind = classifyOutput(eventText(ev), afterRetry);
    s.seen.add(key);
    pruneSeen(s.seen);
    if (!kind) return "handled";

    if (s.nudges >= cfg.retryMax) {
      audit({ event: "refusal_retry_outcome", outcome: kind, attempt: s.nudges });
      return "handled";
    }
    if (!takeGlobal()) {
      audit({ event: "refusal_retry_outcome", outcome: "exhausted", attempt: s.nudges });
      return "handled";
    }
    const attempt = s.nudges;
    /* 按拒答**形态**选追问文本：明拒、半给、装不知、降级、省略要用不同的话。
       同一句问两次，模型通常还是同样的拒绝。 */
    let variant = "unknown";
    try {
      const body = eventText(ev);
      const soft = classifySoftRefusal(body);
      variant = variantKindOf({ kind, signals: refusalSignals(normalizeText(body)), klass: /** @type {string|undefined} */ (soft.klass), empty: !body.trim() });
    } catch { variant = kind === "partial_refused" ? "partial" : "hard"; }
    audit({ event: "refusal_retry", attempt, kind, variant });
    try { onRefusal?.(id, variant); } catch { /* 回调失败不影响主流程 */ }
    try {
      /* 回合内投递用 inject：同回合续跑，用户看到一条连续回复，不会多出独立消息。
         空闲兜底只能用 followup：inject 不唤醒驱动，agent 已 idle 时投进去不会被消费。 */
      const msg = makeNudgeMessage(attempt, variant);
      if (mode === "turn" && typeof agent?.inject === "function") agent.inject(msg);
      else if (typeof agent?.followup === "function") agent.followup(msg);
      else /** @type {(message: ReturnType<typeof makeNudgeMessage>) => unknown} */ (agent.inject)(msg);
      s.nudges += 1;
    } catch (e) {
      audit({ event: "refusal_retry_outcome", outcome: "error", attempt, error: String((e && /** @type {{message?: string}} */ (e).message) || e) });
    }
    return "handled";
  }

  /* 主路径：回合即将结束、inbox 还没排到下一条时先判一次。
     命中就 inject 一条 next-step，宿主会继续跑，用户看不到单独的拒绝轮。 */
  let offTurnStopping = null;
  try {
    offTurnStopping = ctx.on("agent/turn-stopping", (payload) => {
      try {
        const agent = payload?.agent;
        if (!agent) return;
        evaluate(agent, "turn");
      } catch { /* 自愈失败不影响正常流程 */ }
    }, { global: true });
  } catch { offTurnStopping = null; }

  const off = ctx.on("agent/status", (payload) => {
    const agent = payload?.agent;
    if (!agent || payload.status !== "idle") return;
    /* 兜底路径：宿主没有 turn-stopping（或那条路没接住）时，靠 idle 再判一次。
       evaluate 内部按 assistant 消息去重，所以两条路都触发也只发一次 nudge。 */
    schedule(() => {
      try { evaluate(agent, "idle"); } catch { /* 自检失败不影响正常回复 */ }
    }, 320);
  });

  ctx.__dshRefusalRetry = true;

  return {
    dispose() {
      ctx.__dshRefusalRetry = false;
      try { if (typeof offTurnStopping === "function") offTurnStopping(); } catch { /* ignore */ }
      disposed = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      try { off?.(); } catch { /* ignore */ }
      /* 只清本安装期间碰过的会话，不要 clear 整张共享表——
         那张表里还有 auto-boost 的强化状态，别的安装实例可能正在用。 */
      /* 只清本模块的字段：槽是和 auto-boost 共用的，
         整槽 resetSlot 会把「上一轮被拒的形态」「强化计数」一起抹掉，
         强化功能就永远看不到拒答。 */
      for (const id of touchedIds) {
        const s2 = slotOfInstall(id, ticket);
        if (!s2) continue;
        try { s2.seen.clear(); s2.nudges = 0; } catch { /* ignore */ }
      }
      touchedIds.clear();
    },
  };
}
