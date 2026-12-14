/**
 * 证据审计只读 SQL 快照边界。
 *
 * 本模块只负责从已经打开的知识库 SQLite 句柄读取审计所需行和统计；
 * 不持有 `RedteamStore` 状态、不管理句柄缓存、不直接导入 `node:sqlite`、
 * 不读写外部证据文件。文件存在性、外部文件哈希和路径安全检查仍留在
 * `store-core.js` 门面层。
 */

/**
 * 读取证据审计所需的 SQL 快照。
 * @param {import('node:sqlite').DatabaseSync} db - 已打开的靶标数据库句柄。
 * @returns {object} 审计快照。
 * @property {object} totals - 证据总数、唯一哈希和悬挂关联统计（SQL 原始值）。
 * @property {object[]} byKind - 按证据类型聚合的数量与字节数。
 * @property {object[]} emptyContent - 缺正文、缺哈希或哈希长度异常的前 100 条记录。
 * @property {object[]} evidenceRows - 完整性校验所需的证据行，按 id 升序。
 * @property {object} legacy - 老库 `http_evidence`、`shot`、`attack_step` 残留计数。
 */
export function collectEvidenceAuditSnapshot(db) {
  const totals = db.prepare(`SELECT COUNT(*) AS total, COUNT(DISTINCT sha256) AS unique_hashes,
    SUM(CASE WHEN content IS NULL AND external_ref IS NULL THEN 1 ELSE 0 END) AS missing_payload,
    SUM(CASE WHEN vuln_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM vuln v WHERE v.id=evidence_record.vuln_id) THEN 1 ELSE 0 END) AS dangling_vuln,
    SUM(CASE WHEN asset_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM asset a WHERE a.id=evidence_record.asset_id) THEN 1 ELSE 0 END) AS dangling_asset,
    SUM(CASE WHEN scan_run_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM scan_run s WHERE s.id=evidence_record.scan_run_id) THEN 1 ELSE 0 END) AS dangling_scan
    FROM evidence_record`).get()
  const byKind = db.prepare('SELECT kind, COUNT(*) AS count, SUM(bytes) AS bytes FROM evidence_record GROUP BY kind ORDER BY kind').all()
  const emptyContent = db.prepare(`SELECT id, kind, title FROM evidence_record WHERE (content IS NULL AND external_ref IS NULL) OR sha256 IS NULL OR length(sha256) <> 64 ORDER BY id LIMIT 100`).all()
  const evidenceRows = db.prepare('SELECT id, kind, content, external_ref, sha256, source_table, source_id, metadata FROM evidence_record ORDER BY id').all()
  const legacy = {
    http_evidence: Number(db.prepare('SELECT COUNT(*) AS n FROM http_evidence').get().n || 0),
    shots: Number(db.prepare('SELECT COUNT(*) AS n FROM shot').get().n || 0),
    attack_steps: Number(db.prepare('SELECT COUNT(*) AS n FROM attack_step').get().n || 0),
  }
  return { totals, byKind, emptyContent, evidenceRows, legacy }
}
