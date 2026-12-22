import { describe, test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-asset-ingest-'))
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} })
const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)

describe('资产导入数据完整性', () => {
  test('扫描观察记录正确关联 scan_run_id，不再误写入 raw_ref', () => {
    const st = new RedteamStore(path.join(tmp, 'scan-link'))
    try {
      const id = st.openEngagement('scan-link', ['10.0.0.0/8']).id
      const result = st.importBundle(id, {
        scan: { tool: 'unit-test', argv: ['--safe'], agent_session_id: 'session-1' },
        assets: [{ ip: '10.0.0.8', provenance: 'passive', names: [{ name: 'Example.COM.' }] }],
      })
      const db = st.db(id)
      const obs = db.prepare("SELECT scan_run_id, raw_ref FROM observation WHERE attr = 'name'").get()
      assert.equal(obs.scan_run_id, result.scan_run_id)
      assert.equal(obs.raw_ref, null)
      const edge = db.prepare("SELECT scan_run_id FROM edge WHERE src_kind = 'domain'").get()
      assert.equal(edge.scan_run_id, result.scan_run_id)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM scan_run WHERE id = ?').get(result.scan_run_id).n, 1)
    } finally { st.close() }
  })

  test('域名大小写与末尾根点归一为同一个资产名称/关系节点', () => {
    const st = new RedteamStore(path.join(tmp, 'name-normalize'))
    try {
      const id = st.openEngagement('name-normalize', ['10.0.0.0/8']).id
      st.importBundle(id, { assets: [{ ip: '10.0.0.9', names: [{ name: 'Example.COM.' }] }] })
      st.importBundle(id, { assets: [{ ip: '10.0.0.9', names: [{ name: 'example.com' }] }] })
      const db = st.db(id)
      const names = db.prepare('SELECT name, kind FROM asset_name').all()
      assert.equal(names.length, 1)
      assert.equal(names[0].name, 'example.com')
      assert.equal(names[0].kind, 'domain')
      const edges = db.prepare("SELECT COUNT(*) AS n FROM edge WHERE src_kind = 'domain' AND src_id = 'example.com'").get().n
      assert.equal(edges, 1)
    } finally { st.close() }
  })

  test('IPv6 压缩/展开/大小写等价形式归一为同一资产，接口 zone 不混并', () => {
    const st = new RedteamStore(path.join(tmp, 'ipv6-normalize'))
    try {
      const id = st.openEngagement('ipv6-normalize', ['2001:db8::/32']).id
      st.importBundle(id, { assets: [{ ip: '2001:0DB8:0000:0000:0000:0000:0000:0001' }] })
      st.importBundle(id, { assets: [{ ip: '2001:db8::1' }] })
      st.importBundle(id, { assets: [{ ip: 'fe80::1%ETH0' }] })
      st.importBundle(id, { assets: [{ ip: 'fe80:0:0:0:0:0:0:1%eth0' }] })
      st.importBundle(id, { assets: [{ ip: 'fe80::1%eth1' }] })
      const db = st.db(id)
      const rows = db.prepare('SELECT ip FROM asset ORDER BY ip').all().map((/** @type {{ip:string}} */ r) => r.ip)
      assert.equal(rows.filter((/** @type {string} */ ip) => ip === '2001:db8::1').length, 1)
      assert.equal(rows.filter((/** @type {string} */ ip) => ip === 'fe80::1%eth0').length, 1)
      assert.equal(rows.filter((/** @type {string} */ ip) => ip === 'fe80::1%eth1').length, 1)
      assert.equal(rows.length, 3)
      assert.throws(() => st.importBundle(id, { assets: [{ ip: 'fe80::1%' }] }), /资产 ip 不合法/)
    } finally { st.close() }
  })

  test('同一归一化名称的多来源观察分别保留原始值、工具和来源', () => {
    const st = new RedteamStore(path.join(tmp, 'name-provenance'))
    try {
      const id = st.openEngagement('name-provenance', ['10.0.0.0/8']).id
      st.importBundle(id, { assets: [{ ip: '10.0.0.11', provenance: 'passive', tool: 'source-a', names: [{ name: 'Example.COM.' }] }] })
      st.importBundle(id, { assets: [{ ip: '10.0.0.11', provenance: 'active', tool: 'source-b', names: [{ name: 'example.com' }] }] })
      const db = st.db(id)
      const names = db.prepare('SELECT name FROM asset_name').all()
      assert.equal(names.length, 1)
      const observations = db.prepare("SELECT value, provenance, tool FROM observation WHERE attr = 'name' ORDER BY id").all()
      assert.deepEqual(observations.map((/** @type {{value:string,provenance:string,tool:string}} */ o) => [o.value, o.provenance, o.tool]), [
        ['Example.COM.', 'passive', 'source-a'],
        ['example.com', 'active', 'source-b'],
      ])
    } finally { st.close() }
  })

  test('空名称拒绝并回滚整批导入', () => {
    const st = new RedteamStore(path.join(tmp, 'rollback'))
    try {
      const id = st.openEngagement('rollback', ['10.0.0.0/8']).id
      assert.throws(() => st.importBundle(id, {
        scan: { tool: 'unit-test' },
        assets: [{ ip: '10.0.0.10', names: [{ name: '   ' }] }],
      }), /资产名称不能为空/)
      const db = st.db(id)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM asset').get().n, 0)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM scan_run').get().n, 0)
    } finally { st.close() }
  })
})
