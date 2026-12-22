/**
 * 漏洞写入、导入和查询编排。
 *
 * 边界：本模块不持有 RedteamStore 状态、不直接导入 node:sqlite，也不读写宿主文件；
 * 数据库句柄、观察回调和尚未完成 strict 收口的历史依赖通过工厂参数注入。
 */
import { createHash } from 'node:crypto'
import { SEVERITIES, VULN_STATUSES } from './store-metadata-data.js'

/**
 * @typedef {object} VulnerabilityDeps
 * @property {typeof createHash} createHash
 * @property {() => string} nowIso
 * @property {(value: unknown) => unknown} normGained
 * @property {(value: unknown) => string | null} normalizeCveId
 * @property {(value: unknown) => string | null} normalizeConfidence
 * @property {(input: any) => any} assessVulnerability
 * @property {(raw: unknown, options?: any) => any} parseNucleiJsonl
 * @property {(raw: unknown, options?: any) => any} parseSarif
 * @property {(filter: any) => any} buildVulnFilter
 * @property {(db: any, clause: string, args: unknown[]) => number} countVulns
 * @property {(db: any, clause: string, args: unknown[], limit: number) => any[]} listVulnRows
 * @property {(db: any, vulnId: number) => any[]} listVulnEvidence
 * @property {(db: any, vulnId: number) => any[]} listVulnObservations
 * @property {(db: any, vulnId: number) => any[]} listVulnStatusHistory
 * @property {(db: any) => any} collectVulnStats
 */

/**
 * @typedef {object} StoreLike
 * @property {(id: string) => any} db
 */

/**
 * @typedef {(
 *   entityKind: string,
 *   entityId: number,
 *   attr: string,
 *   value: string,
 *   provenance: string,
 *   tool: string | null,
 *   scanRunId?: number | null
 * ) => void} ObserveFn
 */

/**
 * @param {VulnerabilityDeps} deps
 */
export function createVulnerabilityOperations(deps) {
  /**
   * @param {any} db
   * @param {number} vulnId
   * @param {any} finding
   * @param {string} severity
   * @param {string | null} confidence
   */
  function recordVulnObservation(db, vulnId, finding, severity, confidence) {
    const evidence = finding.evidence == null ? null : String(finding.evidence).slice(0, 20000)
    const source = finding.source == null ? null : String(finding.source).slice(0, 256)
    const target = finding.target == null ? null : String(finding.target).slice(0, 2048)
    const agent = finding.agent == null
      ? (finding.found_by_agent == null ? null : String(finding.found_by_agent).slice(0, 128))
      : String(finding.agent).slice(0, 128)
    const scanRunId = finding.scan_run_id == null ? null : Number(finding.scan_run_id)
    /** @type {unknown[]} */
    const fingerprintParts = [source, target, severity, confidence, evidence, agent]
    if (scanRunId !== null) fingerprintParts.push(scanRunId)
    const fingerprint = deps.createHash('sha256').update(JSON.stringify(fingerprintParts)).digest('hex')
    db.prepare(`INSERT OR IGNORE INTO vuln_observation(vuln_id, fingerprint, source, target, severity, confidence, evidence, agent, observed_at, scan_run_id)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(vulnId, fingerprint, source, target, severity, confidence, evidence, agent, deps.nowIso(), scanRunId)
  }

  return {
    /**
     * 记录一条漏洞；带 CVE 时按 (asset_id, cve, target) 幂等更新。
     *
     * @param {StoreLike} store
     * @param {string} id
     * @param {any} v
     * @param {ObserveFn} observe
     */
    addVuln(store, id, v, observe) {
      if (!v || !String(v.title ?? '').trim()) throw new Error('vuln.title required')
      const db = store.db(id)
      const assetId = v.asset_id == null ? null : Number(v.asset_id)
      const portId = v.port_id == null ? null : Number(v.port_id)
      const scanRunId = v.scan_run_id == null ? null : Number(v.scan_run_id)
      if (assetId !== null && (!Number.isSafeInteger(assetId) || assetId <= 0 || !db.prepare('SELECT 1 FROM asset WHERE id = ?').get(assetId))) {
        throw new Error('vuln.asset_id 不存在或无效')
      }
      let resolvedAssetId = assetId
      if (portId !== null) {
        if (!Number.isSafeInteger(portId) || portId <= 0) throw new Error('vuln.port_id 无效')
        const portRow = db.prepare('SELECT asset_id FROM port WHERE id = ?').get(portId)
        if (!portRow) throw new Error('vuln.port_id 不存在')
        if (resolvedAssetId !== null && Number(portRow.asset_id) !== resolvedAssetId) {
          throw new Error('vuln.port_id 与 asset_id 不属于同一资产')
        }
        resolvedAssetId ??= Number(portRow.asset_id)
      }
      if (scanRunId !== null && (!Number.isSafeInteger(scanRunId) || scanRunId <= 0
        || !db.prepare('SELECT 1 FROM scan_run WHERE id = ?').get(scanRunId))) {
        throw new Error('vuln.scan_run_id 不存在或无效')
      }

      const severityGiven = SEVERITIES.includes(v.severity)
      const severity = severityGiven ? v.severity : 'info'
      const cve = deps.normalizeCveId(v.cve)
      const confidence = deps.normalizeConfidence(v.confidence)
      const statusGiven = VULN_STATUSES.includes(v.status)
      const status = statusGiven ? v.status : 'candidate'
      const existing = cve
        ? db.prepare("SELECT id FROM vuln WHERE asset_id IS ? AND cve = ? AND COALESCE(target, '') = ?")
          .get(resolvedAssetId, cve, v.target ?? '')
        : db.prepare("SELECT id FROM vuln WHERE asset_id IS ? AND COALESCE(cve, '') = '' AND title = ? AND COALESCE(target, '') = ?")
          .get(resolvedAssetId, v.title ?? '', v.target ?? '')

      if (existing !== undefined) {
        db.prepare(`UPDATE vuln SET
            title = COALESCE(?, title), severity = COALESCE(?, severity), status = COALESCE(?, status),
            evidence = COALESCE(NULLIF(evidence, ''), ?), confidence = COALESCE(confidence, ?),
            source = COALESCE(NULLIF(source, ''), ?), target = COALESCE(?, target),
            found_by_agent = COALESCE(?, found_by_agent), gained = COALESCE(?, gained),
            asset_id = COALESCE(asset_id, ?), port_id = COALESCE(port_id, ?),
            agent = COALESCE(?, agent)
          WHERE id = ?`).run(
          v.title ?? null, severityGiven ? severity : null, statusGiven ? status : null, v.evidence ?? null, confidence,
          v.source ?? null, v.target ?? null, v.found_by_agent ?? null, deps.normGained(v.gained),
          resolvedAssetId, portId, v.agent ?? null, existing.id,
        )
        recordVulnObservation(db, existing.id, { ...v, scan_run_id: scanRunId }, severity, confidence)
        if (resolvedAssetId !== null) {
          observe('asset', resolvedAssetId, 'vuln', [cve, v.title].filter(Boolean).join(' '), 'active', v.source ?? null, scanRunId)
        }
        return { id: existing.id, updated: true, observation_recorded: true }
      }

      const result = db.prepare(`INSERT INTO vuln(asset_id, port_id, cve, title, severity, source, confidence, status, evidence, target, gained, found_by_agent, found_at, agent)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        resolvedAssetId, portId, cve, v.title ?? null, severity,
        v.source ?? null, confidence, status, v.evidence ?? null, v.target ?? null,
        deps.normGained(v.gained), v.found_by_agent ?? null, deps.nowIso(), v.agent ?? null,
      )
      const vulnId = Number(result.lastInsertRowid)
      recordVulnObservation(db, vulnId, { ...v, scan_run_id: scanRunId }, severity, confidence)
      if (resolvedAssetId !== null) {
        observe('asset', resolvedAssetId, 'vuln', [cve, v.title].filter(Boolean).join(' '), 'active', v.source ?? null, scanRunId)
      }
      return { id: vulnId, updated: false }
    },

    /**
     * Import existing SARIF findings as candidates; artifact URIs and code flows are data only.
     *
     * @param {StoreLike} store
     * @param {string} id
     * @param {unknown} raw
     * @param {any} options
     * @param {ObserveFn} observe
     */
    importSarifFindings(store, id, raw, options, observe) {
      const parsed = deps.parseSarif(raw, options)
      const db = store.db(id)
      db.exec('BEGIN IMMEDIATE')
      try {
        const results = []
        for (const finding of parsed.findings) {
          const result = this.addVuln(store, id, {
            title: finding.title,
            cve: finding.cve,
            severity: finding.severity,
            source: finding.source,
            target: finding.target,
            evidence: finding.evidence || 'SARIF finding without message',
            status: 'candidate',
            confidence: null,
            agent: 'sarif-import',
            found_by_agent: 'sarif-import',
          }, observe)
          results.push({ ...result, run: finding.run, result: finding.result })
        }
        db.exec('COMMIT')
        return { parsed: parsed.parsed, accepted: parsed.accepted, errors: parsed.errors, results }
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* preserve original error */ }
        throw error
      }
    },

    /**
     * @param {StoreLike} store
     * @param {string} id
     * @param {any} f
     */
    listVulns(store, id, f) {
      const db = store.db(id)
      const filter = deps.buildVulnFilter(f)
      const total = deps.countVulns(db, filter.clause, filter.args)
      const items = deps.listVulnRows(db, filter.clause, filter.args, filter.limit)
      const clipped = (/** @type {unknown} */ t) => (t === null || t === undefined
        ? null
        : (String(t).length > 60000 ? String(t).slice(0, 60000) + '\n…（截断）' : String(t)))
      for (const item of items) {
        item.http_evidence = deps.listVulnEvidence(db, item.id).map((e) => Object.assign({}, e, {
          request: clipped(e.request), response: clipped(e.response),
        }))
        item.observations = deps.listVulnObservations(db, item.id)
        item.status_history = deps.listVulnStatusHistory(db, item.id)
        item.triage = deps.assessVulnerability({ ...item, http_evidence_count: item.http_evidence.length })
      }
      return { total, items }
    },

    /**
     * Import already-produced Nuclei JSONL as candidate findings; never executes templates.
     *
     * @param {StoreLike} store
     * @param {string} id
     * @param {unknown} raw
     * @param {any} options
     * @param {ObserveFn} observe
     */
    importNucleiFindings(store, id, raw, options, observe) {
      const parsed = deps.parseNucleiJsonl(raw, options)
      const db = store.db(id)
      db.exec('BEGIN IMMEDIATE')
      try {
        const results = []
        for (const finding of parsed.findings) {
          const result = this.addVuln(store, id, {
            title: finding.title,
            cve: finding.cve,
            severity: finding.severity,
            source: finding.source,
            target: finding.target,
            evidence: finding.evidence || `template=${finding.template_id || 'unknown'}`,
            status: 'candidate',
            confidence: null,
            agent: 'nuclei-import',
            found_by_agent: 'nuclei-import',
          }, observe)
          results.push({ ...result, template_id: finding.template_id, line: finding.line })
        }
        db.exec('COMMIT')
        return { parsed: parsed.parsed, accepted: parsed.accepted, errors: parsed.errors, results }
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* preserve original error */ }
        throw error
      }
    },

    /**
     * @param {StoreLike} store
     * @param {string} id
     * @param {number} vulnId
     * @param {any} patch
     */
    updateVuln(store, id, vulnId, patch) {
      const db = store.db(id)
      const current = db.prepare('SELECT * FROM vuln WHERE id = ?').get(Number(vulnId))
      if (current === undefined) return { updated: false }
      const nextStatus = VULN_STATUSES.includes(patch.status) ? patch.status : current.status
      db.prepare(`UPDATE vuln SET status = ?, severity = ?, evidence = COALESCE(?, evidence), confidence = COALESCE(?, confidence),
          gained = COALESCE(?, gained), title = COALESCE(?, title)
        WHERE id = ?`).run(
        nextStatus, SEVERITIES.includes(patch.severity) ? patch.severity : current.severity,
        patch.evidence ?? null, deps.normalizeConfidence(patch.confidence), deps.normGained(patch.gained), patch.title ?? null, Number(vulnId),
      )
      if (nextStatus !== current.status) {
        const reason = patch.reason == null ? null : String(patch.reason).trim().slice(0, 2000)
        const changedBy = patch.changed_by == null ? null : String(patch.changed_by).slice(0, 128)
        db.prepare(`INSERT INTO vuln_status_history(vuln_id, old_status, new_status, reason, changed_by, changed_at)
          VALUES(?,?,?,?,?,?)`).run(Number(vulnId), current.status, nextStatus, reason, changedBy, deps.nowIso())
      }
      return { updated: true, id: Number(vulnId), status: nextStatus, status_changed: nextStatus !== current.status }
    },

    /**
     * @param {StoreLike} store
     * @param {string} id
     */
    vulnStats(store, id) {
      return deps.collectVulnStats(store.db(id))
    },
  }
}
