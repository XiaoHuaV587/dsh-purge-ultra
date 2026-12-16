/**
 * store-access-assets 拆分回归：确认凭据、访问会话、WebShell 和隧道门面保持原行为。
 */
import { describe, test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'access-assets-'))
process.env.PURGE_CRED_KEY_FILE = path.join(tmp, 'credential.key')
after(() => {
  delete process.env.PURGE_CRED_KEY_FILE
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
})

const { RedteamStore, dispatch } = await import(pathToFileURL(path.join(ROOT, 'lib', 'redteam', 'store-core.js')).href)

describe('store-access-assets 外置后类门面保持原行为', () => {
  test('凭据、访问会话、WebShell 和隧道可登记并查询', () => {
    const store = new RedteamStore(path.join(tmp, 'crud'))
    const id = store.openEngagement('访问资产拆分', ['10.0.0.0/8']).id

    const credential = store.addCredential(id, {
      host: '10.0.0.8', username: 'admin', secret_value: 'p@ss', secret_type: 'password',
    })
    const credentials = store.listCredentials(id, { host: '10.0.0.8' })
    assert.equal(credential.id, credentials[0].id)
    assert.equal(credentials[0].secret_value, 'p@ss')
    assert.match(String(credentials[0].secret_enc), /^pucred1:/)
    assert.notEqual(credentials[0].secret_plain, true)

    store.addAccess(id, { host: '10.0.0.8', username: 'admin', method: 'ssh' })
    const accesses = store.listAccess(id, { host: '10.0.0.8' })
    assert.equal(accesses[0].method, 'ssh')

    store.addWebshell(id, { url: 'http://10.0.0.8/shell.php', shell_type: 'custom', pass_key: 'k' })
    const webshells = store.listWebshells(id, {})
    assert.equal(webshells[0].url, 'http://10.0.0.8/shell.php')
    assert.deepEqual(store.updateWebshell(id, webshells[0].id, { status: 'dead' }), { updated: true })
    assert.equal(store.listWebshells(id, { status: 'dead' }).length, 1)

    const tunnel = store.addTunnel(id, {
      kind: 'socks5', listen: '127.0.0.1:1080', entry_kind: 'target-http',
    })
    const tunnels = store.listTunnels(id, {})
    assert.equal(tunnel.id, tunnels[0].id)
    assert.equal(tunnels[0].legit, true)
    assert.equal(tunnels[0].entry_kind_label, '经目标 WebShell/HTTP 通道（suo5 / Neo-ReGeorg）')
    store.close()
  })

  test('非法 URL、非法 entry_kind 和空必填字段继续 fail-closed', () => {
    const store = new RedteamStore(path.join(tmp, 'invalid'))
    const id = store.openEngagement('非法访问资产', ['10.0.0.0/8']).id

    assert.throws(() => store.addCredential(id, { username: 'admin' }), /添加凭据需要 host/)
    assert.throws(() => store.addAccess(id, { method: 'ssh' }), /添加访问记录需要 host/)
    assert.throws(() => store.addWebshell(id, { url: 'javascript:alert(1)' }), /webshell.url 非法/)
    assert.throws(
      () => store.addTunnel(id, { entry_kind: 'bad-kind' }),
      /entry_kind 非法.*target-outbound.*target-http.*target-agent.*self-only/,
    )
    assert.throws(() => store.updateTunnel(id, 1, { status: 'bad' }), /tunnel status 非法/)
    store.close()
  })

  test('dispatch 凭据和隧道操作仍可用', () => {
    const store = new RedteamStore(path.join(tmp, 'dispatch'))
    const id = store.openEngagement('分发访问资产', ['10.0.0.0/8']).id

    const added = dispatch(store, {
      op: 'addCredential', engagement: id,
      credential: { host: '10.0.0.9', username: 'root', secret_value: 'toor' },
    })
    assert.equal(added.ok, true)
    const listed = dispatch(store, { op: 'credentials', engagement: id })
    assert.equal(listed.items[0].secret_value, 'toor')
    assert.equal(listed.migration.migrated, 0)
    assert.equal(listed.migration.failed, false)
    assert.equal(listed.migration.reason, '')

    const tunnel = dispatch(store, {
      op: 'addTunnel', engagement: id,
      tunnel: { entry_kind: 'target-agent', kind: 'ssh', listen: '127.0.0.1:22' },
    })
    assert.equal(tunnel.ok, true)
    const tunnels = dispatch(store, { op: 'tunnels', engagement: id })
    assert.equal(tunnels.items[0].legit, true)
    store.close()
  })
})
