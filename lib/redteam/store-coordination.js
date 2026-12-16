/**
 * 多智能体协作任务账本的 SQLite 状态操作。
 *
 * 本模块只接收已经打开的数据库句柄（或 RedteamStore 门面用于解析句柄），
 * 不持有 `RedteamStore` 状态、不管理句柄缓存、不直接导入 `node:sqlite`，
 * 也不访问宿主或 Cordis。这样可以把任务 CRUD / 状态迁移从 5000 多行的
 * `store-core.js` 中拆出独立边界，同时保持原类方法的调用语义不变。
 */
import { nowIso } from './ip-utils.js'
import { clampLimit } from './store-utils.js'

const ALLOWED_ROLES = new Set(['plan', 'recon', 'assess', 'vuln-scan', 'report'])
/** @typedef {Record<string, unknown> & {id?: number|bigint, parent_task_id?: number|null, status: string, assigned_session_id: string|null, result_summary: string|null, blocker: string|null}} CoordinationTask */
/** @typedef {{db: (id: string) => import('node:sqlite').DatabaseSync, listEngagements: () => {id: string}[]}} CoordinationStore */
/** @typedef {{title?: unknown, role?: unknown, scope_summary?: unknown, task_key?: unknown, parent_task_id?: unknown, created_by?: unknown}} CreateTaskInput */
/** @typedef {{status?: unknown, assigned_session_id?: unknown, result_summary?: unknown, blocker?: unknown, actor?: unknown}} UpdateTaskInput */
/** @typedef {{event_id?: unknown, reason?: unknown}} SubagentEndDetails */
/** @typedef {{status?: unknown, role?: unknown, limit?: unknown}} TaskFilters */
const STATUS_TRANSITIONS = {
  planned: ['assigned', 'running', 'blocked', 'cancelled'],
  assigned: ['running', 'blocked', 'failed', 'cancelled'],
  running: ['blocked', 'completed', 'failed', 'cancelled'],
  blocked: ['assigned', 'running', 'completed', 'failed', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
}

/**
 * 读取一条协作任务。
 * @param {import('node:sqlite').DatabaseSync} db - 已打开的靶标数据库句柄。
 * @param {number|string} taskId - 任务 id。
 * @returns {CoordinationTask|null} 任务行；不存在时返回 null。
 */
export function getCoordinationTask(db, taskId) {
  const row = /** @type {CoordinationTask|undefined} */ (db.prepare('SELECT * FROM coordination_task WHERE id = ?').get(Number(taskId)))
  if (!row) return null
  return { ...row, parent_task_id: row.parent_task_id == null ? null : Number(row.parent_task_id) }
}

/**
 * 创建协作任务；同一 `task_key` 已存在时返回去重结果，不重复插入。
 * @param {CoordinationStore} store RedteamStore 门面，仅用于解析靶标数据库句柄。
 * @param {string} id - 靶标 id。
 * @param {CreateTaskInput} [input] 任务输入。
 * @returns {CoordinationTask|null} 新建或已存在的任务。
 */
export function createCoordinationTask(store, id, input = {}) {
  const db = store.db(id)
  const title = String(input.title ?? '').trim()
  const role = String(input.role ?? '').trim()
  if (!title || title.length > 160) throw new Error('task title 必须为 1-160 字符')
  if (!ALLOWED_ROLES.has(role)) throw new Error('task role 不支持；本阶段仅开放 plan/recon/assess/vuln-scan/report')
  const scope = String(input.scope_summary ?? '').trim()
  if (scope.length > 4000) throw new Error('task scope_summary 超过 4000 字符')
  const key = input.task_key == null ? null : String(input.task_key).trim()
  if (key !== null && (!key || key.length > 128)) throw new Error('task_key 必须为 1-128 字符')
  const parentId = input.parent_task_id == null ? null : Number(input.parent_task_id)
  if (parentId !== null) {
    if (!Number.isSafeInteger(parentId) || parentId <= 0 || !db.prepare('SELECT 1 FROM coordination_task WHERE id = ?').get(parentId)) throw new Error('parent_task_id 不存在或无效')
  }
  const now = nowIso()
  try {
    const result = db.prepare(`INSERT INTO coordination_task
      (task_key, parent_task_id, title, role, scope_summary, status, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'planned', ?, ?, ?)`).run(key, parentId, title, role, scope || null,
      String(input.created_by ?? '').trim().slice(0, 120) || null, now, now)
    const taskId = Number(result.lastInsertRowid)
    db.prepare(`INSERT INTO coordination_task_event (task_id,event_type,to_status,actor,details,created_at) VALUES (?,'created','planned',?,?,?)`)
      .run(taskId, String(input.created_by ?? '').trim().slice(0,120) || null, JSON.stringify({ role }), now)
    return getCoordinationTask(db, taskId)
  } catch (error) {
    const errorMessage = /** @type {{message?: unknown}} */ (error).message
    if (key && /UNIQUE constraint failed/i.test(String(errorMessage))) {
      const existing = db.prepare('SELECT id FROM coordination_task WHERE task_key = ?').get(key)
      if (existing) return /** @type {CoordinationTask} */ ({ ...getCoordinationTask(db, Number(existing.id)), deduplicated: true })
    }
    throw error
  }
}

/**
 * 更新协作任务状态或交接信息；状态迁移按白名单事务执行。
 * @param {CoordinationStore} store RedteamStore 门面，仅用于解析靶标数据库句柄。
 * @param {string} id - 靶标 id。
 * @param {number|string} taskId - 任务 id。
 * @param {UpdateTaskInput} [input] 状态、会话、结论或阻塞原因补丁。
 * @returns {CoordinationTask|null} 更新后的任务。
 */
export function updateCoordinationTask(store, id, taskId, input = {}) {
  const db = store.db(id)
  const current = getCoordinationTask(db, taskId)
  if (!current) throw new Error('coordination task not found')
  const next = String(input.status ?? current.status).trim()
  /** @type {Record<string, string[]>} */
  const transitions = STATUS_TRANSITIONS
  if (!Object.hasOwn(transitions, next)) throw new Error('task status invalid')
  if (next !== current.status && !transitions[current.status]?.includes(next)) throw new Error(`task status transition rejected: ${current.status} -> ${next}`)
  if (next === 'completed') {
    const childCounts = /** @type {{n: number}} */ (db.prepare(`SELECT COUNT(*) AS n FROM coordination_task WHERE parent_task_id = ? AND status NOT IN ('completed','failed','cancelled')`).get(Number(taskId)))
    const openChildren = Number(childCounts.n)
    if (openChildren > 0) throw new Error(`task completion blocked: ${openChildren} child task(s) remain unresolved`)
  }
  const session = input.assigned_session_id === undefined ? current.assigned_session_id : (String(input.assigned_session_id ?? '').trim().slice(0, 200) || null)
  const result = input.result_summary === undefined ? current.result_summary : String(input.result_summary ?? '').trim().slice(0, 4000) || null
  const blocker = input.blocker === undefined ? current.blocker : String(input.blocker ?? '').trim().slice(0, 2000) || null
  const now = nowIso()
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare(`UPDATE coordination_task SET status = ?, assigned_session_id = ?, result_summary = ?, blocker = ?, updated_at = ? WHERE id = ?`)
      .run(next, session, result, blocker, now, Number(taskId))
    if (next !== current.status || session !== current.assigned_session_id || result !== current.result_summary || blocker !== current.blocker) {
      db.prepare(`INSERT INTO coordination_task_event (task_id,event_type,from_status,to_status,actor,session_id,details,created_at) VALUES (?,?,?,?,?,?,?,?)`)
        .run(Number(taskId), next !== current.status ? 'status-changed' : 'task-updated', current.status, next,
          String(input.actor ?? '').trim().slice(0,120) || null, session,
          JSON.stringify({ result_changed: result !== current.result_summary, blocker_changed: blocker !== current.blocker }), now)
    }
    db.exec('COMMIT')
  } catch (error) { try { db.exec('ROLLBACK') } catch {}; throw error }
  return getCoordinationTask(db, taskId)
}

/**
 * 子会话结束后，只把关联任务置为 blocked，不臆断成功或失败。
 * @param {CoordinationStore} store RedteamStore 门面，用于枚举靶标和解析数据库句柄。
 * @param {string} sessionId - 结束的子会话 id。
 * @param {SubagentEndDetails} [details] 会话结束细节，只记录事件元数据。
 * @returns {{matched:number, updated:number}} 匹配与更新计数。
 */
export function syncCoordinationSubagentEnd(store, sessionId, details = {}) {
  const sid = String(sessionId ?? '').trim()
  if (!sid || sid.length > 200) return { matched: 0, updated: 0 }
  let matched = 0, updated = 0
  for (const engagement of store.listEngagements()) {
    let db
    try { db = store.db(engagement.id) } catch { continue }
    const rows = db.prepare(`SELECT id,status FROM coordination_task WHERE assigned_session_id = ?`).all(sid)
    matched += rows.length
    for (const row of rows) {
      if (!['assigned','running'].includes(/** @type {string} */ (row.status))) continue
      const now = nowIso()
      const blocker = '子会话已结束，等待父会话验收结果；系统未自动判定任务成功或失败。'
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare(`UPDATE coordination_task SET status='blocked', blocker=?, updated_at=? WHERE id=? AND status IN ('assigned','running')`)
          .run(blocker, now, Number(row.id))
        db.prepare(`INSERT INTO coordination_task_event (task_id,event_type,from_status,to_status,session_id,details,created_at) VALUES (?,'subagent-ended',?,'blocked',?,?,?)`)
          .run(Number(row.id), row.status, sid, JSON.stringify({ event_id: details.event_id ?? null, reason: String(details.reason ?? '').slice(0,300) }), now)
        db.exec('COMMIT'); updated++
      } catch (error) { try { db.exec('ROLLBACK') } catch {} }
    }
  }
  return { matched, updated }
}

/**
 * 查询任务事件。
 * @param {import('node:sqlite').DatabaseSync} db - 已打开的靶标数据库句柄。
 * @param {number|string} taskId - 任务 id。
 * @param {number} [limit] - 事件条数上限。
 * @returns {object[]} 事件列表，新事件在前。
 */
export function listCoordinationTaskEvents(db, taskId, limit = 100) {
  const task = getCoordinationTask(db, taskId)
  if (!task) throw new Error('coordination task not found')
  const cap = Math.max(1, Math.min(500, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 100))
  return db.prepare('SELECT * FROM coordination_task_event WHERE task_id = ? ORDER BY id DESC LIMIT ?').all(Number(taskId), cap)
}

/**
 * 分页查询协作任务及状态计数。
 * @param {import('node:sqlite').DatabaseSync} db - 已打开的靶标数据库句柄。
 * @param {TaskFilters} [filters] `{ status, role, limit }` 过滤条件。
 * @returns {{tasks:object[], counts:Record<string,number>, total:number}} 任务页与计数。
 */
export function listCoordinationTasks(db, filters = {}) {
  const limit = clampLimit(filters.limit, 100, 500)
  const status = typeof filters.status === 'string' ? filters.status.trim() : ''
  const role = typeof filters.role === 'string' ? filters.role.trim() : ''
  /** @type {string[]} */
  const clauses = []
  /** @type {import('node:sqlite').SQLInputValue[]} */
  const args = []
  if (status) { clauses.push('status = ?'); args.push(status) }
  if (role) { clauses.push('role = ?'); args.push(role) }
  const rows = db.prepare(`SELECT t.*, (SELECT COUNT(*) FROM coordination_task c WHERE c.parent_task_id=t.id AND c.status NOT IN ('completed','failed','cancelled')) AS open_children, (SELECT COUNT(*) FROM coordination_task_event e WHERE e.task_id=t.id) AS event_count FROM coordination_task t ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''} ORDER BY t.updated_at DESC, t.id DESC LIMIT ?`).all(...args, limit)
  const counts = db.prepare(`SELECT status, COUNT(*) AS count FROM coordination_task GROUP BY status`).all()
  return { tasks: rows, counts: Object.fromEntries(counts.map((x) => [/** @type {string} */ (x.status), Number(x.count)])), total: Number(/** @type {{n: number}} */ (db.prepare('SELECT COUNT(*) AS n FROM coordination_task').get()).n) }
}
