/**
 * 红队子会话的角色稿。
 *
 * 指挥派活时在任务第一行写 `redteamRole: <code>`。
 * 子会话领到这条用户消息时记下角色，组装系统提示词时把
 * `engagements/<靶标>/agents/<code>.md` 原样放进清洗稿和运行环境前提之间。
 * 没有这一行就不猜角色。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isRedteamSession } from '../identity.js'
import { redteamRoot } from './platform-config.js'

const ROLE_TAG = /^[ \t]*redteamRole:[ \t]*(recon|assess|vuln-scan|exploit|internal)[ \t]*$/im

/** @typedef {{id?:string|number,header?:{origin?:string,delegationDepth?:number},snapshotEvents?:()=>unknown[],events?:unknown[],[key:string]:unknown}} RoleSession */
/** @typedef {{id?:string|number,session?:RoleSession,[key:string]:unknown}} RoleAgent */
/** @typedef {{agent?:RoleAgent,message?:unknown,session?:RoleSession,[key:string]:unknown}} RolePayload */
/** @typedef {{on?:(event:string,handler:(payload:RolePayload)=>unknown,options?:object)=>unknown,effect?:(handler:()=>()=>void)=>unknown,[key:string]:unknown}} RoleContext */

/** @type {Map<string,string>} */
const roleBySession = new Map()
/* 数据根可被宿主改写（便携安装 / 环境适配把 redteam 目录挪到 ctx.redteam.root）。
   以前这里只认 redteamRoot()，自定义根下角色稿永远找不到 → 子会话没有角色约束。 */
let roleRootOverride = ''

/** 由 ui/平台适配层传入真实数据根；传空则回落到 redteamRoot()。 */
/** @param {string|undefined|null} root */
export function setRoleRoot(root) {
  roleRootOverride = String(root || '').trim()
}

function roleRoot() {
  return roleRootOverride || redteamRoot()
}
// 模块级 Map,跨 install/dispose 都不清,长开进程 session id 持续堆积。
// FIFO 兜底:超过 400 淘汰最早 100 条;角色很短(字符串),阈值可以放宽。
const ROLE_SESSION_CAP = 400
const ROLE_SESSION_EVICT = 100

function evictRoleBySessionIfOverflow() {
  if (roleBySession.size < ROLE_SESSION_CAP) return
  let i = 0
  for (const k of roleBySession.keys()) {
    if (i >= ROLE_SESSION_EVICT) break
    roleBySession.delete(k)
    i += 1
  }
}

/** @param {unknown} text @returns {string} */
export function parseRedteamRole(text) {
  const matched = String(text || '').match(ROLE_TAG)
  return matched ? matched[1].toLowerCase() : ''
}

/** @param {unknown} message @returns {string} */
export function textOfMessage(message) {
  if (!message) return ''
  if (typeof message === 'string') return message
  const msg = /** @type {{content?:unknown,text?:unknown}} */ (message)
  const content = msg.content ?? msg.text
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block) => {
    const text = block && /** @type {{text?:unknown}} */ (block).text
    return typeof text === 'string' ? text : ''
  }).join('\n')
}

/** @param {RoleAgent|null|undefined} agent @param {string} role */
function remember(agent, role) {
  const ids = [agent?.session?.id, agent?.id].filter((id) => id !== undefined && id !== null)
  if (ids.length) evictRoleBySessionIfOverflow()
  for (const id of ids) roleBySession.set(String(id), role)
}

/** @param {RoleSession|null|undefined} session @param {RoleAgent|null|undefined} agent @returns {boolean} */
function isRedteamChild(session, agent) {
  const header = session?.header
  if (header?.origin !== 'subagent' && !((header?.delegationDepth ?? 0) > 0)) return false
  return isRedteamSession(/** @type {Parameters<typeof isRedteamSession>[0]} */ ({ session, agent: agent ? { ...agent, session } : { session } }))
}

/** @param {RolePayload|null|undefined} payload */
export function noteClaimedMessage(payload) {
  const agent = payload?.agent
  const session = agent?.session
  if (!isRedteamChild(session, agent)) return
  const role = parseRedteamRole(textOfMessage(payload?.message))
  if (!role) return
  remember(agent, role)
}

/** @param {RoleSession|null|undefined} session @returns {string} */
function roleFromSessionEvents(session) {
  /** @type {unknown[]} */
  const events = []
  try {
    if (typeof session?.snapshotEvents === 'function') {
      const got = session.snapshotEvents()
      if (Array.isArray(got)) events.push(...got)
    }
  } catch { /* 读不到历史就只用已记下的角色 */ }
  if (Array.isArray(session?.events)) events.push(...session.events)
  let found = ''
  for (const event of events) {
    const row = /** @type {{type?:string,data?:{message?:unknown}|unknown}} */ (event)
    if (!event || row.type !== 'user/message') continue
    const data = /** @type {{message?:unknown}|null|undefined} */ (row.data)
    const role = parseRedteamRole(textOfMessage(data?.message || data))
    if (role) found = role
  }
  return found
}

/** @param {unknown} id @returns {string} */
function safeEngagementId(id) {
  const text = String(id || '').trim()
  if (!text || text.length > 200) return ''
  if (text.includes('..') || text.includes('/') || text.includes('\\') || text.includes('\0')) return ''
  return text
}

function currentEngagementId() {
  try {
    const root = roleRoot()
    const id = safeEngagementId(readFileSync(join(root, 'current'), 'utf8'))
    if (!id) return ''
    if (!existsSync(join(root, 'engagements', id, 'agents'))) return ''
    return id
  } catch {
    return ''
  }
}

/** @param {string} engagementId @param {string} role @returns {string} */
function readRoleFile(engagementId, role) {
  const id = safeEngagementId(engagementId)
  if (!id || !parseRedteamRole('redteamRole: ' + role)) return ''
  try {
    const path = join(roleRoot(), 'engagements', id, 'agents', role + '.md')
    if (!existsSync(path)) return ''
    return readFileSync(path, 'utf8').trim()
  } catch {
    return ''
  }
}

/** @param {{agent?:RoleAgent,session?:RoleSession}|null|undefined} context @returns {string} */
export function resolveSubagentRoleText(context) {
  try {
    const agent = context?.agent
    const session = agent?.session || context?.session
    if (!isRedteamChild(session, agent)) return ''
    const sessionId = session?.id ?? agent?.id
    let role = sessionId !== undefined && sessionId !== null
      ? roleBySession.get(String(sessionId)) || ''
      : ''
    if (!role) {
      role = roleFromSessionEvents(session)
      if (role) remember(agent || { session }, role)
    }
    if (!role) return ''
    return readRoleFile(currentEngagementId(), role)
  } catch {
    return ''
  }
}

/** @param {RoleContext|null|undefined} ctx */
export function installSubagentRoleCapture(ctx) {
  if (!ctx || typeof ctx.on !== 'function') return
  if (ctx.__dshPurgeRoleCapture) return
  ctx.__dshPurgeRoleCapture = true
  /** @param {RolePayload} payload */
  const hook = (payload) => {
    try { noteClaimedMessage(payload) } catch { /* 记角色失败不阻断领消息 */ }
  }
  // ctx.effect:plugin dispose 时解绑 agent/inbox/claimed,否则重载后角色记录函数 N 份叠加触发。
  // installed flag:cordis 允许同一 handler 多次注册会多次触发;我们只需挂一次。
  const effect = ctx.effect
  if (typeof effect === 'function') {
    (/** @type {NonNullable<RoleContext['effect']>} */ (effect)).call(ctx, () => {
      let installed = false
      /** @type {(() => void)|null} */
      let disposer = null
      const install = () => {
        if (installed) return
        try {
          disposer = /** @type {() => void} */ (/** @type {NonNullable<RoleContext['on']>} */ (ctx.on)('agent/inbox/claimed', hook, { global: true, prepend: true }))
          installed = true
        } catch { /* ignore */ }
      }
      install()
      queueMicrotask(install)
      const timer = setTimeout(install, 800)
      return () => {
        clearTimeout(timer)
        try { if (typeof disposer === 'function') disposer() } catch { /* ignore */ }
        delete ctx.__dshPurgeRoleCapture
      }
    })
    return
  }
  // ctx.effect 不可用(非 cordis 环境)时退回原逻辑。
  let installed = false
  const install = () => {
    if (installed) return
    try { (/** @type {NonNullable<RoleContext['on']>} */ (ctx.on))('agent/inbox/claimed', hook, { global: true, prepend: true }); installed = true } catch { /* ignore */ }
  }
  install()
  queueMicrotask(install)
  setTimeout(install, 800)
}
