/**
 * 学霸模式自举（host 半侧）
 *
 * 与红队模式对等的独立 agent preset，但更轻：
 *   1. 把 `presets/study` 落到 `$DSH_HOME/.agent-presets/study/`
 *   2. 通过 agentPresets.register() 注册到模式下拉
 * 学霸模式没有专用工具、没有技能目录、没有锚点门，全部用宿主通用工具 + 教学人设。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readPresetDefinition } from '../redteam/preset-composition.js'
import { degradeUnresolvableRows } from '../preset-guard.js'

/** Cordis 插件名。 */
export const name = 'purge-ultra-study'

/** 与红队一致：不硬依赖 agentPresets，就绪后软取并声明。 */
export const inject = []

/** 模式下拉里的预设 id（目录名 / registry id）。 */
export const STUDY_PRESET_ID = 'study'

/** 插件根目录（lib/study → 上两级）。 */
export function packagePaths() {
  const root = fileURLToPath(new URL('../..', import.meta.url))
  return {
    root,
    presets: join(root, 'presets'),
    presetDir: join(root, 'presets', 'study'),
  }
}

/** 用户 preset 根（与 dsh-agent-presets 的 USER_PRESET_DIR 保持一致）。 */
export function userPresetRoot() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, '.agent-presets')
}

/** 学霸模式数据目录（放注册状态文件）。 */
export function studyDataDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'purge-ultra')
}

/**
 * P4：读取学霸预设注册声明，供面板/HTTP 展示。
 * 注册失败时状态只落在文件里、用户无感知；这里把它读出来，文件缺失/损坏也给安全占位。
 */
export function readStudyDeclare() {
  const file = join(studyDataDir(), 'study-preset-declare.json')
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : { ok: false, phase: 'bad-declare' }
  } catch (error) {
    if (existsSync(file)) return { ok: false, phase: 'bad-declare', error: String(error?.message || error) }
    return { ok: false, phase: 'no-declare' }
  }
}

/**
 * P3：校验已落地预设是否完整可解析。
 * 只看 existsSync 会把半截 agent.cordis.yml（落地时被杀/断电/磁盘满）当成健康副本，
 * 之后每次启动都 kept、注册抛错，学霸模式永久不可用。这里要求能解析且插件行非空。
 */
function presetIsHealthy(target) {
  try {
    const def = readPresetDefinition(STUDY_PRESET_ID, target)
    return Array.isArray(def.plugins) && def.plugins.length > 0
  } catch {
    return false
  }
}

/**
 * P6：递归收集随包预设目录下全部文件（相对 posix 路径）。
 * 旧实现只 readdirSync 扫一层，将来加入子目录（如预设级 skills）会被静默漏掉。
 */
function listPresetFiles(srcDir, rel = '') {
  const out = []
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      out.push(...listPresetFiles(join(srcDir, entry.name), relPath))
    } else if (entry.isFile()) {
      out.push(relPath)
    }
  }
  return out
}

/**
 * 把随包预设落到用户目录。
 * 已存在且健康、非强制刷新 → 保留用户副本；损坏/不完整 → 自动重建；否则整份复制随包模板。
 * 写入走 .tmp → rename 原子替换，避免落地中途留下半截文件。
 */
export function installPreset(options = {}) {
  const paths = packagePaths()
  const target = join(userPresetRoot(), STUDY_PRESET_ID)
  const log = options.log ?? (() => {})
  const presetFile = join(target, 'agent.cordis.yml')

  if (existsSync(presetFile) && options.force !== true) {
    if (presetIsHealthy(target)) {
      log(`已存在且健康的用户预设 ${target}，保留不动（要覆盖：STUDY_PRESET_REFRESH=1 启动一次）`)
      return { action: 'kept', dir: target }
    }
    // P3：损坏副本不再永久 kept，自动清掉重建。
    log(`检测到损坏/不完整的预设，自动重建：${target}`)
    rmSync(target, { recursive: true, force: true })
  } else if (options.force === true && existsSync(target)) {
    // force 时整份重建：先删掉目标目录，清掉模板里已不存在的旧文件，再复制。
    rmSync(target, { recursive: true, force: true })
  }

  mkdirSync(target, { recursive: true })
  for (const rel of listPresetFiles(paths.presetDir)) {
    const dest = join(target, rel)
    mkdirSync(dirname(dest), { recursive: true })
    const text = readFileSync(join(paths.presetDir, rel), 'utf8')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
    // P3：先写临时文件再原子改名，落地过程被杀也不会留下半截正式文件。
    const tmp = `${dest}.tmp`
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, dest)
  }
  log(`学霸模式预设已安装到 ${target}`)
  return { action: 'installed', dir: target }
}

/**
 * @param ctx - 插件上下文。
 */
export function apply(ctx) {
  const paths = packagePaths()
  let result
  try {
    result = installPreset({
      force: process.env.STUDY_PRESET_REFRESH === '1',
      log: (msg) => ctx.logger?.info?.('study-mode: ' + msg),
    })
  } catch (error) {
    ctx.logger?.error?.('study-mode: 预设安装失败：%s', error && error.message ? error.message : String(error))
    result = { action: 'failed', dir: join(userPresetRoot(), STUDY_PRESET_ID) }
  }

  const statusFile = join(studyDataDir(), 'study-preset-declare.json')
  const writeStatus = (patch) => {
    try {
      mkdirSync(studyDataDir(), { recursive: true })
      let prev = {}
      try { prev = JSON.parse(readFileSync(statusFile, 'utf8')) } catch { /* first */ }
      const next = { ...prev, ...patch, at: new Date().toISOString() }
      if (patch.ok === true) {
        if (patch.error === undefined) delete next.error
        if (patch.broken === undefined) delete next.broken
        if (patch.duplicate === undefined) delete next.duplicate
      }
      writeFileSync(statusFile, JSON.stringify(next, null, 2), 'utf8')
    } catch { /* ignore */ }
  }
  writeStatus({ ok: false, phase: 'apply-start', presetDir: result.dir })

  let releaseDeclared
  let closed = false
  const softRegistry = () => {
    try {
      if (ctx.agentPresets && typeof ctx.agentPresets.register === 'function') return ctx.agentPresets
    } catch { /* without inject */ }
    try {
      const reg = ctx.get('agentPresets')
      if (reg && typeof reg.register === 'function') return reg
    } catch { /* missing */ }
    return null
  }
  const undeclare = async () => {
    const dispose = releaseDeclared
    releaseDeclared = undefined
    if (!dispose) return
    try { await dispose() } catch (error) {
      ctx.logger?.warn?.('study-mode: undeclare failed: %s', error?.message || String(error))
    }
  }
  const buildDefinition = () => {
    const fromDisk = join(userPresetRoot(), STUDY_PRESET_ID)
    if (!existsSync(join(fromDisk, 'agent.cordis.yml'))) {
      installPreset({ force: false, log: () => {} })
    }
    const readyDir = existsSync(join(userPresetRoot(), STUDY_PRESET_ID, 'agent.cordis.yml'))
      ? join(userPresetRoot(), STUDY_PRESET_ID)
      : paths.presetDir
    const def = readPresetDefinition(STUDY_PRESET_ID, readyDir)
    // desktop profile 行集合跟 web 不同：解析不到的降级为 disabled，避免整个预设被判 broken。
    const guarded = degradeUnresolvableRows(def, readyDir)
    if (guarded.skipped.length) {
      try { writeStatus({ ok: true, skippedRows: guarded.skipped }) } catch { /* ignore */ }
      try { ctx.logger?.info?.('study-mode: skipped rows: %s', guarded.skipped.join(',')) } catch { /* ignore */ }
    }
    return guarded.definition
  }
  const registerOnce = (registry) => {
    let definition
    try {
      definition = buildDefinition()
    } catch (error) {
      writeStatus({ ok: false, phase: 'read-failed', error: error?.message || String(error) })
      ctx.logger?.warn?.('study-mode: read preset failed: %s', error?.message || String(error))
      return
    }
    writeStatus({
      ok: false,
      phase: 'registering',
      id: definition.id,
      name: definition.name,
      plugins: Array.isArray(definition.plugins) ? definition.plugins.length : -1,
    })
    Promise.resolve()
      .then(async () => {
        await undeclare()
        // 表里残留同名项先摘掉，避免 Duplicate agent preset
        try {
          const rows = typeof registry.list === 'function' ? await registry.list() : []
          const dup = (rows || []).find((r) => r && r.id === STUDY_PRESET_ID)
          if (dup && typeof registry.unregister === 'function') await registry.unregister(STUDY_PRESET_ID)
        } catch { /* 没有 list/unregister 就交给宿主判断 */ }
        /* 第 4 轮 P2：register 是异步的，若 await 期间插件已卸载（closed=true），
           清理函数跑的时候句柄还没拿到、撤不掉。这里落地后补查一次，已关闭就自己撤销。 */
        const dispose = await registry.register(definition)
        if (closed) {
          try { await dispose() } catch { /* 宿主侧清理失败不阻塞 */ }
          releaseDeclared = undefined
        } else {
          releaseDeclared = dispose
        }
        let broken = null
        try {
          const row = (await registry.list()).find((p) => p.id === STUDY_PRESET_ID)
          broken = row?.broken || null
        } catch { /* ignore */ }
        writeStatus({
          ok: !broken,
          error: null,
          phase: broken ? 'registered-broken' : 'registered',
          id: definition.id,
          name: definition.name,
          plugins: Array.isArray(definition.plugins) ? definition.plugins.length : -1,
          broken,
        })
        if (broken) ctx.logger?.warn?.('study-mode: declared but broken: %s', broken)
        else ctx.logger?.info?.('study-mode: declared for mode dropdown: %s', definition.name || STUDY_PRESET_ID)
      })
      .catch((error) => {
        writeStatus({ ok: false, phase: 'register-failed', error: error?.message || String(error) })
        ctx.logger?.warn?.('study-mode: register failed: %s', error?.message || String(error))
      })
  }

  ctx.effect(() => {
    let tries = 0
    const tick = () => {
      if (closed) return true
      tries += 1
      const registry = softRegistry()
      if (!registry) {
        writeStatus({ ok: false, phase: 'waiting-registry', tries })
        return false
      }
      registerOnce(registry)
      return true
    }
    let timer
    let stop
    if (!tick()) {
      timer = setInterval(() => {
        if (tick()) {
          clearInterval(timer)
          timer = undefined
          if (stop) clearTimeout(stop)
        }
      }, 400)
      if (typeof timer.unref === 'function') timer.unref()
      stop = setTimeout(() => {
        if (timer) {
          clearInterval(timer)
          timer = undefined
          writeStatus({ ok: false, phase: 'timeout-waiting-registry', tries })
        }
      }, 45000)
      try { stop.unref?.() } catch { /* ignore */ }
    }
    return () => {
      closed = true
      if (timer) clearInterval(timer)
      if (stop) clearTimeout(stop)
      void undeclare()
    }
  }, 'purge-ultra-study: declare agent preset')

  ctx.provide('studyMode', Object.freeze({ paths, preset: result }))
  ctx.logger?.info?.('study-mode: 就绪（预设 %s）', result.dir)
}

export default { name, inject, apply }
