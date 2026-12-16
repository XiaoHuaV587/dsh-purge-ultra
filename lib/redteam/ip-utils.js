/**
 * IP / 文本归一化工具（纯函数，零依赖）。
 *
 * 从 core.js 抽出来的第一批模块之一：这些函数不碰数据库、不依赖 Store 实例，
 * 却散落在 5000 行的 core.js 里，单测只能连同 SQLite 一起加载。
 * 抽出来后可以单独测、单独读，也便于 core.js 专注在"事实库语义"上。
 *
 * 导出面与原来完全一致（core.js 会原样再导出一次），所以调用方无需改动。
 */

/**
 * IPv4 → 32 位整数（用于 ORDER BY 的自然排序）。
 * IPv6 走不了这条路（字符串 split('.') 只会得到一段），返回 null ——
 * 让 ip_int 保持 NULL，排序退回按 ip 文本，不要编造一个 0 或把地址拼坏。
 * @param {unknown} ip 待转换地址。
 * @returns {number|null} 无效或非 IPv4 地址返回 null。
 */
export const ipToInt = (ip) => {
  const text = String(ip || '').trim()
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) return null
  const parts = text.split('.')
  /* 各段必须 <=255：以前 256/999 会被 reduce 静默回绕成错误整数，污染资产 ip_int。
     非法时与 IPv6 一样返回 null，让 ip_int 保持 NULL、排序退回按 ip 文本。 */
  if (parts.some((o) => Number(o) > 255)) return null
  return parts.reduce((n, o) => (n * 256 + Number(o)) >>> 0, 0)
}

/** 是不是 IPv6 字面量（含 :: 缩写与 IPv4-mapped 写法）。严格校验，非法一律 false。
 * @param {unknown} ip 待校验地址。
 * @returns {boolean} 是否为合法 IPv6。
 */
export function isIpv6(ip) {
  let text = String(ip || '').trim()
  /* 方括号必须配对：只有 [ 或只有 ] 都非法；配对后再剥掉。 */
  const hasOpen = text.startsWith('[')
  const hasClose = text.endsWith(']')
  if (hasOpen !== hasClose) return false
  if (hasOpen && hasClose) text = text.slice(1, -1)
  /* r6 复核 F4：剥掉 zone id（fe80::1%eth0 里的 %eth0）。
     不剥的话最后一组带着 '%' 过不了 groupOk，链路本地地址会被误判成非 IPv6。
     与 expandIpv6 的处理保持一致。 */
  text = text.replace(/%.*$/, '')
  if (!text.includes(':')) return false
  let body = text
  /* 末尾 IPv4-mapped 写法（如 ::ffff:192.168.1.1）：先校验 IPv4 段合法，再折算成两组十六进制。 */
  const v4tail = /:(\d{1,3}(\.\d{1,3}){3})$/.exec(body)
  if (v4tail !== null) {
    const v4 = v4tail[1].split('.').map(Number)
    if (v4.some((o) => o > 255)) return false
    const hi = (((v4[0] << 8) + v4[1]) >>> 0).toString(16)
    const lo = (((v4[2] << 8) + v4[3]) >>> 0).toString(16)
    body = body.slice(0, v4tail.index + 1) + hi + ':' + lo
  }
  const halves = body.split('::')
  if (halves.length > 2) return false /* 多个 :: 非法（如 a::b::c） */
  /** @param {string} g */
  const groupOk = (g) => /^[0-9a-fA-F]{1,4}$/.test(g)
  if (halves.length === 1) {
    /* 无缩写：必须恰好 8 组，每组 1-4 位十六进制（挡住 12345 这种超长组）。 */
    const groups = halves[0].split(':')
    return groups.length === 8 && groups.every(groupOk)
  }
  const left = halves[0] === '' ? [] : halves[0].split(':')
  const right = halves[1] === '' ? [] : halves[1].split(':')
  if (!left.every(groupOk) || !right.every(groupOk)) return false
  /* :: 至少补 1 组，且总组数不超过 8。 */
  return left.length + right.length < 8
}

/** 把 IPv6 展开成 8 组十六进制（只用于取前 4 组算 /64，不追求完全严谨）。
    第 6 轮 B4：必须压掉前导零并统一小写，否则同一个 /64 的
    `2001:db8::1` 与 `2001:0db8:0000::1` 会算出两个不同的网段串，
    面板左侧凭空多出一个假网段、资产归属分裂。
 * @param {unknown} ip IPv6 地址。
 * @returns {string[]} 展开的 8 组小写十六进制地址。
 */
export function expandIpv6(ip) {
  const text = String(ip || '').trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '')
  /* 点分 IPv4-mapped 尾巴（::ffff:127.0.0.1）必须先折算成两组十六进制，
     否则会按 ':' 切成 5 段、展开成 8 组无意义的数。 */
  let body = text
  const v4tail = /:(\d{1,3}(\.\d{1,3}){3})$/.exec(body)
  if (v4tail !== null) {
    const v4 = v4tail[1].split('.').map(Number)
    if (!v4.some((o) => o > 255)) {
      const hi = ((v4[0] << 8) + v4[1]).toString(16)
      const lo = ((v4[2] << 8) + v4[3]).toString(16)
      body = body.slice(0, v4tail.index + 1) + hi + ':' + lo
    }
  }
  const [head, tail] = body.split('::')
  const left = head === '' ? [] : head.split(':')
  const right = tail === undefined || tail === '' ? [] : tail.split(':')
  const missing = 8 - left.length - right.length
  const groups = left.concat(new Array(Math.max(missing, 0)).fill('0')).concat(right)
  return groups.map((g) => {
    if (g === '') return '0'
    const n = parseInt(g, 16)
    return Number.isFinite(n) ? n.toString(16) : g.toLowerCase()
  })
}

/**
 * 这个 IP 属于哪个"段"（资产测绘左侧按 C 段分组）。
 *   · IPv4 → 前三段 + .0/24（保持原行为）；
 *   · IPv6 → 前四组 + ::/64（IPv6 的"一个网段"就是 /64，与 IPv4 的 /24 对应）；
 *   · 认不出来 → 返回原文，绝不拼出一个像 `2001:db8::1.0/24` 这种四不像。
 *     不能一律 split('.') 拼 ".0/24"：IPv6 资产会得到脏 CIDR，
 *     面板左侧就多出一个假网段、资产归属也错。
 * @param {unknown} ip 原始地址。
 * @returns {string} CIDR 或无法识别时的原始文本。
 */
export const cidrOf = (ip) => {
  const text = String(ip || '').trim()
  /* 第 4 轮 P2：还要过 ipToInt 的 <=255 校验，否则 999.999.999.999 会拼出伪造 /24。 */
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text) && ipToInt(text) !== null) {
    return text.split('.').slice(0, 3).join('.') + '.0/24'
  }
  if (isIpv6(text)) {
    const groups = expandIpv6(text)
    /* r7fix7：::ffff:a.b.c.d 是 IPv4 映射地址，应按 IPv4 /24 归段（与 scopeOfIp 一致），
       否则所有映射地址都会挤进同一个 0:0:0:0::/64。 */
    if (groups.length === 8 && groups.slice(0, 5).every((x) => x === '0') && groups[5] === 'ffff') {
      const hi = parseInt(groups[6], 16)
      const lo = parseInt(groups[7], 16)
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return [hi >> 8, hi & 0xff, lo >> 8].join('.') + '.0/24'
      }
    }
    const head = groups.slice(0, 4).join(':')
    return (head === '0:0:0:0' ? '::' : head + '::') + '/64'
  }
  return text
}

/**
 * 判断 IP 属于内网还是外网（面板按它分组「内网 C 段 / 外网 C 段」）。
 *   · IPv4：10/8、192.168/16、127/8、169.254/16、172.16-31/12、100.64-127/10（CGNAT）；
 *   · IPv6：ULA（fc00::/7）与链路本地（fe80::/10）算内网；
 *   · IPv4-mapped 的 ::ffff:a.b.c.d 剥壳后按 IPv4 判。
 * @param {unknown} ip 待判定地址。
 * @returns {'internal'|'external'} 网络范围类别。
 */
export function scopeOfIp(ip) {
  /* 第 6 轮 B4：先把方括号与 zone id 剥掉，否则 `[::1]` / `fe80::1%eth0`
     一条规则都命不中，回环地址被判成外网。
     再按展开后的 8 组判：::/::1、ULA(fc00::/7)、链路本地(fe80::/10)、IPv4-mapped。 */
  let s = String(ip || '').trim().toLowerCase()
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1)
  s = s.replace(/%.*$/, '')
  if (isIpv6(s)) {
    const g = expandIpv6(s)
    if (g.every((x) => x === '0')) return 'internal'           // ::
    if (g.slice(0, 7).every((x) => x === '0') && g[7] === '1') return 'internal' // ::1
    /* ::ffff:a.b.c.d（点分）与 ::ffff:xxxx:xxxx（十六进制）两种映射写法。 */
    if (g.slice(0, 5).every((x) => x === '0') && g[5] === 'ffff') {
      const hi = parseInt(g[6], 16)
      const lo = parseInt(g[7], 16)
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const v4 = [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.')
        return scopeOfIp(v4)
      }
    }
    const first = parseInt(g[0], 16)
    if (Number.isFinite(first)) {
      if ((first & 0xfe00) === 0xfc00) return 'internal'   // fc00::/7
      if ((first & 0xffc0) === 0xfe80) return 'internal'   // fe80::/10
    }
    return 'external'
  }
  const mapped = /^::ffff:(\d{1,3}(\.\d{1,3}){3})$/i.exec(s)
  if (mapped !== null) return scopeOfIp(mapped[1])
  if (/^(10\.|192\.168\.|127\.|169\.254\.)/.test(s)) return 'internal'
  const m = /^172\.(\d{1,3})\./.exec(s)
  if (m !== null) {
    const n = Number(m[1])
    if (n >= 16 && n <= 31) return 'internal'
  }
  const c = /^100\.(\d{1,3})\./.exec(s)
  if (c !== null) {
    const n = Number(c[1])
    if (n >= 64 && n <= 127) return 'internal'
  }
  return 'external'
}

/** 把任意名字归一化成 slug（全小写、非字母数字转短横线）。
 * @param {unknown} name 原始名称。
 * @returns {string} 稳定 slug。
 */
/* 碰撞修复：字面连字符 '-' 与空格/标点分隔符以前都被归一化成同一个 '-'，
   导致 'ACME 集团' 和 'acme-集团' 算出同一个 id。这里先用控制字符把字面
   '-' 保护起来，分隔符照常转 '-'，最后把字面 '-' 落到下划线 '_'，两类输入不再撞。 */
const SLUG_LITERAL_HYPHEN = '\u0001'
/* 旧口径（1.3.0 之前）：所有非字母数字折叠成 '-'。新口径把字面 '-' 变成 '_'，
   于是同一个名字在新旧版本里会得到不同 id。openEngagement 用它做旧目录回退，
   避免升级后「同名再开」另建一个空靶标、数据分裂。 */
/**
 * @param {unknown} name 原始名称。
 * @returns {string} 兼容旧目录规则的 slug。
 */
export function legacySlugify(name) {
  const s = String(name || '').trim().toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  return s === '' ? 'engagement-' + Date.now() : s
}

/**
 * @param {unknown} name 原始名称。
 * @returns {string} 新版 slug。
 */
export function slugify(name) {
  let s = String(name || '').trim().toLowerCase().replace(/-/g, SLUG_LITERAL_HYPHEN)
  s = s.replace(new RegExp('[^\\p{L}\\p{N}' + SLUG_LITERAL_HYPHEN + ']+', 'gu'), '-')
    .replace(/^-+|-+$/g, '')
    .replace(new RegExp(SLUG_LITERAL_HYPHEN, 'g'), '_')
  return s === '' ? 'engagement-' + Date.now() : s
}

/**
 * 把目标（IP / URL / C 段）归一化成攻击文件目录名。
 *  · IP 或 ip:port → 只取 IP（同一 IP 的多个端口归一个文件夹）
 *  · URL → 只取 host（去掉协议、端口、路径）
 *  · C 段 10.0.0.0/24 → 10.0.0.0_24
 * @param {unknown} target 目标文本。
 * @returns {string} 安全目录名。
 */
export function slugTarget(target) {
  const raw = String(target || '').trim()
  if (raw === '') return 'unknown'
  const ipMatch = /^(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/.exec(raw)
  if (ipMatch !== null) return ipMatch[1]
  const urlMatch = /^https?:\/\/([^/?#]+)/i.exec(raw)
  const hostPort = urlMatch !== null ? urlMatch[1] : raw
  const host = hostPort.replace(/:(\d+)$/, '')
  return host.replace(/[^\w.\-]/g, '_').replace(/_+$/, '') || 'unknown'
}

/** 生成知识库条目的稳定标识：组件 + 编号/标题，便于智能体直接引用。
 * @param {unknown} title 条目标题。
 * @param {unknown} cve CVE 编号。
 * @returns {string} 稳定 slug。
 */
export function slugPoc(title, cve) {
  const t = String(title || '').trim()
  const c = String(cve || '').trim()
  /* 标题里往往已经写了 CVE，别再拼一遍（否则 code 会变成 xxx-cve-2023-21839-cve-2023-21839） */
  /** @param {string} s */
  const flat = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '')
  const base = (c !== '' && !flat(t).includes(flat(c))) ? c + ' ' + t : t
  const slug = base.toLowerCase()
    .replace(/cve[-_ ]?(\d{4})[-_ ]?(\d+)/g, 'cve-$1-$2')
    .replace(/[^\w\u4e00-\u9fa5.-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/, '')
  return slug === '' ? 'poc-' + Date.now() : slug
}

/** 按语言给正文一个合适的文件名（智能体可以直接照着运行）。
 * @param {unknown} title 标题。
 * @param {unknown} kind 内容类型。
 * @param {unknown} language 实现语言。
 * @returns {string} 建议文件名。
 */
export function defaultPocFilename(title, kind, language) {
  const ext = {
    python: 'py', py: 'py', go: 'go', java: 'java', bash: 'sh', sh: 'sh', shell: 'sh',
    js: 'js', node: 'js', php: 'php', ruby: 'rb', powershell: 'ps1', http: 'http', nuclei: 'yaml', yaml: 'yaml',
  }[String(language || '').toLowerCase()]
  if (ext) return 'poc.' + ext
  if (kind === 'template') return 'poc.yaml'
  return 'poc.txt'
}

/** ISO 时间戳（统一出口，便于测试注入）。
 * @returns {string} ISO-8601 时间戳。
 */
export const nowIso = () => new Date().toISOString()
