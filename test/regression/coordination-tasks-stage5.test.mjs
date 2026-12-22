import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-coordination-stage5-'))
/** @param {string} name */
function setup(name) {
  const store = new RedteamStore(path.join(temp, name))
  const engagement = store.openEngagement(name, []).id
  return { store, engagement }
}

describe('第五阶段第一批：多智能体协作任务账本', () => {
  test('创建任务并按 task_key 幂等去重', () => {
    const x = setup('idempotent')
    try {
      const a = x.store.createCoordinationTask(x.engagement, { task_key: 'inventory-001', title: '整理已有资产清单', role: 'assess', scope_summary: '只读分析已有记录' })
      const b = x.store.createCoordinationTask(x.engagement, { task_key: 'inventory-001', title: '重复提交', role: 'assess' })
      assert.equal(a.id, b.id)
      assert.equal(b.deduplicated, true)
      assert.equal(x.store.listCoordinationTasks(x.engagement).total, 1)
    } finally { x.store.close() }
  })

  test('支持父子任务引用且拒绝不存在的父任务', () => {
    const x = setup('parent-child')
    try {
      const parent = x.store.createCoordinationTask(x.engagement, { title: '资产复核', role: 'plan' })
      const child = x.store.createCoordinationTask(x.engagement, { title: '核对服务信息', role: 'assess', parent_task_id: parent.id })
      assert.equal(child.parent_task_id, parent.id)
      assert.throws(() => x.store.createCoordinationTask(x.engagement, { title: 'bad parent', role: 'assess', parent_task_id: 99999 }), /parent_task_id/)
    } finally { x.store.close() }
  })

  test('状态按允许路径流转并拒绝非法跳转', () => {
    const x = setup('transitions')
    try {
      const task = x.store.createCoordinationTask(x.engagement, { title: '生成审查摘要', role: 'report' })
      assert.equal(x.store.updateCoordinationTask(x.engagement, task.id, { status: 'assigned', assigned_session_id: 'child-1' }).status, 'assigned')
      assert.equal(x.store.updateCoordinationTask(x.engagement, task.id, { status: 'running' }).status, 'running')
      assert.equal(x.store.updateCoordinationTask(x.engagement, task.id, { status: 'completed', result_summary: '完成只读汇总' }).status, 'completed')
      assert.throws(() => x.store.updateCoordinationTask(x.engagement, task.id, { status: 'running' }), /transition rejected/)
    } finally { x.store.close() }
  })

  test('阻塞任务可恢复并保留 blocker 与结果字段', () => {
    const x = setup('blocked')
    try {
      const task = x.store.createCoordinationTask(x.engagement, { title: '检查环境信息', role: 'recon' })
      x.store.updateCoordinationTask(x.engagement, task.id, { status: 'blocked', blocker: '等待用户提供日志' })
      const resumed = x.store.updateCoordinationTask(x.engagement, task.id, { status: 'assigned', blocker: null })
      assert.equal(resumed.status, 'assigned')
      assert.equal(resumed.blocker, null)
    } finally { x.store.close() }
  })

  test('拒绝不支持角色、超长字段与非法状态', () => {
    const x = setup('validation')
    try {
      assert.throws(() => x.store.createCoordinationTask(x.engagement, { title: 'bad role', role: 'exploit' }), /role 不支持/)
      assert.throws(() => x.store.createCoordinationTask(x.engagement, { title: 'x'.repeat(161), role: 'plan' }), /title/)
      const task = x.store.createCoordinationTask(x.engagement, { title: 'valid', role: 'plan' })
      assert.throws(() => x.store.updateCoordinationTask(x.engagement, task.id, { status: 'unknown' }), /status invalid/)
    } finally { x.store.close() }
  })

  test('列表支持状态/角色筛选与状态计数', () => {
    const x = setup('filters')
    try {
      const a = x.store.createCoordinationTask(x.engagement, { title: 'A', role: 'assess' })
      x.store.createCoordinationTask(x.engagement, { title: 'B', role: 'report' })
      x.store.updateCoordinationTask(x.engagement, a.id, { status: 'running' })
      const result = x.store.listCoordinationTasks(x.engagement, { status: 'running', role: 'assess' })
      assert.equal(result.tasks.length, 1)
      assert.equal(result.counts.running, 1)
      assert.equal(result.total, 2)
    } finally { x.store.close() }
  })

  test('旧数据库在重新打开时可建立任务账本并保留既有资产', () => {
    const root = path.join(temp, 'migration')
    const store = new RedteamStore(root)
    const engagement = store.openEngagement('migration', []).id
    const db = store.db(engagement)
    db.prepare("INSERT INTO asset(segment_cidr, ip, state) VALUES('10.0.0.0/24','10.0.0.2','live')").run()
    db.exec('DROP INDEX IF EXISTS ix_coordination_task_status; DROP INDEX IF EXISTS ix_coordination_task_parent; DROP TABLE IF EXISTS coordination_task;')
    store.close()
    const upgraded = new RedteamStore(root)
    try {
      const next = upgraded.db(engagement)
      assert.ok(next.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='coordination_task'").get())
      assert.equal(next.prepare('SELECT COUNT(*) AS n FROM asset').get().n, 1)
      assert.equal(upgraded.createCoordinationTask(engagement, { title: 'post-migration', role: 'plan' }).status, 'planned')
    } finally { upgraded.close() }
  })
})
