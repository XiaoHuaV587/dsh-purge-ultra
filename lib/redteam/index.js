/**
 * purge-ultra 演练台自举（host 半侧）
 *
 * 资产库、工具、预设、技能都在本插件目录内。本文件负责：
 *   1. 首次把 `presets/redteam` 落到 `$DSH_HOME/.agent-presets/redteam/`
 *   2. 随包技能落到 `$DSH_HOME/redteam/skills`，预设用 `dshHomePath` 指向它
 *   3. 已有用户预设时只修失效路径 / 旧包名，不整份覆盖
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { readPresetDefinition } from './preset-composition.js'
import { degradeUnresolvableRows } from '../preset-guard.js'
import { findAiBase } from '../core.js'
import { stripKnownBrokenRows, mergePresetByBlocks, KNOWN_BROKEN_ROWS } from '../preset-merge.js'
export { stripKnownBrokenRows }

/** @typedef {{ name: string, rev: string, full: string }} TemplateStamp */
/** @typedef {{ id: string, name?: string, plugins?: unknown[] }} PresetDefinition */
/** @typedef {{ id: string, broken?: string | null }} RegistryRow */
/** @typedef {{ register: (definition: PresetDefinition) => (() => unknown) | Promise<() => unknown>, list?: () => RegistryRow[] | Promise<RegistryRow[]>, unregister?: (id: string) => unknown }} PresetRegistry */
/** @typedef {{ logger?: { info?: (...args: unknown[]) => unknown, warn?: (...args: unknown[]) => unknown, error?: (...args: unknown[]) => unknown }, agentPresets?: PresetRegistry, get: (key: string) => unknown, effect: (callback: () => (() => void) | void, name?: string) => unknown, provide: (key: string, value: unknown) => unknown }} PluginContext */
/** @typedef {{ force?: boolean, log?: (msg: string) => void }} InstallPresetOptions */

/** Cordis 插件名。 */
export const name = 'purge-ultra-redteam'

/** 与梁神一致：不硬依赖 agentPresets，就绪后软取并声明。 */
/** @type {string[]} */
export const inject = []

/** 模式下拉里的预设 id（目录名 / registry id）。 */
const REDTEAM_PRESET_ID = 'redteam'

/** 插件根目录（lib/redteam → 上两级）。 */
export function packagePaths() {
  const root = fileURLToPath(new URL('../..', import.meta.url))
  return {
    root,
    presets: join(root, 'presets'),
    presetDir: join(root, 'presets', 'redteam'),
    skills: join(root, 'skills', 'redteam'),
    setupScript: join(root, 'scripts', 'redteam-setup.sh'),
  }
}

/** 环境数据目录（与 store/tools 用的同一份约定）。 */
export function redteamDataDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'redteam')
}

/**
 * 把随包分发的环境安装脚本落到 `$DSH_HOME/redteam/setup.sh`。
 *
 * 市场包用户装完只有 node_modules，仓库不在盘上；预检若只说"从仓库取脚本"，
 * 用户拿不到脚本、首次引导就断了。所以脚本随包走，启动时落一份可执行的副本。
 * 语义：目标不存在 → 装；已存在但内容不同 → 覆盖（脚本无用户可改状态）；
 *       内容相同 → 不动（避免每次启动都写盘）。
 *
 * @returns `{ action: 'installed'|'updated'|'kept'|'missing', path }`
 */
export function installSetupScript() {
  const paths = packagePaths()
  const target = join(redteamDataDir(), 'setup.sh')
  if (!existsSync(paths.setupScript)) return { action: 'missing', path: target }
  let wanted
  try {
    wanted = readFileSync(paths.setupScript, 'utf8')
  } catch {
    return { action: 'missing', path: target }
  }
  try {
    mkdirSync(redteamDataDir(), { recursive: true })
    if (existsSync(target)) {
      let current
      try { current = readFileSync(target, 'utf8') } catch { current = '' }
      if (current === wanted) {
        /* 权限可能被外部改掉，这里顺手补回来（脚本要能直接 bash 执行） */
        try { chmodSync(target, 0o755) } catch { /* 忽略 */ }
        return { action: 'kept', path: target }
      }
      /* 覆盖写时 mode 只在新建生效：已存在文件被外部改掉执行位后，
         每次启动都会重写内容、权限却永远补不回来（脚本没法执行）。 */
      writeFileSync(target, wanted, { encoding: 'utf8', mode: 0o755 })
      try { chmodSync(target, 0o755) } catch { /* 忽略 */ }
      return { action: 'updated', path: target }
    }
    writeFileSync(target, wanted, { encoding: 'utf8', mode: 0o755 })
    return { action: 'installed', path: target }
  } catch (error) {
    const message = /** @type {{ message?: string }} */ (error)?.message
    return { action: 'missing', path: target, error: message || String(error) }
  }
}

/** 用户 preset 根（与 dsh-agent-presets 的 USER_PRESET_DIR 保持一致）。 */
export function userPresetRoot() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, '.agent-presets')
}

/**
 * 预设模板里技能目录的占位符（build.mjs 写进打包预设，落地时才替换）。
 * 扩展名等都不允许写成别的形式，否则替换会漏。
 */
const SKILLS_PLACEHOLDER = '{{REDTEAM_SKILLS_DIR}}'

/** customSkillDirs 里"像本包 skills/ 目录"的那一行（老的绝对路径 / 占位符都算）。 */
/** @param {string} line */
function isSkillsDirLine(line) {
  const text = line.trim().replace(/^-\s*/, '')
  if (text === SKILLS_PLACEHOLDER) return true
  return /[/\\](dsh-redteam-mode|redteam-bundle)[/\\]skills\/?$/.test(text)
    || /[/\\]vendor[/\\]redteam[/\\]skills\/?$/.test(text)
    || /[/\\]skills[/\\]redteam\/?$/.test(text)
    /* 本包自己落地的布局：<DSH_HOME>/redteam/skills（换机器后要能被自愈）。 */
    || /[/\\]redteam[/\\]skills\/?$/.test(text)
}

/** 预设里随包技能那一行。加载时按当前 DSH_HOME 解析，不写本机绝对路径。 */
const BUNDLED_SKILLS_EXPR = "!!js dshHomePath('redteam/skills')"

/**
 * 把占位符或写死的本机路径改成 `dshHomePath('redteam/skills')`。
 *
 * 占位符留在 YAML 里会被解析成对象，整个预设挂不上。写死
 * `profiles/desktop/node_modules/...` 又只在这一台桌面安装上成立，
 * Web、另一台机器、换过安装位置都会指空。技能文件由 installBundledSkills
 * 放到 `$DSH_HOME/redteam/skills`。
 */
/** @param {string} text */
function renderSkillsDir(text) {
  if (text.includes(SKILLS_PLACEHOLDER)) {
    return { text: text.split(SKILLS_PLACEHOLDER).join(BUNDLED_SKILLS_EXPR), changed: true, reason: 'placeholder' }
  }
  let changed = false
  const out = text.split('\n').map(/** @param {string} line */ (line) => {
    if (!isSkillsDirLine(line)) return line
    const indent = /** @type {RegExpExecArray} */ (/^(\s*)/.exec(line))[1]
    const wanted = indent + '- ' + BUNDLED_SKILLS_EXPR
    if (line === wanted) return line
    changed = true
    return wanted
  }).join('\n')
  return { text: out, changed, reason: changed ? 'stale-path' : 'none' }
}

/**
 * 技能同步目标目录（第一个是主目标，其余是"顺手补一份"）。
 *
 * `$DSH_HOME` 有两个可能来源：插件进程的 `process.env.DSH_HOME || homedir()/.dsh`，
 * 与宿主 `dshHomePath()` 解析出的 home。换盘 / 换 profile / `HOME` 为空的机器上两者
 * 会分叉 —— 技能只落到一边，预设指向另一边时就是"装了却列不出来 / 显示不可用"。
 * 所以：主目标必写，另外那个候选 home 只要在本机真实存在就补一份（不凭空造 home）。
 */
function skillSyncTargets() {
  /** @type {string[]} */
  const homes = []
  /** @param {string | undefined} p */
  const push = (p) => { if (p && !homes.includes(p)) homes.push(p) }
  push(process.env.DSH_HOME)
  push(join(homedir(), '.dsh'))
  const primary = join(redteamDataDir(), 'skills')
  const dirs = [primary]
  for (const home of homes) {
    if (!existsSync(home)) continue
    const dir = join(home, 'redteam', 'skills')
    if (!dirs.includes(dir)) dirs.push(dir)
  }
  return dirs
}

/**
 * 把包内 `skills/redteam/*.md` 同步到 `$DSH_HOME/redteam/skills`（分叉时两个 home 都放一份）。
 * 同名文件按包内内容覆盖。用户自己的副本在 `$DSH_HOME/skills`，不在这里改。
 */
export function installBundledSkills() {
  const paths = packagePaths()
  const targets = skillSyncTargets()
  if (!existsSync(paths.skills)) return { action: 'missing', path: targets[0], copied: 0 }
  const files = readdirSync(paths.skills).filter((f) => f.endsWith('.md'))
  let copied = 0
  for (const target of targets) {
    mkdirSync(target, { recursive: true })
    for (const file of files) {
      const wanted = readFileSync(join(paths.skills, file))
      const dest = join(target, file)
      let same = false
      try { same = readFileSync(dest).equals(wanted) } catch { same = false }
      if (same) continue
      writeFileSync(dest, wanted)
      if (target === targets[0]) copied += 1
    }
  }
  return { action: copied > 0 ? 'updated' : 'kept', path: targets[0], copied, targets }
}

/**
 * 已知坏行清理：这些行引用的入口在宿主里不存在，留着会让整个预设判 broken。
 *
 * `@deepseek-ai/dsh-tool-subagent-control/list-agents` —— 从 0.2.1 起这个包只有
 * 主入口，`list_agents` 由 control 插件在 index 里自己注册。写到子路径上，
 * profile 层找不到包、安装层也找不到这个 exports 键，双重不可解析。
 *
 * 用户在旧版本落过盘，这份预设就不会被整份覆盖，所以坏行会一直留着 —— 每次启动
 * 都 registered-broken，下拉里显示「加载失败」。这里按行精确删除。
 */
/** 旧组合会把整份预设标 broken（worker-thread 未装 / tools 硬依赖 redteam）。 */
/** @param {string} presetFile */
function needsCompositionRepair(presetFile) {
  if (!existsSync(presetFile)) return true
  try {
    const text = readFileSync(presetFile, 'utf8')
    if (/dsh-tool-subagent-control\/list-agents/.test(text)) return true
    if (!text.includes('id: workflow-ptc')) return true
    if (/name:\s*'@deepseek-ai\/dsh-workflow-worker-thread'[\s\S]{0,80}?config:\s*\n\s*provider:\s*spawn/.test(text)
      && !/name:\s*'@deepseek-ai\/dsh-workflow-worker-thread'\s*\n\s*disabled:\s*true/.test(text)) {
      return true
    }
    return false
  } catch {
    return true
  }
}

/** 从独立红队包迁进 purge-ultra 后，预设里的工具行包名要跟着改。 */
/** @param {string} text */
function renderToolsPackage(text) {
  if (!text.includes('dsh-redteam-mode/tools')) {
    return { text, changed: false }
  }
  return {
    text: text.split('dsh-redteam-mode/tools').join('dsh-purge-ultra/redteam/tools'),
    changed: true,
  }
}

/**
 * 自愈：指挥职责标题 + 在 Agent Teams profile 下强制重新启用 classic subagent。
 * 不整份覆盖用户预设，只改会让派活失败的几处。
 */
/** 定向修 workflow-worker-thread：模板里它是 `disabled: true`，
 *  用户旧预设里可能是 `disabled: false` 或干脆没有 —— 那会让整个预设 broken。
 *
 *  注意缩进：用**这一行自己的子缩进**（取块里第一条子行的缩进），
 *  早期实现用的是"下一条 - id 的缩进"，会插到同级位置生成非法 YAML。
 *  已有 `disabled:` 就改值，不另插一条。 */
/** 写盘前的 YAML dry-run：能拿到宿主那份 yaml 就用它，拿不到就跳过检查。
 *  早期版本的 repairWorkerThread 把 `disabled: true` 插到了同级缩进，
 *  产物是非法 YAML，而当时的测试只做字符串匹配 —— 这条闸门就是为那句"测试全绿但产物不可读"。 */
/** @param {string} text */
function presetParses(text) {
  /* 解析器可能不在插件自己的解析路径上：依次从插件、宿主入口、cwd 找。
     全都找不到时**默认拒绝写盘**（fail-closed）——写一份自己验证不了的预设，
     正是 R-04/R-10 两次回归的来源；确实要跳过就显式设 PURGE_ULTRA_SKIP_PRESET_DRYRUN=1。 */
  const anchors = [import.meta.url];
  try { if (process.argv[1]) anchors.push(pathToFileURL(process.argv[1]).href); } catch { /* ignore */ }
  /* 插件常常不在宿主的 node_modules 树里（如 ~/.dsh/plugins），
     所以再把宿主自己的位置和 DSH_HOME 下各 profile 也当锚点试一遍。 */
  try {
    /* 宿主的 node_modules 一定在 <aiBase>/.. 下：靠它能稳定找到宿主那份 yaml */
    const aiBase = findAiBase();
    if (aiBase) anchors.push(pathToFileURL(join(aiBase, "..", "noop.js")).href);
  } catch { /* ignore */ }
  try {
    if (process.env.DSH_BASE) anchors.push(pathToFileURL(join(process.env.DSH_BASE, "noop.js")).href);
    const home = process.env.DSH_HOME || join(homedir(), ".dsh");
    const profiles = join(home, "profiles");
    for (const name of readdirSync(profiles)) {
      anchors.push(pathToFileURL(join(profiles, name, "noop.js")).href);
    }
  } catch { /* 目录读不到就算了 */ }
  let parse = null;
  for (const anchor of anchors) {
    try {
      const mod = createRequire(anchor)("yaml");
      parse = mod.parse || (mod.default && mod.default.parse);
      if (typeof parse === "function") break;
    } catch { /* 换下一个锚点 */ }
  }
  if (typeof parse !== "function") {
    /* 宿主没把 yaml 暴露给插件时无法校验：这里**放行但留痕**。
       改成拒绝写盘会让"修坏行"在所有这种环境上直接失效，比风险更糟；
       而 R-04/R-10 真正的把关放在测试里（用真实解析器断言语义）。 */
    /* r7fix3：找不到解析器时不再"静默放行"：仍然允许写入（否则修复功能在没有 yaml
       的环境里全废），但调用方必须先备份原文件并打日志；严格模式可用
       PURGE_ULTRA_PRESET_STRICT=1 改成拒绝写盘。 */
    if (process.env.PURGE_ULTRA_SKIP_PRESET_DRYRUN === "1") return { ok: true, checked: false, reason: "skip-env" };
    if (process.env.PURGE_ULTRA_PRESET_STRICT === "1") {
      return { ok: false, checked: false, reason: "no-parser", error: "找不到 yaml 解析器；严格模式拒绝写入（PURGE_ULTRA_PRESET_STRICT=1）" };
    }
    return { ok: true, checked: false, reason: "no-parser", error: "找不到 yaml 解析器" };
  }
  try {
    parse(String(text || ""), { logLevel: "silent", schema: "failsafe" });
    return { ok: true, checked: true };
  } catch (e) {
    const message = /** @type {{ message?: string }} */ (e)?.message
    return { ok: false, checked: true, error: String(message || e).slice(0, 160) };
  }
}

/** r7fix3：未校验写盘前先留一份原文件备份，便于回滚。 */
/** @param {string} file */
function backupPresetBeforeUncheckedWrite(file) {
  try {
    if (!existsSync(file)) return "";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const bak = `${file}.unchecked-${stamp}.bak`;
    copyFileSync(file, bak);
    return bak;
  } catch { return ""; }
}

/** @param {string} text */
function repairWorkerThread(text) {
  const src = String(text || "")
  const lines = src.split("\n")
  const idLine = /^(\s*)-\s*id:\s*workflow-worker-thread\s*$/
  let changed = false
  let seen = 0
  for (let i = 0; i < lines.length; i += 1) {
    const m = idLine.exec(lines[i])
    if (!m) continue
    seen += 1
    if (seen > 1) {
      /* 同 id 的第二份：整块删掉，避免宿主报重复行 */
      let j = i + 1
      while (j < lines.length && !/^\s*-\s*id:/.test(lines[j]) && !/^\s{0,3}\S/.test(lines[j])) j += 1
      lines.splice(i, j - i)
      changed = true
      i -= 1
      continue
    }
    const idIndent = m[1].length
    /* 子行缩进：往下找到第一条比 id 行更深、且不是空行/注释的行 */
    let childIndent = null
    let j = i + 1
    for (; j < lines.length; j += 1) {
      const line = lines[j]
      if (!line.trim()) continue
      const indent = /** @type {RegExpExecArray} */ (/^\s*/.exec(line))[0].length
      if (/^\s*-\s*id:/.test(line) || indent <= idIndent) break
      if (line.trim().startsWith("#")) continue
      childIndent = indent
      break
    }
    if (childIndent === null) childIndent = idIndent + 2
    /* 块范围 */
    let end = j
    while (end < lines.length && (!lines[end].trim() || /** @type {RegExpExecArray} */ (/^\s*/.exec(lines[end]))[0].length > idIndent)) end += 1
    let replaced = false
    for (let k = i + 1; k < end; k += 1) {
      if (/^\s*disabled:\s*\S+\s*$/.test(lines[k])) {
        if (!/disabled:\s*true\s*$/.test(lines[k])) {
          lines[k] = lines[k].replace(/disabled:\s*\S+\s*$/, "disabled: true")
          changed = true
        }
        replaced = true
        break
      }
    }
    if (!replaced) {
      lines.splice(i + 1, 0, " ".repeat(childIndent) + "disabled: true")
      changed = true
      i += 1
    }
  }
  return { text: changed ? lines.join("\n") : src, changed }
}

/** @param {string} text */
function repairDelegation(text) {
  let next = String(text || "")
  let changed = false
  if (next.includes("## 你是谁、你不做什么")) {
    next = next.split("## 你是谁、你不做什么").join("## 指挥职责（硬约束）")
    changed = true
  }
  /* 随包模板里反引号是转义过的（\`subagent\`），以前只比对裸反引号版本，
     includes 永远 false → 每次落地都再插一份重复的派活约束。两种写法都认。 */
  const markPlain = "**必须用原生 `subagent` 工具派活**"
  const markEscaped = "**必须用原生 \\`subagent\\` 工具派活**"
  if (next.includes("## 指挥职责") && !next.includes(markPlain) && !next.includes(markEscaped)) {
    const needle = "`redteam_session_info`。"
    const at = next.indexOf(needle)
    if (at >= 0) {
      next =
        next.slice(0, at + needle.length) +
        "\n      " + markEscaped +
        "；不要改用 Agent Teams 的 \\`spawn_teammate\\`（红队角色稿 / 并发闸门 / 叶子约束都挂在 \\`subagent\\` 路径上）。" +
        next.slice(at + needle.length)
      changed = true
    }
  }
  for (const id of [
    "tool-subagent-control",
    "tool-subagent",
    "tool-subagent-fork",
  ]) {
    const idLine = `- id: ${id}`
    let from = 0
    while (from < next.length) {
      const at = next.indexOf(idLine, from)
      if (at < 0) break
      const endId = at + idLine.length
      const ch = next[endId] || "\n"
      // 避免 tool-subagent 误匹配 tool-subagent-control / fork / codex
      if (ch !== "\n" && ch !== "\r" && ch !== " " && ch !== "\t") {
        from = endId
        continue
      }
      const after = endId
      const rest = next.slice(after)
      const endRel = rest.search(/\n[ \t]*- id: /)
      const block = endRel < 0 ? rest : rest.slice(0, endRel)
      if (/disabled:\s*false/.test(block)) break
      if (/disabled:\s*true/.test(block)) {
        const patched = block.replace(/disabled:\s*true/, "disabled: false")
        next = next.slice(0, after) + patched + next.slice(after + block.length)
        changed = true
        break
      }
      const indentMatch = /\n([ \t]+)name:/.exec(block)
      const indent = indentMatch ? indentMatch[1] : "      "
      next = next.slice(0, after) + `\n${indent}disabled: false` + next.slice(after)
      changed = true
      break
    }
  }
  return { text: next, changed }
}

/** 包内锚点门相对预设模板的标记，用来给已有用户预设补一行，不整份覆盖。 */
const ANCHOR_ROW_MARK = '- id: anchor-gate'
const ANCHOR_BLOCK_START = '# 锚点门'
const REDTEAM_TOOLS_MARK = '- id: redteam-tools'

/** @param {string} ymlText */
function anchorBlockBounds(ymlText) {
  const start = ymlText.indexOf(ANCHOR_BLOCK_START)
  const end = ymlText.indexOf(REDTEAM_TOOLS_MARK)
  if (start === -1 || end === -1 || start >= end) return null
  return { start, end }
}

function readAnchorBlockFromTemplate() {
  let template = ''
  try {
    template = readFileSync(join(packagePaths().presetDir, 'agent.cordis.yml'), 'utf8')
  } catch {
    return null
  }
  const bounds = anchorBlockBounds(template)
  if (!bounds) return null
  return template.slice(bounds.start, bounds.end).trim()
}

/**
 * 锚点门脚本每次用包内副本覆盖（没有用户可改状态）。
 * YAML 里锚点配置块与包内模板不一致时也会替换（bootstrapMaxTokens 等），其余 preset 正文保留。
 * @returns {'inserted'|'updated'|'config-updated'|'kept'|'missing'}
 */
/** @param {string} targetDir @returns {'inserted'|'updated'|'config-updated'|'kept'|'missing'} */
function syncAnchorGate(targetDir) {
  const src = join(packagePaths().presetDir, 'anchor-gate.mjs')
  const dest = join(targetDir, 'anchor-gate.mjs')
  if (!existsSync(src)) return 'missing'
  mkdirSync(targetDir, { recursive: true })
  const wanted = readFileSync(src, 'utf8')
  let current = ''
  try { current = readFileSync(dest, 'utf8') } catch { current = '' }
  /** @type {'inserted'|'updated'|'config-updated'|'kept'|'missing'} */
  let script = 'kept'
  if (current !== wanted) {
    writeFileSync(dest, wanted, 'utf8')
    script = 'updated'
  }
  const presetFile = join(targetDir, 'agent.cordis.yml')
  if (!existsSync(presetFile)) return script
  let text
  try { text = readFileSync(presetFile, 'utf8') } catch { return script }
  const templateBlock = readAnchorBlockFromTemplate()
  if (!templateBlock) return script
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const rendered = templateBlock.replace(/\r\n/g, '\n').replace(/\n/g, nl)

  if (text.includes(ANCHOR_ROW_MARK)) {
    const bounds = anchorBlockBounds(text)
    if (!bounds) return script
    const currentBlock = text.slice(bounds.start, bounds.end).trim()
    /* 第 4 轮 P2：以前逐字节比较，merge 对空行/CRLF 的重排让两者永不相等，每次启动都重写并误报 repaired。
       归一化空白后再比。 */
    /** @param {string} s */
    const normBlock = (s) => s.replace(/\r\n/g, '\n').replace(/\n{2,}/g, '\n').trim()
    if (normBlock(currentBlock) === normBlock(rendered)) return script
    /* 锚点块区间按"注释 → redteam-tools 行"切，用户完全可能在这个区间里自己加东西。
       以前整段替换会把人写的内容一起删掉；这里把"模板里没有的行"原样接回来。 */
    const renderedLines = new Set(rendered.split(/\r?\n/).map((/** @type {string} */ l) => l.trim()).filter(Boolean))
    /* 第 5 轮 H2：只按"整行相同"判重，用户把模板已有的键改成别的值（bootstrapMaxTokens: 888）
       后该行不与模板逐字相同，会被当成"用户新增行"接回块尾，同一 mapping 出现两个同名键，
       严格 YAML 解析直接 duplicated mapping key、整份预设不可用。再按"键名"判一次重：
       模板里已有的键，用户那一行不再追加（用户的值已在 rendered 之外的当前块里，无需重复）。 */
    /** @param {string} l */
    const keyOf = (l) => {
      const m = /^\s*([A-Za-z0-9_.$-]+)\s*:/.exec(l)
      return m ? m[1] : ""
    }
    const renderedKeys = new Set(rendered.split(/\r?\n/).map(keyOf).filter(Boolean))
    const userLines = currentBlock.split(/\r?\n/)
      .filter((/** @type {string} */ l) => l.trim() !== "" && !renderedLines.has(l.trim()))
      .filter((/** @type {string} */ l) => { const k = keyOf(l); return k === "" || !renderedKeys.has(k) })
    const keepUser = userLines.length ? nl + nl + userLines.join(nl) : ""
    const next = text.slice(0, bounds.start) + rendered + keepUser + nl + nl + text.slice(bounds.end)
    if (next === text) return script
    writeFileSync(presetFile, next, 'utf8')
    return script === 'updated' ? 'updated' : 'config-updated'
  }

  const at = text.indexOf(REDTEAM_TOOLS_MARK)
  const next = at === -1
    ? text.replace(/\s*$/, '') + nl + nl + rendered + nl
    : text.slice(0, at) + rendered + nl + nl + text.slice(at)
  writeFileSync(presetFile, next, 'utf8')
  return 'inserted'
}

/**
 * 把包内预设落地到用户 preset 根。
 *
 * 语义（v0.9.0 起）：
 *   · 目标不存在 → 完整安装（占位符替换成真实路径）；
 *   · 目标已存在 → **默认不覆盖用户内容，但会自愈**：只要里面还留着
 *     `{{REDTEAM_SKILLS_DIR}}` 或写死的本机技能路径，就改成 `dshHomePath('redteam/skills')`。
 *     锚点门脚本会更新，缺了那一行会补上。其余内容保留。
 *   · `force: true` 才用包内模板整体覆盖。
 *
 * @param options - `{ force?: boolean, log?: (msg: string) => void }`
 * @returns `{ action: 'installed'|'kept'|'repaired', dir, skillsDir, skills, repaired? }`
 */
/**
 * 预设模板的版本戳（模板首行 `# <name>-template-rev: N`）。
 *
 * 存在的原因：非 force 分支只做"自愈 + 块级合并"，注释、人设正文这类不按 YAML
 * 块切分的内容永远合不进去 —— 换版一直沿用旧文本（实测残留过品牌名还写着
 * unarmored 的旧预设）。
 *
 * 两道判据，任意一道命中即按"模板换代"整体重建：
 *  1. 戳整行不一致（含品牌名）—— 换版/升 rev；
 *  2. 落地文件里还留着别的品牌戳（`# unarmored-template-rev: 1` 这种）——
 *     历史上"合并把新戳塞进去、正文没换"，只看第一行会漏判。
 *
 * 维护约定：改 `presets/redteam/agent.cordis.yml` 的正文或品牌名，必须同步升 rev。
 */
const TEMPLATE_REV_RE = /^#\s*([a-z0-9][a-z0-9._-]*)-template-rev:\s*(\d+)\s*$/gim

/** @param {string} text @returns {TemplateStamp[]} */
function templateRevStamps(text) {
  const out = []
  for (const m of String(text || '').matchAll(TEMPLATE_REV_RE)) {
    out.push({ full: `# ${m[1]}-template-rev: ${m[2]}`, name: m[1], rev: m[2] })
  }
  return out
}

/** @param {InstallPresetOptions} [options] */
export function installPreset(options = {}) {
  const paths = packagePaths()
  const bundled = installBundledSkills()
  const target = join(userPresetRoot(), 'redteam')
  const log = options.log ?? (() => {})
  const skillCount = existsSync(paths.skills)
    ? readdirSync(paths.skills).filter((f) => f.endsWith('.md')).length
    : 0
  const presetFile = join(target, 'agent.cordis.yml')

  /* 模板戳 → 换代判定：戳不一致，或落地文件里残留别的品牌戳，都整体重建。 */
  const tplStamps = templateRevStamps(presetFile && existsSync(join(paths.presetDir, 'agent.cordis.yml')) ? readFileSync(join(paths.presetDir, 'agent.cordis.yml'), 'utf8') : '')
  const tplStamp = tplStamps[0] || null
  let curStamp = null
  /** @type {TemplateStamp[]} */
  let curStamps = []
  if (existsSync(presetFile)) {
    try {
      const text = readFileSync(presetFile, 'utf8')
      curStamps = templateRevStamps(text)
      curStamp = curStamps[0] || null
    } catch { curStamp = null; curStamps = [] }
  }
  const foreignStamp = Boolean(tplStamp) && curStamps.some((s) => s.name !== tplStamp.name)
  /* 只有"已存在的落地文件"才谈得上换代；首次安装（文件不存在）仍走 installed。 */
  const staleTemplate = Boolean(tplStamp) && existsSync(presetFile)
    && (!curStamp || curStamp.full !== tplStamp.full || foreignStamp)
  if (staleTemplate) {
    log(
      `预设模板已换代（${curStamp ? curStamp.full : '无版本戳'}${foreignStamp ? ' + 残留旧品牌戳' : ''} → ${tplStamp.full}），按整体重建处理`,
    )
  }

  if (existsSync(presetFile) && options.force !== true && !staleTemplate) {
    /* 自愈：占位符没替换 / 技能目录指向已失效的旧包路径 → 就地修好 */
    let text
    try {
      text = readFileSync(presetFile, 'utf8')
    } catch (error) {
      const message = /** @type {{ message?: string }} */ (error)?.message
      log(`读取 ${presetFile} 失败：${message || String(error)}`)
      return { action: 'kept', dir: target, skillsDir: bundled.path, skills: skillCount }
    }
    const rendered = renderSkillsDir(text)
    const tools = renderToolsPackage(rendered.text)
    const delegation = repairDelegation(tools.text)
    const worker = repairWorkerThread(delegation.text)
    const next = worker.text
    if (rendered.changed || tools.changed || delegation.changed || worker.changed) {
      const candidate = next.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
      /* 写盘前 dry-run；解析不过就保留原文件并报错，绝不把用户预设写成不可读的东西 */
      const check = presetParses(candidate)
      if (check.ok && check.checked === false) {
        log(`预设写盘前未做 YAML 校验（${check.reason === "skip-env" ? "已按 PURGE_ULTRA_SKIP_PRESET_DRYRUN 跳过" : "找不到 yaml 解析器"}）`)
      }
      if (!check.ok) {
        if (check.checked === false) {
          log(`预设自愈未校验（${check.reason}），已保留原文件：${check.error || "无解析器"}`)
          return { action: 'kept-unchecked', dir: target, skillsDir: bundled.path, skills: skillCount }
        }
        log(`预设自愈结果不是合法 YAML，已保留原文件（${check.error}）`)
        return { action: 'kept-invalid', dir: target, skillsDir: bundled.path, skills: skillCount }
      }
      if (check.checked === false) {
        const bak = backupPresetBeforeUncheckedWrite(presetFile)
        log(`预设未做 YAML 校验（${check.reason}），已写盘；原文件备份：${bak || "备份失败"}`)
      }
      writeFileSync(presetFile, candidate, 'utf8')
      log(
        (rendered.changed
          ? (rendered.reason === 'placeholder'
            ? '预设里还留着 ' + SKILLS_PLACEHOLDER + '（会导致整个预设挂载失败）'
            : '预设里的技能目录写成了本机绝对路径')
            + '，已改为 dshHomePath(\'redteam/skills\')'
          : '')
        + (tools.changed ? (rendered.changed ? '；' : '') + '工具包名已改为 dsh-purge-ultra/redteam/tools' : '')
        + (delegation.changed
          ? ((rendered.changed || tools.changed) ? '；' : '') + '已修复指挥派活约束 / 重新启用 subagent'
          : '')
        + (worker.changed ? '；已把 workflow-worker-thread 标为 disabled（否则整个预设 broken）' : ''),
      )
    }
    /* 模板合并：模板新增的行补上、已删的行（黑名单）去掉、用户自定义保留。 */
    try {
      const tplPath = join(paths.presetDir, 'agent.cordis.yml')
      if (existsSync(tplPath)) {
        const tplText = readFileSync(tplPath, 'utf8')
        const cur = readFileSync(presetFile, 'utf8')
        /* 落地文件已与模板落地形态逐字节相同 → 不必合并。mergePresetByBlocks 会重排空行，
           对刚重建的文件永远判"有差异"，每启动一次就白写一次盘。 */
        const tplLanded = renderToolsPackage(renderSkillsDir(tplText).text).text
          .replace(/\r\n/g, '\n')
          .replace(/\r/g, '\n')
        const merged = cur === tplLanded ? null : mergePresetByBlocks(cur, tplText, {
          dropIds: KNOWN_BROKEN_ROWS.map((r) => r.id),
        })
        if (merged && merged.text !== cur) {
          /* 合并产物也要 dry-run：嵌套行合一是新逻辑，宁可保留原文件也不写坏（R-10） */
          const check = presetParses(merged.text)
          if (!check.ok) {
            if (check.checked === false) log(`合并结果未校验（${check.reason}），已保留原文件：${check.error || "无解析器"}`)
            else log(`合并结果不是合法 YAML，已保留原文件（${check.error}）`)
          } else {
            if (check.checked === false) {
              const bak = backupPresetBeforeUncheckedWrite(presetFile)
              log(`合并结果未校验（${check.reason}），已写盘；原文件备份：${bak || "备份失败"}`)
            }
            writeFileSync(presetFile, merged.text, 'utf8')
            const skippedDepth = merged.skippedDepth || [];
            log(`预设已按模板合并：新增 ${merged.added.length} 行（含嵌套 ${merged.nestedAdded || 0}）/ 删除 ${merged.removed.length} 行`
              + (skippedDepth.length
                ? `；${skippedDepth.length} 行因层级不同未自动补（${skippedDepth.slice(0, 3).join("、")}），需要时用 REDTEAM_PRESET_REFRESH=1 重建`
                : ""))
          }
        }
      }
    } catch (error) {
      const message = /** @type {{ message?: string }} */ (error)?.message
      log(`预设合并失败（保留原样）：${message || String(error)}`)
    }

    const anchor = syncAnchorGate(target)
    if (anchor === 'inserted') log('已把锚点门补进现有预设（其余内容保留）')
    else if (anchor === 'updated') log('已更新锚点门脚本')
    else if (anchor === 'config-updated') log('已同步锚点门配置（bootstrapMaxTokens / maxBootstrapSteps 等）')
    const repaired = [
      rendered.changed ? rendered.reason : null,
      tools.changed ? 'tools-package' : null,
      delegation.changed ? 'delegation' : null,
      worker.changed ? 'worker-thread' : null,
      anchor === 'inserted' ? 'anchor-gate' : null,
      anchor === 'updated' ? 'anchor-script' : null,
      anchor === 'config-updated' ? 'anchor-config' : null,
    ].filter(Boolean)
    if (repaired.length > 0) {
      return {
        action: 'repaired', dir: target, skillsDir: bundled.path, skills: skillCount,
        repaired: repaired.join('+'),
      }
    }
    log(`已存在用户自己的预设 ${target}，保留不动（要覆盖：REDTEAM_PRESET_REFRESH=1 启动一次）`)
    return { action: 'kept', dir: target, skillsDir: bundled.path, skills: skillCount }
  }

  /* 整体重建前把用户那份留档：换代覆盖不可逆，出事要能捞回来。 */
  if (staleTemplate && existsSync(presetFile)) {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)
      /* 同一分钟内可能换代两次（改模板→重启→再改）：备份名撞了不能覆盖，追加序号。 */
      let bak = `${presetFile}.pre-rev-${stamp}.bak`
      let seq = 1
      while (existsSync(bak)) bak = `${presetFile}.pre-rev-${stamp}-${seq++}.bak`
      copyFileSync(presetFile, bak)
      log(`模板换代：旧预设已备份 ${bak}`)
    } catch (error) {
      const message = /** @type {{ message?: string }} */ (error)?.message
      log(`模板换代：旧预设备份失败（继续重建）${message || String(error)}`)
    }
  }

  mkdirSync(target, { recursive: true })
  for (const file of readdirSync(paths.presetDir)) {
    const text = readFileSync(join(paths.presetDir, file), 'utf8')
    const rendered = renderToolsPackage(renderSkillsDir(text).text).text
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
    writeFileSync(join(target, file), rendered, 'utf8')
  }
  syncAnchorGate(target)
  if (staleTemplate) {
    log(`预设已按模板换代整体重建到 ${target}（随包技能 ${skillCount} 个，目录 ${bundled.path}）`)
    return { action: 'reinstalled', dir: target, skillsDir: bundled.path, skills: skillCount, templateRev: tplStamp ? tplStamp.full : null }
  }
  log(`预设已安装到 ${target}（随包技能 ${skillCount} 个，目录 ${bundled.path}）`)
  return { action: 'installed', dir: target, skillsDir: bundled.path, skills: skillCount }
}

/**
 * @param {PluginContext} ctx - 插件上下文。
 */
export function apply(ctx) {
  const paths = packagePaths()
  let result
  try {
    result = installPreset({
      /* 只有显式要求才整体覆盖。以前 needsCompositionRepair 为真（例如用户预设里缺
         `id: workflow-ptc`）就直接 force，会把用户自己加的工具行、注释、参数一并清掉。
         自愈交给 installPreset 的非 force 分支（renderSkillsDir / repairDelegation 等）。 */
      force: process.env.REDTEAM_PRESET_REFRESH === '1',
      log: (/** @type {string} */ msg) => ctx.logger?.info?.('redteam-mode: ' + msg),
    })
    if (needsCompositionRepair(join(userPresetRoot(), 'redteam', 'agent.cordis.yml'))) {
      ctx.logger?.info?.('redteam-mode: 预设结构有缺项，已按"自愈合并"处理（未覆盖你的自定义行）；要整份重建请设 REDTEAM_PRESET_REFRESH=1')
    }
  } catch (error) {
    const message = /** @type {{ message?: string }} */ (error)?.message
    ctx.logger?.error?.('redteam-mode: 预设安装失败：%s', message || String(error))
    result = { action: 'failed', dir: join(userPresetRoot(), 'redteam'), skillsDir: join(redteamDataDir(), 'skills'), skills: 0 }
  }
  let setupResult
  try {
    setupResult = installSetupScript()
  } catch (error) {
    const message = /** @type {{ message?: string }} */ (error)?.message
    setupResult = { action: 'missing', error: message || String(error) }
  }
  if (setupResult.action === 'installed' || setupResult.action === 'updated') {
    ctx.logger?.info?.('redteam-mode: 环境安装脚本已就位 %s（%s）', setupResult.path, setupResult.action)
  }

  /*
   * Web 0.1.7+ 模式下拉只认 agent-preset registry.register()，
   * 扫磁盘 .agent-presets 不会出现在下拉里（梁神同款）。
   */
  const statusFile = join(redteamDataDir(), 'preset-declare.json')
  /** @param {Record<string, unknown>} patch */
  const writeStatus = (patch) => {
    try {
      mkdirSync(redteamDataDir(), { recursive: true })
      let prev = {}
      try { prev = JSON.parse(readFileSync(statusFile, 'utf8')) } catch { /* first */ }
      const next = /** @type {Record<string, unknown>} */ ({ ...prev, ...patch, at: new Date().toISOString() })
      // 成功态要把上一次失败留下的 error / broken 清掉：原来是纯合并，
      // 一次 "Duplicate agent preset" 会永远挂在面板上，看起来像还没注册成功。
      if (patch.ok === true) {
        if (patch.error === undefined) delete next.error
        if (patch.broken === undefined) next.broken = null
        if (patch.duplicate === undefined) delete next.duplicate
      }
      writeFileSync(statusFile, JSON.stringify(next, null, 2), 'utf8')
    } catch { /* ignore */ }
  }
  writeStatus({ ok: false, phase: 'apply-start', skillsDir: result.skillsDir, presetDir: result.dir })

  /** @type {(() => unknown) | undefined} */
  let releaseDeclared
  let closed = false
  const softRegistry = () => {
    try {
      if (ctx.agentPresets && typeof ctx.agentPresets.register === 'function') return ctx.agentPresets
    } catch { /* without inject */ }
    try {
      const reg = /** @type {PresetRegistry | null} */ (ctx.get('agentPresets'))
      if (reg && typeof reg.register === 'function') return reg
    } catch { /* missing */ }
    return null
  }
  const undeclare = async () => {
    const dispose = releaseDeclared
    releaseDeclared = undefined
    if (!dispose) return
    try { await dispose() } catch (error) {
      const message = /** @type {{ message?: string }} */ (error)?.message
      ctx.logger?.warn?.('redteam-mode: undeclare failed: %s', message || String(error))
    }
  }
  const buildDefinition = () => {
    const fromDisk = join(userPresetRoot(), 'redteam')
    if (!existsSync(join(fromDisk, 'agent.cordis.yml'))) {
      installPreset({ force: false, log: () => {} })
    }
    // 旧版本落盘的预设里可能留着已知坏行（子路径入口不存在），就地删掉再注册。
    // 只删那几行，其余用户自定义一律不动。
    try {
      const f = join(fromDisk, 'agent.cordis.yml')
      if (existsSync(f)) {
        const raw = readFileSync(f, 'utf8')
        const cleaned = stripKnownBrokenRows(raw)
        if (cleaned.changed) {
          writeFileSync(f, cleaned.text, 'utf8')
          ctx.logger?.info?.('redteam-mode: 已清理预设中的不可解析行')
        }
      }
    } catch { /* 读不到就让后续按原样处理 */ }
    const readyDir = existsSync(join(userPresetRoot(), 'redteam', 'agent.cordis.yml'))
      ? join(userPresetRoot(), 'redteam')
      : paths.presetDir
    const def = readPresetDefinition(REDTEAM_PRESET_ID, readyDir)
    // desktop profile 的行集合跟 web 不同：解析不到的降级为 disabled，
    // 否则宿主会把整个预设判 broken（下拉里显示「加载失败」）。
    const guarded = degradeUnresolvableRows(def, readyDir)
    if (guarded.skipped.length) {
      try { writeStatus({ ok: true, skippedRows: guarded.skipped }) } catch { /* ignore */ }
      try { ctx.logger?.info?.('redteam-mode: skipped rows: %s', guarded.skipped.join(',')) } catch { /* ignore */ }
    }
    return guarded.definition
  }
  /** @param {PresetRegistry} registry */
  const registerOnce = (registry) => {
    let definition
    try {
      definition = buildDefinition()
    } catch (error) {
      const message = /** @type {{ message?: string }} */ (error)?.message
      writeStatus({ ok: false, phase: 'read-failed', error: message || String(error) })
      ctx.logger?.warn?.('redteam-mode: read preset failed: %s', message || String(error))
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
        // 表里残留同名项时先摘掉，避免 Duplicate agent preset
        try {
          const rows = typeof registry.list === 'function' ? await registry.list() : []
          const dup = (rows || []).find((/** @type {RegistryRow} */ r) => r && r.id === REDTEAM_PRESET_ID)
          if (dup && typeof registry.unregister === 'function') await registry.unregister(REDTEAM_PRESET_ID)
        } catch { /* 没有 list/unregister 就交给宿主判断 */ }
        /* 第 4 轮 P2：register 在途时插件若被销毁（closed=true），清理函数跑的时候句柄还没拿到。
           落地后补查，已关闭就当场释放，避免预设永久挂在注册表。 */
        const disposeNow = await registry.register(/** @type {PresetDefinition} */ (/** @type {unknown} */ (definition)))
        if (closed) {
          try { await disposeNow?.() } catch { /* ignore */ }
          releaseDeclared = undefined
          return
        }
        releaseDeclared = disposeNow
        let broken = null
        try {
          const row = (await /** @type {NonNullable<PresetRegistry['list']>} */ (registry.list)()).find((/** @type {RegistryRow} */ p) => p.id === REDTEAM_PRESET_ID)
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
        if (broken) ctx.logger?.warn?.('redteam-mode: declared but broken: %s', broken)
        else ctx.logger?.info?.('redteam-mode: declared for mode dropdown: %s', definition.name || REDTEAM_PRESET_ID)
      })
      .catch((error) => {
        writeStatus({ ok: false, phase: 'register-failed', error: error?.message || String(error) })
        ctx.logger?.warn?.('redteam-mode: register failed: %s', error?.message || String(error))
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
    /** @type {NodeJS.Timeout | undefined} */
    let timer
    /** @type {NodeJS.Timeout | undefined} */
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
  }, 'purge-ultra-redteam: declare agent preset')

  ctx.provide('redteamMode', Object.freeze({ paths, preset: result, setup: setupResult }))
  ctx.logger?.info?.(
    'redteam-mode: 就绪（数据目录默认 $DSH_HOME/redteam；预设 %s；技能目录 %s）',
    result.dir, result.skillsDir,
  )
}

export default { name, inject, apply }
