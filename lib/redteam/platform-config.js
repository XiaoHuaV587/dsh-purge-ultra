/**
 * 红队平台适配配置（插件内，无 .ps1）
 *
 * 落盘：`$DSH_HOME/redteam/config.json`
 * 用途：
 *   · Windows / 非 Kali 机器上，由用户填写工具绝对路径或搜索目录；
 *   · preflight / 技能可用性 / nuclei 模板目录 统一走这里；
 *   · 不往官方 `$DSH_HOME/skills` 写任何东西。
 *
 * 借鉴 Z3r0：系统配置集中、可在 UI 里改（FOFA / 路径类），而不是只靠 shell 引导。
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { homedir, platform as osPlatform } from 'node:os'
import { delimiter, isAbsolute, join, resolve, sep } from 'node:path'
import { stripProxyCreds } from "../executor.js";

/** @typedef {{ id: string, label: string, names: string[], rejectPython?: boolean, adapt?: RegExp[] }} ToolDefinition */
/** @typedef {{ version: number, platform: 'auto' | 'windows' | 'linux', toolkitDir: string, nucleiTemplatesDir: string, binDirs: string[], tools: Record<string, unknown>, env: Record<string, unknown>, notes: string, envAdaptSkip: boolean, envAdaptConfigured: boolean, updated_at: string | null, path?: string, exists?: boolean, error?: string }} PlatformConfig */
/** @typedef {Partial<Pick<PlatformConfig, 'platform' | 'toolkitDir' | 'nucleiTemplatesDir' | 'binDirs' | 'tools' | 'env' | 'notes' | 'envAdaptSkip' | 'envAdaptConfigured'>>} PlatformConfigPatch */
/** @typedef {{ root?: string, config?: PlatformConfig, env?: NodeJS.ProcessEnv }} ResolveToolOptions */
/** @typedef {{ rejectPython?: boolean, adapt?: RegExp[] }} FindOptions */
/** @typedef {{ maxDepth?: number, maxFiles?: number }} ScanOptions */
/** @typedef {{ id: string, path: string, name: string }} ScanHit */

/** 配置文件路径。 */
/** @param {string | undefined} root */
export function configPathOf(root) {
  return join(root || redteamRoot(), 'config.json')
}

export function redteamRoot() {
  /* 自定义数据根优先：环境适配/便携安装会把整个 redteam 目录挪走，
     以前只认 $DSH_HOME/redteam，REDTEAM_HOME 下写的配置与角色稿一律读不到。 */
  const override = String(process.env.REDTEAM_HOME || '').trim()
  if (override) return resolve(override)
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'redteam')
}

/** 默认工具箱目录。 */
/** @param {string | undefined} root */
export function defaultToolkitDir(root) {
  return join(root || redteamRoot(), 'toolkit')
}

/**
 * 内置工具清单：id → 可能的可执行名（含 Windows .exe）。
 * 用户可在 config.tools[id] 填绝对路径覆盖；也可在 binDirs 里放整包工具目录。
 */
/** @type {ToolDefinition[]} */
export const TOOL_CATALOG = [
  { id: 'nmap', label: 'Nmap', names: ['nmap.exe', 'nmap'] },
  { id: 'nuclei', label: 'Nuclei', names: ['nuclei.exe', 'nuclei'] },
  { id: 'masscan', label: 'Masscan', names: ['masscan.exe', 'masscan'] },
  { id: 'fscan', label: 'fscan', names: ['fscan.exe', 'fscan'] },
  { id: 'gogo', label: 'gogo', names: ['gogo.exe', 'gogo'] },
  { id: 'suo5', label: 'suo5', names: ['suo5.exe', 'suo5-windows-amd64.exe', 'suo5-linux-amd64', 'suo5'] },
  { id: 'frpc', label: 'frp 客户端', names: ['frpc.exe', 'frpc'] },
  { id: 'frps', label: 'frp 服务端', names: ['frps.exe', 'frps'] },
  { id: 'chisel', label: 'chisel', names: ['chisel.exe', 'chisel'] },
  { id: 'ffuf', label: 'ffuf', names: ['ffuf.exe', 'ffuf'] },
  /* names 是候选文件名，不是某台机器的绝对路径。adapt 是发行版常见别名，目录里碰见才用。 */
  { id: 'httpx', label: 'httpx', names: ['httpx-toolkit', 'pd-httpx', 'httpx.exe', 'httpx'], rejectPython: true, adapt: [/^httpx-toolkit$/, /^pd-httpx$/, /^httpx$/] },
  { id: 'dnsx', label: 'dnsx', names: ['dnsx.exe', 'dnsx'] },
  { id: 'subfinder', label: 'subfinder', names: ['subfinder.exe', 'subfinder'] },
  { id: 'ksubdomain', label: 'ksubdomain', names: ['ksubdomain.exe', 'ksubdomain'] },
  { id: 'impacket', label: 'impacket（目录或入口）', names: ['impacket-secretsdump', 'impacket-secretsdump.exe', 'secretsdump.py', 'impacket'], adapt: [/^impacket-secretsdump$/, /^secretsdump\.py$/] },
]

/** @returns {PlatformConfig} */
const EMPTY = () => ({
  version: 1,
  /* auto | windows | linux —— auto 跟 Node process.platform */
  platform: 'auto',
  toolkitDir: '',
  nucleiTemplatesDir: '',
  /* 额外搜索目录：用户自己的 Kali 工具包 / 绿色版工具夹 */
  binDirs: [],
  /* id → 绝对路径；空字符串表示未指定 */
  tools: Object.fromEntries(TOOL_CATALOG.map((t) => [t.id, ''])),
  env: {
    FOFA_KEY: '',
    REDTEAM_VPS_HOST: '',
    REDTEAM_VPS_KEY: '',
  },
  notes: '',
  /* 用户确认「暂不配置工具」后允许正常对话 */
  envAdaptSkip: false,
  /* 用户在环境适配里保存/文件夹分配过一次 */
  envAdaptConfigured: false,
  updated_at: null,
})

/** @param {Pick<PlatformConfig, 'platform'> | null | undefined} cfg */
function isWinLike(cfg) {
  const p = (cfg && cfg.platform) || 'auto'
  if (p === 'windows') return true
  if (p === 'linux') return false
  return osPlatform() === 'win32'
}

/** @param {string | undefined} root
 * @returns {PlatformConfig} */
export function loadPlatformConfig(root) {
  const base = EMPTY()
  const file = configPathOf(root)
  if (!existsSync(file)) return Object.assign({}, base, { path: file, exists: false })
  try {
    /* Windows 记事本/PowerShell 存的 config.json 常带 UTF-8 BOM，JSON.parse 会直接抛，
       整个文件被当成"空配置"，下一次保存就把用户填的工具路径永久覆盖掉。 */
    const text = String(readFileSync(file, 'utf8')).replace(/^\uFEFF/, '')
    const raw = /** @type {Record<string, unknown>} */ (JSON.parse(text))
    const tools = Object.assign({}, base.tools, raw.tools && typeof raw.tools === 'object' ? raw.tools : {})
    const env = Object.assign({}, base.env, raw.env && typeof raw.env === 'object' ? raw.env : {})
    const binDirs = Array.isArray(raw.binDirs)
      ? raw.binDirs.map((/** @type {unknown} */ x) => String(x || '').trim()).filter(Boolean)
      : []
    return {
      version: Number(raw.version) || 1,
      platform: ['auto', 'windows', 'linux'].includes(/** @type {string} */ (raw.platform)) ? /** @type {PlatformConfig['platform']} */ (raw.platform) : 'auto',
      toolkitDir: typeof raw.toolkitDir === 'string' ? raw.toolkitDir.trim() : '',
      nucleiTemplatesDir: typeof raw.nucleiTemplatesDir === 'string' ? raw.nucleiTemplatesDir.trim() : '',
      binDirs,
      tools,
      env,
      notes: typeof raw.notes === 'string' ? raw.notes : '',
      envAdaptSkip: !!raw.envAdaptSkip,
      envAdaptConfigured: !!raw.envAdaptConfigured,
      updated_at: /** @type {string | null} */ (raw.updated_at || null),
      path: file,
      exists: true,
    }
  } catch (error) {
    return Object.assign({}, base, {
      path: file,
      exists: true,
      error: error && /** @type {{ message?: string }} */ (error).message ? /** @type {{ message?: string }} */ (error).message : String(error),
    })
  }
}

/** @param {PlatformConfigPatch} patch
 * @param {string | undefined} root
 * @returns {PlatformConfig} */
export function savePlatformConfig(patch, root) {
  const dir = root || redteamRoot()
  mkdirSync(dir, { recursive: true })
  const prev = loadPlatformConfig(dir)
  const next = {
    version: 1,
    platform: ['auto', 'windows', 'linux'].includes(/** @type {string} */ (patch.platform)) ? /** @type {PlatformConfig['platform']} */ (patch.platform) : (prev.platform || 'auto'),
    toolkitDir: typeof patch.toolkitDir === 'string' ? patch.toolkitDir.trim() : (prev.toolkitDir || ''),
    nucleiTemplatesDir: typeof patch.nucleiTemplatesDir === 'string'
      ? patch.nucleiTemplatesDir.trim()
      : (prev.nucleiTemplatesDir || ''),
    binDirs: Array.isArray(patch.binDirs)
      ? patch.binDirs.map((/** @type {unknown} */ x) => String(x || '').trim()).filter(Boolean)
      : (prev.binDirs || []),
    tools: Object.assign({}, prev.tools || {}, patch.tools && typeof patch.tools === 'object' ? patch.tools : {}),
    env: Object.assign({}, prev.env || {}, patch.env && typeof patch.env === 'object' ? patch.env : {}),
    notes: typeof patch.notes === 'string' ? patch.notes : (prev.notes || ''),
    envAdaptSkip: patch.envAdaptSkip !== undefined ? !!patch.envAdaptSkip : !!prev.envAdaptSkip,
    envAdaptConfigured: patch.envAdaptConfigured !== undefined
      ? !!patch.envAdaptConfigured
      : !!prev.envAdaptConfigured,
    updated_at: new Date().toISOString(),
  }
  /* 空 tools 键保留 catalog 全量，方便面板编辑 */
  for (const t of TOOL_CATALOG) {
    if (next.tools[t.id] === undefined || next.tools[t.id] === null) next.tools[t.id] = ''
    else next.tools[t.id] = String(next.tools[t.id]).trim()
  }
  const file = configPathOf(dir)
  // 原子写：tmp + rename，写中断不会让 settings 半截。
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  /* 第 4 轮 P2：write 以前在 try 外，写失败时半截 tmp 残留。写和 rename 放进同一个 try。 */
  try {
    writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
    renameSync(tmp, file)
  } catch (e) {
    try { unlinkSync(tmp) } catch { /* 本来就没写出来 */ }
    throw e
  }
  return loadPlatformConfig(dir)
}

/** 生效的工具箱根。 */
/** @param {PlatformConfig | null | undefined} cfg
 * @param {string | undefined} root */
export function toolkitDirOf(cfg, root) {
  const c = cfg || loadPlatformConfig(root)
  if (c.toolkitDir) return resolve(c.toolkitDir)
  return defaultToolkitDir(root)
}

/** 生效的 nuclei 模板目录（可空）。 */
/** @param {PlatformConfig | null | undefined} cfg
 * @param {string | undefined} root */
export function nucleiTemplatesDirOf(cfg, root) {
  const c = cfg || loadPlatformConfig(root)
  if (c.nucleiTemplatesDir && existsSync(c.nucleiTemplatesDir)) return resolve(c.nucleiTemplatesDir)
  return null
}

/**
 * 在目录里找可执行名（浅扫一层 + 常见子目录 bin/）。
 */
/** @param {string} file */
function looksLikePythonCli(file) {
  let fd
  try {
    const buf = Buffer.alloc(96)
    fd = openSync(file, 'r')
    const n = readSync(fd, buf, 0, buf.length, 0)
    const head = buf.subarray(0, n).toString('utf8')
    return head.startsWith('#!') && /python/i.test(head)
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

/** @param {string} dir
 * @param {string[]} names
 * @param {FindOptions} [options] */
function findInDir(dir, names, options = {}) {
  if (!dir || !existsSync(dir)) return null
  /** @param {string} base */
  const tryOne = (base) => {
    for (const name of names) {
      const p = join(base, name)
      if (existsSync(p)) {
        try {
          const st = statSync(p)
          if (!st.isFile()) continue
          if (options.rejectPython && looksLikePythonCli(p)) continue
          return p
        } catch { /* continue */ }
      }
    }
    return null
  }
  const hit = tryOne(dir) || adaptInDir(dir, options)
  if (hit) return hit
  for (const sub of ['bin', 'Bins', 'tools', 'Tools']) {
    const nested = tryOne(join(dir, sub)) || adaptInDir(join(dir, sub), options)
    if (nested) return nested
  }
  return null
}

/** 精确文件名没有时，用发行版别名在这一层目录里对。对上才算找到。 */
/** @param {string} dir
 * @param {FindOptions} options */
function adaptInDir(dir, options) {
  const patterns = options.adapt
  if (!dir || !Array.isArray(patterns) || patterns.length === 0 || !existsSync(dir)) return null
  let names
  try { names = readdirSync(dir) } catch { return null }
  for (const pattern of patterns) {
    for (const name of names) {
      if (!pattern.test(String(name).toLowerCase())) continue
      const file = join(dir, name)
      try {
        if (!statSync(file).isFile()) continue
        if (options.rejectPython && looksLikePythonCli(file)) continue
        return file
      } catch { /* continue */ }
    }
  }
  return null
}

/** PATH 上的 which（仅同步、不 spawn shell）。 */
/** @param {string[]} names
 * @param {NodeJS.ProcessEnv} [env]
 * @param {FindOptions} [options] */
function findOnPath(names, env = process.env, options = {}) {
  const pathVar = env.PATH || env.Path || ''
  const parts = pathVar.split(delimiter).filter(Boolean)
  for (const part of parts) {
    const hit = findInDir(part, names, options)
    if (hit) return hit
  }
  return null
}

/** dsh 的 PATH 经常比登录 shell 短。Linux 再补发行版和用户目录。 */
/** @param {NodeJS.ProcessEnv} [env] */
function linuxFallbackDirs(env = process.env) {
  const home = env.HOME || homedir()
  const dirs = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/bin', '/snap/bin']
  if (home) {
    dirs.push(
      join(home, 'go', 'bin'),
      join(home, '.local', 'bin'),
      join(home, '.pdtm', 'go', 'bin'),
    )
  }
  return dirs
}

/**
 * 解析单个工具：用户指定路径 → toolkit → binDirs → PATH。
 * @returns `{ id, label, path, source: 'config'|'toolkit'|'binDir'|'path'|'missing', names }`
 */
/** @param {string} id
 * @param {ResolveToolOptions} [options] */
export function resolveTool(id, options = {}) {
  const root = options.root || redteamRoot()
  const cfg = options.config || loadPlatformConfig(root)
  const env = options.env || process.env
  const def = TOOL_CATALOG.find((t) => t.id === id)
  if (!def) {
    return { id, label: id, path: null, source: 'missing', names: [] }
  }
  const toolkit = toolkitDirOf(cfg, root)
  const configured = cfg.tools && typeof cfg.tools[id] === 'string' ? cfg.tools[id].trim() : ''
  if (configured) {
    // 相对路径按 toolkitDir 展开：config 换机器后仍然成立。
    /* ~ 展开 + 必须是文件：以前把目录当"已找到的工具"（fscan 目录也算 found）。 */
    const expanded = configured === '~' || configured.startsWith('~/') || configured.startsWith('~\\')
      ? join(homedir(), configured.slice(1).replace(/^[\\/]/, ''))
      : configured
    const abs = isAbsolute(expanded) ? expanded : join(toolkit, expanded)
    let isFileAbs = false
    try { isFileAbs = statSync(abs).isFile() } catch { isFileAbs = false }
    if (isFileAbs) {
      return { id, label: def.label, path: abs, source: 'config', names: def.names }
    }
    return { id, label: def.label, path: null, source: 'missing', names: def.names, configured: abs, note: 'config 路径不存在：' + abs }
  }
  const findOpts = { rejectPython: !!def.rejectPython, adapt: def.adapt }
  const fromToolkit = findInDir(toolkit, def.names, findOpts)
  if (fromToolkit) return { id, label: def.label, path: fromToolkit, source: 'toolkit', names: def.names }

  for (const rawDir of cfg.binDirs || []) {
    const dir = isAbsolute(rawDir) ? rawDir : join(toolkit, rawDir)
    const hit = findInDir(dir, def.names, findOpts)
    if (hit) return { id, label: def.label, path: hit, source: 'binDir', names: def.names, binDir: dir }
  }

  const fromPath = findOnPath(def.names, env, findOpts)
  if (fromPath) return { id, label: def.label, path: fromPath, source: 'path', names: def.names }

  if (!isWinLike(cfg)) {
    for (const dir of linuxFallbackDirs(env)) {
      const hit = findInDir(dir, def.names, findOpts)
      if (hit) return { id, label: def.label, path: hit, source: 'path', names: def.names }
    }
  }

  return { id, label: def.label, path: null, source: 'missing', names: def.names }
}

/** @param {ResolveToolOptions} [options] */
export function resolveAllTools(options = {}) {
  return TOOL_CATALOG.map((t) => resolveTool(t.id, options))
}

/**
 * 把配置里的 env 合并进 effectiveEnv（进程 / .env 已有的优先，不覆盖）。
 */
/** @param {NodeJS.ProcessEnv | Record<string, string | undefined>} effectiveEnv
 * @param {Pick<PlatformConfig, 'env'> | null | undefined} cfg
 * @returns {Record<string, string | undefined>} */
export function mergeConfigEnv(effectiveEnv, cfg) {
  const out = Object.assign({}, effectiveEnv || {})
  const env = (cfg && cfg.env) || {}
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string') continue
    const val = v.trim()
    if (val === '') continue
    if (out[k] === undefined || out[k] === '') out[k] = val
  }
  return out
}

/**
 * 平台摘要：给面板与 preflight 用。
 */
/** @param {string | undefined} root */
export function platformSummary(root) {
  const cfg = loadPlatformConfig(root)
  const win = isWinLike(cfg)
  const tools = resolveAllTools({ root, config: cfg })
  const found = tools.filter((t) => t.path)
  const missing = tools.filter((t) => !t.path)
  const toolkit = toolkitDirOf(cfg, root)
  const nuclei = nucleiTemplatesDirOf(cfg, root)
    || (existsSync(join(toolkit, 'nuclei-templates')) ? join(toolkit, 'nuclei-templates') : null)
  const adapt = envAdaptStatus(root)
  return {
    ok: true,
    config: cfg,
    runtime: {
      nodePlatform: osPlatform(),
      effective: win ? 'windows' : 'linux',
      windows: win,
      sep,
    },
    toolkitDir: toolkit,
    toolkitExists: existsSync(toolkit),
    nucleiTemplatesDir: nuclei,
    tools: {
      total: tools.length,
      found: found.length,
      missing: missing.length,
      items: tools,
    },
    adapt,
    hint: adapt.kali
      ? '已检测到 Kali。系统包按发行版文件名认：impacket-secretsdump、httpx-toolkit（不把 Python 的 /usr/bin/httpx 当成扫描器）。fscan、gogo、suo5、frp、chisel、dnsx、subfinder、ksubdomain 不是 Kali 自带命令，没放进 /usr/bin 或 ~/go/bin 就会显示未找到。'
      : (win
        ? '当前按 Windows 适配：建议在 Kali 虚拟机里跑，或在本页填工具路径/整包文件夹自动分配。出网代理看下方「出网状态」。'
        : '当前按 Linux 适配：可用 setup.sh 装工具箱，也可在本页手填或整包文件夹自动分配。出网代理看下方「出网状态」。'),
    egress: {
      /* 面板会原样显示这几个值；`http://user:pass@proxy` 里的密码会跟着上屏。
         只改展示（剥掉 userinfo），不影响任何连接判断。 */
      http_proxy: stripProxyCreds(process.env.HTTP_PROXY || process.env.http_proxy || ''),
      https_proxy: stripProxyCreds(process.env.HTTPS_PROXY || process.env.https_proxy || ''),
      all_proxy: stripProxyCreds(process.env.ALL_PROXY || process.env.all_proxy || ''),
      no_proxy: process.env.NO_PROXY || process.env.no_proxy || '',
      note: '只读进程环境；改系统/终端代理后需重启宿主。命令级代理请用技能 cn-proxy-pool，不改本机网络配置。',
    },
  }
}

/** 探测本机是否 Kali / 同系演练发行版。 */
export function detectKali() {
  if (osPlatform() !== 'linux') {
    return { kali: false, source: null, detail: '非 Linux 宿主' }
  }
  try {
    const text = readFileSync('/etc/os-release', 'utf8')
    if (/ID\s*=\s*"?kali"?/i.test(text) || /ID_LIKE\s*=[^\n]*kali/i.test(text) || /NAME\s*=\s*".*Kali/i.test(text)) {
      return { kali: true, source: 'os-release', detail: 'os-release 标明 Kali' }
    }
  } catch { /* ignore */ }
  const markers = [
    '/usr/share/kali-menu',
    '/etc/apt/sources.list.d/kali.list',
    '/usr/share/kali-defaults',
  ]
  for (const p of markers) {
    if (existsSync(p)) return { kali: true, source: 'paths', detail: p }
  }
  return { kali: false, source: null, detail: null }
}

/** @type {Map<string, string[]>} */
const NAME_TO_IDS = (() => {
  const map = new Map()
  for (const t of TOOL_CATALOG) {
    for (const name of t.names) {
      const key = String(name).toLowerCase()
      if (!map.has(key)) map.set(key, [])
      map.get(key).push(t.id)
    }
  }
  return map
})()

/**
 * 在文件夹内递归扫工具名（限深度），返回 id → 绝对路径。
 */
/** @param {string} dir
 * @param {ScanOptions} [options]
 * @returns {{ ok: false, error: string, assigned: Record<string, string>, hits: ScanHit[] } | { ok: true, dir: string, scanned: number, assigned: Record<string, string>, hits: ScanHit[], nucleiTemplatesDir: string, assignedCount: number }} */
export function scanFolderForTools(dir, options = {}) {
  const maxDepth = Math.min(Math.max(Number(options.maxDepth) || 4, 1), 6)
  const maxFiles = Math.min(Math.max(Number(options.maxFiles) || 8000, 100), 20000)
  /* 空参数 resolve('') === process.cwd()，等于悄悄去扫插件自己的工作目录，
     下面 "目录不存在" 的守卫永远走不到。空/非字符串先拒。 */
  const rawDir = typeof dir === 'string' ? dir.trim() : ''
  const root = rawDir ? resolve(rawDir) : ''
  /** @type {Record<string, string>} */
  const assigned = {}
  /** @type {ScanHit[]} */
  const hits = []
  if (!root) {
    return { ok: false, error: '未指定工具目录', assigned, hits }
  }
  if (!existsSync(root)) {
    return { ok: false, error: '目录不存在：' + root, assigned, hits }
  }
  let st
  try { st = statSync(root) } catch {
    return { ok: false, error: '无法读取目录：' + root, assigned, hits }
  }
  if (!st.isDirectory()) {
    return { ok: false, error: '不是文件夹：' + root, assigned, hits }
  }

  let scanned = 0
  /** @type {Record<string, number>} */
  const ranks = {}
  /** @param {string} base
   * @param {number} depth */
  const walk = (base, depth) => {
    if (scanned >= maxFiles || depth > maxDepth) return
    let entries
    try { entries = readdirSync(base, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (scanned >= maxFiles) break
      const name = ent.name
      if (!name || name === '.' || name === '..') continue
      if (name.startsWith('.') || name === 'node_modules' || name === '.git') continue
      const full = join(base, name)
      let isDir = false
      let isFile = false
      try {
        if (typeof ent.isDirectory === 'function') {
          isDir = ent.isDirectory()
          isFile = ent.isFile()
        } else {
          const s = statSync(full)
          isDir = s.isDirectory()
          isFile = s.isFile()
        }
      } catch { continue }
      if (isDir) {
        walk(full, depth + 1)
        continue
      }
      if (!isFile) continue
      scanned += 1
      const key = name.toLowerCase()
      const ids = NAME_TO_IDS.get(key)
      if (!ids) continue
      for (const id of ids) {
        const def = TOOL_CATALOG.find((t) => t.id === id)
        if (def && def.rejectPython && looksLikePythonCli(full)) continue
        const rank = def ? def.names.findIndex((n) => n.toLowerCase() === key) : 99
        const prevRank = ranks[id] === undefined ? 99 : ranks[id]
        if (assigned[id] && rank >= prevRank) continue
        ranks[id] = rank < 0 ? 99 : rank
        assigned[id] = full
        hits.push({ id, path: full, name })
      }
    }
  }
  walk(root, 0)

  /* nuclei-templates 目录顺带认一下 */
  let nucleiTemplatesDir = ''
  const tryNuclei = [
    join(root, 'nuclei-templates'),
    join(root, 'nuclei', 'templates'),
  ]
  for (const p of tryNuclei) {
    if (existsSync(p)) {
      try {
        if (statSync(p).isDirectory()) { nucleiTemplatesDir = p; break }
      } catch { /* ignore */ }
    }
  }

  return {
    ok: true,
    dir: root,
    scanned,
    assigned,
    hits,
    nucleiTemplatesDir,
    assignedCount: Object.keys(assigned).length,
  }
}

/**
 * 把整包工具文件夹写入 config：toolkitDir + 匹配到的 tools 路径。
 */
/** @param {string} dir
 * @param {string | undefined} root */
export function assignToolkitFolder(dir, root) {
  const scan = scanFolderForTools(dir)
  if (!scan.ok) return Object.assign({ ok: false }, scan)
  const prev = loadPlatformConfig(root)
  const tools = Object.assign({}, prev.tools || {})
  // 落相对路径：整包工具目录本身就靠 toolkitDir 定位，绝对路径换机器就废。
  /** @param {string} p */
  const portable = (p) => {
    try {
      const abs = resolve(p)
      const base = resolve(scan.dir)
      if (abs === base) return ''
      if (abs.toLowerCase().startsWith(base.toLowerCase() + sep)) {
        /* 第 4 轮 P2：以前写成 /\\\\/g（匹配两个反斜杠），Windows 路径是单反斜杠，永不生效。 */
        return abs.slice(base.length + 1).replace(/\\/g, '/')
      }
    } catch { /* 保持原样 */ }
    return p
  }
  for (const [id, path] of Object.entries(scan.assigned)) {
    const rel = portable(path)
    if (rel) tools[id] = rel
  }
  /** @param {string} a
   * @param {string} b */
  const sameDir = (a, b) => { try { return resolve(a).toLowerCase() === resolve(b).toLowerCase() } catch { return false } }
  // toolkitDir 已经表达了工具根目录，binDirs 里不再重复存它。
  const binDirs = (Array.isArray(prev.binDirs) ? prev.binDirs : []).filter((d) => d && !sameDir(d, scan.dir))
  /** @type {PlatformConfigPatch} */
  const patch = {
    toolkitDir: scan.dir,
    binDirs,
    tools,
    envAdaptConfigured: true,
    envAdaptSkip: false,
  }
  if (scan.nucleiTemplatesDir) patch.nucleiTemplatesDir = scan.nucleiTemplatesDir
  const cfg = savePlatformConfig(patch, root)
  const summary = platformSummary(root)
  return {
    ok: true,
    assigned: scan.assigned,
    assignedCount: scan.assignedCount,
    hits: scan.hits,
    scanned: scan.scanned,
    dir: scan.dir,
    nucleiTemplatesDir: scan.nucleiTemplatesDir || null,
    config: cfg,
    tools: summary.tools,
    adapt: summary.adapt,
  }
}

/**
 * 红队发送前环境门禁状态。
 * Kali → 直接就绪；否则需配置/已分配工具，或用户确认跳过。
 */
/** @param {string | undefined} root */
export function envAdaptStatus(root) {
  const cfg = loadPlatformConfig(root)
  const kaliInfo = detectKali()
  const tools = resolveAllTools({ root, config: cfg })
  const foundItems = tools.filter((t) => t.path)
  const missingItems = tools.filter((t) => !t.path)
  const found = foundItems.length
  const skipped = !!cfg.envAdaptSkip
  /* 只有记下的路径算已配置。单独的 envAdaptConfigured 可能是空的自动初始化。 */
  const savedPaths = !!(cfg.toolkitDir && String(cfg.toolkitDir).trim())
    || (cfg.binDirs && cfg.binDirs.length > 0)
    || TOOL_CATALOG.some((t) => cfg.tools && cfg.tools[t.id] && String(cfg.tools[t.id]).trim())

  let reason = 'need-config'
  let ready = false
  let message = ''

  if (kaliInfo.kali) {
    ready = true
    reason = 'kali'
    message = '已检测到 Kali，默认直接使用本机工具（PATH / 默认查找）。'
  } else if (skipped) {
    ready = true
    reason = 'skipped'
    message = '你已确认暂不配置工具，可正常对话（扫描类技能可能不可用）。'
  } else if (savedPaths) {
    ready = true
    reason = 'configured'
    message = '已保存的工具路径还在，更新插件不会要求重配。当前找到 ' + found + '/' + tools.length + ' 个工具。'
  } else if (found >= 2) {
    ready = true
    reason = 'tools-found'
    message = '本机已能找到 ' + found + ' 个工具，视为可用。'
  } else {
    ready = false
    reason = 'need-config'
    message = '未检测到 Kali，且工具未配置。请打开 purge-ultra → 环境适配，填写路径或选整包文件夹自动分配；也可确认暂不配置后继续对话。'
  }

  return {
    ok: true,
    ready,
    reason,
    message,
    kali: !!kaliInfo.kali,
    kaliSource: kaliInfo.source,
    kaliDetail: kaliInfo.detail,
    skipped,
    configured: savedPaths,
    found,
    missing: missingItems.length,
    total: tools.length,
    foundIds: foundItems.map((t) => t.id),
    missingIds: missingItems.map((t) => t.id),
  }
}

/** @param {string | undefined} root
 * @param {boolean} [skip] */
export function markEnvAdaptSkip(root, skip = true) {
  savePlatformConfig({ envAdaptSkip: !!skip }, root)
  return envAdaptStatus(root)
}

export default {
  TOOL_CATALOG,
  configPathOf,
  redteamRoot,
  loadPlatformConfig,
  savePlatformConfig,
  resolveTool,
  resolveAllTools,
  platformSummary,
  mergeConfigEnv,
  toolkitDirOf,
  nucleiTemplatesDirOf,
  detectKali,
  scanFolderForTools,
  assignToolkitFolder,
  envAdaptStatus,
  markEnvAdaptSkip,
}
