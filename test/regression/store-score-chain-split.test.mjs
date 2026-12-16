import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-score-chain-split-'))

describe('scoreChain 拆分后攻击链视图保持原行为', () => {
  test('得分、动作推断和阶段汇总正常返回', () => {
    const store = new RedteamStore(path.join(temp, 'chain'))
    try {
      const id = store.openEngagement('chain', ['10.0.0.0/8']).id
      const db = store.db(id)
      const assetId = Number(db.prepare("INSERT INTO asset(segment_cidr, ip, state) VALUES('10.0.0.0/8','10.0.0.9','up')").run().lastInsertRowid)
      const step = store.addChainStep(id, {
        point_code: 'terminal-access',
        stage_code: 'internet',
        title: '拿下终端',
        asset_id: assetId,
        target: '10.0.0.9',
        evidence: '终端权限已确认',
        tool: 'ssh user@10.0.0.9',
      })
      const result = store.scoreChain(id)
      assert.equal(result.items.length, 1)
      assert.equal(result.items[0].action.id, step.id)
      assert.equal(result.items[0].action_inferred, false)
      assert.equal(result.items[0].counted, true)
      assert.equal(result.summary.hits, 1)
      assert.equal(result.summary.countedHits, 1)
      assert.equal(result.stages.length, 5)
      assert.equal(result.truncated, false)
    } finally {
      store.close()
    }
  })
})
