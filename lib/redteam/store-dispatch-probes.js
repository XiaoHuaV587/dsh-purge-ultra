/**
 * RedTeam 异步分派子域：会话连通性与目标端口探测。
 *
 * 从 store-core.dispatchAsync 抽出的网络探测分支；返回结构、错误口径与
 * 持久化/只读 dryRun 语义保持不变，不处理其它 op（返回 undefined）。
 */
import { tcpScan, persistScan, SCAN_LIMITS } from './active-scan.js'

/** @param {unknown} error
 * @returns {string} */
function errorText(error) {
  return error && (/** @type {{ message?: string }} */ (error)).message
    ? (/** @type {{ message?: string }} */ (error)).message
    : String(error)
}

/**
 * @param {any} store RedteamStore 实例。
 * @param {Record<string, any>} req 原始请求。
 * @returns {Promise<any>} 命中时返回可 JSON 序列化的结果，否则 undefined。
 */
export async function dispatchProbeOps(store, req) {
  if (req.op === 'probeSessions') {
    try {
      const id = (typeof req.engagement === 'string' && req.engagement.trim())
        || (typeof store.activeEngagementId === 'function' ? store.activeEngagementId() : '')
      if (!id) return { ok: true, items: [], note: '还没有靶标' }
      const wantsScan = Array.isArray(req.targets) && req.targets.length > 0
      const probeNote = wantsScan
        ? { note: "只检查已建立的会话/隧道，不扫描 targets；主动扫描用 probeTargets（内置 TCP connect），或 bash 跑 fscan/nuclei/nmap" }
        : {}
      const result = await store.probeSessions(id, req)
      return Object.assign({ ok: true }, result, probeNote)
    } catch (error) {
      return { ok: false, error: errorText(error) }
    }
  }
  if (req.op === 'probeTargets') {
    try {
      const id = (typeof req.engagement === 'string' && req.engagement.trim())
        || (typeof store.activeEngagementId === 'function' ? store.activeEngagementId() : '')
      if (!id) return { ok: false, error: '先选择或创建一个靶标' }
      const r = await tcpScan({
        targets: req.targets || req.target || req.cidr,
        ports: req.ports,
        timeout: req.timeout,
        concurrency: req.concurrency,
      })
      if (r.ok !== true) return { ok: false, error: r.error, limits: SCAN_LIMITS }
      const persisted = req.dryRun === true ? null : persistScan(/** @type {Parameters<typeof persistScan>[0]} */ (store), id, r.results, { tool: 'purge-ultra-scan' })
      return {
        ok: true,
        engagement: id,
        stats: r.stats,
        persisted,
        results: r.results.slice(0, 200),
        truncatedResults: Math.max(0, r.results.length - 200),
        limits: SCAN_LIMITS,
      }
    } catch (error) {
      return { ok: false, error: errorText(error) }
    }
  }
  return undefined
}
