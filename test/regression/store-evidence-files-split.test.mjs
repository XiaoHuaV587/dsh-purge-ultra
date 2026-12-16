/**
 * store-evidence-files 拆分回归：确认截图、攻击文件类门面和 dispatch 行为不变。
 */
import { describe, test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-files-'))
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ } })

const { RedteamStore, dispatch } = await import(pathToFileURL(path.join(ROOT, 'lib', 'redteam', 'store-core.js')).href)

describe('store-evidence-files 外置后类门面保持原行为', () => {
  test('截图可登记、列表、读取和删除，URL 保持 shots 相对路径', () => {
    const store = new RedteamStore(path.join(tmp, 'shots'))
    const id = store.openEngagement('截图拆分', ['10.0.0.0/8']).id
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])

    const added = store.addShot(id, {
      data_base64: png.toString('base64'),
      file: 'evidence.png',
      label: '现场证据',
      kind: 'screenshot',
    })
    assert.equal(added.ok, true)
    assert.equal(added.file, 'evidence.png')

    const listed = store.listShots(id, {})
    assert.equal(listed.items.length, 1)
    assert.equal(listed.items[0].url, 'shots/evidence.png')
    assert.equal(listed.items[0].label, '现场证据')

    const read = store.readShot(id, listed.items[0].id)
    assert.equal(read.base64, png.toString('base64'))

    const removed = store.deleteShot(id, listed.items[0].id)
    assert.equal(removed.ok, true)
    assert.equal(store.listShots(id, {}).items.length, 0)
    assert.throws(() => store.readShot(id, listed.items[0].id), /shot not found/)
    store.close()
  })

  test('攻击文件可写入、分组、读取，缺少 evidence 被拒绝', () => {
    const store = new RedteamStore(path.join(tmp, 'attack'))
    const id = store.openEngagement('攻击文件拆分', ['10.0.0.0/8']).id

    assert.throws(
      () => store.addAttackFile(id, { target: '10.0.0.1', name: 'poc.sh', content: 'id' }),
      /evidence required/,
    )

    const saved = store.addAttackFile(id, {
      target: '10.0.0.1',
      name: 'poc.sh',
      content: 'id',
      kind: 'poc',
      evidence: '已验证命令执行',
    })
    assert.equal(saved.kind, 'poc')
    assert.equal(store.listAttackFiles(id, { target: '10.0.0.1' }).length, 1)

    const tree = store.attackFileTree(id)
    assert.equal(tree.length, 1)
    assert.equal(tree[0].target, '10.0.0.1')
    assert.equal(tree[0].count, 1)

    const row = store.listAttackFiles(id, {})[0]
    const read = store.readAttackFile(id, row.id)
    assert.equal(read.content, 'id')
    store.close()
  })

  test('dispatch 截图和攻击文件操作仍可用', () => {
    const store = new RedteamStore(path.join(tmp, 'dispatch'))
    const id = store.openEngagement('分发证据文件', ['10.0.0.0/8']).id
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9])

    const shot = dispatch(store, {
      op: 'shotAdd',
      engagement: id,
      shot: { data_base64: png.toString('base64'), file: 'd.png', kind: 'screenshot' },
    })
    assert.equal(shot.ok, true)
    assert.equal(dispatch(store, { op: 'shots', engagement: id }).items.length, 1)

    const file = dispatch(store, {
      op: 'addAttackFile',
      engagement: id,
      file: {
        target: '10.0.0.2', name: 'exp.sh', content: 'whoami', kind: 'exp', evidence: '已回显',
      },
    })
    assert.equal(file.ok, true)
    const folders = dispatch(store, { op: 'attackFiles', engagement: id }).items
    assert.equal(folders.length, 1)
    assert.equal(folders[0].target, '10.0.0.2')
    store.close()
  })
})
