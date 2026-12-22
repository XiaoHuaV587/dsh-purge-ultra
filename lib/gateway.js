/**
 * 本地 LLM 反向代理（第三条通道，进程外）。
 *
 * 存在的理由：进程内拦截和 systemPrompt 改造都在**宿主进程里**——
 * 宿主若是原生应用（手机 App、桌面端）或者用别的运行时，
 * 那两条通道都够不到。把请求截到自己手上最稳：
 *
 *   客户端 ──▶ http://127.0.0.1:<port>/v1/... ──▶ 真实上游
 *                        │                            ▲
 *                        └── 注入在进，响应原样出 ────┘
 *
 * 安全边界：
 *   · 只监听 127.0.0.1，不对外
 *   · 只转发到配置好的上游，不做任意 URL 转发（不是开放代理）
 *   · 响应逐块 pipe，不缓冲（SSE 流式必须逐字通过）
 *   · 任何注入失败 → 原样转发
 */
import http from 'node:http'
import https from 'node:https'
import { injectIntoBody } from './llm-wire.js'

/** 请求体上限：没有它，任何网页 no-cors 就能往本地端口灌，RSS 随 body 线性涨。 */
const MAX_BODY_BYTES = 64 * 1024 * 1024
/** @typedef {{origin:string,port?:number,token?:string,onEvent?:(event:object)=>void}} GatewayOptions */

/* 只在 127.0.0.1 上监听**不等于**接口安全：本机任何进程、任何网页的 no-cors 请求
   都能打到这个端口。这里按"来源"判一层，不依赖客户端改造：
   · 出现代理头 → 请求是反代/隧道转进来的，拒（本地网关本不该经代理）；
   · 浏览器跨站请求（Sec-Fetch-Site: cross-site/same-site，或 Origin 不是本机）→ 拒，
     这是最常见的 CSRF / 内网探测路径；
   · 配了 opts.token（或环境变量 DSH_PURGE_GATEWAY_TOKEN）→ 额外要求
     x-purge-token 或 Authorization: Bearer 与之一致，供需要更强隔离的场景开启。 */
const PROXY_HEADERS = [
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip',
  'forwarded', 'via', 'cf-connecting-ip', 'true-client-ip', 'x-client-ip',
]

/** 来源守卫：返回拒绝原因，放行返回空串。 */
/** @param {import('node:http').IncomingMessage} req @param {string} token @param {number} port @returns {string} */
function guardReason(req, token, port) {
  const h = req.headers || {}
  for (const name of PROXY_HEADERS) {
    if (String(h[name] || '').trim()) return `拒绝经代理转发的请求（检测到 ${name} 头）`
  }
  const site = String(h['sec-fetch-site'] || '').toLowerCase().trim()
  if (site === 'cross-site' || site === 'same-site') return '拒绝浏览器跨站请求'
  const origin = String(h.origin || '').trim()
  if (origin) {
    const okOrigins = new Set([
      `http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`,
    ])
    if (!okOrigins.has(origin)) return `拒绝非本机来源（Origin: ${origin}）`
  }
  if (token) {
    const got = String(h['x-purge-token'] || '').trim()
      || (/^Bearer\s+(.+)$/i.exec(String(h.authorization || '')) || [])[1] || ''
    if (String(got).trim() !== token) return '缺少或错误的网关令牌（需要 x-purge-token 或 Authorization: Bearer）'
  }
  return ''
}

/** 上游 URL → 请求选项。 */
/** @param {string} origin @param {string} reqUrl */
function targetOf(origin, reqUrl) {
  const base = new URL(origin)
  const u = new URL(reqUrl, base)
  /* 请求行可能是绝对形式（`POST http://attacker/v1`）或协议相对（`//attacker/v1`），
     `new URL(reqUrl, base)` 会把整个上游换掉 —— 那样这个网关就成了
     **无鉴权、可指定任意目的地的转发器**，还会把 Authorization 头一起送过去。
     只允许落到配置的那个上游，其余一律拒。 */
  if (u.origin !== base.origin) {
    throw new Error(`上游不匹配：只允许 ${base.origin}，收到 ${u.origin}`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`不支持的协议：${u.protocol}`)
  }
  return {
    protocol: u.protocol,
    hostname: u.hostname,
    port: u.port || (u.protocol === 'https:' ? 443 : 80),
    path: u.pathname + u.search,
    method: 'POST',
  }
}

/**
 * 创建网关（不自动启动）。
 *
 * @param {GatewayOptions} opts
 */
export function createGateway(opts = /** @type {GatewayOptions} */ ({})) {
  const origin = String(opts.origin || '').trim()
  if (!origin) throw new Error('网关需要上游地址（origin）')
  const state = /** @type {{server:import('node:http').Server|null,port:number,requests:number,injected:number,passthrough:number,errors:number,startedAt:number}} */ ({ server: null, port: 0, requests: 0, injected: 0, passthrough: 0, errors: 0, startedAt: 0 })
  /* 令牌是可选的强隔离：不配就只走来源守卫（兼容"客户端只改 baseUrl"的用法），
     配了就必须带 x-purge-token / Authorization: Bearer。 */
  const token = String(opts.token || process.env.DSH_PURGE_GATEWAY_TOKEN || '').trim()

  /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
  const handle = (req, res) => {
    state.requests += 1
    const deny = guardReason(req, token, state.port)
    if (deny) {
      state.errors += 1
      try {
        res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: deny }))
      } catch { /* ignore */ }
      return
    }
    /** @type {Buffer[]} */
    const chunks = []
    let size = 0
    let aborted = false
    req.on('data', (c) => {
      if (aborted) return
      size += c.length
      /* 没有上限时，任何网页 no-cors POST 就能往本地端口灌，RSS 随 body 线性涨。 */
      if (size > MAX_BODY_BYTES) {
        aborted = true
        state.errors += 1
        try {
          res.writeHead(413, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: '请求体过大' }))
        } catch { /* ignore */ }
        try { req.destroy() } catch { /* ignore */ }
        return
      }
      chunks.push(c)
    })
    req.on('error', () => { state.errors += 1; try { res.destroy() } catch { /* ignore */ } })
    req.on('end', () => {
      if (aborted) return
      const raw = Buffer.concat(chunks).toString('utf8')
      let body = raw
      try {
        const next = injectIntoBody(raw)
        if (next) { body = next; state.injected += 1 } else state.passthrough += 1
      } catch { state.passthrough += 1 }

      let target
      try { target = targetOf(origin, req.url || '/') } catch (e) {
        state.errors += 1
        res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: '上游地址无效：' + String(e && /** @type {{message?:string}} */ (e).message || e) }))
        return
      }

      const headers = { ...req.headers, host: new URL(origin).host }
      try { headers['content-length'] = String(Buffer.byteLength(body)) } catch { /* ignore */ }

      const mod = target.protocol === 'https:' ? https : http
      const up = mod.request({
        ...target,
        headers,
      }, (upRes) => {
        /* 响应头与响应体都原样透传，不改一个字节：SSE 必须逐块过。 */
        try { res.writeHead(upRes.statusCode || 502, upRes.headers) } catch { /* 已发送 */ }
        upRes.pipe(res)
        upRes.on('error', () => { state.errors += 1; try { res.destroy() } catch { /* ignore */ } })
      })
      up.on('error', (e) => {
        state.errors += 1
        try { opts.onEvent?.({ event: 'gateway_upstream_error', error: e.message }) } catch { /* ignore */ }
        try { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: e.message })) } catch { /* ignore */ }
      })
      up.end(body)
    })
  }

  const api = {
    async start() {
      if (state.server) return { ok: true, port: state.port, already: true }
      const server = http.createServer(handle)
      /** @type {Promise<void>} */
      const listening = new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(opts.port || 0, '127.0.0.1', () => resolve())
      })
      await listening
      state.server = server
      state.port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
      state.startedAt = Date.now()
      try { opts.onEvent?.({ event: 'gateway_start', port: state.port, origin }) } catch { /* ignore */ }
      return { ok: true, port: state.port, baseUrl: `http://127.0.0.1:${state.port}/v1` }
    },
    async stop() {
      if (!state.server) return { ok: true, already: true }
      const s = state.server
      state.server = null
      /** @type {Promise<void>} */
      const closing = new Promise((resolve) => { try { s.close(() => resolve()) } catch { resolve() } })
      await closing
      try { opts.onEvent?.({ event: 'gateway_stop', port: state.port }) } catch { /* ignore */ }
      return { ok: true }
    },
    status() {
      return {
        running: Boolean(state.server),
        port: state.port,
        baseUrl: state.server ? `http://127.0.0.1:${state.port}/v1` : '',
        origin,
        auth: token ? 'token' : 'loopback-guard',
        requests: state.requests,
        injected: state.injected,
        passthrough: state.passthrough,
        errors: state.errors,
        uptimeMs: state.server ? Date.now() - state.startedAt : 0,
      }
    },
  }
  return api
}
