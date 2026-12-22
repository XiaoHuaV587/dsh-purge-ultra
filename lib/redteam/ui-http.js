/**
 * RedTeam 控制台的 HTTP 边界工具（无 Cordis 依赖）。
 *
 * 统一承载请求体读取、JSON 响应、回环/代理头判定与同源校验；
 * ui.js 继续负责路由编排和业务 op 分派。
 */

/** @typedef {import('node:http').IncomingMessage} UIRequest */
/** @typedef {import('node:http').ServerResponse} UIResponse */

/** 请求体上限（资产导入可能较大）。 */
export const MAX_BODY_BYTES = 8 * 1024 * 1024

/** 必须与 lib/index.js 的 PROXY_HEADERS 保持一致，少一个头就是一个绕过口。 */
const PROXY_HEADERS = [
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip',
  'forwarded', 'via', 'cf-connecting-ip', 'true-client-ip', 'x-client-ip',
]

/** @param {unknown} value
 * @returns {boolean} */
export function isLoopbackAddress(value) {
  const remote = value ? String(value) : ''
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
}

/** Host 头必须是本机回环形式，挡住 DNS rebinding 与隧道改写 Host。 */
/** @param {unknown} value
 * @returns {boolean} */
export function isLoopbackHostHeader(value) {
  const host = typeof value === 'string' ? value : ''
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)
}

/** 隧道/反代转发头一律拒；本机浏览器直连不会带这些头。 */
/** @param {import('node:http').IncomingHttpHeaders | undefined} headers
 * @returns {boolean} */
export function hasProxyHeaders(headers) {
  const hdrs = headers || {}
  for (const name of PROXY_HEADERS) {
    const v = hdrs[name]
    if (v !== undefined && String(Array.isArray(v) ? v[0] : v).trim() !== '') return true
  }
  return false
}

/**
 * Origin 校验：缺失 / null / app:// 放行；其余必须与 Host 同源。
 * 回环地址不再无条件放行，避免 DNS rebinding 下攻击页与目标同源。
 * @param {string | undefined} origin
 * @param {string} host
 * @param {boolean} loopback
 * @returns {boolean}
 */
export function isOriginAllowed(origin, host, loopback) {
  if (origin === undefined || origin === '' || origin === 'null') return true
  if (typeof origin === 'string' && /^(app|dsh-app):/i.test(origin)) return true
  let originHost = null
  try { originHost = new URL(origin).host } catch { originHost = null }
  if (originHost === null) return loopback
  return originHost === host
}

/** POST 的 CSRF 自定义头校验；桌面端 app:// / dsh-app:// 自家页面兼容放行。 */
/** @param {import('node:http').IncomingHttpHeaders | undefined} headers
 * @returns {boolean} */
export function hasWriteClientTag(headers) {
  const hdrs = headers || {}
  const tag = hdrs['x-purge-ultra-client'] ?? hdrs['x-dsh-kernel-client'] ?? hdrs['x-dsh-purge-client']
  if (tag !== undefined) return true
  const origin = hdrs.origin
  return typeof origin === 'string' && /^(app|dsh-app):/i.test(origin)
}

/** 读取完整请求体；超过上限即中断。 */
/** @param {UIRequest} req
 * @returns {Promise<string>} */
export function readBody(req) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = []
    let size = 0
    let settled = false
    /** @type {(fn: (arg: any) => void, arg: any) => void} */
    const done = (fn, arg) => { if (!settled) { settled = true; fn(arg) } }
    req.on('data', (/** @type {Buffer} */ chunk) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        // destroy 带 Error → socket 立即 RST,client 不会继续发,端到端收尾。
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
export function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}
