import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'

/** @typedef {ReturnType<typeof import('./store-evidence-audit.js').collectEvidenceAuditSnapshot>} AuditSnapshot */

/**
 * Verify stored hashes and report missing evidence files for an audit snapshot.
 * @param {AuditSnapshot} snapshot
 * @param {() => string} getDirectory Resolve the engagement directory when checking external files.
 * @returns {{ totals: Record<string, number>, by_kind: AuditSnapshot['byKind'], legacy_sources: AuditSnapshot['legacy'],
 *   issues: AuditSnapshot['emptyContent'], integrity_issues: Array<{id: unknown, issue: string, expected?: unknown, actual?: string}> }}
 */
export function verifyEvidenceSnapshot(snapshot, getDirectory) {
  const integrityIssues = []
  for (const row of snapshot.evidenceRows) {
    if (row.content !== null && row.content !== undefined) {
      const actual = createHash('sha256').update(String(row.content), 'utf8').digest('hex')
      if (actual !== row.sha256) integrityIssues.push({ id: row.id, issue: 'hash_mismatch', expected: row.sha256, actual })
    } else if (row.source_table === 'shot' && row.external_ref) {
      const directory = getDirectory()
      const base = resolve(directory, 'shots')
      const filePath = resolve(directory, String(row.external_ref))
      if (!(filePath === base || filePath.startsWith(base + sep))) integrityIssues.push({ id: row.id, issue: 'external_path_outside_shots' })
      else if (!existsSync(filePath)) integrityIssues.push({ id: row.id, issue: 'external_file_missing' })
      else {
        try {
          const meta = row.metadata ? JSON.parse(String(row.metadata)) : {}
          if (meta.sha256) {
            const actual = createHash('sha256').update(readFileSync(filePath)).digest('hex')
            if (actual !== meta.sha256) integrityIssues.push({ id: row.id, issue: 'external_hash_mismatch', expected: meta.sha256, actual })
          }
        } catch { integrityIssues.push({ id: row.id, issue: 'external_file_unreadable' }) }
      }
    }
  }
  return {
    totals: {
      ...Object.fromEntries(Object.entries(snapshot.totals).map(([k, v]) => [k, Number(v || 0)])),
      hash_mismatch: integrityIssues.filter((x) => x.issue.includes('hash_mismatch')).length,
      missing_external_file: integrityIssues.filter((x) => x.issue === 'external_file_missing').length,
    },
    by_kind: snapshot.byKind,
    legacy_sources: snapshot.legacy,
    issues: snapshot.emptyContent,
    integrity_issues: integrityIssues,
  }
}
