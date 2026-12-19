import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RedteamStore } from '../../lib/redteam/store-core.js'

const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dshp-score-hit-'))

test('得分命中写入拆分：写入命中并返回计分结果和汇总', () => {
  const store = new RedteamStore(tempRoot())
  const id = store.openEngagement('score hit', ['192.0.2.0/24']).id
  const point = store.listScorePoints(id).items.find((/** @type {{enabled?:boolean,builtin?:boolean,id:number}} */ item) => item.enabled && item.builtin)
  const result = store.addScoreHit(id, {
    point_id: point.id,
    target: '192.0.2.10:443',
    evidence: '获得管理员权限，回显 success',
    recorded_by: 'tester',
  })

  assert.equal(result.point_id, point.id)
  assert.ok(result.points > 0)
  assert.equal(result.counted, true)
  assert.equal(result.summary.hitCount, 1)
  assert.equal(result.summary.countedHits, 1)

  const board = store.listScorePoints(id)
  const saved = board.items.find((/** @type {{id:number,hits:unknown[],counted:number}} */ item) => item.id === point.id)
  assert.equal(saved.hits.length, 1)
  assert.equal(saved.counted, 1)

  store.close()
})
