import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const { RedteamStore, dispatch } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-ui-stage8-'))
/** @param {string} name */
function setup(name) { const store = new RedteamStore(path.join(temp, name)); const engagement = store.openEngagement(name, []).id; return { store, engagement } }

describe('第八阶段控制台数据接口', () => {
  test('控制台任务列表接口返回任务、状态统计和分页总数', () => {
    const x = setup('tasks')
    try {
      const task = x.store.createCoordinationTask(x.engagement, { title: '界面任务列表', role: 'plan' })
      const result = dispatch(x.store, { op: 'coordinationTasks', engagement: x.engagement, limit: 50 })
      assert.equal(result.ok, true)
      assert.equal(result.tasks[0].id, task.id)
      assert.equal(result.counts.planned, 1)
      assert.equal(result.total, 1)
    } finally { x.store.close() }
  })
  test('控制台任务事件接口只返回所选任务事件', () => {
    const x = setup('task-events')
    try {
      const task = x.store.createCoordinationTask(x.engagement, { title: '事件详情', role: 'report' })
      const result = dispatch(x.store, { op: 'coordinationTaskEvents', engagement: x.engagement, id: task.id })
      assert.equal(result.ok, true)
      assert.equal(result.events.length, 1)
      assert.equal(result.events[0].event_type, 'created')
    } finally { x.store.close() }
  })
  test('证据详情接口支持按 ID 只取一条原始正文', () => {
    const x = setup('evidence-id')
    try {
      const a = x.store.addEvidenceRecord(x.engagement, { kind: 'log', title: '一号证据', content: 'raw-one' })
      x.store.addEvidenceRecord(x.engagement, { kind: 'log', title: '二号证据', content: 'raw-two' })
      const result = dispatch(x.store, { op: 'evidenceList', engagement: x.engagement, id: a.id, include_content: true, limit: 1 })
      assert.equal(result.ok, true)
      assert.equal(result.items.length, 1)
      assert.equal(result.items[0].id, a.id)
      assert.equal(result.items[0].content, 'raw-one')
    } finally { x.store.close() }
  })
  test('证据完整性审计接口返回完整账本统计', () => {
    const x = setup('evidence-audit')
    try {
      x.store.addEvidenceRecord(x.engagement, { kind: 'note', title: '审计记录', content: 'evidence' })
      const result = dispatch(x.store, { op: 'evidenceAudit', engagement: x.engagement })
      assert.equal(result.ok, true)
      assert.equal(result.audit.totals.total, 1)
      assert.equal(result.audit.totals.missing_payload, 0)
    } finally { x.store.close() }
  })
  test('移动端界面具有任务和证据页签及窄屏布局规则', () => {
    const source = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
    assert.match(source, /\['tasks', '任务协作'\]/)
    assert.match(source, /\['evidence', '证据中心'\]/)
    assert.match(source, /@media\(max-width:760px\)/)
    assert.match(source, /function EvidenceTab\(props\)/)
    assert.match(source, /function CoordinationTab\(props\)/)
  })
})
