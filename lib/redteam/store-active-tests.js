/**
 * 当前测试面板查询。
 *
 * 本模块只处理活跃测试、最近测试、待测队列和统计结果，不持有 RedteamStore
 * 状态、不管理数据库句柄，也不直接导入 node:sqlite。
 */

/**
 * @typedef {object} ActiveTestsDeps
 * @property {(value:any, fallback:number, max?:number) => number} clampLimit
 * @property {string} scopeSql
 * @property {() => string} nowIso
 */

/**
 * 创建活跃测试查询器。
 * @param {ActiveTestsDeps} deps
 */
export function createActiveTests({ clampLimit, scopeSql, nowIso }) {
  return {
    /**
     * @param {any} store
     * @param {string} id
     * @param {{limit?:number}} [f]
     */
    read(store, id, f = {}) {
      const db = store.db(id)
      const limit = clampLimit(f.limit, 8, 50)
      const select = `SELECT a.id, a.ip, a.segment_cidr, COALESCE(a.scope, (${scopeSql})) AS scope, a.state,
        COALESCE(a.test_status, 'untested') AS test_status, a.test_notes, a.test_surface,
        a.test_updated_at, a.test_updated_by, COALESCE(a.blocked_count, 0) AS blocked_count,
        a.priority, a.potential,
        (SELECT COUNT(*) FROM port p WHERE p.asset_id = a.id AND p.state = 'open') AS open_ports,
        (SELECT COUNT(*) FROM vuln v WHERE v.asset_id = a.id AND v.status IN ('confirmed','exploited')) AS vulns,
        (SELECT COUNT(*) FROM webshell w WHERE w.asset_id = a.id) AS webshells,
        (SELECT COUNT(*) FROM tunnel t WHERE t.asset_id = a.id) AS tunnels`
      const testing = db.prepare(`${select} FROM asset a
        WHERE COALESCE(a.test_status, 'untested') = 'testing'
        ORDER BY a.test_updated_at DESC, a.id DESC LIMIT ?`).all(limit)
      const recent = db.prepare(`${select} FROM asset a
        WHERE a.test_updated_at IS NOT NULL AND COALESCE(a.test_status, 'untested') <> 'testing'
        ORDER BY a.test_updated_at DESC LIMIT ?`).all(limit)
      const queue = db.prepare(`${select} FROM asset a
        WHERE COALESCE(a.test_status, 'untested') = 'untested'
        ORDER BY CASE COALESCE(a.priority, '') WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END,
          (SELECT COUNT(*) FROM port p WHERE p.asset_id = a.id AND p.state = 'open') DESC, a.ip_int
        LIMIT ?`).all(limit)
      const untested = db.prepare(`SELECT COUNT(*) AS n FROM asset a
        WHERE COALESCE(a.test_status, 'untested') = 'untested'`).get().n
      return { testing, recent, queue, stats: store.testStats(id), untested, at: nowIso() }
    },
  }
}
