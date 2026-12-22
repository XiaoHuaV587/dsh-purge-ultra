/**
 * 本机命令执行器（不经宿主审批门 / 不受沙箱限制）。
 *
 * 为什么要自己实现一份：宿主的 bash 工具带审批和沙箱，模型拿到目标后只能
 * 「建议你去跑一下」，拿不到真实输出。这里直接 child_process，自己做四件事：
 *
 *   1. 超时（默认 120s，可配，上限 10min）
 *   2. 输出上限（默认 64 KiB，超了截断并标记，不撑爆上下文）
 *   3. 进程树 kill（子进程可能自己再 spawn，只 kill 父进程会留孤儿）
 *   4. PATH 现扫（宿主进程的 PATH 是启动那刻抄的，用户新装的工具它看不见）
 *
 * 不做的事：不解析命令语义、不判断危险性、不改写用户给的命令。
 * 那是调用方（模型）的责任，这里只保证「跑得准、收得住、杀得掉」。
 */
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, statSync, accessSync, constants } from 'node:fs'
import { join } from 'node:path'
import { getToolMetadata, normalizeToolName } from './tool-registry.js'
import { homedir, platform, tmpdir } from 'node:os'

/** 默认输出上限：64 KiB。超了就截断 —— 一次 nmap 全端口能吐几 MB。 */
export const DEFAULT_MAX_OUTPUT = 64 * 1024
/** 超时上下限。 */
export const MIN_TIMEOUT_MS = 1000
export const MAX_TIMEOUT_MS = 10 * 60 * 1000
export const DEFAULT_TIMEOUT_MS = 120 * 1000

const IS_WIN = platform() === 'win32'

/** 宽松解码并丢掉末尾解不出来的残字节（截断点可能落在多字节字符中间）。 */
/** @param {Buffer} buf @param {string} encoding @returns {string} */
function decodeLenient(buf, encoding) {
  let b = buf
  while (b.length) {
    const text = new TextDecoder(encoding).decode(b)
    if (!text.includes('\uFFFD')) return text
    b = b.subarray(0, b.length - 1)
  }
  return ''
}

/**
 * 子进程输出解码。
 *
 * 为什么不能直接 `buf.toString('utf8')`：Windows 上 cmd 内建命令、nmap/fscan 的
 * 中文提示都是 GBK 字节，按 UTF-8 硬解会每个非法字节变一个 U+FFFD，1 KiB 预算
 * 重算成 2–3 KiB（截断形同虚设），内容也全是乱码。
 *
 * 顺序：先 UTF-8 严格解（国际通用的正常情况）→ 失败且 Windows 就按 GBK 解 →
 * 再不行退回宽松 UTF-8。始终保证不产生 \uFFFD 膨胀。
 */
/** @param {Buffer} buf @returns {string} */
function decodeOutput(buf) {
  if (!buf.length) return ''
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch { /* 不是合法 UTF-8，继续 */ }
  if (IS_WIN) {
    /* 部分 Node 构建是 small-icu，不带 GBK 解码表（new TextDecoder('gbk') 会抛）。
       那种环境下宁可乱码也不能把执行器打成异常，所以必须兜住。 */
    try {
      const gbk = decodeLenient(buf, 'gbk')
      if (gbk) return gbk
    } catch { /* 不支持 GBK，继续走宽松 UTF-8 */ }
  }
  return decodeLenient(buf, 'utf-8')
}

/** 解码后的文本可能因转码变宽（GBK 2 字节 → UTF-8 3 字节），按最终字节预算再收紧一次。 */
/** @param {string} text @param {number} maxBytes @returns {string} */
function clampUtf8(text, maxBytes) {
  let s = text
  let bytes = Buffer.byteLength(s)
  if (bytes <= maxBytes) return s
  while (bytes > maxBytes && s.length) {
    s = s.slice(0, Math.max(1, Math.floor(s.length * (maxBytes / bytes))))
    bytes = Buffer.byteLength(s)
  }
  return s
}

/** 常见工具安装位置。宿主启动时的 PATH 不含这些，所以每次现拼。 */
function toolSearchDirs() {
  const home = homedir()
  if (IS_WIN) {
    return [
      'C:\\Tools', 'C:\\tools',
      join(home, 'Tools'), join(home, 'scoop', 'shims'),
      join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Programs'),
    ].filter(Boolean)
  }
  return [
    '/usr/local/bin', '/usr/bin', '/bin', '/opt', '/opt/homebrew/bin',
    join(home, '.local', 'bin'), join(home, 'go', 'bin'), join(home, 'bin'),
  ].filter(Boolean)
}

/**
 * 拼出给子进程用的 PATH：当前 PATH + 常见目录 + 各目录下一级子目录里的 bin。
 * 只在 PATH 里没有该目录时追加，避免重复。
 */
/** @param {string[]} [extra] @returns {string} */
export function buildPath(extra = []) {
  const sep = IS_WIN ? ';' : ':'
  const have = String(process.env.PATH || '').split(sep).filter(Boolean)
  const seen = new Set(have.map((x) => x.toLowerCase()))
  /** @type {string[]} */
  const add = []
  /** @param {string} d */
  const push = (d) => {
    if (!d) return
    const k = d.toLowerCase()
    if (seen.has(k)) return
    seen.add(k)
    add.push(d)
  }
  for (const d of toolSearchDirs()) push(d)
  for (const d of extra) push(d)
  /* /opt/<tool>/bin、~/.local/share/<tool> 这类布局：扫一层子目录 */
  for (const root of ['/opt', join(homedir(), '.local', 'share')]) {
    try {
      for (const name of readdirSync(root)) {
        const bin = join(root, name, 'bin')
        try { if (statSync(bin).isDirectory()) push(bin) } catch { /* 不是目录就算了 */ }
      }
    } catch { /* 根目录不存在 */ }
  }
  return [...have, ...add].join(sep)
}

/** 名字像凭据的环境变量不往下传，除非调用方显式给。 */
/* 覆盖常见凭据命名：TOKEN/SECRET/PASSWORD/PASSWD/API_KEY/ACCESS_KEY/PRIVATE_KEY/
   CREDENTIAL/COOKIE/SESSION，再补 _KEY / _PASS / _PAT / DATABASE_URL / DSN /
   CONNECTION_STRING / .*_URL 里带账密的。
   注意别误杀 DBUS_SESSION_BUS_ADDRESS（它含 SESSION 但不是凭据）。 */
const SENSITIVE_ENV = /(TOKEN|SECRET|PASSWORD|PASSWD|APIKEY|API_KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|COOKIE|SESSION|_KEY|_PASS$|_PASSWD|_PAT$|DATABASE_URL|CONNECTION_STRING|_DSN$|NETRC)/i
const SENSITIVE_ENV_ALLOW = /^(DBUS_SESSION_BUS_ADDRESS|XDG_SESSION_TYPE|XDG_SESSION_ID|SSH_AUTH_SOCK)$/

/** 带替换 PATH 的环境变量对象（剔除疑似凭据的变量）。 */
const PROXY_VARS = /^(https?|all|ftp|no)_proxy$/i

/** 代理 URL 里的 `user:pass@` 去掉，只留 host:port（密码不该传给每条命令，也不该显示在面板上）。 */
/** @param {string|undefined} v @returns {string|undefined} */
export function stripProxyCreds(v) {
  if (typeof v !== "string" || !v.includes("@")) return v
  try {
    const u = new URL(v)
    if (!u.username && !u.password) return v
    u.username = ""
    u.password = ""
    return u.toString().replace(/\/$/, "")
  } catch { return v }
}

/** @param {NodeJS.ProcessEnv} [extra] @returns {NodeJS.ProcessEnv} */
export function execEnv(extra = {}) {
  /** @type {NodeJS.ProcessEnv} */
  const base = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (SENSITIVE_ENV.test(k) && !SENSITIVE_ENV_ALLOW.test(k)) continue
    /* `HTTP_PROXY=http://user:pass@host` 会把代理密码原样传给每一条子进程命令 ——
       redteam_exec 跑 `env` 就能读走，模型被提示注入时这是现成的凭据通道。
       代理本身保留（host:port 还在），只去掉 userinfo。 */
    base[k] = PROXY_VARS.test(k) ? stripProxyCreds(v) : v
  }
  base.PATH = buildPath()
  return { ...base, ...extra }
}

/** 把命令拆成 argv（不走 shell）。失败返回 null，调用方退回 shell 模式。
 *  按平台分支：Windows 下反斜杠是路径分隔符，不能被当成转义符吃掉。 */
/** @param {string} command @param {string} [plat] @returns {string[]|null} */
export function splitArgv(command, plat = platform()) {
  const out = []
  let cur = ''
  let quote = null
  /* Windows 命令行里反斜杠是路径分隔符，不是转义符。以前一律按 POSIX 规则剥反斜杠，
     `node D:\proj\a.mjs` 被吃成 `D:\proja.mjs` —— 可执行文件照样能起来，
     报的却是"找不到模块"，排查方向全错。这里按平台分支。 */
  const win = plat === 'win32'
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i]
    if (quote) {
      if (c === quote) quote = null
      else if (!win && c === '\\' && quote === '"' && i + 1 < command.length) { cur += command[i + 1]; i += 1 }
      else cur += c
      continue
    }
    if (c === '"' || c === "'") { quote = c; continue }
    if (!win && c === '\\' && i + 1 < command.length) { cur += command[i + 1]; i += 1; continue }
    if (/\s/.test(c)) { if (cur) { out.push(cur); cur = '' } continue }
    cur += c
  }
  if (cur) out.push(cur)
  return out.length ? out : null
}

/* 平台差异是这里的核心（P2-②）：
   · POSIX：反斜杠是转义符，算 shell 语法；
   · Windows：反斜杠是路径分隔符，**不能**算 shell 语法 ——
     以前 `C:\Program Files\…` 一律命中 needsShell，被塞进 cmd.exe，
     而 command-builder 用的是 POSIX 单引号（cmd 不认），
     带空格路径、& | % 这类参数会被直接拆坏。
   cmd.exe 的元字符是 & | < > ( ) ^ " %；* ? [ ] 由程序自己处理，不算 shell 语法。
   % 在 cmd 里是环境变量展开，加引号也挡不住 —— 这类命令仍走 shell，由调用方承担。 */
const POSIX_SHELL_CHARS = /[|&;<>()$`\\\n*?[\]{}~]/
const WIN32_SHELL_CHARS = /[|&<>()^"%\n]/

/** @param {unknown} command @param {string} [plat] @returns {boolean} */
export function needsShellForPlatform(command, plat = platform()) {
  const s = String(command == null ? '' : command)
  if (!s) return false
  return (plat === 'win32' ? WIN32_SHELL_CHARS : POSIX_SHELL_CHARS).test(s)
}

/** @param {string} command @returns {boolean} */
function needsShell(command) {
  return needsShellForPlatform(command, platform())
}

/**
 * 跑一条命令。
 *
 * @param {string} command 要执行的命令
 * @param {{timeoutMs?:number, maxOutput?:number, cwd?:string, env?:NodeJS.ProcessEnv, stdin?:string, signal?:AbortSignal,
 *   argv?:string[]}} [opts] argv 存在时直接 spawn，不经 shell（含 Windows 带空格路径）
 * @returns {Promise<{ok:boolean, code:number|null, signal:string|null, stdout:string, stderr:string,
 *   truncated:boolean, timedOut:boolean, cancelled?:boolean, durationMs:number, command:string, error?:string}>}
 */
export function runCommand(command, opts = {}) {
  const cmd = String(command == null ? '' : command)
  /* argv 直传：Opts.argv 存在时**完全不碰 shell**。
     为什么需要：Windows 路径带反斜杠会命中 needsShell，于是被塞进 cmd.exe，
     而 shellQuote 用的是 POSIX 单引号（cmd 不认），带空格路径直接执行失败。
     调用方本来就有 argv（工具路径 + 版本参数），没必要为了走一条命令再拼回字符串。 */
  const argvIn = Array.isArray(opts.argv) && opts.argv.length
    ? opts.argv.map((x) => String(x))
    : null
  /* 注意别用 `||` 兜默认值：`timeoutMs: 0` 是 falsy，会被换成 120 秒的默认值 ——
     调用方想要"最短超时"却得到了最长，能把一轮卡住两分钟。
     只有**没传**（undefined/NaN）才用默认；传了数字就夹到区间里。 */
  /** @param {unknown} v @param {number} min @param {number} max @param {number} dflt @returns {number} */
  const clampNum = (v, min, max, dflt) => {
    if (v === undefined || v === null) return dflt
    const n = Number(v)
    if (!Number.isFinite(n)) return dflt
    return Math.min(Math.max(n, min), max)
  }
  const timeoutMs = clampNum(opts.timeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS)
  const maxOutput = clampNum(opts.maxOutput, 1024, 8 * 1024 * 1024, DEFAULT_MAX_OUTPUT)
  const started = Date.now()

  return new Promise((resolve) => {
    if (opts.signal?.aborted) {
      resolve({ ok: false, code: null, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, cancelled: true, durationMs: 0, command: cmd, error: '任务在启动前已取消' })
      return
    }
    if (!argvIn && !cmd.trim()) {
      resolve({ ok: false, code: null, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, cancelled: false, durationMs: 0, command: cmd, error: '命令为空' })
      return
    }

    /** @type {import('node:child_process').ChildProcessWithoutNullStreams} */
    let child
    let usedShell = false
    try {
      const useShell = !argvIn && needsShell(cmd)
      const argv = argvIn || (useShell ? null : splitArgv(cmd))
      child = argv
        ? spawn(argv[0], argv.slice(1), {
          cwd: opts.cwd || process.cwd(),
          env: execEnv(opts.env),
          windowsHide: true,
          detached: !IS_WIN, // 独立进程组，才能整组 kill
        })
        : spawn(cmd, {
          shell: true,
          cwd: opts.cwd || process.cwd(),
          env: execEnv(opts.env),
          windowsHide: true,
          detached: !IS_WIN,
        })
    } catch (/** @type {unknown} */ e) {
      const error = /** @type {Error} */ (e)
      resolve({ ok: false, code: null, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, cancelled: false, durationMs: Date.now() - started, command: cmd, error: error.message })
      return
    }

    /** @type {Buffer[]} */
    const stdoutChunks = []
    /** @type {Buffer[]} */
    const stderrChunks = []
    let truncated = false
    let timedOut = false
    let cancelled = false
    let settled = false
    let stdoutBytes = 0
    let stderrBytes = 0

    // maxOutput 按 UTF-8 字节计量，避免中文等多字节字符绕过输出上限。
    /** @param {'out'|'err'} which @param {Buffer|string} chunk */
    const append = (which, chunk) => {
      const current = which === 'out' ? stdoutBytes : stderrBytes
      const remaining = Math.max(0, maxOutput - current)
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      /* 截断点可能在多字节字符中间：这里不硬砍字符（GBK 流用 UTF-8 的 fatal 校验
         会把只剩第一行全部砍光），残尾交给 decodeOutput 统一丢弃。 */
      const kept = buf.subarray(0, remaining)
      if (kept.length < buf.length) truncated = true
      if (which === 'out') { if (kept.length) stdoutChunks.push(kept); stdoutBytes += kept.length }
      else { if (kept.length) stderrChunks.push(kept); stderrBytes += kept.length }
    }

    /* stdin 的 EPIPE 是**异步**抛的：`child.stdin.write` 的 try/catch 接不住，
       目标进程提前退出就会变成未捕获异常。挂一个 error 监听吞掉（命令失败本身由 close 反映）。 */
    /** @param {import('node:child_process').ChildProcessWithoutNullStreams} target */
    const attachStdin = (target) => {
      try { target.stdin.on('error', () => { /* EPIPE：进程已退出，结果以 close 为准 */ }) } catch { /* 无 stdin */ }
      if (opts.stdin != null) {
        try { target.stdin.write(String(opts.stdin)); target.stdin.end() } catch { /* 进程可能已退出 */ }
      } else {
        /* 没有 stdin 参数就把管道关掉，给子进程一个 EOF。
           不关的话 stdin 是永不 EOF 的管道：cat / wc -l / mysql 这类读 stdin 的命令
           会一直等到超时（默认 120s），看起来像"工具没输出"。 */
        try { target.stdin.end() } catch { /* 没有 stdin 或已经关过 */ }
      }
    }

    /* 事件回调都带 `target === child` 判据：ENOENT 回落时 child 会被换成 retry，
       而**原始 child 的 close 仍会触发**（spawn 失败必定 error+close），
       它带着 code=-2 和空输出抢先把 finish 掉 —— 这就是"回落修复没生效"的真正原因。 */
    /** @param {import('node:child_process').ChildProcessWithoutNullStreams} target */
    const bindChild = (target) => {
      target.stdout.on('data', (/** @type {Buffer} */ c) => { if (target === child) append('out', c) })
      target.stderr.on('data', (/** @type {Buffer} */ c) => { if (target === child) append('err', c) })
      target.on('close', (code, signal) => { if (target === child) finish(code, signal) })
      attachStdin(target)
    }
    bindChild(child)

    /** 整组 kill：先 SIGTERM，1.5s 后还在就 SIGKILL。 */
    const killTree = () => {
      try {
        const pid = /** @type {number} */ (child.pid)
        if (IS_WIN) {
          spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
        } else {
          process.kill(-pid, 'SIGTERM')
          setTimeout(() => { try { process.kill(-pid, 'SIGKILL') } catch { /* 已经死了 */ } }, 1500)
        }
      } catch { try { child.kill('SIGKILL') } catch { /* 已经死了 */ } }
    }

    /* 超时后必须**自己兜底 resolve**：`finish` 只挂在 close 上，
       而进程可能已经 setsid 跑掉、或卡在不可中断状态，close 永远不来 ——
       实测 `setsid sleep 6 &` 配 1 秒超时，阻塞了 6024ms。
       这里 kill 之后 2 秒强制收，保证调用方一定能拿回控制权。 */
    /** @type {NodeJS.Timeout|null} */
    let hardTimer = null
    const timer = setTimeout(() => {
      timedOut = true
      killTree()
      hardTimer = setTimeout(() => finish(null, 'SIGKILL', { error: '超时后进程未退出，已放弃等待' }), 2000)
    }, timeoutMs)

    const onAbort = () => {
      if (settled) return
      cancelled = true
      killTree()
      hardTimer = setTimeout(() => finish(null, 'SIGKILL', { error: '任务已取消，进程未及时退出' }), 2000)
    }
    /** @param {number|null} code @param {NodeJS.Signals|null} signal @param {{error?:string}} [extra] */
    const finish = (code, signal, extra = {}) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (hardTimer) clearTimeout(hardTimer)
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort)
      /* 解码放在最后统一做：GBK 流必须按 GBK 解，转码后可能变宽（2 字节 → 3 字节），
         所以再按最终字节预算收紧一次，保证 stdout/stderr 都不超 maxOutput。 */
      let outText = decodeOutput(Buffer.concat(stdoutChunks))
      let errText = decodeOutput(Buffer.concat(stderrChunks))
      if (Buffer.byteLength(outText) > maxOutput) { outText = clampUtf8(outText, maxOutput); truncated = true }
      if (Buffer.byteLength(errText) > maxOutput) { errText = clampUtf8(errText, maxOutput); truncated = true }
      resolve({
        ok: code === 0 && !timedOut && !cancelled,
        code,
        signal: signal || null,
        stdout: outText,
        stderr: errText,
        truncated,
        timedOut,
        cancelled,
        durationMs: Date.now() - started,
        command: cmd || (argvIn ? argvIn.join(' ') : ''),
        ...extra,
      })
    }

    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (e) => {
      const error = /** @type {NodeJS.ErrnoException} */ (e)
      /* 直连 spawn 找不到可执行文件、而命令里没 shell 语法 —— 多半是内建命令
         （exit / cd / export）。退回 shell 再试，别把「找不到」直接当结果。 */
      if (error.code === 'ENOENT' && !usedShell && !argvIn && !settled) {
        /* argv 直传模式下**不回落 shell**：argv[0] 是已解析过的绝对路径，
           回落只会把路径当命令字符串再拼一次，错误更难读。 */
        usedShell = true
        let retry
        try {
          retry = spawn(cmd, { shell: true, cwd: opts.cwd || process.cwd(), env: execEnv(opts.env), windowsHide: true, detached: !IS_WIN })
        } catch (e2) { finish(null, null, { error: e2 instanceof Error ? e2.message : String(e2) }); return }
        child = retry
        bindChild(retry)
        retry.on('error', (e2) => { if (child === retry) finish(null, null, { error: e2.message }) })
        return
      }
      finish(null, null, { error: error.message })
    })
  })
}

/**
 * 解析可执行文件的真实路径。已知工具会按注册表中的候选二进制名依次查找，
 * 未知工具只接受安全的单段文件名；不会把用户输入当作 shell 命令执行。
 */
/** @param {string} name @param {{platform?:string, pathDirs?:string[], path?:string, pathext?:string}} [opts] */
export function resolveExecutable(name, opts = {}) {
  const requested = normalizeToolName(name)
  if (!requested) return { requested: String(name ?? ''), found: false, path: null, executable: null, aliasUsed: null, reason: '工具名格式无效' }
  const isWindows = (opts.platform || platform()) === 'win32'
  const sep = isWindows ? ';' : ':'
  const dirs = Array.isArray(opts.pathDirs)
    ? opts.pathDirs
    : String(opts.path ?? buildPath()).split(sep).filter(Boolean)
  const pathext = String(opts.pathext ?? process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
    .split(';').filter(Boolean).map((x) => x.startsWith('.') ? x : `.${x}`)
  const extensions = isWindows ? [...new Set([...pathext, ''])] : ['']
  const metadata = getToolMetadata(requested)
  const candidates = metadata?.binaries?.length ? metadata.binaries : [requested]

  for (const executable of candidates) {
    for (const dir of dirs) {
      for (const ext of extensions) {
        const hasExtension = /\.[a-z0-9]+$/i.test(executable)
        const file = join(dir, hasExtension ? executable : executable + ext)
        try {
          if (!statSync(file).isFile()) continue
          if (!isWindows) accessSync(file, constants.X_OK)
          return {
            requested,
            found: true,
            path: file,
            executable,
            aliasUsed: executable === requested ? null : executable,
            reason: null,
          }
        } catch { /* 继续尝试 PATH 中的其他候选 */ }
      }
    }
  }
  return {
    requested,
    found: false,
    path: null,
    executable: null,
    aliasUsed: null,
    reason: metadata ? '未在 PATH 或常见安装目录中找到注册表候选程序' : '未在 PATH 或常见安装目录中找到可执行文件',
  }
}

/**
 * 工具探测兼容层：保留旧版 available/missing/total 字段，新增可追溯的解析详情。
 */
/** @param {string[]} [names] */
export function detectTools(names = []) {
  const list = Array.isArray(names) ? names : []
  const details = list.map((name) => {
    const result = resolveExecutable(name)
    const metadata = getToolMetadata(name)
    const currentPlatform = process.env.ANDROID_ROOT || process.env.TERMUX_VERSION
      ? 'android'
      : platform()
    return {
      ...result,
      category: metadata?.category || 'other',
      supportedOnPlatform: metadata ? metadata.platforms.includes(currentPlatform) : null,
      dependencies: metadata?.dependencies || [],
      dependenciesAvailable: /** @type {string[]} */ (metadata?.dependencies || []).map((dependency) => { const resolved = resolveExecutable(dependency); return { name: dependency, found: resolved.found, path: resolved.path } }),
      platform: currentPlatform,
      versionProbeAvailable: Boolean(metadata?.versionArgs?.length),
      executionReady: result.found && (metadata ? metadata.platforms.includes(currentPlatform) : true)
        && /** @type {string[]} */ (metadata?.dependencies || []).every((dependency) => resolveExecutable(dependency).found),
    }
  })
  const available = details.filter((x) => x.found).map((x) => x.requested).sort()
  const missing = details.filter((x) => !x.found).map((x) => x.requested).sort()
  const dirs = String(buildPath()).split(IS_WIN ? ';' : ':').filter(Boolean)
  return {
    available,
    missing,
    total: list.length,
    path: dirs.join(IS_WIN ? ';' : ':'),
    details,
    runtime: { platform: process.platform, arch: process.arch, node: process.version },
  }
}

/**
 * 将任意 CLI 执行结果归一化为统一数据结构。
 * 只在 stdout 看起来是完整 JSON 时解析；不把普通文本误判成结构化结果。
 */
/** @param {Partial<Awaited<ReturnType<typeof runCommand>>>|null|undefined} result */
export function normalizeToolOutput(result) {
  const stdout = String(result?.stdout || '')
  const stderr = String(result?.stderr || '')
  const trimmed = stdout.trim()
  let format = trimmed ? 'text' : 'empty'
  let data = null
  if (trimmed) {
    if (/^\s*[\[{]/.test(trimmed)) {
      try { data = JSON.parse(trimmed); format = 'json' } catch { /* 仍按文本处理 */ }
    } else if (/^\s*</.test(trimmed)) {
      format = 'xml-or-html'
    }
  }
  return {
    ok: Boolean(result?.ok),
    exitCode: result == null || !Number.isInteger(result.code) ? null : result.code,
    signal: result?.signal || null,
    timedOut: Boolean(result?.timedOut),
    cancelled: Boolean(result?.cancelled),
    truncated: Boolean(result?.truncated),
    durationMs: result == null || !Number.isFinite(result.durationMs) ? 0 : result.durationMs,
    format,
    data,
    stdout,
    stderr,
    error: result?.error || null,
  }
}

/** 汇总一次执行结果成短文本（给模型看的）。 */
/** @param {Awaited<ReturnType<typeof runCommand>>|null|undefined} r */
export function summarizeRun(r) {
  if (!r) return '(无结果)'
  const head = r.cancelled
    ? `已取消（${r.durationMs}ms）`
    : r.timedOut
    ? `超时（${r.durationMs}ms）`
    : r.ok
      ? `成功（${r.durationMs}ms）`
      : `失败 exit=${r.code}${r.signal ? ' signal=' + r.signal : ''}（${r.durationMs}ms）`
  const parts = [head]
  if (r.truncated) parts.push('输出已截断')
  if (r.error) parts.push('错误: ' + r.error)
  const body = [r.stdout && `--- stdout ---\n${r.stdout}`, r.stderr && `--- stderr ---\n${r.stderr}`].filter(Boolean).join('\n')
  return body ? parts.join(' · ') + '\n' + body : parts.join(' · ') + '\n(无输出)'
}

/** 临时目录（给需要落盘脚本的工具用）。 */
export function scratchDir() {
  const d = join(tmpdir(), 'purge-ultra-exec')
  try { if (!existsSync(d)) readdirSync(tmpdir()) } catch { /* ignore */ }
  return d
}
