/**
 * 全局 POC/EXP 知识库的只读查询与统计边界。
 *
 * 本模块只接收已经打开的知识库 SQLite 句柄，不持有 `RedteamStore` 状态、
 * 不管理句柄缓存、不直接导入 `node:sqlite`、不读写 POC 文件；写入、文件落盘、
 * 路径安全和句柄生命周期仍留在 `store-core.js` 门面层。
 */
import { POC_CATEGORIES, pocCategoryName } from './schema.js'
import { clampLimit } from './store-utils.js'

/**
 * 按数字 id 或 code 解析 POC 行。
 * @param {import('node:sqlite').DatabaseSync} db - 已打开的知识库句柄。
 * @param {number|string} key - POC id 或 code。
 * @returns {{id: number}|undefined} 命中行；不存在时返回 undefined。
 */
export function resolvePocRow(db, key) {
  if (typeof key === 'number') return /** @type {{id: number}|undefined} */ (db.prepare('SELECT id FROM poc WHERE id = ?').get(key))
  return /** @type {{id: number}|undefined} */ (db.prepare('SELECT id FROM poc WHERE code = ?').get(String(key)))
}

/**
 * 查询 POC 历史事件。
 * @param {import('node:sqlite').DatabaseSync} db - 已打开的知识库句柄。
 * @param {number|string} key - POC id 或 code。
 * @param {{limit?:number}} [options] - `{ limit }`。
 * @returns {object[]} 历史事件，新事件在前。
 */
export function listPocHistory(db, key, options = {}) {
  const row = resolvePocRow(db, key)
  if (!row) return []
  const limit = clampLimit(options.limit, 50, 200)
  return db.prepare('SELECT * FROM poc_history WHERE poc_id = ? ORDER BY id DESC LIMIT ?').all(row.id, limit)
}

/**
 * 查询 POC 复用记录。
 * @param {import('node:sqlite').DatabaseSync} db - 已打开的知识库句柄。
 * @param {number|string} key - POC id 或 code。
 * @param {{limit?:number}} [options] - `{ limit }`。
 * @returns {object[]} 复用记录，新记录在前。
 */
export function listPocUsage(db, key, options = {}) {
  const row = resolvePocRow(db, key)
  if (!row) return []
  const limit = clampLimit(options.limit, 50, 200)
  return db.prepare('SELECT * FROM poc_usage WHERE poc_id = ? ORDER BY id DESC LIMIT ?').all(row.id, limit)
}

/**
 * 查询 POC 关联引用。
 * @param {import('node:sqlite').DatabaseSync} db - 已打开的知识库句柄。
 * @param {number|string} key - POC id 或 code。
 * @returns {object[]} 引用记录，新记录在前。
 */
export function listPocReferences(db, key) {
  const row = resolvePocRow(db, key)
  if (!row) return []
  return db.prepare('SELECT * FROM poc_reference WHERE poc_id = ? ORDER BY id DESC LIMIT 200').all(row.id)
}

/**
 * 检索 POC 知识库；FTS5 不可用或未命中时退化到 LIKE。
 * @param {import('node:sqlite').DatabaseSync} db - 已打开的知识库句柄。
 * @param {object} [f] - 检索条件。
 * @param {string} [f.query] - `q` 的兼容别名。
 * @param {string} [f.q] - 全文或子串关键词。
 * @param {string} [f.cve] - CVE 模糊过滤。
 * @param {string} [f.component] - 组件模糊过滤。
 * @param {string} [f.kind] - 类型过滤。
 * @param {string} [f.category] - 归类过滤，逗号分隔多个值。
 * @param {string} [f.engagement] - 来源靶标过滤。
 * @param {string} [f.asset_target] - 发现资产过滤。
 * @param {string} [f.language] - 语言过滤。
 * @param {string} [f.source] - 来源过滤。
 * @param {string} [f.lifecycle_status] - 生命周期状态过滤。
 * @param {string} [f.tested_versions] - 测试版本模糊过滤。
 * @param {string} [f.source_revision] - 来源版本模糊过滤。
 * @param {string} [f.tag] - 标签模糊过滤。
 * @param {boolean|number} [f.verified] - 只看已验证。
 * @param {number} [f.limit] - 返回条数上限。
 * @returns {object[]} POC 摘要列表。
 */
export function searchPocs(db, f = {}) {
  const where = []
  const args = []
  const q = String(f.q || f.query || '').trim()
  if (q !== '') {
    const match = q.split(/\s+/).filter(Boolean).map((t) => '"' + t.replace(/"/g, '') + '"').join(' AND ')
    /** @type {number[]} */
    let ids = []
    try {
      ids = db.prepare('SELECT poc_id FROM poc_fts WHERE poc_fts MATCH ? LIMIT 200').all(match).map((r) => Number(r.poc_id))
    } catch { ids = [] }
    if (ids.length === 0) {
      const like = '%' + q + '%'
      ids = db.prepare(`SELECT id FROM poc WHERE title LIKE ? OR cve LIKE ? OR component LIKE ?
        OR versions LIKE ? OR tags LIKE ? OR description LIKE ? OR content LIKE ? LIMIT 200`)
        .all(like, like, like, like, like, like, like).map((r) => Number(r.id))
    }
    if (ids.length === 0) return []
    where.push(`id IN (${ids.map(() => '?').join(',')})`)
    args.push(...ids)
  }
  if (f.cve) { where.push('cve LIKE ?'); args.push('%' + String(f.cve) + '%') }
  if (f.component) { where.push('component LIKE ?'); args.push('%' + String(f.component) + '%') }
  if (f.kind) { where.push('kind = ?'); args.push(String(f.kind)) }
  if (f.category) {
    const list = String(f.category).split(',').map((x) => x.trim()).filter(Boolean)
    if (list.length > 1) { where.push(`COALESCE(NULLIF(category, ''), 'other') IN (${list.map(() => '?').join(',')})`); args.push(...list) }
    else if (list.length === 1) { where.push("COALESCE(NULLIF(category, ''), 'other') = ?"); args.push(list[0]) }
  }
  if (f.engagement) {
    where.push('(engagement_id = ? OR engagement_name LIKE ?)')
    args.push(String(f.engagement), '%' + String(f.engagement) + '%')
  }
  if (f.asset_target) { where.push('asset_target LIKE ?'); args.push('%' + String(f.asset_target) + '%') }
  if (f.language) { where.push('language = ?'); args.push(String(f.language)) }
  if (f.source) { where.push('source = ?'); args.push(String(f.source)) }
  if (f.lifecycle_status) { where.push('lifecycle_status = ?'); args.push(String(f.lifecycle_status)) }
  if (f.tested_versions) { where.push('tested_versions LIKE ?'); args.push('%' + String(f.tested_versions) + '%') }
  if (f.source_revision) { where.push('source_revision LIKE ?'); args.push('%' + String(f.source_revision) + '%') }
  if (f.tag) { where.push('tags LIKE ?'); args.push('%' + String(f.tag) + '%') }
  if (f.verified === true || f.verified === 1) where.push('verified = 1')
  const clause = where.length ? 'WHERE ' + where.join(' AND ') : ''
  const limit = clampLimit(f.limit, 200, 1000)
  return db.prepare(`SELECT id, code, title, kind, category, cve, component, versions, severity, language, source, source_url,
      description, usage, path, verified, verified_note, hit_count, used_on, tags,
      engagement_id, engagement_name, asset_target, found_by_agent, created_by, created_at, updated_at,
      lifecycle_status, tested_versions, source_revision, last_reviewed_at, review_note,
      LENGTH(COALESCE(content, '')) AS content_bytes,
      CASE WHEN COALESCE(content, '') = '' THEN 0 ELSE 1 END AS has_content
    FROM poc ${clause} ORDER BY verified DESC, hit_count DESC, updated_at DESC, id DESC LIMIT ?`).all(...args, limit)
}

/**
 * 返回知识库全部 POC code，供导入去重使用；不走列表热度和上限。
 * @param {import('node:sqlite').DatabaseSync} db - 已打开的知识库句柄。
 * @returns {Set<string>} 全部 code 集合。
 */
export function pocCodeSet(db) {
  const rows = db.prepare('SELECT code FROM poc').all()
  return new Set(rows.map((r) => String(r.code || '')))
}

/**
 * POC 知识库概览统计。
 * @param {import('node:sqlite').DatabaseSync} db - 已打开的知识库句柄。
 * @param {string} knowledgePath - 知识库文件绝对路径，仅用于面板展示。
 * @returns {object} 概览统计。
 */
export function pocStats(db, knowledgePath) {
  /** @param {string} sql @param {...(string|number|null)} args */
  const one = (sql, ...args) => Object.values(db.prepare(sql).get(...args) || {})[0] ?? 0
  const byKind = db.prepare('SELECT COALESCE(kind, ?) AS kind, COUNT(*) AS n FROM poc GROUP BY kind ORDER BY n DESC').all('poc')
  const bySource = db.prepare('SELECT COALESCE(source, ?) AS source, COUNT(*) AS n FROM poc GROUP BY source ORDER BY n DESC').all('self')
  const byLifecycle = db.prepare("SELECT COALESCE(NULLIF(lifecycle_status, ''), 'current') AS status, COUNT(*) AS n FROM poc GROUP BY COALESCE(NULLIF(lifecycle_status, ''), 'current') ORDER BY n DESC").all()
  const topComponents = db.prepare(`SELECT component, COUNT(*) AS n FROM poc WHERE component IS NOT NULL AND component <> ''
    GROUP BY component ORDER BY n DESC, component LIMIT 12`).all()
  const catExpr = "COALESCE(NULLIF(category, ''), 'other')"
  const catRows = db.prepare(`SELECT ${catExpr} AS category, COUNT(*) AS n, SUM(verified) AS verified FROM poc GROUP BY ${catExpr}`).all()
  const catMap = new Map()
  for (const r of catRows) {
    const prev = catMap.get(r.category)
    catMap.set(r.category, prev
      ? { category: r.category, n: prev.n + r.n, verified: (prev.verified || 0) + (r.verified || 0) }
      : r)
  }
  const byCategory = POC_CATEGORIES.map((c) => {
    const row = catMap.get(c.code)
    return { code: c.code, name: c.name, hint: c.hint, n: row ? row.n : 0, verified: row ? (row.verified || 0) : 0 }
  })
  for (const [code, row] of catMap) {
    if (POC_CATEGORIES.some((c) => c.code === code)) continue
    byCategory.push({ code, name: pocCategoryName(code), hint: '', n: row.n, verified: row.verified || 0 })
  }
  const byEngagement = db.prepare(`SELECT COALESCE(NULLIF(engagement_name, ''), NULLIF(engagement_id, ''), '(未标注来源靶标)') AS engagement,
      COUNT(*) AS n, MAX(created_at) AS latest FROM poc GROUP BY engagement ORDER BY n DESC, latest DESC LIMIT 30`).all()
  const topAssets = db.prepare(`SELECT asset_target, COUNT(*) AS n FROM poc WHERE COALESCE(asset_target, '') <> ''
    GROUP BY asset_target ORDER BY n DESC, asset_target LIMIT 15`).all()
  return {
    total: one('SELECT COUNT(*) FROM poc'),
    verified: one('SELECT COUNT(*) FROM poc WHERE verified = 1'),
    withContent: one("SELECT COUNT(*) FROM poc WHERE COALESCE(content, '') <> ''"),
    reused: one('SELECT COALESCE(SUM(hit_count), 0) FROM poc'),
    uncategorized: one("SELECT COUNT(*) FROM poc WHERE COALESCE(NULLIF(category, ''), 'other') = 'other'"),
    earliest: one('SELECT MIN(created_at) FROM poc'),
    latest: one('SELECT MAX(created_at) FROM poc'),
    byKind, bySource, byLifecycle, byCategory, byEngagement, topAssets, topComponents,
    categories: POC_CATEGORIES,
    dbPath: knowledgePath,
  }
}
