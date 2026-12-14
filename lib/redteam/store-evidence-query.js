/**
 * 证据记录只读查询边界。
 *
 * 本模块只接收已经打开的 SQLite 句柄，不持有 `RedteamStore` 状态、不管理句柄缓存、
 * 不直接导入 `node:sqlite`、不访问宿主或 Cordis；证据写入、文件路径校验和老库同步
 * 仍留在 `store-core.js` 门面层。
 */
import { clampLimit } from './store-utils.js'

/**
 * 列出证据记录，并把 metadata 从 JSON 字符串还原成对象。
 * @param {import('node:sqlite').DatabaseSync} db - 已打开的靶标数据库句柄。
 * @param {object} [filter] - 过滤条件。
 * @param {number|string} [filter.id] - 证据 id。
 * @param {string} [filter.kind] - 证据类型。
 * @param {number|string} [filter.vuln_id] - 关联漏洞 id。
 * @param {number|string} [filter.asset_id] - 关联资产 id。
 * @param {number|string} [filter.scan_run_id] - 关联扫描批次 id。
 * @param {string} [filter.source_table] - 来源表名。
 * @param {boolean} [filter.include_content] - 是否返回正文；默认只返回摘要列。
 * @param {number} [filter.limit] - 返回条数上限。
 * @returns {object[]} 证据记录，新记录在前。
 */
export function listEvidenceRecords(db, filter = {}) {
  const where = []
  const args = []
  for (const field of ['id', 'kind', 'vuln_id', 'asset_id', 'scan_run_id']) {
    if (filter[field] !== undefined && filter[field] !== null && filter[field] !== '') {
      where.push(`${field} = ?`)
      args.push(field === 'kind' ? String(filter[field]) : Number(filter[field]))
    }
  }
  if (filter.source_table) {
    where.push('source_table = ?')
    args.push(String(filter.source_table))
  }
  const limit = clampLimit(filter.limit, 100, 1000)
  const selectContent = filter.include_content === true ? '*' : `id, kind, title, external_ref, mime, source_table, source_id, vuln_id, asset_id, scan_run_id, captured_by, captured_at, sha256, bytes, metadata, created_at`
  const rows = db.prepare(`SELECT ${selectContent} FROM evidence_record ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY captured_at DESC, id DESC LIMIT ?`).all(...args, limit)
  return rows.map((row) => ({
    ...row,
    metadata: row.metadata ? (() => { try { return JSON.parse(row.metadata) } catch { return null } })() : null,
  }))
}
