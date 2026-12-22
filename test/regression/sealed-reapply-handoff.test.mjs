import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/* 回归：密封官方宿主第一次解包后，resources/app 会被 findAiBase 命中。
   旧代码在这种情况下直接把 handoff 置空，第二次点「重新应用」只重写补丁、
   不挪开 app.asar，重启后当前进程仍读密封原件。 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url))
/** @param {string} rel @returns {string} */
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

test('密封态下即使 findAiBase 命中解包目录，重新应用也要绑定 asar handoff', () => {
  const ui = read('lib/redteam/ui.js')
  const locateSeg = ui.slice(ui.indexOf('const locate = await'), ui.indexOf('const aiBase = locate.aiBase'))
  assert.ok(locateSeg.includes('sealedAsarHandoffForAiBase'), '没有优先用 aiBase 反推 sealed asar handoff')
  assert.ok(locateSeg.includes('handoffForBase(base)'), '已有解包目录时没有把 handoff 传给应用流程')
  assert.match(
    locateSeg,
    /if \(base\) \{\s*let handoff = handoffForBase\(base\)/,
    '已有解包目录时不应再把 handoff 丢成 null'
  )
  assert.doesNotMatch(
    locateSeg,
    /if \(base\) return \{ aiBase: base, sealed: sealedLook, error: null, handoff: null \}/,
    '旧的提前返回 handoff:null 路径仍在'
  )
})

test('换包失败原因必须进面板摘要，不能被静默吞掉', () => {
  const ui = read('lib/redteam/ui.js')
  const swapSeg = ui.slice(ui.indexOf('let swapNote = ""'), ui.indexOf('const swapArranged'))
  assert.match(swapSeg, /let swapError = ""/, '没有换包失败变量')
  assert.match(swapSeg, /swapError = String\(/, '换包异常没有转成可见错误')
  assert.match(ui, /swapError,/, '响应对象没有暴露 swapError')
  assert.match(ui, /换包失败：\$\{swapError\}/, '换包失败没有进面板 summary')
})

test('core 仍导出 sealedAsarHandoff 和 aiBase handoff 供面板复用', () => {
  const core = read('lib/core.js')
  const asar = read('lib/core/asar-handoff.js')
  assert.match(asar, /export function sealedAsarHandoff/, 'sealedAsarHandoff 实现被移除')
  assert.match(asar, /export function sealedAsarHandoffForAiBase/, 'sealedAsarHandoffForAiBase 实现被移除')
  assert.match(core, /export \{[^}]*sealedAsarHandoff[^}]*sealedAsarHandoffForAiBase[^}]*\}/, 'core 兼容导出被移除')
})
