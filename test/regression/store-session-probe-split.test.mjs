import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, 'lib/redteam/store-core.js')).href)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-session-probe-'))

describe('sessionProbe 拆分后会话总览和连通性保持原行为', () => {
  test('会话总览统计 WebShell 和隧道，探测后回写在线状态', async () => {
    const httpServer = http.createServer((req, res) => {
      assert.equal(req.method, 'GET')
      res.writeHead(200).end('ok')
    })
    const tcpServer = net.createServer((socket) => socket.end())
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', /** @type {()=>void} */ (resolve)))
    await new Promise((resolve) => tcpServer.listen(0, '127.0.0.1', /** @type {()=>void} */ (resolve)))
    const httpAddress = /** @type {import('node:net').AddressInfo} */ (httpServer.address())
    const tcpAddress = /** @type {import('node:net').AddressInfo} */ (tcpServer.address())

    const store = new RedteamStore(path.join(temp, 'sessions'))
    try {
      const id = store.openEngagement('sessions', ['10.0.0.0/8']).id
      store.addWebshell(id, {
        url: `http://127.0.0.1:${httpAddress.port}/shell`,
        status: 'offline',
        shell_type: 'custom',
      })
      store.addTunnel(id, {
        kind: 'socks5',
        listen: `127.0.0.1:${tcpAddress.port}`,
        entry_kind: 'target-outbound',
        status: 'down',
      })

      const summary = store.sessionSummary(id)
      assert.equal(summary.webshells.length, 1)
      assert.equal(summary.tunnels.length, 1)
      assert.equal(summary.totals.webshells, 1)
      assert.equal(summary.totals.tunnels, 1)
      assert.equal(summary.totals.tunnelsLegit, 1)
      assert.equal(summary.totals.tunnelsSelfOnly, 0)

      const result = await store.probeSessions(id, { timeoutMs: 1000 })
      assert.equal(result.webshells.length, 1)
      assert.equal(result.tunnels.length, 1)
      assert.equal(result.webshells[0].status, 'online')
      assert.equal(result.tunnels[0].status, 'active')

      const after = store.sessionSummary(id)
      assert.equal(after.webshells[0].status, 'online')
      assert.equal(after.tunnels[0].status, 'active')
      assert.equal(after.totals.webshellsOnline, 1)
      assert.equal(after.totals.tunnelsActive, 1)
    } finally {
      store.close()
      httpServer.close()
      tcpServer.close()
    }
  })
})
