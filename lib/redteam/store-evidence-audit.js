/**
 * 证据审计只读 SQL 快照边界。
 *
 * 本模块只负责从已经打开的知识库 SQLite 句柄读取审计所需行和统计；
 * 不持有 `RedteamStore` 状态、不管理句柄缓存、不直接导入 `node:sqlite`、
 * 不读写外部证据文件。文件存在性、外部文件哈希和路径安全检查由
 * `store-evidence-integrity.js` 执行。
 */

/** @typedef {Record<string, import('node:sqlite').SQLOutputValue>} AuditRow */

/**
 * @param {import('node:sqlite').StatementSync} statement
 * @returns {number}
 */
function readCount(statement) {
  const n = statement.get()?.n
  if (typeof n !== 'number' && typeof n !== 'bigint') throw new Error('证据审计未返回有效计数')
  const count = Number(n)
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('证据审计计数超出有效范围')
  return count
}

/**
 * 读取证据审计所需的 SQL 快照。
 * @param {import('node:sqlite').DatabaseSync} db - 已打开的靶标数据库句柄。
 * @returns {{ totals: AuditRow, byKind: AuditRow[], emptyContent: AuditRow[],
 *   evidenceRows: AuditRow[], legacy: { http_evidence: number, shots: number, attack_steps: number } }}
 */
export function collectEvidenceAuditSnapshot(db) {
  const totals = db.prepare(`SELECT COUNT(*) AS total, COUNT(DISTINCT sha256) AS unique_hashes,
    SUM(CASE WHEN content IS NULL AND external_ref IS NULL THEN 1 ELSE 0 END) AS missing_payload,
    SUM(CASE WHEN vuln_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM vuln v WHERE v.id=evidence_record.vuln_id) THEN 1 ELSE 0 END) AS dangling_vuln,
    SUM(CASE WHEN asset_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM asset a WHERE a.id=evidence_record.asset_id) THEN 1 ELSE 0 END) AS dangling_asset,
    SUM(CASE WHEN scan_run_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM scan_run s WHERE s.id=evidence_record.scan_run_id) THEN 1 ELSE 0 END) AS dangling_scan
    FROM evidence_record`).get()
  if (!totals) throw new Error("证据审计未返回汇总行")
  const byKind = db.prepare('SELECT kind, COUNT(*) AS count, SUM(bytes) AS bytes FROM evidence_record GROUP BY kind ORDER BY kind').all()
  const emptyContent = db.prepare(`SELECT id, kind, title FROM evidence_record WHERE (content IS NULL AND external_ref IS NULL) OR sha256 IS NULL OR length(sha256) <> 64 ORDER BY id LIMIT 100`).all()
  const evidenceRows = db.prepare('SELECT id, kind, content, external_ref, sha256, source_table, source_id, metadata FROM evidence_record ORDER BY id').all()
  const legacy = {
    http_evidence: readCount(db.prepare('SELECT COUNT(*) AS n FROM http_evidence')),
    shots: readCount(db.prepare('SELECT COUNT(*) AS n FROM shot')),
    attack_steps: readCount(db.prepare('SELECT COUNT(*) AS n FROM attack_step')),
  }
  return { totals, byKind, emptyContent, evidenceRows, legacy }
}
