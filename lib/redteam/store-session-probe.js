/**
 * WebShell / 隧道会话总览与连通性探测。
 *
 * 模块不持有 RedteamStore 状态，也不直接导入 node:sqlite；数据库访问通过传入的 store 完成，
 * TCP 连接由依赖注入，便于保持边界模块可检查、可测试。
 */

/**
 * @typedef {Record<string, unknown>} Row
 */

/**
 * @typedef {(sql: string) => Statement} Prepare
 */

/**
 * @typedef {object} Statement
 * @property {(...params: unknown[]) => Row[]} all
 * @property {(...params: unknown[]) => Row} get
 */

/**
 * @typedef {object} ProbeDb
 * @property {Prepare} prepare
 */

/**
 * @typedef {object} SessionStore
 * @property {(id: string) => ProbeDb} db
 * @property {(id: string, filter?: object) => Row[]} listWebshells
 * @property {(id: string, filter?: object) => Row[]} listTunnels
 * @property {(id: string, webshellId: number|string, patch: object) => void} updateWebshell
 * @property {(id: string, tunnelId: number|string, patch: object) => void} updateTunnel
 */

/**
 * @typedef {(options: object) => import('node:net').Socket} TcpConnect
 */

/**
 * @typedef {object} SessionProbeDeps
 * @property {TcpConnect} tcpConnect
 * @property {Record<string, string>} tunnelEntryKinds
 * @property {(kind: unknown) => boolean} tunnelIsLegit
 * @property {(value: unknown) => string} safeUrl
 * @property {() => string} nowIso
 */

/**
 * @typedef {object} ProbeOptions
 * @property {number} [timeoutMs]
 */

/**
 * @typedef {object} ProbeOutput
 * @property {Row[]} webshells
 * @property {Row[]} tunnels
 * @property {string} checkedAt
 * @property {number} [total]
 * @property {number} [elapsedMs]
 * @property {number} [timeoutMs]
 */

/**
 * @param {SessionProbeDeps} deps
 */
export function createSessionProbe(deps) {
  const { tcpConnect, tunnelEntryKinds, tunnelIsLegit, safeUrl, nowIso } = deps

  /**
   * @param {SessionStore} store
   * @param {string} id
   * @returns {object}
   */
  function summary(store, id) {
    const db = store.db(id)
    const shells = db.prepare(`SELECT w.*, a.ip AS asset_ip FROM webshell w
      LEFT JOIN asset a ON a.id = w.asset_id ORDER BY w.id DESC`).all()
      .map((w) => Object.assign({}, w, { url: safeUrl(w.url) }))
    const tunnels = db.prepare(`SELECT t.*, a.ip AS asset_ip, w.url AS webshell_url FROM tunnel t
      LEFT JOIN asset a ON a.id = t.asset_id LEFT JOIN webshell w ON w.id = t.webshell_id ORDER BY t.id DESC`).all()
      .map((t) => Object.assign({}, t, {
        legit: tunnelIsLegit(t.entry_kind),
        entry_kind_label: tunnelEntryKinds[String(t.entry_kind)] || null,
        webshell_url: safeUrl(t.webshell_url),
      }))
    const creds = db.prepare('SELECT COUNT(*) AS n FROM credential').get()
    const access = db.prepare('SELECT COUNT(*) AS n FROM access_session').get()
    return {
      webshells: shells, tunnels,
      totals: {
        webshells: shells.length,
        webshellsOnline: shells.filter((s) => s.status === 'online').length,
        tunnels: tunnels.length,
        tunnelsActive: tunnels.filter((s) => s.status === 'active').length,
        /* 只有跨越靶标边界的通道才算突破凭证（自己 VPS/自建服务器上开的不算） */
        tunnelsLegit: tunnels.filter((s) => s.legit === true).length,
        tunnelsSelfOnly: tunnels.filter((s) => s.legit === false).length,
        credentials: creds ? creds.n : 0,
        access: access ? access.n : 0,
      },
    }
  }

  /**
   * @param {SessionStore} store
   * @param {string} id
   * @param {ProbeOptions} options
   * @returns {Promise<ProbeOutput>}
   */
  async function probe(store, id, options = {}) {
    const timeout = Math.min(Math.max(Number(options.timeoutMs) || 6000, 1000), 20000)
    const out = /** @type {ProbeOutput} */ ({ webshells: [], tunnels: [], checkedAt: nowIso() })
    const startedAll = Date.now()

    /* 以前是串行 for-await：每条最多等 timeout（6s），10 条就要 60s，
       前端 30s 默认超时必然「请求超时」，结果全丢、页面也不刷新。
       现在并发探测（限 8 路），总耗时约等于最慢的一条。 */
    /**
     * @param {Row} s
     * @returns {Promise<Row>}
     */
    const probeOneShell = async (s) => {
      const started = Date.now()
      let status = 'offline'
      let note = ''
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeout)
        /* 第 4 轮 P2：fetch 抛错时以前走不到 clearTimeout，定时器泄漏（abort 后空触发，拖住进程退出）。
           用 finally 保证无论成败都清掉。 */
        try {
          const res = await fetch(String(s.url), { method: 'GET', redirect: 'manual', signal: controller.signal })
          /* 404 = 马已被删/路径已改，判 offline，别让面板显示"在线"误导复用；
             401/403 可能是 WAF/认证，服务还在，仍算 online，note 里带状态码可查。 */
          status = res.status === 404 ? 'offline' : (res.status < 500 ? 'online' : 'offline')
          note = `HTTP ${res.status}`
        } finally {
          clearTimeout(timer)
        }
      } catch (error) {
        const e = /** @type {any} */ (error)
        note = e && e.name === 'AbortError' ? `超时 >${timeout}ms` : String((e && e.message) || e).slice(0, 160)
      }
      const latency = Date.now() - started
      try {
        store.updateWebshell(id, Number(s.id), { status, last_check: nowIso(), latency_ms: latency, check_note: note })
      } catch { /* ignore */ }
      return { id: s.id, url: safeUrl(s.url), status, note, latency_ms: latency }
    }

    /**
     * @param {Row} t
     * @returns {Promise<Row>}
     */
    const probeOneTunnel = async (t) => {
      const target = String(t.listen || '').replace(/^socks5:\/\//, '').replace(/^https?:\/\//, '')
      const started = Date.now()
      let status = 'down'
      let note = ''
      if (target === '') {
        note = '缺少 listen 地址，无法探测'
      } else {
        /* IPv6 写法 [::1]:1080 要先剥方括号：lastIndexOf(':') 会把 host 拆成
           "[::1]"（带括号），tcpConnect 按主机名解析失败，IPv6 隧道永远判 down。 */
        const bracket = /^\[([^\]]+)\]:(\d+)$/.exec(target)
        let host
        let port
        if (bracket) {
          host = bracket[1]
          port = Number(bracket[2])
        } else {
          const idx = target.lastIndexOf(':')
          host = idx > 0 ? target.slice(0, idx) : '127.0.0.1'
          port = Number(idx > 0 ? target.slice(idx + 1) : target)
        }
        /* 第 4 轮 P2：补上上界 65535。以前 99999 这类端口能过校验，net.connect 同步抛
           ERR_SOCKET_BAD_PORT，又在 Promise 执行器里没人接，整个 probeSessions 直接中断。 */
        if (!Number.isInteger(port) || port <= 0 || port > 65535) {
          note = `无法解析端口：${String(t.listen)}`
        } else {
          note = await new Promise((resolve) => {
            let done = false
            let socket
            try { socket = tcpConnect({ host, port }) }
            catch (error) {
              const e = /** @type {any} */ (error)
              resolve(String((e && e.code) || (e && e.message) || e).slice(0, 120)); return
            }
            /**
             * @param {boolean} ok
             * @param {string} text
             */
            const finish = (ok, text) => {
              if (done) return
              done = true
              try { socket.destroy() } catch { /* ignore */ }
              resolve(ok ? '' : text)
            }
            socket.setTimeout(timeout)
            socket.on('connect', () => { status = 'active'; finish(true, '') })
            socket.on('timeout', () => { finish(false, `超时 >${timeout}ms`) })
            socket.on('error', (error) => {
              const e = /** @type {any} */ (error)
              finish(false, String((e && e.code) || (e && e.message) || e).slice(0, 120))
            })
          })
        }
      }
      const latency = Date.now() - started
      try {
        store.updateTunnel(id, Number(t.id), { status, last_check: nowIso(), latency_ms: latency, check_note: note })
      } catch { /* ignore */ }
      return { id: t.id, kind: t.kind, listen: t.listen, status, note, latency_ms: latency }
    }

    const shellsIn = store.listWebshells(id, { limit: 500 })
    const tunnelsIn = store.listTunnels(id, { limit: 500 })
    /* 总体上限：即使有 500 条也不会超过 ~timeout + 少量排队，避免前端超时丢结果 */
    /**
     * @template T
     * @param {T[]} list
     * @param {(item: T) => Promise<Row>} fn
     * @param {number} concurrency
     * @returns {Promise<Row[]>}
     */
    const runWithLimit = async (list, fn, concurrency = 8) => {
      /** @type {Row[]} */
      const results = []
      let cursor = 0
      const workers = Array.from({ length: Math.min(concurrency, list.length || 0) }, async () => {
        while (cursor < list.length) {
          const i = cursor
          cursor += 1
          results[i] = await fn(list[i])
        }
      })
      await Promise.all(workers)
      return results
    }
    out.webshells = await runWithLimit(shellsIn, probeOneShell)
    out.tunnels = await runWithLimit(tunnelsIn, probeOneTunnel)
    out.total = out.webshells.length + out.tunnels.length
    out.elapsedMs = Date.now() - startedAll
    out.timeoutMs = timeout
    return out
  }

  return { summary, probe }
}
