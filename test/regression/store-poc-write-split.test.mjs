import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-poc-write-'))

describe('pocWrite 拆分后 POC 写入、复用、引用、更新和删除保持原行为', () => {
  test('POC 全生命周期可正常闭环', () => {
    const store = new RedteamStore(path.join(temp, 'poc-write'))
    try {
      const engagementId = store.openEngagement('POC 拆分', ['192.0.2.0/24']).id
      const code = 'split-test-poc'

      const first = store.savePoc({
        code,
        title: '测试漏洞 PoC',
        kind: 'poc',
        content: 'GET /proof HTTP/1.1',
        verified: false,
        created_by: 'tester',
      })
      assert.equal(first.created, true)
      assert.ok(first.path)

      const repeat = store.savePoc({
        code,
        title: '测试漏洞 PoC 更新',
        kind: 'poc',
        content: 'GET /proof-v2 HTTP/1.1',
      })
      assert.equal(repeat.created, false)
      assert.equal(repeat.poc.title, '测试漏洞 PoC 更新')

      const fetched = store.getPoc(code)
      assert.equal(fetched.content, 'GET /proof-v2 HTTP/1.1')
      assert.deepEqual(fetched.references, [])
      assert.ok(Array.isArray(fetched.recent_usage))
      assert.ok(Array.isArray(fetched.recent_history))

      const used = store.markPocUsed(code, engagementId, {
        engagement_id: engagementId,
        actor: 'tester',
        note: '演练复用',
      })
      assert.equal(used.ok, true)
      assert.equal(used.hit_count, 1)

      store.addPocReference(code, {
        ref_type: 'engagement',
        ref_id: engagementId,
        label: '演练关联',
        actor: 'tester',
      })
      const withReference = store.getPoc(code)
      assert.equal(withReference.references.length, 1)
      assert.equal(withReference.references[0].ref_type, 'engagement')

      const updated = store.updatePoc(code, {
        verified: true,
        verified_note: '已验证',
        content: 'GET /verified HTTP/1.1',
      })
      assert.equal(updated.verified, 1)
      assert.equal(updated.verified_note, '已验证')
      assert.equal(updated.content, 'GET /verified HTTP/1.1')

      const removed = store.deletePoc(code)
      assert.equal(removed.ok, true)
      assert.equal(removed.deleted, true)
      assert.equal(store.getPoc(code), undefined)
    } finally {
      store.close()
    }
  })
})
