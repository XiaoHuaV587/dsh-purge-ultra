/**
 * 进程内事件总线（给 SSE 用）。
 *
 * 为什么要它：演练台原来是"请求-响应"——工具跑完才知道发生了什么，
 * 长任务中间没有任何反馈。有了事件流，面板能实时看到"资产新增/漏洞记录/评分命中"。
 *
 * 设计取舍：
 *   · 环形缓冲（默认 200 条），不在内存里无限堆积
 *   · 慢消费者直接丢弃最旧的，不阻塞生产者（SSE 客户端断开是常事）
 *   · 全局单例挂在 Symbol 上：index.js 与 redteam/tools.js 是两个插件模块，
 *     同一个进程里要通过 globalThis 共享，不能各自 new 一个
 */

/** 环形缓冲容量。一条事件很小（<300 字节），200 条约 60KB。 */
export const BUS_CAP = 200
const BUS_KEY = Symbol.for('dsh-purge-ultra.event-bus')

/** @typedef {Record<string, unknown> & {ts?:unknown}} EventInput */
/** @typedef {Record<string, unknown> & {ts:number}} BusEvent */
/** @typedef {{emit:(event:EventInput)=>BusEvent, subscribe:(fn:(event:BusEvent)=>void)=>()=>void, recent:(n?:number)=>BusEvent[], size:()=>{buffered:number, subscribers:number}}} EventBus */

/** 取（或创建）进程级总线。 */
/** @returns {EventBus} */
export function getBus() {
  const globalStore = /** @type {typeof globalThis & Record<symbol, EventBus|undefined>} */ (globalThis)
  let bus = globalStore[BUS_KEY]
  if (bus) return bus
  /** @type {BusEvent[]} */
  const ring = []
  /** @type {Set<(event:BusEvent)=>void>} */
  const subs = new Set()
  bus = {
    /** 发一条事件。任何字段都行，会自动补 ts。 */
    /** @param {EventInput} event @returns {BusEvent} */
    emit(event) {
      const ev = { ...event, ts: Number(event && event.ts) || Date.now() }
      ring.push(ev)
      while (ring.length > BUS_CAP) ring.shift()
      /* 异步广播：同步调用会把 SSE 订阅者的写操作塞进工具执行路径里，
         一个慢客户端就能拖住 redteam_exec。丢到下一轮事件循环，各推各的。 */
      const listeners = Array.from(subs)
      setImmediate(() => {
        for (const fn of listeners) {
          try { fn(ev) } catch { /* 单个订阅者失败不影响其它 */ }
        }
      })
      return ev
    },
    /** 订阅；返回退订函数。 */
    /** @param {(event:BusEvent)=>void} fn @returns {()=>void} */
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {}
      subs.add(fn)
      return () => { subs.delete(fn) }
    },
    /** 最近 n 条（新→旧还是旧→新？这里按发生顺序，旧在前）。 */
    /** @param {number} [n] @returns {BusEvent[]} */
    recent(n = 50) {
      const k = Math.max(0, Math.min(Number(n) || 50, BUS_CAP))
      return ring.slice(-k)
    },
    /** 当前订阅者数（诊断用）。 */
    size() { return { buffered: ring.length, subscribers: subs.size } },
  }
  globalStore[BUS_KEY] = bus
  return bus
}
