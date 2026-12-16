import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-score-report-split-'))

describe('scoreReport 拆分后报告行为保持不变', () => {
  test('报告条目、阶段和 markdown 正常生成', () => {
    const store = new RedteamStore(path.join(temp, 'report'))
    try {
      const id = store.openEngagement('report', ['10.0.0.0/8']).id
      const code = store.listScorePoints(id).items[0].code
      store.addScoreHit(id, { code, evidence: '正常命中', target: '10.0.0.1' })
      const report = store.scoreReport(id)

      assert.equal(report.items.length, 1)
      assert.equal(report.summary.count, 1)
      assert.equal(report.truncated, false)
      assert.ok(report.stages.length > 0)
      assert.match(report.markdown, /红队成果复现报告/)
      assert.match(report.markdown, /正常命中/)
    } finally {
      store.close()
    }
  })
})
