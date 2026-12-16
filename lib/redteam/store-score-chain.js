/**
 * @typedef {import('node:sqlite').DatabaseSync} Database
 * @typedef {any} ChainRow
 * @typedef {any} ScoreChainDeps
 * @typedef {any} ScoreChainStore
 */

/**
 * @param {ScoreChainDeps} deps
 */
export function createScoreChainReader(deps) {
  /**
   * @param {ScoreChainStore} store
   * @param {string} id
   * @param {{ limit?: number }} f
   */
  function read(store, id, f = {}) {
    const db = /** @type {Database} */ (store.db(id))
    const limit = deps.clampLimit(f.limit, 500, 2000)
    const CANDIDATE_WHERE = 'COALESCE(h.self_created, 0) <> 1 AND COALESCE(p.enabled, 1) = 1'
    const chainSql = (/** @type {string} */ whereClause) => `SELECT h.id, h.point_id, h.asset_id, h.vuln_id, h.step_id, h.target,
        h.evidence, h.note, h.self_created, h.port, h.recorded_by, h.recorded_at,
        p.code, p.name AS point_name, p.category, p.points AS point_default, p.points, p.enabled, h.points AS hit_points, h.multiplier, h.stage_code,
        a.ip AS asset_ip, v.title AS vuln_title, v.cve AS vuln_cve
      FROM score_hit h
      LEFT JOIN score_point p ON p.id = h.point_id
      LEFT JOIN asset a ON a.id = h.asset_id
      LEFT JOIN vuln v ON v.id = h.vuln_id
      WHERE ${whereClause}
      ORDER BY h.recorded_at, h.id LIMIT ?`
    const countRow = db.prepare(`SELECT COUNT(*) AS n FROM score_hit h
      LEFT JOIN score_point p ON p.id = h.point_id WHERE ${CANDIDATE_WHERE}`).get()
    const candidateCount = Number(countRow?.n || 0)
    const truncated = candidateCount > limit
    /** @type {ChainRow[]} */
    const items = db.prepare(chainSql(CANDIDATE_WHERE)).all(limit)
    const candidateRows = items.length
    const excludedItems = db.prepare(chainSql('NOT (' + CANDIDATE_WHERE + ')')).all(limit)
    items.push(...excludedItems)
    items.sort((/** @type {ChainRow} */ a, /** @type {ChainRow} */ b) =>
      String(a.recorded_at).localeCompare(String(b.recorded_at)) || Number(a.id) - Number(b.id))

    /** @type {[number, ChainRow][]} */
    const stepRows = db.prepare('SELECT id, seq, stage, title, detail, asset_id, point_id, recorded_at FROM attack_step').all()
      .map((x) => [Number(x.id), x])
    const stepById = new Map(stepRows)
    const stepsByAsset = new Map()
    for (const st of stepById.values()) {
      if (st.asset_id === null || st.asset_id === undefined) continue
      if (!stepsByAsset.has(st.asset_id)) stepsByAsset.set(st.asset_id, [])
      stepsByAsset.get(st.asset_id).push(st)
    }
    for (const list of stepsByAsset.values()) {
      list.sort((/** @type {ChainRow} */ a, /** @type {ChainRow} */ b) =>
        String(a.recorded_at).localeCompare(String(b.recorded_at)))
    }
    for (const it of items) {
      let step = it.step_id !== null && it.step_id !== undefined ? stepById.get(it.step_id) : undefined
      let inferred = false
      if (step === undefined) {
        step = Array.from(stepById.values()).find((/** @type {ChainRow} */ x) =>
          x.point_id === it.point_id && x.asset_id === it.asset_id)
      }
      if (step === undefined && it.asset_id !== null && it.asset_id !== undefined) {
        const cands = (stepsByAsset.get(it.asset_id) || []).filter((/** @type {ChainRow} */ x) =>
          String(x.recorded_at) <= String(it.recorded_at))
        if (cands.length > 0) {
          step = cands[cands.length - 1]
          inferred = true
        }
      }
      it.action = step === undefined ? null : { id: step.id, seq: step.seq, stage: step.stage, title: step.title, detail: step.detail }
      it.action_inferred = inferred
    }

    const chainMeta = deps.loadScoreMeta(db)
    const chainNames = deps.loadAssetNames(db)
    const chainPointsOf = (/** @type {ChainRow} */ it) => deps.hitPointsOf({
      points: Number(it.hit_points) || Number(it.point_default) || 0,
      multiplier: it.multiplier,
      code: it.code,
    })
    const chainEval = deps.evaluateScoreBoard(
      db,
      items.map((it) => Object.assign({}, it, { points: chainPointsOf(it), points_final: true })),
      { meta: chainMeta, names: chainNames, enabledOnly: true },
    )
    const capFlagById = chainEval.byId
    const seenOf = new Map()
    for (const it of items) {
      it.self_created = Number(it.self_created) === 1
      const flag = capFlagById.get(it.id)
      it.capped = flag !== undefined && flag.capped === true
      it.port = deps.normalizePort(it.port) ?? deps.parseTargetPort(it.target)
      const meta = chainMeta.get(String(it.code)) || {}
      it.service = meta.dedup_scope === 'none' ? null : deps.serviceLabel(it)
      it.capped_reason_kind = flag === undefined ? null : flag.capped_reason_kind
      it.rule = meta.rule ?? null
      it.rule_cap = meta.cap || 0
      it.point_default = Number(it.point_default) || 0
      it.points = chainPointsOf(it)
      it.capped_reason = it.capped
        ? deps.scoreCapReasonText(Object.assign({}, it, { rule_cap: meta.cap || 0 }), flag.capped_by_points)
        : null
      const seen = seenOf.get(it.point_id) || 0
      if (!it.self_created && !it.capped) seenOf.set(it.point_id, seen + 1)
      it.nth_of_point = seen + 1
      it.counted = it.self_created !== true && it.capped !== true && !chainEval.disabledIds.has(it.id)
    }

    const points = db.prepare('SELECT id, code, name, category, points, enabled FROM score_point ORDER BY sort_order, id').all()
    const hitPointIds = new Set(items.map((x) => x.point_id))
    const achieved = points.filter((p) => hitPointIds.has(p.id) && p.enabled === 1)
    const missing = points.filter((p) => !hitPointIds.has(p.id) && p.enabled === 1)
    const assetIds = Array.from(new Set(items.map((x) => x.asset_id).filter((v) => v !== null && v !== undefined)))
    const assetInfo = new Map()
    if (assetIds.length > 0) {
      const ph = assetIds.map(() => '?').join(',')
      const rows = db.prepare(`SELECT a.id, a.ip, a.segment_cidr, COALESCE(a.scope, (${deps.SCOPE_SQL})) AS scope, a.state, a.priority,
          (SELECT COUNT(*) FROM port p WHERE p.asset_id = a.id AND p.state = 'open') AS open_ports,
          (SELECT COUNT(*) FROM vuln v WHERE v.asset_id = a.id AND v.status IN ('confirmed','exploited')) AS vulns
        FROM asset a WHERE a.id IN (${ph})`).all(...assetIds)
      for (const row of rows) assetInfo.set(row.id, row)
    }
    for (const it of items) {
      const info = it.asset_id !== null && it.asset_id !== undefined ? assetInfo.get(it.asset_id) : undefined
      it.stage_code = deps.scoreStageOf(
        { stage_code: it.stage_code, code: it.code, target: it.target },
        info ? info.scope : undefined,
      )
    }
    const assetChip = (/** @type {number} */ id) => {
      const a = assetInfo.get(id)
      if (a === undefined) return null
      return {
        id: a.id, ip: a.ip, segment_cidr: a.segment_cidr, scope: a.scope, state: a.state,
        priority: a.priority, open_ports: a.open_ports, vulns: a.vulns,
      }
    }
    const stepsByStage = new Map()
    try {
      for (const row of db.prepare('SELECT stage, stage_code FROM attack_step LIMIT 5000').all()) {
        const code = row.stage_code || deps.LEGACY_STAGE_MAP[String(row.stage)] || 'recon'
        stepsByStage.set(code, (stepsByStage.get(code) || 0) + 1)
      }
    } catch { /* ignore */ }
    /** @type {ChainRow[]} */
    let tunnels = []
    try {
      tunnels = db.prepare('SELECT id, kind, listen, entry, reach, entry_kind, status, note FROM tunnel ORDER BY id DESC LIMIT 50').all()
        .map((t) => Object.assign({}, t, {
          legit: deps.tunnelIsLegit(t.entry_kind === null ? null : String(t.entry_kind)),
          entry_kind_label: deps.TUNNEL_ENTRY_KINDS[String(t.entry_kind)] || null,
        }))
    } catch { tunnels = [] }
    const legitTunnels = tunnels.filter((t) => t.legit === true)
    const selfOnlyTunnels = tunnels.filter((t) => t.legit === false)

    const stageDefs = store.listStages(id)
    let cumulative = 0
    const stages = stageDefs.map((/** @type {ChainRow} */ st, /** @type {number} */ si) => {
      const sItems = items.filter((x) => x.stage_code === st.code)
      const pts = sItems.reduce((n, x) => n + (x.counted ? (x.points || 0) : 0), 0)
      cumulative += pts
      const ids = st.code === 'recon'
        ? Array.from(new Set(items.map((x) => x.asset_id).filter((v) => v !== null && v !== undefined)))
        : Array.from(new Set(sItems.map((x) => x.asset_id).filter((v) => v !== null && v !== undefined)))
      const assets = ids.map(assetChip).filter((a) => a !== null).map((a) => {
        const mine = items.filter((x) => x.asset_id === a.id)
        return Object.assign({}, a, {
          points: mine.reduce((n, x) => n + (x.counted ? (x.points || 0) : 0), 0),
          hits: mine.length,
          stage_code: mine.length > 0 ? mine[0].stage_code : st.code,
        })
      }).sort((a, b) => b.points - a.points || b.hits - a.hits)
      return Object.assign({}, st, {
        ordinal: si + 1,
        items: sItems,
        hits: sItems.length,
        counted: sItems.filter((x) => x.counted).length,
        points: pts,
        cumulative,
        assets,
        assetCount: assets.length,
        tunnels: st.code === 'boundary' ? legitTunnels : [],
        tunnels_self_only: st.code === 'boundary' ? selfOnlyTunnels : [],
        steps: stepsByStage.get(st.code) || 0,
      })
    })

    const scores = store.listScorePoints(id)
    return {
      items,
      stages,
      achieved,
      missing,
      truncated,
      totalHits: candidateCount,
      summary: {
        hits: items.length,
        truncated,
        totalHits: candidateCount,
        includedHits: candidateRows,
        rawHits: items.length,
        points: scores.summary.achievedPoints,
        totalPoints: scores.summary.totalPoints,
        countedHits: scores.summary.countedHits,
        achievedCount: achieved.length,
        missingCount: missing.length,
        missingPoints: missing.reduce((n, p) => n + Number(p.potential || p.points || 0), 0),
        selfCreatedHits: scores.summary.selfCreatedHits || 0,
        serviceCappedHits: scores.summary.serviceCappedHits || 0,
        tunnelsLegit: legitTunnels.length,
        tunnelsSelfOnly: selfOnlyTunnels.length,
      },
    }
  }

  return { read }
}
