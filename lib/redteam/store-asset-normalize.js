/**
 * 资产 / 提示词 / POC 模板的纯规范化与二进制尺寸解析 helper。
 *
 * 这里不持有 SQLite 句柄，不读写文件，不访问宿主或 Cordis；输入是纯值，输出也是纯值。
 * 这样 store-core 可以继续负责数据库句柄、事务和业务状态，而规范化口径单独回归。
 */
import { createHash } from 'node:crypto'
import { ipToInt, isIpv6, expandIpv6 } from './ip-utils.js'

/**
 * 提示词内容指纹。
 * @param {string|number|null|undefined} text - 待指纹化的文本；空值按空字符串处理。
 * @returns {string} 12 位小写 hex 指纹。
 */
export function promptHash(text) {
  return createHash('sha1').update(String(text === undefined || text === null ? '' : text).trim()).digest('hex').slice(0, 12)
}

/**
 * 从图片字节里读出尺寸（PNG / JPEG / WebP），读不出返回 `{ width: null, height: null }`。
 * @param {Buffer} buf - 图片字节。
 * @returns {{ width: number|null, height: number|null }}
 */
export function pngSize(buf) {
  try {
    if (buf.length > 24 && buf.slice(1, 4).toString('latin1') === 'PNG') {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    }
    if (buf.length > 4 && buf[0] === 0xFF && buf[1] === 0xD8) {
      let i = 2
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xFF) { i += 1; continue }
        const marker = buf[i + 1]
        const len = buf.readUInt16BE(i + 2)
        if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
          return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) }
        }
        i += 2 + len
      }
    }
    if (buf.length > 30 && buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') {
      const fmt = buf.slice(12, 16).toString('latin1')
      if (fmt === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) }
      if (fmt === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3FFF, height: buf.readUInt16LE(28) & 0x3FFF }
    }
  } catch { /* 尺寸读不出不影响入库 */ }
  return { width: null, height: null }
}

/** @type {Record<string, string[]>} */
const TEMPLATE_CATEGORY_KEYWORDS = {
  rce: ['rce', 'ssti', 'command-injection', 'code-execution'],
  deserialization: ['deserial', 'fastjson', 'shiro', 'jackson', 'log4j', 'weblogic'],
  'file-upload': ['upload'],
  sqli: ['sqli', 'sql-injection'],
  unauthorized: ['unauth', 'no-auth', 'unauthenticated', 'default-login'],
  'auth-bypass': ['auth-bypass', 'bypass', 'jwt', 'open-redirect'],
  'weak-password': ['brute', 'brute-force', 'default-login', 'weak-password'],
  ssrf: ['ssrf'],
  xxe: ['xxe'],
  'path-traversal': ['traversal', 'lfi', 'path-traversal', 'file-inclusion', 'rfi'],
  'info-leak': ['exposure', 'disclosure', 'info-leak'],
  privesc: ['privilege', 'privesc', 'escalation'],
  tunnel: ['tunnel', 'proxy', 'socks'],
  other: [],
}

/**
 * 判断 nuclei 模板路径/名称/标签文本是否命中 POC 归类。
 * @param {string} tp - 模板相对路径。
 * @param {string} hay - 已小写的 path+name+tags 搜索文本。
 * @param {string} cat - POC 归类码；未知归类退回第一级目录匹配。
 * @returns {boolean}
 */
export function templateMatchesCategory(tp, hay, cat) {
  const kws = Object.prototype.hasOwnProperty.call(TEMPLATE_CATEGORY_KEYWORDS, cat)
    ? TEMPLATE_CATEGORY_KEYWORDS[cat]
    : null
  if (kws !== null) {
    if (kws.length === 0) return true // other：不做归类收窄
    return kws.some((k) => hay.includes(k))
  }
  // 未知归类：退回 nuclei 第一级目录匹配，兼容直接传 http/dns 的旧用法。
  const seg = String(tp || '').replace(/\\/g, '/').split('/')
  return seg.length > 1 && seg[0] === cat
}

/**
 * 资产 IP 归一：去空白、方括号和端口；IPv6 压缩/展开/大小写等价形式落到同一身份键。
 * @param {string|number|null|undefined} value - 原始资产 IP 或主机文本。
 * @returns {string} 归一后的 IP；无法识别时返回空字符串。
 */
export function normalizeAssetIp(value) {
  let text = String(value == null ? '' : value).trim()
  if (!text) return ''
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1).trim()
  /* 10.0.0.5:8080 —— 端口属于 ports 表，这里只保留主机部分 */
  const v4port = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(text)
  if (v4port && Number(v4port[2]) > 0 && Number(v4port[2]) <= 65535) text = v4port[1]
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text) && ipToInt(text) !== null) return text
  if (isIpv6(text)) {
    /* IPv6 文本等价形式必须落到同一身份键：压缩/展开、大小写和前导零
       不应制造重复资产。zone id（如 %eth0）保留并单独归一为小写，避免
       不同接口作用域的链路本地地址被错误合并。 */
    const zoneAt = text.indexOf('%')
    const zone = zoneAt >= 0 ? text.slice(zoneAt + 1).toLowerCase() : ''
    if (zoneAt >= 0 && (!zone || /[\s%\[\]]/.test(zone))) return ''
    const address = zoneAt >= 0 ? text.slice(0, zoneAt) : text
    const groups = expandIpv6(address).map((part) => Number.parseInt(part, 16).toString(16))
    let bestStart = -1
    let bestLength = 1
    for (let i = 0; i < groups.length;) {
      if (groups[i] !== '0') { i++; continue }
      let end = i
      while (end < groups.length && groups[end] === '0') end++
      if (end - i > bestLength) { bestStart = i; bestLength = end - i }
      i = end
    }
    let canonical
    if (bestStart < 0) canonical = groups.join(':')
    else {
      const left = groups.slice(0, bestStart).join(':')
      const right = groups.slice(bestStart + bestLength).join(':')
      canonical = `${left}::${right}`
    }
    return canonical + (zone ? `%${zone}` : '')
  }
  return ''
}

/**
 * DNS 名称不区分大小写，末尾根点也不改变身份。
 * @param {string|null|undefined} value - 原始主机名。
 * @returns {string} 归一后的小写主机名；空值返回空字符串。
 */
export function normalizeAssetName(value) {
  const text = String(value == null ? '' : value).trim()
  if (!text) return ''
  return text.replace(/\.+$/, '').toLowerCase()
}

/**
 * 只接受“确实包含这个 ip”的 IPv4 网段；否则返回空串，由调用方回落 `cidrOf(ip)`。
 * @param {string} cidr - 显式网段文本。
 * @param {string} ip - 资产 IP。
 * @returns {string} 命中的规范化网段；不合法或不包含时返回空字符串。
 */
export function cidrContaining(cidr, ip) {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(String(cidr || '').trim())
  const addr = ipToInt(ip)
  if (!m || addr === null) return ''
  const base = ipToInt(m[1])
  const bits = Number(m[2])
  if (base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return ''
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  return ((addr & mask) >>> 0) === ((base & mask) >>> 0) ? `${m[1]}/${bits}` : ''
}
