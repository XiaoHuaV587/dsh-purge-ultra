/**
 * 资产 / 网段 / 发现时间线只读查询边界。
 *
 * 本模块只接收已经打开的靶标 SQLite 句柄，不持有 `RedteamStore` 状态、
 * 不管理句柄缓存、不直接导入 `node:sqlite`、不读写宿主文件；资产写入、
 * 扫描导入、schema 初始化和复杂列表过滤仍由 `store-core.js` 门面层完成。
 */
import { clampLimit, safeUrl } from './store-utils.js'
import { HAS_FTS5, SCOPE_SQL } from './schema.js'
import { scopeOfIp } from './ip-utils.js'

/**
 * 构造资产列表过滤条件；只返回 SQL 片段和绑定参数，不执行查询。
 * @param {Record<string, any>} f - 资产列表过滤条件。
 * @returns {{ clause: string, args: import("node:sqlite").SQLInputValue[] }} WHERE 子句与绑定参数。
 */
export function buildAssetFilter(f = {}) {
  const where = []
  /** @type {import("node:sqlite").SQLInputValue[]} */
  const args = []
  if (f.cidr) { where.push('a.segment_cidr = ?'); args.push(f.cidr) }
  if (f.state) { where.push('a.state = ?'); args.push(f.state) }
  if (f.ip) { where.push('a.ip = ?'); args.push(f.ip) }
  if (f.port) { where.push('EXISTS (SELECT 1 FROM port p WHERE p.asset_id = a.id AND p.port = ?)'); args.push(Number(f.port)) }
  if (f.service) {
    where.push('EXISTS (SELECT 1 FROM port p JOIN service s ON s.port_id = p.id WHERE p.asset_id = a.id AND (s.name LIKE ? OR s.product LIKE ?))')
    args.push(`%${f.service}%`, `%${f.service}%`)
  }
  if (f.fingerprint) {
    where.push('EXISTS (SELECT 1 FROM fingerprint fp WHERE fp.asset_id = a.id AND (fp.product LIKE ? OR fp.vendor LIKE ? OR fp.category LIKE ?))')
    args.push(`%${f.fingerprint}%`, `%${f.fingerprint}%`, `%${f.fingerprint}%`)
  }
  if (f.provenance) {
    where.push('EXISTS (SELECT 1 FROM port p WHERE p.asset_id = a.id AND p.provenance = ?)')
    args.push(f.provenance)
  }
  if (f.priority) { where.push('a.priority = ?'); args.push(f.priority) }
  if (f.test_status) {
    const list = String(f.test_status).split(',').map((x) => x.trim()).filter(Boolean)
    if (list.length > 1) {
      where.push(`COALESCE(a.test_status, 'untested') IN (${list.map(() => '?').join(',')})`)
      args.push(...list)
    } else {
      where.push("COALESCE(a.test_status, 'untested') = ?")
      args.push(f.test_status)
    }
  }
  if (f.scope) {
    where.push(`COALESCE(a.scope, (${SCOPE_SQL})) = ?`)
    args.push(f.scope)
  }
  if (f.q) {
    const terms = String(f.q).split(/\s+/).filter(Boolean)
    if (terms.length) {
      if (HAS_FTS5) {
        const matchOk = terms.every((t) => {
          const s = String(t).trim()
          return s.length > 0 && /[0-9A-Za-z\u00a1-\uffff]/.test(s)
        })
        if (matchOk) {
          where.push('(a.id IN (SELECT CAST(asset_id AS INTEGER) FROM asset_fts WHERE asset_fts MATCH ?)'
            + ' OR a.primary_name LIKE ?)')
          args.push(terms.map((t) => `"${String(t).replace(/"/g, '""')}"*`).join(' AND '), '%' + String(f.q) + '%')
        } else {
          where.push('a.primary_name LIKE ?')
          args.push('%' + String(f.q) + '%')
        }
      } else {
        const sub = [
          'EXISTS(SELECT 1 FROM asset_name n WHERE n.asset_id = a.id AND n.name LIKE ?)',
          'EXISTS(SELECT 1 FROM port p WHERE p.asset_id = a.id AND (p.banner LIKE ? OR p.title LIKE ? OR p.url LIKE ?))',
          'EXISTS(SELECT 1 FROM service s JOIN port p2 ON p2.id = s.port_id WHERE p2.asset_id = a.id'
            + ' AND (s.name LIKE ? OR s.product LIKE ? OR s.version LIKE ?))',
          'EXISTS(SELECT 1 FROM fingerprint f WHERE f.asset_id = a.id'
            + ' AND (f.vendor LIKE ? OR f.product LIKE ? OR f.version LIKE ? OR f.category LIKE ?))',
        ]
        /** @param {string} t */
        const binds = (t) => ['%' + t + '%', '%' + t + '%', '%' + t + '%', '%' + t + '%',
          '%' + t + '%', '%' + t + '%', '%' + t + '%',
          '%' + t + '%', '%' + t + '%', '%' + t + '%', '%' + t + '%']
        for (const t of terms) {
          where.push('(a.ip LIKE ? OR a.primary_name LIKE ? OR ' + sub.join(' OR ') + ')')
          args.push('%' + t + '%', '%' + t + '%', ...binds(t))
        }
      }
    }
  }
  return { clause: where.length ? 'WHERE ' + where.join(' AND ') : '', args }
}

/**
 * 查询资产列表并应用既有过滤、排序与分页口径。
 * @param {import("node:sqlite").DatabaseSync} db - 已打开的靶标数据库句柄。
 * @param {Record<string, any>} [filter] - 资产列表过滤、排序和分页参数。
 * @returns {{ total: number, sort: string, rows: object[] }} 总数、排序名和当前页资产行。
 */
export function queryAssetRows(db, filter = {}) {
  const { clause, args } = buildAssetFilter(filter)
  const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM asset a ${clause}`).get(...args)?.n || 0)
  const limit = clampLimit(filter.limit, 200, 2000)
  const offset = Number(filter.offset) || 0
  const openPorts = "COALESCE((SELECT COUNT(*) FROM port p WHERE p.asset_id = a.id AND p.state = 'open'), 0)"
  /* 排序规则保持与 store-core 门面原实现一致。 */
  const sort = filter.sort || 'priority'
  let orderBy = 'a.ip_int'
  if (sort === 'ports') orderBy = `${openPorts} DESC, a.ip_int`
  else if (sort === 'discovered') orderBy = `COALESCE(a.discovered_at, a.first_seen, '') DESC, a.id DESC`
  else if (sort === 'todo') {
    orderBy = `CASE COALESCE(a.test_status, 'untested')
        WHEN 'untested' THEN 0 WHEN 'testing' THEN 1 WHEN 'tested' THEN 2
        WHEN 'blocked' THEN 3 WHEN 'abandoned' THEN 4 WHEN 'no_surface' THEN 5 ELSE 6 END,
      CASE COALESCE(a.priority, '') WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END,
      ${openPorts} DESC, a.ip_int`
  } else if (sort === 'priority') {
    orderBy = `CASE COALESCE(a.priority, '') WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END,
      CASE COALESCE(a.test_status, 'untested')
        WHEN 'untested' THEN 0 WHEN 'testing' THEN 1 WHEN 'tested' THEN 2
        WHEN 'blocked' THEN 3 WHEN 'abandoned' THEN 4 WHEN 'no_surface' THEN 5 ELSE 6 END,
      ${openPorts} DESC, a.ip_int`
  }
  const rows = db.prepare(`SELECT a.* FROM asset a ${clause} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
    .all(...args, limit, offset)
  return { total, sort, rows }
}

/**
 * 读取资产发现时间线。
 * @param {import("node:sqlite").DatabaseSync} db - 已打开的靶标数据库句柄。
 * @param {Record<string, any>} [filter] - 时间线过滤条件。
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
 * @param {import("node:sqlite").DatabaseSync} db - 已打开的靶标数据库句柄。
 * @returns {object} 网段、资产、端口、服务、指纹、漏洞、凭据等计数。
 */
export function collectCoreStats(db) {
  /** @param {string} sql */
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
 * @param {import("node:sqlite").DatabaseSync} db - 已打开的靶标数据库句柄。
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
 * @param {import("node:sqlite").DatabaseSync} db - 已打开的靶标数据库句柄。
 * @param {Array<number|string>} [ids] - 资产 id 列表。
 * @returns {{ ports: Map<number, any[]>, fingerprints: Map<number, any[]>, names: Map<number, any[]> }} 按资产 id 分组的子记录。
 */
export function loadAssetChildren(db, ids = []) {
  /** @type {Map<number, any[]>} */
  const ports = new Map()
  /** @type {Map<number, any[]>} */
  const fingerprints = new Map()
  /** @type {Map<number, any[]>} */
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
    ports.get(key)?.push(Object.assign({}, row, { url: safeUrl(row.url) }))
  }
  for (const row of db.prepare(`SELECT asset_id, category, vendor, product, version, evidence, provenance
      FROM fingerprint WHERE asset_id IN (${placeholders}) ORDER BY asset_id, id`).all(...list)) {
    const key = Number(row.asset_id)
    if (!fingerprints.has(key)) fingerprints.set(key, [])
    fingerprints.get(key)?.push(row)
  }
  for (const row of db.prepare(`SELECT asset_id, name, kind, provenance
      FROM asset_name WHERE asset_id IN (${placeholders}) ORDER BY asset_id, id`).all(...list)) {
    const key = Number(row.asset_id)
    if (!names.has(key)) names.set(key, [])
    names.get(key)?.push(row)
  }
  return { ports, fingerprints, names }
}

/**
 * 读取单个资产的观察记录。
 * @param {import("node:sqlite").DatabaseSync} db - 已打开的靶标数据库句柄。
 * @param {number|string} assetId - 资产 id。
 * @returns {object[]} 最近 200 条观察，按采集时间倒序。
 */
export function loadAssetObservations(db, assetId) {
  return db.prepare(`SELECT attr, value, provenance, tool, collected_at FROM observation
    WHERE entity_kind = 'asset' AND entity_id = ? ORDER BY collected_at DESC LIMIT 200`).all(Number(assetId))
}

/**
 * 读取与资产相连的边；资产可以是边的起点或终点。
 * @param {import("node:sqlite").DatabaseSync} db - 已打开的靶标数据库句柄。
 * @param {number|string} assetId - 资产 id。
 * @returns {object[]} 相关边。
 */
export function loadAssetEdges(db, assetId) {
  const id = String(assetId)
  return db.prepare(`SELECT src_kind, src_id, dst_kind, dst_id, relation, confidence FROM edge
    WHERE (src_kind = 'asset' AND src_id = ?) OR (dst_kind = 'asset' AND dst_id = ?)`).all(id, id)
}

/**
 * 生成靶标网络图的只读投影。
 * @param {import("node:sqlite").DatabaseSync} db - 已打开的靶标数据库句柄。
 * @param {Record<string, any>} [filter] - 可选网段过滤器。
 * @returns {{ nodes: object[], edges: object[] }} 图节点与关系。
 */
export function projectAssetGraph(db, filter = {}) {
  /** @type {any[]} */
  const nodes = []
  /** @type {any[]} */
  const edges = []
  const seen = new Set()
  /** @param {any} node */
  const push = (node) => { if (!seen.has(node.id)) { seen.add(node.id); nodes.push(node) } }
  const segments = filter.cidr
    ? db.prepare('SELECT * FROM segment WHERE cidr = ?').all(filter.cidr)
    : db.prepare('SELECT * FROM segment').all()
  for (const segment of segments) {
    push({ id: `seg:${segment.cidr}`, kind: 'segment', label: segment.cidr, meta: { org: segment.org, asn: segment.asn } })
    for (const asset of db.prepare('SELECT * FROM asset WHERE segment_cidr = ? ORDER BY ip_int').all(segment.cidr)) {
      const nodeId = `asset:${asset.id}`
      const ports = db.prepare("SELECT COUNT(*) AS n FROM port WHERE asset_id = ? AND state = 'open'").get(asset.id)?.n
      push({ id: nodeId, kind: 'asset', label: asset.ip, meta: { state: asset.state, name: asset.primary_name, ports, segment: asset.segment_cidr } })
      edges.push({ source: `seg:${segment.cidr}`, target: nodeId, relation: 'contains' })
      for (const port of db.prepare('SELECT id, port, proto, provenance FROM port WHERE asset_id = ? AND state = ?').all(asset.id, 'open')) {
        const portId = `port:${port.id}`
        push({ id: portId, kind: 'port', label: `${port.port}/${port.proto}`, meta: { provenance: port.provenance, asset: asset.ip } })
        edges.push({ source: nodeId, target: portId, relation: 'exposes' })
      }
      if (asset.primary_name) {
        const domainId = `name:${asset.primary_name}`
        push({ id: domainId, kind: 'domain', label: asset.primary_name, meta: {} })
        edges.push({ source: domainId, target: nodeId, relation: 'resolves' })
      }
    }
  }
  return { nodes, edges }
}

/**
 * 组装单个资产行。
 * @param {import("node:sqlite").DatabaseSync} db - 已打开的靶标数据库句柄。
 * @param {Record<string, any>} asset - asset 表原始行。
 * @param {{ports: Map<number, any[]>, fingerprints: Map<number, any[]>, names: Map<number, any[]>}|null} [children] - 可选的预取子记录。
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
