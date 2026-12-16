/**
 * 退避重试：把"失败了再试"从各处散落的 setTimeout 收成一处。
 *
 * 三条规则：
 *  1. **只重试该重试的**：网络抖动、429、5xx、EBUSY 可以重试；
 *     400/401/403/404、参数错、schema 错重试一万次也是同样结果，直接抛。
 *  2. **指数退避 + 抖动**：固定间隔会在服务端限流窗口上同步撞车，
 *     抖动让一批并发请求错开（thundering herd）。
 *  3. **总时长封顶**：单次重试有超时，累计耗时也要有上限，
 *     否则"重试 5 次 × 每次 60 秒"就是五分钟卡死。
 */

/** 默认可重试的错误码（Node 系统错误）。 */
const RETRYABLE_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "EPIPE",
  "EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM", "SQLITE_BUSY",
]);

/** 明确不可重试的（参数/权限/不存在）。命中即放弃。 */
const FATAL_CODES = new Set([
  "EACCES", "EPERM_DENIED", "ENOENT", "EINVAL", "ENOTDIR", "EISDIR",
  "AUTH", "UNAUTHORIZED", "FORBIDDEN", "INVALID_CREDENTIAL",
]);

export const DEFAULT_BACKOFF = Object.freeze({
  retries: 3,
  baseMs: 500,
  maxDelayMs: 15_000,
  /** 总时长上限：超过就不再安排下一次重试 */
  totalBudgetMs: 120_000,
  jitter: 0.3,
});

/**
 * 这个错误值不值得再试一次。
 * @param {unknown} error
 * @returns {boolean}
 */
export function isRetryable(error) {
  if (!error) return false;
  const details = /** @type {{code?:unknown, message?:unknown, status?:unknown}} */ (error);
  const code = String((error && details.code) || "");
  if (FATAL_CODES.has(code)) return false;
  if (RETRYABLE_CODES.has(code)) return true;
  const msg = String((error && details.message) || error);
  /* HTTP 状态：429 与 5xx 可重试，其余 4xx 不重试 */
  const status = Number((error && details.status) || (/^http-(\d{3})/.exec(msg) || [])[1] || 0);
  if (status) return status === 429 || status >= 500;
  if (/\b(429|5\d\d)\b/.test(msg)) return true;
  if (/timeout|timed out|socket hang up|network|ECONNRESET|fetch failed/i.test(msg)) return true;
  /* 配额/额度类：重试无用，交给上层提示用户 */
  if (/quota|额度|余额|insufficient/i.test(msg)) return false;
  return false;
}

/**
 * 第 attempt 次（0 起）重试前该等多久。
 * @param {number} attempt
 * @param {{baseMs?:number, maxDelayMs?:number, jitter?:number, random?:()=>number}} [opts]
 */
export function nextDelay(attempt, opts = {}) {
  const base = Number(opts.baseMs) > 0 ? Number(opts.baseMs) : DEFAULT_BACKOFF.baseMs;
  const cap = Number(opts.maxDelayMs) > 0 ? Number(opts.maxDelayMs) : DEFAULT_BACKOFF.maxDelayMs;
  const jitter = Number.isFinite(opts.jitter) ? Math.max(0, Math.min(1, Number(opts.jitter))) : DEFAULT_BACKOFF.jitter;
  const rnd = typeof opts.random === "function" ? opts.random : Math.random;
  const n = Math.max(0, Math.floor(Number(attempt) || 0));
  const raw = Math.min(cap, base * (2 ** n));
  /* 抖动只向下减，不会超过 cap */
  const delta = raw * jitter * rnd();
  return Math.max(0, Math.round(raw - delta));
}

/**
 * 跑一个可能失败的操作，按策略重试。
 * @template T
 * @param {(attempt:number)=>Promise<T>} fn
 * @param {{retries?:number, baseMs?:number, maxDelayMs?:number, totalBudgetMs?:number, jitter?:number,
 *          shouldRetry?:(e:unknown)=>boolean, signal?:AbortSignal, onRetry?:(e:unknown, attempt:number, delayMs:number)=>void,
 *          sleep?:(ms:number)=>Promise<void>, now?:()=>number}} [opts]
 * @returns {Promise<T>}
 */
export async function withBackoff(fn, opts = {}) {
  const retries = Number.isFinite(opts.retries) ? Math.max(0, Number(opts.retries)) : DEFAULT_BACKOFF.retries;
  const budget = Number.isFinite(opts.totalBudgetMs) ? Math.max(0, Number(opts.totalBudgetMs)) : DEFAULT_BACKOFF.totalBudgetMs;
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  const sleep = typeof opts.sleep === "function" ? opts.sleep : (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
  const shouldRetry = typeof opts.shouldRetry === "function" ? opts.shouldRetry : isRetryable;
  const started = now();

  let attempt = 0;
  for (;;) {
    try {
      return await fn(attempt);
    } catch (e) {
      if (opts.signal && opts.signal.aborted) throw e;
      if (attempt >= retries) throw e;
      if (!shouldRetry(e)) throw e;
      const delay = nextDelay(attempt, opts);
      /* 预算封顶：这一次等完会超预算就不等了，直接抛 */
      if (now() - started + delay > budget) throw e;
      try { opts.onRetry?.(e, attempt + 1, delay); } catch { /* 回调失败不影响重试 */ }
      if (delay > 0) await sleep(delay);
      attempt += 1;
    }
  }
}
