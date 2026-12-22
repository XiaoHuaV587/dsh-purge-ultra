/**
 * RedTeam 同步分派子域：资产、漏洞、计分、阶段与报告。
 *
 * 只负责在已解析出 engagement id 后，把 op 路由到 RedteamStore 门面；
 * 不持有状态、不直接读写数据库。未命中返回 undefined，由 store-core 继续分派。
 */

/**
 * @param {any} store RedteamStore 实例。
 * @param {string} id 已解析的靶标 id。
 * @param {string} op 已 trim 的操作名。
 * @param {Record<string, any>} req 原始请求。
 * @returns {any} 命中时返回可 JSON 序列化的结果，否则 undefined。
 */
export function dispatchAssessmentOps(store, id, op, req) {
  switch (op) {
    case 'snapshot': return Object.assign({ ok: true }, store.snapshot(id))
    case 'assets': return Object.assign({ ok: true }, store.listAssets(id, req))
    case 'asset': return { ok: true, asset: store.getAsset(id, req.id) }
    case 'graph': return Object.assign({ ok: true }, store.graph(id, req))
    case 'attackGraph': return Object.assign({ ok: true }, store.attackGraph(id, req))
    case 'stats': return { ok: true, stats: store.stats(id) }
    case 'vulns': return Object.assign({ ok: true, stats: store.vulnStats(id) }, store.listVulns(id, req))
    case 'addVuln': return Object.assign({ ok: true }, store.addVuln(id, req.vuln || req))
    case 'updateVuln': return Object.assign({ ok: true }, store.updateVuln(id, req.id, req.patch || req))
    case 'vulnStats': return { ok: true, stats: store.vulnStats(id) }
    case 'report': return Object.assign({ ok: true }, store.report(id))
    case 'assetTest': return Object.assign({ ok: true }, store.updateAssetTest(id, req.test || req))
    case 'assessAsset': return Object.assign({ ok: true }, store.assessAsset(id, req.assess || req))
    case 'scores': return Object.assign({ ok: true }, store.listScorePoints(id, req))
    case 'saveScorePoint': return Object.assign({ ok: true }, store.saveScorePoint(id, req.point || req))
    case 'deleteScorePoint': return Object.assign({ ok: true }, store.deleteScorePoint(id, req.id))
    case 'addScoreHit': return Object.assign({ ok: true }, store.addScoreHit(id, req.hit || req))
    case 'scoreChain': return Object.assign({ ok: true }, store.scoreChain(id, req))
    case 'scoreReport': return Object.assign({ ok: true }, store.scoreReport(id, req))
    case 'activeTests': return Object.assign({ ok: true }, store.activeTests(id, req))
    case 'testStats': return { ok: true, stats: store.testStats(id) }
    /* 控制台页签的未读指针（每个页签的条数 + 最近更新时间）：面板据此点红点 */
    case 'consoleDigest': return Object.assign({ ok: true }, store.consoleDigest(id))
    case 'stages': return { ok: true, items: store.listStages(id) }
    case 'saveStage': return Object.assign({ ok: true }, store.saveStage(id, req.stage || req))
    case 'reportTargets': return Object.assign({ ok: true }, store.reportTargets(id, req))
    /* 资产发现时间线：资产测绘页的「发现时间」视图 + 报告附录共用 */
    case 'discoveryTimeline': return Object.assign({ ok: true }, store.discoveryTimeline(id, req))
    case 'attackFiles': return { ok: true, items: store.attackFileTree(id) }
    case 'addAttackFile': return Object.assign({ ok: true }, store.addAttackFile(id, req.file || req))
    case 'readAttackFile': return Object.assign({ ok: true }, store.readAttackFile(id, req.id))
    case 'import': return Object.assign({ ok: true }, store.importBundle(id, req))
    case 'prompts': return { ok: true, roles: store.listPrompts(id) }
    case 'savePrompt': return Object.assign({ ok: true }, store.savePrompt(id, req.role, req.content))
    case 'resetPrompts': return Object.assign({ ok: true }, store.resetPrompts(id, req.role))
    default: return undefined
  }
}
