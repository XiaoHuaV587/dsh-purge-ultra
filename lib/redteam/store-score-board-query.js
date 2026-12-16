/**
 * 得分面板读模型：命中、封顶、代表截图、分组和汇总。
 *
 * 不直接导入 SQLite，数据库句柄由 RedteamStore 提供；不修改业务数据。
 */
/**
 * @typedef {any} ScoreStore
 * @typedef {any} ScoreFilter
 * @typedef {any} ScoreBoardDeps
 */

/**
 * @param {ScoreBoardDeps} deps
 * @param {ScoreStore} store
 * @param {string} id
 * @param {ScoreFilter} [filter]
 */
function listScoreBoard(deps, store, id, filter = {}) {
  const f = filter
  const {
    normalizePort, parseTargetPort, serviceLabel, scoreCapReasonText,
    serviceCapReason, evaluateScoreBoard, loadAssetNames, hitPointsOf, scorePointKey,
    SCORE_GROUPS, representativeShots,
  } = deps
  const db = store.db(id)
  store.seedScorePoints(id)
  const rows = db.prepare('SELECT * FROM score_point ORDER BY COALESCE(points, 0) ASC, sort_order ASC, id ASC').all()
  const hits = db.prepare('SELECT * FROM score_hit ORDER BY recorded_at DESC, id DESC').all()
  const assetIp = new Map(db.prepare('SELECT id, ip FROM asset').all().map((/** @type {any} */ a) => [a.id, a.ip]))
  const codeOf = new Map(rows.map((/** @type {any} */ r) => [r.id, r.code]))
  const pointsOf = new Map(rows.map((/** @type {any} */ r) => [r.id, Number(r.points) || 0]))
  const effPointsOf = (/** @type {any} */ h) => hitPointsOf(
    { points: h.points, multiplier: h.multiplier, code: codeOf.get(h.point_id) },
    new Map([[scorePointKey(codeOf.get(h.point_id)), { points: pointsOf.get(h.point_id) || 0 }]]),
  )
  const byPoint = new Map()
  for (const h of hits) {
    if (!byPoint.has(h.point_id)) byPoint.set(h.point_id, [])
    byPoint.get(h.point_id).push(h)
  }
  const pointsMeta = new Map(rows.map((/** @type {any} */ r) => [scorePointKey(r.code), {
    rule: r.rule === null || r.rule === undefined ? null : Number(r.rule),
    cap: Number(r.cap) || 0,
    dedup_scope: r.dedup_scope || 'service',
    points: Number(r.points) || 0,
    enabled: r.enabled === null || r.enabled === undefined ? 1 : Number(r.enabled),
    builtin: Number(r.builtin) === 1,
    src: r.src === null || r.src === undefined ? null : Number(r.src),
  }]))
  const nameOf = loadAssetNames(db)
  const cappedAll = evaluateScoreBoard(db, hits.map((/** @type {any} */ h) => Object.assign({}, h, {
    code: codeOf.get(h.point_id), points: effPointsOf(h), points_final: true,
  })), { meta: pointsMeta, names: nameOf })
  const cappedById = new Map(cappedAll.items.map((/** @type {any} */ h) => [h.id, h]))
  const enabled = rows.filter((/** @type {any} */ r) => r.enabled === 1)
  const enabledIds = new Set(enabled.map((/** @type {any} */ r) => r.id))
  const isCappedPoint = (/** @type {any} */ pid) => {
    const meta = pointsMeta.get(scorePointKey(codeOf.get(pid)))
    return meta !== undefined && meta.dedup_scope !== 'none' && meta.dedup_scope !== null
  }
  void isCappedPoint
  const items = rows
    .filter((/** @type {any} */ r) => f.enabledOnly !== true || r.enabled === 1)
    .map((/** @type {any} */ r) => {
      const list = (byPoint.get(r.id) || []).map((/** @type {any} */ h) => {
        const flag = cappedById.get(h.id)
        const capped = flag !== undefined && flag.capped === true
        /** @type {any} */
        const hit = {
          id: h.id, asset_id: h.asset_id, vuln_id: h.vuln_id, step_id: h.step_id,
          target: h.target, evidence: h.evidence, note: h.note,
          points: effPointsOf(h), points_overridden: h.points !== null && h.points !== undefined,
          port: normalizePort(h.port) ?? parseTargetPort(h.target),
          self_created: Number(h.self_created) === 1,
          capped: capped,
          capped_by_id: capped ? flag.capped_by_id : null,
          capped_reason: capped ? scoreCapReasonText(Object.assign({}, h, {
            code: r.code, asset_ip: assetIp.get(h.asset_id),
            rule: flag.rule ?? null, rule_cap: flag.rule_cap || 0, capped_reason_kind: flag.capped_reason_kind,
          }), flag.capped_by_points) : null,
          capped_reason_kind: capped ? flag.capped_reason_kind : null,
          recorded_by: h.recorded_by, recorded_at: h.recorded_at,
        }
        hit.service = serviceLabel(Object.assign({}, hit, { asset_ip: assetIp.get(h.asset_id) }))
        if (capped) hit.capped_by = flag.capped_by_evidence ?? null
        return hit
      })
      const valid = list.filter((/** @type {any} */ h) => h.self_created !== true)
      const countedList = valid.filter((/** @type {any} */ h) => h.capped !== true)
      const counted = countedList.length
      const cappedList = valid.filter((/** @type {any} */ h) => h.capped === true)
      const meta = pointsMeta.get(scorePointKey(r.code)) || { rule: null, cap: 0, dedup_scope: 'service' }
      const capUsed = meta.rule === null ? null : cappedAll.caps.get('rule:' + meta.rule)
      const scopeLabels = /** @type {Record<string, string>} */ ({
        service: '同一服务只算最高一条', system: '同一系统只算最高权限一次',
        target: '整个目标只算一次', none: '按台 / 卡 / 节点数累加',
      })
      const scopeLabel = scopeLabels[meta.dedup_scope] || ''
      return {
        id: r.id, code: r.code, name: r.name, category: r.category, points: r.points,
        rule: meta.rule, tier: r.tier || null, cap: meta.cap || 0, dedup_scope: meta.dedup_scope,
        src: r.src === null || r.src === undefined ? null : Number(r.src),
        builtin: Number(r.builtin) === 1,
        legacy: Number(r.legacy) === 1,
        counted: counted,
        earned: countedList.reduce((/** @type {number} */ n, /** @type {any} */ h) => n + (Number(h.points) || 0), 0),
        self_created: list.length - valid.length,
        capped: cappedList.length,
        capped_hits: cappedList,
        cap_used: capUsed ? capUsed.used : null,
        cap_capped: capUsed ? capUsed.capped : 0,
        scope_label: scopeLabel,
        service_summary: (meta.dedup_scope !== 'none' && cappedList.length > 0)
          ? '计分口径「' + scopeLabel + '」：已达 ' + counted + ' 个，另有 ' + cappedList.length + ' 条重复命中不计分'
          : null,
        description: r.description || '', enabled: r.enabled === 1, sort_order: r.sort_order,
        hits: list,
      }
    })

  const shotPicks = representativeShots(store, id, items.map((/** @type {any} */ it) => ({
    point_id: it.id, point_code: it.code, hit_ids: (it.hits || []).map((/** @type {any} */ h) => h.id),
  })), 3)
  const shotCountByPoint = new Map()
  const shotCountByHit = new Map()
  try {
    for (const row of db.prepare('SELECT point_id, hit_id, COUNT(*) AS n FROM shot GROUP BY point_id, hit_id').all()) {
      if (row.point_id !== null && row.point_id !== undefined) {
        shotCountByPoint.set(Number(row.point_id), (shotCountByPoint.get(Number(row.point_id)) || 0) + Number(row.n))
      }
      if (row.hit_id !== null && row.hit_id !== undefined) shotCountByHit.set(Number(row.hit_id), Number(row.n))
    }
  } catch { /* 老库还没有 shot 表时忽略 */ }
  const shotBrief = (/** @type {any} */ x) => ({
    id: Number(x.id), url: store.shotUrlOf(id, x), label: x.label || '', note: x.note || '',
    kind: x.kind || 'screenshot', mime: x.mime || 'image/png', bytes: Number(x.bytes) || 0,
    target: x.target || '', captured_at: x.captured_at || '', source_ref: x.source_ref || '',
  })
  for (const it of items) {
    const picked = shotPicks.get(Number(it.id)) || []
    it.shots = picked.map(shotBrief)
    it.shot_total = shotCountByPoint.get(Number(it.id)) || 0
    it.shot_shown = picked.length
    for (const h of (it.hits || [])) h.shot_count = shotCountByHit.get(Number(h.id)) || 0
  }

  const achievedRank = (/** @type {any} */ it) => (it.hits.length > 0 ? 0 : 1)
  const sortedItems = items.slice().sort((/** @type {any} */ a, /** @type {any} */ b) => {
    const ra = achievedRank(a); const rb = achievedRank(b)
    if (ra !== rb) return ra - rb
    const pa = Number(a.points) || 0; const pb = Number(b.points) || 0
    if (pa !== pb) return pa - pb
    return (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0)
  })

  const groupOrder = new Map(SCORE_GROUPS.map((/** @type {any} */ g, /** @type {number} */ i) => [g.code, i]))
  const groupName = new Map(SCORE_GROUPS.map((/** @type {any} */ g) => [g.code, g.name]))
  const ruleGroups = []
  const gmap = new Map()
  for (const it of sortedItems) {
    if (it.legacy) continue
    const code = it.category || 'OTHER'
    if (!gmap.has(code)) {
      const g = {
        key: code, code,
        name: groupName.get(code) || code,
        capSum: 0, points: 0, counted: 0, capped: 0, tiers: [],
        order: groupOrder.has(code) ? groupOrder.get(code) : 99,
      }
      gmap.set(code, g); ruleGroups.push(g)
    }
    const g = gmap.get(code)
    g.capSum += Number(it.cap) || 0
    g.points += it.earned
    g.counted += it.counted
    g.capped += it.capped
    g.tiers.push(it)
  }
  ruleGroups.sort((/** @type {any} */ a, /** @type {any} */ b) => a.order - b.order)
  for (const g of ruleGroups) {
    g.tiers.sort((/** @type {any} */ a, /** @type {any} */ b) => {
      const ra = achievedRank(a); const rb = achievedRank(b)
      if (ra !== rb) return ra - rb
      return (Number(a.points) || 0) - (Number(b.points) || 0)
    })
  }
  const legacyItems = items.filter((/** @type {any} */ it) => it.legacy)
  const legacyHits = legacyItems.reduce((/** @type {number} */ n, /** @type {any} */ p) => n + p.hits.length, 0)
  const enabledItems = items.filter((/** @type {any} */ p) => p.enabled)
  const cappedItems = cappedAll.items.filter((/** @type {any} */ h) => h.capped === true && (codeOf.get(h.point_id) !== undefined) && enabledIds.has(h.point_id))
  const latestCapped = cappedItems.length === 0 ? null : cappedItems.slice().sort((/** @type {any} */ a, /** @type {any} */ b) => {
    const sa = String(a.recorded_at || '') + '#' + String(a.id).padStart(8, '0')
    const sb = String(b.recorded_at || '') + '#' + String(b.id).padStart(8, '0')
    return sb.localeCompare(sa)
  })[0]
  return {
    items: sortedItems,
    ruleGroups,
    summary: {
      achievedPoints: enabledItems.reduce((/** @type {number} */ n, /** @type {any} */ p) => n + p.earned, 0),
      pointCount: enabledItems.length,
      hitPointCount: enabledItems.filter((/** @type {any} */ p) => p.counted > 0).length,
      hitCount: items.reduce((/** @type {number} */ n, /** @type {any} */ p) => n + p.hits.length, 0),
      countedHits: enabledItems.reduce((/** @type {number} */ n, /** @type {any} */ p) => n + p.counted, 0),
      selfCreatedHits: items.reduce((/** @type {number} */ n, /** @type {any} */ p) => n + p.self_created, 0),
      serviceCappedHits: cappedItems.length,
      cappedByDedup: cappedItems.filter((/** @type {any} */ h) => h.capped_reason_kind === 'dedup').length,
      cappedByRuleLimit: cappedItems.filter((/** @type {any} */ h) => h.capped_reason_kind === 'cap').length,
      totalPoints: enabledItems.reduce((/** @type {number} */ n, /** @type {any} */ p) => n + (Number(p.cap) > 0 ? Number(p.cap) : (Number(p.points) || 0)), 0),
      legacyPointCount: legacyItems.length,
      legacyHitCount: legacyHits,
      latestCapped: latestCapped === null ? null : {
        hit_id: latestCapped.id,
        point_id: latestCapped.point_id,
        code: latestCapped.code,
        service: serviceLabel(Object.assign({}, latestCapped, { asset_ip: assetIp.get(latestCapped.asset_id) })),
        evidence: latestCapped.evidence,
        points: latestCapped.points,
        recorded_at: latestCapped.recorded_at,
        reason: serviceCapReason(Object.assign({}, latestCapped, { asset_ip: assetIp.get(latestCapped.asset_id) }), latestCapped.capped_by_points),
      },
    },
  }
}

/**
 * @param {ScoreBoardDeps} deps
 */
export function createScoreBoardQuery(deps) {
  return {
    /**
     * @param {ScoreStore} store
     * @param {string} id
     * @param {ScoreFilter} [filter]
     */
    list: (store, id, filter) => listScoreBoard(deps, store, id, filter),
  }
}
