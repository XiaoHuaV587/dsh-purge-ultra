import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-engagement-report-'))

describe('engagementReport 拆分后报告口径保持不变', () => {
  test('默认只收录已验证中危以上漏洞，all 模式可查看全部', () => {
    const store = new RedteamStore(path.join(temp, 'reports'))
    try {
      const id = store.openEngagement('报告拆分', ['192.0.2.0/24']).id
      store.addVuln(id, {
        title: '成果漏洞',
        cve: 'CVE-2026-54321',
        target: '192.0.2.10',
        severity: 'high',
        status: 'confirmed',
        evidence: '已复现',
        source: 'scanner',
      })
      store.addVuln(id, {
        title: '过程漏洞',
        target: '192.0.2.20',
        severity: 'low',
        status: 'candidate',
        evidence: '待验证',
      })

      const report = store.report(id)
      assert.equal(report.stats.results, 1)
      assert.equal(report.stats.filteredOut, 1)
      assert.match(report.markdown, /# 攻防演练成果报告/)
      assert.match(report.markdown, /成果漏洞/)
      assert.doesNotMatch(report.markdown, /过程漏洞/)
      assert.match(report.markdown, /修复建议/)

      const allReport = store.report(id, { all: true })
      assert.equal(allReport.stats.results, 2)
      assert.match(allReport.markdown, /过程漏洞/)

      const targets = store.reportTargets(id)
      assert.equal(targets.totals.vulns, 1)
      assert.equal(targets.totals.filteredOut, 1)
      assert.ok(targets.targets.length >= 1)
      assert.ok(targets.groups.length >= 1)

      const allTargets = store.reportTargets(id, { all: true })
      assert.equal(allTargets.totals.vulns, 2)
    } finally {
      store.close()
    }
  })
})
