/**
 * 命令规划：按「要做什么 + 本机装了哪些工具」生成可直接执行的命令。
 *
 * 为什么需要：光知道「装了 nmap」不够——模型还得自己拼参数，容易拼错、拼漏，
 * 或者干脆去调没装的东西。这里把意图映射成若干候选工具，**挑本机真装了的那个**，
 * 参数也一起给全。
 *
 * 只生成命令文本，不执行。执行走 redteam_exec。
 * 目标一律做 shell 引号转义，避免带空格/特殊字符的目标把命令拆坏。
 */
import { detectTools } from './executor.js'

/** @typedef {{target: string, rawTarget: string, url: string, rawUrl: string, urlWithQuery: string, ports: string, wordlist: string, userlist: string, service: string, lport: string, config: string}} CommandContext */
/** @typedef {{tool: string, build: (context: CommandContext) => string[]}} CommandCandidate */
/** @typedef {{label: string, candidates: CommandCandidate[], note: string}} IntentSpec */
/** @typedef {{target?: unknown, url?: unknown, urlWithQuery?: unknown, ports?: unknown, wordlist?: unknown, userlist?: unknown, service?: unknown, lport?: unknown, config?: unknown}} CommandInput */
/** @typedef {{available?: string[], platform?: string}} BuildOptions */
/** @typedef {{ok: true, intent: string, label: string, tool: string, commands: string[], platform: string, alternatives: string[], missing: string[], note: string}} SuccessfulPlan */
/** @typedef {{ok: false, error?: string, intent?: string, label?: string, missing?: string[], note?: string, hint?: string, intents?: string[]}} FailedPlan */

/**
 * 把目标安全地塞进 shell 命令。
 * P2-②：引号规则必须跟平台走 —— cmd.exe 不认 POSIX 单引号，
 * 以前 Windows 上带空格路径会被拆成两段，& | < > 也挡不住。
 *   POSIX：'…'，内部 ' 写成 '\'' ；
 *   Windows："…"，内部 " 写成 \" （cmd 在双引号内不解释 & | < > ^）。
 * 注意 % 在 cmd 里是环境变量展开，双引号也挡不住，这里不做处理，由调用方决定。
 */
/** @param {unknown} value @param {string} [plat] */
export function shellQuote(value, plat = process.platform) {
  const s = String(value == null ? '' : value)
  /* 只含安全字符就不加引号，读起来干净 */
  if (/^[A-Za-z0-9._:\/\-]+$/.test(s)) return s
  if (plat === 'win32') {
    /* 按 MSVC CRT 的参数解析规则转义（Node 的 escapeArgument 同款）：
       引号前的反斜杠必须成对，尾随反斜杠必须成对。
       只把 " 换成 \" 是不够的 —— 真机实测 `D:\dir\` 会变成 `"D:\dir\"`，
       cmd 层透传后 CRT 把 `\"` 解成字面引号，程序收到的参数是 `D:\dir"`。 */
    return '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1') + '"'
  }
  return "'" + s.replace(/'/g, "'\\''") + "'"
}

/** 规范化端口：数字或区间，非法就退回默认。 */
/** @param {unknown} ports @param {string} [fallback] */
export function normalizePorts(ports, fallback = '1-1000') {
  const s = String(ports == null ? '' : ports).trim()
  if (!s) return fallback
  if (!/^[0-9,\-]+$/.test(s)) return fallback
  return s
}

/**
 * 意图表：每个意图给若干候选工具，按优先级排。
 * `build` 收到已规范化的上下文，返回命令数组（可用 && 串起来）。
 */
/** @type {Record<string, IntentSpec>} */
export const INTENTS = {
  portscan: {
    label: '端口扫描',
    candidates: [
      { tool: 'nmap', build: (c) => [`nmap -sS -sV -Pn -p ${c.ports} -T4 ${c.target}`] },
      { tool: 'masscan', build: (c) => [`masscan ${c.target} -p${c.ports} --rate=1000`] },
      { tool: 'fscan', build: (c) => [`fscan -h ${c.target} -p ${c.ports}`] },
    ],
    note: '没有 nmap/masscan/fscan：用 bash 的 /dev/tcp 探活，或先装工具。',
  },
  subdomain: {
    label: '子域枚举',
    candidates: [
      { tool: 'subfinder', build: (c) => [`subfinder -d ${c.target} -silent`] },
      { tool: 'amass', build: (c) => [`amass enum -passive -d ${c.target}`] },
      { tool: 'fscan', build: (c) => [`fscan -h ${c.target} -m dns`] },
    ],
    note: '都没有：用 certificate transparency（curl crt.sh）代替。',
  },
  webdir: {
    label: '目录爆破',
    candidates: [
      { tool: 'ffuf', build: (c) => [`ffuf -u ${c.url}/FUZZ -w ${c.wordlist} -mc 200,301,302,403 -t 40`] },
      { tool: 'dirsearch', build: (c) => [`dirsearch -u ${c.url} -w ${c.wordlist} -t 40`] },
      { tool: 'gobuster', build: (c) => [`gobuster dir -u ${c.url} -w ${c.wordlist} -t 40`] },
    ],
    note: '都没有：先用 curl 手工试几个常见路径。',
  },
  vulnscan: {
    label: '漏洞扫描',
    candidates: [
      { tool: 'nuclei', build: (c) => [`nuclei -u ${c.url} -severity critical,high,medium -silent`] },
      { tool: 'nikto', build: (c) => [`nikto -h ${c.url}`] },
    ],
    note: '都没有：先跑 webdir + 手工验证，别假装扫过。',
  },
  sqli: {
    label: 'SQL 注入',
    candidates: [
      /* urlWithQuery 在 contextOf 里已经 shellQuote 过，这里再套一层就是双重转义
         （实测 sqlmap 收到带字面单引号的 URL）。 */
      { tool: 'sqlmap', build: (c) => [`sqlmap -u ${c.urlWithQuery || c.url} --batch --level=2 --risk=2`] },
    ],
    note: '没有 sqlmap：手工加单引号看报错，或用 redteam_exec 拼 curl 对比响应差异。',
  },
  fingerprint: {
    label: '指纹识别',
    candidates: [
      { tool: 'whatweb', build: (c) => [`whatweb -a 3 ${c.url}`] },
      { tool: 'httpx', build: (c) => [`httpx -u ${c.url} -title -tech-detect -status-code`] },
    ],
    note: '都没有：redteam_exec + curl -I 看响应头，够判大部分框架。',
  },
  waf: {
    label: 'WAF 探测',
    candidates: [
      { tool: 'wafw00f', build: (c) => [`wafw00f ${c.url}`] },
    ],
    note: '没有 wafw00f：发一个明显恶意 payload 看响应码/拦截页。',
  },
  intranet: {
    label: '内网横向探测',
    candidates: [
      { tool: 'fscan', build: (c) => [`fscan -h ${c.target} -p ${c.ports} -nobr -nopoc`] },
      { tool: 'gogo', build: (c) => [`gogo -i ${c.target} -p ${c.ports}`] },
    ],
    note: '都没有：用 nmap -sn 先探活，再逐端口手试。',
  },
  brute: {
    label: '口令爆破',
    candidates: [
      { tool: 'hydra', build: (c) => [`hydra -L ${c.userlist} -P ${c.wordlist} ${c.target} ${c.service || 'ssh'}`] },
    ],
    note: '没有 hydra：先确认服务与账号，再考虑手工验证默认口令。',
  },
  tunnel: {
    label: '隧道',
    candidates: [
      { tool: 'chisel', build: (c) => [`chisel client ${c.target} 8080:socks`] },
      { tool: 'frp', build: (c) => [`frpc -c ${c.config || 'frpc.ini'}`] },
      { tool: 'suo5', build: (c) => [`./suo5 -t ${c.url} -l 1080`] },
    ],
    note: '都没有：用 ssh -D 建 socks 代理（只要目标有 ssh）。',
  },
  shell: {
    label: '反弹 shell',
    candidates: [
      { tool: 'nc', build: (c) => [`nc -lvnp ${c.lport || 4444}`] },
      { tool: 'ncat', build: (c) => [`ncat -lvnp ${c.lport || 4444}`] },
      { tool: 'socat', build: (c) => [`socat -d -d TCP-LISTEN:${c.lport || 4444},reuseaddr,fork EXEC:/bin/sh,pty,stderr,setsid,sigint,sane`] },
    ],
    note: '都没有：bash 内建 /dev/tcp 可以收 shell，不需要额外工具。',
  },
  binary: {
    label: '二进制分析',
    candidates: [
      { tool: 'redteam_re_analyze', build: (c) => [`（用 redteam_re_analyze 工具，path=${c.target}，不是 shell 命令）`] },
      { tool: 'readelf', build: (c) => [`readelf -h -S -s ${c.target} | head -80`] },
      { tool: 'objdump', build: (c) => [`objdump -d ${c.target} | head -200`] },
      { tool: 'strings', build: (c) => [`strings -n 6 ${c.target} | head -100`] },
    ],
    note: '优先用 redteam_re_analyze（结构化），readelf/objdump 只做补充。',
  },
}

/** 上下文规范化。plat 决定引号规则：POSIX 单引号 / Windows 双引号（P2-②）。 */
/** @param {CommandInput} [input] @param {string} [plat] */
function contextOf(input = {}, plat = process.platform) {
  const target = String(input.target || '').trim()
  const url = String(input.url || (target ? (/^https?:\/\//.test(target) ? target : `http://${target}`) : '')).trim()
  /** @param {unknown} v */
  const q = (v) => shellQuote(v, plat)
  return {
    target: q(target),
    rawTarget: target,
    url: q(url),
    rawUrl: url,
    urlWithQuery: q(input.urlWithQuery || url),
    ports: normalizePorts(input.ports),
    wordlist: q(input.wordlist || '/usr/share/wordlists/dirb/common.txt'),
    userlist: q(input.userlist || '/usr/share/wordlists/users.txt'),
    /* 这里必须转义：service 会直接拼进 hydra 命令，不转义就能注入 `ssh; rm -rf /` */
    /* 空串要先回落默认再转义：shellQuote('') 返回 "''"（长度 2、真值），
       模板里的 `c.service || 'ssh'` 就永远不生效，生成 `hydra ... ''`。 */
    service: q(String(input.service || '').trim() || 'ssh'),
    lport: String(input.lport || '4444').replace(/[^0-9]/g, '') || '4444',
    config: q(input.config || ''),
  }
}

/** 列出所有意图。 */
export function listIntents() {
  return Object.entries(INTENTS).map(([id, v]) => ({ id, label: v.label, tools: v.candidates.map((c) => c.tool) }))
}

/**
 * 生成命令。
 *
 * @param {string} intent 意图 id
 * @param {CommandInput} input `{target,url,ports,wordlist,...}`
 * @param {BuildOptions} [opts] `{available?:string[]}` 已知可用工具（省略则现探）
 * @returns {SuccessfulPlan|FailedPlan}
 */
export function buildCommand(intent, input = {}, opts = {}) {
  const key = String(intent || '').trim().toLowerCase()
  const spec = INTENTS[key]
  if (!spec) {
    return { ok: false, error: `未知意图：${intent}`, intents: Object.keys(INTENTS) }
  }
  const plat = opts.platform || process.platform
  const ctx = contextOf(input, plat)
  if (!ctx.rawTarget && !['shell'].includes(key)) {
    return { ok: false, error: '缺少 target', intent: key }
  }

  const candidates = spec.candidates
  const names = candidates.map((c) => c.tool)
  const detection = Array.isArray(opts.available) && opts.available.length
    ? null
    : detectTools(names)
  // 命令规划只选择平台兼容且依赖齐全的工具；available 旧字段仍保留为“已安装”语义。
  const available = Array.isArray(opts.available) && opts.available.length
    ? opts.available
    : /** @type {ReturnType<typeof detectTools>} */ (detection).details.filter((item) => item.executionReady).map((item) => item.requested)

  const hit = candidates.find((c) => available.includes(c.tool))
  const missing = names.filter((n) => !available.includes(n))

  if (!hit) {
    return {
      ok: false,
      intent: key,
      label: spec.label,
      missing,
      note: spec.note,
      hint: '本机没有满足平台与依赖条件的候选工具。别假装跑过——按 note 的替代做法走，或先补齐依赖。',
    }
  }
  const commands = hit.build(ctx)
  return {
    ok: true,
    intent: key,
    label: spec.label,
    tool: hit.tool,
    commands,
    platform: plat,
    alternatives: candidates.filter((c) => c.tool !== hit.tool && available.includes(c.tool)).map((c) => c.tool),
    missing,
    note: missing.length ? `未装：${missing.join(', ')}（已选本机可用的 ${hit.tool}）` : '',
  }
}

/** 渲染成人读文本。 */
/** @param {SuccessfulPlan|FailedPlan|null|undefined} plan */
export function renderPlan(plan) {
  if (!plan || !plan.ok) {
    const lines = [`意图：${plan && (plan.label || plan.intent || plan.error) || '未知'}`]
    if (plan && plan.missing && plan.missing.length) lines.push(`本机都没装：${plan.missing.join(', ')}`)
    if (plan && plan.note) lines.push(`替代：${plan.note}`)
    if (plan && plan.hint) lines.push(`提醒：${plan.hint}`)
    if (plan && plan.intents) lines.push(`可用意图：${plan.intents.join(', ')}`)
    return lines.join('\n')
  }
  const L = [`意图：${plan.label}　工具：${plan.tool}`]
  for (const c of plan.commands) L.push('  ' + c)
  if (plan.alternatives.length) L.push(`也可用：${plan.alternatives.join(', ')}`)
  if (plan.note) L.push(plan.note)
  return L.join('\n')
}
