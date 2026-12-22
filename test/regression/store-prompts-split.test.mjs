/**
 * store-prompts 拆分回归：确认类门面、默认提示词、用户自写保留和重置行为不变。
 */
import { describe, test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'store-prompts-'))
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ } })

const core = await import(pathToFileURL(path.join(ROOT, 'lib', 'redteam', 'store-core.js')).href)
const { RedteamStore, DEFAULT_PROMPTS, dispatch } = core

describe('store-prompts 外置后类门面保持原行为', () => {
  test('打开靶标后可列出全部默认角色，且默认文件可自动创建', () => {
    const store = new RedteamStore(path.join(tmp, 'default'))
    const id = store.openEngagement('提示词拆分', ['10.0.0.0/8']).id
    const prompts = store.listPrompts(id)

    assert.equal(prompts.length, Object.keys(DEFAULT_PROMPTS).length)
    for (const item of /** @type {Array<{ role: keyof typeof DEFAULT_PROMPTS, content: string, updated_at: string | null, planner: boolean, dispatcher: boolean }>} */ (prompts)) {
      assert.equal(item.content, DEFAULT_PROMPTS[item.role])
      assert.ok(item.updated_at !== null)
      assert.equal(item.planner, item.role === 'plan')
      assert.equal(item.dispatcher, item.role !== 'plan')
    }
    store.close()
  })

  test('用户自写内容不会被默认刷新覆盖，重置后恢复默认', () => {
    const store = new RedteamStore(path.join(tmp, 'custom'))
    const id = store.openEngagement('自定义提示词', ['10.0.0.0/8']).id

    const saved = store.savePrompt(id, 'recon', '用户自定义侦察提示词')
    assert.equal(saved.role, 'recon')
    assert.equal(store.readPromptManifest(id).recon, undefined)
    assert.equal(store.listPrompts(id).find(/** @param {{ role: string, content: string }} item */ (item) => item.role === 'recon').content, '用户自定义侦察提示词')

    const refreshed = store.refreshDefaultPrompts(id)
    assert.equal(refreshed.changed, 0)
    assert.deepEqual(refreshed.kept, ['recon'])
    assert.equal(store.listPrompts(id).find(/** @param {{ role: string, content: string }} item */ (item) => item.role === 'recon').content, '用户自定义侦察提示词')

    const reset = store.resetPrompts(id, 'recon')
    assert.deepEqual(reset.reset, ['recon'])
    assert.equal(store.listPrompts(id).find(/** @param {{ role: string, content: string }} item */ (item) => item.role === 'recon').content, DEFAULT_PROMPTS.recon)
    assert.ok(store.readPromptManifest(id).recon)
    store.close()
  })

  test('未知角色拒绝写入，dispatch 提示词操作仍可用', () => {
    const store = new RedteamStore(path.join(tmp, 'dispatch'))
    const id = store.openEngagement('分发提示词', ['10.0.0.0/8']).id

    assert.throws(() => store.savePrompt(id, 'unknown', 'x'), /unknown role/)

    const listed = dispatch(store, { op: 'prompts', engagement: id })
    assert.equal(listed.ok, true)
    assert.equal(listed.roles.length, Object.keys(DEFAULT_PROMPTS).length)

    const saved = dispatch(store, {
      op: 'savePrompt', engagement: id, role: 'assess', content: 'dispatch 自定义',
    })
    assert.equal(saved.ok, true)
    assert.equal(
      dispatch(store, { op: 'prompts', engagement: id }).roles.find(/** @param {{ role: string, content: string }} item */ (item) => item.role === 'assess').content,
      'dispatch 自定义',
    )

    const reset = dispatch(store, { op: 'resetPrompts', engagement: id, role: 'assess' })
    assert.equal(reset.ok, true)
    assert.equal(
      dispatch(store, { op: 'prompts', engagement: id }).roles.find(/** @param {{ role: string, content: string }} item */ (item) => item.role === 'assess').content,
      DEFAULT_PROMPTS.assess,
    )
    store.close()
  })
})
