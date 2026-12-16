/**
 * Web 资产与证据账本边界模块。
 *
 * 模块只接收已打开的 SQLite 句柄，不持有 RedteamStore 状态、不管理连接缓存、
 * 不直接导入 node:sqlite，也不读写宿主文件。
 */
import { createHash } from 'node:crypto'

import { nowIso } from './ip-utils.js'
import { clampLimit, safeUrl } from './store-utils.js'

/**
 * @typedef {import('node:sqlite').DatabaseSync} Database
 * @typedef {{ db(id: string): Database }} WebStore
 * @typedef {Record<string, unknown>} WebFilter
 *
 * @typedef {object} HttpEvidenceInput
 * @property {unknown} [vuln_id]
 * @property {unknown} [asset_id]
 * @property {unknown} [scan_run_id]
 * @property {unknown} [label]
 * @property {unknown} [method]
 * @property {unknown} [url]
 * @property {unknown} [status]
 * @property {unknown} [request]
 * @property {unknown} [response]
 * @property {unknown} [note]
 * @property {unknown} [captured_by]
 * @property {unknown} [captured_at]
 *
 * @typedef {object} EvidenceInput
 * @property {unknown} [kind]
 * @property {unknown} [title]
 * @property {unknown} [content]
 * @property {unknown} [external_ref]
 * @property {unknown} [vuln_id]
 * @property {unknown} [asset_id]
 * @property {unknown} [scan_run_id]
 * @property {unknown} [source_table]
 * @property {unknown} [source_id]
 * @property {unknown} [mime]
 * @property {unknown} [captured_by]
 * @property {unknown} [captured_at]
 * @property {unknown} [metadata]
 */

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function optionalPositiveId(value) {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n <= 0) return null
  return n
}

/**
 * @param {unknown} value
 * @returns {string | number | bigint | Uint8Array | null}
 */
function sqlValue(value) {
  if (value === undefined || value === null) return null
  if (value instanceof Uint8Array || typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return value
  return String(value)
}

/**
 * @param {WebStore} store
 * @param {string} id
 * @param {WebFilter} f
 */
function domainIndex(store, id, f = {}) {
  const db = store.db(id)
  const cidr = typeof f.cidr === 'string' ? f.cidr : null
  const assets = (cidr
    ? db.prepare('SELECT id, ip, segment_cidr, state, primary_name FROM asset WHERE segment_cidr = ? ORDER BY ip_int').all(cidr)
    : db.prepare('SELECT id, ip, segment_cidr, state, primary_name FROM asset ORDER BY ip_int').all())
  const names = db.prepare('SELECT asset_id, name, kind, provenance FROM asset_name').all()
  /** @type {Map<number, Array<Record<string, unknown>>>} */
  const byAsset = new Map()
  for (const n of names) {
    const row = /** @type {Record<string, unknown>} */ (n)
    const assetId = Number(row.asset_id)
    if (!byAsset.has(assetId)) byAsset.set(assetId, [])
    byAsset.get(assetId)?.push(row)
  }
  /** @type {Map<string, Array<Record<string, unknown>>>} */
  const groups = new Map()
  for (const rawAsset of assets) {
    const a = /** @type {Record<string, unknown>} */ (rawAsset)
    const assetId = Number(a.id)
    const assetNames = byAsset.get(assetId) || []
    const domains = new Set()
    if (a.primary_name) domains.add(String(a.primary_name))
    for (const n of assetNames) domains.add(String(n.name))
    if (domains.size === 0) domains.add('(未关联域名)')
    for (const domain of domains) {
      if (!groups.has(domain)) groups.set(domain, [])
      groups.get(domain)?.push({
        id: assetId,
        ip: a.ip,
        segment: a.segment_cidr,
        state: a.state,
        names: assetNames.map((n) => n.name),
      })
    }
  }
  return Array.from(groups.entries())
    .map(([domain, list]) => ({ domain, count: list.length, assets: list }))
    .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain))
}

/**
 * @param {WebStore} store
 * @param {string} id
 * @param {WebFilter} f
 */
function listWeb(store, id, f = {}) {
  const db = store.db(id)
  const rows = db.prepare(`SELECT p.id AS port_id, p.port, p.proto, p.url, p.title, p.banner, p.provenance, p.tool,
      a.id AS asset_id, a.ip, a.segment_cidr, a.primary_name, a.state,
      s.name AS service, s.product, s.version
    FROM port p JOIN asset a ON a.id = p.asset_id
    LEFT JOIN service s ON s.port_id = p.id
    WHERE p.state = 'open' AND (
      p.url IS NOT NULL OR p.title IS NOT NULL
      OR s.name IN ('http', 'https', 'http-proxy', 'ssl/http')
      OR p.port IN (80, 81, 443, 8000, 8001, 8080, 8081, 8082, 8443, 8888, 9090, 7001, 9000, 9443)
    )
    ORDER BY a.ip_int, p.port`).all()
  const cidr = typeof f.cidr === 'string' ? f.cidr : null
  const filtered = cidr
    ? rows.filter((raw) => /** @type {Record<string, unknown>} */ (raw).segment_cidr === cidr)
    : rows
  const limit = clampLimit(f.limit, 500, 2000)
  const limited = filtered.slice(0, limit)
  const items = limited.map((raw) => {
    const r = /** @type {Record<string, unknown>} */ (raw)
    return r.url === null || r.url === undefined ? r : Object.assign({}, r, { url: safeUrl(r.url) })
  })
  return { total: filtered.length, items }
}

/**
 * @param {WebStore} store
 * @param {string} id
 * @param {HttpEvidenceInput} e
 */
function addHttpEvidence(store, id, e = {}) {
  const db = store.db(id)
  const vulnId = optionalPositiveId(e.vuln_id)
  const assetId = optionalPositiveId(e.asset_id)
  const scanRunId = optionalPositiveId(e.scan_run_id)
  if (e.vuln_id != null && vulnId === null) throw new Error('http_evidence.vuln_id 无效')
  const vuln = vulnId === null ? null : /** @type {Record<string, unknown> | undefined} */ (
    db.prepare('SELECT asset_id FROM vuln WHERE id = ?').get(vulnId))
  if (vulnId !== null && !vuln) throw new Error('http_evidence.vuln_id 不存在')
  if (assetId !== null && (!db.prepare('SELECT 1 FROM asset WHERE id = ?').get(assetId))) {
    throw new Error('http_evidence.asset_id 不存在或无效')
  }
  if (vuln?.asset_id != null && assetId != null && Number(vuln.asset_id) !== assetId) {
    throw new Error('http_evidence.asset_id 与 vuln_id 不属于同一资产')
  }
  if (scanRunId !== null && !db.prepare('SELECT 1 FROM scan_run WHERE id = ?').get(scanRunId)) {
    throw new Error('http_evidence.scan_run_id 不存在或无效')
  }
  const resolvedAssetId = assetId ?? (vuln?.asset_id == null ? null : Number(vuln.asset_id))
  const result = db.prepare(`INSERT INTO http_evidence(vuln_id, asset_id, label, method, url, status, request, response, note, captured_by, captured_at, scan_run_id)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    vulnId, resolvedAssetId, sqlValue(e.label), sqlValue(e.method) ?? 'GET', sqlValue(e.url),
    sqlValue(e.status), sqlValue(e.request), sqlValue(e.response), sqlValue(e.note),
    sqlValue(e.captured_by), nowIso(), scanRunId,
  )
  return { id: Number(result.lastInsertRowid), vuln_id: vulnId, asset_id: resolvedAssetId, scan_run_id: scanRunId }
}

/**
 * @param {WebStore} store
 * @param {string} id
 * @param {WebFilter} f
 */
function listHttpEvidence(store, id, f = {}) {
  const db = store.db(id)
  const where = []
  const args = []
  if (f.vuln_id !== undefined && f.vuln_id !== null) {
    where.push('vuln_id = ?')
    args.push(Number(f.vuln_id))
  }
  if (f.asset_id !== undefined && f.asset_id !== null) {
    where.push('asset_id = ?')
    args.push(Number(f.asset_id))
  }
  const clause = where.length ? 'WHERE ' + where.join(' AND ') : ''
  const limit = clampLimit(f.limit, 100, 500)
  return db.prepare(`SELECT * FROM http_evidence ${clause} ORDER BY id DESC LIMIT ?`).all(...args, limit)
    .map((raw) => {
      const e = /** @type {Record<string, unknown>} */ (raw)
      return Object.assign({}, e, { url: safeUrl(e.url) })
    })
}

/**
 * @param {WebStore} store
 * @param {string} id
 * @param {EvidenceInput} input
 */
function addEvidenceRecord(store, id, input = {}) {
  const db = store.db(id)
  const allowedKinds = new Set(['screenshot', 'http_request', 'http_response', 'command_output', 'log', 'file', 'note', 'other'])
  const kind = String(input.kind || 'note').trim().toLowerCase()
  if (!allowedKinds.has(kind)) throw new Error('evidence.kind 不支持')
  const title = String(input.title || '').trim()
  if (!title || title.length > 500) throw new Error('evidence.title 必填且不能超过 500 字符')
  const content = input.content == null ? null : String(input.content)
  const externalRef = input.external_ref == null ? null : String(input.external_ref).trim()
  if (content === null && !externalRef) throw new Error('content 与 external_ref 至少提供一个')
  if (content !== null && Buffer.byteLength(content, 'utf8') > 10 * 1024 * 1024) throw new Error('evidence.content 超过 10 MiB')
  if (externalRef && externalRef.length > 2048) throw new Error('evidence.external_ref 不能超过 2048 字符')

  const positiveId = (/** @type {string} */ name) => {
    const raw = input[/** @type {keyof EvidenceInput} */ (name)]
    const n = optionalPositiveId(raw)
    if (raw !== undefined && raw !== null && raw !== '' && n === null) throw new Error(`evidence.${name} 无效`)
    return n
  }
  const vulnId = positiveId('vuln_id')
  const assetId = positiveId('asset_id')
  const scanRunId = positiveId('scan_run_id')
  const vuln = vulnId === null ? null : /** @type {Record<string, unknown> | undefined} */ (
    db.prepare('SELECT asset_id FROM vuln WHERE id = ?').get(vulnId))
  if (vulnId !== null && !vuln) throw new Error('evidence.vuln_id 不存在')
  if (assetId !== null && !db.prepare('SELECT 1 FROM asset WHERE id = ?').get(assetId)) throw new Error('evidence.asset_id 不存在')
  if (vuln?.asset_id != null && assetId != null && Number(vuln.asset_id) !== assetId) {
    throw new Error('evidence.asset_id 与 vuln_id 不属于同一资产')
  }
  if (scanRunId !== null && !db.prepare('SELECT 1 FROM scan_run WHERE id = ?').get(scanRunId)) throw new Error('evidence.scan_run_id 不存在')
  const resolvedAssetId = assetId ?? (vuln?.asset_id == null ? null : Number(vuln.asset_id))
  const sourceTable = input.source_table == null ? null : String(input.source_table).trim()
  const allowedSources = new Set(['http_evidence', 'shot', 'attack_step', 'attack_file', 'vuln', 'external'])
  if (sourceTable && !allowedSources.has(sourceTable)) throw new Error('evidence.source_table 不支持')
  const sourceId = positiveId('source_id')
  if (sourceTable !== 'external' && sourceTable !== null && sourceId !== null) {
    if (!db.prepare(`SELECT 1 FROM ${sourceTable} WHERE id = ?`).get(sourceId)) {
      throw new Error(`evidence.source_id 在 ${sourceTable} 中不存在`)
    }
  }
  const bytes = content === null ? 0 : Buffer.byteLength(content, 'utf8')
  const digest = createHash('sha256').update(content === null ? String(externalRef) : content, 'utf8').digest('hex')
  const existing = /** @type {Record<string, unknown> | undefined} */ (db.prepare(
    `SELECT id FROM evidence_record WHERE kind = ? AND sha256 = ?
      AND COALESCE(source_table, '') = COALESCE(?, '') AND COALESCE(source_id, 0) = COALESCE(?, 0)`).get(
    kind, digest, sourceTable, sourceId))
  if (existing) return { id: Number(existing.id), duplicate: true, sha256: digest, bytes }
  const metadata = input.metadata == null ? null : JSON.stringify(input.metadata)
  const result = db.prepare(`INSERT INTO evidence_record
    (kind, title, content, external_ref, mime, source_table, source_id, vuln_id, asset_id, scan_run_id,
     captured_by, captured_at, sha256, bytes, metadata, created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    kind, title, content, externalRef, sqlValue(input.mime), sourceTable, sourceId, vulnId, resolvedAssetId, scanRunId,
    sqlValue(input.captured_by), input.captured_at ? String(input.captured_at) : nowIso(), digest, bytes, metadata, nowIso(),
  )
  return { id: Number(result.lastInsertRowid), duplicate: false, sha256: digest, bytes, vuln_id: vulnId, asset_id: resolvedAssetId, scan_run_id: scanRunId }
}

/**
 * @param {WebStore} store
 * @param {string} id
 */
function syncLegacyEvidence(store, id) {
  const db = store.db(id)
  let indexed = 0
  const add = (/** @type {EvidenceInput} */ record) => {
    const result = addEvidenceRecord(store, id, record)
    if (!result.duplicate) indexed += 1
  }
  for (const raw of db.prepare('SELECT * FROM http_evidence ORDER BY id').all()) {
    const row = /** @type {Record<string, any>} */ (raw)
    if (row.request) add({ kind: 'http_request', title: row.label || `HTTP request #${row.id}`, content: row.request, source_table: 'http_evidence', source_id: row.id, vuln_id: row.vuln_id, asset_id: row.asset_id, scan_run_id: row.scan_run_id, captured_by: row.captured_by, captured_at: row.captured_at })
    if (row.response) add({ kind: 'http_response', title: row.label || `HTTP response #${row.id}`, content: row.response, source_table: 'http_evidence', source_id: row.id, vuln_id: row.vuln_id, asset_id: row.asset_id, scan_run_id: row.scan_run_id, captured_by: row.captured_by, captured_at: row.captured_at })
  }
  for (const raw of db.prepare('SELECT * FROM shot ORDER BY id').all()) {
    const row = /** @type {Record<string, any>} */ (raw)
    add({ kind: 'screenshot', title: row.label || `Screenshot #${row.id}`, external_ref: `shots/${row.file}`, mime: row.mime, source_table: 'shot', source_id: row.id, vuln_id: row.vuln_id, asset_id: row.asset_id, captured_by: row.found_by_agent || row.agent, captured_at: row.captured_at || row.created_at, metadata: { bytes: row.bytes, width: row.width, height: row.height, sha256: row.sha256, note: row.note, kind: row.kind } })
  }
  for (const raw of db.prepare('SELECT * FROM attack_step ORDER BY id').all()) {
    const row = /** @type {Record<string, any>} */ (raw)
    if (row.tool) add({ kind: 'command_output', title: `攻击链步骤 #${row.seq || row.id} · ${row.title || '命令'}`, content: row.tool, source_table: 'attack_step', source_id: row.id, vuln_id: row.vuln_id, asset_id: row.asset_id, captured_by: row.recorded_by || row.agent, captured_at: row.recorded_at, metadata: { field: 'tool', stage: row.stage, stage_code: row.stage_code, agent: row.agent } })
    if (row.result) add({ kind: 'log', title: `攻击链步骤 #${row.seq || row.id} · ${row.title || '结果'}`, content: row.result, source_table: 'attack_step', source_id: row.id, vuln_id: row.vuln_id, asset_id: row.asset_id, captured_by: row.recorded_by || row.agent, captured_at: row.recorded_at, metadata: { field: 'result', stage: row.stage, stage_code: row.stage_code, agent: row.agent } })
  }
  return { indexed, total: Number(/** @type {Record<string, unknown>} */ (db.prepare('SELECT COUNT(*) AS n FROM evidence_record').get()).n || 0) }
}

export function createWebEvidenceOperations() {
  return {
    domainIndex,
    listWeb,
    addHttpEvidence,
    listHttpEvidence,
    addEvidenceRecord,
    syncLegacyEvidence,
  }
}
