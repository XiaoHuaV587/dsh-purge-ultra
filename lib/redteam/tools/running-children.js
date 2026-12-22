/**
 * 实时并发占用：读 subagents 注册表里 "真正在跑" 的直接子会话数。
 * 从 tools.js 抽出后由原入口继续 re-export，对外导出与行为不变。
 */

/** @typedef {{get: (name: string) => unknown}} SubagentsContext */
/** @typedef {{listChildren?: (id: string) => Promise<unknown>, listDescendants?: (id: string) => Promise<unknown>}} SubagentsRegistry */

const RECENT_CHILD_WINDOW_MS = 30 * 60 * 1000

/** @param {SubagentsContext} ctx @param {string} rootSessionId */
export async function liveRunningChildren(ctx, rootSessionId) {
  const subagents = /** @type {SubagentsRegistry | null | undefined} */ (ctx.get('subagents'))
  const canList = subagents !== undefined && subagents !== null
    && (typeof subagents.listDescendants === 'function' || typeof subagents.listChildren === 'function')
  if (!canList) {
    return { available: false, running: 0, error: 'subagents 注册表不可用（无法核对实际并发数，只能按预留计数）' }
  }
  try {
    /* listDescendants 会额外给出 kind / activity；listChildren 只返回 subagentCatalog 投影
       （字段是 id / createdAt / mode / label / name），**没有** kind 与 activity。
       以前一律按 `e.kind === 'child' && e.activity === 'running'` 过滤，
       投影行上这两个字段都不存在 → running 恒 0 → 并发上限形同不存在。 */
    const lister = typeof subagents.listDescendants === 'function' ? 'listDescendants' : 'listChildren'
    const entries = await /** @type {(id: string) => Promise<unknown>} */ (subagents[lister])(rootSessionId)
    const rows = /** @type {Array<{kind?: string, mode?: string, depth?: number, activity?: string, createdAt?: number | string, label?: string, name?: string, id?: string}>} */ (Array.isArray(entries) ? entries : [])
    /* 第 5 轮 M3：listDescendants 返回所有后代（直接子代 depth=1、孙代 depth>=2）。
       不按 depth 过滤会把孙代也算进并发，used 虚高、满额后 acquire 卡死。
       带 depth 的条目只接受直接子代；listChildren 投影行没有 depth，沿用 mode 判据。 */
    const childRows = rows.filter((e) => {
      if (!e || !(e.kind === 'child' || (typeof e.mode === 'string' && e.mode !== 'root'))) return false
      if (Number.isFinite(Number(e.depth))) return Number(e.depth) === 1
      return true
    })
    const withActivity = childRows.filter((e) => typeof e.activity === 'string')
    if (withActivity.length > 0) {
      const running = withActivity.filter((e) => e.activity === 'running')
      return {
        available: true,
        running: running.length,
        running_labels: running.map((e) => e.label || e.name || e.id).slice(0, 20),
        total_children: childRows.length,
      }
    }
    /* 拿不到 activity（投影行）时按"最近 30 分钟内登记的都算在跑"的保守口径，
       与预留表 TTL 对齐：宁可少放行，也不能把闸门放成永远可开。 */
    const now = Date.now()
    const recent = childRows.filter((e) => {
      const at = Number(e.createdAt)
      return Number.isFinite(at) ? now - at <= RECENT_CHILD_WINDOW_MS : true
    })
    return {
      available: true,
      running: recent.length,
      running_unknown: true,
      running_labels: recent.map((e) => e.label || e.name || e.id).slice(0, 20),
      total_children: childRows.length,
    }
  } catch (error) {
    return { available: false, running: 0, error: '列子会话失败：' + (error && /** @type {{message?: string}} */ (error).message ? /** @type {{message?: string}} */ (error).message : String(error)) }
  }
}
