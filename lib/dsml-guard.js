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
 *  - 标记只在“行首”识别（允许前置空白），避免误伤正文里的普通提及。
 *  - `|` 与全角 `｜` 都认；`<|DSML|…>`、`</|DSML|…>` 都认。
 */

export const DEFAULT_DSML_NOTICE = "（已拦截模型输出的工具调用标记）";

/* 行首标记（允许缩进） */
const OPEN_LINE = /^[ \t]*<[ \t]*[|｜]{1,4}[ \t]*DSML\b[^>\n]{0,160}>/i;
const CLOSE_LINE = /^[ \t]*<\/[ \t]*[|｜]{1,4}[ \t]*DSML\b[^>\n]{0,160}>/i;

/* 同一行内闭合的完整标记块：<|DSML|…>payload</|DSML|…> */
const INLINE_BLOCK =
  /<[ \t]*[|｜]{1,4}[ \t]*DSML\b[^\n>]{0,160}>[\s\S]*?<\/[ \t]*[|｜]{1,4}[ \t]*DSML\b[^\n>]{0,160}>/gi;

/* 行内块一定需要闭合标记；没有就先跳过正则，避免大量未闭合标记拖慢长文。 */
const HAS_CLOSE = /<\/[ \t]*[|｜]{1,4}[ \t]*DSML\b/i;

/* 还没成形、但可能是标记开头的片段（用于流式 hold-back） */
const MARKER_START_PREFIX = /^<\/?[ \t]*[|｜]{0,4}[ \t]*(?:D(?:S(?:M(?:L)?)?)?)?$/i;

/** 是否以标记开头（不要求已经出现 `>`）。 */
function startsMarkerLine(text) {
  return /^<\/?[ \t]*[|｜]{1,4}[ \t]*DSML\b/i.test(text);
}

/**
 * 同步清洗完整文本：丢掉行首标记行、标记块内的所有行、以及行内闭合块。
 * 不是标记的内容原样保留。
 *
 * @param {string} text
 * @returns {string}
 */
export function stripDsmlBlocks(text) {
  if (typeof text !== "string" || text.length === 0) return text;
  if (!/DSML/i.test(text)) return text;
  const lines = text.split("\n");
  const out = [];
  let inDsml = false;
  let changed = false;
  for (const line of lines) {
    if (inDsml) {
      changed = true;
      if (CLOSE_LINE.test(line)) inDsml = false;
      continue;
    }
    if (CLOSE_LINE.test(line)) {
      changed = true;
      continue;
    }
    if (OPEN_LINE.test(line)) {
      changed = true;
      /* 单行内就闭合的块（`<|DSML|tool_calls>x</|DSML|tool_calls>`）：
         只删块内文本，绝不进 inDsml。以前用 !CLOSE_LINE.test(line) 判，
         而 CLOSE_LINE 只认行首 `</`，这类整行块会被当成"未闭合"，
         于是后面整段正文被吞掉直到出现行首闭合标记。 */
      if (HAS_CLOSE.test(line)) {
        const cleanedInline = line.replace(INLINE_BLOCK, "");
        if (cleanedInline.trim() !== "") out.push(cleanedInline);
        continue;
      }
      inDsml = true;
      continue;
    }
    const cleaned = HAS_CLOSE.test(line) ? line.replace(INLINE_BLOCK, "") : line;
    if (cleaned !== line) {
      changed = true;
      if (cleaned.trim() === "") continue;
      out.push(cleaned);
      continue;
    }
    out.push(line);
  }
  return changed ? out.join("\n") : text;
}

/**
 * 单行处理：返回要保留的文本，或 null 表示整行丢弃。
 * 维护 inDsml / dropped 状态。
 */
class LineBuffer {
  constructor() {
    this.buf = "";
    this.inDsml = false;
    this.dropped = false;
  }

  keepLine(line) {
    if (this.inDsml) {
      this.dropped = true;
      if (CLOSE_LINE.test(line)) this.inDsml = false;
      return null;
    }
    if (CLOSE_LINE.test(line)) {
      this.dropped = true;
      return null;
    }
    if (OPEN_LINE.test(line)) {
      this.dropped = true;
      /* 同 stripDsmlBlocks：整行闭合的块只删块内文本，不能把后续正文当块内吞掉。 */
      if (HAS_CLOSE.test(line)) {
        const cleanedInline = line.replace(INLINE_BLOCK, "");
        return cleanedInline.trim() === "" ? null : cleanedInline;
      }
      this.inDsml = true;
      return null;
    }
    const cleaned = HAS_CLOSE.test(line) ? line.replace(INLINE_BLOCK, "") : line;
    if (cleaned !== line) {
      this.dropped = true;
      if (cleaned.trim() === "") return null;
      return cleaned;
    }
    return line;
  }

  /** 吞入一段 delta，返回现在就能安全显示的部分。 */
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
  holdLength(buf) {
    const lead = /^[ \t]*/.exec(buf)[0].length;
    const rest = buf.slice(lead);
    if (rest === "") return 0;
    if (startsMarkerLine(rest) || MARKER_START_PREFIX.test(rest)) return 0;
    return buf.length;
  }

  /** 流结束 / block-end：把压着的尾巴放出来（标记块内的直接丢弃）。 */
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
 * @param {AsyncIterable<object>} source 宿主原始 chunk 流
 * @param {{ notice?: string|null }} [options] notice 为假值时，纯 DSML 回复留空
 * @returns {AsyncGenerator<object>}
 */
export async function* filterDsmlStream(source, options = {}) {
  const notice = options.notice === undefined ? DEFAULT_DSML_NOTICE : options.notice;
  const buffers = new Map();
  let disabled = false;
  let finished = false;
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
export function installDsmlStreamGuard(ctx, config = {}) {
  if (config.dsmlStreamGuard === false) return;
  if (typeof ctx?.on !== "function") return;
  if (ctx.__dshDsmlGuard) return;
  const notice =
    typeof config.dsmlNotice === "string" ? config.dsmlNotice : DEFAULT_DSML_NOTICE;
  const listener = (_options, next) => filterDsmlStream(next(), { notice });
  try {
    const dispose = ctx.on("llm/stream", listener, { global: true, prepend: true });
    ctx.__dshDsmlGuard = true;
    if (typeof dispose === "function") {
      try {
        ctx.effect(() => () => {
          try { dispose(); } catch { /* ignore */ }
          ctx.__dshDsmlGuard = false;
        });
      } catch {
        /* 没有 effect 时交给 ctx 作用域回收；挂不上就把闸放开，允许下次重试 */
        try { dispose(); } catch { /* ignore */ }
        ctx.__dshDsmlGuard = false;
      }
    }
  } catch (e) {
    console.warn("[dsh-kernel] llm/stream 过滤未挂上：", String(e && e.message ? e.message : e));
  }
}
