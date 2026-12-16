import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-web-evidence-split-'))

describe('Web 资产与证据账本拆分', () => {
  test('域名聚合、Web 清单和危险 URL 出口净化保持原行为', () => {
    const store = new RedteamStore(path.join(temp, 'web'))
    try {
      const id = store.openEngagement('web', ['10.0.0.0/8']).id
      const db = store.db(id)
      const assetId = Number(db.prepare("INSERT INTO asset(segment_cidr, ip, state) VALUES('10.0.0.0/8','10.0.0.9','up')").run().lastInsertRowid)
      db.prepare("INSERT INTO port(asset_id, port, proto, state, url) VALUES(?,80,'tcp','open',?)")
        .run(assetId, 'javascript:alert(1)')

      const domains = store.domainIndex(id)
      assert.equal(domains.length, 1)
      assert.equal(domains[0].domain, '(未关联域名)')
      assert.equal(domains[0].assets[0].id, assetId)

      const web = store.listWeb(id)
      assert.equal(web.total, 1)
      assert.equal(web.items[0].url, '')
    } finally {
      store.close()
    }
  })

  test('HTTP 证据和统一证据账本继续 fail-closed，并支持幂等同步', () => {
    const store = new RedteamStore(path.join(temp, 'evidence'))
    try {
      const id = store.openEngagement('evidence', ['10.0.0.0/8']).id
      const db = store.db(id)
      const assetId = Number(db.prepare("INSERT INTO asset(segment_cidr, ip, state) VALUES('10.0.0.0/8','10.0.0.9','up')").run().lastInsertRowid)
      const otherAssetId = Number(db.prepare("INSERT INTO asset(segment_cidr, ip, state) VALUES('10.0.0.0/8','10.0.0.10','up')").run().lastInsertRowid)
      const vuln = store.addVuln(id, { title: 'Web issue', asset_id: assetId })
      const scanRunId = Number(db.prepare("INSERT INTO scan_run(tool, started_at, status) VALUES('fixture', datetime('now'), 'completed')").run().lastInsertRowid)

      const http = store.addHttpEvidence(id, {
        vuln_id: vuln.id,
        scan_run_id: scanRunId,
        label: 'replay',
        url: 'javascript:alert(1)',
        request: 'GET / HTTP/1.1\r\nHost: lab.invalid\r\n',
        response: 'HTTP/1.1 200 OK\r\n',
      })
      assert.equal(http.asset_id, assetId)
      assert.equal(store.listHttpEvidence(id)[0].url, '')
      assert.throws(() => store.addHttpEvidence(id, { vuln_id: vuln.id, asset_id: otherAssetId }), /不属于同一资产/)

      const first = store.addEvidenceRecord(id, {
        kind: 'command_output',
        title: '独立命令输出',
        content: 'id',
      })
      const second = store.addEvidenceRecord(id, {
        kind: 'command_output',
        title: '独立命令输出',
        content: 'id',
      })
      assert.equal(first.id, second.id)
      assert.equal(second.duplicate, true)
      assert.throws(() => store.addEvidenceRecord(id, { kind: 'bad', title: 'x', content: 'y' }), /kind 不支持/)

      const sync = store.syncLegacyEvidence(id)
      assert.equal(sync.indexed, 2)
      assert.equal(sync.total, 3)
      assert.equal(store.syncLegacyEvidence(id).indexed, 0)
    } finally {
      store.close()
    }
  })
})
