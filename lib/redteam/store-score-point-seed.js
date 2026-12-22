/**
 * 默认得分点播种、旧口径清理和内置规则元数据同步。
 *
 * 不直接导入 SQLite，数据库句柄由 RedteamStore 提供；只通过 store 访问靶标库和目录。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * @typedef {any} ScoreStore
 */

/**
 * @param {object} deps
 * @param {any[]} deps.defaultScorePoints
 * @param {Set<string>} deps.legacyCodes
 * @param {() => string} deps.nowIso
 */
export function createScorePointSeeder(deps) {
  const { defaultScorePoints: DEFAULT_SCORE_POINTS, legacyCodes: OLD_LEGACY_CODES, nowIso } = deps

  /**
   * @param {ScoreStore} store
   * @param {string} id
   */
  function seed(store, id) {
    const db = store.db(id)
    // 读接口也会触发自愈播种；用默认定义内存指纹避免每次读都拿写锁。
    const fp = (() => {
      try {
        const source = JSON.stringify(DEFAULT_SCORE_POINTS || [])
        let hash = 0
        for (let i = 0; i < source.length; i += 1) hash = (hash * 31 + source.charCodeAt(i)) | 0
        return String(hash)
      } catch { return 'x' }
    })()
    if (!store._seedFp) store._seedFp = new Map()
    if (store._seedFp.get(id) === fp) {
      // 指纹一致还要确认表里真有点：用户把得分点删光时仍要自愈。
      try {
        const count = db.prepare('SELECT COUNT(*) AS n FROM score_point').get().n
        if (Number(count) > 0) return
      } catch { /* 查询失败就照常走播种 */ }
    }

    /**
     * @param {any} point
     * @param {number} order
     */
    const insert = (point, order) => db.prepare(`INSERT INTO score_point
        (code, name, category, points, description, enabled, sort_order, created_at, updated_at,
         src, rule, tier, cap, dedup_scope, legacy, builtin)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      point.code, point.name, point.category, point.points, point.description,
      point.enabled === 0 ? 0 : 1, order, nowIso(), nowIso(),
      point.src ?? null,
      point.rule ?? null, point.tier ?? null, point.cap ?? 0, point.dedup_scope || 'service',
      point.legacy === 1 ? 1 : 0,
      point.legacy === 1 ? 0 : 1,
    )
    const have = new Set(db.prepare('SELECT code FROM score_point').all().map((/** @type {any} */ r) => String(r.code)))
    const builtinCodes = DEFAULT_SCORE_POINTS.map((x) => x.code)
    const keep = new Set(builtinCodes)

    try {
      const placeholders = builtinCodes.map(() => '?').join(',')
      db.prepare('UPDATE score_point SET builtin = 1 WHERE code IN (' + placeholders + ') AND COALESCE(builtin, 0) <> 1')
        .run(...builtinCodes)
    } catch { /* 老库结构异常：不影响计分，下次播种再试 */ }

    let purgedPoints = 0
    let purgedHits = 0
    try {
      const doomed = db.prepare('SELECT id, code, name, category, points, legacy, builtin FROM score_point').all()
        .filter((/** @type {any} */ r) => !keep.has(String(r.code)) && !OLD_LEGACY_CODES.has(String(r.code))
          && (Number(r.legacy) === 1 || Number(r.builtin) === 1))
      if (doomed.length > 0) {
        const ids = doomed.map((/** @type {any} */ r) => r.id)
        const placeholders = ids.map(() => '?').join(',')
        const hits = db.prepare(`SELECT * FROM score_hit WHERE point_id IN (${placeholders})`).all(...ids)
        if (hits.length > 0) {
          try {
            const dir = join(store.dirOf(id), 'runs')
            mkdirSync(dir, { recursive: true })
            const stamp = nowIso().replace(/[:.]/g, '-')
            writeFileSync(join(dir, 'legacy-score-' + stamp + '.json'),
              JSON.stringify({
                archived_at: nowIso(),
                reason: '按《突破入侵类得分规则（合并版）》重构：旧得分项整套作废',
                points: doomed, hits,
              }, null, 2), 'utf8')
          } catch { /* 存档失败不阻断清理，但要照实记账 */ }
        }
        db.prepare(`DELETE FROM score_hit WHERE point_id IN (${placeholders})`).run(...ids)
        db.prepare(`DELETE FROM score_point WHERE id IN (${placeholders})`).run(...ids)
        purgedPoints = doomed.length
        purgedHits = hits.length
      }
    } catch { /* 表还不存在等异常：忽略，不阻断播种 */ }

    let synced = 0
    if (have.size > 0) {
      const update = db.prepare(`UPDATE score_point SET name = ?, category = ?, points = ?, description = ?,
          src = ?, rule = ?, tier = ?, cap = ?, dedup_scope = ?, builtin = 1, updated_at = ?
        WHERE code = ? AND legacy = 0
          AND (name IS NOT ? OR category IS NOT ? OR points IS NOT ? OR description IS NOT ?
               OR src IS NOT ? OR rule IS NOT ? OR tier IS NOT ? OR cap IS NOT ?
               OR dedup_scope IS NOT ? OR COALESCE(builtin, 0) IS NOT 1)`)
      for (const point of DEFAULT_SCORE_POINTS) {
        if (!have.has(point.code)) continue
        const values = [
          point.name, point.category, point.points, point.description,
          point.src ?? null, point.rule ?? null, point.tier ?? null,
          point.cap ?? 0, point.dedup_scope || 'service',
        ]
        try {
          const result = update.run(...values, nowIso(), point.code, ...values)
          if (result.changes > 0) synced += 1
        } catch { /* 忽略单条失败 */ }
      }
    }

    const missing = DEFAULT_SCORE_POINTS.filter((p) => !have.has(p.code))
    if (missing.length > 0) {
      let order = db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM score_point').get().n
      for (const point of missing) insert(point, order++)
    }
    try { store._seedFp.set(id, fp) } catch { /* ignore */ }
    if (missing.length === 0 && purgedPoints === 0 && synced === 0) return { seeded: 0 }
    return {
      seeded: missing.length,
      purgedLegacyPoints: purgedPoints,
      purgedLegacyHits: purgedHits,
      purged: purgedPoints > 0,
    }
  }

  return { seed }
}
