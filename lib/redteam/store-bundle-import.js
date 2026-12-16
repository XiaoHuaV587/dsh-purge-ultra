import { nowIso } from "./ip-utils.js";
import { isSafeUrl } from "./store-utils.js";
import { normalizeAssetName } from "./store-asset-normalize.js";

/** @typedef {{scan?:{agent_session_id?:any,tool?:any,argv?:any}|null,segments?:any[],assets?:any[],edges?:any[]}} CollectionBundle */
/** @typedef {{upsertSegment:(db:import("node:sqlite").DatabaseSync,segment:any)=>void,upsertAsset:(db:import("node:sqlite").DatabaseSync,asset:any)=>number,observe:(db:import("node:sqlite").DatabaseSync,...args:any[])=>void,edge:(db:import("node:sqlite").DatabaseSync,...args:any[])=>void,reindex:(db:import("node:sqlite").DatabaseSync,assetId:number)=>void}} BundleOperations */

/**
 * @param {{db:(id:string)=>import("node:sqlite").DatabaseSync,stats:(id:string)=>unknown}} store
 * @param {string} id
 * @param {CollectionBundle} bundle
 * @param {BundleOperations} operations
 * @returns {{scan_run_id:number|null,counts:{segments:number,assets:number,ports:number,services:number,fingerprints:number,names:number,edges:number},stats:unknown}}
 */
export function importBundle(store, id, bundle = {}, operations) {
    const db = store.db(id)
    const counts = { segments: 0, assets: 0, ports: 0, services: 0, fingerprints: 0, names: 0, edges: 0 }
    let runId = null
    db.exec('BEGIN')
    try {
      /* scan_run 必须和后面的导入在同一个事务里：以前它写在 BEGIN 之前，
         导入失败回滚时这条记录留着，统计里多出一次不存在的扫描。 */
      if (bundle.scan) {
        const r = db.prepare(`INSERT INTO scan_run(agent_session_id, tool, argv, started_at, status)
          VALUES(?,?,?,?,'completed')`).run(
          bundle.scan.agent_session_id ?? null, bundle.scan.tool ?? null,
          bundle.scan.argv ? JSON.stringify(bundle.scan.argv) : null, nowIso(),
        )
        runId = Number(r.lastInsertRowid)
      }
      for (const seg of bundle.segments || []) { operations.upsertSegment(db, seg); counts.segments++ }
      for (const a of bundle.assets || []) {
        const provenance = a.provenance || 'active'
        const tool = a.tool || (bundle.scan && bundle.scan.tool) || null
        const assetId = operations.upsertAsset(db, Object.assign({}, a, { provenance }))
        counts.assets++
        for (const n of a.names || []) {
          const name = normalizeAssetName(n.name)
          if (!name) throw new Error(`资产名称不能为空（资产 ${a.ip || a.primary_name || '?'}）`)
          const kind = String(n.kind ?? 'domain').trim().toLowerCase() || 'domain'
          db.prepare(`INSERT INTO asset_name(asset_id, name, kind, provenance, tool, first_seen, last_seen)
            VALUES(?,?,?,?,?,?,?) ON CONFLICT(asset_id, name, kind) DO UPDATE SET last_seen = excluded.last_seen`)
            .run(assetId, name, kind, n.provenance ?? provenance, tool, nowIso(), nowIso())
          counts.names++
          /* asset_name 保存归一化身份键；observation 保存原始采集值与来源，
             让不同工具/来源对同一名称的观察不会被 UNIQUE(asset_id,name,kind) 吞掉。 */
          operations.observe(db, 'asset', assetId, 'name', n.name, n.provenance ?? provenance, n.tool ?? tool, runId)
          operations.edge(db, 'domain', name, 'asset', assetId, 'resolves', null, runId)
        }
        if (a.primary_name) operations.observe(db, 'asset', assetId, 'primary_name', a.primary_name, provenance, tool, runId)
        for (const p of a.ports || []) {
          /* r7fix8：端口必须是 1..65535 的整数；否则整批导入会因 NOT NULL/NaN 失败且不指名。 */
          const portNum = Number(p.port)
          if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
            throw new Error(`端口非法：${JSON.stringify(p.port)}（资产 ${a.ip || a.primary_name || a.id || "?"}）`)
          }
          /* proto 归一：'tcp' / 'TCP' 是同一个协议，但 ON CONFLICT(asset_id, proto, port)
             按文本比 —— 不归一就会给同一端口落两行、面板里同一个 URL 出现两次。 */
          const proto = String(p.proto ?? 'tcp').trim().toLowerCase() || 'tcp'
          const pProv = p.provenance || provenance
          /* 入库即拒：URL 只允许 http(s):// 或站内相对路径。以前原样落库，javascript: 会一路
             进面板的 href（同源 XSS 可借用户会话打 /redteam/api）。存量数据靠出库净化兜底。 */
          if (p.url !== undefined && p.url !== null && String(p.url).trim() !== '' && !isSafeUrl(p.url)) {
            throw new Error(`端口 url 非法：${JSON.stringify(p.url)}（资产 ${a.ip || a.primary_name || a.id || '?'} 端口 ${portNum}；`
              + '只允许 http(s):// 或以 / 开头的相对路径）')
          }
          db.prepare(`INSERT INTO port(asset_id, proto, port, state, provenance, tool, banner, url, title, first_seen, last_seen)
            VALUES(?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(asset_id, proto, port) DO UPDATE SET
              state = excluded.state,
              banner = COALESCE(excluded.banner, port.banner),
              url = COALESCE(excluded.url, port.url),
              title = COALESCE(excluded.title, port.title),
              last_seen = excluded.last_seen`)
            .run(assetId, proto, portNum, p.state ?? 'open', pProv, p.tool ?? tool,
              p.banner ?? null, p.url ?? null, p.title ?? null, nowIso(), nowIso())
          const portRow = /** @type {{id:number}} */ (db.prepare('SELECT id FROM port WHERE asset_id = ? AND proto = ? AND port = ?')
            .get(assetId, proto, portNum))
          const portId = portRow.id
          counts.ports++
          operations.observe(db, 'port', portId, 'open', `${p.port}/${proto}`, pProv, p.tool ?? tool, runId)
          if (p.service || p.product || p.version) {
            /* service / fingerprint 以前是裸 INSERT：同一资产重复导入会不断累积重复行，
               端口与服务统计被灌水。按"同一端口同一服务指纹"先查后写，只刷新 last_seen。 */
            const svcKey = db.prepare(`SELECT id FROM service WHERE port_id = ? AND COALESCE(name,'') = ? AND COALESCE(product,'') = ? AND COALESCE(version,'') = ?`)
              .get(portId, p.service ?? '', p.product ?? '', p.version ?? '')
            if (svcKey !== undefined) {
              db.prepare('UPDATE service SET last_seen = ? WHERE id = ?').run(nowIso(), svcKey.id)
            } else {
              db.prepare(`INSERT INTO service(port_id, name, product, version, cpe, provenance, tool, first_seen, last_seen)
                VALUES(?,?,?,?,?,?,?,?,?)`).run(
                portId, p.service ?? null, p.product ?? null, p.version ?? null, p.cpe ?? null,
                pProv, p.tool ?? tool, nowIso(), nowIso(),
              )
              counts.services++
            }
            operations.observe(db, 'port', portId, 'service', [p.service, p.product, p.version].filter(Boolean).join(' '), pProv, p.tool ?? tool, runId)
          }
          for (const fp of p.fingerprints || []) {
            const fpKey = db.prepare(`SELECT id FROM fingerprint WHERE asset_id = ? AND port_id = ? AND COALESCE(category,'') = ? AND COALESCE(vendor,'') = ? AND COALESCE(product,'') = ? AND COALESCE(version,'') = ?`)
              .get(assetId, portId, fp.category ?? '', fp.vendor ?? '', fp.product ?? '', fp.version ?? '')
            if (fpKey !== undefined) {
              db.prepare('UPDATE fingerprint SET last_seen = ?, confidence = COALESCE(?, confidence) WHERE id = ?')
                .run(nowIso(), fp.confidence ?? null, fpKey.id)
            } else {
              db.prepare(`INSERT INTO fingerprint(asset_id, port_id, category, vendor, product, version, evidence, confidence, provenance, tool, first_seen, last_seen)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
                assetId, portId, fp.category ?? null, fp.vendor ?? null, fp.product ?? null, fp.version ?? null,
                fp.evidence ?? null, fp.confidence ?? null, fp.provenance ?? pProv, fp.tool ?? tool, nowIso(), nowIso(),
              )
              counts.fingerprints++
            }
            operations.observe(db, 'asset', assetId, 'fingerprint',
              [fp.category, fp.vendor, fp.product, fp.version].filter(Boolean).join(' '),
              fp.provenance ?? pProv, fp.tool ?? tool, runId)
          }
        }
        operations.reindex(db, assetId)
      }
      for (const e of bundle.edges || []) {
        operations.edge(db, e.src_kind, e.src_id, e.dst_kind, e.dst_id, e.relation, e.confidence, runId)
        counts.edges++
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return { scan_run_id: runId, counts, stats: store.stats(id) }
  }
