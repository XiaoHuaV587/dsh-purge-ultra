/** @typedef {{scheme: string|null, host: string, port: number|null, path: string|null, search?: string, authority: string, ipv6: boolean}} ParsedTarget */
/** @typedef {{url?: unknown, method?: unknown, data?: unknown, path?: string|null, headers?: unknown, cookie?: unknown, insecure?: unknown, followRedirect?: unknown, tool?: unknown}} ReplayOptions */

/**
 * 报告复现工具（纯函数，零依赖）。
 *
 * 目标：让报告里**每一条得分**都有"可照做"的复现入口，而不是只有一句
 * "没有原始请求记录"。数据其实都在库里（攻击步骤的 tool、目标 URL、证据文本），
 * 这里把它整理成 Yakit 能重放的报文与终端能直接跑的命令。
 *
 * 两条底线：
 *   · **合成的东西必须标注来源**（`synthesized: true`）—— 推断出来的请求与真实抓包
 *     在可信度上不是一回事，报告里要能一眼分辨，不能让验收人把推断当实证。
 *   · 合成只在"信息足够"时做：有 URL 或有明确的 curl/httpie 命令才合成，
 *     否则宁可留空并给补录指引，不编造。
 */

/**
 * 从 target 里解析出 scheme / host / port / path，用于补全合成请求。
 *
 * 必须显式处理 IPv6 的方括号写法：`http://[2001:db8::1]:8080/x` 里
 * "IPv6 地址内部的冒号" 与 "端口分隔冒号" 混在一起，用一条正则一起抓会错位
 * （实测把 host 解析成 `2001:db8:`、path 变成 `:8080/x`，
 *  合成出来的报文首行成了 `GET :8080/x HTTP/1.1`）。
 * 所以分两步：先按方括号取 authority，再按"最后一个冒号"剥端口。
 *
 * @param {unknown} target 形如 `http://h:8080/p` / `10.0.0.5:6379` / `[::1]:22` 的值。
 * @returns {ParsedTarget|null} 解析不出返回 null。
 */
function parseTarget(target) {
  const t = String(target || '').trim()
  if (t === '') return null
  /* 以前的正则只吃 path、把 ?query 整段丢掉：合成出来的报文首行少参数，
     复现时打的是一个"看起来一样、实际不同"的请求（第 2 轮审计存疑项）。 */
  const url = /^([a-z][a-z0-9+.-]*):\/\/([^/?#\s]+)([^?#\s]*)?(?:\?([^#\s]*))?/i.exec(t)
  if (url !== null) {
    const scheme = url[1].toLowerCase()
    const authority = url[2]
    const path = url[3] && url[3] !== '' ? url[3] : '/'
    const search = url[4] === undefined ? '' : '?' + url[4]
    /* 方括号 IPv6：[2001:db8::1]:8080 → host 2001:db8::1, port 8080 */
    /* r7fix7：Host 头不允许带 userinfo（RFC 7230）；https://user:pass@host:444 只取 host:port。 */
    const hostAuthority = authority.includes("@") ? authority.slice(authority.lastIndexOf("@") + 1) : authority
    const bracket = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(hostAuthority)
    if (bracket !== null) {
      return {
        scheme, host: bracket[1], port: bracket[2] === undefined ? (scheme === 'https' ? 443 : 80) : Number(bracket[2]),
        path, search, authority, ipv6: true,
      }
    }
    const portMatch = /:(\d{1,5})$/.exec(hostAuthority)
    const host = portMatch === null ? hostAuthority : hostAuthority.slice(0, -portMatch[0].length)
    return {
      scheme, host,
      port: portMatch === null ? (scheme === 'https' ? 443 : 80) : Number(portMatch[1]),
      path, search, authority, ipv6: false,
    }
  }
  /* 没写协议：host[:port]，同样要先认方括号 */
  const bracket = /^\[([^\]]+)\](?::(\d{1,5}))?(\/[^\s#]*)?(?:\?([^#\s]*))?$/.exec(t)
  if (bracket !== null) {
    return { scheme: null, host: bracket[1], port: bracket[2] === undefined ? null : Number(bracket[2]),
      path: bracket[3] || null, search: bracket[4] === undefined ? "" : "?" + bracket[4], authority: t, ipv6: true }
  }
  /* r7fix8：无协议写法也可能带 /path?query（10.0.0.5:8080/admin），不能再整段丢掉。 */
  const bare = /^([^\s/?#:]+)(?::(\d{1,5}))?(\/[^\s#]*)?(?:\?([^#\s]*))?$/.exec(t)
  if (bare !== null) {
    return { scheme: null, host: bare[1], port: bare[2] === undefined ? null : Number(bare[2]),
      path: bare[3] || null, search: bare[4] === undefined ? "" : "?" + bare[4], authority: t, ipv6: false }
  }
  /* 认不出的形态（带路径的裸主机等）：只取第一段当主机，其余留给调用方 */
  const head = /^([^\s/?#]+)/.exec(t)
  if (head === null) return null
  return { scheme: null, host: head[1], port: null, path: null, authority: t, ipv6: false }
}

/** 这条命令看起来是什么工具（用于决定能不能直接当复现命令用）。
 * @param {unknown} tool
 * @returns {'curl'|'httpie'|'scanner'|'msf'|'script'|'other'|null}
 */
function commandKind(tool) {
  const t = String(tool || '').trim()
  if (t === '') return null
  if (/^curl\b/i.test(t)) return 'curl'
  if (/^http(ie| x)?\b/i.test(t) || /^http\s/i.test(t)) return 'httpie'
  if (/^(nuclei|ffuf|feroxbuster|gobuster|dirsearch|sqlmap|hydra|nmap|masscan|fscan|gogo)\b/i.test(t)) return 'scanner'
  if (/^(msfconsole|use\s|set\s)/i.test(t)) return 'msf'
  if (/^(python|python3|java|go run|node)\b/i.test(t)) return 'script'
  return 'other'
}

/**
 * 从一条 curl 命令里抽出 URL 与方法（用于补一份可重放的 HTTP 报文）。
 * 只做保守解析：抽不出就返回 null，不猜。
 * @param {unknown} tool
 * @returns {{url: string, method: string, data: string|null, headers: string[], cookie: string|null, insecure: boolean, followRedirect: boolean}|null}
 */
function parseCurl(tool) {
  const t = String(tool || '').trim()
  if (!/^curl\b/i.test(t)) return null
  const urlMatch = /(https?:\/\/[^\s'"]+)/i.exec(t)
  if (urlMatch === null) return null
  const methodMatch = /(?:-X|--request)\s+([A-Z]+)/i.exec(t)
  const dataMatch = /(?:-d|--data(?:-raw|-binary|-urlencode)?)\s+(?:'([^']*)'|"([^"]*)"|(\S+))/i.exec(t)
  const headerMatches = Array.from(t.matchAll(/(?:-H|--header)\s+(?:'([^']*)'|"([^"]*)")/gi))
    .map((m) => m[1] !== undefined ? m[1] : m[2])
    .filter((x) => typeof x === 'string' && x.includes(':'))
  const cookieMatch = /(?:-b|--cookie)\s+(?:'([^']*)'|"([^"]*)"|(\S+))/i.exec(t)
  const data = dataMatch === null ? null : (dataMatch[1] ?? dataMatch[2] ?? dataMatch[3] ?? null)
  const method = methodMatch !== null ? methodMatch[1].toUpperCase() : (data === null ? 'GET' : 'POST')
  return {
    url: urlMatch[1], method, data,
    headers: headerMatches,
    cookie: cookieMatch === null ? null : (cookieMatch[1] ?? cookieMatch[2] ?? cookieMatch[3] ?? null),
    insecure: /(^|\s)-k(\s|$)|--insecure/.test(t),
    followRedirect: /(^|\s)-L(\s|$)|--location/.test(t),
  }
}

/**
 * 合成一条可粘进 Yakit Repeater 的 HTTP 报文。
 * @param {ReplayOptions} [options] `{ url, method, data, headers, cookie, insecure, followRedirect }`
 * @returns {string|null} 报文文本，信息不足时返回 null。
 */
function buildHttpRequest(options = {}) {
  /* r7fix8：header/path 里的 CRLF 能拼出第二条请求，统一去掉。 */
  /** @param {unknown} v */
  const oneLine = (v) => String(v).replace(/[\r\n]+/g, "")
  const target = parseTarget(options.url)
  if (target === null) return null
  const scheme = target.scheme || 'http'
  /* IPv6 的 Host 头必须带方括号（RFC 3986），否则是非法头 */
  const hostText = target.ipv6 ? '[' + target.host + ']' : target.host
  const defaultPort = scheme === 'https' ? 443 : 80
  const hostHeader = (target.port !== null && target.port !== defaultPort)
    ? hostText + ':' + target.port
    : hostText
  /* 第 6 轮 B10：给了 path 就把 URL 的 query 丢掉，等于把 ?id=1 这种入参一起删了，
     复现请求打不到同一个端点。path 没有自带 ? 时要把原 query 补回去。 */
  const search = target.search || ''
  const path = options.path !== undefined && options.path !== null && options.path !== ''
    ? (String(options.path).includes('?') || search === ''
      ? String(options.path)
      : String(options.path) + search)
    : ((target.path || '/') + search)
  const method = oneLine(String(options.method || (options.data === undefined || options.data === null ? 'GET' : 'POST')).toUpperCase())
  const lines = [method + ' ' + oneLine(path) + ' HTTP/1.1', 'Host: ' + oneLine(hostHeader)]
  const headers = Array.isArray(options.headers) ? options.headers.map((h) => oneLine(h)) : []
  /** @param {string} name */
  const hasHeader = (name) => headers.some((h) => String(h).toLowerCase().startsWith(name.toLowerCase() + ':'))
  /* 第 6 轮 A1：Host 行以前只拼进 lines、从不进返回值 —— HTTP/1.1 缺 Host 是非法请求，
     粘进 Burp/Yakit 会 400 或落到默认站点，与"可直接复现"的宣称矛盾。 */
  if (!hasHeader('Host')) headers.unshift(lines[1])
  if (!hasHeader('User-Agent')) headers.push('User-Agent: Mozilla/5.0')
  if (!hasHeader('Accept')) headers.push('Accept: */*')
  if (options.cookie && !hasHeader('Cookie')) headers.push('Cookie: ' + options.cookie)
  const body = options.data === undefined || options.data === null ? '' : String(options.data)
  if (body !== '' && !hasHeader('Content-Type')) {
    headers.push(/^\{.*\}$/.test(body.trim()) ? 'Content-Type: application/json' : 'Content-Type: application/x-www-form-urlencoded')
  }
  if (body !== '' && !hasHeader('Content-Length')) headers.push('Content-Length: ' + Buffer.byteLength(body, 'utf8'))
  if (!hasHeader('Connection')) headers.push('Connection: close')
  return [lines[0], ...headers, '', body].join('\r\n')
}

/**
 * 合成一条"可直接在终端跑"的复现命令。
 * 优先用真实的 curl 命令（原样保留，最可信）；否则按 URL/方法拼一条。
 */
/**
 * headers 归一化成 [[name, value]]。
 * 支持三种现实形状：对象、["K: V", ...] 字符串数组、{name,value} 数组（抓包器常用）。
 */
/**
 * @param {unknown} headers
 * @returns {[string, unknown][]}
 */
function headerPairs(headers) {
  if (!headers) return []
  if (Array.isArray(headers)) {
    /** @type {[string, unknown][]} */
    const out = []
    for (const h of headers) {
      if (typeof h === 'string') {
        const i = h.indexOf(':')
        if (i > 0) out.push([h.slice(0, i), h.slice(i + 1).trim()])
      } else if (h && typeof h === 'object') {
        const name = h.name ?? h.key ?? h.header
        if (name !== undefined) out.push([String(name), String(h.value ?? h.val ?? '')])
      }
    }
    return out
  }
  if (typeof headers === 'object' && headers !== null) {
    return Object.entries(headers).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => /** @type {[string, unknown]} */ ([k, v]))
  }
  return []
}

/**
 * @param {ReplayOptions} [options]
 * @returns {string|null}
 */
function buildCurlCommand(options = {}) {
  const raw = String(options.tool || '').trim()
  if (commandKind(raw) === 'curl') return raw          /* 真实命令原样给出，别改 */
  const target = parseTarget(options.url)
  if (target === null) return null
  const scheme = target.scheme || 'http'
  const hostText = target.ipv6 ? '[' + target.host + ']' : target.host
  const defaultPort = scheme === 'https' ? 443 : 80
  const hostPart = target.port !== null && target.port !== defaultPort
    ? hostText + ':' + target.port
    : hostText
  const uPath = options.path || (target.path || '/')
  /* 同上：query 不能丢。options.path 若自带 ? 就不再拼，免得出现两个问号。 */
  const uPathWithSearch = uPath.includes('?') ? uPath : uPath + (target.search || '')
  const url = scheme + '://' + hostPart + uPathWithSearch
  /* r7fix7：所有拼进 shell 的值统一做单引号转义；否则 URL/Cookie 里的 ' 或 ; 会让
     复制出来的一条命令变成多条（抓包内容可被对手控制）。 */
  /** @param {unknown} v */
  const shq = (v) => "'" + String(v).replace(/'/g, "'\\''").replace(/[\r\n]/g, "") + "'"
  const parts = ['curl -i -s' + (options.insecure ? ' -k' : '') + (options.followRedirect ? ' -L' : '')]
  if (options.method && String(options.method).toUpperCase() !== 'GET') {
    const m = String(options.method).toUpperCase()
    parts.push('-X ' + (/^[A-Z]+$/.test(m) ? m : 'POST'))
  }
  /* headers 必须在 url 之前：抓包重放时 Authorization / Content-Type / Host 都靠它，
     以前整份 headers 被忽略，合成的命令拿去跑一定 401 或被当表单解析。 */
  const headerLines = headerPairs(options.headers)
  for (const [name, value] of headerLines) {
    const safeName = String(name).trim()
    if (!safeName) continue
    parts.push('-H ' + shq(safeName + ': ' + String(value)))
  }
  if (options.cookie) parts.push('-b ' + shq(options.cookie))
  if (options.data !== undefined && options.data !== null && options.data !== '') parts.push('-d ' + shq(options.data))
  parts.push(shq(url))
  return parts.join(' ')
}

/**
 * 用本条得分**已经记录的信息**填充动作模板里的占位符。
 *
 * 为什么值得做：数据库/终端/隧道这类得分项的模板长这样
 *   `mysql -h <host> -u <user> -p -e "..."`
 * 而这条得分自己就知道 host（target）与账号（挂载的凭据）。把已知部分填进去，
 * 一线拿到报告就能跑；剩下没填的占位符**保持原样并如实报告**，不猜。
 *
 * @param {unknown} template 含 `<占位符>` 的命令模板。
 * @param {{host?: unknown, port?: unknown, user?: unknown, pass?: unknown, url?: unknown}} [values] `{ host, port, user, pass, url, listen }` 等已知值。
 * @returns `{ cmd, filled, remaining }`：填充后的命令 + 填了哪些 + 还剩哪些占位符。
 */
function fillTemplate(template, values = {}) {
  let cmd = String(template || '')
  /** @type {string[]} */
  const filled = []
  /** @type {[RegExp, unknown][]} */
  const table = [
    [/<host>/gi, values.host],
    [/<ip>/gi, values.host],
    [/<port>/gi, values.port],
    [/<user(name)?>/gi, values.user],
    [/<账号>/g, values.user],
    [/<用户名>/g, values.user],
    [/<pass(word)?>/gi, values.pass],
    [/<口令>/g, values.pass],
    [/<密钥>/g, values.pass],
    [/<pwd>/gi, values.pass],
    [/<url>/gi, values.url],
    [/<域名>/g, values.host],
    [/<目标IP>/g, values.host],
    [/<内网IP>/g, values.host],
    [/<端口>/g, values.port],
    [/<listen端口>/g, values.port],
    [/<u>/g, values.user],
    [/<p>/g, values.pass],
  ]
  for (const [re, value] of table) {
    if (value === undefined || value === null || String(value) === '') continue
    const needle = new RegExp(re.source, re.flags.replace('g', ''))
    if (!needle.test(cmd)) continue
    /* 第二参数是"替换模板"不是字面量：值里的 $& / $` / $' 会被展开，
     口令含这些字符时生成的复现命令与实际不符。用函数形式强制按字面替换。 */
  cmd = cmd.replace(new RegExp(re.source, re.flags), () => String(value))
    /* 记录填了什么，报告里要如实说明（模板被改过，读者需要知道哪些是补进去的） */
    filled.push(re.source.replace(/[\\<>?()/]|gi$/g, '') + ' → ' + String(value))
  }
  const remaining = Array.from(new Set(Array.from(cmd.matchAll(/<[^>\s]{1,24}>/g)).map((m) => m[0])))
  return { cmd, filled, remaining }
}

export { parseTarget, commandKind, parseCurl, buildHttpRequest, buildCurlCommand, fillTemplate }
