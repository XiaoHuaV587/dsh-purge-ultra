import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RedteamStore } from '../../lib/redteam/store-core.js'

const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dshp-template-index-'))

/** @param {string} root @param {string} rel @param {string} body */
function writeTemplate(root, rel, body) {
  const file = path.join(root, 'toolkit', 'nuclei-templates', rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body, 'utf8')
}

test('模板索引拆分：无模板目录时返回空结果而不是报错', () => {
  const store = new RedteamStore(tempRoot())
  assert.deepEqual(store.templateStats(), { dir: null, total: 0, cve: 0 })
  assert.deepEqual(
    store.searchTemplates('cve', 10, 0),
    { dir: null, total: 0, matched: 0, offset: 0, items: [] },
  )
  store.close()
})

test('模板索引拆分：默认目录发现、统计、关键字检索和分页保持可用', () => {
  const root = tempRoot()
  const store = new RedteamStore(root)
  writeTemplate(root, 'http/cves/CVE-2026-1-a.yaml', 'id: a\nname: Apache RCE\nseverity: critical\ntags: cve,rce,apache\n')
  writeTemplate(root, 'http/cves/CVE-2026-2-b.yaml', 'id: b\nname: Nginx RCE\nseverity: high\ntags: cve,rce,nginx\n')
  writeTemplate(root, 'network/dns-d.yaml', 'id: d\nname: DNS probe\nseverity: medium\ntags: dns,network\n')

  const stats = store.templateStats()
  assert.equal(stats.total, 3)
  assert.equal(stats.cve, 2)
  assert.ok(stats.dir.endsWith(path.join('toolkit', 'nuclei-templates')))

  const firstPage = store.searchTemplates('rce', 1, 0)
  assert.equal(firstPage.total, 3)
  assert.equal(firstPage.matched, 2)
  assert.equal(firstPage.items.length, 1)
  const secondPage = store.searchTemplates('rce', 1, 1)
  assert.equal(secondPage.items.length, 1)
  assert.notEqual(firstPage.items[0].path, secondPage.items[0].path)

  const network = store.searchTemplates('', 10, 0, 'network')
  assert.equal(network.matched, 1)
  assert.equal(network.items[0].path, 'network/dns-d.yaml')
  assert.ok(fs.existsSync(path.join(root, 'pocs', '.nuclei-index.json')))
  store.close()
})
