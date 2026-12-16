/**
 * 漏洞只读查询边界。
 *
 * 本模块只接收已经打开的知识库 SQLite 句柄，不持有 `RedteamStore` 状态、
 * 不管理句柄缓存、不直接导入 `node:sqlite`、不读写宿主文件；漏洞写入、
 * 状态历史写入、裁剪和分诊归因仍由 `store-core.js` 门面层完成。
 */
import { clampLimit, targetKey } from './store-utils.js'

/** @typedef {{severity?: string, status?: string, cve?: string, asset_id?: number|string, cidr?: string, q?: string, all?: boolean, limit?: number}} VulnFilter */

/**
 * 构造漏洞列表过滤条件和条数上限。
 * @param {VulnFilter} [filter] 漏洞过滤条件。
 * @returns {{ clause: string, args: import('node:sqlite').SQLInputValue[], limit: number }} SQL 子句、参数和上限。
 */
export function buildVulnFilter(filter = {}) {
  /** @type {string[]} */
  const where = []
  /** @type {import('node:sqlite').SQLInputValue[]} */
  const args = []
  if (filter.severity) { where.push('v.severity = ?'); args.push(filter.severity) }
  if (filter.status) { where.push('v.status = ?'); args.push(filter.status) }
  if (filter.cve) { where.push('v.cve LIKE ?'); args.push(`%${filter.cve}%`) }
  if (filter.asset_id !== undefined && filter.asset_id !== null) { where.push('v.asset_id = ?'); args.push(Number(filter.asset_id)) }
  if (filter.cidr) { where.push('a.segment_cidr = ?'); args.push(filter.cidr) }
  if (filter.q) {
    where.push('(v.title LIKE ? OR v.cve LIKE ? OR v.target LIKE ? OR v.evidence LIKE ?)')
    const like = `%${filter.q}%`
    args.push(like, like, like, like)
  }
  return {
    clause: where.length ? 'WHERE ' + where.join(' AND ') : '',
    args,
    limit: filter.all === true ? -1 : clampLimit(filter.limit, 200, 1000),
  }
}

/**
 * 统计符合过滤条件的漏洞总数。
 * @param {import('node:sqlite').DatabaseSync} db 已打开的靶标数据库句柄。
 * @param {string} clause - `buildVulnFilter` 生成的 WHERE 子句。
 * @param {import('node:sqlite').SQLInputValue[]} args 过滤参数。
 * @returns {number} 漏洞总数。
 */
export function countVulns(db, clause, args) {
  return Number((/** @type {{n: unknown}} */ (db.prepare(`SELECT COUNT(*) AS n FROM vuln v LEFT JOIN asset a ON a.id = v.asset_id ${clause}`).get(...args))).n || 0)
}

/**
 * 读取符合过滤条件的漏洞行。
 * @param {import('node:sqlite').DatabaseSync} db 已打开的靶标数据库句柄。
 * @param {string} clause - `buildVulnFilter` 生成的 WHERE 子句。
 * @param {import('node:sqlite').SQLInputValue[]} args 过滤参数。
 * @param {number} limit - 行数上限；-1 表示不限。
 * @returns {object[]} 漏洞行，按严重级和 id 排序。
 */
export function listVulnRows(db, clause, args, limit) {
  return db.prepare(`SELECT v.*, a.ip AS asset_ip, a.segment_cidr, p.port AS asset_port, p.proto AS asset_port_proto
      FROM vuln v LEFT JOIN asset a ON a.id = v.asset_id LEFT JOIN port p ON p.id = v.port_id ${clause}
      ORDER BY CASE v.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END,
               v.id DESC LIMIT ?`).all(...args, limit)
}

/**
 * 读取漏洞关联的 HTTP 证据原始行。
 * @param {import('node:sqlite').DatabaseSync} db 已打开的靶标数据库句柄。
 * @param {number} vulnId - 漏洞 id。
 * @returns {object[]} HTTP 证据行。
 */
export function listVulnEvidence(db, vulnId) {
  return db.prepare(`SELECT id, label, method, url, status, request, response, note, captured_by, captured_at, scan_run_id
      FROM http_evidence WHERE vuln_id = ? ORDER BY id`).all(vulnId)
}

/**
 * 读取漏洞多来源观察记录。
 * @param {import('node:sqlite').DatabaseSync} db 已打开的靶标数据库句柄。
 * @param {number} vulnId - 漏洞 id。
 * @returns {object[]} 观察记录，最新在前。
 */
export function listVulnObservations(db, vulnId) {
  return db.prepare(`SELECT id, source, target, severity, confidence, evidence, agent, observed_at, scan_run_id
        FROM vuln_observation WHERE vuln_id = ? ORDER BY id DESC LIMIT 50`).all(vulnId)
}

/**
 * 读取漏洞状态历史。
 * @param {import('node:sqlite').DatabaseSync} db 已打开的靶标数据库句柄。
 * @param {number} vulnId - 漏洞 id。
 * @returns {object[]} 状态历史，最新在前。
 */
export function listVulnStatusHistory(db, vulnId) {
  return db.prepare(`SELECT id, old_status, new_status, reason, changed_by, changed_at
        FROM vuln_status_history WHERE vuln_id = ? ORDER BY id DESC LIMIT 50`).all(vulnId)
}

/**
 * 统计漏洞严重级、状态、权限结论、证据覆盖和目标分组。
 * @param {import('node:sqlite').DatabaseSync} db 已打开的靶标数据库句柄。
 * @returns {{ bySeverity: Record<string, number>, byStatus: Record<string, number>, withGained: number, withEvidence: number, targetGroups: number, total: number }} 漏洞统计。
 */
export function collectVulnStats(db) {
  /** @type {Record<string, number>} */
  const bySeverity = {}
  for (const row of db.prepare('SELECT severity, COUNT(*) AS n FROM vuln GROUP BY severity').all()) bySeverity[/** @type {string} */ (row.severity)] = /** @type {number} */ (row.n)
  /** @type {Record<string, number>} */
  const byStatus = {}
  for (const row of db.prepare('SELECT status, COUNT(*) AS n FROM vuln GROUP BY status').all()) byStatus[/** @type {string} */ (row.status)] = /** @type {number} */ (row.n)
  const withGained = Number((/** @type {{n: unknown}} */ (db.prepare("SELECT COUNT(*) AS n FROM vuln WHERE COALESCE(gained,'') <> ''").get())).n || 0)
  const withEvidence = Number((/** @type {{n: unknown}} */ (db.prepare("SELECT COUNT(*) AS n FROM vuln WHERE COALESCE(evidence,'') <> '' OR id IN (SELECT vuln_id FROM http_evidence WHERE vuln_id IS NOT NULL)").get())).n || 0)
  const rawTargets = db.prepare(`SELECT target, (SELECT ip FROM asset WHERE id = vuln.asset_id) AS ip FROM vuln`).all()
  const targetGroups = new Set(rawTargets.map((r) => {
    const row = /** @type {{target: unknown, ip: string|null|undefined}} */ (r)
    return targetKey(row.target, row.ip)
  })).size
  return {
    bySeverity,
    byStatus,
    withGained,
    withEvidence,
    targetGroups,
    total: Object.values(bySeverity).reduce((a, b) => a + b, 0),
  }
}
