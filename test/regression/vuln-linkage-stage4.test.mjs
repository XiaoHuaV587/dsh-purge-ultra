import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-vuln-linkage-'))

/** @param {string} name */
function setup(name) {
  const store = new RedteamStore(path.join(temp, name))
  const engagement = store.openEngagement(name, ['10.0.0.0/8']).id
  const db = store.db(engagement)
  const assetA = Number(db.prepare("INSERT INTO asset(segment_cidr, ip, state) VALUES('10.0.0.0/8','10.0.0.10','up')").run().lastInsertRowid)
  const assetB = Number(db.prepare("INSERT INTO asset(segment_cidr, ip, state) VALUES('10.0.0.0/8','10.0.0.20','up')").run().lastInsertRowid)
  const portA = Number(db.prepare("INSERT INTO port(asset_id, proto, port) VALUES(?, 'tcp', 443)").run(assetA).lastInsertRowid)
  const portB = Number(db.prepare("INSERT INTO port(asset_id, proto, port) VALUES(?, 'tcp', 443)").run(assetB).lastInsertRowid)
  const scanRun = Number(db.prepare("INSERT INTO scan_run(tool, started_at, status) VALUES('unit-test', datetime('now'), 'completed')").run().lastInsertRowid)
  return { store, engagement, db, assetA, assetB, portA, portB, scanRun }
}

describe('第四阶段漏洞—资产—端口—扫描批次—HTTP 证据关联', () => {
  test('port_id 自动推导资产，并将扫描批次写入观察记录', () => {
    const x = setup('port-derive')
    try {
      const v = x.store.addVuln(x.engagement, { title: 'TLS finding', port_id: x.portA, scan_run_id: x.scanRun, source: 'scanner', evidence: 'fixture' })
      const row = x.store.listVulns(x.engagement, {}).items[0]
      assert.equal(row.id, v.id)
      assert.equal(row.asset_id, x.assetA)
      assert.equal(row.port_id, x.portA)
      assert.equal(row.observations[0].scan_run_id, x.scanRun)
    } finally { x.store.close() }
  })

  test('拒绝不存在的资产、端口、扫描批次及跨资产端口错配', () => {
    const x = setup('invalid-links')
    try {
      assert.throws(() => x.store.addVuln(x.engagement, { title: 'bad asset', asset_id: 99999 }), /asset_id/)
      assert.throws(() => x.store.addVuln(x.engagement, { title: 'bad port', port_id: 99999 }), /port_id/)
      assert.throws(() => x.store.addVuln(x.engagement, { title: 'bad run', scan_run_id: 99999 }), /scan_run_id/)
      assert.throws(() => x.store.addVuln(x.engagement, { title: 'mismatch', asset_id: x.assetA, port_id: x.portB }), /不属于同一资产/)
      assert.equal(x.store.listVulns(x.engagement, {}).total, 0)
    } finally { x.store.close() }
  })

  test('重复漏洞补全端口关联但不覆盖已有资产归属', () => {
    const x = setup('dedup-link')
    try {
      const first = x.store.addVuln(x.engagement, { title: 'Same issue', cve: 'CVE-2025-1234', asset_id: x.assetA, target: '10.0.0.10' })
      const second = x.store.addVuln(x.engagement, { title: 'Same issue', cve: 'CVE-2025-1234', port_id: x.portA, target: '10.0.0.10' })
      assert.equal(first.id, second.id)
      const row = x.store.listVulns(x.engagement, {}).items[0]
      assert.equal(row.asset_id, x.assetA)
      assert.equal(row.port_id, x.portA)
    } finally { x.store.close() }
  })

  test('HTTP 证据自动继承漏洞资产并绑定扫描批次', () => {
    const x = setup('http-links')
    try {
      const vuln = x.store.addVuln(x.engagement, { title: 'HTTP issue', asset_id: x.assetA })
      const evidence = x.store.addHttpEvidence(x.engagement, { vuln_id: vuln.id, scan_run_id: x.scanRun, request: 'GET / HTTP/1.1\r\nHost: lab.invalid\r\n' })
      const row = x.store.listHttpEvidence(x.engagement, { vuln_id: vuln.id })[0]
      assert.equal(evidence.asset_id, x.assetA)
      assert.equal(row.asset_id, x.assetA)
      assert.equal(row.scan_run_id, x.scanRun)
      assert.throws(() => x.store.addHttpEvidence(x.engagement, { vuln_id: vuln.id, asset_id: x.assetB, request: 'GET /' }), /不属于同一资产/)
      assert.throws(() => x.store.addHttpEvidence(x.engagement, { vuln_id: 99999, request: 'GET /' }), /vuln_id 不存在/)
      assert.throws(() => x.store.addHttpEvidence(x.engagement, { scan_run_id: 99999, request: 'GET /' }), /scan_run_id/)
    } finally { x.store.close() }
  })

  test('旧数据库缺少关联列时升级补列且保留原始证据', () => {
    const root = path.join(temp, 'legacy-migration')
    const store = new RedteamStore(root)
    const engagement = store.openEngagement('legacy', ['10.0.0.0/8']).id
    const legacyDb = store.db(engagement)
    const legacyVuln = Number(legacyDb.prepare("INSERT INTO vuln(title, severity, status) VALUES('legacy', 'low', 'candidate')").run().lastInsertRowid)
    legacyDb.prepare("INSERT INTO vuln_observation(vuln_id, fingerprint, evidence, observed_at) VALUES(?, 'old', 'legacy evidence', '2026-01-01')").run(legacyVuln)
    legacyDb.exec('DROP INDEX IF EXISTS ix_vuln_observation_scan_run; DROP INDEX IF EXISTS ix_http_scan_run; ALTER TABLE vuln_observation DROP COLUMN scan_run_id; ALTER TABLE http_evidence DROP COLUMN scan_run_id;')
    store.close()
    const upgraded = new RedteamStore(root)
    try {
      const db = upgraded.db(engagement)
      const obsCols = db.prepare('PRAGMA table_info(vuln_observation)').all().map((/** @type {{name:string}} */ x) => x.name)
      const httpCols = db.prepare('PRAGMA table_info(http_evidence)').all().map((/** @type {{name:string}} */ x) => x.name)
      assert.ok(obsCols.includes('scan_run_id'))
      assert.ok(httpCols.includes('scan_run_id'))
      assert.equal(db.prepare('SELECT evidence FROM vuln_observation WHERE fingerprint = ?').get('old').evidence, 'legacy evidence')
    } finally { upgraded.close() }
  })
})
