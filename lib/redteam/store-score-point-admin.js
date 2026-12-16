/**
 * 得分点管理：内置点启停、自建点保存和删除。
 *
 * 不直接导入 SQLite，数据库句柄由 RedteamStore 提供。
 */

/**
 * @typedef {any} ScoreStore
 * @typedef {any} ScorePointInput
 * @typedef {any} ScorePointAdminDeps
 */

/**
 * @param {ScorePointAdminDeps} deps
 * @param {ScoreStore} store
 * @param {string} id
 * @param {ScorePointInput} point
 */
function saveScorePoint(deps, store, id, point = {}) {
  const { nowIso, normalizePointValue } = deps
  const db = store.db(id)
  const enabled = point.enabled === false ? 0 : 1
  const name = String(point.name || '').trim()
  if (point.id !== undefined && point.id !== null && Number(point.id) > 0) {
    const pid = Number(point.id)
    const row = db.prepare('SELECT id, code, name, points, cap, rule, tier, dedup_scope, builtin, legacy FROM score_point WHERE id = ?').get(pid)
    if (row === undefined) throw new Error('score point not found: id=' + pid)
    if (Number(row.builtin) === 1 || Number(row.legacy) === 1) {
      db.prepare('UPDATE score_point SET enabled = ?, sort_order = COALESCE(?, sort_order), updated_at = ? WHERE id = ?')
        .run(enabled, point.sort_order ?? null, nowIso(), pid)
      const after = db.prepare('SELECT * FROM score_point WHERE id = ?').get(pid)
      return {
        id: pid, updated: true, builtin: true,
        points: after.points, cap: after.cap, rule: after.rule,
        overridden: Number(point.points) === Number(after.points),
        locked_fields: ['name', 'category', 'points', 'cap', 'rule', 'tier', 'dedup_scope', 'description'],
        note: '这是随《突破入侵类得分规则》分发的内置得分点：分值、上限、计分口径、名称与条款正文'
          + '都由规则锁定（同一条规则的上限按组内所有得分点累计，单独改分值会让一条命中吃掉整组上限）。'
          + '已保存你修改的「启用/停用」。要自定义分值时请**新增一个得分点**。',
      }
    }
    if (name === '') throw new Error('score point name required')
    const points = normalizePointValue(point.points)
    db.prepare(`UPDATE score_point SET name = ?, category = ?, points = ?, description = ?, enabled = ?,
        sort_order = COALESCE(?, sort_order), updated_at = ? WHERE id = ?`)
      .run(name, point.category ?? null, points, point.description ?? null, enabled,
        point.sort_order ?? null, nowIso(), pid)
    return { id: pid, updated: true, builtin: false, overridden: true, points, note: '已保存（自建得分点）' }
  }
  if (name === '') throw new Error('score point name required')
  const points = normalizePointValue(point.points)
  const next = db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM score_point').get().n
  let code = point.code === undefined || point.code === null || String(point.code).trim() === ''
    ? null
    : String(point.code).trim()
  if (code !== null && db.prepare('SELECT id FROM score_point WHERE code = ?').get(code) !== undefined) {
    code = code + '-custom-' + Date.now().toString(36)
  }
  const r = db.prepare(`INSERT INTO score_point(code, name, category, points, description, enabled, sort_order, created_at, updated_at, builtin)
    VALUES(?,?,?,?,?,?,?,?,?,0)`).run(
    code, name, point.category ?? null, points, point.description ?? null, enabled,
    next, nowIso(), nowIso(),
  )
  return {
    id: Number(r.lastInsertRowid), code, updated: false, builtin: false, overridden: true,
    points, note: '已新增自建得分点（不受规则分值锁定，也不会被旧体系清理删除）',
  }
}

/**
 * @param {ScoreStore} store
 * @param {string} id
 * @param {number|string} pointId
 */
function deleteScorePoint(store, id, pointId) {
  const db = store.db(id)
  const pid = Number(pointId)
  const row = db.prepare('SELECT id, code, name, builtin FROM score_point WHERE id = ?').get(pid)
  if (row === undefined) throw new Error('score point not found: id=' + pid)
  if (Number(row.builtin) === 1) {
    throw new Error('内置得分点不能删除：「' + (row.name || row.code) + '」来自《突破入侵类得分规则（合并版）》，'
      + '删掉会让面板缺一条规则、报告少一类成果（下次启动还会自动补回来）。'
      + '要让它不参与计分，请改用「停用」。')
  }
  db.prepare('DELETE FROM score_hit WHERE point_id = ?').run(pid)
  db.prepare('DELETE FROM score_point WHERE id = ?').run(pid)
  return { deleted: pid }
}

/**
 * @param {ScorePointAdminDeps} deps
 */
export function createScorePointAdmin(deps) {
  return {
    /**
     * @param {ScoreStore} store
     * @param {string} id
     * @param {ScorePointInput} point
     */
    save: (store, id, point) => saveScorePoint(deps, store, id, point),
    /**
     * @param {ScoreStore} store
     * @param {string} id
     * @param {number|string} pointId
     */
    delete: (store, id, pointId) => deleteScorePoint(store, id, pointId),
  }
}
