import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RedteamStore } from '../../lib/redteam/store-core.js'

const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dshp-score-board-'))

test('得分面板查询拆分：返回分组、汇总并支持 enabledOnly', () => {
  const store = new RedteamStore(tempRoot())
  const id = store.openEngagement('score board', ['192.0.2.0/24']).id
  const board = store.listScorePoints(id)

  assert.ok(board.items.length > 0)
  assert.ok(board.ruleGroups.length > 0)
  assert.ok(board.summary.totalPoints > 0)
  assert.equal(board.summary.hitCount, 0)
  assert.equal(board.summary.countedHits, 0)
  assert.ok(board.items.every(/** @param {{ hits: unknown[] }} point */ (point) => Array.isArray(point.hits)))

  const enabledOnly = store.listScorePoints(id, { enabledOnly: true })
  assert.ok(enabledOnly.items.every(/** @param {{ enabled: boolean }} point */ (point) => point.enabled === true))
  assert.ok(enabledOnly.items.length <= board.items.length)

  store.close()
})
