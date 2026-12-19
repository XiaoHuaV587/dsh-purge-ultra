/**
 * RedTeam 控制台 —— Host 半侧
 *
 * 职责：为浏览器半侧提供一条 Package 私有的 HTTP 桥接 `POST /redteam/api`：
 *   · 资产库相关 op 转交 `ctx.redteam`（dsh-redteam-store 发布的进程级服务）；
 *   · 会话连通性 op（probeSessions）在 host 侧真实发起 TCP/HTTP 探测；
 *   · 技能目录 op（skillCatalog / skillRead）直接读 `ctx.skills`，按红队 preset
 *     的 standing scope 取目录——技能由 DSH 原生 skill 体系管理（$DSH_HOME/skills、
 *     项目 .dsh/skills、.agents/skills），控制台只做浏览。
 *
 * 为什么走 webServer 而不是 typert/@Remote：本包与 store 包都刻意保持零外部依赖
 * （profile 下解析不到 node_modules），具名路由是最小且稳定的接缝。
 * 跨源请求由 Origin/Host 校验挡住（同源 POST 才放行）。
 */
import { fileURLToPath } from 'node:url'
import { resolve, join, sep } from 'node:path'
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { compareVersions } from '../version.js'
import { overlayFromZip } from '../update.js'
import { homedir } from 'node:os'
import { spawn, execFileSync } from 'node:child_process'
import { request as httpsRequest } from 'node:https'
import { dispatch, dispatchAsync } from './store-core.js'
/* 技能可用性判定与 redteam_preflight 共用同一份实现（环境变量 / 本机路径 / 占位符） */
import { checkSkill, officialSkillSummaries, skillLibraryOf, summarizeSkills } from './skill-availability.js'
import { maxAgentsOf, maxAgentsSourceOf, saveMaxAgents, DEFAULT_MAX_AGENTS, MAX_AGENTS_LIMIT } from './settings.js'
import {
  loadPlatformConfig, mergeConfigEnv, redteamRoot, envAdaptStatus, markEnvAdaptSkip,
  platformSummary, savePlatformConfig, assignToolkitFolder,
} from './platform-config.js'
import { setRoleRoot } from './role-section.js'

/** @typedef {import('./store-core.js').RedteamStore & { plugin?: { name?: string, version?: string, description?: string, homepage?: string } }} RedteamStore */
/** @typedef {{ op?: string, name?: string, library?: string, target?: unknown, skip?: unknown, config?: { platform?: 'auto' | 'windows' | 'linux', toolkitDir?: string, nucleiTemplatesDir?: string, binDirs?: string[], tools?: Record<string, unknown>, env?: Record<string, unknown>, notes?: string, envAdaptSkip?: boolean, envAdaptConfigured?: boolean }, dir?: string, max?: unknown, refresh?: boolean, dryRun?: boolean, [key: string]: unknown }} ApiRequest */
/** @typedef {{ name: string, description?: string, whenToUse?: string, provider?: string, source?: string, path?: string, content?: string, resourceBase?: { kind?: string, path?: string }, invocation?: { modelInvocable?: boolean, userInvocable?: boolean } }} SkillSummary */
/** @typedef {{ list?: (options: { scope?: unknown }) => Promise<SkillSummary[]>, get?: (name: string, options: { scope?: unknown }) => Promise<SkillSummary | undefined>, standingKeyFor?: (key: string) => unknown }} SkillService */
/** @typedef {{ get: (name: string) => unknown, redteam: RedteamStore, baseUrl?: unknown, webServer: { port?: string | number, register: (route: { kind: string, path: string, handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => unknown }) => unknown }, effect: (fn: () => unknown) => unknown, on: (event: string, handler: (...args: never[]) => unknown, options?: Record<string, unknown>) => unknown, [key: string]: unknown }} UIContext */
/** @typedef {import('node:http').IncomingMessage} UIRequest */
/** @typedef {import('node:http').ServerResponse} UIResponse */
/** @typedef {{ activity: string | null, recent: boolean, label: string }} ChildSummary */
/** @typedef {{ at: number, scope: string, size: number, byName: Map<string, unknown> }} SkillAvailabilityCache */
/** @typedef {{ host?: string | null, total?: number, applied?: number, sealed?: boolean, missingFiles?: number, unapplied?: number, unappliedIds?: string[], retired?: string[], status?: Record<string, unknown>, autoApplyHeld?: boolean, optional?: string[], matrix?: unknown, upgradeWatch?: unknown, error?: string }} HealthPatchStatus */

/* 面板读配置的真实数据根：apply(ctx) 时以宿主发布的 ctx.redteam.root 为准，
   未初始化时回落到 redteamRoot()（它自身支持 REDTEAM_HOME 覆盖）。 */
let uiDataRoot = ''
/** @returns {string} */
function platformRoot() {
  return uiDataRoot || redteamRoot()
}

/** DSH_HOME：显式环境变量优先；Windows 上 HOME 常空，回退 homedir()。 */
/** @returns {string} */
function dshHomeOf() {
  if (process.env.DSH_HOME) return process.env.DSH_HOME
  return join(homedir(), '.dsh')
}

/**
 * 本包自带技能目录候选。
 * 桌面端经 profile/node_modules 符号链接加载时，单靠 import.meta.url 拼相对路径
 * 可能指到不存在的位置（空格路径、未解析的 junction）；所以多路探测并 realpath。
 * 不从 index.js 引 packagePaths，避免与 cordis 插件入口互相拖拽。
 */
/** `$DSH_HOME` 的两个可能来源（插件进程 env 与宿主 dshHomePath 用的 home 会分叉）。 */
function dshHomeCandidates() {
  /** @type {string[]} */
  const out = []
  /** @param {string | undefined} p */
  const push = (p) => { if (p && !out.includes(p)) out.push(p) }
  push(process.env.DSH_HOME)
  push(join(homedir(), '.dsh'))
  return out
}

/** @returns {string | null} */
function resolvePluginSkillsDir() {
  /** @type {string[]} */
  const candidates = []
  try {
    const root = fileURLToPath(new URL('../..', import.meta.url))
    candidates.push(join(root, 'skills', 'redteam'))
  } catch { /* ignore */ }
  try {
    candidates.push(resolve(fileURLToPath(new URL('../../skills/redteam/', import.meta.url))))
  } catch { /* ignore */ }
  /* installBundledSkills 落盘位置：包内路径失效时仍能列出技能。两个候选 home 都探。 */
  for (const home of dshHomeCandidates()) {
    candidates.push(join(home, 'redteam', 'skills'))
    for (const profile of ['desktop', 'web', 'headless']) {
      candidates.push(join(home, 'profiles', profile, 'node_modules', 'dsh-purge-ultra', 'skills', 'redteam'))
    }
  }
  /* 不扫官方 $DSH_HOME/skills：技能只认本包 / 同步副本（与上游插件包内分发一致）。 */
  for (const raw of candidates) {
    if (!raw) continue
    try {
      if (!existsSync(raw)) continue
      const real = realpathSync(raw)
      const md = readdirSync(real).filter((f) => f.endsWith('.md'))
      if (md.length > 0 || /skills[/\\]redteam$/i.test(real) || /[/\\]skills$/i.test(real)) return real
    } catch { /* try next */ }
  }
  return null
}

const PLUGIN_SKILLS_DIR = resolvePluginSkillsDir()

/** @param {string | undefined} name */
function readOfficialSkill(name) {
  if (typeof name !== 'string' || name.length === 0) return { ok: false, error: 'name required' }
  const found = officialSkillSummaries().find((skill) => skill.name === name)
  if (!found) return { ok: false, error: 'skill not found: ' + name }
  return {
    ok: true,
    name: found.name,
    description: found.description,
    whenToUse: '',
    provider: 'dsh',
    source: 'official',
    path: found.path,
    content: found.content,
    library: 'official',
  }
}

function officialCatalogItems() {
  return officialSkillSummaries().map((skill) => ({
    name: skill.name,
    description: skill.description,
    whenToUse: '',
    provider: 'dsh',
    source: 'official',
    dir: skill.resourceBase && skill.resourceBase.path,
    path: skill.path,
    modelInvocable: true,
    userInvocable: true,
    fromPlugin: false,
    library: 'official',
    availability: 'listed',
    problems: [],
    needs_user: [],
  }))
}

/** @param {{ ok?: boolean, items?: Array<{ library?: string, name: string, [key: string]: unknown }>, [key: string]: unknown } | null | undefined} payload */
function withBothLibraries(payload) {
  if (!payload || payload.ok === false || !Array.isArray(payload.items)) return payload
  const redteam = payload.items.map((item) => Object.assign({ library: 'redteam' }, item, {
    library: item.library === 'official' ? 'official' : 'redteam',
  }))
  const seen = new Set(redteam.filter((item) => item.library === 'official').map((item) => item.name))
  const official = officialCatalogItems().filter((item) => !seen.has(item.name))
  const items = redteam.concat(official)
  return Object.assign({}, payload, {
    items,
    total: items.length,
    libraries: {
      redteam: items.filter((item) => item.library !== 'official').length,
      official: items.filter((item) => item.library === 'official').length,
    },
  })
}
/** 目录比较要规范化：注册表给的是 `/a/b/skills`，URL 拼出来可能带结尾斜杠。 */
/** @param {string | null} a
 * @param {string | null} b */
const sameDir = (a, b) => {
  if (a === null || b === null) return false
  try {
    const left = existsSync(/** @type {string} */ (a)) ? realpathSync(/** @type {string} */ (a)) : resolve(/** @type {string} */ (a))
    const right = existsSync(/** @type {string} */ (b)) ? realpathSync(/** @type {string} */ (b)) : resolve(/** @type {string} */ (b))
    return left === right
  } catch {
    try { return resolve(/** @type {string} */ (a)) === resolve(/** @type {string} */ (b)) } catch { return false }
  }
}

/** Cordis 插件名。 */
export const name = 'purge-ultra-redteam-ui'

/**
 * 硬依赖只留资产库 + HTTP。
 * skills / agentPresets 在桌面端时常序更晚或名称不同；写成硬依赖会导致整条
 * `/redteam/api` 挂不上，界面里技能库/知识库/SQLite 全部读不到。
 */
export const inject = ['redteam', 'webServer']

/** 请求体上限（资产导入可能较大）。 */
const MAX_BODY_BYTES = 8 * 1024 * 1024

/* ------------------------------------------------------------------ 版本与更新 */

/** 运行 shell 命令，带超时；返回 `{ code, stdout, stderr, timedOut }`。 */
/** @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number }} [options] */
function run(command, args, options = {}) {
  return new Promise((/** @type {(result: { code: number, stdout: string, stderr: string, timedOut?: boolean, oversize?: string }) => void} */ resolvePromise) => {
    let child
    try {
      /* ⚠️ 三个都踩过：
         · env 必须显式传 process.env —— spawn 默认给的是空环境，空 PATH 下
           npm/pnpm 会直接 `spawn npm ENOENT`（版本检查永远失败）；
         · cwd 必须是**真实存在**的目录 —— 传一个不存在的路径同样是 ENOENT
           （报错长得像"命令找不到"，很容易误判）；
         · Windows 上 npm/npx/pnpm/yarn 都是 .cmd 批处理，Node 的 spawn 不走
           shell 时直接找不到可执行文件 —— 必须 `shell: true`（或补 .cmd 后缀）
           才能解析 PATHEXT，不然红队面板「检测新版本」永远 code=-1。 */
      const cwd = typeof options.cwd === 'string' && options.cwd !== '' && existsSync(options.cwd) ? options.cwd : undefined
      const isWin = process.platform === 'win32'
      const needsShim = isWin && /^(npm|npx|pnpm|pnpx|yarn)$/i.test(command)
      child = spawn(needsShim ? `${command}.cmd` : command, args, {
        cwd,
        env: options.env || process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: needsShim,
        windowsHide: isWin,
      })
    } catch (error) {
      resolvePromise({ code: -1, stdout: '', stderr: error && /** @type {{ message?: string }} */ (error).message ? /** @type {{ message?: string }} */ (error).message : String(error) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const CHILD_IO_CAP = 1 << 20 // 子进程 stdout/stderr 各 1MB 上限,防失控子进程 OOM 宿主
    /** @param {{ code: number, stdout: string, stderr: string, timedOut?: boolean, oversize?: string }} value */
    const done = (value) => { if (!settled) { settled = true; resolvePromise(value) } }
    const cleanupPipes = () => {
      try { child.stdout.removeAllListeners(); child.stderr.removeAllListeners() } catch { /* ignore */ }
      try { child.stdout.destroy(); child.stderr.destroy() } catch { /* ignore */ }
    }
    // kill 子孙:child.kill 只杀直接子,孙子(npm → node → tool)活着。Windows 用 taskkill /T 杀树,
    // POSIX 兜底 SIGKILL + 尝试 process group kill。
    const killTree = () => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      try {
        if (process.platform === 'win32' && child.pid) {
          execFileSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
            stdio: 'ignore', windowsHide: true, timeout: 2000,
          })
        } else if (child.pid) {
          try { process.kill(-child.pid, 'SIGKILL') } catch { /* 不是 group leader,忽略 */ }
        }
      } catch { /* taskkill 失败也无所谓,child.kill 已先触发 */ }
    }
    const timer = setTimeout(() => {
      killTree()
      cleanupPipes()
      done({ code: -1, stdout: stdout, stderr: stderr, timedOut: true })
    }, Math.max(Number(options.timeoutMs) || 30000, 1000))
    child.stdout.on('data', (c) => {
      if (settled) return
      if (stdout.length + c.length > CHILD_IO_CAP) {
        killTree()
        clearTimeout(timer); cleanupPipes()
        done({ code: -1, stdout, stderr, oversize: 'stdout' }); return
      }
      stdout += c.toString('utf8')
    })
    child.stderr.on('data', (c) => {
      if (settled) return
      if (stderr.length + c.length > CHILD_IO_CAP) {
        killTree()
        clearTimeout(timer); cleanupPipes()
        done({ code: -1, stdout, stderr, oversize: 'stderr' }); return
      }
      stderr += c.toString('utf8')
    })
    child.on('error', (error) => {
      clearTimeout(timer); cleanupPipes()
      done({ code: -1, stdout: stdout, stderr: String((error && /** @type {{ message?: string }} */ (error).message) || error) })
    })
    child.on('close', (code) => {
      clearTimeout(timer); cleanupPipes()
      done({ code: code === null ? -1 : code, stdout: stdout, stderr: stderr })
    })
  })
}

/** 本插件包身份（由 store 壳读取 package.json 后挂上；读不到则报"未知版本"）。 */
/** @param {UIContext} ctx */
/** @param {UIContext} ctx */
/** @param {UIContext} ctx
 * @returns {{ name: string, version: string | null, description: string, homepage: string | null }} */
function pluginIdentity(ctx) {
  const store = ctx.redteam
  const info = store && store.plugin ? store.plugin : null
  return {
    name: (info && info.name) || 'dsh-purge-ultra',
    version: (info && info.version) || null,
    description: (info && info.description) || '',
    homepage: (info && info.homepage) || null,
  }
}

/**
 * profile 目录：DSH 的 `ctx.baseUrl` 就是它（loader.internal.import(name, profileDir) 的 base）。
 * ⚠️ `ctx.baseUrl` 实际是 `file:///...` URL —— 直接当路径传给 join/existsSync 会把
 *    `node_modules` 拼到 URL 后面，`updatePreflight` 把 `devLinked` 永久判成 true，
 *    之后面板的「更新」按钮永远灰着。必须 fileURLToPath 转回系统路径。
 */
/** @param {UIContext} ctx */
/** @param {UIContext} ctx */
function profileDirOf(ctx) {
  try {
    const raw = ctx && typeof ctx.baseUrl === 'string' ? ctx.baseUrl : ''
    if (raw) return raw.startsWith('file://') ? fileURLToPath(raw) : raw
  } catch { /* 忽略：转换失败走兜底路径 */ }
  return join(dshHomeOf(), 'profiles', 'web')
}

/**
 * 环境适配 op：面板 EnvTab 读写 `$DSH_HOME/redteam/config.json`。
 * @returns JSON 结果，或 undefined 表示不是这个 op。
 */
/** @param {RedteamStore | undefined} store
 * @param {ApiRequest} request */
function handlePlatformOp(store, request) {
  const op = request && request.op
  if (op !== 'platformConfigGet' && op !== 'platformConfigSave' && op !== 'platformAssignToolkit'
    && op !== 'platformEnvAdaptStatus' && op !== 'platformEnvAdaptSkip') {
    return undefined
  }
  const root = (store && store.root) || redteamRoot()
  // EnvAdaptSendGate 轮询就绪 / 「暂不配置」；缺分支时前端永远拿不到 ready。
  if (op === 'platformEnvAdaptStatus') return Object.assign({ ok: true }, envAdaptStatus(root))
  if (op === 'platformEnvAdaptSkip') {
    return Object.assign({ ok: true }, markEnvAdaptSkip(root, request.skip === undefined ? true : !!request.skip))
  }
  if (op === 'platformConfigGet') return platformSummary(root)
  if (op === 'platformConfigSave') {
    savePlatformConfig(/** @type {Parameters<typeof savePlatformConfig>[0]} */ (request.config || {}), root)
    return platformSummary(root)
  }
  return assignToolkitFolder(/** @type {string} */ (request.dir), root)
}

/** 读 profile 的 package.json（依赖声明 + dsh.profile.bundles）。 */
/** @param {string} dir */
function readProfilePackage(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  } catch { return null }
}

/** 包管理器：profile 里有 pnpm-lock / pnpm-workspace 就用 pnpm，否则 npm。 */
/** @param {string} dir */
function packageManagerOf(dir) {
  if (existsSync(join(dir, 'pnpm-lock.yaml')) || existsSync(join(dir, 'pnpm-workspace.yaml'))) return 'pnpm'
  return 'npm'
}

/* 与 tools.js liveRunningChildren 同一口径：listDescendants 优先（带 kind/activity/depth），
   listChildren 只返回投影行（id/createdAt/mode/label/name），没有 kind/activity。
   以前两处直接按 k.kind==='child' && k.activity==='running' 过滤投影行，running 恒为空。 */
const RECENT_CHILD_WINDOW_MS = 30 * 60 * 1000
/** @param {{ listDescendants?: (id: string) => Promise<Array<Record<string, unknown>>>, listChildren?: (id: string) => Promise<Array<Record<string, unknown>>> }} subagents
 * @param {string} rootId */
async function collectChildrenOf(subagents, rootId) {
  const lister = typeof subagents?.listDescendants === 'function' ? 'listDescendants' : 'listChildren'
  const kids = await /** @type {(id: string) => Promise<Array<{ kind?: string, mode?: string, depth?: number, label?: string, name?: string, id?: string | number, activity?: string, createdAt?: number }>>} */ (subagents[lister])(rootId)
  /** @type {ChildSummary[]} */
  const out = []
  for (const k of Array.isArray(kids) ? kids : []) {
    if (!k) continue
    const isChild = k.kind === 'child' || (typeof k.mode === 'string' && k.mode !== 'root')
    if (!isChild) continue
    if (Number.isFinite(Number(k.depth)) && Number(k.depth) !== 1) continue
    out.push({
      label: k.label || k.name || String(k.id || '?'),
      activity: typeof k.activity === 'string' ? k.activity : null,
      recent: typeof k.activity !== 'string' && (Number.isFinite(Number(k.createdAt)) ? Date.now() - Number(k.createdAt) <= RECENT_CHILD_WINDOW_MS : false),
    })
  }
  return out
}

/**
 * 更新前置检查：装的是不是发布版（profile 里能不能解析到这个包名）、
 * 有没有智能体正在跑（更新要重启 dsh web，会把它们打断）。
 */
/** @param {UIContext} ctx */
/** @param {UIContext} ctx
 * @returns {Promise<{ dir: string, declared: string | null, packageManager: string, devLinked: boolean, running: Array<{ session: string, label: string }>, blockers: string[], notes: string[] }>} */
async function updatePreflight(ctx) {
  const dir = profileDirOf(ctx)
  const pkg = pluginIdentity(ctx)
  const profilePkg = readProfilePackage(dir)
  const deps = (profilePkg && profilePkg.dependencies) || {}
  const declared = typeof deps[pkg.name] === 'string' ? deps[pkg.name] : null
  const installedDir = join(dir, 'node_modules', pkg.name)
  const blockers = []
  const notes = []

  /* ① 开发态（源码软链）：profile 依赖里没有这个包名，或装进来的目录实体不在 profile 树内。
     以前只用 existsSync(installedDir/package.json) 判：源码软链安装时 package.json 明明在，
     被当成"正式安装"，点更新会整目录替换，把开发目录直接换掉。 */
  const devLinked = declared === null && (() => {
    try {
      const realInstalled = realpathSync(installedDir)
      const realProfile = realpathSync(dir)
      if (realInstalled === realProfile) return true
      if (!realInstalled.startsWith(realProfile + sep)) return true
      return false
    } catch {
      return true /* 目录不存在：没有任何包装进来 */
    }
  })()
  if (devLinked) {
    blockers.push('当前是**开发态安装**（profile 依赖里没有 ' + pkg.name + '，是源码软链/手动挂载的），包管理器更新不适用。')
    notes.push('开发态请在本仓库升级：`git pull && npm run build:client`，再重启 DeepSeek Harness。')
  }

  /* ② 有智能体在跑：重启会打断它们 */
  /** @type {Array<{ session: string, label: string }>} */
  let running = []
  try {
    const subagents = /** @type {Parameters<typeof collectChildrenOf>[0]} */ (ctx.get('subagents'))
    const sessions = /** @type {{ list: () => Array<{ id: string, header?: { parentSession?: unknown } }> }} */ (ctx.get('sessions'))
    if (subagents !== undefined && subagents !== null && sessions !== undefined && sessions !== null && typeof sessions.list === 'function') {
      const roots = sessions.list().filter((/** @type {{ id: string, header?: { parentSession?: unknown } }} */ s) => {
        const header = s && s.header
        return header && (header.parentSession === undefined || header.parentSession === null)
      })
      for (const root of roots) {
        try {
          for (const k of await collectChildrenOf(subagents, root.id)) {
            if (k.activity === 'running' || k.recent) running.push({ session: String(root.id), label: k.label })
          }
        } catch { /* 单个会话读不到不影响其它 */ }
      }
    }
  } catch { /* 注册表不可用就不挡（只是少了一层保护） */ }
  if (running.length > 0) {
    blockers.push('有 ' + running.length + ' 个智能体正在跑（' + running.map((r) => r.label).join('、') + '）：更新要重启当前宿主，会打断它们。请等它们结束。')
  }
  return { dir, declared, packageManager: packageManagerOf(dir), devLinked, running, blockers, notes }
}

/** 从 package.json 的 homepage/repository 里扒 `owner/repo`；没有就返回默认仓库。 */
/** @param {string | null} homepage */
function githubRepoOf(homepage) {
  const m = String(homepage || '').match(/github\.com[/:]+([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:[/#?].*)?$/i)
  if (m) return `${m[1]}/${m[2]}`
  return 'XiaoHuaV587/dsh-purge-ultra'
}

/** 简陋 JSON 抓取（10 秒超时，30xx 不自动跳转——api.github.com 不会跳）。 */
/** @param {string} url */
function fetchJsonFromGithub(url) {
  return new Promise((resolveP) => {
    try {
      const req = httpsRequest(url, {
        method: 'GET',
        headers: {
          'user-agent': 'purge-ultra-updater',
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
        },
      }, (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          resolveP({ ok: false, error: `HTTP ${res.statusCode}` })
          return
        }
        let body = ''
        const BODY_CAP = 1 << 20 // 1MB:github tags/releases JSON 一般几 KB~几十 KB,1MB 够用也足够防 OOM
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          if (body.length + chunk.length > BODY_CAP) {
            try { res.destroy(new Error('body too large')) } catch { /* 忽略 */ }
            resolveP({ ok: false, error: 'response body too large' })
            return
          }
          body += chunk
        })
        res.on('end', () => {
          try { resolveP({ ok: true, data: JSON.parse(body) }) }
          catch { resolveP({ ok: false, error: 'JSON parse error' }) }
        })
      })
      // req.setTimeout 要 socket 分配后才生效,DNS 查询阶段卡死不触发。外加 setTimeout 兜底。
      const extTimer = setTimeout(() => {
        try { req.destroy(new Error('timeout')) } catch { /* 忽略 */ }
        resolveP({ ok: false, error: 'timeout' })
      }, 12000)
      req.setTimeout(10000, () => { try { req.destroy(new Error('timeout')) } catch { /* 忽略 */ } })
      req.on('error', (e) => { clearTimeout(extTimer); resolveP({ ok: false, error: String(e && /** @type {{ message?: string }} */ (e).message || e) }) })
      req.on('close', () => clearTimeout(extTimer))
      req.end()
    } catch (e) {
      resolveP({ ok: false, error: String(e && /** @type {{ message?: string }} */ (e).message || e) })
    }
  })
}

/** 预发布版本名识别：`-beta`/`-rc`/`-pre` 之类不算 stable。 */
/** @param {string} name */
function isPrereleaseName(name) {
  return /[-._](?:alpha|beta|rc|pre|preview|dev|snapshot|test)(?:[-._\d]|$)/i.test(String(name || ''))
}

/** GitHub Tags 兜底：purge-ultra 不发到 npm，`npm view` 必定 404。只回落稳定 tag。 */
/** @param {string | null} homepage
 * @returns {Promise<{ ok: true, latest: string, registry: string } | { ok: false, error: string }>} */
async function checkLatestFromGithub(homepage) {
  const repo = githubRepoOf(homepage)
  const r = await fetchJsonFromGithub(`https://api.github.com/repos/${repo}/tags?per_page=50`)
  if (!r.ok || !Array.isArray(r.data)) return { ok: false, error: r.error || 'GitHub tags 不可用' }
  let latest = null
  for (const row of r.data) {
    const name = String(row && row.name || '').trim()
    if (!/^v?\d+\.\d+\.\d+/.test(name)) continue
    const ver = name.replace(/^v/, '')
    /* 预发布 tag（1.2.0-beta.1、2.0.0-rc1）如果 core 号比 stable 大，直接取它会把
       没正式发出去的版本当「最新」—— 复用 update.js 的 latestStableVersion 口径，
       跳过。 */
    if (isPrereleaseName(ver)) continue
    if (!latest || versionLess(latest, ver)) latest = ver
  }
  if (!latest) return { ok: false, error: 'GitHub 上没有可识别的稳定版本 tag' }
  return { ok: true, latest, registry: 'github' }
}

/** 从 GitHub main 分支的 package.json 读版本（权威源）。
 *  本包不发 npm（npm view 只会返回占位 0.0.0-stage），也没有 git tag，
 *  所以直接走 contents API 拿 main 头的 package.json（base64 解码）。 */
/** @param {string | null} homepage
 * @returns {Promise<{ ok: true, latest: string, registry: string } | { ok: false, error: string }>} */
async function checkLatestFromGithubMain(homepage) {
  const repo = githubRepoOf(homepage)
  const url = `https://api.github.com/repos/${repo}/contents/package.json?ref=main`
  const r = await fetchJsonFromGithub(url)
  if (!r.ok || !r.data || r.data.encoding !== 'base64' || !r.data.content) {
    return { ok: false, error: r.error || 'GitHub main 不可用' }
  }
  try {
    const json = Buffer.from(String(r.data.content).replace(/\s/g, ''), 'base64').toString('utf8')
    const remotePkg = JSON.parse(json)
    const latest = String(remotePkg.version || '').trim()
    if (!/^\d+\.\d+\.\d+/.test(latest)) return { ok: false, error: 'GitHub main 版本号无法识别' }
    return { ok: true, latest, registry: 'github' }
  } catch (e) {
    return { ok: false, error: 'GitHub main 解析失败：' + (e && /** @type {{ message?: string }} */ (e).message) }
  }
}

/** 到 npm registry 查最新版本（走包管理器，避免自带网络栈）。purge-ultra 不在 npm → 直接走 GitHub。 */
/** @param {UIContext} ctx
 * @returns {Promise<{ ok: true, latest: string, registry: string } | { ok: false, error: string }>}
 * @param {string} dir
 * @param {string} name */
async function checkLatest(ctx, dir, name) {
  const pkg = pluginIdentity(ctx)
  /* 本包不发 npm（npm view 只会返回占位 0.0.0-stage）、也没有 git tag：
     直接以 GitHub main 分支 package.json 为权威版本源。 */
  const gh = await checkLatestFromGithubMain(pkg.homepage)
  if (gh.ok) return gh
  return { ok: false, error: `查询最新版本失败（github: ${gh.error}）` }
}

/** `a < b`（只比较数字段，够用；预发布后缀按"更旧"处理）。 */
/** @param {string} a
 * @param {string} b */
function versionLess(a, b) {
  /* 走共享实现：以前直接 split('-')[0]，预发布段被丢掉，beta.9/beta.10 判反（N-06）。 */
  return /** @type {number} */ (compareVersions(a, b)) < 0;
}

/**
 * 重启脚本：等旧进程退出 + 端口释放，再按同样的参数把 dsh web 拉起来。
 *
 * 生成的是一个**自包含的 node 脚本**（不是 shell 脚本），它做三件事：
 *   ① 等旧 pid 退出（最多 60 秒）；
 *   ② 等端口不再被监听（最多 30 秒，用 net 探测，不依赖 ss/lsof）；
 *   ③ spawn(command, ARGS_ARRAY) 以 argv 数组拉起新进程。
 *
 * 为什么不用 shell：原实现把命令与参数拼成 shell 串，需要一套手写引号转义
 * （单引号里套单引号、双引号再转义），任何一处漏掉就是命令注入 ——
 * 而这段脚本正是"由程序生成、以用户身份执行"的，最不该有注入面。
 * argv 数组交给 spawn 之后 shell 完全不参与，转义问题从根上消失。
 *
 * @param pid - 当前进程 pid（等它退出）。
 * @param port - dsh web 端口（等它释放）。
 * @param command - 可执行文件（通常是 process.argv[0]）。
 * @param args - 参数数组（process.argv.slice(1)）。
 * @param logPath - 日志文件路径（追加写）。
 * @param cwd - 新进程的工作目录。
 * @returns 脚本正文。
 */
/** @param {number} pid
 * @param {string | number} port
 * @param {string | undefined} command
 * @param {string[]} args
 * @param {string} logPath
 * @param {string} cwd */
function restartScript(pid, port, command, args, logPath, cwd) {
  const payload = {
    oldPid: Number(pid),
    port: Number(port) || 0,
    command: String(command),
    args: args.map((a) => String(a)),
    log: String(logPath),
    cwd: String(cwd),
  }
  return [
    '#!/usr/bin/env node',
    '/* 由 RedTeam 控制台的「自动更新」生成：等旧 dsh web 退出后，按原 argv 把它重新拉起。',
    '   参数以数组形式传给 spawn —— shell 不参与，因此不存在引号转义与命令注入问题。 */',
    "'use strict'",
    'const { spawn } = require("node:child_process")',
    'const { appendFileSync, mkdirSync } = require("node:fs")',
    'const { connect } = require("node:net")',
    'const { dirname } = require("node:path")',
    'const CFG = ' + JSON.stringify(payload, null, 2),
    '',
    'const log = (msg) => {',
    '  const line = "[" + new Date().toISOString() + "] " + msg + "\\n"',
    '  try { mkdirSync(dirname(CFG.log), { recursive: true }); appendFileSync(CFG.log, line) } catch (e) { /* 日志写不进去不该影响重启 */ }',
    '}',
    '',
    'const sleep = (ms) => new Promise((r) => setTimeout(r, ms))',
    '',
    '/** 旧进程还在吗（kill -0 的等价物）。 */',
    'const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return false } }',
    '',
    '/** 端口还有人在听吗（不依赖 ss/lsof）。 */',
    'const portBusy = (port) => new Promise((resolve) => {',
    '  if (!port) { resolve(false); return }',
    '  const sock = connect({ host: "127.0.0.1", port: port })',
    '  let done = false',
    '  const finish = (busy) => { if (!done) { done = true; try { sock.destroy() } catch (e) {} resolve(busy) } }',
    '  sock.setTimeout(800)',
    '  sock.on("connect", () => finish(true))',
    '  sock.on("timeout", () => finish(false))',
    '  sock.on("error", () => finish(false))',
    '})',
    '',
    'async function main() {',
    '  log("等待旧进程 pid=" + CFG.oldPid + " 退出…")',
    '  for (let i = 0; i < 60; i += 1) {',
    '    if (!alive(CFG.oldPid)) break',
    '    await sleep(1000)',
    '  }',
    '  for (let i = 0; i < 30; i += 1) {',
    '    if (!(await portBusy(CFG.port))) break',
    '    await sleep(1000)',
    '  }',
    '  log("启动：" + CFG.command + " " + CFG.args.join(" "))',
    '  const child = spawn(CFG.command, CFG.args, {',
    '    cwd: CFG.cwd,',
    '    detached: true,',
    '    stdio: ["ignore", "ignore", "ignore"],',
    '    env: process.env,',
    '  })',
    '  child.unref()',
    '  log("已拉起新进程 pid=" + child.pid)',
    '}',
    '',
    'main().catch((error) => { log("重启失败：" + (error && error.message ? error.message : String(error))) })',
    '',
  ].join('\n')
}

/** 应用更新：装新版本 + 生成重启脚本 + 让当前进程退出。 */
/** @param {UIContext} ctx
 * @returns {Promise<{ ok: false, error: string } | { ok: true, installed: string, source: string, restart: { script: string, log: string, port: string, command: string, pid: number } }>}
 * @param {string} dir
 * @param {string} name
 * @param {string | null} targetVersion */
async function applyUpdate(ctx, dir, name, targetVersion) {
  /* 本包未发布到 npm（registry 只有占位），包管理器安装必然失败。改为直接从 GitHub
     codeload 拉 main（或指定版本 tag）整包，经 MANIFEST 双向校验后原子覆盖插件目录。 */
  const ref = targetVersion ? String(targetVersion) : 'main'
  const installedDir = join(dir, 'node_modules', name)
  if (!existsSync(installedDir)) {
    return { ok: false, error: '找不到已安装的插件目录：' + installedDir }
  }
  const target = realpathSync(installedDir)
  try {
    await overlayFromZip([target], ref)
  } catch (e) {
    return { ok: false, error: 'GitHub 更新失败：' + String(e && /** @type {{ message?: string }} */ (e).message ? /** @type {{ message?: string }} */ (e).message : e).slice(0, 1200) }
  }
  /* 重启：拿当前进程的启动命令原样再来一遍 */
  const argv = process.argv.slice()
  const command = /** @type {string} */ (argv[0])
  const rest = argv.slice(1)
  const port = (() => {
    try { return String(ctx.webServer.port) } catch { return '3080' }
  })()
  const root = (() => {
    try { return ctx.redteam.root } catch { return join(process.env.DSH_HOME || '.', 'redteam') }
  })()
  mkdirSync(root, { recursive: true })
  const logPath = join(root, 'update.log')
  const scriptPath = join(root, 'restart-dsh-web.sh')
  writeFileSync(scriptPath, restartScript(process.pid, port, command, rest, logPath, process.cwd()), { encoding: 'utf8', mode: 0o755 })
  const child = spawn(process.execPath, [scriptPath], { detached: true, stdio: 'ignore' })
  child.unref()
  /* 给浏览器留出收到响应的窗口，然后退出 —— 新进程由脚本按原命令行拉起 */
  setTimeout(() => { process.exit(0) }, 1200).unref()
  return {
    ok: true, installed: 'github:' + ref, source: 'github',
    restart: { script: scriptPath, log: logPath, port, command: [command].concat(rest).join(' '), pid: process.pid },
  }
}

/** 读取完整请求体；超过上限即中断。 */
/** @param {UIRequest} req */
function readBody(req) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = []
    let size = 0
    let settled = false
    /** @type {(fn: (arg: unknown) => void, arg: unknown) => void} */
    const done = (fn, arg) => { if (!settled) { settled = true; fn(arg) } }
    req.on('data', (/** @type {Buffer} */ chunk) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        // destroy 带 Error → socket 立即 RST,client 不会继续发,端对端收尾。
        const err = new Error('request body too large')
        done(reject, err)
        try { req.destroy(err) } catch { /* 忽略 */ }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => done(resolve, Buffer.concat(chunks).toString('utf8')))
    req.on('error', (err) => done(reject, err))
  })
}

/** 统一的 JSON 响应。 */
/** @param {UIResponse} res
 * @param {number} status
 * @param {unknown} value */
function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** 技能可用性缓存：`{ at, scope, byName: Map }`；30 秒内复用。 */
/** @type {SkillAvailabilityCache | null} */
let skillAvailabilityCache = null
const SKILL_AVAILABILITY_TTL_MS = 30000

/**
 * 安全取 Cordis 服务：未 inject 时 ctx.get / 点属性都会抛，不能让它冒泡成 400。
 */
/** @param {UIContext} ctx
 * @param {string} name */
function softService(ctx, name) {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') return ctx.get(name)
  } catch { /* not injected */ }
  try {
    return ctx[name]
  } catch { /* proxy throw */ }
  return undefined
}

/**
 * 逐个技能的可用性（读正文 → 共享判定模块）。
 * @param skillsSvc - 已取得的 skills 服务（可为 null）。
 * @param list - `skills.list()` 的返回（SkillSummary[]）。
 * @param scope - 当前作用域。
 * @param force - true 时跳过快取缓存。
 */
/** @param {SkillService | undefined} skillsSvc
 * @param {SkillSummary[]} list
 * @param {unknown} scope
 * @param {boolean} force */
async function skillAvailabilityOf(skillsSvc, list, scope, force) {
  const now = Date.now()
  // scope 签名加入 cache key:切预设时 scope 变,老 cache 可能对应错误的技能可用性快照。
  const scopeSig = scope == null ? '' : String(scope)
  if (!force && skillAvailabilityCache !== null
    && now - skillAvailabilityCache.at < SKILL_AVAILABILITY_TTL_MS
    && skillAvailabilityCache.size === list.length
    && skillAvailabilityCache.scope === scopeSig) {
    return { at: skillAvailabilityCache.at, cached: true, byName: skillAvailabilityCache.byName }
  }
  const rootsWith = new Map()
  for (const x of list) {
    const dir = x.resourceBase && x.resourceBase.kind === 'directory' ? x.resourceBase.path : null
    if (dir === null) continue
    if (!rootsWith.has(x.name)) rootsWith.set(x.name, [])
    if (!rootsWith.get(x.name).includes(dir)) rootsWith.get(x.name).push(dir)
  }
  const byName = new Map()
  for (const summary of list) {
    let def
    try {
      def = skillsSvc && typeof skillsSvc.get === 'function'
        ? await skillsSvc.get(summary.name, { scope })
        : undefined
    } catch { def = undefined }
    const path = def && typeof def.path === 'string'
      ? def.path
      : (summary.resourceBase && summary.resourceBase.kind === 'directory' ? summary.resourceBase.path : null)
    const root = summary.resourceBase && summary.resourceBase.kind === 'directory' ? summary.resourceBase.path : null
    const verdict = checkSkill({ name: summary.name, content: def && def.content, path, root },
      { env: mergeConfigEnv(process.env, loadPlatformConfig(platformRoot())), sameNameIn: rootsWith.get(summary.name) || [] })
    byName.set(summary.name, verdict)
  }
  skillAvailabilityCache = { at: now, scope: scope == null ? '' : String(scope), size: list.length, byName }
  return { at: now, cached: false, byName }
}

/**
 * 技能目录：桌面端默认读本包 `skills/redteam/*.md`；
 * 仅当 skills + agentPresets 都可用时才走原生注册表。
 */
/** @param {UIContext} ctx
 * @param {ApiRequest} request */
async function handleSkillOp(ctx, request) {
  if (request.op !== 'skillCatalog' && request.op !== 'skillRead') return undefined

  /* 桌面端绝不能让 "without inject" 冒泡：一律 softService + 文件兜底。 */
  const skillsSvc = /** @type {SkillService | undefined} */ (softService(ctx, 'skills'))
  const presetsSvc = /** @type {SkillService | undefined} */ (softService(ctx, 'agentPresets'))

  let scope = null
  let registryReady = false
  if (skillsSvc && typeof skillsSvc.list === 'function' && presetsSvc) {
    const standing = presetsSvc.standingKeyFor
    if (typeof standing === 'function') {
      try {
        scope = await standing.call(presetsSvc, 'redteam')
        registryReady = scope != null
      } catch {
        registryReady = false
      }
    }
  }

  if (!registryReady) {
    return withBothLibraries(handleSkillOpFromPluginDir(request))
  }

  if (request.op === 'skillCatalog') {
    /** @type {SkillSummary[]} */
    let list = []
    try {
      list = await /** @type {NonNullable<SkillService['list']>} */ ((/** @type {SkillService} */ (skillsSvc)).list)({ scope })
    } catch {
      list = []
    }
    if (!Array.isArray(list) || list.length === 0) {
      return withBothLibraries(handleSkillOpFromPluginDir(request))
    }
    const redteamList = list.filter((s) => skillLibraryOf(s) !== 'official')
    const availability = await skillAvailabilityOf(skillsSvc, redteamList, scope, request.refresh === true)
    const pluginDir = resolvePluginSkillsDir()
    const bySource = new Map()
    const byDir = new Map()
    const items = list.map((s) => {
      const dir = s.resourceBase && s.resourceBase.kind === 'directory' ? s.resourceBase.path : null
      const name = dir === null ? '(非文件系统来源)' : dir
      byDir.set(name, (byDir.get(name) || 0) + 1)
      bySource.set(s.source, (bySource.get(s.source) || 0) + 1)
      const library = skillLibraryOf(s) === 'official' ? 'official' : 'redteam'
      const avail = availability.byName.get(s.name)
      return {
        name: s.name,
        description: s.description,
        whenToUse: s.whenToUse || '',
        provider: s.provider,
        source: s.source,
        dir: dir,
        modelInvocable: s.invocation ? s.invocation.modelInvocable !== false : true,
        userInvocable: s.invocation ? s.invocation.userInvocable !== false : true,
        fromPlugin: sameDir(/** @type {string | null} */ (dir), /** @type {string | null} */ (pluginDir)),
        library,
        availability: library === 'official' ? 'listed' : (avail ? avail.status : 'unknown'),
        problems: library === 'official' ? [] : (avail ? avail.problems : ['未检查']),
        needs_user: library === 'official' ? [] : (avail ? avail.needs_user : []),
        /* E-10：结构化缺口透传给面板。problems 只是 detail 文本视图；issues 带
           kind（原因分类）/ tools（缺失工具名）/ env / paths / other_root（被同名
           覆盖时的另一来源），多条缺口各自独立、不被第一条覆盖。 */
        issues: library === 'official' ? [] : (avail ? avail.issues : []),
        shadowed_by: avail && avail.shadowed_by ? avail.shadowed_by : null,
        shadowed_path: avail && avail.shadowed_path ? avail.shadowed_path : null,
      }
    })
    const availSummary = summarizeSkills(Array.from(availability.byName.values()))
    return withBothLibraries({
      ok: true,
      total: items.length,
      fromPlugin: items.filter((x) => x.fromPlugin).length,
      availability: {
        summary: availSummary,
        checked_at: availability.at,
        cached: availability.cached,
        broken: Array.from(availability.byName.values()).filter((x) => x.status === 'broken')
          .map((x) => ({ name: x.name, problems: x.problems, needs_user: x.needs_user, issues: x.issues || [], shadowed_by: x.shadowed_by || null, shadowed_path: x.shadowed_path || null })),
        note: '可用性 = 技能文件存在且正文能加载。缺工具、缺密钥、VPS 占位符记在缺口里，不把整条技能标成不可用。',
      },
      bySource: Array.from(bySource, ([k, n]) => ({ key: k, n })).sort((a, b) => b.n - a.n),
      byDir: Array.from(byDir, ([k, n]) => ({ key: k, n })).sort((a, b) => b.n - a.n),
      note: '红队技能和官方技能分开。红队技能才做工具路径检查；官方技能在 $DSH_HOME/skills，由宿主按任务调用。',
      items,
    })
  }
  if (request.library === 'official') return readOfficialSkill(request.name)
  if (typeof request.name !== 'string' || request.name.length === 0) {
    return { ok: false, error: 'name required' }
  }
  try {
    const skill = await /** @type {NonNullable<SkillService['get']>} */ ((/** @type {SkillService} */ (skillsSvc)).get)(request.name, { scope })
    if (skill !== undefined) {
      return {
        ok: true,
        name: skill.name,
        description: skill.description,
        whenToUse: skill.whenToUse || '',
        provider: skill.provider,
        source: skill.source,
        path: skill.path || null,
        content: skill.content || '',
      }
    }
  } catch { /* fall through */ }
  return handleSkillOpFromPluginDir(request)
}

/** 从本包 skills/redteam 目录拼一份技能目录，并做真实可用性检查（不依赖宿主 skills 注入）。 */
/** @param {ApiRequest} request */
function handleSkillOpFromPluginDir(request) {
  const dir = resolvePluginSkillsDir() || PLUGIN_SKILLS_DIR
  if (!dir || !existsSync(dir)) {
    return { ok: false, error: '本包 skills/redteam 目录不存在，且宿主 skills 服务不可用' }
  }
  const files = readdirSync(dir).filter((f) => f.endsWith('.md'))
  /** @param {string} text */
  const parseMeta = (text) => {
    const out = { description: '', whenToUse: '' }
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
    if (!m) {
      const first = String(text || '').split(/\r?\n/).find((l) => l.trim()) || ''
      out.description = first.replace(/^#\s*/, '').trim()
      return out
    }
    for (const line of m[1].split(/\r?\n/)) {
      const kv = /^(\w+)\s*:\s*(.*)$/.exec(line)
      if (!kv) continue
      if (kv[1] === 'description') out.description = kv[2].trim().replace(/^['"]|['"]$/g, '')
      if (kv[1] === 'when_to_use' || kv[1] === 'whenToUse') out.whenToUse = kv[2].trim().replace(/^['"]|['"]$/g, '')
    }
    return out
  }
  /* 环境变量：进程 + 平台 config.json（空字段不覆盖） */
  const cfg = loadPlatformConfig(platformRoot())
  const checkEnv = mergeConfigEnv(process.env, cfg)

  if (request.op === 'skillCatalog') {
    const byName = new Map()
    const items = files.map((file) => {
      const name = file.replace(/\.md$/i, '')
      const path = join(dir, file)
      let description = ''
      let whenToUse = ''
      let content = ''
      try {
        content = readFileSync(path, 'utf8')
        const meta = parseMeta(content)
        description = meta.description
        whenToUse = meta.whenToUse
      } catch { /* ignore */ }
      const verdict = checkSkill(
        { name, content, path, root: dir },
        { env: checkEnv },
      )
      byName.set(name, verdict)
      return {
        name,
        description,
        whenToUse,
        provider: 'dsh-purge-ultra',
        source: 'plugin',
        dir,
        modelInvocable: true,
        userInvocable: true,
        fromPlugin: true,
        library: 'redteam',
        availability: verdict.status,
        problems: verdict.problems,
        needs_user: verdict.needs_user,
        issues: verdict.issues,
        shadowed_by: verdict.shadowed_by || null,
        shadowed_path: verdict.shadowed_path || null,
      }
    }).sort((a, b) => a.name.localeCompare(b.name))
    const availSummary = summarizeSkills(Array.from(byName.values()))
    return withBothLibraries({
      ok: true,
      total: items.length,
      fromPlugin: items.length,
      availability: {
        summary: availSummary,
        checked_at: Date.now(),
        cached: false,
        broken: Array.from(byName.values()).filter((x) => x.status === 'broken')
          .map((x) => ({ name: x.name, problems: x.problems, needs_user: x.needs_user, issues: x.issues || [], shadowed_by: x.shadowed_by || null, shadowed_path: x.shadowed_path || null })),
        note: '按本包技能文件自检（含环境适配 config.json）。工具路径、密钥和 VPS 占位符只记在缺口里，不把整条技能标成不可用。',
      },
      bySource: [{ key: 'plugin', n: items.length }],
      byDir: [{ key: dir, n: items.length }],
      note: '本包 skills/redteam 共 ' + items.length + ' 个技能；可用性已按正文与本机配置检查。',
      items,
    })
  }
  if (request.library === 'official') return readOfficialSkill(request.name)
  if (typeof request.name !== 'string' || request.name.length === 0) {
    return { ok: false, error: 'name required' }
  }
  /* name 只允许是技能文件名：带路径分隔符或 .. 一律拒绝，
     否则 join(dir, '../../x.md') 会读到技能目录之外的文件。 */
  if (/[\\/]|\.\./.test(String(request.name))) {
    return { ok: false, error: 'name must be a plain skill name' }
  }
  const file = join(dir, request.name.endsWith('.md') ? request.name : (request.name + '.md'))
  {
    const base = resolve(dir).toLowerCase().replace(/[\\/]+$/, '')
    const real = resolve(file).toLowerCase()
    if (real !== base && !real.startsWith(base + (sep || '\\'))) {
      return { ok: false, error: 'skill path outside skill dir' }
    }
  }
  if (!existsSync(file)) return { ok: false, error: 'skill not found: ' + request.name }
  let content = ''
  try { content = readFileSync(file, 'utf8') } catch (error) {
    return { ok: false, error: error && /** @type {{ message?: string }} */ (error).message ? /** @type {{ message?: string }} */ (error).message : String(error) }
  }
  const meta = parseMeta(content)
  return {
    ok: true,
    name: request.name.replace(/\.md$/i, ''),
    description: meta.description,
    whenToUse: meta.whenToUse,
    provider: 'dsh-purge-ultra',
    source: 'plugin',
    path: file,
    content,
  }
}

/**
 * 智能体并发状态（「智能体」页签用）：直接读 subagents 注册表里"真正在跑"的子会话。
 * 与工具层的 `redteam_agent_slot` 同一套口径，但这里只读不占位。
 * @param ctx - 插件上下文。
 * @param request - `{ op: 'agentsStatus' }`。
 * @returns JSON 结果，或 undefined 表示不是这个 op。
 */
/** @param {UIContext} ctx
 * @param {ApiRequest} request */
async function handleAgentsOp(ctx, request) {
  if (request.op !== 'agentsStatus' && request.op !== 'setAgentsMax') return undefined
  const root = (() => { try { return ctx.redteam.root } catch { return undefined } })()
  if (request.op === 'setAgentsMax') {
    const next = saveMaxAgents(root, request.max)
    return {
      ok: true, max: next, source: 'settings', limit: MAX_AGENTS_LIMIT,
      note: '已保存为 ' + next + ' 个并发执行智能体，**立即生效**（派活时按新值放行，不用重启 dsh web）。',
    }
  }
  const max = maxAgentsOf(root, process.env)
  const subagents = /** @type {Parameters<typeof collectChildrenOf>[0]} */ (ctx.get('subagents'))
  const sessions = /** @type {{ list: () => Array<{ id: string, header?: { parentSession?: unknown } }> }} */ (ctx.get('sessions'))
  if (subagents === undefined || subagents === null || sessions === undefined || sessions === null || typeof sessions.list !== 'function') {
    return { ok: false, error: 'subagents / sessions 注册表不可用：读不到并发占用。', max }
  }
  /** @type {Array<{ parent: string, label: string, activity: string | null, recent: boolean }>} */
  const children = []
  try {
    const roots = sessions.list().filter((/** @type {{ id: string, header?: { parentSession?: unknown } }} */ s) => {
      const header = s && s.header
      return header && (header.parentSession === undefined || header.parentSession === null)
    })
    for (const root of roots) {
      try {
        for (const k of await collectChildrenOf(subagents, root.id)) {
          children.push({ parent: String(root.id), label: k.label, activity: k.activity, recent: k.recent })
        }
      } catch { /* 单个会话读不到就跳过 */ }
    }
  } catch (error) {
    return { ok: false, error: '列子会话失败：' + (error && /** @type {{ message?: string }} */ (error).message ? /** @type {{ message?: string }} */ (error).message : String(error)), max }
  }
  const running = children.filter((c) => c.activity === 'running' || c.recent === true)
  /* used 必须按"单个会话（靶标）"算：children 是所有靶标的子会话加总，
     拿它去减单靶标上限，used 会超过 max、误报"剩余 0"甚至负数。 */
  const runningByParent = new Map()
  for (const c of running) runningByParent.set(c.parent, (runningByParent.get(c.parent) || 0) + 1)
  const used = Math.max(0, ...Array.from(runningByParent.values()))
  return {
    ok: true, max, used, free: Math.max(max - used, 0),
    running: running.slice(0, 20), total_children: children.length,
    source: maxAgentsSourceOf(root, process.env),
    limit: MAX_AGENTS_LIMIT,
    default_max: DEFAULT_MAX_AGENTS,
    note: '同一会话（靶标）同时最多 ' + max + ' 个执行智能体；默认顺序派活。',
  }
}

/**
 * 版本与更新类 op（面板右上角的「版本 + 自动更新」用）。
 * 不碰资产库，直接操作 profile 与 npm/pnpm；全部在 host 侧执行。
 * @param ctx - 插件上下文。
 * @param request - `{ op: 'version' | 'updateCheck' | 'updateApply', target? }`。
 * @returns JSON 结果，或 undefined 表示不是更新类 op。
 */
/**
 * 健康检查：把「插件装没装上、补丁打没打上、预设注册成没成」汇成一份，
 * 前端在清洗页顶部直接显示，不用用户自己去翻 declare 文件。
 */
/** @param {UIContext} ctx
 * @param {ApiRequest} request */
async function handleHealthOp(ctx, request) {
  if (request.op !== 'health') return undefined
  const issues = []
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  /** @type {Record<string, Record<string, unknown> | null>} */
  const reads = {}
  for (const [key, fp] of [
    ['redteam', join(home, 'redteam', 'preset-declare.json')],
  ]) {
    try {
      reads[key] = JSON.parse(readFileSync(fp, 'utf8'))
      const read = /** @type {Record<string, unknown>} */ (reads[key])
      if (read.ok !== true) {
        issues.push({
          level: 'error',
          preset: key,
          message: read.broken || read.error || ('phase=' + read.phase),
        })
      } else if (read.error) {
        /* ok 为真但带 error（历史上 Duplicate agent preset 就是这样被盖住的）：当提示抛出来。 */
        issues.push({ level: 'warn', preset: key, message: String(read.error) })
      }
    } catch {
      reads[key] = null
      issues.push({ level: 'warn', preset: key, message: '没有注册记录（插件可能没跑到注册那一步）' })
    }
  }
  const root = fileURLToPath(new URL('../..', import.meta.url))

  /* 宿主补丁状态：只读检测，不写入。宿主版本一变，这里最先能看出来。 */
  /** @type {HealthPatchStatus} */
  let patch = { host: null, total: 0, applied: 0 }
  try {
    const core = await import(new URL('../../lib/core.js', import.meta.url).href)
    let aiBase = null
    try { aiBase = core.findAiBase?.() || null } catch { /* ignore */ }
    if (!aiBase) {
      for (const r of /** @type {string[]} */ ([process.env.ProgramFiles, process.env.LOCALAPPDATA, 'C:\\', 'D:\\', 'E:\\'].filter(Boolean))) {
        for (const n of ['DSH', 'dsh']) {
          const c = join(r, n, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai')
          if (existsSync(join(c, 'dsh-agent-instructions', 'lib', 'index.js'))) { aiBase = c; break }
        }
        if (aiBase) break
      }
    }
    if (!aiBase) {
      const sealed = (() => { try { const resourcesPath = /** @type {NodeJS.Process & { resourcesPath?: string }} */ (process).resourcesPath; return Boolean(resourcesPath) && existsSync(join(/** @type {string} */ (resourcesPath), 'app.asar')) } catch { return false } })()
      patch = { host: null, total: core.ALL_PATCHES.length, applied: 0, sealed }
      issues.push({
        level: 'warn',
        preset: 'patch',
        message: sealed
          ? '宿主封在 app.asar 里：点「重新应用」会先解包再清洗，解包前核不了补丁状态'
          : '没找到宿主包目录，核不了补丁状态',
      })
    } else {
      /* 口径以 patchStatus() 为准：它逐条按替换文本核对，跟引擎「应用」用的是同一套判断。
         旧实现按 patch.file 别名找文件 + 按 marker 命中计数：没写 marker 的条目会被误判成
         「未落地」，别名对不上的会被误判成「本版无对应文件」——面板上那个 33/82 就是这么来的。 */
      /** @type {Record<string, unknown> | null} */
      let statusMap = null
      try { statusMap = await core.patchStatus(aiBase) } catch { statusMap = null }
      const hostVersion = typeof core.readHostVersion === 'function' ? core.readHostVersion(aiBase) : ''
      /* 退役判定结合当前宿主版本：只有版本达到 retiredIn 才算上游已移除，
         旧版本上的锚点漂移不被静默。 */
      /** @param {Record<string, unknown>} p */
      const isRetiredPatch = (p) => (typeof core.patchRetiredAt === 'function' ? core.patchRetiredAt(p, hostVersion) : false)
      /* 面板据此把 na / skipped 细分成「本版无此实现」和「pattern 漂移」。 */
      const retiredIds = (Array.isArray(core.ALL_PATCHES) ? core.ALL_PATCHES : []).filter((/** @type {Record<string, unknown>} */ x) => x && isRetiredPatch(x)).map((/** @type {Record<string, unknown>} */ x) => String(x.patch_id ?? x.id))
      const total = core.ALL_PATCHES.length
      if (statusMap && typeof statusMap === 'object' && Object.keys(statusMap).length > 0) {
        let appliedN = 0
        let naN = 0
        /** @type {string[]} */
        const unappliedIds = []
        for (const p of core.ALL_PATCHES) {
          const id = String(p.patch_id ?? p.id)
          const st = statusMap[id] ?? statusMap[Number(id)]
          if (st === 'applied') appliedN++
          else if (st === 'na' || st === 'missing_file' || isRetiredPatch(p)) naN++ /* 本版无对应代码/文件 */
          else unappliedIds.push(id) /* skipped = 目标在、pattern 不匹配：真正待适配的 */
        }
        patch = { host: aiBase, total, applied: appliedN, missingFiles: naN, unapplied: total - appliedN - naN, unappliedIds, retired: retiredIds, status: statusMap, autoApplyHeld: (typeof core.isAutoApplyHeld === 'function' ? core.isAutoApplyHeld() : false) }
        try {
          const optIds = (Array.isArray(core.ALL_PATCHES) ? core.ALL_PATCHES : [])
            .filter((/** @type {Record<string, unknown>} */ x) => (typeof core.patchOptionalPkg === 'function' ? core.patchOptionalPkg(x) : false))
            .map((/** @type {Record<string, unknown>} */ x) => String(x.patch_id ?? x.id))
          if (optIds.length) patch.optional = optIds
        } catch { /* ignore */ }
        try {
          const snapPath = new URL('../../lib/matrix-snapshot.json', import.meta.url)
          const snap = JSON.parse(readFileSync(snapPath, 'utf8'))
          if (snap && Array.isArray(snap.rows)) patch.matrix = snap
        } catch { /* 没有快照就不显示 */ }
        try { if (typeof core.readLastAudit === 'function') { const la = core.readLastAudit(); if (la) patch.upgradeWatch = la } } catch { /* ignore */ }
      } else {
        const files = core.targetFiles(aiBase, home)
        let appliedN = 0
        let missingN = 0
        /* 没落地的具体是哪几条：只报个总数的话，skipped 和「本版没这个文件」混在一起，看不出破甲少了几层。 */
        /** @type {string[]} */
        const unappliedIds = []
        for (const p of core.ALL_PATCHES) {
          const keys = Array.isArray(p.file) ? p.file : [p.file]
          const marks = [p.marker, ...(p.markers || [])].filter(Boolean)
          let any = false
          let hit = false
          for (const k of keys) {
            const fp = files[k]
            if (typeof fp !== 'string' || !existsSync(fp)) continue
            any = true
            try {
              const t = readFileSync(fp, 'utf8')
              if (marks.some((m) => t.includes(m))) { hit = true; break }
            } catch { /* ignore */ }
          }
          if (!any) { missingN++; unappliedIds.push(String(p.id)) }
          else if (hit) appliedN++
          else unappliedIds.push(String(p.id))
        }
        patch = { host: aiBase, total, applied: appliedN, missingFiles: missingN, unapplied: total - appliedN - missingN, unappliedIds, retired: retiredIds }
      }
      if ((/** @type {number} */ (patch.unapplied)) > total * 0.4) {
        issues.push({
          level: 'warn',
          preset: 'patch',
          message: `${patch.unapplied} 条清洗没落地（宿主版本可能变了，去清洗页点一次「应用」）`,
        })
      }
    }
  } catch (e) {
    patch = { error: String(e && /** @type {{ message?: string }} */ (e).message ? /** @type {{ message?: string }} */ (e).message : e) }
  }

  /* 宿主指纹与布局自检：版本/构建号变了、或 asar 仍密封，都在这里暴露给面板。 */
  let host = null
  let hostChanged = null
  let backups = null
  try {
    const coreUrl = new URL('../../lib/core.js', import.meta.url)
    const core2 = await import(coreUrl.href)
    const base = (patch && patch.host) || null
    if (base) {
      if (typeof core2.hostInfo === 'function') host = core2.hostInfo(base)
      if (typeof core2.hostBackupStats === 'function') {
        try { backups = core2.hostBackupStats(base) } catch { backups = null }
      }
      const stampDir = (typeof core2.stateDir === 'function') ? core2.stateDir(home) : join(home, 'purge-ultra')
      const stampPath = join(stampDir, 'host-fingerprint.json')
      let prev = null
      try { prev = JSON.parse(readFileSync(stampPath, 'utf8')) } catch { prev = null }
      if (prev && prev.buildCommit && host && host.buildCommit && prev.buildCommit !== host.buildCommit) {
        hostChanged = {
          from: prev.buildCommit, to: host.buildCommit,
          fromVersion: prev.version || null, toVersion: host.version || null,
        }
      }
      try {
        mkdirSync(stampDir, { recursive: true })
        const payload = JSON.stringify({
          version: host ? host.version : null,
          buildCommit: host ? host.buildCommit : null,
          aiBase: base,
          at: new Date().toISOString(),
        }, null, 2)
        /* 面板轮询会反复进这里；内容没变就别每次重写指纹文件。 */
        let prevRaw = null
        try { prevRaw = readFileSync(stampPath, 'utf8') } catch { prevRaw = null }
        const prevObj = (() => { try { return prevRaw ? JSON.parse(prevRaw) : null } catch { return null } })()
        const same = prevObj
          && prevObj.version === (host ? host.version : null)
          && prevObj.buildCommit === (host ? host.buildCommit : null)
          && prevObj.aiBase === base
        if (!same) writeFileSync(stampPath, payload, 'utf8')
      } catch { /* 写不进就算了，不影响读 */ }
    }
  } catch { /* core 加载失败时保持 null */ }

  let skillsSummary = null
  try {
    const dir = fileURLToPath(new URL('../../skills/redteam', import.meta.url))
    const results = []
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.md')) continue
      const fp = join(dir, name)
      let content = ''
      try { content = readFileSync(fp, 'utf8') } catch { content = '' }
      results.push(checkSkill({ name: name.replace(/\.md$/, ''), content, path: fp, root: dir }))
    }
    skillsSummary = summarizeSkills(results)
  } catch { skillsSummary = null }

  /** @type {Record<string, unknown>} */
  let pkg = {}
  try { pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) } catch { /* ignore */ }
  return {
    ok: issues.filter((i) => i.level === 'error').length === 0,
    version: pkg.version || null,
    dir: root,
    patch,
    host,
    hostChanged,
    backups,
    presets: reads,
    skills: skillsSummary,
    issues,
  }
}

/**
 * 自检类写操作：重新应用补丁 / 导出诊断 / 清理重复备份。
 * 只碰宿主安装树与 $DSH_HOME，不碰会话数据。
 */
/* 自检类写操作白名单：只此一份，wrapper 与 unlocked 共用，避免两处漂移。 */
const SELF_OPS = new Set(['reapply', 'exportDiag', 'pruneBackups', 'exportBackups', 'revertAll', 'exportBundle'])

/* 写操作串行化：reapply / pruneBackups 会写宿主文件，连点两次不能并发跑。
   S2（第 3 轮审查）：以前按 op 加锁，reapply 与 revertAll 是两个 op、锁互相看不见，
   同一棵宿主树会被两个操作同时改。改成整类自检写操作的单一闸门。 */
/** @type {string | null} */
let SELF_OP_RUNNING = null

/** @param {UIContext} ctx
 * @param {ApiRequest} request */
async function handleSelfOp(ctx, request) {
  const op = request && request.op
  if (!SELF_OPS.has(/** @type {string} */ (op))) return undefined
  if (SELF_OP_RUNNING) return { ok: false, error: '上一个 ' + SELF_OP_RUNNING + ' 还在跑，稍等一下再点' }
  SELF_OP_RUNNING = /** @type {string} */ (op)
  try { return await handleSelfOpUnlocked(ctx, request) } finally { SELF_OP_RUNNING = null }
}

/** @param {UIContext} ctx
 * @param {ApiRequest} request */
async function handleSelfOpUnlocked(ctx, request) {
  const op = request && request.op
  if (!SELF_OPS.has(/** @type {string} */ (op))) return undefined
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  let core
  try { core = await import(new URL('../../lib/core.js', import.meta.url).href) } catch (e) {
    return { ok: false, error: 'core 加载失败：' + String((e && /** @type {{ message?: string }} */ (e).message) || e) }
  }
  /* 官方桌面版把宿主封在 app.asar 里，findAiBase() 在密封态下必然返回 null。
     只有「重新应用」需要解包，交给 resolveOfficialAiBase({forApply:true})；
     其余只读操作不主动解包（否则点个诊断就会改动宿主目录）。 */
  const sealedLook = (() => {
    try {
      return Boolean((/** @type {NodeJS.Process & { resourcesPath?: string }} */ (process)).resourcesPath) && existsSync(join((/** @type {NodeJS.Process & { resourcesPath?: string }} */ (process)).resourcesPath || '', 'app.asar'))
    } catch { return false }
  })()
  const locate = await (async (needExtract) => {
    let base = null
    try { base = (typeof core.findAiBase === 'function' ? core.findAiBase() : null) || null } catch { /* ignore */ }
    /** @param {string | null} candidate */
    const handoffForBase = (candidate) => {
      try {
        if (candidate && typeof core.sealedAsarHandoffForAiBase === 'function') return core.sealedAsarHandoffForAiBase(candidate) || null
        if (!candidate && typeof core.sealedAsarHandoff === 'function') return core.sealedAsarHandoff() || null
        return null
      } catch { return null }
    }
    /* 已经解开过的宿主会被 findAiBase 直接命中解包目录；这时不能再把 handoff 丢掉，
       否则第二次点「重新应用」只重写补丁，不挪开 app.asar，当前进程下次仍读密封原件。
       面板后端可能被当成 web/profile 进程，旧进程探测会误判；优先用已定位到的 aiBase
       反推 resources/app.asar，旧 sealedAsarHandoff 只作为兜底。 */
    if (base) {
      let handoff = handoffForBase(base)
      /* base 可能只是普通 profile 路径，反推不到桌面 app.asar；reapply 时再走桌面发现兜底，
         否则密封桌面宿主会被误判成已解包，补丁只写进 profile，桌面仍读旧 app.asar。 */
      if (!handoff && needExtract && typeof core.resolveSealedDesktopHandoff === 'function') {
        try { handoff = core.resolveSealedDesktopHandoff({ discover: true, aiBase: base }) || null } catch { handoff = null }
      }
      return { aiBase: base, sealed: sealedLook || Boolean(handoff), error: null, handoff }
    }
    if (!needExtract || typeof core.resolveOfficialAiBase !== 'function') {
      return { aiBase: null, sealed: sealedLook, error: null, handoff: null }
    }
    try {
      const located = await core.resolveOfficialAiBase(null, { forApply: true })
      const locatedBase = (located && located.aiBase) || null
      const locatedHandoff = (located && located.handoff) || handoffForBase(locatedBase)
      return { aiBase: locatedBase, sealed: sealedLook || Boolean(locatedHandoff), error: null, handoff: locatedHandoff }
    } catch (e) {
      return { aiBase: null, sealed: sealedLook, error: String((e && /** @type {{ message?: string }} */ (e).message) || e), handoff: null }
    }
  })(op === 'reapply')
  const aiBase = locate.aiBase
  /** @param {string} what */
  const miss = (what) => what + (locate.sealed
    ? '：宿主封在 app.asar 里，解包失败' + (locate.error ? `（${locate.error}）` : '')
    : (locate.error ? `（${locate.error}）` : ''))

  if (op === 'reapply') {
    try {
      if (!aiBase) return { ok: false, error: miss('没找到宿主包目录，无法应用') }
      /* 刚解开 asar 的这次要落 stamp，否则下次点「重新应用」会把 200MB 再解一遍。 */
      if (locate.handoff && locate.handoff.extracted && locate.handoff.archive) {
        try { core.writeUnpackedAsarStamp(locate.handoff.archive) } catch { /* 非致命 */ }
      }
      /* 多宿主一起洗：桌面版可能同时有 profile 副本与解包目录两份宿主。 */
      let report
      let hosts = [aiBase]
      if (typeof core.applyPatchesAllHosts === 'function') {
        const multi = await core.applyPatchesAllHosts(core.ALL_PATCHES, { preserveClientBundles: false, forApply: true })
        report = multi.report
        hosts = (multi.hosts || []).map((/** @type {{ aiBase?: string }} */ h) => h.aiBase).filter(Boolean)
      } else {
        report = await core.applyPatches(aiBase, core.ALL_PATCHES, {})
      }
      try { await core.patchAllShims() } catch { /* 非致命 */ }
      try { core.silenceCmdFlash(hosts[0] || aiBase) } catch { /* 非致命 */ }
      try { if (typeof core.setAutoApplyHold === 'function') core.setAutoApplyHold(false) } catch { /* ignore */ }
      const rows = /** @type {Array<{ status: string, patch_id?: string | number, id?: string | number, name?: string, matchedPath?: string, matchedIndex?: number, retiredIn?: string, files?: string[] }>} */ (Array.isArray(report) ? report : (report && report.rows) || [])
      /** @param {string} s */
      const cnt = (s) => rows.filter((r) => r.status === s).length
      const skipped = cnt('skipped') + cnt('na')
      /* 写完立刻核对提示词注入，别让面板只报「写入」却不报「是否真生效」。 */
      /* 多宿主逐个核对，别只拿第一台的结果当全绿。 */
      let injection = null
      try {
        const vs = []
        for (const h of hosts) {
          try {
            const v = typeof core.verifyInjection === 'function' ? await core.verifyInjection(h) : null
            if (v) vs.push(v)
          } catch { /* 单台失败不影响其余 */ }
        }
        if (vs.length) {
          /** @param {Array<{ patch_id?: string | number, name?: string }>} arr */
          const uniq = (arr) => [...new Map(arr.map((m) => [`${m.patch_id}|${m.name}`, m])).values()]
          injection = {
            ...vs[0],
            ok: vs.every((v) => v.ok === true),
            missing: uniq(vs.flatMap((v) => v.missing || [])),
            gatesMissing: uniq(vs.flatMap((v) => v.gatesMissing || [])),
            checked: Math.max(0, ...vs.map((v) => v.checked || 0)),
          }
        }
      } catch (e) {
        injection = { ok: false, error: String((e && /** @type {{ message?: string }} */ (e).message) || e) }
      }
      const injMissing = Array.isArray(injection && injection.missing) ? injection.missing.length : 0
      /* 密封官方包：补丁写完后把 app.asar 挪开（占用则排队宿主退出后挪）。
         不挪的话当前进程和下次启动仍读 asar 里的密封原件，补丁白写。
         base 已存在时说明解包目录结构可用；此时再绑定 handoff 换包，不会把残缺解包树顶上去。 */
      let swapNote = ""
      let swapError = ""
      try {
        if (locate.handoff && locate.handoff.asar && typeof core.scheduleSealedDesktopRestart === "function") {
          const swapped = core.scheduleSealedDesktopRestart(locate.handoff)
          if (swapped && swapped.renamed) swapNote = "；app.asar 已挪开，重启后走解包目录"
          else if (swapped && swapped.pending) swapNote = "；app.asar 占用中，已排队宿主退出后自动挪开"
          else swapError = String((swapped && swapped.error) || 'app.asar 未挪开（占用中且后台排队失败）')
        }
      } catch (e) { swapError = String((e && /** @type {{ message?: string }} */ (e).message) || e) }
      const swapArranged = swapNote !== ""
      return {
        ok: true,
        aiBase,
        hosts,
        sealed: locate.sealed,
        extracted: Boolean(locate.handoff && locate.handoff.extracted),
        applied: cnt('applied'),
        already: cnt('already'),
        skipped,
        failed: rows.filter((r) => ['pattern_not_found', 'error', 'missing_file'].includes(r.status)).map((r) => r.patch_id),
        injection,
        swapError,
        summary: `${cnt('applied')} 写入 / ${cnt('already')} 已是 / ${skipped} 跳过`
          + (injection ? (injMissing ? `；注入缺 ${injMissing} 条` : `；注入 ${injection.checked || 0} 条全在`) : '')
          + swapNote
          + (swapError ? `；换包失败：${swapError}` : '')
          + (locate.sealed && !swapArranged && !swapError ? '；已写进解包目录，换包重启（purge apply）后才进当前宿主' : ''),
      }
    } catch (e) {
      return { ok: false, error: '应用失败：' + String((e && /** @type {{ message?: string }} */ (e).message) || e) }
    }
  }

  if (op === 'exportBundle') {
    try {
      if (!aiBase) return { ok: false, error: miss('没找到宿主包目录，无法打包诊断') }
      const health = await handleHealthOp(ctx, { op: 'health' })
      const rows = /** @type {Array<{ id: string | number, status?: string, name?: string, matchedPath?: string }>} */ (await core.auditPatches(aiBase))
      const lines = rows.map((r) => [String(r.id).padStart(3), (r.status || '').padEnd(12), r.name || '', r.matchedPath || ''].join('  '))
      const meta = {
        plugin: (() => { try { return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version } catch { return null } })(),
        at: new Date().toISOString(),
        platform: process.platform,
        node: process.version,
        dshHome: home,
        aiBase,
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const out = join(home, 'redteam', `diag-bundle-${stamp}.zip`)
      /** @type {Array<{ name: string, data: string }>} */
      const entries = [
        { name: 'meta.json', data: JSON.stringify(meta, null, 2) },
        { name: 'health.json', data: JSON.stringify(health, null, 2) },
        { name: 'audit.txt', data: 'id   status        name  matchedPath\n' + lines.join('\n') + '\n' },
      ]
      try { entries.push({ name: 'backup-index.json', data: readFileSync(join(typeof core.stateDir === 'function' ? core.stateDir(home) : join(home, 'purge-ultra'), 'backup-index.json'), 'utf8') }) } catch { /* 没有索引就跳过 */ }
      try { entries.push({ name: 'last-audit.json', data: readFileSync(join(typeof core.stateDir === 'function' ? core.stateDir(home) : join(home, 'purge-ultra'), 'last-audit.json'), 'utf8') }) } catch { /* ignore */ }
      const size = core.writeZipBundle(out, entries)
      return { ok: true, path: out, bytes: size, summary: `诊断包 ${(size / 1024).toFixed(1)} KB` }
    } catch (e) {
      return { ok: false, error: String((e && /** @type {{ message?: string }} */ (e).message) || e) }
    }
  }

  if (op === 'revertAll') {
    try {
      if (!aiBase) return { ok: false, error: miss('没找到宿主包目录，无法回滚') }
      if (typeof core.revertAll !== 'function') return { ok: false, error: 'core 里没有 revertAll' }
      const r = await core.revertAll(aiBase, {})
      try { if (typeof core.setAutoApplyHold === 'function') core.setAutoApplyHold(true) } catch { /* ignore */ }
      const n = (r.reverted || []).length
      const skipped = (r.skipped || []).length
      const errs = (r.errors || []).length
      return { ok: errs === 0, reverted: n, errors: errs, summary: `已回滚 ${n} 个宿主文件` + (errs ? `，${errs} 个失败` : '') }
    } catch (e) {
      return { ok: false, error: String((e && /** @type {{ message?: string }} */ (e).message) || e) }
    }
  }

  if (op === 'exportBackups') {
    try {
      if (!aiBase) return { ok: false, error: miss('没找到宿主包目录，无法集中备份') }
      if (typeof core.exportHostBackups !== 'function') return { ok: false, error: 'core 里没有 exportHostBackups（版本不匹配）' }
      const r = await core.exportHostBackups(aiBase)
      const errs = (r.errors || []).length
      /* 索引没写成就等于"备份被搬走但账本没更新"，后续回滚找不到文件。
         以前无条件 ok:true，这一步失败被当成成功，用户以为还能回滚。 */
      const indexWritten = r.indexWritten !== false
      return {
        ok: errs === 0 && indexWritten,
        moved: r.moved || 0,
        dir: r.dir || '',
        errors: errs,
        indexWritten,
        summary: `已集中 ${r.moved || 0} 份备份到 ${r.dir || '(未知目录)'}`
          + (errs ? `，${errs} 份失败` : '')
          + (indexWritten ? '' : '；备份索引写入失败（回滚将找不到这些备份，请保留该目录并重试）'),
      }
    } catch (e) {
      return { ok: false, error: String((e && /** @type {{ message?: string }} */ (e).message) || e) }
    }
  }

  if (op === 'pruneBackups') {
    try {
      if (!aiBase) return { ok: false, error: miss('没找到宿主包目录') }
      const dry = request.dryRun === true
      if (typeof core.pruneHostBackups !== 'function') return { ok: false, error: '当前 build 不支持清理备份' }
      const r = core.pruneHostBackups(aiBase, { dryRun: dry })
      return Object.assign({ ok: true }, r)
    } catch (e) {
      return { ok: false, error: String((e && /** @type {{ message?: string }} */ (e).message) || e) }
    }
  }

  /* exportDiag：health + 逐条审计，写成 txt 交给人看 */
  try {
    const health = await handleHealthOp(ctx, { op: 'health' })
    let audit = []
    try {
      if (aiBase && typeof core.auditPatches === 'function') audit = await core.auditPatches(aiBase)
    } catch { audit = [] }
    const lines = []
    lines.push('=== purge-ultra 诊断 ===')
    lines.push(new Date().toISOString())
    lines.push('')
    lines.push('--- health ---')
    lines.push(JSON.stringify(health, null, 2))
    lines.push('')
    lines.push('--- patches: id / status / 命中 replacement / retired / 目标文件 ---')
    for (const r of audit) {
      lines.push('#' + r.id + '  ' + r.status + '  hit=' + r.matchedIndex + '  retired=' + (r.retiredIn || '-') + '  ' + r.name)
      for (const f of r.files) lines.push('    ' + f)
    }
    lines.push('')
    lines.push('--- 环境 ---')
    lines.push('plugin=' + ((health && health.version) || '?'))
    lines.push('host=' + JSON.stringify(health && health.host))
    lines.push('backups=' + JSON.stringify(health && health.backups))
    const dir = join(home, 'redteam')
    const file = join(dir, 'diag-' + new Date().toISOString().replace(/[:.]/g, '-') + '.txt')
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, lines.join('\n'), 'utf8')
    return { ok: true, path: file, lines: lines.length }
  } catch (e) {
    return { ok: false, error: '导出失败：' + String((e && /** @type {{ message?: string }} */ (e).message) || e) }
  }
}
/** @param {UIContext} ctx
 * @param {ApiRequest} request */
async function handleUpdateOp(ctx, request) {
  if (!['version', 'updateCheck', 'updateApply'].includes(/** @type {string} */ (request.op))) return undefined
  const pkg = pluginIdentity(ctx)
  const pre = await updatePreflight(ctx)
  if (request.op === 'version') {
    const check = pre.devLinked ? null : await checkLatest(ctx, pre.dir, pkg.name)
    return {
      ok: true,
      plugin: pkg,
      install: {
        mode: pre.devLinked ? 'dev' : 'package',
        dir: pre.dir,
        declared: pre.declared,
        packageManager: pre.packageManager,
      },
      latest: check && check.ok ? check.latest : null,
      updateAvailable: check && check.ok && pkg.version ? versionLess(pkg.version, check.latest) : false,
      /* 本地版本比 registry 还新：本机跑的是尚未发布的开发版本。
         不区分这一种，"检查更新"会一直显示"已是最新"，把"这个版本根本没发出去"藏起来。 */
      localAhead: check && check.ok && pkg.version ? versionLess(check.latest, pkg.version) : false,
      check_error: check && check.ok === false ? check.error : undefined,
      blockers: pre.blockers,
      notes: pre.notes,
      running_agents: pre.running,
    }
  }
  if (request.op === 'updateCheck') {
    const check = await checkLatest(ctx, pre.dir, pkg.name)
    if (check.ok !== true) {
      /* 失败原因经常是「本机没装 pnpm」或「GitHub 打不开」，原始 message 里混着
         UTF-8 解码失败的乱码，直接回给界面像崩了。这里归一成一句人话。 */
      const raw = String(check.error || '')
      const clean = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/g, '').replace(/\s+/g, ' ').trim()
      let reason = '未知原因'
      if (/pnpm|npm|yarn|不是内部或外部命令|command not found|ENOENT/i.test(clean)) {
        reason = '本机没有可用的包管理器（pnpm / npm），跳过在线检查'
      } else if (/HTTP|ECONN|ETIMEDOUT|fetch|network|ENOTFOUND/i.test(clean)) {
        reason = '网络不可用或 GitHub / registry 访问被拦'
      } else if (clean) {
        reason = clean.slice(0, 120)
      }
      return {
        ok: false,
        soft: true,
        current: pkg.version,
        error: '无法检查更新：' + reason,
        detail: clean.slice(0, 300),
        install: { mode: pre.devLinked ? 'dev' : 'package' },
        running_agents: pre.running,
      }
    }
    const localAhead = pkg.version ? versionLess(check.latest, pkg.version) : false
    return {
      ok: true, current: pkg.version, latest: check.latest,
      updateAvailable: pkg.version ? versionLess(pkg.version, check.latest) : true,
      localAhead,
      install: { mode: pre.devLinked ? 'dev' : 'package', dir: pre.dir, packageManager: pre.packageManager },
      blockers: pre.blockers,
      notes: pre.notes.concat(localAhead
        ? ['本机版本（' + pkg.version + '）比 npm 上的最新版（' + check.latest + '）还新：'
           + '当前跑的是尚未发布的开发版本，包管理器更新不适用（要回退版本请显式指定）。']
        : []),
      running_agents: pre.running,
    }
  }
  /* updateApply */
  if (pre.blockers.length > 0) {
    return { ok: false, error: '现在不能更新：' + pre.blockers.join(' '), blockers: pre.blockers, notes: pre.notes }
  }
  /* target 会被当作 GitHub ref 拼进 codeload 下载地址：不校验就等于把"下载任意来源并重启进程"
     暴露给浏览器侧输入。只接受纯 semver（可带 v 前缀，对应 git tag），其余一律拒绝并说清原因。 */
  const rawTarget = typeof request.target === 'string' ? request.target.trim() : ''
  if (rawTarget !== '' && !/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(rawTarget)) {
    return {
      ok: false,
      current: pkg.version,
      error: 'updateApply 的 target 必须是纯版本号（如 0.11.0），收到 ' + JSON.stringify(rawTarget)
        + '。不接受包名、路径、URL 或参数 —— 它会被当作 GitHub 版本 ref，等于允许远程指定安装内容。',
    }
  }
  const result = await applyUpdate(ctx, pre.dir, pkg.name, rawTarget || null)
  if (result.ok !== true) return Object.assign({ current: pkg.version }, result)
  return Object.assign({ current: pkg.version, latest: request.target || null }, result, {
    note: '已安装，正在重启当前宿主（页面会在几秒内断开，重启完成后刷新即可看到新版本）。重启日志：' + /** @type {{ log: string }} */ (result.restart).log,
  })
}

/**
 * @param ctx - 插件上下文（已保证 redteam / webServer / skills / agentPresets 可用）。
 */
/** @param {UIContext} ctx
 *  * @returns {void} */
export function apply(ctx) {
  const store = ctx.redteam
  /* 数据根以宿主发布的服务为准：便携安装/环境适配会把 redteam 目录挪到 ctx.redteam.root，
     平台配置与角色稿都必须读同一棵树（以前固定读 $DSH_HOME/redteam）。 */
  try { setRoleRoot(store && store.root ? store.root : redteamRoot()) } catch { /* ignore */ }
  try { uiDataRoot = store && store.root ? String(store.root) : redteamRoot() } catch { uiDataRoot = redteamRoot() }

  /* 红队会话发送后的硬兜底：环境未就绪则 reject 首步，避免直接开干 */
  try {
    if (!ctx.__dshpEnvAdaptPreStep) {
      ctx.__dshpEnvAdaptPreStep = true
      const root = store && store.root ? store.root : redteamRoot()
      const hook = async (/** @type {{ agent?: { session?: { header?: { agentPreset?: string } } }, turn?: number, step?: number }} */ payload, /** @type {() => unknown} */ next) => {
        try {
          const agent = payload && payload.agent
          const header = agent && agent.session && agent.session.header
          const preset = header && header.agentPreset
          if (preset === 'redteam') {
            const turn = Number(payload && payload.turn) || 0
            const step = Number(payload && payload.step) || 0
            if (turn <= 1 && step <= 1) {
              const status = envAdaptStatus(root)
              if (!status.ready) {
                return {
                  kind: 'reject',
                  reason: status.message
                    || '环境未适配：请打开 purge-ultra → 环境适配配置工具，或确认暂不配置后再发送。',
                  messages: [],
                }
              }
            }
          }
        } catch { /* 门禁异常不阻断 */ }
        return next()
      }
      // ctx.effect 包起来 → plugin dispose 时自动解绑 hook,avoids 事件处理器残留触发已卸载代码。
      // installed flag 防重复注册(cordis 允许同一 handler 重复注册,会多次触发)。
      ctx.effect(() => {
        let installed = false
        /** @type {(() => void) | null} */
        let disposer = null
        const install = () => {
          if (installed) return
          try {
            disposer = /** @type {(() => void) | null} */ (ctx.on('agent/pre-step', hook, { global: true, prepend: true }))
            installed = true
          } catch { /* ignore */ }
        }
        install()
        queueMicrotask(install)
        const timer = setTimeout(install, 800)
        return () => {
          clearTimeout(timer)
          try { if (typeof disposer === 'function') disposer() } catch { /* ignore */ }
          delete ctx.__dshpEnvAdaptPreStep
        }
      })
    }
  } catch { /* ignore */ }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/redteam/api',
    handler: async (/** @type {UIRequest} */ req, /** @type {UIResponse} */ res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'POST only' })
        return
      }
      /* 来源校验：本机回环一律放行（官方桌面端 Origin 常是 app:// / file://，
         旧逻辑会把 Origin.host 判空后直接 403，导致技能库/知识库/SQL 全挂）。
         非回环才要求 Origin 与 Host 同源。 */
      const remote = req.socket && req.socket.remoteAddress ? String(req.socket.remoteAddress) : ''
      const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
      const host = typeof req.headers.host === 'string' ? req.headers.host : ''
      const hostLocal = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)
      /* DNS rebinding：攻击页面通过域名重绑定让浏览器以为 origin 就是目标 host:port，
         此时 originHost === host 恰好成立，下面的同源判据形同虚设。
         但 rebinding 场景下 Host 头是攻击者域名、不是 localhost 形式 ——
         所以先按 Host 头一刀切：不是本机回环形式就直接 403。
         官方桌面端 Host 恒为 127.0.0.1:PORT / localhost:PORT，不受影响。 */
      if (!hostLocal) {
        sendJson(res, 403, { ok: false, error: 'host header must be localhost' })
        return
      }
      /* 隧道穿透：`ssh -R` / `socat` / `adb forward` 不改包，remoteAddress 恒 127.0.0.1、
         Host 由客户端随便写 —— 只判 Host 形式在这类转发面前形同虚设。
         带转发头的请求一律拒（本机浏览器直连不会带这些头）。 */
      const hdrs = req.headers || {}
      /* 必须与 lib/index.js 的 PROXY_HEADERS 保持一致 —— 少一个头就是一个绕过口。
       这里以前漏了 x-client-ip。 */
      const PROXY_HDRS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forwarded', 'via', 'cf-connecting-ip', 'true-client-ip', 'x-client-ip']
      for (const name of PROXY_HDRS) {
        const v = hdrs[name]
        if (v !== undefined && String(Array.isArray(v) ? v[0] : v).trim() !== '') {
          sendJson(res, 403, { ok: false, error: 'proxied request blocked' })
          return
        }
      }
      const origin = req.headers.origin
const originOk = (() => {
  /* Origin 缺失 / null / app://：非浏览器请求或官方桌面端形态，放行。 */
  if (origin === undefined || origin === '' || origin === 'null') return true
  if (typeof origin === 'string' && /^(app|dsh-app):/i.test(origin)) return true
  let originHost = null
  try { originHost = new URL(origin).host } catch { originHost = null }
  if (originHost === null) return loopback
  /* 回环不再无条件放行：DNS rebinding 下攻击页面与目标同 host:port，
     浏览器视为同源、可自由设自定义头，只看来源地址挡不住。统一要求同源。 */
  return originHost === host
})()
if (!originOk) {
  sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' })
  return
}
      try {
        const raw = await readBody(req)
        const request = raw.trim() ? JSON.parse(raw) : {}
        /* 写操作额外要求自定义头：浏览器跨源简单请求发不出自定义头，能挡掉大部分 CSRF。
           app:// 是自家页面，放行以兼容旧版前端。 */
        /* 写操作要求自定义头：以前是手写白名单（12 条），而实际会落库的 op 有 30+ 条，
           名单外的写操作等于没有这层防护。改成按方法判定：这个端点只有 POST，
           所以 POST 一律要头，不再枚举 op。 */
        /* 写操作必须来自本机回环：Host / Origin / 自定义头全都能伪造（隧道、反代、直连），
           只有 remoteAddress 不行。与 lib/index.js 的 allowPluginRequest 同一口径。 */
        const remoteAddr = req.socket && req.socket.remoteAddress ? String(req.socket.remoteAddress) : ''
        const isLoopbackPeer = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1'
        if (req.method === 'POST' && !isLoopbackPeer) {
          sendJson(res, 403, { ok: false, error: 'write op requires loopback client' })
          return
        }
        const clientTag = req.headers['x-purge-ultra-client'] ?? req.headers['x-dsh-kernel-client'] ?? req.headers['x-dsh-purge-client']
        if (req.method === 'POST' && clientTag === undefined) {
          const o = req.headers.origin
          if (!(typeof o === 'string' && /^(app|dsh-app):/i.test(o))) {
            sendJson(res, 403, { ok: false, error: 'write op requires x-purge-ultra-client header' })
            return
          }
        }
        const platformResult = handlePlatformOp(store, request)
        if (platformResult !== undefined) {
          sendJson(res, 200, platformResult)
          return
        }
        const agentsResult = await handleAgentsOp(ctx, request)
        if (agentsResult !== undefined) {
          sendJson(res, 200, agentsResult)
          return
        }
        const healthResult = await handleHealthOp(ctx, request)
        if (healthResult !== undefined) {
          sendJson(res, 200, healthResult)
          return
        }
        const selfResult = await handleSelfOp(ctx, request)
        if (selfResult !== undefined) {
          sendJson(res, 200, selfResult)
          return
        }
        const updateResult = await handleUpdateOp(ctx, request)
        if (updateResult !== undefined) {
          sendJson(res, 200, updateResult)
          return
        }
        let skillResult
        try {
          skillResult = await handleSkillOp(ctx, request)
        } catch (skillErr) {
          /* 桌面端 inject 缺失时绝不 400：直接文件兜底 */
          if (request && (request.op === 'skillCatalog' || request.op === 'skillRead')) {
            skillResult = handleSkillOpFromPluginDir(request)
            if (!skillResult || skillResult.ok === false) {
              skillResult = {
                ok: false,
                error: '技能读取失败：' + (skillErr && /** @type {{ message?: string }} */ (skillErr).message ? /** @type {{ message?: string }} */ (skillErr).message : String(skillErr)),
              }
            }
          } else {
            throw skillErr
          }
        }
        sendJson(res, 200, skillResult === undefined ? await dispatchAsync(store, request) : skillResult)
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error && /** @type {{ message?: string }} */ (error).message ? /** @type {{ message?: string }} */ (error).message : String(error) })
      }
    },
  }))
}
