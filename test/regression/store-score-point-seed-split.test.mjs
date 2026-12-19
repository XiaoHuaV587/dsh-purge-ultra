import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RedteamStore } from '../../lib/redteam/store-core.js'

const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dshp-score-seed-'))

test('得分点播种拆分：默认点可播种、重复调用幂等、删光后可自愈', () => {
  const store = new RedteamStore(tempRoot())
  const id = store.openEngagement('score seed', ['192.0.2.0/24']).id

  const board = store.listScorePoints(id)
  assert.ok(board.items.length > 0)
  assert.ok(board.items.every((/** @type {{builtin?:boolean}} */ point) => point.builtin === true))

  const second = store.seedScorePoints(id)
  assert.equal(second, undefined)

  const db = store.db(id)
  db.prepare('DELETE FROM score_point').run()
  const restored = store.seedScorePoints(id)
  assert.ok(Number((/** @type {{seeded?:number}} */ (restored)).seeded) > 0)
  assert.equal(store.listScorePoints(id).items.length, board.items.length)

  store.close()
})
