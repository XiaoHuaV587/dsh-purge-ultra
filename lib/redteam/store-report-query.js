/**
 * 得分报告只读 SQL 边界。
 *
 * 本模块只接收已经打开的知识库 SQLite 句柄，不持有 `RedteamStore` 状态、
 * 不管理句柄缓存、不直接导入 `node:sqlite`、不读写宿主文件；报告后的
 * 计分裁剪、证据关联、步骤归因和展示格式仍由 `store-core.js` 门面层完成。
 */
import { SCOPE_SQL } from './schema.js'

/**
 * 报告候选命中的统一过滤条件。计数和取行必须共用同一条件，避免口径漂移。
 */
export const SCORE_REPORT_CANDIDATE_WHERE = 'COALESCE(h.self_created, 0) <> 1 AND COALESCE(p.enabled, 1) = 1'

/**
 * 统计进入报告的候选命中总数。
 * @param {import("node:sqlite").DatabaseSync} db - 已打开的靶标数据库句柄。
 * @returns {number} 候选命中数量。
 */
export function countScoreReportCandidates(db) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM score_hit h
    LEFT JOIN score_point p ON p.id = h.point_id
    WHERE ${SCORE_REPORT_CANDIDATE_WHERE}`).get()?.n || 0)
}

/**
 * 读取报告候选命中行。
 * @param {import("node:sqlite").DatabaseSync} db - 已打开的靶标数据库句柄。
 * @param {number} limit - 报告行数上限。
 * @returns {object[]} 报告候选行，按记录时间和 id 排序。
 */
export function listScoreReportRows(db, limit) {
  return db.prepare(`SELECT h.*, p.code, p.name AS point_name, p.points AS point_default, p.category,
      p.enabled AS point_enabled, p.rule AS point_rule, p.tier AS point_tier, p.cap AS point_cap,
      p.dedup_scope AS point_dedup, p.src AS point_src, p.description AS point_desc,
      a.ip AS asset_ip, v.title AS vuln_title, v.cve AS vuln_cve, v.gained AS vuln_gained, v.severity AS vuln_severity
    FROM score_hit h
    LEFT JOIN score_point p ON p.id = h.point_id
    LEFT JOIN asset a ON a.id = h.asset_id
    LEFT JOIN vuln v ON v.id = h.vuln_id
    WHERE ${SCORE_REPORT_CANDIDATE_WHERE}
    ORDER BY h.recorded_at, h.id LIMIT ?`).all(limit)
}

/**
 * 统计被报告主体剔除的自建命中和停用得分点命中。
 * @param {import("node:sqlite").DatabaseSync} db - 已打开的靶标数据库句柄。
 * @returns {{ self_created: number, disabled: number }} 两类剔除计数。
 */
export function countExcludedScoreHits(db) {
  const row = db.prepare(`SELECT
      SUM(CASE WHEN COALESCE(h.self_created, 0) = 1 THEN 1 ELSE 0 END) AS self_created,
      SUM(CASE WHEN COALESCE(h.self_created, 0) <> 1 AND COALESCE(p.enabled, 1) <> 1 THEN 1 ELSE 0 END) AS disabled
    FROM score_hit h LEFT JOIN score_point p ON p.id = h.point_id`).get() || {}
  return { self_created: Number(row.self_created) || 0, disabled: Number(row.disabled) || 0 }
}

/**
 * 按资产 id 集合读取资产内外网范围。
 * @param {import("node:sqlite").DatabaseSync} db - 已打开的靶标数据库句柄。
 * @param {Array<number|string>} ids - 资产 id 集合。
 * @returns {object[]} 包含 id 和 scope 的资产行。
 */
export function assetScopesByIds(db, ids) {
  if (!ids.length) return []
  const placeholders = ids.map(() => '?').join(',')
  return db.prepare(`SELECT id, COALESCE(scope, (${SCOPE_SQL})) AS scope FROM asset WHERE id IN (${placeholders})`).all(...ids)
}
