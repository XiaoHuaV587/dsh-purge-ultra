/**
 * 计分命中溯源边界模块。
 *
 * 模块只接收已打开的 SQLite 句柄和 store 门面，不持有 RedteamStore 状态、
 * 不管理连接缓存、不直接导入 node:sqlite，也不读写宿主文件。
 */
import { safeUrl } from './store-utils.js'

/**
 * @typedef {import('node:sqlite').DatabaseSync} Database
 * @typedef {{ dirOf(id: string): string }} TraceStore
 * @typedef {Record<string, any>} Hit
 * @typedef {Record<string, any>} Row
 *
 * @typedef {object} HitTraceDependencies
 * @property {(row: unknown) => Record<string, unknown>} decryptRow
 * @property {(entryKind: string | null) => boolean | null} tunnelIsLegit
 * @property {Set<string>} accountPointCodes
 */

/**
 * @param {HitTraceDependencies} deps
 */
export function createHitTraceCollector(deps) {
  /**
   * @param {TraceStore} store
   * @param {Database} db
   * @param {Hit} hit
   * @param {string | null} engagementId
   */
  function collect(store, db, hit, engagementId) {
    const evidenceDir = engagementId ? store.dirOf(engagementId) : null
    /** @type {Row[]} */
    const steps = []
    /** @type {Map<number, Row>} */
    const stepById = new Map()
    const pushStep = (/** @type {Row | null | undefined} */ row) => {
      if (row === undefined || row === null) return
      if (stepById.has(row.id)) {
        const existing = /** @type {Row} */ (stepById.get(row.id))
        if (existing.inferred === true && row.inferred !== true) existing.inferred = false
        return
      }
      const step = {
        id: row.id, seq: row.seq, stage_code: row.stage_code, title: row.title || '',
        detail: row.detail || '', tool: row.tool || '', result: row.result || '',
        agent: row.agent || row.recorded_by || '', recorded_at: row.recorded_at || null,
        vuln_id: row.vuln_id ?? null, asset_id: row.asset_id ?? null, point_id: row.point_id ?? null,
        evidence_ref: row.evidence_ref || '', inferred: row.inferred === true,
      }
      stepById.set(step.id, step)
      steps.push(step)
    }
    const cols = 'id, seq, stage_code, title, detail, tool, agent, result, asset_id, vuln_id, access_id, point_id, evidence_ref, recorded_at'
    let stepSource = null
    try {
      if (hit.step_id !== null && hit.step_id !== undefined) {
        pushStep(/** @type {Row} */ (db.prepare(`SELECT ${cols} FROM attack_step WHERE id = ?`).get(hit.step_id)))
        if (steps.length > 0) stepSource = 'linked'
      }
      if (hit.vuln_id !== null && hit.vuln_id !== undefined) {
        for (const row of db.prepare(`SELECT ${cols} FROM attack_step WHERE vuln_id = ? ORDER BY seq, id`).all(hit.vuln_id)) {
          pushStep(/** @type {Row} */ (row))
        }
        if (stepSource === null && steps.length > 0) stepSource = 'vuln'
      }
      if (hit.asset_id !== null && hit.asset_id !== undefined && hit.point_id !== null && hit.point_id !== undefined) {
        for (const row of db.prepare(`SELECT ${cols} FROM attack_step WHERE asset_id = ? AND point_id = ? ORDER BY seq, id`).all(hit.asset_id, hit.point_id)) {
          pushStep(Object.assign({}, /** @type {Row} */ (row), { inferred: true }))
          if (stepSource === null) stepSource = 'point'
        }
      }
      if (steps.length === 0 && hit.asset_id !== null && hit.asset_id !== undefined) {
        for (const row of db.prepare(`SELECT ${cols} FROM attack_step WHERE asset_id = ? ORDER BY seq, id LIMIT 40`).all(hit.asset_id)) {
          pushStep(Object.assign({}, /** @type {Row} */ (row), { inferred: true }))
        }
        if (steps.length > 0) stepSource = 'asset'
      }
    } catch { /* 老库缺列时降级为“无步骤”，报告会标成无法复现 */ }
    steps.sort((a, b) => (a.seq === b.seq ? a.id - b.id : (a.seq ?? 0) - (b.seq ?? 0)))

    let vuln = null
    if (hit.vuln_id !== null && hit.vuln_id !== undefined) {
      try {
        const v = db.prepare('SELECT id, cve, title, severity, status, target, evidence, gained, source, found_by_agent, found_at FROM vuln WHERE id = ?').get(hit.vuln_id)
        if (v !== undefined) vuln = v
      } catch { vuln = null }
    }

    const targetHost = (() => {
      const t = String(hit.target || '').trim()
      if (t === '') return null
      const url = /^([a-z][a-z0-9+.-]*):\/\/(\[[^\]]+\]|[^/?#\s]+)/i.exec(t)
      let authority = url !== null ? url[2] : (/^([^\s/?#]+)/.exec(t) || [])[1]
      if (!authority) return null
      authority = authority.replace(/^\[|\]$/g, '').replace(/:\d{1,5}$/, '').toLowerCase()
      return authority === '' ? null : authority
    })()
    const asset = (hit.asset_id === null || hit.asset_id === undefined)
      ? undefined
      : (() => { try { return db.prepare('SELECT ip, primary_name, segment_cidr FROM asset WHERE id = ?').get(Number(hit.asset_id)) } catch { return undefined } })()
    const targetMatchesAsset = () => {
      if (targetHost === null) return true
      if (asset === undefined) return false
      const ip = String(asset.ip || '').toLowerCase()
      const name = String(asset.primary_name || '').toLowerCase()
      const cidr = String(asset.segment_cidr || '').toLowerCase()
      if (targetHost === ip || targetHost === name) return true
      const raw = String(hit.target || '').trim()
      if (raw.includes('/')) return true
      if (cidr !== '' && (targetHost === cidr || cidr.startsWith(targetHost + '/'))) return true
      const looksLikeHost = /^[0-9a-f.:\[\]]+$/i.test(targetHost) || targetHost.includes('.')
      return !looksLikeHost
    }
    const sameAsset = targetMatchesAsset()

    const credentials = []
    const accesses = []
    const webshells = []
    const tunnels = []
    if (sameAsset) {
      try {
        if (hit.asset_id !== null && hit.asset_id !== undefined) {
          credentials.push(...db.prepare(`SELECT id, host, username, secret_value, secret_enc, secret_type, privilege, source, tool, agent, found_at
            FROM credential WHERE asset_id = ? ORDER BY id LIMIT 20`).all(hit.asset_id).map(deps.decryptRow))
        } else if (targetHost !== null) {
          credentials.push(...db.prepare(`SELECT id, host, username, secret_value, secret_enc, secret_type, privilege, source, tool, agent, found_at
            FROM credential WHERE host LIKE ? ORDER BY id LIMIT 20`).all('%' + targetHost + '%').map(deps.decryptRow))
        }
      } catch { /* 忽略 */ }
      if (hit.asset_id !== null && hit.asset_id !== undefined) {
        try { accesses.push(...db.prepare('SELECT id, host, username, method, privilege, session_ref, obtained_at FROM access_session WHERE asset_id = ? ORDER BY id LIMIT 20').all(hit.asset_id)) } catch { /* 忽略 */ }
        try {
          webshells.push(...db.prepare('SELECT id, url, shell_type, pass_key, privilege, status, agent FROM webshell WHERE asset_id = ? ORDER BY id LIMIT 20').all(hit.asset_id)
            .map((w) => Object.assign({}, w, { url: safeUrl(w.url) })))
        } catch { /* 忽略 */ }
        try {
          tunnels.push(...db.prepare('SELECT id, kind, listen, entry, reach, entry_kind, status, command, agent FROM tunnel WHERE asset_id = ? ORDER BY id LIMIT 20').all(hit.asset_id)
            .map((t) => Object.assign({}, t, {
              legit: deps.tunnelIsLegit(t.entry_kind === null ? null : String(t.entry_kind)),
            })))
        } catch { /* 忽略 */ }
      }
    }

    const hasCommand = steps.some((s) => String(s.tool || '').trim() !== '')
    const gaps = []
    if (steps.length === 0) gaps.push('没有攻击步骤记录（`redteam_chain_add`）：说不清这一步的动作是怎么做的')
    else if (!hasCommand) gaps.push('攻击步骤没有写 `tool`（实际命令）：复现时不知道当时敲的是什么')
    if (hit.vuln_id === null || hit.vuln_id === undefined) gaps.push('没有关联 `vuln_id`：报告拿不到对应的原始请求')
    const accountCodes = new Set([...deps.accountPointCodes, 'web-account-user', 'web-account-admin', 'db-access'])
    if (credentials.length === 0 && accountCodes.has(hit.code)) {
      gaps.push('账号类得分但没有登记凭据（`redteam_credential_add`）：说不清账号密码从哪来')
    }
    const pivotCodes = new Set(['boundary', 'internal-pivot'])
    if (pivotCodes.has(hit.code) && tunnels.length === 0) {
      gaps.push('突破类得分但没有登记隧道（`redteam_tunnel_add`）：说不清通道怎么搭的')
    }

    const primary = steps.find((s) => String(s.title || '').trim() !== '') || steps[0]
    let how = ''
    if (hit.vuln_id !== null && hit.vuln_id !== undefined && vuln !== null) {
      how = '利用漏洞 ' + (vuln.cve ? vuln.cve + ' ' : '') + (vuln.title || '') + '（' + (vuln.severity || 'unknown') + '）'
    } else if (primary !== undefined) {
      how = primary.title || ''
    }
    if (primary !== undefined && String(primary.tool || '').trim() !== '') {
      how = (how === '' ? '' : how + '；') + '命令：' + String(primary.tool).trim()
    }
    return {
      engagement_dir: evidenceDir,
      steps, vuln, credentials, accesses, webshells, tunnels,
      how,
      step_source: stepSource,
      evidence_refs: steps.map((s) => s.evidence_ref).filter(Boolean),
      complete: gaps.length === 0,
      gaps,
    }
  }

  return { collect }
}
