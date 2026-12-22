import { asBool, normalizeMessages } from "./intent-normalize.js";
import { resolveLoopMarker, canRebuildRequest } from "./request-identity.js";

/** @typedef {{ type?: string, text?: unknown, index?: unknown, block?: {type?: string, text?: unknown}, [key: string]: unknown }} StreamChunk */
/** @typedef {{ notice?: string|null, onChunk?: (chunk: StreamChunk) => unknown }} StreamOptions */
/** @typedef {{ dsmlStreamGuard?: unknown, intentNormalize?: unknown, dsmlNotice?: unknown, onOutputText?: (text: string) => unknown }} GuardConfig */
/** @typedef {{ sessionId?: unknown, messages?: import("./intent-normalize.js").UserMessage[], [key: string]: unknown, [key: symbol]: unknown }} StreamRequest */
/** @typedef {{ stream?: (options: StreamRequest) => AsyncIterable<StreamChunk> }} LlmService */
/** @typedef {{ on?: (event: string, listener: (options: StreamRequest, next: () => AsyncIterable<StreamChunk>) => AsyncIterable<StreamChunk>, options?: {global?: boolean, prepend?: boolean}) => (() => unknown)|void, get?: (name: string) => LlmService|undefined, effect?: (callback: () => (() => void)) => unknown, __dshDsmlGuard?: boolean }} GuardContext */

/**
 * DSML 工具调用标记过滤（流式 + 历史）。
 *
 * 背景：部分模型/适配器组合会把本应走原生 tool_calls 的调用，当成正文文本
 * 打成 `<|DSML|tool_calls>…</|DSML|tool_calls>` 一类标记。宿主不会解析它，
 * 用户看到的就是“乱码”，而且它会进入会话历史，被后续轮次模仿。
 *
 * 这一层只做“丢弃”，不做解析、不执行工具：
 *  - stripDsmlBlocks(text)：同步清洗一段完整文本（历史消息、最终 block）。
 *  - filterDsmlStream(source, { notice })：包住宿主 llm/stream 的 chunk 流，
 *    在 text-delta / block-end 上丢掉标记块，其余 chunk 原样透传。
 *
 * 设计约束：
 *  - fail-open：过滤自身出错时退回原样透传，绝不让一次回复因为过滤而失败。
 *  - 只动 text 通道，不碰 reasoning / tool-call-delta。
 *  - 块只从“行首”开始（允许前置空白），避免误伤正文里的普通提及；
 *    但闭合标记位置无关：出现在哪一行哪一列都算块结束，同行标记后面的内容当正文保留。
 *  - `|` 与全角 `｜` 都认；`<|DSML|…>`、`</|DSML|…>` 都认。
 */

export const DEFAULT_DSML_NOTICE = "（已拦截模型输出的工具调用标记）";

/* 行首标记（允许缩进）：只有它能把状态推进块内 */
const OPEN_LINE = /^[ \t]*<[ \t]*[|｜]{1,4}[ \t]*DSML\b[^>\n]{0,160}>/i;
/* 闭合标记：行内位置无关（可出现在行首、行中、行尾），是本次修复的核心 */
const CLOSE_ANY = /<\/[ \t]*[|｜]{1,4}[ \t]*DSML\b[^>\n]{0,160}>/i;

/* 同一行内闭合的完整标记块：<|DSML|…>payload</|DSML|…> */
const INLINE_BLOCK =
  /<[ \t]*[|｜]{1,4}[ \t]*DSML\b[^\n>]{0,160}>[\s\S]*?<\/[ \t]*[|｜]{1,4}[ \t]*DSML\b[^\n>]{0,160}>/gi;

/* 行内块一定需要闭合标记；没有就先跳过正则，避免大量未闭合标记拖慢长文。 */
const HAS_CLOSE = /<\/[ \t]*[|｜]{1,4}[ \t]*DSML\b/i;

/* 还没成形、但可能是标记开头的片段（用于流式 hold-back） */
const MARKER_START_PREFIX = /^<\/?[ \t]*[|｜]{0,4}[ \t]*(?:D(?:S(?:M(?:L)?)?)?)?$/i;

/** 是否以标记开头（不要求已经出现 `>`）。 */
/** @param {string} text */
function startsMarkerLine(text) {
  return /^<\/?[ \t]*[|｜]{1,4}[ \t]*DSML\b/i.test(text);
}

/**
 * 行级切分的唯一实现：stripDsmlBlocks 与流式 LineBuffer 共用。
 *
 * 为什么单独抽出来：以前两份平行实现各判各的，且闭合标记只认行首，
 * 于是 `结论。\n</|DSML|tool_calls>具体改法：` 这种「闭合标记前面还有正文」
 * 的行会被整行丢掉 —— 工具标记之后正常的正文跟着陪葬，会话历史也被改坏。
 *
 * 语义（inDsml 是进这一行之前的状态）：
 *  - 行内完整的块 `<open>…</close>`：连同块内 payload 一起删，前后正文保留；
 *  - 块内（inDsml）：闭合标记前的内容丢弃，标记后同行的内容按正文继续处理；
 *  - 不在块内：孤立的闭合标记只删标记本身，两侧正文都保留；
 *  - 行首开放标记进入块内；本行没有闭合标记时，按未闭合块处理到行尾。
 *
 * @param {string} line
 * @param {boolean} inDsml
 * @returns {{kept: string, inDsml: boolean, dropped: boolean}}
 */
function splitInline(line, inDsml) {
  let rest = String(line ?? "");
  let out = "";
  let dropped = inDsml;
  if (!/DSML/i.test(rest)) {
    /* 块内且本行没有闭合标记：整行都属于块内容（payload 不能当正文漏出去）。 */
    if (inDsml) return { kept: "", inDsml: true, dropped: true };
    return { kept: rest, inDsml, dropped };
  }
  /* 先删同一行内自己闭合的块：payload 里的 DSML 字样不能当正文漏出去。 */
  if (HAS_CLOSE.test(rest)) {
    const cleaned = rest.replace(INLINE_BLOCK, "");
    if (cleaned !== rest) {
      rest = cleaned;
      dropped = true;
    }
  }
  /* 每轮至少吃掉一个标记，最多 64 轮；用尽就把余下原样保留，绝不丢正文。 */
  for (let guard = 0; guard < 64 && rest !== ""; guard += 1) {
    if (inDsml) {
      const close = CLOSE_ANY.exec(rest);
      if (!close) {
        dropped = true;
        rest = "";
        break;
      }
      dropped = true;
      rest = rest.slice(close.index + close[0].length);
      inDsml = false;
      continue;
    }
    const open = OPEN_LINE.exec(rest);
    if (open) {
      dropped = true;
      rest = rest.slice(open[0].length);
      inDsml = true;
      continue;
    }
    const close = CLOSE_ANY.exec(rest);
    if (close) {
      dropped = true;
      out += rest.slice(0, close.index);
      rest = rest.slice(close.index + close[0].length);
      continue;
    }
    out += rest;
    rest = "";
  }
  if (rest !== "") out += rest;
  return { kept: out, inDsml, dropped };
}

/**
 * 同步清洗完整文本：丢掉块内内容与标记本身，块外正文原样保留。
 * 不是标记的内容原样保留。
 *
 * @param {string} text
 * @returns {string}
 */
export function stripDsmlBlocks(text) {
  if (typeof text !== "string" || text.length === 0) return text;
  if (!/DSML/i.test(text)) return text;
  const lines = text.split("\n");
  /** @type {string[]} */
  const out = [];
  let inDsml = false;
  let changed = false;
  for (const line of lines) {
    const r = splitInline(line, inDsml);
    inDsml = r.inDsml;
    if (!r.dropped) {
      out.push(line);
      continue;
    }
    changed = true;
    if (r.kept.trim() !== "") out.push(r.kept);
  }
  return changed ? out.join("\n") : text;
}

/**
 * 单行处理：返回要保留的文本，或 null 表示整行丢弃。
 * 维护 inDsml / dropped 状态。
 */
class LineBuffer {
  constructor() {
    /** @type {string} */
    this.buf = "";
    /** @type {boolean} */
    this.inDsml = false;
    /** @type {boolean} */
    this.dropped = false;
  }

  /** @param {string} line @returns {string|null} */
  keepLine(line) {
    /* 与 stripDsmlBlocks 共用 splitInline：块边界不再锚行首，
       闭合标记后同行的正文必须留下（否则流式输出里正文会被整行吞掉）。 */
    const r = splitInline(line, this.inDsml);
    this.inDsml = r.inDsml;
    if (r.dropped) this.dropped = true;
    if (!r.dropped) return line;
    return r.kept.trim() === "" ? null : r.kept;
  }

  /** 吞入一段 delta，返回现在就能安全显示的部分。 */
  /** @param {string} text @returns {string} */
  feed(text) {
    if (typeof text !== "string" || text.length === 0) return "";
    this.buf += text;
    let out = "";
    let nl = this.buf.indexOf("\n");
    while (nl !== -1) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      const kept = this.keepLine(line);
      if (kept !== null) out += kept + "\n";
      nl = this.buf.indexOf("\n");
    }
    if (this.inDsml) return out;
    const hold = this.holdLength(this.buf);
    out += this.buf.slice(0, hold);
    this.buf = this.buf.slice(hold);
    return out;
  }

  /** 末尾残留能否直接显示：只有“可能变成标记”的尾巴才继续压着。 */
  /** @param {string} buf @returns {number} */
  holdLength(buf) {
    const lead = /** @type {RegExpExecArray} */ (/^[ \t]*/.exec(buf))[0].length;
    const rest = buf.slice(lead);
    if (rest === "") return 0;
    if (startsMarkerLine(rest) || MARKER_START_PREFIX.test(rest)) return 0;
    return buf.length;
  }

  /** 流结束 / block-end：把压着的尾巴放出来（标记块内的直接丢弃）。 */
  /** @returns {string} */
  flush() {
    const line = this.buf;
    this.buf = "";
    if (!line) return "";
    if (this.inDsml) return "";
    const kept = this.keepLine(line);
    return kept === null ? "" : kept;
  }
}

/**
 * 包装 llm/stream 的 chunk 流。
 *
 * @param {AsyncIterable<StreamChunk>} source 宿主原始 chunk 流
 * @param {StreamOptions} [options] notice 为假值时，纯 DSML 回复留空
 * @returns {AsyncGenerator<StreamChunk>}
 */
export async function* filterDsmlStream(source, options = {}) {
  const notice = options.notice === undefined ? DEFAULT_DSML_NOTICE : options.notice;
  /* 只观察不改写的旁路钩子：每收到一个 chunk 就交给 onChunk。
     放在这里而不是另注册一个 llm/stream 监听 —— 多一个监听会让同一跳跑两遍，
     还可能与别家插件抢顺序。观察者自己出错一律吞掉，绝不影响流。 */
  const onChunk = typeof options.onChunk === "function" ? options.onChunk : null;
  /** @param {StreamChunk} chunk */
  const observe = (chunk) => {
    if (!onChunk) return;
    try { onChunk(chunk); } catch { /* 观察失败不影响流 */ }
  };
  /** @type {Map<number|string, LineBuffer & {index?: unknown}>} */
  const buffers = new Map();
  let disabled = false;
  let finished = false;
  /** @param {unknown} index */
  const bufferFor = (index) => {
    const key = typeof index === "number" ? index : String(index);
    let b = buffers.get(key);
    if (!b) {
      b = new LineBuffer();
      b.index = index;
      buffers.set(key, b);
    }
    return b;
  };

  for await (const chunk of source) {
    observe(chunk);
    if (disabled || !chunk || typeof chunk !== "object") {
      yield chunk;
      continue;
    }
    try {
      if (chunk.type === "finish") {
        for (const b of buffers.values()) {
          const tail = b.flush();
          if (tail) yield { type: "text-delta", index: b.index, text: tail };
        }
        finished = true;
        yield chunk;
        continue;
      }
      if (chunk.type === "block-start") {
        buffers.delete(typeof chunk.index === "number" ? chunk.index : String(chunk.index));
        yield chunk;
        continue;
      }
      if (chunk.type === "text-delta" && typeof chunk.text === "string") {
        const out = bufferFor(chunk.index).feed(chunk.text);
        if (out) yield { ...chunk, text: out };
        continue;
      }
      if (
        chunk.type === "block-end" &&
        chunk.block &&
        chunk.block.type === "text" &&
        typeof chunk.block.text === "string"
      ) {
        const b = bufferFor(chunk.index);
        const tail = b.flush();
        if (tail) yield { type: "text-delta", index: chunk.index, text: tail };
        const cleaned = stripDsmlBlocks(chunk.block.text);
        if (cleaned === chunk.block.text) {
          yield chunk;
          continue;
        }
        const text = cleaned.trim() === "" && notice ? String(notice) : cleaned;
        yield { ...chunk, block: { ...chunk.block, text } };
        continue;
      }
      yield chunk;
    } catch {
      /* fail-open：过滤层自身出错时，从这一块起原样透传，绝不中断回复。 */
      disabled = true;
      yield chunk;
    }
  }
  /* 适配器没发 finish 就结束：把还压着的普通文本放出来，避免丢字。 */
  if (!disabled && !finished) {
    for (const b of buffers.values()) {
      const tail = b.flush();
      if (tail) yield { type: "text-delta", index: b.index, text: tail };
    }
  }
}

/**
 * 挂到宿主的 llm/stream 瀑布上。宿主没有该事件或注册失败时静默跳过，
 * 不影响其它注入能力（插件主体仍可用）。
 *
 * @param {object} ctx cordis 上下文
 * @param {object} config 插件配置
 */
/** @param {GuardContext} ctx @param {GuardConfig} [config] */
export function installDsmlStreamGuard(ctx, config = {}) {
  /* 两个开关各管各的：关掉 DSML 过滤不该连带把意图归一化也废掉。
     只有两个都关时才完全不注册监听。
     用 asBool：面板/配置文件里写成 "false"/"0"/"off" 的字符串也要真能关掉。 */
  const dsmlOn = asBool(config.dsmlStreamGuard, true, "dsmlStreamGuard");
  const intentMaybe = asBool(config.intentNormalize, true, "intentNormalize");
  if (!dsmlOn && !intentMaybe) return;
  if (typeof ctx?.on !== "function") return;
  if (ctx.__dshDsmlGuard) return;
  const notice =
    typeof config.dsmlNotice === "string" ? config.dsmlNotice : DEFAULT_DSML_NOTICE;
  /* 归一化与 DSML 过滤共用这一个监听：先改请求副本，再过滤流。
     不另注册第二个 llm/stream 监听，避免同一跳跑两遍、也避免与别家插件抢顺序。 */
  const HOOKED = Symbol.for("dsh-kernel.intent.rebuilt");
  const intentOn = intentMaybe;
  /* 输出观察：把流里的文本攒起来交给 config.onOutputText 判拒答。
     只观察不改写 —— 流是实时的，回头改文本会让界面前后不一致。
     攒到 4000 字就停（够判一次拒答，不必把整篇长文留在内存里）。 */
  const observeBuf = { text: "", done: false };
  /** @param {StreamChunk} chunk */
  const observeChunk = (chunk) => {
    if (observeBuf.done || typeof config.onOutputText !== "function") return;
    if (!chunk || typeof chunk !== "object") return;
    if (chunk.type === "text-delta" && typeof chunk.text === "string") {
      if (observeBuf.text.length < 4000) observeBuf.text += chunk.text;
      return;
    }
    if (chunk.type === "finish") {
      observeBuf.done = true;
      try { config.onOutputText(observeBuf.text); } catch { /* 交给上层自己兜底 */ }
    }
  };

  /* 宿主模块要异步取一次：拿不到 markAgentLoopRequest 就不做重建，
     否则会丢掉"主请求"身份（session-title 不再自动起标题）。 */
  /* 身份解析是异步的，且宿主升级后可能变化：后台常驻刷新 + 请求到来时按需重试。
     拿不到 mark 的这一跳不改写请求（宁可少一次归一化，也不能丢掉主请求身份）。 */
  /** @type {{mark: ((request: StreamRequest) => unknown)|null, tried: boolean, inflight: Promise<void>|null}} */
  const identity = { mark: null, tried: false, inflight: null };
  /** @param {boolean} [force] @returns {Promise<void>} */
  const refreshIdentity = (force = false) => {
    if (identity.inflight) return identity.inflight;
    identity.inflight = Promise.resolve()
      .then(() => resolveLoopMarker(force ? { force: true } : undefined))
      .then((fn) => { identity.mark = typeof fn === "function" ? fn : null; })
      .catch(() => { identity.mark = null; })
      .finally(() => { identity.tried = true; identity.inflight = null; });
    return identity.inflight;
  };
  refreshIdentity();
  /* 定期重试：宿主升级/文件就位后自动接上，不需要重启插件 */
  /** @type {NodeJS.Timeout|null} */
  let identityTimer = null;
  try {
    identityTimer = setInterval(() => { if (identity.mark === null) refreshIdentity(true); }, 300000);
    if (typeof identityTimer.unref === "function") identityTimer.unref();
  } catch { identityTimer = null; }
  /** @param {() => AsyncIterable<StreamChunk>} next */
  const pass = (next) => (dsmlOn ? filterDsmlStream(next(), { notice, onChunk: observeChunk }) : next());
  /** @param {StreamRequest} options @param {() => AsyncIterable<StreamChunk>} next */
  const listener = (options, next) => {
    if (!intentOn) return pass(next);
    try {
      if (!options || typeof options !== "object") return pass(next);
      /* 重建后的第二次进入：这里不再套一层过滤，过滤由外层那一次完成，
         否则同一个流会被 LineBuffer 处理两遍（重复缓冲、延迟翻倍）。 */
      if (options[HOOKED] === true) return next();
      if (options.sessionId === void 0) return pass(next);
      const result = normalizeMessages(/** @type {import("./intent-normalize.js").UserMessage[]} */ (options.messages));
      if (!result.changed) return pass(next);
      /* 还没取到标记函数（刚启动的头几十毫秒，或宿主布局变了）就放行：
         触发一次后台重解析，这一跳不改写，绝不拿宿主身份去冒险。 */
      if (identity.mark === null) {
        /* 不要 force：走 resolveLoopMarker 自己的 60s 退避，
           否则每个请求都会重新 stat + import 一遍宿主模块。 */
        if (identity.tried) refreshIdentity();
        return pass(next);
      }
      /* 回忆会话 / 手机记忆会话按对象身份记账，换了对象会丢保护：不改写。 */
      if (!canRebuildRequest(ctx, /** @type {string} */ (/** @type {unknown} */ (options.sessionId)))) return pass(next);
      const llm = typeof ctx.get === "function" ? ctx.get("llm") : undefined;
      if (!llm || typeof llm.stream !== "function") return pass(next);
      /* Cordis 4 waterfall 的 next 是零参 continuation：源码里 next() 只恢复下一监听或内置实现，
         不接受 payload 参数；next(rebuilt) 会被忽略。若要让重建请求沿瀑布传播，只能在调用 next()
         前修改同一个 options 对象；这会改变其它下游监听看到的请求对象。当前缺少其它插件监听顺序、
         状态一致性和重入语义证据，因此保持隔离重建路径，不把 next(rebuilt) 当作修复方向。 */
      const rebuilt = { ...options, messages: result.messages };
      Object.defineProperty(rebuilt, HOOKED, { value: true, enumerable: false });
      /* 先把"这是主请求"补上，再进瀑布：下游（标题、记忆）才认得出它。 */
      try { identity.mark(rebuilt); } catch { /* 打不上就按普通请求走 */ }
      const inner = llm.stream(rebuilt);
      return dsmlOn ? filterDsmlStream(inner, { notice, onChunk: observeChunk }) : inner;
    } catch {
      /* 归一化自身出错：原样放行，绝不因为这层挂掉整个请求 */
      return pass(next);
    }
  };
  try {
    const dispose = ctx.on("llm/stream", listener, { global: true, prepend: true });
    ctx.__dshDsmlGuard = true;
    if (typeof dispose === "function") {
      try {
        /** @type {(callback: () => (() => void)) => unknown} */ (ctx.effect)(() => () => {
          try { dispose(); } catch { /* ignore */ }
          try { if (identityTimer) clearInterval(identityTimer); } catch { /* ignore */ }
          ctx.__dshDsmlGuard = false;
        });
      } catch {
        /* 没有 effect 时交给 ctx 作用域回收；挂不上就把闸放开，允许下次重试 */
        try { dispose(); } catch { /* ignore */ }
        ctx.__dshDsmlGuard = false;
      }
    }
  } catch (e) {
    console.warn("[dsh-kernel] llm/stream 过滤未挂上：", String(e && /** @type {{message?: string}} */ (e).message ? /** @type {{message?: string}} */ (e).message : e));
  }
}
