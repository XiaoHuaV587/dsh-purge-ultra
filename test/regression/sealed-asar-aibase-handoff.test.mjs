import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))

async function loadCore() {
  return import(pathToFileURL(path.join(ROOT, 'lib', 'core.js')).href)
}

function makeSealedHost() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-aibase-handoff-'))
  const install = path.join(root, 'deepseek-harness')
  const resources = path.join(install, 'resources')
  const app = path.join(resources, 'app')
  const aiBase = path.join(app, 'dsh', 'node_modules', '@deepseek-ai')
  fs.mkdirSync(path.join(aiBase, 'dsh-agent-instructions', 'lib'), { recursive: true })
  fs.writeFileSync(path.join(resources, 'app.asar'), 'fake-asar')
  const exeName = process.platform === 'win32' ? 'deepseek-harness.exe' : 'deepseek-harness'
  const exe = path.join(install, exeName)
  fs.writeFileSync(exe, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n')
  fs.chmodSync(exe, 0o755)
  return { root, install, resources, app, aiBase, exe, asar: path.join(resources, 'app.asar') }
}

test('web-like 面板进程里，helper 能从 aiBase 反推 sealed asar handoff', async () => {
  const host = makeSealedHost()
  process.env.DSH_HOME = path.join(host.root, '.dsh')
  delete process.env.DSH_BASE
  delete process.env.DSH_SURFACE

  const core = await loadCore()
  assert.equal(typeof core.sealedAsarHandoffForAiBase, 'function')
  const handoff = core.sealedAsarHandoffForAiBase(host.aiBase)
  assert.deepEqual(Object.keys(handoff).sort(), ['aiBase', 'asar', 'exe', 'swapAsar'].sort())
  assert.equal(handoff.asar, host.asar)
  assert.equal(handoff.aiBase, host.aiBase)
  assert.equal(handoff.swapAsar, true)
  assert.equal(handoff.exe, host.exe)
})

test('helper 只在真实 sealed resources/app 解包树下返回 handoff', async () => {
  const host = makeSealedHost()
  process.env.DSH_HOME = path.join(host.root, '.dsh')
  const core = await loadCore()
  fs.rmSync(host.asar, { force: true })
  assert.equal(core.sealedAsarHandoffForAiBase(host.aiBase), null)

  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-aibase-outside-'))
  fs.writeFileSync(path.join(outside, 'package.json'), '{}')
  assert.equal(core.sealedAsarHandoffForAiBase(outside), null)
})

test('aiBase handoff 可直接驱动 asar 挪开，不依赖 DSH_BASE 或 surface 线索', async () => {
  const host = makeSealedHost()
  process.env.DSH_HOME = path.join(host.root, '.dsh')
  delete process.env.DSH_BASE
  delete process.env.DSH_SURFACE

  const core = await loadCore()
  const handoff = core.sealedAsarHandoffForAiBase(host.aiBase)
  assert.ok(handoff)
  const swapped = core.scheduleSealedDesktopRestart(handoff)
  assert.equal(swapped.renamed, true)
  assert.equal(fs.existsSync(host.asar), false)
  assert.equal(fs.existsSync(host.asar + '.bak'), true)
})

test('gatherState 在 web/profile 侧也能从 aiBase 反推 sealed host 状态', async () => {
  const host = makeSealedHost()
  process.env.DSH_HOME = path.join(host.root, '.dsh')
  process.env.DSH_BASE = host.aiBase
  delete process.env.DSH_SURFACE

  const core = await loadCore()
  const state = await core.gatherState()
  assert.equal(state.ai_base, host.aiBase)
  assert.equal(state.asar_still_sealed, true)
  assert.equal(state.desktop_exe, host.exe)
  assert.equal(state.desktop_install, host.exe)
  assert.equal(core.desktopAsarStillSealed({ aiBase: host.aiBase }), true)

  fs.rmSync(host.asar, { force: true })
  assert.equal(core.desktopAsarStillSealed({ aiBase: host.aiBase }), false)
})

test('重启换包路径也复用 aiBase sealed handoff，不只看当前进程桌面线索', async () => {
  const host = makeSealedHost()
  process.env.DSH_HOME = path.join(host.root, '.dsh')
  process.env.DSH_BASE = host.aiBase
  delete process.env.DSH_SURFACE

  const core = await loadCore()
  const handoff = core.resolveSealedDesktopHandoff({ aiBase: host.aiBase })
  assert.ok(handoff)
  assert.equal(handoff.exe, host.exe)
  assert.equal(handoff.asar, host.asar)

  const source = fs.readFileSync(path.join(ROOT, 'lib', 'core', 'sealed-desktop.js'), 'utf8')
  const restartSeg = source.slice(
    source.indexOf('export function restartSealedDesktopIfNeeded'),
    source.indexOf('/** 自定义安装目录写入')
  )
  assert.match(restartSeg, /const handoff = resolveSealedDesktopHandoff\(input\)/)
})

test('explicit aiBase wins over discover-provided desktop handoff', async () => {
  const explicitHost = makeSealedHost()
  const discoveredHost = makeSealedHost()
  process.env.DSH_HOME = path.join(explicitHost.root, '.dsh')
  delete process.env.DSH_BASE
  process.env.DSH_SURFACE = 'web'

  const core = await loadCore()
  const viaDiscover = core.resolveSealedDesktopHandoff({
    discover: true,
    aiBase: explicitHost.aiBase,
    execPath: discoveredHost.exe,
    resourcesPath: discoveredHost.resources,
  })
  assert.ok(viaDiscover)
  assert.equal(viaDiscover.exe, discoveredHost.exe)

  const explicit = core.resolveSealedDesktopHandoff({
    discover: true,
    explicitAiBase: true,
    aiBase: explicitHost.aiBase,
    execPath: discoveredHost.exe,
    resourcesPath: discoveredHost.resources,
  })
  assert.ok(explicit)
  assert.equal(explicit.exe, explicitHost.exe)
  assert.equal(explicit.asar, explicitHost.asar)
  assert.equal(explicit.aiBase, explicitHost.aiBase)
})
