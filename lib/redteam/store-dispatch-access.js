/**
 * RedTeam 同步分派子域：接入、证据与协作。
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
export function dispatchAccessOps(store, id, op, req) {
  switch (op) {
    case 'credentials': return { ok: true, items: store.listCredentials(id, req), migration: store.credentialMigrationOf(id) }
    case 'addCredential': return Object.assign({ ok: true }, store.addCredential(id, req.credential || req))
    case 'access': return { ok: true, items: store.listAccess(id, req) }
    case 'addAccess': return Object.assign({ ok: true }, store.addAccess(id, req.access || req))
    case 'sessions': return Object.assign({ ok: true }, store.sessionSummary(id))
    case 'webshells': return { ok: true, items: store.listWebshells(id, req) }
    case 'addWebshell': return Object.assign({ ok: true }, store.addWebshell(id, req.webshell || req))
    case 'updateWebshell': return Object.assign({ ok: true }, store.updateWebshell(id, req.id, req.patch || req))
    case 'tunnels': return { ok: true, items: store.listTunnels(id, req) }
    case 'shots': return Object.assign({ ok: true }, store.listShots(id, req))
    case 'shotAdd': return Object.assign({ ok: true }, store.addShot(id, req.shot || req))
    case 'shotDelete': return Object.assign({ ok: true }, store.deleteShot(id, req.id !== undefined ? req.id : req.shot_id))
    case 'shotData': return Object.assign({ ok: true }, store.readShot(id, req.id !== undefined ? req.id : req.shot_id))
    case 'addTunnel': return Object.assign({ ok: true }, store.addTunnel(id, req.tunnel || req))
    case 'updateTunnel': return Object.assign({ ok: true }, store.updateTunnel(id, req.id, req.patch || req))
    case 'domains': return { ok: true, items: store.domainIndex(id, req) }
    case 'web': return Object.assign({ ok: true }, store.listWeb(id, req))
    case 'httpEvidence': return { ok: true, items: store.listHttpEvidence(id, req) }
    case 'addHttpEvidence': return Object.assign({ ok: true }, store.addHttpEvidence(id, req.evidence || req))
    case 'evidenceAdd': return Object.assign({ ok: true }, store.addEvidenceRecord(id, req.evidence || req))
    case 'evidenceList': return { ok: true, items: store.listEvidenceRecords(id, req) }
    case 'evidenceAudit': return { ok: true, audit: store.auditEvidence(id) }
    case 'evidenceSync': return { ok: true, ...store.syncLegacyEvidence(id) }
    case 'coordinationTasks': return { ok: true, ...store.listCoordinationTasks(id, req) }
    case 'coordinationTaskEvents': return { ok: true, events: store.listCoordinationTaskEvents(id, req.id, req.limit) }
    case 'chain': return { ok: true, items: store.listChain(id) }
    case 'addChainStep': return Object.assign({ ok: true }, store.addChainStep(id, req.step || req))
    default: return undefined
  }
}
