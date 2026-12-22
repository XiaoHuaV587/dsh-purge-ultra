import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-vuln-stage4-'))
const helpers = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/vuln-analysis.js')).href)
const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)
const { parseSarif, evaluateAffectedVersion } = helpers

describe('第四阶段漏洞分析与证据规范化', () => {
  test('CVE 编号规范化并拒绝伪造格式', () => {
    assert.equal(helpers.normalizeCveId(' cve-2024-12345 '), 'CVE-2024-12345')
    assert.equal(helpers.normalizeCveId(''), null)
    assert.throws(() => helpers.normalizeCveId('CVE-24-1'), /格式无效/)
  })
  test('confidence 限定为 0 到 1，拒绝 NaN 和越界', () => {
    assert.equal(helpers.normalizeConfidence('0.75'), 0.75)
    assert.throws(() => helpers.normalizeConfidence(1.1), /0 到 1/)
    assert.throws(() => helpers.normalizeConfidence('NaN'), /有限数字/)
  })
  test('风险优先级可解释，且明确不是 CVSS 或入侵概率', () => {
    const low = helpers.assessVulnerability({ severity: 'high', confidence: 0.2 })
    const high = helpers.assessVulnerability({ severity: 'high', confidence: 0.95, cve: 'CVE-2024-1234', evidence: 'response marker', http_evidence_count: 1 })
    assert.ok(high.priority_score > low.priority_score)
    assert.equal(high.score_kind, 'triage-priority-not-CVSS-or-compromise-probability')
    assert.equal(high.evidence_completeness, 1)
  })
  test('Nuclei JSONL 解析错误行隔离，所有结果保持 candidate', () => {
    const raw = [
      JSON.stringify({ 'template-id': 'http/test', 'matched-at': 'https://lab.invalid', info: { name: 'Test finding', severity: 'high', classification: { 'cve-id': 'CVE-2024-12345' }, tags: ['cve', 'test'] }, 'matcher-name': 'body' }),
      '{bad json}',
    ].join('\n')
    const parsed = helpers.parseNucleiJsonl(raw)
    assert.equal(parsed.accepted, 1)
    assert.equal(parsed.errors[0].reason, 'invalid-json')
    assert.equal(parsed.findings[0].status, 'candidate')
    assert.equal(parsed.findings[0].cve, 'CVE-2024-12345')
  })
  test('Nuclei 导入只写候选漏洞且幂等，不执行模板', () => {
    const st = new RedteamStore(path.join(tmp, 'store'))
    try {
      const id = st.openEngagement('stage4', ['10.0.0.0/8']).id
      const row = JSON.stringify({ 'template-id': 'http/test', 'matched-at': 'https://lab.invalid', info: { name: 'Test finding', severity: 'high' } })
      const first = st.importNucleiFindings(id, row)
      const second = st.importNucleiFindings(id, row)
      assert.equal(first.accepted, 1)
      assert.equal(st.listVulns(id, {}).items.length, 1)
      assert.equal(st.listVulns(id, {}).items[0].status, 'candidate')
      assert.equal(st.listVulns(id, {}).items[0].triage.score_kind, 'triage-priority-not-CVSS-or-compromise-probability')
      assert.equal(second.results[0].updated, true)
    } finally { st.close() }
  })
  test('同一漏洞跨来源重复发现时保留独立证据，不覆盖首条证据', () => {
    const st = new RedteamStore(path.join(tmp, 'provenance'))
    try {
      const id = st.openEngagement('stage4-provenance', ['10.0.0.0/8']).id
      const first = st.addVuln(id, { title: 'Same issue', cve: 'CVE-2024-12345', target: 'https://lab.invalid', source: 'scanner-a', evidence: 'response marker A', severity: 'high', agent: 'vuln-scan' })
      const second = st.addVuln(id, { title: 'Same issue revised', cve: 'CVE-2024-12345', target: 'https://lab.invalid', source: 'scanner-b', evidence: 'response marker B', severity: 'critical', agent: 'assess' })
      assert.equal(first.id, second.id)
      const item = st.listVulns(id, {}).items[0]
      assert.equal(item.evidence, 'response marker A')
      assert.equal(item.source, 'scanner-a')
      assert.equal(item.observations.length, 2)
      assert.deepEqual(new Set(item.observations.map((/** @type {{source:string}} */ x) => x.source)), new Set(['scanner-a', 'scanner-b']))
    } finally { st.close() }
  })
  test('漏洞状态变化记录旧状态、新状态、原因和操作者', () => {
    const st = new RedteamStore(path.join(tmp, 'history'))
    try {
      const id = st.openEngagement('stage4-history', ['10.0.0.0/8']).id
      const vuln = st.addVuln(id, { title: 'State test', target: 'https://lab.invalid', status: 'candidate' })
      const changed = st.updateVuln(id, vuln.id, { status: 'false-positive', reason: '复核未复现，响应为统一错误页', changed_by: 'assess' })
      assert.equal(changed.status_changed, true)
      const item = st.listVulns(id, {}).items[0]
      assert.equal(item.status_history.length, 1)
      assert.equal(item.status_history[0].old_status, 'candidate')
      assert.equal(item.status_history[0].new_status, 'false-positive')
      assert.match(item.status_history[0].reason, /未复现/)
      assert.equal(item.status_history[0].changed_by, 'assess')
    } finally { st.close() }
  })
  test('重复导入相同证据不会重复创建观察记录', () => {
    const st = new RedteamStore(path.join(tmp, 'idempotent-observation'))
    try {
      const id = st.openEngagement('stage4-idempotent', ['10.0.0.0/8']).id
      const row = JSON.stringify({ 'template-id': 'http/test', 'matched-at': 'https://lab.invalid', info: { name: 'Test finding', severity: 'high' } })
      st.importNucleiFindings(id, row)
      st.importNucleiFindings(id, row)
      const item = st.listVulns(id, {}).items[0]
      assert.equal(item.observations.length, 1)
    } finally { st.close() }
  })

  test('组件版本匹配只按显式范围判断，未知版本不作确定结论', () => {
    assert.equal(evaluateAffectedVersion({ detectedVersion: '1.4.2', introduced: '1.2.0', fixed: '1.5.0' }).status, 'affected')
    assert.equal(evaluateAffectedVersion({ detectedVersion: '1.5.0', introduced: '1.2.0', fixed: '1.5.0' }).status, 'not-affected')
    assert.equal(evaluateAffectedVersion({ detectedVersion: '1.1.9', introduced: '1.2.0', fixed: '1.5.0' }).status, 'not-affected')
    assert.equal(evaluateAffectedVersion({ detectedVersion: '1.4.2' }).status, 'unknown')
    assert.equal(evaluateAffectedVersion({ detectedVersion: '1.4.2-beta', introduced: '1.2.0', fixed: '1.5.0' }).status, 'unknown')
    assert.equal(evaluateAffectedVersion({ detectedVersion: '1.4.2', introduced: '2.0.0', fixed: '1.5.0' }).reason, 'contradictory-version-range')
  })
  test('SARIF 2.1.0 解析规则、CVE、目标和证据，默认 candidate', () => {
    const raw = JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { rules: [{ id: 'CVE-2024-12345', name: 'Test rule', shortDescription: { text: 'Test vulnerability' } }] } }, results: [{ ruleId: 'CVE-2024-12345', level: 'error', message: { text: 'Found unsafe pattern' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/app.js' } } }], properties: { severity: 'high' } }] }] })
    const parsed = parseSarif(raw)
    assert.equal(parsed.accepted, 1)
    assert.equal(parsed.findings[0].cve, 'CVE-2024-12345')
    assert.equal(parsed.findings[0].target, 'src/app.js')
    assert.equal(parsed.findings[0].severity, 'high')
    assert.equal(parsed.findings[0].status, 'candidate')
  })
  test('SARIF 导入只写候选项且不执行 URI 或代码内容', () => {
    const st = new RedteamStore(path.join(tmp, 'sarif-import'))
    try {
      const id = st.openEngagement('stage4-sarif', ['10.0.0.0/8']).id
      const raw = JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'scanner', rules: [{ id: 'RULE-1', name: 'Static issue' }] } }, results: [{ ruleId: 'RULE-1', message: { text: 'Observed issue' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'file:///tmp/untrusted.js' } } }] }] }] })
      const result = st.importSarifFindings(id, raw)
      assert.equal(result.accepted, 1)
      const item = st.listVulns(id, {}).items[0]
      assert.equal(item.status, 'candidate')
      assert.equal(item.target, 'file:///tmp/untrusted.js')
      assert.equal(item.source, 'sarif')
    } finally { st.close() }
  })

  test('超大 JSONL 被拒绝', () => {
    assert.throws(() => helpers.parseNucleiJsonl('x'.repeat(1024 * 1024 + 1)), /大小上限/)
  })
})
