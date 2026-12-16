/**
 * 资产测试状态的读写边界。
 *
 * 本模块处理优先级评估、测试状态写入、活跃测试面板查询，不持有 RedteamStore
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
 * @returns {{read:(store:any, id:string, f?:{limit?:number})=>any, assess:(store:any, id:string, input?:any, observe:(db:any, ...args:any[])=>void)=>any, update:(store:any, id:string, input?:any, observe:(db:any, ...args:any[])=>void)=>any}}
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
    /** @param {any} store @param {string} id @param {any} input @param {(db:any, ...args:any[])=>void} observe */
    assess(store, id, input = {}, observe) {
      const db = store.db(id)
      let row
      if (input.asset_id !== undefined && input.asset_id !== null) row = db.prepare('SELECT * FROM asset WHERE id = ?').get(Number(input.asset_id))
      else if (input.ip) row = db.prepare('SELECT * FROM asset WHERE ip = ?').get(String(input.ip))
      if (row === undefined) throw new Error('asset not found（请传 asset_id 或 ip）')
      const priority = ['high', 'medium', 'low'].includes(input.priority) ? input.priority : (row.priority || 'medium')
      const stamp = nowIso()
      db.prepare('UPDATE asset SET priority = ?, potential = ?, assess_reason = ?, assessed_at = ?, assessed_by = ? WHERE id = ?')
        .run(priority, input.potential ?? (row.potential || ''), input.reason ?? (row.assess_reason || ''), stamp, input.assessed_by ?? null, row.id)
      observe(db, 'asset', row.id, 'assess', priority + ' ' + (input.potential || ''), 'active', input.assessed_by ?? null, null)
      return { asset_id: row.id, ip: row.ip, priority, potential: input.potential ?? (row.potential || ''), assessed_at: stamp }
    },
    /** @param {any} store @param {string} id @param {any} input @param {(db:any, ...args:any[])=>void} observe */
    update(store, id, input = {}, observe) {
      const db = store.db(id)
      let row
      if (input.asset_id !== undefined && input.asset_id !== null) {
        row = db.prepare('SELECT * FROM asset WHERE id = ?').get(Number(input.asset_id))
      } else if (input.ip) {
        row = db.prepare('SELECT * FROM asset WHERE ip = ?').get(String(input.ip))
      }
      if (row === undefined) throw new Error('asset not found（请传 asset_id 或 ip）')
      const status = ['untested', 'testing', 'tested', 'blocked', 'abandoned', 'no_surface'].includes(input.status)
        ? input.status
        : (row.test_status || 'untested')
      const stamp = nowIso()
      /* 提示词历史上把这条记录叫 notes，模型也常照抄这个参数名；两种写法都收，
         统一落到 test_notes（追加式），避免"记了一行结论"其实什么都没写进去。 */
      const testText = [input.test, input.notes]
        .filter((x) => typeof x === 'string' && x.trim() !== '')
        .map((x) => x.trim())
        .join('；')
      let notes = row.test_notes || ''
      if (testText !== '') {
        notes = (notes === '' ? '' : notes.replace(/\n+$/, '') + '\n') + '[' + stamp + '] ' + testText
      }
      const surface = typeof input.surface === 'string' ? input.surface : (row.test_surface || '')
      const blockedCount = (row.blocked_count || 0) + (input.blocked === true ? 1 : 0)
      db.prepare(`UPDATE asset SET test_status = ?, test_notes = ?, test_surface = ?,
          test_updated_at = ?, test_updated_by = ?, blocked_count = ? WHERE id = ?`).run(
        status, notes, surface, stamp, input.updated_by ?? null, blockedCount, row.id,
      )
      if (testText !== '') {
        observe(db, 'asset', row.id, 'test', testText, 'active', input.updated_by ?? null, null)
      }
      if (input.blocked === true) {
        observe(db, 'asset', row.id, 'blocked', '第 ' + blockedCount + ' 次被封禁', 'active', input.updated_by ?? null, null)
      }
      return {
        asset_id: row.id, ip: row.ip, status, blocked_count: blockedCount,
        test_notes: notes, tests: notes, surface, updated_at: stamp,
        hint: blockedCount >= 3
          ? '已累计被封 ' + blockedCount + ' 次（>3 次口径）：请在这次调用里把 status 置 abandoned 并写清剩余攻击面，然后换目标。'
          : undefined,
      }
    },
  }
}
