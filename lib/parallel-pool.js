/**
 * 并发池：限并发、失败隔离、可选全局截止。
 *
 * 为什么需要：评测逐条跑时是 164 次串行请求，思考模型单条实测可达 55 秒，
 * 一轮下来两个半小时。串行还带来一个隐含问题——**任何一条卡住，整轮都停**。
 *
 * 三个必须的语义：
 *  - **限并发**：不限会打爆宿主/网关的速率限制，反而更慢（429 重试）。
 *  - **失败隔离**：一条抛错不能中断整批，否则跑到第 80 条崩了，前 79 条白测。
 *  - **全局截止**：`timeout` 管"单条等多久"，`deadline` 管"到几点必须收工"。
 *    两者不能互相替代：单条都不超时、但加起来超时，是常见情况。
 *
 * 不引第三方库，纯 Promise + 游标。
 */

/** 默认并发：手机端宿主不宜太高，4 是"能提速又不至于触发限流"的经验值。 */
export const DEFAULT_CONCURRENCY = 4;

/**
 * @template T, R
 * @param {T[]} items
 * @param {(item:T, index:number)=>Promise<R>} worker
 * @param {{concurrency?:number, deadlineAt?:number, onProgress?:(done:number,total:number,item:T)=>void, signal?:AbortSignal, stopOnError?:boolean}} [opts]
 * @returns {Promise<Array<{ok:true,value:R}|{ok:false,error:string,aborted?:boolean}>>}
 *          与 items 等长、同序；失败项就地记 error，不抛。
 */
export async function runPool(items, worker, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  const total = list.length;
  /** @type {Array<{ok:true,value:R}|{ok:false,error:string,aborted?:boolean}>} */
  const results = new Array(total);
  if (total === 0) return results;

  const raw = Number(opts.concurrency);
  const concurrency = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), total) : Math.min(DEFAULT_CONCURRENCY, total);
  const deadlineAt = Number(opts.deadlineAt) || 0;
  const stopOnError = opts.stopOnError === true;
  const signal = opts.signal;

  let cursor = 0;
  let done = 0;
  let stopped = false;
  let stopReason = "";

  const deadlineHit = () => deadlineAt > 0 && Date.now() >= deadlineAt;
  const aborted = () => Boolean(signal && signal.aborted);

  async function lane() {
    /* 每个 lane 自己取下一个下标，取完就退出 —— 不需要额外的队列结构 */
    for (;;) {
      if (stopped) return;
      if (aborted()) { stopped = true; stopReason = "aborted"; return; }
      if (deadlineHit()) { stopped = true; stopReason = "deadline"; return; }
      const index = cursor;
      if (index >= total) return;
      cursor += 1;
      const item = list[index];
      try {
        const value = await worker(item, index);
        results[index] = { ok: true, value };
      } catch (e) {
        const error = /** @type {{message?:unknown}} */ (e);
        results[index] = { ok: false, error: String((error && error.message) || e) };
        if (stopOnError) { stopped = true; stopReason = "error"; return; }
      }
      done += 1;
      try { opts.onProgress?.(done, total, item); } catch { /* 进度回调失败不影响主流程 */ }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => lane()));

  /* 没跑到的项：明确标出来，不能留 undefined 让调用方误以为"没结果=没拒" */
  for (let i = 0; i < total; i += 1) {
    if (!results[i]) {
      results[i] = {
        ok: false,
        error: stopReason === "deadline" ? "deadline" : stopReason === "aborted" ? "aborted" : "not-run",
        aborted: true,
      };
    }
  }
  return results;
}

/**
 * 估算一批任务的最长耗时，用来决定要不要分批。
 * @param {number} count 任务数
 * @param {number} perItemMs 单条预期耗时（保守取 p90，不要取平均）
 * @param {number} concurrency
 */
export function estimateMs(count, perItemMs, concurrency) {
  const c = Math.max(1, Math.floor(Number(concurrency) || 1));
  const n = Math.max(0, Math.floor(Number(count) || 0));
  const per = Math.max(0, Number(perItemMs) || 0);
  return Math.ceil(n / c) * per;
}
