/**
 * 攻击图谱查询。
 *
 * 在资产拓扑上叠加漏洞统计、已控制资产和已确认漏洞节点。模块不持有
 * RedteamStore 状态、不管理数据库句柄，也不直接导入 node:sqlite。
 */

/**
 * 构建攻击图谱。
 * @param {any} store
 * @param {string} id
 * @param {object} [f]
 */
export function buildAttackGraph(store, id, f = {}) {
  const base = store.graph(id, f)
  const db = store.db(id)
  const nodes = base.nodes.slice()
  const edges = base.edges.slice()
  const byId = new Map(nodes.map((/** @type {any} */ n) => [n.id, n]))

  const vulnRows = db.prepare(`SELECT asset_id, severity, COUNT(*) AS n FROM vuln
    WHERE asset_id IS NOT NULL GROUP BY asset_id, severity`).all()
  for (const row of vulnRows) {
    const node = byId.get(`asset:${row.asset_id}`)
    if (node === undefined) continue
    node.meta = node.meta || {}
    node.meta.vulns = node.meta.vulns || {}
    node.meta.vulns[row.severity] = row.n
  }
  const owned = db.prepare('SELECT DISTINCT asset_id FROM access_session WHERE asset_id IS NOT NULL').all()
  for (const row of owned) {
    const node = byId.get(`asset:${row.asset_id}`)
    if (node !== undefined) {
      node.meta = node.meta || {}
      node.meta.owned = true
    }
  }
  const confirmed = db.prepare(`SELECT v.id, v.asset_id, v.cve, v.title, v.severity, v.status
    FROM vuln v WHERE v.status IN ('confirmed','exploited') AND v.asset_id IS NOT NULL
    ORDER BY CASE v.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END LIMIT 200`).all()
  for (const v of confirmed) {
    const nodeId = `vuln:${v.id}`
    nodes.push({
      id: nodeId,
      kind: 'vuln',
      label: v.cve || (v.title || '').slice(0, 18),
      meta: { severity: v.severity, status: v.status, title: v.title },
    })
    edges.push({ source: `asset:${v.asset_id}`, target: nodeId, relation: 'has_vuln' })
  }
  return { nodes, edges, summary: store.vulnStats(id) }
}
