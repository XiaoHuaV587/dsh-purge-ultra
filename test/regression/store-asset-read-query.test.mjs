import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-read-query-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)

test('asset list filters, graph projection, and dashboard digest keep their public behavior', (t) => {
  const store = new RedteamStore(path.join(tmp, 'store'))
  try {
    const id = store.openEngagement('read queries', ['192.0.2.0/24']).id
    store.importBundle(id, {
      assets: [
        { ip: '192.0.2.9', primary_name: 'api.example.test', ports: [{ port: 443, state: 'open', proto: 'tcp', title: 'API' }] },
        { ip: '192.0.2.10', primary_name: 'www.example.test' },
      ],
    })

    const filtered = store.listAssets(id, { ip: '192.0.2.9' })
    assert.equal(filtered.total, 1)
    assert.equal(filtered.items[0].primary_name, 'api.example.test')
    assert.doesNotThrow(() => store.listAssets(id, { q: '"' }))

    const graph = store.graph(id)
    assert.ok(graph.nodes.some(/** @param {{ id: string, label: string }} node */ (node) => node.id.startsWith('seg:')))
    assert.ok(graph.nodes.some(/** @param {{ id: string, label: string }} node */ (node) => node.id.startsWith('asset:') && node.label === '192.0.2.9'))
    assert.ok(graph.nodes.some(/** @param {{ id: string, label: string }} node */ (node) => node.id.startsWith('port:') && node.label === '443/tcp'))
    assert.ok(graph.edges.some(/** @param {{ relation: string }} edge */ (edge) => edge.relation === 'contains'))
    assert.ok(graph.edges.some(/** @param {{ relation: string }} edge */ (edge) => edge.relation === 'exposes'))
    assert.equal(store.graph(id, { cidr: '198.51.100.0/24' }).nodes.length, 0)

    const knowledgePath = path.join(tmp, 'store', 'knowledge.db')
    const digest = store.consoleDigest(id)
    assert.equal(digest.engagement, id)
    assert.ok(digest.at)
    assert.equal(digest.sections.assets.count, 2)
    assert.equal(digest.degraded, false)
    assert.equal(fs.existsSync(knowledgePath), false, 'read-only dashboard polling should not create the knowledge database')
    assert.deepEqual(digest.sections.prompts, { count: 0, at: null })
    assert.deepEqual(digest.sections.skills, { count: 0, at: null })
    assert.ok('knowledge' in digest.sections)

    fs.writeFileSync(knowledgePath, 'not a sqlite database')
    const close = t.mock.method(DatabaseSync.prototype, 'close')
    const brokenKnowledgeDigest = store.consoleDigest(id)
    assert.equal(close.mock.callCount(), 1, 'failed initialization closes the unregistered SQLite handle')
    close.mock.restore()
    fs.unlinkSync(knowledgePath)
    assert.equal(store.consoleDigest(id).degraded, false, 'polling recovers once the damaged file is removed')
    assert.equal(brokenKnowledgeDigest.degraded, true)
    assert.deepEqual(brokenKnowledgeDigest.errors, ['knowledge'])
    assert.equal(brokenKnowledgeDigest.sections.assets.count, 2, 'other sections stay available when the knowledge DB cannot open')
  } finally {
    store.close()
  }
})
