import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-active-attack-'))

describe('activeTests 与 attackGraph 拆分后查询保持原行为', () => {
  test('活跃测试分组、漏洞节点和控制标记正常返回', () => {
    const store = new RedteamStore(path.join(temp, 'workbench'))
    try {
      const id = store.openEngagement('active graph', ['10.0.0.0/8']).id
      store.importBundle(id, {
        assets: [
          { ip: '10.0.0.10', ports: [{ port: 22, state: 'open' }] },
          { ip: '10.0.0.11', ports: [{ port: 80, state: 'open' }] },
        ],
      })
      const assets = store.listAssets(id).items
      const assetA = assets.find((/** @type {{ip:string,id:number}} */ x) => x.ip === '10.0.0.10')
      const assetB = assets.find((/** @type {{ip:string,id:number}} */ x) => x.ip === '10.0.0.11')

      store.updateAssetTest(id, { asset_id: assetA.id, status: 'testing', test: '正在验证入口', updated_by: 'tester' })
      store.updateAssetTest(id, { asset_id: assetB.id, status: 'tested', test: '入口验证完成', updated_by: 'tester' })

      const active = store.activeTests(id, { limit: 10 })
      assert.equal(active.testing.length, 1)
      assert.equal(active.testing[0].ip, '10.0.0.10')
      assert.equal(active.recent.length, 1)
      assert.equal(active.recent[0].ip, '10.0.0.11')
      assert.deepEqual(active.stats, { untested: 0, testing: 1, tested: 1, blocked: 0, abandoned: 0, no_surface: 0 })
      assert.equal(active.untested, 0)
      assert.match(active.at, /^\d{4}-\d{2}-\d{2}T/)

      const vuln = store.addVuln(id, {
        title: 'SSH weak access',
        asset_id: assetA.id,
        severity: 'high',
        status: 'confirmed',
      })
      store.addAccess(id, { asset_id: assetA.id, host: '10.0.0.10', username: 'admin', method: 'ssh' })

      const graph = store.attackGraph(id)
      const assetNode = graph.nodes.find((/** @type {{id:string,meta:{owned:boolean,vulns:{high:number}}}} */ n) => n.id === `asset:${assetA.id}`)
      assert.ok(assetNode)
      assert.equal(assetNode.meta.owned, true)
      assert.equal(assetNode.meta.vulns.high, 1)
      const vulnNode = graph.nodes.find((/** @type {{id:string,kind:string}} */ n) => n.id === `vuln:${vuln.id}`)
      assert.ok(vulnNode)
      assert.equal(vulnNode.kind, 'vuln')
      assert.ok(graph.edges.some((/** @type {{source:string,target:string,relation:string}} */ e) => e.source === `asset:${assetA.id}` && e.target === `vuln:${vuln.id}` && e.relation === 'has_vuln'))
      assert.equal(graph.summary.byStatus.confirmed, 1)
    } finally {
      store.close()
    }
  })
})
