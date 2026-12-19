/**
 * 逆向分析工具：把 lib/reverse.js 的解析能力暴露给模型。
 *
 * 只做两件事——分析一个文件、扫一个目录找候选。
 * 不做"帮你写脚本"：模板生成（frida/ghidra/ida）随分析结果一起给出，
 * 但真正执行要模型自己调 redteam_exec。
 */
import { analyzeFile, analysisCard, listCandidates, fridaTemplate, ghidraTemplate, idaTemplate, unpackGuide } from './reverse.js'
import { getBus } from './event-bus.js'

/** @typedef {{type: 'string' | 'number' | 'boolean' | 'array' | 'object', required?: boolean, items?: ToolParameter} & Record<string, unknown>} ToolParameter */
/** @template {ToolParameter} P @typedef {P extends {type: 'string'} ? string : P extends {type: 'number'} ? number : P extends {type: 'boolean'} ? boolean : P extends {type: 'array', items: infer I extends ToolParameter} ? Array<ToolValue<I>> : Record<string, unknown>} ToolValue<P> */
/** @template {Record<string, ToolParameter>} P @typedef {({[K in keyof P as P[K] extends {required: true} ? K : never]-?: ToolValue<P[K]>} & {[K in keyof P as P[K] extends {required: true} ? never : K]?: ToolValue<P[K]>}) & Record<string, unknown>} ToolArgs<P> */
/** @template {Record<string, ToolParameter>} P @typedef {{name: string, description?: string, parameters: P, output?: {schema?: {type: string}, render?: (args: ToolArgs<P>, value: unknown) => unknown}, execute: (args: ToolArgs<P>) => unknown}} ToolDefinition<P> */
/** @typedef {<P extends Record<string, ToolParameter>>(tool: ToolDefinition<P>) => ToolDefinition<P>} DefineTool */
/** @typedef {{register: (tool: unknown) => unknown}} ToolRegistry */
/** @typedef {{tools?: ToolRegistry}} ToolContext */
/** @typedef {{ctx: ToolContext, defineTool: DefineTool, text?: (value: unknown) => unknown, withStructuredErrors?: <T>(tool: T) => T}} ReverseToolDependencies */

/** 发一条工具事件；失败绝不影响工具本身。 */
/** @param {string} name @param {boolean} ok @param {number} ms */
function emitTool(name, ok, ms) {
  try { getBus().emit({ kind: 'tool', tool: name, ok, ms }) } catch { /* ignore */ }
}

/**
 * 注册逆向工具。
 *
 * @param {object} deps `{ ctx, defineTool, text, withStructuredErrors }`
 */
/** @param {ReverseToolDependencies} deps */
export function registerReverseTools({ ctx, defineTool, text, withStructuredErrors }) {
  if (typeof ctx?.tools?.register !== 'function') return
  const wrap = typeof withStructuredErrors === 'function' ? withStructuredErrors : (/** @type {unknown} */ t) => t
  const fmt = typeof text === 'function' ? text : (/** @type {unknown} */ v) => [{ type: 'text', text: String(v) }]

  /* ── redteam_re_analyze ─────────────────────────────────────────── */
  ctx.tools.register(wrap(defineTool({
    name: 'redteam_re_analyze',
    description: '分析一个二进制文件（ELF 为主，PE 基础）：文件头、节表、符号数、依赖库、'
      + '加壳特征、熵、加密算法线索、协议线索、可疑行为、语言特征。\n'
      + 'ELF 解析到节表/符号/动态依赖/解释器这一层；stripped 会明确标出来。\n'
      + '结论按"一页纸"格式返回，可直接据此决定下一步（脱壳/动态调试/静态分析）。',
    parameters: {
      path: { type: 'string', required: true, description: '文件路径' },
      maxStrings: { type: 'number', description: '采样字符串条数，默认 400' },
      withScripts: { type: 'boolean', description: '是否附带 frida/ghidra/ida 脚本模板，默认 false' },
    },
    output: { schema: { type: 'string' }, render: (_a, v) => fmt(v) },
    async execute(args) {
      const t0 = Date.now()
      const a = analyzeFile(args.path, { maxStrings: Number(args.maxStrings) || 400 })
      emitTool('redteam_re_analyze', true, Date.now() - t0)
      let card = analysisCard(a)
      /* 只报"是什么壳"不够，把"接下来做什么"一起给 —— 否则等于把问题丢回给模型。 */
      try {
        const g = unpackGuide(a.packer, a.parsed)
        if (g.steps && g.steps.length) {
          card += '\n\n下一步：\n' + g.steps.map((x, i) => `  ${i + 1}. ${x}`).join('\n')
          if (g.fallback) card += '\n退路：' + g.fallback
          if (g.warning) card += '\n注意：' + g.warning
        }
      } catch { /* 指南生成失败不影响分析结果 */ }
      if (args.withScripts) {
        return [
          card,
          '',
          '--- 脚本模板 ---',
          fridaTemplate((a.parsed && /** @type {{symbols?: {dynsym?: number}}} */ (a.parsed).symbols && /** @type {{symbols?: {dynsym?: number}}} */ (a.parsed).symbols.dynsym ? 'main' : 'target_func')),
          ghidraTemplate(),
          idaTemplate(),
        ].join('\n')
      }
      return card
    },
  })))

  /* ── redteam_re_hunt ────────────────────────────────────────────── */
  ctx.tools.register(wrap(defineTool({
    name: 'redteam_re_hunt',
    description: '扫一个目录，列出里面的可执行/共享库/二进制（ELF/PE/Mach-O/DEX），按体积倒序。\n'
      + '用于在解包目录、apk 解压结果、so 目录里快速定位值得分析的对象。',
    parameters: {
      dir: { type: 'string', required: true, description: '要扫描的目录' },
      limit: { type: 'number', description: '返回条数，默认 20' },
    },
    output: { schema: { type: 'string' }, render: (_a, v) => fmt(v) },
    async execute(args) {
      const t0 = Date.now()
      const list = listCandidates(args.dir, { limit: Number(args.limit) || 20 })
      emitTool('redteam_re_hunt', true, Date.now() - t0)
      if (!list.length) return '这个目录里没找到可识别的二进制（ELF/PE/Mach-O/DEX）。'
      return ['按体积倒序：', ...list.map((x, i) => `${i + 1}. ${x.path}  ${(x.size / 1024).toFixed(0)} KB  ${x.kind}`)].join('\n')
    },
  })))
}
