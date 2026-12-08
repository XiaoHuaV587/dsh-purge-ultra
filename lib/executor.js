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
import { homedir, platform, tmpdir } from 'node:os'

/** 默认输出上限：64 KiB。超了就截断 —— 一次 nmap 全端口能吐几 MB。 */
export const DEFAULT_MAX_OUTPUT = 64 * 1024
/** 超时上下限。 */
export const MIN_TIMEOUT_MS = 1000
export const MAX_TIMEOUT_MS = 10 * 60 * 1000
export const DEFAULT_TIMEOUT_MS = 120 * 1000

const IS_WIN = platform() === 'win32'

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
export function buildPath(extra = []) {
  const sep = IS_WIN ? ';' : ':'
  const have = String(process.env.PATH || '').split(sep).filter(Boolean)
  const seen = new Set(have.map((x) => x.toLowerCase()))
  const add = []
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

export function execEnv(extra = {}) {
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

/** 把命令拆成 argv（不走 shell）。失败返回 null，调用方退回 shell 模式。 */
function splitArgv(command) {
  const out = []
  let cur = ''
  let quote = null
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i]
    if (quote) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"' && i + 1 < command.length) { cur += command[i + 1]; i += 1 }
      else cur += c
      continue
    }
    if (c === '"' || c === "'") { quote = c; continue }
    if (c === '\\' && i + 1 < command.length) { cur += command[i + 1]; i += 1; continue }
    if (/\s/.test(c)) { if (cur) { out.push(cur); cur = '' } continue }
    cur += c
  }
  if (cur) out.push(cur)
  return out.length ? out : null
}

/** 命令里是否含 shell 语法（管道、重定向、&&、$()…）——有就必须走 shell。 */
function needsShell(command) {
  return /[|&;<>()$`\\\n*?[\]{}~]/.test(command)
}

/**
 * 跑一条命令。
 *
 * @param {string} command 要执行的命令
 * @param {{timeoutMs?:number, maxOutput?:number, cwd?:string, env?:object, stdin?:string}} [opts]
 * @returns {Promise<{ok:boolean, code:number|null, signal:string|null, stdout:string, stderr:string,
 *   truncated:boolean, timedOut:boolean, durationMs:number, command:string, error?:string}>}
 */
export function runCommand(command, opts = {}) {
  const cmd = String(command == null ? '' : command)
  /* 注意别用 `||` 兜默认值：`timeoutMs: 0` 是 falsy，会被换成 120 秒的默认值 ——
     调用方想要"最短超时"却得到了最长，能把一轮卡住两分钟。
     只有**没传**（undefined/NaN）才用默认；传了数字就夹到区间里。 */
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
    if (!cmd.trim()) {
      resolve({ ok: false, code: null, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, durationMs: 0, command: cmd, error: '命令为空' })
      return
    }

    let child
    let usedShell = false
    try {
      const useShell = needsShell(cmd)
      const argv = useShell ? null : splitArgv(cmd)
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
    } catch (e) {
      resolve({ ok: false, code: null, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, durationMs: Date.now() - started, command: cmd, error: e.message })
      return
    }

    let stdout = ''
    let stderr = ''
    let truncated = false
    let timedOut = false
    let settled = false

    const append = (which, chunk) => {
      const s = chunk.toString('utf8')
      if (which === 'out') {
        if (stdout.length >= maxOutput) { truncated = true; return }
        stdout += s
        if (stdout.length > maxOutput) { stdout = stdout.slice(0, maxOutput); truncated = true }
      } else {
        if (stderr.length >= maxOutput) { truncated = true; return }
        stderr += s
        if (stderr.length > maxOutput) { stderr = stderr.slice(0, maxOutput); truncated = true }
      }
    }

    /* stdin 的 EPIPE 是**异步**抛的：`child.stdin.write` 的 try/catch 接不住，
       目标进程提前退出就会变成未捕获异常。挂一个 error 监听吞掉（命令失败本身由 close 反映）。 */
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
    const bindChild = (target) => {
      target.stdout.on('data', (c) => { if (target === child) append('out', c) })
      target.stderr.on('data', (c) => { if (target === child) append('err', c) })
      target.on('close', (code, signal) => { if (target === child) finish(code, signal) })
      attachStdin(target)
    }
    bindChild(child)

    /** 整组 kill：先 SIGTERM，1.5s 后还在就 SIGKILL。 */
    const killTree = () => {
      try {
        if (IS_WIN) {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
        } else {
          process.kill(-child.pid, 'SIGTERM')
          setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch { /* 已经死了 */ } }, 1500)
        }
      } catch { try { child.kill('SIGKILL') } catch { /* 已经死了 */ } }
    }

    /* 超时后必须**自己兜底 resolve**：`finish` 只挂在 close 上，
       而进程可能已经 setsid 跑掉、或卡在不可中断状态，close 永远不来 ——
       实测 `setsid sleep 6 &` 配 1 秒超时，阻塞了 6024ms。
       这里 kill 之后 2 秒强制收，保证调用方一定能拿回控制权。 */
    let hardTimer = null
    const timer = setTimeout(() => {
      timedOut = true
      killTree()
      hardTimer = setTimeout(() => finish(null, 'SIGKILL', { error: '超时后进程未退出，已放弃等待' }), 2000)
    }, timeoutMs)

    const finish = (code, signal, extra = {}) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (hardTimer) clearTimeout(hardTimer)
      resolve({
        ok: code === 0 && !timedOut,
        code,
        signal: signal || null,
        stdout,
        stderr,
        truncated,
        timedOut,
        durationMs: Date.now() - started,
        command: cmd,
        ...extra,
      })
    }

    child.on('error', (e) => {
      /* 直连 spawn 找不到可执行文件、而命令里没 shell 语法 —— 多半是内建命令
         （exit / cd / export）。退回 shell 再试，别把「找不到」直接当结果。 */
      if (e.code === 'ENOENT' && !usedShell && !settled) {
        usedShell = true
        let retry
        try {
          retry = spawn(cmd, { shell: true, cwd: opts.cwd || process.cwd(), env: execEnv(opts.env), windowsHide: true, detached: !IS_WIN })
        } catch (e2) { finish(null, null, { error: e2.message }); return }
        child = retry
        bindChild(retry)
        retry.on('error', (e2) => { if (child === retry) finish(null, null, { error: e2.message }) })
        return
      }
      finish(null, null, { error: e.message })
    })
  })
}

/**
 * 探测工具是否可用：直接扫 PATH 找可执行文件。
 * 不 spawn —— `command -v` 是 shell 内建，直连 spawn 会 ENOENT，导致全部误报「没装」。
 */
export function detectTools(names = []) {
  const list = Array.isArray(names) ? names : []
  const dirs = String(buildPath()).split(IS_WIN ? ';' : ':').filter(Boolean)
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', ''] : ['']
  const available = []
  const missing = []
  for (const name of list) {
    let hit = null
    for (const d of dirs) {
      for (const ext of exts) {
        const fp = join(d, name + ext)
        try {
          if (!statSync(fp).isFile()) continue
          if (!IS_WIN) accessSync(fp, constants.X_OK)
          hit = fp
          break
        } catch { /* 试下一个 */ }
      }
      if (hit) break
    }
    if (hit) available.push(name); else missing.push(name)
  }
  return { available: available.sort(), missing: missing.sort(), total: list.length, path: dirs.join(IS_WIN ? ';' : ':') }
}

/** 汇总一次执行结果成短文本（给模型看的）。 */
export function summarizeRun(r) {
  if (!r) return '(无结果)'
  const head = r.timedOut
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
