/**
 * E-02 静态技能可用性盘点（回归证据，非发版逻辑）。
 *
 * 只读采集包内红队技能的可用性判定结果，区分：
 *   代码层问题（file-missing / content-missing / placeholder / shadowed）——本插件自身应负责；
 *   环境层提示（env-missing / path-missing / tool-missing）——外部二进制、密钥、路径，
 *     属本机环境配置，不由 Schema 修复消除，实机复验时如实记录，不折算为 PASS。
 *
 * 运行期复验（预设是否出现在模式下拉、Subagent 能否编排、新会话是否加载、其他模式是否受影响）
 * 必须在隔离实机宿主内进行，本脚本不替代该复验（任务书 6.5：不以静态结果代替真实注册验证）。
 */
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/e02-skill-audit.mjs");
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const sa = await import(pathToFileURL(path.join(root, 'lib', 'redteam', 'skill-availability.js')).href)

const summaries = sa.bundledSkillSummaries()
/** @type {Array<{name:string,issues:Array<{kind:string,tools?:string[]}>,status:string,problems?:string}>} */
const results = summaries.map((/** @type {{name:string,description:string,content:string,path:string,library:string,resourceBase:{kind:string,path:string}}} */ s) => sa.checkSkill(s, { env: process.env }))
const summary = sa.summarizeSkills(results)

console.log('=== skill availability summary ===')
console.log(JSON.stringify(summary, null, 2))
console.log('=== per-skill ===')
for (const r of results) {
  const kinds = (r.issues || []).map((i) => i.kind).join(',') || '-'
  const tools = (r.issues || []).filter((i) => i.kind === 'tool-missing').flatMap((i) => i.tools || [])
  console.log(`${r.status.padEnd(8)} ${r.name} [${kinds}]${tools.length ? ' missing-tools=' + tools.join('/') : ''}`)
}
const codeLayer = results.filter((r) => (r.issues || []).some((i) =>
  ['file-missing', 'content-missing', 'placeholder', 'shadowed'].includes(i.kind)))
console.log(`\ncode-layer defects: ${codeLayer.length}`)
if (codeLayer.length) for (const r of codeLayer) console.log('  * ' + r.name + ': ' + r.problems)
