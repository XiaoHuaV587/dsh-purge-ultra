/**
 * 通用 POC/EXP 的写入、读取、引用、复用、更新和删除。
 *
 * 边界：本模块不直接导入 node:sqlite，也不管理知识库句柄；句柄由 RedteamStore 提供。
 */
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync,
} from 'node:fs'
import { join, basename } from 'node:path'
import { assertPathWithin } from './validate.js'
import { assertImportSource } from './store-import-source.js'
import { POC_KINDS, POC_SOURCES } from './store-metadata-data.js'

/**
 * @typedef {object} PocWriteDeps
 * @property {boolean} hasFts5
 * @property {any[]} pocCategories
 * @property {(title: string, cve?: unknown) => string} slugPoc
 * @property {(title: string, kind: string, language?: unknown) => string} defaultPocFilename
 * @property {() => string} nowIso
 * @property {(db: any, key: unknown, options?: any) => unknown} listPocHistory
 * @property {(db: any, key: unknown, options?: any) => unknown} listPocUsage
 * @property {(db: any, key: unknown) => unknown} listPocReferences
 */

/**
 * @typedef {object} PocStore
 * @property {string} root
 * @property {() => any} kb
 * @property {() => string} pocsDirOf
 */

/**
 * @param {PocWriteDeps} deps
 */
export function createPocWriteOperations(deps) {
  /**
   * @param {any} db
   * @param {number} pocId
   */
  function reindexPoc(db, pocId) {
    if (!deps.hasFts5) return
    db.prepare('DELETE FROM poc_fts WHERE poc_id = ?').run(String(pocId))
    const p = db.prepare('SELECT * FROM poc WHERE id = ?').get(pocId)
    if (!p) return
    db.prepare('INSERT INTO poc_fts(poc_id, title, cve, component, versions, tags, description, content) VALUES(?,?,?,?,?,?,?,?)')
      .run(String(p.id), p.title, p.cve || '', p.component || '', p.versions || '', p.tags || '', p.description || '', p.content || '')
  }

  return {
    /**
     * 落库一份通用 POC/EXP。同名 code 会合并刷新。
     *
     * @param {PocStore} store
     * @param {any} p
     */
    save(store, p) {
      const db = store.kb()
      const title = String(p.title || '').trim()
      if (title === '') throw new Error('poc.title required（写清是什么漏洞/组件的 POC）')
      const kind = POC_KINDS.includes(p.kind) ? p.kind : (String(p.kind || '').toLowerCase() === 'exp' ? 'exp' : 'poc')
      const source = POC_SOURCES.includes(p.source) ? p.source : 'self'
      const rawCode = String(p.code || '').trim()
      const code = rawCode === '' ? deps.slugPoc(title, p.cve) : rawCode.replace(/[^\w.一-龥-]+/g, '-').replace(/^[.-]+/, '')
      if (code === '') throw new Error('poc.code invalid（净化后为空，请用字母/数字/中文/短横线）')
      const pocBase = store.pocsDirOf()
      const dir = assertPathWithin(join(pocBase, code), [pocBase])
      mkdirSync(dir, { recursive: true })

      let content = typeof p.content === 'string' ? p.content : ''
      if (content === '' && typeof p.path === 'string' && p.path.length > 0) {
        const src = assertImportSource(store, p.path, pocBase)
        if (!existsSync(src)) throw new Error('poc content or existing path required: ' + p.path)
        content = readFileSync(src, 'utf8')
      }
      let filePath = null
      if (content !== '') {
        const filename = String(p.filename || '').trim().replace(/[/\\]/g, '-') || deps.defaultPocFilename(title, kind, p.language)
        filePath = assertPathWithin(join(dir, filename), [pocBase])
        writeFileSync(filePath, content, 'utf8')
      }

      const existing = db.prepare('SELECT * FROM poc WHERE code = ?').get(code)
      const verified = p.verified === undefined || p.verified === null
        ? (existing ? existing.verified : 0)
        : (p.verified ? 1 : 0)
      const now = deps.nowIso()
      const rawCategory = String(p.category || (existing ? existing.category : '') || '').trim()
      const category = rawCategory === ''
        ? 'other'
        : (deps.pocCategories.some((c) => c.code === rawCategory) ? rawCategory : 'other')
      const lifecycleStatus = String(p.lifecycle_status ?? (existing ? existing.lifecycle_status : 'current') ?? 'current').trim() || 'current'

      db.prepare(`INSERT INTO poc(code, title, kind, category, cve, component, versions, severity, language, source, source_url,
          description, usage, content, path, verified, verified_note, hit_count, used_on, tags,
          engagement_id, engagement_name, asset_target, found_by_agent, created_by, created_at, updated_at,
          lifecycle_status, tested_versions, source_revision, last_reviewed_at, review_note)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(code) DO UPDATE SET
          title = excluded.title, kind = excluded.kind, category = excluded.category,
          cve = COALESCE(excluded.cve, poc.cve),
          component = COALESCE(excluded.component, poc.component), versions = COALESCE(excluded.versions, poc.versions),
          severity = COALESCE(excluded.severity, poc.severity), language = COALESCE(excluded.language, poc.language),
          source = excluded.source, source_url = COALESCE(excluded.source_url, poc.source_url),
          description = COALESCE(excluded.description, poc.description), usage = COALESCE(excluded.usage, poc.usage),
          content = CASE WHEN excluded.content <> '' THEN excluded.content ELSE poc.content END,
          path = COALESCE(excluded.path, poc.path),
          verified = excluded.verified, verified_note = COALESCE(excluded.verified_note, poc.verified_note),
          engagement_id = COALESCE(excluded.engagement_id, poc.engagement_id),
          engagement_name = COALESCE(excluded.engagement_name, poc.engagement_name),
          asset_target = COALESCE(excluded.asset_target, poc.asset_target),
          found_by_agent = COALESCE(excluded.found_by_agent, poc.found_by_agent),
          tags = COALESCE(excluded.tags, poc.tags),
          lifecycle_status = COALESCE(excluded.lifecycle_status, poc.lifecycle_status),
          tested_versions = COALESCE(excluded.tested_versions, poc.tested_versions),
          source_revision = COALESCE(excluded.source_revision, poc.source_revision),
          last_reviewed_at = COALESCE(excluded.last_reviewed_at, poc.last_reviewed_at),
          review_note = COALESCE(excluded.review_note, poc.review_note), updated_at = excluded.updated_at`).run(
        code, title, kind, category, p.cve ?? null, p.component ?? null, p.versions ?? null, p.severity ?? null,
        p.language ?? null, source, p.source_url ?? null, p.description ?? null, p.usage ?? null,
        content, filePath, verified, p.verified_note ?? null,
        existing ? existing.hit_count : 0, existing ? existing.used_on : null, p.tags ?? null,
        p.engagement_id ?? null, p.engagement_name ?? null, p.asset_target ?? null, p.found_by_agent ?? null,
        p.created_by ?? null, existing ? existing.created_at : now, now,
        lifecycleStatus, p.tested_versions ?? existing?.tested_versions ?? null,
        p.source_revision ?? existing?.source_revision ?? null,
        p.last_reviewed_at ?? existing?.last_reviewed_at ?? null,
        p.review_note ?? existing?.review_note ?? null,
      )
      const row = db.prepare('SELECT * FROM poc WHERE code = ?').get(code)
      db.prepare('INSERT INTO poc_history(poc_id,event_type,actor,details,created_at) VALUES(?,?,?,?,?)')
        .run(row.id, existing ? 'updated' : 'created', p.created_by ?? null,
          JSON.stringify({ code, title: row.title, lifecycle_status: row.lifecycle_status }), now)
      reindexPoc(db, Number(row.id))
      return { poc: row, created: existing === undefined, path: filePath }
    },

    /**
     * 取一条 POC 的完整内容。
     *
     * @param {PocStore} store
     * @param {unknown} key
     */
    get(store, key) {
      const db = store.kb()
      const raw = String(key === undefined || key === null ? '' : key).trim()
      if (raw === '') return undefined
      const numeric = Number(raw)
      let row
      if (Number.isFinite(numeric) && String(numeric) === raw) {
        row = db.prepare('SELECT * FROM poc WHERE id = ?').get(numeric)
        if (row === undefined) row = db.prepare('SELECT * FROM poc WHERE code = ?').get(raw)
      } else {
        row = db.prepare('SELECT * FROM poc WHERE code = ?').get(raw)
      }
      if (row === undefined) return undefined
      let content = row.content || ''
      if (content === '' && row.path) {
        try {
          content = readFileSync(assertPathWithin(row.path, [store.pocsDirOf()]), 'utf8')
        } catch { content = '' }
      }
      return {
        ...row,
        content,
        references: deps.listPocReferences(db, row.id),
        recent_usage: deps.listPocUsage(db, row.id, { limit: 20 }),
        recent_history: deps.listPocHistory(db, row.id, { limit: 20 }),
      }
    },

    /**
     * @param {PocStore} store
     * @param {unknown} key
     * @param {any} ref
     */
    addReference(store, key, ref) {
      const db = store.kb()
      const poc = this.get(store, key)
      if (!poc) throw new Error('poc not found: ' + key)
      const refType = String(ref.ref_type || '').trim()
      const refId = String(ref.ref_id || '').trim()
      if (!refType || !refId) throw new Error('ref_type and ref_id required')
      const now = deps.nowIso()
      const engagementId = ref.engagement_id ?? null
      const prior = db.prepare(`SELECT id FROM poc_reference WHERE poc_id = ? AND ref_type = ? AND ref_id = ? AND engagement_id IS ?`)
        .get(poc.id, refType, refId, engagementId)
      if (prior) {
        db.prepare('UPDATE poc_reference SET label = COALESCE(?, label), note = COALESCE(?, note) WHERE id = ?')
          .run(ref.label ?? null, ref.note ?? null, prior.id)
      } else {
        db.prepare(`INSERT INTO poc_reference(poc_id,ref_type,ref_id,engagement_id,label,note,created_at)
          VALUES(?,?,?,?,?,?,?)`).run(poc.id, refType, refId, engagementId, ref.label ?? null, ref.note ?? null, now)
      }
      db.prepare('INSERT INTO poc_history(poc_id,event_type,actor,details,created_at) VALUES(?,?,?,?,?)')
        .run(poc.id, 'reference-linked', ref.actor ?? null, JSON.stringify({ ref_type: refType, ref_id: refId, engagement_id: ref.engagement_id ?? null }), now)
      return deps.listPocReferences(db, poc.id)
    },

    /**
     * @param {PocStore} store
     * @param {unknown} key
     * @param {unknown} usedOn
     * @param {any} details
     */
    markUsed(store, key, usedOn, details = {}) {
      const db = store.kb()
      const row = this.get(store, key)
      if (row === undefined) return { ok: false, error: 'poc not found: ' + key }
      const now = deps.nowIso()
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare('UPDATE poc SET hit_count = COALESCE(hit_count, 0) + 1, used_on = ?, updated_at = ? WHERE id = ?')
          .run(usedOn ?? null, now, row.id)
        db.prepare(`INSERT INTO poc_usage(poc_id,used_on,engagement_id,asset_target,actor,note,created_at)
          VALUES(?,?,?,?,?,?,?)`).run(row.id, usedOn ?? null, details.engagement_id ?? null, details.asset_target ?? null,
          details.actor ?? null, details.note ?? null, now)
        db.prepare('INSERT INTO poc_history(poc_id,event_type,actor,details,created_at) VALUES(?,?,?,?,?)')
          .run(row.id, 'used', details.actor ?? null, JSON.stringify({ used_on: usedOn ?? null, engagement_id: details.engagement_id ?? null }), now)
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* preserve original error */ }
        throw error
      }
      return { ok: true, id: row.id, code: row.code, hit_count: (row.hit_count || 0) + 1 }
    },

    /**
     * @param {PocStore} store
     * @param {unknown} key
     * @param {any} patch
     */
    update(store, key, patch) {
      const db = store.kb()
      const row = this.get(store, key)
      if (row === undefined) throw new Error('poc not found: ' + key)
      const next = /** @type {any} */ ({
        title: patch.title ?? row.title,
        kind: patch.kind ?? row.kind,
        category: patch.category ?? row.category,
        cve: patch.cve ?? row.cve,
        component: patch.component ?? row.component,
        versions: patch.versions ?? row.versions,
        severity: patch.severity ?? row.severity,
        language: patch.language ?? row.language,
        source: patch.source ?? row.source,
        source_url: patch.source_url ?? row.source_url,
        description: patch.description ?? row.description,
        usage: patch.usage ?? row.usage,
        verified: patch.verified === undefined || patch.verified === null ? row.verified : (patch.verified ? 1 : 0),
        verified_note: patch.verified_note ?? row.verified_note,
        tags: patch.tags ?? row.tags,
        engagement_id: patch.engagement_id ?? row.engagement_id,
        engagement_name: patch.engagement_name ?? row.engagement_name,
        asset_target: patch.asset_target ?? row.asset_target,
        found_by_agent: patch.found_by_agent ?? row.found_by_agent,
        lifecycle_status: patch.lifecycle_status ?? row.lifecycle_status ?? 'current',
        tested_versions: patch.tested_versions ?? row.tested_versions,
        source_revision: patch.source_revision ?? row.source_revision,
        last_reviewed_at: patch.last_reviewed_at ?? row.last_reviewed_at,
        review_note: patch.review_note ?? row.review_note,
        content: typeof patch.content === 'string' && patch.content !== '' ? patch.content : row.content,
        path: row.path,
      })
      if (next.content !== row.content) {
        const filename = 'poc.txt'
        const pocBase = store.pocsDirOf()
        const dir = assertPathWithin(join(pocBase, row.code), [pocBase])
        mkdirSync(dir, { recursive: true })
        next.path = assertPathWithin(join(dir, row.path ? basename(row.path) : filename), [dir])
        writeFileSync(next.path, next.content || '', 'utf8')
      }
      db.prepare(`UPDATE poc SET title = ?, kind = ?, category = ?, cve = ?, component = ?, versions = ?, severity = ?, language = ?,
        source = ?, source_url = ?, description = ?, usage = ?, verified = ?, verified_note = ?, tags = ?,
        engagement_id = ?, engagement_name = ?, asset_target = ?, found_by_agent = ?,
        lifecycle_status = ?, tested_versions = ?, source_revision = ?, last_reviewed_at = ?, review_note = ?,
        content = ?, path = ?, updated_at = ? WHERE id = ?`).run(
        next.title, next.kind, next.category, next.cve, next.component, next.versions, next.severity, next.language,
        next.source, next.source_url, next.description, next.usage, next.verified, next.verified_note,
        next.tags, next.engagement_id, next.engagement_name, next.asset_target, next.found_by_agent,
        next.lifecycle_status, next.tested_versions, next.source_revision, next.last_reviewed_at, next.review_note,
        next.content, next.path, deps.nowIso(), row.id,
      )
      const changed = Object.keys(next).filter((changedKey) => changedKey !== 'content' && changedKey !== 'path' && next[changedKey] !== row[changedKey])
      if (changed.length) {
        db.prepare('INSERT INTO poc_history(poc_id,event_type,actor,details,created_at) VALUES(?,?,?,?,?)')
          .run(row.id, 'updated', patch.actor ?? null, JSON.stringify({ fields: changed }), deps.nowIso())
      }
      reindexPoc(db, Number(row.id))
      return this.get(store, row.id)
    },

    /**
     * @param {PocStore} store
     * @param {unknown} key
     */
    delete(store, key) {
      const db = store.kb()
      const row = this.get(store, key)
      if (row === undefined) return { ok: false, error: 'poc not found: ' + key }
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare('DELETE FROM poc_history WHERE poc_id = ?').run(row.id)
        db.prepare('DELETE FROM poc_usage WHERE poc_id = ?').run(row.id)
        db.prepare('DELETE FROM poc_reference WHERE poc_id = ?').run(row.id)
        db.prepare('DELETE FROM poc WHERE id = ?').run(row.id)
        if (deps.hasFts5) db.prepare('DELETE FROM poc_fts WHERE poc_id = ?').run(String(row.id))
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* preserve original error */ }
        throw error
      }
      let removedFiles = 0
      try {
        const base = store.pocsDirOf()
        const dir = assertPathWithin(join(base, row.code), [base])
        if (existsSync(dir)) {
          removedFiles = readdirSync(dir).length
          rmSync(dir, { recursive: true, force: true })
        }
      } catch { /* 文件删除失败不影响数据库一致性 */ }
      return { ok: true, id: row.id, code: row.code, deleted: true, removed_files: removedFiles }
    },
  }
}
