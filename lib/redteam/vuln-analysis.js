/**
 * Vulnerability evidence normalization and triage helpers.
 * This module is deliberately offline and non-executing: it parses findings,
 * never runs templates, payloads, commands, or proof-of-concept code.
 */

const SEVERITY_WEIGHT = Object.freeze({ critical: 10, high: 8, medium: 6, low: 4, info: 1 })
/** @typedef {keyof typeof SEVERITY_WEIGHT} Severity */
/** @typedef {Record<string, any>} ParsedRecord */
/** @typedef {{severity?: unknown, confidence?: unknown, evidence?: unknown, http_evidence_count?: unknown, cve?: unknown}} VulnerabilityAssessmentInput */
/** @typedef {{detectedVersion?: unknown, detected_version?: unknown, introduced?: unknown, fixed?: unknown, lastAffected?: unknown, last_affected?: unknown}} AffectedVersionInput */
const MAX_JSONL_BYTES = 1024 * 1024
const MAX_JSONL_LINES = 10000

/** @param {unknown} value @returns {string|null} */
export function normalizeCveId(value) {
  if (value === undefined || value === null || value === '') return null
  const text = String(value).trim().toUpperCase()
  if (!/^CVE-\d{4}-\d{1,}$/.test(text)) throw new Error('CVE 编号格式无效')
  return text
}

/** @param {unknown} value @returns {number|null} */
export function normalizeConfidence(value) {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error('confidence 必须是 0 到 1 之间的有限数字')
  return Math.round(n * 1000) / 1000
}

/**
 * Explainable triage score, not CVSS and not a probability of compromise.
 * Severity, evidence completeness and analyst confidence remain separate.
 */
/** @param {VulnerabilityAssessmentInput} [input] */
export function assessVulnerability(input = {}) {
  const severityKey = /** @type {PropertyKey} */ (input.severity)
  const severity = Object.hasOwn(SEVERITY_WEIGHT, severityKey) ? /** @type {Severity} */ (severityKey) : 'info'
  const confidence = normalizeConfidence(input.confidence) ?? 0.5
  const evidence = String(input.evidence ?? '').trim()
  const httpEvidenceCount = Number.isFinite(Number(input.http_evidence_count))
    ? Math.max(0, Math.min(1000, Math.floor(Number(input.http_evidence_count)))) : 0
  const hasCve = /^CVE-\d{4}-\d{1,}$/i.test(String(input.cve ?? '').trim())
  const completeness = Math.min(1,
    (evidence.length > 0 ? 0.55 : 0) +
    (httpEvidenceCount > 0 ? 0.30 : 0) +
    (hasCve ? 0.15 : 0))
  const severityBase = SEVERITY_WEIGHT[/** @type {Severity} */ (severity)]
  const score = Math.round(severityBase * (0.5 + confidence * 0.5) * (0.6 + completeness * 0.4) * 10) / 10
  return {
    priority_score: score,
    severity_base: severityBase,
    confidence,
    evidence_completeness: Math.round(completeness * 100) / 100,
    explanation: [
      `严重级别 ${severity}（基础权重 ${severityBase}/10）`,
      `置信度 ${(confidence * 100).toFixed(1)}%`,
      `证据完整度 ${(completeness * 100).toFixed(0)}%`,
    ],
    score_kind: 'triage-priority-not-CVSS-or-compromise-probability',
  }
}



/**
 * Conservative version-range evaluator. It only evaluates an explicitly supplied
 * affected-version interval; it does not fetch or invent CVE/vendor ranges.
 * Versions must be numeric dotted segments (optional leading v). Unknown is a
 * first-class result whenever either the detected version or range is ambiguous.
 */
/** @param {unknown} value @returns {number[]|null} */
function parseNumericVersion(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const text = String(value).trim().replace(/^v(?=\d)/i, '')
  if (!/^\d+(?:\.\d+){0,7}$/.test(text)) return null
  return text.split('.').map((part) => Number(part))
}

/** @param {unknown} left @param {unknown} right @returns {number|null} */
function compareNumericVersions(left, right) {
  const a = parseNumericVersion(left)
  const b = parseNumericVersion(right)
  if (!a || !b) return null
  const length = Math.max(a.length, b.length)
  for (let i = 0; i < length; i++) {
    const av = a[i] ?? 0
    const bv = b[i] ?? 0
    if (av < bv) return -1
    if (av > bv) return 1
  }
  return 0
}

/** @param {AffectedVersionInput} [input] */
export function evaluateAffectedVersion(input = {}) {
  const detected = input.detectedVersion ?? input.detected_version
  const introduced = input.introduced
  const fixed = input.fixed
  const lastAffected = input.lastAffected ?? input.last_affected
  if (!parseNumericVersion(detected)) return { status: 'unknown', reason: 'detected-version-missing-or-unsupported', detected_version: detected ?? null }
  const hasLower = introduced !== undefined && introduced !== null && String(introduced).trim() !== ''
  const hasFixed = fixed !== undefined && fixed !== null && String(fixed).trim() !== ''
  const hasLast = lastAffected !== undefined && lastAffected !== null && String(lastAffected).trim() !== ''
  if (!hasLower && !hasFixed && !hasLast) return { status: 'unknown', reason: 'no-authoritative-version-range', detected_version: String(detected) }
  for (const bound of [introduced, fixed, lastAffected].filter((x) => x !== undefined && x !== null && String(x).trim() !== '')) {
    if (!parseNumericVersion(bound)) return { status: 'unknown', reason: 'unsupported-version-bound', detected_version: String(detected) }
  }
  if ((hasLower && hasFixed && /** @type {number} */ (compareNumericVersions(introduced, fixed)) >= 0) ||
      (hasLower && hasLast && /** @type {number} */ (compareNumericVersions(introduced, lastAffected)) > 0) ||
      (hasFixed && hasLast && /** @type {number} */ (compareNumericVersions(fixed, lastAffected)) > 0)) {
    return { status: 'unknown', reason: 'contradictory-version-range', detected_version: String(detected) }
  }
  if (hasLower && /** @type {number} */ (compareNumericVersions(detected, introduced)) < 0) return { status: 'not-affected', reason: 'below-introduced-version', detected_version: String(detected) }
  if (hasFixed && /** @type {number} */ (compareNumericVersions(detected, fixed)) >= 0) return { status: 'not-affected', reason: 'at-or-above-fixed-version', detected_version: String(detected) }
  if (hasLast && /** @type {number} */ (compareNumericVersions(detected, lastAffected)) > 0) return { status: 'not-affected', reason: 'above-last-affected-version', detected_version: String(detected) }
  return { status: 'affected', reason: 'within-explicit-affected-version-range', detected_version: String(detected) }
}

/** Parse SARIF 2.1.0 findings only; never executes artifact URIs or code flows. */
/** @param {unknown} raw @param {{maxBytes?: number, maxFindings?: number}} [options] */
export function parseSarif(raw, options = {}) {
  const text = String(raw ?? '')
  const maxBytes = Math.max(1024, Math.min(MAX_JSONL_BYTES * 4, Number(options.maxBytes) || MAX_JSONL_BYTES * 4))
  const maxFindings = Math.max(1, Math.min(MAX_JSONL_LINES, Number(options.maxFindings) || MAX_JSONL_LINES))
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('SARIF 超过解析大小上限')
  let doc
  try { doc = JSON.parse(text) } catch { throw new Error('SARIF JSON 格式无效') }
  if (!doc || typeof doc !== 'object' || doc.version !== '2.1.0' || !Array.isArray(doc.runs)) throw new Error('SARIF 2.1.0 文档结构无效')
  /** @type {ParsedRecord[]} */
  const findings = []
  /** @type {ParsedRecord[]} */
  const errors = []
  for (let runIndex = 0; runIndex < doc.runs.length; runIndex++) {
    const run = doc.runs[runIndex]
    if (!run || typeof run !== 'object' || !Array.isArray(run.results)) {
      errors.push({ run: runIndex, reason: 'invalid-run-results' })
      continue
    }
    const rules = new Map((Array.isArray(run.tool?.driver?.rules) ? run.tool.driver.rules : [])
      .filter((/** @type {ParsedRecord} */ rule) => rule && typeof rule.id === 'string').map((/** @type {ParsedRecord} */ rule) => [rule.id, rule]))
    for (let resultIndex = 0; resultIndex < run.results.length; resultIndex++) {
      if (findings.length >= maxFindings) throw new Error('SARIF 结果数量超过上限')
      const result = run.results[resultIndex]
      if (!result || typeof result !== 'object') {
        errors.push({ run: runIndex, result: resultIndex, reason: 'invalid-result' })
        continue
      }
      const ruleId = String(result.ruleId ?? '').trim().slice(0, 256)
      const rule = rules.get(ruleId) || {}
      const message = String(result.message?.text ?? result.message?.markdown ?? rule.shortDescription?.text ?? '').trim().slice(0, 4000)
      const location = result.locations?.[0]?.physicalLocation
      const uri = String(location?.artifactLocation?.uri ?? '').trim().slice(0, 2048)
      const title = String(rule.name ?? rule.shortDescription?.text ?? ruleId ?? 'SARIF finding').trim().slice(0, 512)
      if (!ruleId && !message && !uri && !title) {
        errors.push({ run: runIndex, result: resultIndex, reason: 'missing-identity' })
        continue
      }
      const properties = result.properties && typeof result.properties === 'object' ? result.properties : {}
      const severityRaw = String(properties.severity ?? properties['security-severity-label'] ?? '').toLowerCase()
      const severity = Object.hasOwn(SEVERITY_WEIGHT, severityRaw) ? severityRaw : 'info'
      const textForCve = [ruleId, title, message, JSON.stringify(properties)].join(' ')
      const cveMatch = textForCve.match(/CVE-\d{4}-\d{1,}/i)
      findings.push({
        title: title || 'SARIF finding',
        cve: cveMatch ? normalizeCveId(cveMatch[0]) : null,
        severity,
        source: 'sarif',
        target: uri || null,
        evidence: [ruleId && `rule=${ruleId}`, message].filter(Boolean).join('\n').slice(0, 6000),
        confidence: null,
        status: 'candidate',
        run: runIndex,
        result: resultIndex,
      })
    }
  }
  return { findings, errors, parsed: doc.runs.reduce((/** @type {number} */ n, /** @type {ParsedRecord} */ run) => n + (Array.isArray(run?.results) ? run.results.length : 0), 0), accepted: findings.length }
}

/** Parse Nuclei JSONL output only. Findings remain candidates until human review. */
/** @param {unknown} raw @param {{maxBytes?: number, maxLines?: number}} [options] */
export function parseNucleiJsonl(raw, options = {}) {
  const text = String(raw ?? '')
  const maxBytes = Math.max(1024, Math.min(MAX_JSONL_BYTES, Number(options.maxBytes) || MAX_JSONL_BYTES))
  const maxLines = Math.max(1, Math.min(MAX_JSONL_LINES, Number(options.maxLines) || MAX_JSONL_LINES))
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('Nuclei JSONL 超过解析大小上限')
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '')
  if (lines.length > maxLines) throw new Error('Nuclei JSONL 超过行数上限')
  /** @type {ParsedRecord[]} */
  const findings = []
  /** @type {ParsedRecord[]} */
  const errors = []
  for (let i = 0; i < lines.length; i++) {
    let row
    try { row = JSON.parse(lines[i]) } catch { errors.push({ line: i + 1, reason: 'invalid-json' }); continue }
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      errors.push({ line: i + 1, reason: 'invalid-record' }); continue
    }
    const info = row.info && typeof row.info === 'object' ? row.info : {}
    const severityRaw = String(info.severity ?? 'info').toLowerCase()
    const severity = Object.hasOwn(SEVERITY_WEIGHT, severityRaw) ? severityRaw : 'info'
    const templateId = String(row['template-id'] ?? row.templateID ?? '').trim().slice(0, 256)
    const matchedAt = String(row['matched-at'] ?? row.host ?? '').trim().slice(0, 2048)
    const name = String(info.name ?? row.name ?? templateId ?? 'Nuclei finding').trim().slice(0, 512)
    if (!templateId && !matchedAt && !name) {
      errors.push({ line: i + 1, reason: 'missing-identity' }); continue
    }
    const tags = Array.isArray(info.tags) ? info.tags : String(info.tags ?? '').split(',')
    findings.push({
      title: name || 'Nuclei finding',
      cve: normalizeCveId((String(info.classification?.cve_id ?? info.classification?.['cve-id'] ?? '').match(/CVE-\d{4}-\d{1,}/i) || [])[0]) ,
      severity,
      source: 'nuclei-jsonl',
      target: matchedAt || null,
      evidence: [templateId && `template=${templateId}`, row['matcher-name'] && `matcher=${String(row['matcher-name']).slice(0, 256)}`,
        Array.isArray(row['extracted-results']) ? `extracted=${row['extracted-results'].slice(0, 10).map((x) => String(x).slice(0, 300)).join(' | ')}` : '']
        .filter(Boolean).join('\n').slice(0, 4000),
      confidence: null,
      status: 'candidate',
      tags: tags.map((/** @type {unknown} */ tag) => String(tag).trim().slice(0, 64)).filter(Boolean).slice(0, 32),
      template_id: templateId || null,
      line: i + 1,
    })
  }
  return { findings, errors, parsed: lines.length, accepted: findings.length }
}
