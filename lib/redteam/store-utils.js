/**
 * Pure helpers extracted from the legacy redteam store-core monolith.
 *
 * This module has no SQLite, filesystem, host, or Cordis dependency. It only
 * normalizes values, keys, URLs, and Markdown report text so the store layer
 * can share one implementation without pulling database rules into the
 * reporting/validation boundary.
 */

/** 得分点分值规范化上限，口径与 addScoreHit 的 0 < points ≤ 1e6 对齐。 */
const MAX_POINT_VALUE = 1e6

/** 校验得分点分值：空值归 0；非有限数、负数、超大值直接抛错。 */
export function normalizePointValue(raw) {
  if (raw === undefined || raw === null || raw === '') return 0
  const n = Number(raw)
  if (!Number.isFinite(n)) {
    throw new Error('score point points invalid：必须是有限数字（收到 ' + JSON.stringify(raw) + '）')
  }
  if (n < 0) throw new Error('score point points invalid：不能为负（收到 ' + n + '）')
  if (n > MAX_POINT_VALUE) throw new Error('score point points invalid：不能超过 ' + MAX_POINT_VALUE + '（收到 ' + n + '）')
  return n
}

/** 目标归并：按站点/服务分组，丢掉路径、查询串和片段。 */
export function targetKey(target, fallbackIp) {
  const t = String(target || '').trim()
  if (t !== '') {
    const url = /^([a-z][a-z0-9+.-]*:\/\/[^/?#\s]+)/i.exec(t)
    if (url !== null) return url[1]
    const head = /^([^\s/?#]+)/.exec(t)
    if (head !== null) return head[1]
    return t
  }
  return fallbackIp || '(未指定目标)'
}

/** 安全解析 JSON 列；坏数据回退默认值。 */
export function parseJson(value, fallback) {
  try {
    const parsed = JSON.parse(value)
    return parsed === null || parsed === undefined ? fallback : parsed
  } catch { return fallback }
}

/** 把“拿到了什么”规范化成一行短标签：数组或分隔串 → 「A、B」。 */
export function normGained(value) {
  if (value === undefined || value === null) return null
  const parts = Array.isArray(value) ? value : String(value).split(/[,;，；]/)
  const out = parts.map((x) => String(x).trim()).filter(Boolean)
  return out.length > 0 ? out.join('、') : null
}

/** 统一条数上限：负数 / 0 / NaN 一律回默认值。 */
export function clampLimit(value, def, cap) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return def
  return Math.min(Math.floor(n), cap)
}

const SAFE_URL_RE = /^https?:\/\//i

/** URL 出口净化：只放行 http(s):// 或站内相对路径，拒绝协议相对外链。 */
export function isSafeUrl(value) {
  if (value === null || value === undefined) return false
  const s = String(value).trim()
  if (s === '') return false
  if (SAFE_URL_RE.test(s)) return true
  return s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\')
}

/** 非法 URL 净化为空串；空值保持空值语义。 */
export function safeUrl(value) {
  if (value === null || value === undefined) return value
  return isSafeUrl(value) ? value : ''
}

/** Markdown 表格单元格转义：挡换行、竖线和行首伪标题。 */
export function mdCell(value) {
  if (value === null || value === undefined) return ''
  return String(value)
    .replace(/\r\n?|\n/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/^(\s*)([#>+\-=])/, '$1\\$2')
}

/** 报告自由文本段落：只压平换行并挡掉伪造标题。 */
export function mdText(value) {
  if (value === null || value === undefined) return ''
  return String(value).replace(/\r\n?|\n/g, ' ')
}

/**
 * 把 scope_cidrs 归一化成数组。
 * engagement.yaml 里写标量时解析出来是字符串，老代码直接 `.join()` 会抛错。
 * @param {unknown} v - 数组、字符串或空值。
 * @returns {string[]} 去空白、去空项后的 CIDR/主机列表。
 */
export function asCidrList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean)
  if (v === null || v === undefined) return []
  const s = String(v).trim()
  if (!s) return []
  return s.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean)
}
