import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)
const { renderEvidenceHtml } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/evidence-report.js')).href)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-evidence-stage7-'))
/** @param {string} name */
function setup(name) {
  const store = new RedteamStore(path.join(temp, name))
  const engagement = store.openEngagement(name, ['10.0.0.0/8']).id
  const db = store.db(engagement)
  const asset = Number(db.prepare("INSERT INTO asset(segment_cidr, ip, state) VALUES('10.0.0.0/8','10.0.0.9','up')").run().lastInsertRowid)
  const vuln = store.addVuln(engagement, { title: 'Evidence-linked issue', asset_id: asset })
  const scanRun = Number(db.prepare("INSERT INTO scan_run(tool, started_at, status) VALUES('fixture', datetime('now'), 'completed')").run().lastInsertRowid)
  return { store, engagement, db, asset, vuln: vuln.id, scanRun }
}

describe('第七阶段统一证据账本与报告导出', () => {
  test('登记原始命令输出并生成 SHA-256 与字节数', () => {
    const x = setup('raw-content')
    try {
      const raw = 'uid=1000(test)\nresult=fixture'
      const added = x.store.addEvidenceRecord(x.engagement, { kind: 'command_output', title: '命令输出', content: raw, vuln_id: x.vuln, scan_run_id: x.scanRun, captured_by: 'assess' })
      const item = x.store.listEvidenceRecords(x.engagement, { include_content: true })[0]
      assert.equal(item.content, raw)
      assert.equal(item.sha256.length, 64)
      assert.equal(item.bytes, Buffer.byteLength(raw))
      assert.equal(item.asset_id, x.asset)
      assert.equal(item.scan_run_id, x.scanRun)
      assert.equal(added.duplicate, false)
    } finally { x.store.close() }
  })
  test('相同来源与内容幂等，不同来源保留独立证据', () => {
    const x = setup('dedupe')
    try {
      const a = x.store.addEvidenceRecord(x.engagement, { kind: 'log', title: 'A', content: 'same', source_table: 'vuln', source_id: x.vuln })
      const b = x.store.addEvidenceRecord(x.engagement, { kind: 'log', title: 'A', content: 'same', source_table: 'vuln', source_id: x.vuln })
      const c = x.store.addEvidenceRecord(x.engagement, { kind: 'log', title: 'B', content: 'same', source_table: 'external', source_id: 2 })
      assert.equal(a.id, b.id)
      assert.equal(b.duplicate, true)
      assert.notEqual(a.id, c.id)
      assert.equal(x.store.listEvidenceRecords(x.engagement).length, 2)
    } finally { x.store.close() }
  })
  test('拒绝不存在的关联对象与空证据', () => {
    const x = setup('bad-links')
    try {
      assert.throws(() => x.store.addEvidenceRecord(x.engagement, { kind: 'note', title: 'x' }), /至少提供一个/)
      assert.throws(() => x.store.addEvidenceRecord(x.engagement, { kind: 'log', title: 'x', content: 'a', asset_id: 9999 }), /asset_id 不存在/)
      assert.throws(() => x.store.addEvidenceRecord(x.engagement, { kind: 'log', title: 'x', content: 'a', vuln_id: 9999 }), /vuln_id 不存在/)
      assert.throws(() => x.store.addEvidenceRecord(x.engagement, { kind: 'log', title: 'x', content: 'a', scan_run_id: 9999 }), /scan_run_id 不存在/)
    } finally { x.store.close() }
  })
  test('限制超大文本并校验支持的证据类型', () => {
    const x = setup('limits')
    try {
      assert.throws(() => x.store.addEvidenceRecord(x.engagement, { kind: 'binary-ish', title: 'x', content: 'a' }), /kind 不支持/)
      assert.throws(() => x.store.addEvidenceRecord(x.engagement, { kind: 'file', title: 'x', content: 'a'.repeat(10 * 1024 * 1024 + 1) }), /超过 10 MiB/)
    } finally { x.store.close() }
  })
  test('证据审计输出类型分布和完整性统计', () => {
    const x = setup('audit')
    try {
      x.store.addEvidenceRecord(x.engagement, { kind: 'http_request', title: 'request', content: 'GET / HTTP/1.1' })
      x.store.addEvidenceRecord(x.engagement, { kind: 'screenshot', title: 'screen', external_ref: 'shots/a.png', mime: 'image/png' })
      const audit = x.store.auditEvidence(x.engagement)
      assert.equal(audit.totals.total, 2)
      assert.equal(audit.totals.unique_hashes, 2)
      assert.equal(audit.totals.missing_payload, 0)
      assert.equal(audit.by_kind.length, 2)
    } finally { x.store.close() }
  })
  test('旧数据库打开时增量创建证据账本，不影响原 HTTP 证据', () => {
    const x = setup('migration')
    try {
      const http = x.store.addHttpEvidence(x.engagement, { vuln_id: x.vuln, request: 'GET /legacy HTTP/1.1' })
      x.db.exec('DROP INDEX IF EXISTS ix_evidence_kind_time; DROP INDEX IF EXISTS ix_evidence_vuln; DROP INDEX IF EXISTS ix_evidence_asset; DROP INDEX IF EXISTS ix_evidence_scan; DROP TABLE evidence_record;')
      x.store.handles.delete(x.engagement)
      x.db.close()
      const db = x.store.db(x.engagement)
      assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='evidence_record'").get())
      assert.equal(db.prepare('SELECT request FROM http_evidence WHERE id = ?').get(http.id).request, 'GET /legacy HTTP/1.1')
    } finally { x.store.close() }
  })
  test('审计可发现正文哈希被改写', () => {
    const x = setup('hash-tamper')
    try {
      const row = x.store.addEvidenceRecord(x.engagement, { kind: 'log', title: 'hash', content: 'original' })
      x.db.prepare('UPDATE evidence_record SET content = ? WHERE id = ?').run('tampered', row.id)
      const audit = x.store.auditEvidence(x.engagement)
      assert.equal(audit.totals.hash_mismatch, 1)
      assert.equal(audit.integrity_issues[0].issue, 'hash_mismatch')
    } finally { x.store.close() }
  })
  test('历史 HTTP 与攻击链证据可幂等同步进统一账本', () => {
    const x = setup('legacy-sync')
    try {
      x.store.addHttpEvidence(x.engagement, { vuln_id: x.vuln, scan_run_id: x.scanRun, label: 'legacy-http', request: 'GET / HTTP/1.1\r\nHost: lab.invalid\r\n', response: 'HTTP/1.1 200 OK\r\n' })
      x.db.prepare("INSERT INTO attack_step(seq, stage, title, tool, result, asset_id, vuln_id, recorded_at) VALUES(1,'vuln','fixture step','scanner --fixture','matched fixture',?,?,datetime('now'))").run(x.asset, x.vuln)
      const first = x.store.syncLegacyEvidence(x.engagement)
      const second = x.store.syncLegacyEvidence(x.engagement)
      assert.equal(first.indexed, 4)
      assert.equal(second.indexed, 0)
      assert.equal(second.total, 4)
      assert.equal(x.store.listEvidenceRecords(x.engagement, { source_table: 'http_evidence' }).length, 2)
    } finally { x.store.close() }
  })
  test('HTML 报告对原始证据转义，保留内容可读性', () => {
    const html = renderEvidenceHtml({ markdown: '# Report <script>alert(1)</script>', evidence: [
      { id: 1, kind: 'log', title: '<img src=x>', content: '<script>raw</script>', sha256: 'a'.repeat(64), captured_at: '2026-12-09' },
      { id: 2, kind: 'screenshot', title: '现场截图', external_ref: 'shots/现场.png', sha256: 'b'.repeat(64), captured_at: '2026-12-09' },
    ], audit: { totals: { total: 2, unique_hashes: 2 } } })
    assert.match(html, /&lt;script&gt;raw&lt;\/script&gt;/)
    assert.doesNotMatch(html, /<script>raw/)
    assert.match(html, /&lt;img src=x&gt;/)
    assert.match(html, /src=\"shots\/现场.png\"/)
  })
})
