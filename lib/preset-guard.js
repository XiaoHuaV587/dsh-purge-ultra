/**
 * 预设行预检：注册前把解析不到的行标成 disabled，避免整个预设被判 broken。
 *
 * 为什么需要：desktop profile 由 Electron 端管理，组成跟 web 不同；同一个预设
 * 在 web 上 19 行全起得来，搬到 desktop 可能有一行包不存在。宿主只要有一行
 * never started，整个预设就标 registered-broken，模式下拉里直接「加载失败」，
 * 用户看到的是一个点不动的入口，而不是"少了某个工具"。
 *
 * 策略：缺失的行降级为 disabled 并记进 skipped 列表，其余照常注册。
 * 只降级，不删除 —— 用户装了对应包、下次启动就会自动恢复。
 */
import fs from 'node:fs'
import os from 'node:os'
import { resolve as resolvePath, join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

/** @typedef {{name?:string,disabled?:boolean,id?:string|number,plugins?:unknown[],[key:string]:unknown}} PresetRow */
/** @typedef {{plugins?:unknown[],[key:string]:unknown}} PresetDefinition */

/** 从哪些位置解析包名：宿主 profile 的 node_modules 才是真正的解析根。 */
export function defaultResolveBases() {
  const home = process.env.DSH_HOME || join(os.homedir(), '.dsh')
  /** @type {string[]} */
  const bases = []
  try {
    for (const name of fs.readdirSync(join(home, 'profiles'))) {
      const pj = join(home, 'profiles', name, 'package.json')
      if (fs.existsSync(pj)) bases.push(pj)
    }
  } catch { /* 没有 profiles 目录 */ }
  // 宿主 @deepseek-ai 包目录：profile 里没 hoist 时靠它解析
  for (const c of [
    process.env.DSH_AI_BASE,
    '/opt/dsh/node_modules/@deepseek-ai',
    join(process.env.ProgramFiles || '', 'dsh', 'resources', 'app', 'node_modules', '@deepseek-ai'),
    join(process.env.LOCALAPPDATA || '', 'Programs', 'dsh', 'resources', 'app', 'node_modules', '@deepseek-ai'),
    join(home, 'node_modules', '@deepseek-ai'),
  ]) {
    if (!c) continue
    if (fs.existsSync(c)) bases.push(join(c, 'dsh-session', 'package.json'))
  }
  // 插件自己的位置兜底
  bases.push(join(process.cwd(), 'package.json'))
  return bases
}

/** @param {string} name @param {string[]} bases @returns {boolean} */
function resolvableFrom(name, bases) {
  for (const base of bases) {
    try {
      createRequire(base).resolve(name)
      return true
    } catch { /* 换下一个根 */ }
  }
  return false
}

/** 一行是否能在当前运行时解析到。相对路径按 preset 目录解析。 */
/** @param {string} name @param {string} presetDir @param {string[]} [bases] @returns {boolean} */
export function canResolveRow(name, presetDir, bases = defaultResolveBases()) {
  if (typeof name !== 'string' || name === '') return true
  // 宿主内置行：cordis:group 这类不是包名
  if (name.startsWith('cordis:')) return true
  // readCompositionRows 已经把相对模块解析成 file:// URL
  if (name.startsWith('file://')) {
    try {
      fs.accessSync(fileURLToPath(name))
      return true
    } catch {
      return false
    }
  }
  if (name.startsWith('./') || name.startsWith('../') || name.startsWith('/')) {
    try {
      fs.accessSync(resolvePath(presetDir, name))
      return true
    } catch {
      return false
    }
  }
  return resolvableFrom(name, bases)
}

/** 递归处理 group 里的子行。 */
/** @param {unknown[]} rows @param {string} presetDir @param {(string|number)[]} skipped @param {string[]} bases @returns {unknown[]} */
function walk(rows, presetDir, skipped, bases) {
  const out = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') { out.push(row); continue }
    const copy = /** @type {PresetRow} */ ({ .../** @type {object} */ (row) })
    // group / roster 形态：子行放在 plugins 里
    if (Array.isArray(copy.plugins)) {
      copy.plugins = walk(copy.plugins, presetDir, skipped, bases)
    }
    if (copy.name && copy.disabled !== true && !canResolveRow(copy.name, presetDir, bases)) {
      copy.disabled = true
      skipped.push(copy.id || copy.name)
    }
    out.push(copy)
  }
  return out
}

/**
 * @param {PresetDefinition} definition readPresetDefinition 的产物
 * @param {string} presetDir 预设目录（相对模块名按它解析）
 * @returns {{definition:PresetDefinition,skipped:(string|number)[]}} skipped 是本次被动降级的行 id
 */
export function degradeUnresolvableRows(definition, presetDir) {
  if (!definition || !Array.isArray(definition.plugins)) return { definition, skipped: [] }
  /** @type {(string|number)[]} */
  const skipped = []
  const bases = defaultResolveBases()
  const plugins = walk(definition.plugins, presetDir, skipped, bases)
  return { definition: { ...definition, plugins }, skipped }
}
