import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)
const { parseJsonPocs } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/poc-import.js')).href)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-knowledge-stage6-'))
/** @param {string} name */
function setup(name) { return new RedteamStore(path.join(temp, name)) }

describe('第六阶段知识库与 POC 元数据管理', () => {
  test('新增条目保存生命周期、测试版本与来源修订信息', () => {
    const s = setup('create')
    try {
      const { poc } = s.savePoc({ code: 'kb-a', title: '知识条目 A', lifecycle_status: 'deprecated', tested_versions: '1.2.0-1.2.4', source_revision: 'git:abc123' })
      assert.equal(poc.lifecycle_status, 'deprecated')
      assert.equal(poc.tested_versions, '1.2.0-1.2.4')
      assert.equal(poc.source_revision, 'git:abc123')
      assert.equal(s.listPocHistory('kb-a').length, 1)
    } finally { s.close() }
  })
  test('更新生命周期和复核信息会留下字段变更历史', () => {
    const s = setup('update')
    try {
      s.savePoc({ code: 'kb-b', title: '知识条目 B' })
      const row = s.updatePoc('kb-b', { lifecycle_status: 'archived', last_reviewed_at: '2026-12-09T00:00:00Z', review_note: '上游已停止维护', actor: 'reviewer' })
      assert.equal(row.lifecycle_status, 'archived')
      assert.equal(row.review_note, '上游已停止维护')
      const h = s.listPocHistory('kb-b')
      assert.equal(h[0].actor, 'reviewer')
      assert.match(h[0].details, /lifecycle_status/)
    } finally { s.close() }
  })
  test('旧知识库迁移补列和附属表，不改写既有正文', () => {
    const s = setup('migration')
    try {
      s.savePoc({ code: 'legacy', title: '旧条目', content: 'legacy-content' })
      const db = s.kb()
      db.exec('DROP INDEX IF EXISTS ix_poc_lifecycle; DROP TABLE poc_history; DROP TABLE poc_usage; DROP TABLE poc_reference; ALTER TABLE poc DROP COLUMN lifecycle_status; ALTER TABLE poc DROP COLUMN tested_versions; ALTER TABLE poc DROP COLUMN source_revision; ALTER TABLE poc DROP COLUMN last_reviewed_at; ALTER TABLE poc DROP COLUMN review_note;')
      s.kbHandle = null
      const migrated = s.kb()
      assert.equal(migrated.prepare("SELECT content FROM poc WHERE code='legacy'").get().content, 'legacy-content')
      assert.equal(migrated.prepare("SELECT lifecycle_status FROM poc WHERE code='legacy'").get().lifecycle_status, 'current')
      assert.ok(migrated.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='poc_reference'").get())
    } finally { s.close() }
  })
  test('按生命周期和已测试版本筛选，统计生命周期分布', () => {
    const s = setup('filter')
    try {
      s.savePoc({ code: 'current-one', title: '当前条目', lifecycle_status: 'current', tested_versions: '2.0.x' })
      s.savePoc({ code: 'old-one', title: '旧条目', lifecycle_status: 'deprecated', tested_versions: '1.0.x' })
      assert.equal(s.searchPocs({ lifecycle_status: 'deprecated' }).length, 1)
      assert.equal(s.searchPocs({ tested_versions: '2.0' }).length, 1)
      assert.ok(s.pocStats().byLifecycle.some((/** @type {{status?:string,n?:number}} */ x) => x.status === 'deprecated' && x.n === 1))
    } finally { s.close() }
  })
  test('每次复用保留独立记录且兼容原 hit_count', () => {
    const s = setup('usage')
    try {
      s.savePoc({ code: 'use-one', title: '复用条目' })
      s.markPocUsed('use-one', 'lab-a', { engagement_id: 'eng-1', asset_target: 'host-a', actor: 'agent-x', note: '复用记录' })
      s.markPocUsed('use-one', 'lab-b', { engagement_id: 'eng-2' })
      assert.equal(s.getPoc('use-one').hit_count, 2)
      assert.equal(s.listPocUsage('use-one').length, 2)
      assert.equal(s.listPocUsage('use-one')[1].actor, 'agent-x')
    } finally { s.close() }
  })
  test('可关联漏洞、资产、证据与扫描批次编号，重复关联幂等', () => {
    const s = setup('refs')
    try {
      s.savePoc({ code: 'ref-one', title: '引用条目' })
      s.addPocReference('ref-one', { ref_type: 'vulnerability', ref_id: 'vuln-7', engagement_id: 'eng-7', label: 'CVE-2026-0007' })
      s.addPocReference('ref-one', { ref_type: 'vulnerability', ref_id: 'vuln-7', engagement_id: 'eng-7', note: '复核关联' })
      s.addPocReference('ref-one', { ref_type: 'http_evidence', ref_id: 'http-3', engagement_id: 'eng-7' })
      s.addPocReference('ref-one', { ref_type: 'asset', ref_id: 'asset-1' })
      s.addPocReference('ref-one', { ref_type: 'asset', ref_id: 'asset-1', note: '无靶标 ID 的幂等更新' })
      const refs = s.listPocReferences('ref-one')
      assert.equal(refs.length, 3)
      assert.equal(refs.find((/** @type {{ref_id?:string,note?:string}} */ x) => x.ref_id === 'vuln-7').note, '复核关联')
      assert.equal(refs.find((/** @type {{ref_id?:string,note?:string}} */ x) => x.ref_id === 'asset-1').note, '无靶标 ID 的幂等更新')
      assert.equal(s.getPoc('ref-one').references.length, 3)
    } finally { s.close() }
  })
  test('JSON 批量导入保留新增版本与复核元数据', () => {
    const rows = parseJsonPocs(JSON.stringify({ pocs: [{ title: '导入条目', lifecycle_status: 'deprecated', tested_versions: '3.1.x', source_revision: 'commit:9ab', review_note: '上游归档' }] }))
    assert.equal(rows[0].lifecycle_status, 'deprecated')
    assert.equal(rows[0].tested_versions, '3.1.x')
    assert.equal(rows[0].source_revision, 'commit:9ab')
    assert.equal(rows[0].review_note, '上游归档')
  })
  test('删除条目时清理其历史、复用和引用记录', () => {
    const s = setup('delete')
    try {
      s.savePoc({ code: 'del-one', title: '删除条目' })
      s.markPocUsed('del-one', 'target')
      s.addPocReference('del-one', { ref_type: 'asset', ref_id: 'asset-1' })
      const id = s.getPoc('del-one').id
      assert.equal(s.deletePoc('del-one').ok, true)
      assert.equal(s.kb().prepare('SELECT COUNT(*) AS n FROM poc_history WHERE poc_id=?').get(id).n, 0)
      assert.equal(s.kb().prepare('SELECT COUNT(*) AS n FROM poc_usage WHERE poc_id=?').get(id).n, 0)
      assert.equal(s.kb().prepare('SELECT COUNT(*) AS n FROM poc_reference WHERE poc_id=?').get(id).n, 0)
    } finally { s.close() }
  })
})
