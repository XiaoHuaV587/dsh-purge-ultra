/**
 * E-01 静态 Schema 校验（回归证据，非发版逻辑）。
 *
 * 复刻宿主 @deepseek-ai/dsh-tools 的规则（宿主 dsh-tools/lib/index.js object 分支）：
 *   每一个 type:'object' 的 Schema 节点（含 properties 嵌套对象、array.items 对象）
 *   都必须显式声明布尔值 additionalProperties（true / false 均可），缺失即整组工具被拒注册。
 *
 * 做法：用最小 mock ctx 调 tools.js 的 apply，拦截 ctx.tools.register 收集编译后的工具定义，
 * 再对其 parameters 树递归复核。工具 execute 不会被调用，store 用 fallback 占位。
 *
 * 隔离：脚本自身强制临时 DSH_HOME，不写真实备份索引（E-03 教训）。
 * DSH_BASE 仅用于本机解析宿主 dsh-tools；真实宿主加载复验以 GUI / 会话实测为准（E-02 阶段）。
 */
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/e01-static-check.mjs");
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), 'e01-home-'))
if (!process.env.DSH_BASE) {
  /* 本机 0.2.3-alpha.2 解包宿主；存在才兜底，避免污染解析链 */
  const candidate = 'D:/DSH-023/resources/app/dsh/node_modules/@deepseek-ai'
  const fs = await import('node:fs')
  if (fs.existsSync(path.join(candidate, 'dsh', 'package.json'))) process.env.DSH_BASE = candidate
}

/** @typedef {{type?:string,additionalProperties?:unknown,properties?:Record<string,SchemaNode>,items?:SchemaNode}} SchemaNode */
/** @typedef {{name:string,parameters?:SchemaNode}} RegisteredTool */
/** @type {RegisteredTool[]} */
const collected = []
const ctx = {
  redteam: undefined,
  get: () => undefined,
  logger: { warn() {}, error() {}, info() {} },
  effect: () => () => {},
  on: () => {},
  tools: { register: (/** @type {RegisteredTool} */ t) => collected.push(t) },
}

const mod = await import(pathToFileURL(path.join(root, 'lib', 'redteam', 'tools.js')).href)
mod.apply(ctx)

const errors = []
/** @param {unknown} node @param {string} p */
function walk(node, p) {
  if (!node || typeof node !== 'object') return
  const schema = /** @type {SchemaNode} */ (node)
  if (schema.type === 'object') {
    if (!Object.prototype.hasOwnProperty.call(schema, 'additionalProperties') ||
        typeof schema.additionalProperties !== 'boolean') {
      errors.push(`${p}.additionalProperties must be explicitly true or false`)
    }
    if (schema.properties) {
      const properties = schema.properties
      for (const k of Object.keys(properties)) walk(properties[k], `${p}.properties.${k}`)
    }
  }
  if (schema.type === 'array' && schema.items) walk(schema.items, `${p}.items`)
}

for (const tool of collected) {
  const schema = tool.parameters
  if (!schema || schema.type !== 'object') {
    errors.push(`${tool.name}: parameters is not an object schema`)
    continue
  }
  const properties = schema.properties || {}
  for (const k of Object.keys(properties)) walk(properties[k], `parameters.${k}`)
}

console.log(`tools registered: ${collected.length}`)
for (const t of collected) console.log(' - ' + t.name)
if (errors.length) {
  console.error('SCHEMA VIOLATIONS:\n' + errors.join('\n'))
  process.exit(1)
}
console.log(`E-01 static schema check: PASS (${collected.length} tools, 0 violations)`)
