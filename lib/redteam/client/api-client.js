    /** 是否在「全面浏览」独立窗口里（URL hash 标记，复用同一套界面代码）。 */
    const isFullWindow = () => {
      try { return String(window.location.hash || '') === '#redteam-full' } catch { return false }
    }

    /* 慢操作给足时间，其余 30s 就断：以前没有超时，宿主侧一卡，按钮就永远灰着。 */
    const SLOW_OPS = new Set(['pocImport', 'exportBundle', 'exportBackups', 'pruneBackups', 'updateApply', 'reapply', 'revertAll', 'toolkitInstall', 'import', 'probeSessions'])
    /* 扫描类按规模走，不设固定上限：网段一大 5 分钟根本不够，
       前端 abort 掉只会让人看着"超时"却不知道服务端还在扫。 */
    const SCAN_OPS = new Set(['probeTargets', 'scan'])
    /** @param {RtApiRequest} req */
    const apiTimeoutMs = (req) => {
      const op = String(req && req.op)
      if (SCAN_OPS.has(op)) return 3 * 60 * 60 * 1000
      return SLOW_OPS.has(op) ? 300000 : 30000
    }
    /** @param {RtApiRequest} req @returns {Promise<RtApiResponse>} */
    const api = (req) => {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null
      const timer = ctrl ? setTimeout(() => { try { ctrl.abort() } catch { /* ignore */ } }, apiTimeoutMs(req)) : null
      /** @param {RtApiResponse} v */
      const done = (v) => { if (timer) clearTimeout(timer); return v }
      return fetch('/redteam/api', {
        method: 'POST',
        /* 自定义头：浏览器跨源请求带它会触发预检，宿主侧据此拒掉简单 CSRF。 */
        headers: { 'content-type': 'application/json', 'x-purge-ultra-client': '1' },
        body: JSON.stringify(req),
        signal: ctrl ? ctrl.signal : undefined,
      }).then(async (res) => {
      const text = await res.text().catch(() => '')
      let data = null
      try { data = text ? JSON.parse(text) : null } catch {
        return { ok: false, error: res.status + ' non-json: ' + String(text).slice(0, 120) }
      }
      if (!res.ok) {
        return Object.assign({}, data || {}, {
          ok: false,
          error: (data && (data.error || data.message)) || (res.status + ' ' + res.statusText),
        })
      }
      return data
      }).then(done, (e) => done({
        ok: false,
        error: /abort/i.test(String((e && e.name) || (e && e.message) || e))
          ? '请求超时（' + Math.round(apiTimeoutMs(req) / 1000) + 's）：宿主可能正在忙，稍后重试'
          : String((e && e.message) || e),
      }))
    }

    /* 二次确认：同一动作 5 秒内点第二次才执行。
       不依赖 window.confirm —— 部分宿主会把它替换成同步返回 undefined 的实现。 */
    const _armTimes = new Map()
    const ARM_MS = 5000
    /** @param {string} key @param {() => void} run */
    const armOrRun = (key, run) => {
      const now = Date.now()
      const prev = _armTimes.get(key) || 0
      if (prev && now - prev < ARM_MS) { _armTimes.delete(key); run(); return false }
      _armTimes.set(key, now)
/* 键随对象增长（每个得分点 id / 角色一条）：过期清理 + 硬上限，别让模块级 Map 只增不减。 */
if (_armTimes.size > 64) {
	for (const [k, v] of _armTimes) if (now - v >= ARM_MS) _armTimes.delete(k)
	if (_armTimes.size > 128) _armTimes.clear()
}
      return true
    }

    /** @type {RtUiState} */
