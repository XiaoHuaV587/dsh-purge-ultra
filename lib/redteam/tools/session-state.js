/**
 * 进程内会话状态的纯工具：有界 Map 包装、单次会话信息解析、绑定键去重。
 * 实际的 bindings / reservations 集合仍由 tools.js 持有，生命周期不变。
 */

/** @template K, V @param {Map<K, V>} m @param {number} cap */
export function capMap(m, cap) {
  const origSet = m.set.bind(m)
  m.set = (k, v) => {
    if (!m.has(k) && m.size >= cap) {
      const first = m.keys().next().value
      if (first !== undefined) m.delete(first)
    }
    return origSet(k, v)
  }
}

/** @typedef {{id?: string | number, header?: {parentSession?: string | number | null}} | null | undefined} SessionLike */

/** 一次调用的会话解析结果。 */
/** @param {{agent?: {session?: SessionLike} | null} | null | undefined} exec */
export function sessionInfoOf(exec) {
  const agent = exec && exec.agent
  const session = agent && agent.session
  if (session === undefined || session === null) return {}
  const id = session.id === undefined ? undefined : String(session.id)
  let parentId
  try {
    const header = session.header
    parentId = header && header.parentSession !== undefined && header.parentSession !== null
      ? String(header.parentSession)
      : undefined
  } catch { parentId = undefined }
  return { id: id, parentId: parentId, session: session }
}

/** 绑定键：根会话、当前会话、上溯链去重后的稳定顺序。 */
/** @param {string | undefined} rootId @param {string | undefined} sessionId @param {string[]} chain @returns {string[]} */
export function bindingKeysOf(rootId, sessionId, chain) {
  return /** @type {string[]} */ (Array.from(new Set([rootId, sessionId, ...chain].filter(Boolean))))
}
