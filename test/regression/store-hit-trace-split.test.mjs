import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-hit-trace-split-'))

describe('hitTrace 拆分后报告溯源保持原行为', () => {
  test('显式攻击步骤进入报告，并继续标出缺失漏洞证据', () => {
    const store = new RedteamStore(path.join(temp, 'trace'))
    try {
      const id = store.openEngagement('trace', ['10.0.0.0/8']).id
      const db = store.db(id)
      const assetId = Number(db.prepare("INSERT INTO asset(segment_cidr, ip, state) VALUES('10.0.0.0/8','10.0.0.9','up')").run().lastInsertRowid)
      const command = 'ssh user@10.0.0.9'
      const step = store.addChainStep(id, {
        point_code: 'terminal-access',
        stage_code: 'internet',
        title: '拿下终端',
        asset_id: assetId,
        target: '10.0.0.9',
        evidence: '终端权限已确认',
        tool: command,
      })
      assert.equal(step.hit?.id !== undefined, true)

      const report = store.scoreReport(id)
      assert.equal(report.items.length, 1)
      const item = report.items[0]
      assert.equal(item.trace.step_source, 'linked')
      assert.equal(item.steps[0].tool, command)
      assert.equal(item.incomplete, true)
      assert.match(item.gaps.join('\n'), /没有关联 `vuln_id`/)
      assert.match(report.markdown, /终端权限已确认/)
    } finally {
      store.close()
    }
  })
})
