import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-vuln-split-'))

describe('vulnerability 拆分后漏洞写入、查询和状态流转保持原行为', () => {
  test('漏洞可登记、幂等更新、查询并记录状态历史', () => {
    const store = new RedteamStore(path.join(temp, 'vulnerabilities'))
    try {
      const id = store.openEngagement('漏洞拆分', ['192.0.2.0/24']).id
      store.importBundle(id, {
        assets: [{
          ip: '192.0.2.10',
          ports: [{ port: 443, state: 'open', proto: 'tcp' }],
        }],
      })
      const db = store.db(id)
      const assetId = store.listAssets(id).items[0].id
      const portId = Number(db.prepare('SELECT id FROM port WHERE asset_id = ? AND port = 443').get(assetId).id)

      assert.throws(
        () => store.addVuln(id, { title: 'invalid', asset_id: 999999 }),
        /asset_id/,
      )

      const first = store.addVuln(id, {
        title: '登录绕过',
        cve: 'CVE-2025-1234',
        severity: 'high',
        asset_id: assetId,
        port_id: portId,
        target: '/login',
        evidence: '可绕过认证访问后台',
        source: 'manual',
      })
      assert.equal(first.updated, false)
      assert.equal(first.id > 0, true)

      const duplicate = store.addVuln(id, {
        title: '登录绕过（补充证据）',
        cve: 'CVE-2025-1234',
        severity: 'critical',
        asset_id: assetId,
        port_id: portId,
        target: '/login',
        evidence: '补充请求链路',
        source: 'retest',
      })
      assert.equal(duplicate.updated, true)
      assert.equal(duplicate.id, first.id)
      assert.equal(duplicate.observation_recorded, true)

      const listed = store.listVulns(id)
      assert.equal(listed.total, 1)
      const item = listed.items[0]
      assert.equal(item.severity, 'critical')
      assert.equal(item.status, 'candidate')
      assert.equal(item.observations.length, 2)
      assert.equal(item.status_history.length, 0)
      assert.ok(item.triage)

      const updated = store.updateVuln(id, first.id, {
        status: 'confirmed',
        reason: '已复现',
        changed_by: 'tester',
      })
      assert.equal(updated.updated, true)
      assert.equal(updated.status, 'confirmed')
      assert.equal(updated.status_changed, true)

      const after = store.listVulns(id).items[0]
      assert.equal(after.status, 'confirmed')
      assert.equal(after.status_history.length, 1)
      assert.equal(after.status_history[0].new_status, 'confirmed')

      const stats = store.vulnStats(id)
      assert.equal(stats.total, 1)
      assert.equal(stats.bySeverity.critical, 1)
      assert.equal(stats.byStatus.confirmed, 1)
      assert.equal(stats.withEvidence, 1)
      assert.equal(stats.targetGroups, 1)
    } finally {
      store.close()
    }
  })
})
