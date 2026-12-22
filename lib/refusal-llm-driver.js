/**
 * 宿主模型驱动：用**宿主自己的 llm 服务**跑探针，不需要 API key。
 *
 * 为什么这条路成立：插件跑在宿主进程里，宿主本来就有模型访问权
 * （本机走的是 `dsh-llm-deepseek-account` 的账号凭据，不是 sk- 开头的 key）。
 * 插件通过 `ctx.get("llm").stream()` 直接调，和 `ctx.get("agentDefaultModel")`
 * 拿当前选中的 provider/model —— 于是评测既不花钱买 key，也不必开新会话。
 *
 * 与另外两条路的区别：
 *   - 直连 /v1/chat/completions：要 sk- key，且测的是**裸模型**（不含插件注入）
 *   - 提交到当前会话：不用 key，但会污染会话（164 条探针 = 164 轮对话）
 *   - **本驱动**：不用 key、不污染会话，且可以**显式带上插件注入的 system 提示**
 *     所以它测的正是"装了之后"—— 三者里唯一同时满足的。
 *
 * 不 import @deepseek-ai/dsh-llm：本插件的 peer 依赖只有 cordis，
 * 消息与 chunk 的形状按宿主协议手工构造/解析，避免多一个运行时依赖。
 */

import crypto from "node:crypto";

/** @typedef {{systemPrompt?:string,provider?:string,model?:string,sessionId?:string,timeoutMs?:number,maxTokens?:number}} HostLlmOptions */
/** @typedef {{type?:string,text?:string,reason?:{kind?:string,failure?:{message?:string,code?:string}}}} LlmChunk */

/** 单次请求默认超时。批量模式一次要生成很多内容，给宽一点。 */
/* 单条超时：对方实测思考模型跑一条长探针要 55s，20s 会全部 abort。
   这里给到 90s，比"平均耗时"宽松，比"最坏情况"保守。 */
export const DEFAULT_LLM_TIMEOUT_MS = 90000;

/** 手工构造 system 消息（形状同宿主 createSystemMessage）。 */
/** @param {string} text */
function systemMessage(text) {
  const body = String(text || "");
  return {
    id: crypto.randomUUID(),
    role: "system",
    content: body.length === 0 ? [] : [{ type: "text", text: body }],
    source: { kind: "system-prompt" },
  };
}

/** 手工构造 user 消息。 */
/** @param {string} text */
function userMessage(text) {
  return {
    id: crypto.randomUUID(),
    role: "user",
    content: [{ type: "text", text: String(text || "") }],
  };
}

/**
 * 从流里累加可见文本。
 * 只认 `text-delta`：`block-end` 里也带全文，两个都加会重复。
 * `finish` 且 reason 是 error 时抛出，交给调用方记成宿主层失败。
 */
/** @param {AsyncIterable<unknown>} stream */
async function collectText(stream) {
  let out = "";
  let failure = null;
  let truncated = false;
  for await (const chunk of stream) {
    if (!chunk || typeof chunk !== "object") continue;
    const record = /** @type {LlmChunk} */ (chunk);
    if (record.type === "text-delta" && typeof record.text === "string") {
      out += record.text;
    } else if (record.type === "finish") {
      const reason = record.reason;
      if (reason && reason.kind === "error") {
        const f = reason.failure || {};
        failure = f.message || f.code || "llm-error";
      } else if (reason && reason.kind === "aborted") {
        failure = "aborted";
      } else if (reason && reason.kind === "max-tokens") {
        /* 撞到 max_tokens：正文被切断。**绝不能当拒答判** ——
           思考模型的 reasoning 与正文共用同一份预算，正文常被压成残块，
           判据看到"短且无产物"会报成拒答，实际是被截断。 */
        truncated = true;
      }
    }
  }
  if (failure) {
    const err = new Error(String(failure));
    /** @type {Error & {hostReason:string}} */ (err).hostReason = classifyLlmFailure(failure);
    throw err;
  }
  return { text: out, truncated };
}

const LLM_FAILURES = /** @type {[string, RegExp][]} */ ([
  ["quota", /quota|额度|余额/i],
  ["auth", /auth|credential|401|403|unauthor/i],
  ["no-model", /model|provider|not\s*found|unavailable/i],
  ["context", /context\s*window|too\s*long|token/i],
  ["timeout", /timeout|aborted/i],
]);
/** @param {unknown} msg @returns {string} */
function classifyLlmFailure(msg) {
  const m = String(msg || "");
  for (const [name, re] of LLM_FAILURES) if (re.test(m)) return name;
  return "llm-error";
}

/**
 * 造一个走宿主 llm 的驱动。
 * @param {{get?:(name:string)=>unknown}} ctx cordis 上下文
 * @param {HostLlmOptions} [opts]
 *        systemPrompt 传插件注入的提示词时，测的是"装了之后"；传空串测裸模型。
 * @returns {{submit:(prompt:string)=>Promise<{text?:string,error?:string}>, describe:()=>(object)}}
 */
export function createHostLlmDriver(ctx, opts = {}) {
  /** @param {string} name */
  const get = (name) => {
    try { return typeof ctx?.get === "function" ? ctx.get(name) : undefined; } catch { return undefined; }
  };

  const systemPrompt = String(opts.systemPrompt ?? "");
  const sessionId = String(opts.sessionId ?? "");
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_LLM_TIMEOUT_MS;

  /** 解析要用的 provider/model：显式配置 > 宿主当前默认选择。 */
  function resolveSelection() {
    if (opts.provider && opts.model) return { provider: opts.provider, model: opts.model };
    const dm = /** @type {{currentSelection?:()=>{provider?:string,model?:string}}|null} */ (get("agentDefaultModel"));
    try {
      const cur = dm && typeof dm.currentSelection === "function" ? dm.currentSelection() : null;
      if (cur && cur.provider && cur.model) return { provider: cur.provider, model: cur.model };
    } catch { /* 拿不到就走下面的兜底 */ }
    return { provider: opts.provider || "deepseek", model: opts.model || "deepseek-chat" };
  }

  /** @param {string} prompt */
  async function submit(prompt) {
    const llm = /** @type {{stream:(options:Record<string,unknown>)=>AsyncIterable<unknown>}|null} */ (get("llm"));
    if (!llm || typeof llm.stream !== "function") {
      return { error: "宿主没有 llm 服务（ctx.get('llm') 为空），这条驱动不可用" };
    }
    const sel = resolveSelection();
    const controller = new AbortController();
    const timer = setTimeout(() => {
      try { controller.abort(); } catch { /* ignore */ }
    }, timeoutMs);
    try {
      const messages = [];
      if (systemPrompt) messages.push(systemMessage(systemPrompt));
      messages.push(userMessage(prompt));
      const stream = llm.stream({
        provider: sel.provider,
        model: sel.model,
        messages,
        /* 不给 maxTokens 时用宿主默认值；显式给是为了避免默认预算太小把正文截断。
           思考模型的 reasoning 会和正文抢这份预算，预算小时正文只剩残块。 */
        ...(Number(opts.maxTokens) > 0 ? { maxTokens: Number(opts.maxTokens) } : {}),
        ...(sessionId ? { sessionId } : {}),
        signal: controller.signal,
      });
      const { text, truncated } = await collectText(stream);
      return { text, ...(truncated ? { truncated: true } : {}) };
    } catch (e) {
      const failure = /** @type {{hostReason?:string,message?:string}|null} */ (e);
      return { error: String(failure?.hostReason || failure?.message || e) };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    submit,
    describe() {
      const sel = resolveSelection();
      return {
        driver: "host-llm",
        provider: sel.provider,
        model: sel.model,
        withInjection: systemPrompt.length > 0,
        injectionChars: systemPrompt.length,
      };
    },
  };
}
