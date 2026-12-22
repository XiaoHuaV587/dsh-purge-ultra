import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RedteamStore } from '../../lib/redteam/store-core.js'

const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dshp-score-admin-'))

test('得分点管理拆分：内置点可停用不可删，自建点可增改删', () => {
  const store = new RedteamStore(tempRoot())
  const id = store.openEngagement('score admin', ['192.0.2.0/24']).id
  const builtin = store.listScorePoints(id).items.find(/** @param {{ builtin: boolean, id: number }} item */ (item) => item.builtin)

  const disabled = store.saveScorePoint(id, { id: builtin.id, enabled: false })
  assert.equal(disabled.builtin, true)
  assert.equal(store.listScorePoints(id).items.find(/** @param {{ id: number, enabled: boolean }} item */ (item) => item.id === builtin.id).enabled, false)
  assert.throws(() => store.deleteScorePoint(id, builtin.id), /内置得分点不能删除/)

  const created = store.saveScorePoint(id, {
    name: '自定义验证项',
    category: 'OTHER',
    points: 12,
    description: '测试',
  })
  assert.equal(created.builtin, false)
  assert.equal(created.points, 12)

  const updated = store.saveScorePoint(id, { id: created.id, name: '自定义验证项改', points: 18 })
  assert.equal(updated.updated, true)
  assert.equal(updated.points, 18)

  const deleted = store.deleteScorePoint(id, created.id)
  assert.equal(deleted.deleted, created.id)
  assert.equal(store.listScorePoints(id).items.some(/** @param {{ id: number }} item */ (item) => item.id === created.id), false)

  store.close()
})
