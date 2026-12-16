/**
 * 得分命中写入：解析得分点、校验证据和分值、写入命中并返回封顶反馈。
 *
 * 不直接导入 SQLite，数据库句柄由 RedteamStore 提供。
 */

/**
 * @typedef {any} ScoreStore
 * @typedef {any} ScoreHitInput
 * @typedef {any} ScoreHitDeps
 */

/**
 * @param {ScoreHitDeps} deps
 * @param {any} db
 * @param {ScoreHitInput} hit
 */
function servicePortOf(deps, db, hit = {}) {
  const explicit = deps.normalizePort(hit.port)
  if (explicit !== null) return explicit
  const fromTarget = deps.parseTargetPort(hit.target)
  if (fromTarget !== null) return fromTarget
  const assetId = hit.asset_id === null || hit.asset_id === undefined || hit.asset_id === '' ? null : Number(hit.asset_id)
  if (assetId === null) return null
  try {
    const ports = db.prepare('SELECT port FROM port WHERE asset_id = ? ORDER BY port').all(assetId)
    if (ports.length === 1) return deps.normalizePort(ports[0].port)
  } catch { /* 忽略 */ }
  return null
}

/**
 * @param {ScoreHitDeps} deps
 * @param {ScoreStore} store
 * @param {string} id
 * @param {ScoreHitInput} hit
 */
function addScoreHit(deps, store, id, hit = {}) {
  const {
    nowIso, scoreMultiplierOf, parseRowCount, SENSITIVE_DATA_MIN_ROWS,
    formatRows, serviceCapReason,
  } = deps
  const db = store.db(id)
  store.seedScorePoints(id)
  let pointId = hit.point_id !== undefined && hit.point_id !== null ? Number(hit.point_id) : null
  if (pointId === null && hit.code) {
    const row = db.prepare('SELECT id FROM score_point WHERE code = ?').get(String(hit.code))
    if (row !== undefined) pointId = row.id
  }
  if (pointId === null && hit.point_name) {
    const row = db.prepare('SELECT id FROM score_point WHERE name = ?').get(String(hit.point_name))
    if (row !== undefined) pointId = row.id
  }
  if (pointId === null) {
    throw new Error('score point not found：得分规则已按《突破入侵类得分规则（合并版）》重构为 25 项，'
      + '旧 code（web-account-*、webshell、rce、server-shell、db-access、sensitive-data、boundary、internal-pivot、core-system 等）已作废。'
      + '请先用 redteam_score_list 读实际 code，或用 point_id / point_name 指定。')
  }
  const evidence = String(hit.evidence || '').trim()
  if (evidence === '') throw new Error('score hit evidence required：得分必须写明证据（账号/回显/数据量/路径）')
  const selfCreated = hit.self_created === true || hit.self_created === 1 || hit.self_created === '1' ? 1 : 0
  const port = servicePortOf(deps, db, hit)
  const pointMeta = db.prepare('SELECT points, cap FROM score_point WHERE id = ?').get(pointId) || {}
  const pointsMax = Math.max(Number(pointMeta.cap) || 0, (Number(pointMeta.points) || 0) * 100, 1000)
  let hitPoints = null
  if (hit.points !== undefined && hit.points !== null && hit.points !== '') {
    const n = Number(hit.points)
    if (!Number.isFinite(n)) {
      throw new Error('score hit points invalid：points 必须是有限数字（收到 ' + JSON.stringify(hit.points) + '）')
    }
    if (n <= 0) {
      throw new Error('score hit points invalid：points 必须大于 0（收到 ' + n + '）。'
        + '分值按《突破入侵类得分规则》的档位填写，不要用它调分。')
    }
    if (n > pointsMax) {
      throw new Error('score hit points invalid：points=' + n + ' 超出该得分点的合理上限 ' + pointsMax
        + '（= max(规则上限 ' + (Number(pointMeta.cap) || 0) + ', 默认分值 ' + (Number(pointMeta.points) || 0)
        + ' × 100)）。请按规则档位填写，或修正得分点的分值设置。')
    }
    hitPoints = n
  }
  const mult = scoreMultiplierOf(hit)
  const r = db.prepare(`INSERT INTO score_hit(point_id, asset_id, vuln_id, step_id, target, evidence, note, self_created, port, recorded_by, recorded_at, points, multiplier)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    pointId, hit.asset_id ?? null, hit.vuln_id ?? null, hit.step_id ?? null,
    hit.target ?? null, evidence, hit.note ?? null, selfCreated, port,
    hit.recorded_by ?? null, nowIso(), hitPoints, mult.multiplier,
  )
  const hitId = Number(r.lastInsertRowid)
  const point = db.prepare('SELECT name, points, code FROM score_point WHERE id = ?').get(pointId)
  const board = store.listScorePoints(id)
  const summary = board.summary
  const allHits = board.items.flatMap((/** @type {any} */ p) => p.hits)
  const row = allHits.find((/** @type {any} */ h) => h.id === hitId)
  const cappedByService = selfCreated === 0 && row !== undefined && row.capped === true
  const capService = row === undefined ? null : row.service
  const capBy = row === undefined ? null : (row.capped_by || null)
  const capByPoints = row === undefined || row.capped_by_id === null || row.capped_by_id === undefined
    ? null
    : (allHits.find((/** @type {any} */ h) => h.id === row.capped_by_id) || {}).points
  const demoted = selfCreated === 0 && row !== undefined && row.capped !== true
    ? allHits.filter((/** @type {any} */ h) => h.capped_by_id === hitId && Number(h.id) < hitId)
    : []
  const warnings = []
  if (selfCreated === 1) {
    warnings.push('已记录，但**自己注册/自己创建的账号不计分**（演练得分针对"拿到别人已有的账号/权限"）。这条只作过程留痕，不占上限、不进报告。')
  }
  if (mult.multiplier > 1 && mult.reasons.some((/** @type {string} */ x) => x.indexOf('G5') === 0)) {
    const rows = parseRowCount(evidence)
    if (rows === null) {
      warnings.push('注意：这条按 G5 记了「数据规模翻倍」，但 evidence 里**看不出数据量**。'
        + '请在 evidence 里写明实际规模（例如「导出 1.3 亿条用户数据」或「12TB 训练数据」），否则这条翻倍站不住。')
    } else if (rows < SENSITIVE_DATA_MIN_ROWS) {
      warnings.push('注意：这条按 G5 记了翻倍，但 evidence 里的量是 **' + formatRows(rows) + ' 条/行**，'
        + '远低于」大量数据系统」的门槛（文档为超 1 亿条或 10TB）。请核对数据规模；确实是 1 亿条以上时'
        + '用更明确的写法（如「1.32 亿条」）写进 evidence。')
    }
  }
  if (cappedByService) {
    const assetIp = row.asset_id === null || row.asset_id === undefined
      ? undefined
      : (db.prepare('SELECT ip FROM asset WHERE id = ?').get(Number(row.asset_id)) || {}).ip
    warnings.push(serviceCapReason(Object.assign({}, row, { code: point ? point.code : '', asset_ip: assetIp }), capByPoints))
    if (capBy) warnings.push('计分的是同服务的另一条：' + String(capBy).slice(0, 120))
  } else if (demoted.length > 0) {
    warnings.push('注意：这条把同服务上分值更低的 ' + demoted.length + ' 条旧命中顶掉了——**同一资产同一端口只算一次**，所以本次记分不会让总分增加（旧命中转为不计分）。')
  }
  return {
    id: hitId, point_id: pointId,
    point: point ? point.name : null,
    base_points: hitPoints === null ? (point ? point.points : 0) : hitPoints,
    multiplier: mult.multiplier,
    multiplier_reasons: mult.reasons.length > 0 ? mult.reasons : undefined,
    points: Math.round((hitPoints === null ? (point ? point.points : 0) : hitPoints) * mult.multiplier),
    port: port,
    service: capService,
    volume: mult.reasons.some((/** @type {string} */ x) => x.indexOf('G5') === 0)
      ? (() => {
          const rows = parseRowCount(evidence)
          return { rows, min_rows: SENSITIVE_DATA_MIN_ROWS, meets_threshold: rows === null ? null : rows >= SENSITIVE_DATA_MIN_ROWS }
        })()
      : null,
    self_created: selfCreated === 1,
    counted: selfCreated === 0 && !cappedByService,
    capped_by_service: cappedByService,
    capped_by: capBy,
    demoted_hits: demoted.map((/** @type {any} */ h) => ({ id: h.id, evidence: h.evidence, points: h.points })),
    warning: warnings.length === 0 ? undefined : warnings.join('\n'),
    summary,
  }
}

/**
 * @param {ScoreHitDeps} deps
 */
export function createScoreHitWriter(deps) {
  return {
    /**
     * @param {ScoreStore} store
     * @param {string} id
     * @param {ScoreHitInput} hit
     */
    add: (store, id, hit) => addScoreHit(deps, store, id, hit),
  }
}
