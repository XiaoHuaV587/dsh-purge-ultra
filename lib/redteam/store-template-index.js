/**
 * 本机 Nuclei 模板索引与检索。
 *
 * 只负责模板目录发现、索引缓存、模板概览和关键字检索，不访问 SQLite，
 * 也不维护 RedteamStore 的业务状态。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { templateMatchesCategory } from './store-asset-normalize.js'

/**
 * @typedef {any} TemplateStore
 * @typedef {[string, string, string, string]} TemplateRecord
 */

/**
 * @param {TemplateStore} store
 */
function indexPath(store) {
  return join(store.pocsDirOf(), '.nuclei-index.json')
}

/**
 * 模板索引（按需构建 + 落盘缓存）：大量 yaml 逐个解析太慢，所以只抽
 * path / name / severity / tags 这几个检索字段，构建一次后复用。
 * @param {TemplateStore} store
 * @param {boolean} force
 */
function buildIndex(store, force = false) {
  const dir = store.nucleiTemplatesDir()
  if (dir === undefined) return { dir: null, items: [] }
  const cachePath = indexPath(store)
  if (force !== true && existsSync(cachePath)) {
    try {
      const cached = JSON.parse(readFileSync(cachePath, 'utf8'))
      // 目录没变、且缓存不超过 7 天就直接用。
      const fresh = cached && cached.dir === dir && Array.isArray(cached.items)
        && (Date.now() - Number(cached.built_at || 0) < 7 * 24 * 3600 * 1000)
      if (fresh) return { dir, items: cached.items, cached: true }
    } catch { /* 缓存坏了就重建 */ }
  }

  /** @type {TemplateRecord[]} */
  const items = []
  const walk = (/** @type {string} */ base, /** @type {string} */ rel) => {
    let entries = []
    try { entries = readdirSync(join(base, rel), { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const next = rel === '' ? entry.name : rel + '/' + entry.name
      if (entry.isDirectory()) { walk(base, next); continue }
      if (!/\.ya?ml$/i.test(entry.name)) continue
      let head = ''
      try { head = readFileSync(join(base, next), 'utf8').slice(0, 2000) } catch { continue }
      const pick = (/** @type {RegExp} */ re) => {
        const match = re.exec(head)
        return match === null ? '' : String(match[1]).trim().replace(/^["']|["']$/g, '')
      }
      items.push([
        next,
        pick(/^\s*name:\s*(.+)$/m),
        pick(/^\s*severity:\s*(.+)$/m),
        pick(/^\s*tags:\s*(.+)$/m),
      ])
    }
  }
  walk(dir, '')

  try {
    mkdirSync(store.pocsDirOf(), { recursive: true })
    writeFileSync(cachePath, JSON.stringify({ built_at: Date.now(), dir, items }), 'utf8')
  } catch { /* 缓存写不进去不影响检索 */ }
  return { dir, items, cached: false }
}

export function createTemplateIndex() {
  return {
    /**
     * 模板库概览（界面与智能体“先查现成的”都能用）。
     * @param {TemplateStore} store
     */
    stats(store) {
      const { dir, items } = buildIndex(store)
      const cve = items.filter((/** @type {TemplateRecord} */ x) => /cve-\d{4}-\d+/i.test(x[0])).length
      return { dir: dir || null, total: items.length, cve }
    },

    /**
     * 在本机 nuclei 模板库里检索：CVE 编号按文件名就能命中，组件/关键字再匹配 name 与 tags。
     * @param {TemplateStore} store
     * @param {string} query
     * @param {number} limit
     * @param {number} offset
     * @param {string} category
     */
    search(store, query, limit = 40, offset = 0, category = '') {
      const { dir, items } = buildIndex(store)
      if (dir === null) return { dir: null, total: 0, matched: 0, offset: 0, items: [] }
      const raw = String(query || '').trim()
      const cat = String(category || '').trim()
      // total = 整库条数；matched = 真正命中关键字的条数；items 是 matched 切出来的一页。
      if (raw === '' && cat === '') {
        return { dir, total: items.length, matched: items.length, offset: 0, items: [] }
      }
      const needle = raw.toLowerCase()
      const matchedItems = []
      for (const [templatePath, name, severity, tags] of items) {
        const hay = (templatePath + ' ' + name + ' ' + tags).toLowerCase()
        if (cat !== '' && !templateMatchesCategory(templatePath, hay, cat)) continue
        if (raw !== '' && !hay.includes(needle)) continue
        matchedItems.push({ path: templatePath, name, severity, tags })
      }
      const off = Math.max(0, Number(offset) || 0)
      return {
        dir,
        total: items.length,
        matched: matchedItems.length,
        offset: off,
        items: matchedItems.slice(off, off + Math.max(0, Number(limit) || 0)),
      }
    },
  }
}
