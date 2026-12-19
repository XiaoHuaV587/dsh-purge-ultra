import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-detail-query-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)

test('getAsset keeps detail shape, observation cap/order, and incoming plus outgoing edges', () => {
  const store = new RedteamStore(path.join(tmp, 'store'))
  try {
    const engagementId = store.openEngagement('asset detail', ['192.0.2.0/24']).id
    store.importBundle(engagementId, { assets: [{ ip: '192.0.2.9' }] })
    const db = store.db(engagementId)
    const assetId = db.prepare('SELECT id FROM asset WHERE ip = ?').get('192.0.2.9').id
    const insertObservation = db.prepare(`INSERT INTO observation(entity_kind, entity_id, attr, value, provenance, tool, collected_at)
      VALUES('asset', ?, 'sample', ?, 'passive', 'test', ?)`)
    for (let i = 0; i < 205; i += 1) {
      insertObservation.run(assetId, String(i), `2026-12-14T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`)
    }
    const insertEdge = db.prepare(`INSERT INTO edge(src_kind, src_id, dst_kind, dst_id, relation, confidence)
      VALUES(?, ?, ?, ?, ?, ?)`)
    insertEdge.run('asset', String(assetId), 'domain', 'example.test', 'resolves', 0.9)
    insertEdge.run('segment', '192.0.2.0/24', 'asset', String(assetId), 'contains', 1)

    const detail = store.getAsset(engagementId, assetId)
    assert.equal(detail.ip, '192.0.2.9')
    assert.equal(detail.observations.length, 200)
    assert.equal(detail.observations[0].value, '204')
    assert.equal(detail.observations.at(-1).value, '5')
    assert.deepEqual(new Set(detail.edges.map(/** @param {{ relation: string }} edge */ (edge) => edge.relation)), new Set(['resolves', 'contains']))
    assert.equal(store.getAsset(engagementId, -1), undefined)
  } finally {
    store.close()
  }
})
