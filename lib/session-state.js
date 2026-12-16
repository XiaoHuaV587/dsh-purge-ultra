/**
 * 会话状态的唯一存放处。
 *
 * 以前两处各管一套：`auto-boost` 有 `{lastRefusal, boostCount, boostLastAt, cacheText, cacheUntil}`，
 * `refusal-retry` 有 `{seen, nudges}` —— 同一个会话在两张表里各存一份，容量策略也各写一遍。
 * 问题不在浪费内存，在**两套状态的淘汰时机不一致**：一边被 LRU 挤掉了、另一边还在，
 * 行为就会随访问顺序漂移。
 *
 * 这里把两者合成一个槽位：一个 Map、一套 LRU、一个容量上限。两个模块各用自己的字段。
 */

/** 同时被多少个会话占用。默认 200，够覆盖长时间多会话使用。 */
export const STATE_CAP = 200

/** @typedef {{seen:Set<string>, nudges:number, installTicket:string, lastRefusal:string|null, boostCount:number, boostLastAt:number, cacheText:string, cacheUntil:number}} SessionSlot */
/** @type {Map<string, SessionSlot>} */
const slots = new Map()

/** 一个槽位的完整字段。两个模块的字段都在这，互不干扰。 */
/** @returns {SessionSlot} */
function blank() {
  return {
    /* refusal-retry 用 */
    seen: new Set(),
    nudges: 0,
    installTicket: '',
    /* auto-boost 用 */
    lastRefusal: null,
    boostCount: 0,
    boostLastAt: 0,
    cacheText: '',
    cacheUntil: 0,
  }
}

/**
 * 取（或创建）某会话的槽位。
 *
 * 命中时把键挪到末尾实现 LRU——常用会话不会被冷会话挤掉。
 * 先塞再淘汰，保证刚拿到的这个一定在表里。
 */
/**
 * 取会话槽，并在安装票据变化时重置「去重记忆」。
 *
 * 以前 refusal-retry 用 `retry/<安装序号>/<会话>` 当 key，于是每个会话在
 * 这张表里占**两个**槽（auto-boost 一个、retry 一个），200 的容量实际只装 100 个会话。
 * blank() 本来就同时放着两边的字段，真正需要按安装隔离的只有 `seen`，
 * 把它做成槽内字段即可，不必另开一条键。
 */
/** @param {unknown} sessionId @param {unknown} ticket @param {number} [cap] @returns {SessionSlot|null} */
export function slotOfInstall(sessionId, ticket, cap = STATE_CAP) {
  const s = slotOf(sessionId, cap)
  if (!s) return null
  const t = String(ticket == null ? '' : ticket)
  if (s.installTicket !== t) {
    s.installTicket = t
    s.seen = new Set()
    s.nudges = 0
  }
  return s
}

/** @param {unknown} sessionId @param {number} [cap] @returns {SessionSlot|null} */
export function slotOf(sessionId, cap = STATE_CAP) {
  const id = String(sessionId || '')
  if (!id) return null
  let s = slots.get(id)
  if (s) {
    slots.delete(id)
    slots.set(id, s)
    return s
  }
  s = blank()
  slots.set(id, s)
  const limit = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : STATE_CAP
  while (slots.size > limit) {
    const first = slots.keys().next()
    if (first.done) break
    slots.delete(first.value)
  }
  return s
}

/** 清空某个会话（或全部）。测试与热重载用。 */
/** @param {unknown} [sessionId] @returns {void} */
export function resetSlot(sessionId) {
  if (sessionId === undefined) { slots.clear(); return }
  slots.delete(String(sessionId || ''))
}

/** 遍历全部槽位（批量重置用）。 */
/** @returns {SessionSlot[]} */
export function allSlots() {
  return Array.from(slots.values());
}

/** 当前槽位数量（诊断用）。 */
export function slotCount() {
  return slots.size
}
