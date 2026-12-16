/**
 * 访问资产边界模块：凭据、访问会话、WebShell 与内网隧道。
 *
 * 模块只接收已打开的 SQLite 句柄，不持有 RedteamStore 状态、不管理连接缓存、
 * 不直接导入 node:sqlite，也不读写宿主文件。加密和隧道判定等外部依赖由调用方注入。
 */
import { nowIso } from './ip-utils.js'
import { normalizeShellType, normalizeShellStatus } from './validate.js'
import { clampLimit, isSafeUrl, safeUrl } from './store-utils.js'

/**
 * @typedef {import('node:sqlite').DatabaseSync} Database
 * @typedef {string | number | bigint | Uint8Array | null} SqlValue
 * @typedef {{ migrated: number, failed: boolean, reason: string }} CredentialMigration
 * @typedef {(db: Database, entityKind: string, entityId: number | string, attribute: string,
 *   value: string, provenance: string, tool: string, scanRunId?: number | null) => void} ObserveCallback
 *
 * @typedef {object} AccessStore
 * @property {(id: string) => Database} db
 * @property {Map<string, CredentialMigration>} [credentialMigration]
 *
 * @typedef {object} AccessDependencies
 * @property {(value: string) => string} encryptSecret
 * @property {(row: unknown) => Record<string, unknown>} decryptRow
 * @property {Record<string, string>} tunnelEntryKinds
 * @property {(entryKind: string | null) => boolean | null} tunnelIsLegit
 *
 * @typedef {object} CredentialInput
 * @property {unknown} [host]
 * @property {unknown} [asset_id]
 * @property {unknown} [username]
 * @property {unknown} [secret_type]
 * @property {unknown} [secret_value]
 * @property {unknown} [secret]
 * @property {unknown} [password]
 * @property {unknown} [value]
 * @property {unknown} [secret_ref]
 * @property {unknown} [privilege]
 * @property {unknown} [source]
 * @property {unknown} [tool]
 * @property {unknown} [note]
 * @property {unknown} [found_by_agent]
 * @property {unknown} [agent]
 *
 * @typedef {object} AccessInput
 * @property {unknown} [host]
 * @property {unknown} [asset_id]
 * @property {unknown} [username]
 * @property {unknown} [method]
 * @property {unknown} [privilege]
 * @property {unknown} [session_ref]
 * @property {unknown} [note]
 * @property {unknown} [found_by_agent]
 *
 * @typedef {object} WebshellInput
 * @property {unknown} [url]
 * @property {unknown} [asset_id]
 * @property {unknown} [shell_type]
 * @property {unknown} [pass_key]
 * @property {unknown} [secret_ref]
 * @property {unknown} [privilege]
 * @property {unknown} [status]
 * @property {unknown} [note]
 * @property {unknown} [found_by_agent]
 * @property {unknown} [agent]
 * @property {unknown} [check_note]
 * @property {unknown} [latency_ms]
 * @property {unknown} [last_check]
 *
 * @typedef {object} TunnelInput
 * @property {unknown} [asset_id]
 * @property {unknown} [webshell_id]
 * @property {unknown} [kind]
 * @property {unknown} [listen]
 * @property {unknown} [entry]
 * @property {unknown} [reach]
 * @property {unknown} [entry_kind]
 * @property {unknown} [status]
 * @property {unknown} [pid]
 * @property {unknown} [command]
 * @property {unknown} [note]
 * @property {unknown} [found_by_agent]
 * @property {unknown} [agent]
 *
 * @typedef {Record<string, unknown>} ListFilter
 */

/**
 * @param {unknown} value
 * @returns {SqlValue}
 */
function sqlValue(value) {
  if (value === undefined || value === null) return null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return value
  if (value instanceof Uint8Array) return value
  return String(value)
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function asStringOrNull(value) {
  if (value === undefined || value === null) return null
  return String(value)
}

/**
 * @param {AccessDependencies} deps
 */
export function createAccessAssetOperations(deps) {
  /**
   * @param {AccessStore} store
   * @param {string} id
   * @param {CredentialInput} c
   */
  function addCredential(store, id, c) {
    const db = store.db(id)
    if (!c.host) throw new Error('添加凭据需要 host 字段（目标主机 IP 或域名）')
    const rawValue = c.secret_value ?? c.secret ?? c.password ?? c.value ?? null
    const enc = rawValue === null || rawValue === undefined || String(rawValue) === ''
      ? null
      : deps.encryptSecret(String(rawValue))
    db.prepare(`INSERT INTO credential(asset_id, host, username, secret_type, secret_value, secret_enc, secret_ref, privilege, source, tool, note, found_by_agent, found_at, agent)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(host, username, secret_type) DO UPDATE SET
        secret_value = excluded.secret_value,
        secret_enc = COALESCE(excluded.secret_enc, credential.secret_enc),
        secret_ref = COALESCE(excluded.secret_ref, credential.secret_ref),
        privilege = COALESCE(excluded.privilege, credential.privilege),
        note = COALESCE(excluded.note, credential.note),
        agent = COALESCE(excluded.agent, credential.agent),
        found_at = excluded.found_at`).run(
      sqlValue(c.asset_id), sqlValue(c.host), sqlValue(c.username ?? ''), sqlValue(c.secret_type ?? 'password'),
      null, enc,
      sqlValue(c.secret_ref), sqlValue(c.privilege), sqlValue(c.source), sqlValue(c.tool),
      sqlValue(c.note), sqlValue(c.found_by_agent), nowIso(), sqlValue(c.agent),
    )
    const row = db.prepare('SELECT id FROM credential WHERE host = ? AND username = ? AND secret_type = ?')
      .get(sqlValue(c.host), sqlValue(c.username ?? ''), sqlValue(c.secret_type ?? 'password'))
    if (row === undefined) throw new Error('credential write failed')
    return { id: Number(row.id) }
  }

  /**
   * @param {AccessStore} store
   * @param {string} id
   * @returns {CredentialMigration}
   */
  function credentialMigration(store, id) {
    const m = store.credentialMigration && store.credentialMigration.get(id)
    return m ? Object.assign({}, m) : { migrated: 0, failed: false, reason: '' }
  }

  /**
   * @param {AccessStore} store
   * @param {string} id
   * @param {ListFilter} [f]
   */
  function listCredentials(store, id, f = {}) {
    const db = store.db(id)
    const where = []
    const args = []
    if (f.host) { where.push('host = ?'); args.push(sqlValue(f.host)) }
    if (f.username) { where.push('username = ?'); args.push(sqlValue(f.username)) }
    if (f.withValue === true) where.push("(COALESCE(secret_enc,'') <> '' OR COALESCE(secret_value,'') <> '')")
    const clause = where.length ? 'WHERE ' + where.join(' AND ') : ''
    const limit = clampLimit(f.limit, 200, 1000)
    return db.prepare(`SELECT * FROM credential ${clause} ORDER BY id DESC LIMIT ?`)
      .all(...args, limit).map((row) => {
        const r = deps.decryptRow(row)
        if (!r.secret_enc && r.secret_value) r.secret_plain = true
        return r
      })
  }

  /**
   * @param {AccessStore} store
   * @param {string} id
   * @param {AccessInput} a
   * @param {ObserveCallback} observe
   */
  function addAccess(store, id, a, observe) {
    const db = store.db(id)
    if (!a.host) throw new Error('添加访问记录需要 host 字段（被拿下访问的主机）')
    const result = db.prepare(`INSERT INTO access_session(asset_id, host, username, method, privilege, session_ref, note, found_by_agent, obtained_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(
      sqlValue(a.asset_id), sqlValue(a.host), sqlValue(a.username), sqlValue(a.method), sqlValue(a.privilege),
      sqlValue(a.session_ref), sqlValue(a.note), sqlValue(a.found_by_agent), nowIso(),
    )
    if (a.asset_id !== undefined && a.asset_id !== null) {
      observe(db, 'asset', Number(a.asset_id), 'access', [a.method, a.username, a.privilege].filter(Boolean).join(' '), 'active', 'exploit', null)
    }
    return { id: Number(result.lastInsertRowid) }
  }

  /**
   * @param {AccessStore} store
   * @param {string} id
   * @param {ListFilter} [f]
   */
  function listAccess(store, id, f = {}) {
    const db = store.db(id)
    const where = []
    const args = []
    if (f.host) { where.push('host = ?'); args.push(sqlValue(f.host)) }
    const clause = where.length ? 'WHERE ' + where.join(' AND ') : ''
    const limit = clampLimit(f.limit, 200, 1000)
    return db.prepare(`SELECT * FROM access_session ${clause} ORDER BY id DESC LIMIT ?`).all(...args, limit)
  }

  /**
   * @param {AccessStore} store
   * @param {string} id
   * @param {WebshellInput} w
   * @param {ObserveCallback} observe
   */
  function addWebshell(store, id, w, observe) {
    const db = store.db(id)
    const url = asStringOrNull(w.url)
    if (!url) throw new Error('webshell.url required')
    if (!isSafeUrl(url)) throw new Error('webshell.url 非法：只允许 http(s):// 或以 / 开头的相对路径')
    const ts = nowIso()
    const existing = db.prepare('SELECT id FROM webshell WHERE url = ? AND COALESCE(pass_key, \'\') = COALESCE(?, \'\')')
      .get(url, sqlValue(w.pass_key))
    if (existing !== undefined) {
      db.prepare(`UPDATE webshell SET shell_type = COALESCE(?, shell_type), secret_ref = COALESCE(?, secret_ref),
        privilege = COALESCE(?, privilege), status = COALESCE(?, status), note = COALESCE(?, note),
        asset_id = COALESCE(?, asset_id), agent = COALESCE(?, agent), updated_at = ? WHERE id = ?`)
        .run(normalizeShellType(w.shell_type), sqlValue(w.secret_ref), sqlValue(w.privilege),
          w.status === undefined ? null : normalizeShellStatus(w.status),
          sqlValue(w.note), sqlValue(w.asset_id), sqlValue(w.agent), ts, existing.id)
      return { id: Number(existing.id), updated: true }
    }
    const result = db.prepare(`INSERT INTO webshell(asset_id, url, shell_type, pass_key, secret_ref, privilege,
      status, note, found_by_agent, created_at, updated_at, agent) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(sqlValue(w.asset_id), url, normalizeShellType(w.shell_type), sqlValue(w.pass_key), sqlValue(w.secret_ref),
        sqlValue(w.privilege), normalizeShellStatus(w.status), sqlValue(w.note), sqlValue(w.found_by_agent), ts, ts, sqlValue(w.agent))
    if (w.asset_id !== undefined && w.asset_id !== null) {
      observe(db, 'asset', Number(w.asset_id), 'webshell', url, 'active', 'exploit', null)
    }
    return { id: Number(result.lastInsertRowid), updated: false }
  }

  /**
   * @param {AccessStore} store
   * @param {string} id
   * @param {ListFilter} [f]
   */
  function listWebshells(store, id, f = {}) {
    const db = store.db(id)
    const where = []
    const args = []
    if (f.status) { where.push('status = ?'); args.push(sqlValue(f.status)) }
    if (f.asset_id) { where.push('asset_id = ?'); args.push(sqlValue(f.asset_id)) }
    const clause = where.length ? 'WHERE ' + where.join(' AND ') : ''
    const limit = clampLimit(f.limit, 200, 1000)
    return db.prepare(`SELECT w.*, a.ip AS asset_ip FROM webshell w
      LEFT JOIN asset a ON a.id = w.asset_id ${clause} ORDER BY w.id DESC LIMIT ?`).all(...args, limit)
      .map((row) => Object.assign({}, row, { url: safeUrl(asStringOrNull(row.url)) }))
  }

  /**
   * @param {AccessStore} store
   * @param {string} id
   * @param {number} wsId
   * @param {WebshellInput} patch
   */
  function updateWebshell(store, id, wsId, patch) {
    const db = store.db(id)
    const fields = ['status', 'check_note', 'latency_ms', 'last_check', 'privilege', 'note', 'secret_ref', 'shell_type']
    const sets = []
    const args = []
    for (const key of fields) {
      const fieldKey = /** @type {keyof WebshellInput} */ (key)
      if (patch[fieldKey] === undefined) continue
      let value = patch[fieldKey]
      if (key === 'shell_type') value = normalizeShellType(value)
      if (key === 'status') value = normalizeShellStatus(value)
      sets.push(`${key} = ?`); args.push(sqlValue(value))
    }
    if (sets.length === 0) throw new Error('nothing to update')
    sets.push('updated_at = ?'); args.push(nowIso())
    const result = db.prepare(`UPDATE webshell SET ${sets.join(', ')} WHERE id = ?`).run(...args, wsId)
    if (result.changes === 0) throw new Error('webshell not found')
    return { updated: true }
  }

  /**
   * @param {AccessStore} store
   * @param {string} id
   * @param {TunnelInput} t
   * @param {ObserveCallback} observe
   */
  function addTunnel(store, id, t, observe) {
    const db = store.db(id)
    const ts = nowIso()
    const rawEntryKind = t.entry_kind === undefined || t.entry_kind === null ? '' : String(t.entry_kind).trim()
    if (rawEntryKind !== '' && deps.tunnelEntryKinds[rawEntryKind] === undefined) {
      throw new Error('entry_kind 非法：' + JSON.stringify(t.entry_kind) + '。合法值只有 '
        + Object.keys(deps.tunnelEntryKinds).join(' / ') + '（' + Object.values(deps.tunnelEntryKinds).join(' / ') + '）。'
        + '留空会被当作"待确认"、不计入边界突破。')
    }
    const result = db.prepare(`INSERT INTO tunnel(asset_id, webshell_id, kind, listen, entry, reach, entry_kind,
      status, pid, command, note, found_by_agent, created_at, updated_at, agent) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(sqlValue(t.asset_id), sqlValue(t.webshell_id), sqlValue(t.kind ?? 'socks5'), sqlValue(t.listen), sqlValue(t.entry),
        sqlValue(t.reach), sqlValue(rawEntryKind === '' ? null : rawEntryKind), sqlValue(t.status ?? 'active'), sqlValue(t.pid), sqlValue(t.command), sqlValue(t.note),
        sqlValue(t.found_by_agent), ts, ts, sqlValue(t.agent))
    if (t.asset_id !== undefined && t.asset_id !== null) {
      observe(db, 'asset', Number(t.asset_id), 'tunnel', `${t.kind || 'socks5'} ${t.listen || ''}`.trim(), 'active', 'exploit', null)
    }
    const entryKind = rawEntryKind === '' ? null : rawEntryKind
    const legit = deps.tunnelIsLegit(entryKind)
    return {
      id: Number(result.lastInsertRowid),
      entry_kind: entryKind,
      legit,
      warning: legit === false
        ? '已登记，但 entry_kind=self-only（只在自己 VPS/自建服务器上开的通道）—— 这不算隧道、不算边界突破/内网突破。必须是目标侧发起的通道：目标反弹 shell 到我的服务器、目标上跑 frp 客户端、或经目标 WebShell 建的 suo5/HTTP 隧道。'
        : (legit === null
          ? '建议补 entry_kind 说明"目标侧的那一端是什么"（target-outbound / target-http / target-agent）；不声明时界面按"待确认"显示，也不计入突破凭证。'
          : undefined),
    }
  }

  /**
   * @param {AccessStore} store
   * @param {string} id
   * @param {ListFilter} [f]
   */
  function listTunnels(store, id, f = {}) {
    const db = store.db(id)
    const where = []
    const args = []
    if (f.status) { where.push('t.status = ?'); args.push(sqlValue(f.status)) }
    if (f.asset_id) { where.push('t.asset_id = ?'); args.push(sqlValue(f.asset_id)) }
    const clause = where.length ? 'WHERE ' + where.join(' AND ') : ''
    const limit = clampLimit(f.limit, 200, 1000)
    return db.prepare(`SELECT t.*, a.ip AS asset_ip, w.url AS webshell_url FROM tunnel t
      LEFT JOIN asset a ON a.id = t.asset_id
      LEFT JOIN webshell w ON w.id = t.webshell_id ${clause} ORDER BY t.id DESC LIMIT ?`).all(...args, limit)
      .map((row) => Object.assign({}, row, {
        legit: deps.tunnelIsLegit(asStringOrNull(row.entry_kind)),
        entry_kind_label: deps.tunnelEntryKinds[asStringOrNull(row.entry_kind) ?? ''] || null,
        webshell_url: safeUrl(asStringOrNull(row.webshell_url)),
      }))
  }

  /**
   * @param {AccessStore} store
   * @param {string} id
   * @param {number} tId
   * @param {TunnelInput} patch
   */
  function updateTunnel(store, id, tId, patch) {
    const db = store.db(id)
    const fields = ['status', 'check_note', 'latency_ms', 'last_check', 'listen', 'reach', 'entry', 'entry_kind', 'pid', 'command', 'note']
    const sets = []
    const args = []
    const tunnelStatuses = ['active', 'down', 'closed', 'unknown']
    for (const key of fields) {
      const fieldKey = /** @type {keyof TunnelInput} */ (key)
      if (patch[fieldKey] === undefined) continue
      let value = patch[fieldKey]
      if (key === 'entry_kind') {
        const raw = value === null ? '' : String(value).trim()
        if (raw !== '' && deps.tunnelEntryKinds[raw] === undefined) {
          throw new Error('entry_kind 非法：' + JSON.stringify(value) + '。合法值只有 '
            + Object.keys(deps.tunnelEntryKinds).join(' / ') + '。')
        }
        value = raw === '' ? null : raw
      }
      if (key === 'status') {
        const raw = String(value).trim()
        if (!tunnelStatuses.includes(raw)) {
          throw new Error('tunnel status 非法：' + JSON.stringify(value) + '。合法值只有 ' + tunnelStatuses.join(' / ') + '。')
        }
        value = raw
      }
      sets.push(`${key} = ?`); args.push(sqlValue(value))
    }
    if (sets.length === 0) throw new Error('nothing to update')
    sets.push('updated_at = ?'); args.push(nowIso())
    const result = db.prepare(`UPDATE tunnel SET ${sets.join(', ')} WHERE id = ?`).run(...args, tId)
    if (result.changes === 0) throw new Error('tunnel not found')
    return { updated: true }
  }

  return {
    addCredential, credentialMigration, listCredentials,
    addAccess, listAccess,
    addWebshell, listWebshells, updateWebshell,
    addTunnel, listTunnels, updateTunnel,
  }
}
