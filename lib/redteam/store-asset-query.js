/**
 * 资产 / 网段 / 发现时间线只读查询边界。
 *
 * 本模块只接收已经打开的靶标 SQLite 句柄，不持有 `RedteamStore` 状态、
 * 不管理句柄缓存、不直接导入 `node:sqlite`、不读写宿主文件；资产写入、
 * 扫描导入、schema 初始化和复杂列表过滤仍由 `store-core.js` 门面层完成。
 */
import { clampLimit, safeUrl } from './store-utils.js'
import { SCOPE_SQL } from './schema.js'
import { scopeOfIp } from './ip-utils.js'

/**
 * 读取资产发现时间线。
 * @param {object} db - 已打开的靶标数据库句柄。
 * @param {object} [filter] - 时间线过滤条件。
 * @param {number} [filter.limit] - 最近资产条数。
 * @param {string} [filter.day] - 本地日期，格式 YYYY-MM-DD。
 * @returns {{ days: object[], day: string, dayTotal: number, recent: object[], span: object }} 时间线结果。
 */
export function discoveryTimeline(db, filter = {}) {
  const limit = clampLimit(filter.limit, 50, 500)
  const dayExpr = `date(COALESCE(NULLIF(discovered_at,''), NULLIF(first_seen,''), 'now'), 'localtime')`
  const day = typeof filter.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(filter.day.trim()) ? filter.day.trim() : ''
  const days = db.prepare(`SELECT ${dayExpr} AS day,
        COUNT(*) AS assets,
        SUM(CASE WHEN COALESCE(scope, (${SCOPE_SQL})) = 'internal' THEN 1 ELSE 0 END) AS internal,
        SUM(CASE WHEN COALESCE(scope, (${SCOPE_SQL})) = 'external' THEN 1 ELSE 0 END) AS external
      FROM asset GROUP BY day ORDER BY day DESC`).all()
  const recent = db.prepare(`SELECT id, ip, segment_cidr, state, primary_name, discovered_at, first_seen, last_seen,
        COALESCE(scope, (${SCOPE_SQL})) AS scope, priority,
        (SELECT COUNT(*) FROM port p WHERE p.asset_id = asset.id AND p.state = 'open') AS open_ports
      FROM asset ${day ? `WHERE ${dayExpr} = ?` : ''}
      ORDER BY COALESCE(NULLIF(discovered_at,''), NULLIF(first_seen,''), '') DESC, id DESC LIMIT ?`).all(...(day ? [day, limit] : [limit]))
  const span = db.prepare(`SELECT MIN(COALESCE(NULLIF(discovered_at,''), NULLIF(first_seen,''), '')) AS first,
        MAX(COALESCE(NULLIF(discovered_at,''), NULLIF(first_seen,''), '')) AS last, COUNT(*) AS total FROM asset`).get() || {}
  const dayTotal = day === '' ? 0 : Number((days.find((d) => d.day === day) || {}).assets || 0)
  return {
    days: days.map((d) => Object.assign({}, d, { day: d.day || '(未知时间)' })),
    day,
    dayTotal,
    recent,
    span: { first: span.first || null, last: span.last || null, total: span.total || 0 },
  }
}

/**
 * 读取靶标核心计数。
 * @param {object} db - 已打开的靶标数据库句柄。
 * @returns {object} 网段、资产、端口、服务、指纹、漏洞、凭据等计数。
 */
export function collectCoreStats(db) {
  const one = (sql) => Object.values(db.prepare(sql).get() || {})[0] ?? 0
  return {
    segments: one('SELECT COUNT(*) FROM segment'),
    assets: one('SELECT COUNT(*) FROM asset'),
    liveAssets: one("SELECT COUNT(*) FROM asset WHERE state = 'live'"),
    openPorts: one("SELECT COUNT(*) FROM port WHERE state = 'open'"),
    services: one('SELECT COUNT(*) FROM service'),
    fingerprints: one('SELECT COUNT(*) FROM fingerprint'),
    passiveSignals: one("SELECT COUNT(*) FROM observation WHERE provenance = 'passive'"),
    activeSignals: one("SELECT COUNT(*) FROM observation WHERE provenance = 'active'"),
    vulns: one('SELECT COUNT(*) FROM vuln'),
    credentials: one('SELECT COUNT(*) FROM credential'),
    accesses: one('SELECT COUNT(*) FROM access_session'),
    untestedAssets: one("SELECT COUNT(*) FROM asset WHERE COALESCE(test_status, 'untested') = 'untested'"),
    blockedAssets: one("SELECT COUNT(*) FROM asset WHERE COALESCE(test_status, '') = 'blocked' OR blocked_count > 0"),
  }
}

/**
 * 读取网段汇总行。
 * @param {object} db - 已打开的靶标数据库句柄。
 * @returns {object[]} 网段统计，包含资产数、开放端口数和内外网归属。
 */
export function listSegmentRows(db) {
  const rows = db.prepare(`
      SELECT s.cidr, s.org, s.asn, s.country, s.city, s.source,
        (SELECT COUNT(*) FROM asset a WHERE a.segment_cidr = s.cidr) AS assets,
        (SELECT COUNT(*) FROM asset a WHERE a.segment_cidr = s.cidr AND a.state = 'live') AS live,
        (SELECT COUNT(*) FROM port p JOIN asset a ON a.id = p.asset_id WHERE a.segment_cidr = s.cidr AND p.state = 'open') AS open_ports,
        (SELECT COUNT(*) FROM port p JOIN asset a ON a.id = p.asset_id WHERE a.segment_cidr = s.cidr AND p.provenance = 'passive') AS passive_ports,
        (SELECT COUNT(*) FROM port p JOIN asset a ON a.id = p.asset_id WHERE a.segment_cidr = s.cidr AND p.provenance = 'active') AS active_ports
      FROM segment s ORDER BY assets DESC, s.cidr`).all()
  return rows.map((r) => Object.assign({}, r, { scope: scopeOfIp(String(r.cidr || '').split('/')[0]) }))
}

/**
 * 批量读取资产端口、指纹和名称。
 * @param {object} db - 已打开的靶标数据库句柄。
 * @param {Array<number|string>} [ids] - 资产 id 列表。
 * @returns {{ ports: Map, fingerprints: Map, names: Map }} 按资产 id 分组的子记录。
 */
export function loadAssetChildren(db, ids = []) {
  const ports = new Map()
  const fingerprints = new Map()
  const names = new Map()
  const list = Array.from(new Set(ids.filter((x) => x !== null && x !== undefined))).map(Number)
  if (list.length === 0) return { ports, fingerprints, names }
  const placeholders = list.map(() => '?').join(',')
  for (const row of db.prepare(`SELECT p.asset_id, p.port, p.proto, p.state, p.provenance, p.banner, p.url, p.title,
        s.name AS service, s.product, s.version
      FROM port p LEFT JOIN service s ON s.port_id = p.id
      WHERE p.asset_id IN (${placeholders}) ORDER BY p.asset_id, p.port`).all(...list)) {
    const key = Number(row.asset_id)
    if (!ports.has(key)) ports.set(key, [])
    ports.get(key).push(Object.assign({}, row, { url: safeUrl(row.url) }))
  }
  for (const row of db.prepare(`SELECT asset_id, category, vendor, product, version, evidence, provenance
      FROM fingerprint WHERE asset_id IN (${placeholders}) ORDER BY asset_id, id`).all(...list)) {
    const key = Number(row.asset_id)
    if (!fingerprints.has(key)) fingerprints.set(key, [])
    fingerprints.get(key).push(row)
  }
  for (const row of db.prepare(`SELECT asset_id, name, kind, provenance
      FROM asset_name WHERE asset_id IN (${placeholders}) ORDER BY asset_id, id`).all(...list)) {
    const key = Number(row.asset_id)
    if (!names.has(key)) names.set(key, [])
    names.get(key).push(row)
  }
  return { ports, fingerprints, names }
}

/**
 * 读取单个资产的观察记录。
 * @param {object} db - 已打开的靶标数据库句柄。
 * @param {number|string} assetId - 资产 id。
 * @returns {object[]} 最近 200 条观察，按采集时间倒序。
 */
export function loadAssetObservations(db, assetId) {
  return db.prepare(`SELECT attr, value, provenance, tool, collected_at FROM observation
    WHERE entity_kind = 'asset' AND entity_id = ? ORDER BY collected_at DESC LIMIT 200`).all(Number(assetId))
}

/**
 * 读取与资产相连的边；资产可以是边的起点或终点。
 * @param {object} db - 已打开的靶标数据库句柄。
 * @param {number|string} assetId - 资产 id。
 * @returns {object[]} 相关边。
 */
export function loadAssetEdges(db, assetId) {
  const id = String(assetId)
  return db.prepare(`SELECT src_kind, src_id, dst_kind, dst_id, relation, confidence FROM edge
    WHERE (src_kind = 'asset' AND src_id = ?) OR (dst_kind = 'asset' AND dst_id = ?)`).all(id, id)
}

/**
 * 组装单个资产行。
 * @param {object} db - 已打开的靶标数据库句柄。
 * @param {object} asset - asset 表原始行。
 * @param {object|null} [children] - 可选的预取子记录。
 * @returns {object} 资产详情行。
 */
export function buildAssetRow(db, asset, children = null) {
  let ports
  let fingerprints
  let names
  if (children !== null) {
    const key = Number(asset.id)
    ports = children.ports.get(key) || []
    fingerprints = children.fingerprints.get(key) || []
    names = children.names.get(key) || []
  } else {
    ports = db.prepare(`SELECT p.port, p.proto, p.state, p.provenance, p.banner, p.url, p.title,
          s.name AS service, s.product, s.version
        FROM port p LEFT JOIN service s ON s.port_id = p.id
        WHERE p.asset_id = ? ORDER BY p.port`).all(asset.id)
        .map((p) => Object.assign({}, p, { url: safeUrl(p.url) }))
    fingerprints = db.prepare('SELECT category, vendor, product, version, evidence, provenance FROM fingerprint WHERE asset_id = ?').all(asset.id)
    names = db.prepare('SELECT name, kind, provenance FROM asset_name WHERE asset_id = ?').all(asset.id)
  }
  return {
    id: asset.id, ip: asset.ip, segment_cidr: asset.segment_cidr, state: asset.state,
    primary_name: asset.primary_name, first_seen: asset.first_seen, last_seen: asset.last_seen,
    discovered_at: asset.discovered_at || asset.first_seen || null,
    test_status: asset.test_status || 'untested', test_notes: asset.test_notes || '',
    test_surface: asset.test_surface || '', test_updated_at: asset.test_updated_at || null,
    test_updated_by: asset.test_updated_by || null, blocked_count: asset.blocked_count || 0,
    priority: asset.priority || null, potential: asset.potential || '', assess_reason: asset.assess_reason || '',
    assessed_at: asset.assessed_at || null, assessed_by: asset.assessed_by || null,
    scope: asset.scope || scopeOfIp(asset.ip),
    open_ports: ports.filter((p) => p.state === 'open').length,
    ports, fingerprints, names,
    passive: ports.filter((p) => p.provenance === 'passive').length,
    active: ports.filter((p) => p.provenance === 'active').length,
  }
}
