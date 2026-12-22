import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-coordination-complete-'))
/** @param {string} name */
function setup(name) { const store = new RedteamStore(path.join(temp, name)); const engagement = store.openEngagement(name, []).id; return { store, engagement } }

describe('第五阶段完整协作闭环', () => {
  test('创建、分配、会话结束回填：running 自动转 blocked 并保留验收语义', () => {
    const x = setup('lifecycle')
    try {
      const task = x.store.createCoordinationTask(x.engagement, { title: '复核资产证据', role: 'assess' })
      x.store.updateCoordinationTask(x.engagement, task.id, { status: 'assigned', assigned_session_id: 'child-session-1' })
      x.store.updateCoordinationTask(x.engagement, task.id, { status: 'running' })
      const sync = x.store.syncCoordinationSubagentEnd('child-session-1', { reason: 'finished' })
      assert.deepEqual(sync, { matched: 1, updated: 1 })
      const current = x.store.getCoordinationTask(x.engagement, task.id)
      assert.equal(current.status, 'blocked')
      assert.match(current.blocker, /等待父会话验收/)
      assert.equal(x.store.listCoordinationTaskEvents(x.engagement, task.id).some(/** @param {{ event_type: string }} e */ e => e.event_type === 'subagent-ended'), true)
    } finally { x.store.close() }
  })
  test('重复结束事件幂等，不覆盖已验收终态', () => {
    const x = setup('repeat-end')
    try {
      const task = x.store.createCoordinationTask(x.engagement, { title: '结果验收', role: 'report' })
      x.store.updateCoordinationTask(x.engagement, task.id, { status: 'assigned', assigned_session_id: 'child-session-2' })
      x.store.syncCoordinationSubagentEnd('child-session-2')
      x.store.updateCoordinationTask(x.engagement, task.id, { status: 'completed', result_summary: '父会话已验收' })
      const second = x.store.syncCoordinationSubagentEnd('child-session-2')
      assert.deepEqual(second, { matched: 1, updated: 0 })
      assert.equal(x.store.getCoordinationTask(x.engagement, task.id).status, 'completed')
    } finally { x.store.close() }
  })
  test('父任务存在未解决子任务时不能完成', () => {
    const x = setup('parent-guard')
    try {
      const parent = x.store.createCoordinationTask(x.engagement, { title: '综合评估', role: 'plan' })
      x.store.createCoordinationTask(x.engagement, { title: '核对服务', role: 'assess', parent_task_id: parent.id })
      x.store.updateCoordinationTask(x.engagement, parent.id, { status: 'running' })
      assert.throws(() => x.store.updateCoordinationTask(x.engagement, parent.id, { status: 'completed' }), /child task.*unresolved/)
    } finally { x.store.close() }
  })
  test('父任务在所有子任务终态后可完成', () => {
    const x = setup('parent-done')
    try {
      const parent = x.store.createCoordinationTask(x.engagement, { title: '综合评估', role: 'plan' })
      const child = x.store.createCoordinationTask(x.engagement, { title: '核对服务', role: 'assess', parent_task_id: parent.id })
      x.store.updateCoordinationTask(x.engagement, parent.id, { status: 'running' })
      x.store.updateCoordinationTask(x.engagement, child.id, { status: 'assigned', assigned_session_id: 'c3' })
      x.store.updateCoordinationTask(x.engagement, child.id, { status: 'running' })
      x.store.updateCoordinationTask(x.engagement, child.id, { status: 'completed', result_summary: '核对完成' })
      assert.equal(x.store.updateCoordinationTask(x.engagement, parent.id, { status: 'completed', result_summary: '汇总完成' }).status, 'completed')
    } finally { x.store.close() }
  })
  test('事件审计记录状态变化、操作者和会话关联', () => {
    const x = setup('event-audit')
    try {
      const task = x.store.createCoordinationTask(x.engagement, { title: '日志归档', role: 'report', created_by: 'planner' })
      x.store.updateCoordinationTask(x.engagement, task.id, { status: 'assigned', assigned_session_id: 'child-4', actor: 'planner' })
      const events = x.store.listCoordinationTaskEvents(x.engagement, task.id)
      assert.equal(events.length, 2)
      assert.equal(events[0].event_type, 'status-changed')
      assert.equal(events[0].actor, 'planner')
      assert.equal(events[0].session_id, 'child-4')
      assert.equal(events[1].event_type, 'created')
    } finally { x.store.close() }
  })
  test('列表返回子任务未完成数和事件数', () => {
    const x = setup('list-metrics')
    try {
      const parent = x.store.createCoordinationTask(x.engagement, { title: '总任务', role: 'plan' })
      x.store.createCoordinationTask(x.engagement, { title: '子任务', role: 'assess', parent_task_id: parent.id })
      const row = x.store.listCoordinationTasks(x.engagement).tasks.find(/** @param {{ id: string, open_children: number, event_count: number }} t */ t => t.id === parent.id)
      assert.equal(row.open_children, 1)
      assert.equal(row.event_count, 1)
    } finally { x.store.close() }
  })
  test('生命周期同步严格按 session_id 精确匹配，不跨会话误更新', () => {
    const x = setup('session-match')
    try {
      const a = x.store.createCoordinationTask(x.engagement, { title: 'A', role: 'recon' })
      const b = x.store.createCoordinationTask(x.engagement, { title: 'B', role: 'assess' })
      x.store.updateCoordinationTask(x.engagement, a.id, { status: 'assigned', assigned_session_id: 'session-A' })
      x.store.updateCoordinationTask(x.engagement, b.id, { status: 'assigned', assigned_session_id: 'session-B' })
      assert.deepEqual(x.store.syncCoordinationSubagentEnd('session-A'), { matched: 1, updated: 1 })
      assert.equal(x.store.getCoordinationTask(x.engagement, a.id).status, 'blocked')
      assert.equal(x.store.getCoordinationTask(x.engagement, b.id).status, 'assigned')
    } finally { x.store.close() }
  })
  test('空/超长会话 ID 安全忽略', () => {
    const x = setup('invalid-session')
    try {
      assert.deepEqual(x.store.syncCoordinationSubagentEnd(''), { matched: 0, updated: 0 })
      assert.deepEqual(x.store.syncCoordinationSubagentEnd('x'.repeat(201)), { matched: 0, updated: 0 })
    } finally { x.store.close() }
  })
  test('事件表可在旧库升级时幂等创建并保留既有任务', () => {
    const root = path.join(temp, 'old-db')
    const store = new RedteamStore(root)
    const engagement = store.openEngagement('old-db', []).id
    const task = store.createCoordinationTask(engagement, { title: '既有任务', role: 'plan' })
    store.db(engagement).exec('DROP INDEX IF EXISTS ix_coordination_task_event_task; DROP TABLE IF EXISTS coordination_task_event;')
    store.close()
    const upgraded = new RedteamStore(root)
    try {
      const db = upgraded.db(engagement)
      assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='coordination_task_event'").get())
      assert.equal(upgraded.getCoordinationTask(engagement, task.id).title, '既有任务')
      assert.equal(upgraded.listCoordinationTaskEvents(engagement, task.id).length, 0)
    } finally { upgraded.close() }
  })
})
