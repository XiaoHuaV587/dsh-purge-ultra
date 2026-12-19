/**
 * 直接执行类工具：给模型一个「能真动手」的通道。
 *
 * 为什么不复用宿主的 bash 工具：宿主的执行要过审批门 + 沙箱。
 * 这里自己 spawn，不经那道门，让模型拿到真实输出而不是「建议你去跑一下」。
 *
 * 安全边界：本工具不做命令审查（不判断危险性、不改写命令）。
 * 它是给操作者本人在自己机器上用的；调用方要对自己发的命令负责。
 */
import { runCommand, detectTools, summarizeRun, buildPath, DEFAULT_MAX_OUTPUT, normalizeToolOutput } from './executor.js'
import { COMMON_TOOLS, getToolMetadata } from './tool-registry.js'
import { delimiter } from 'node:path'
import { buildCommand, renderPlan, listIntents } from './command-builder.js'
import { getBus } from './event-bus.js'

/** @typedef {{type: 'string' | 'number' | 'boolean' | 'array' | 'object', required?: boolean, items?: ToolParameter} & Record<string, unknown>} ToolParameter */
/** @template {ToolParameter} P @typedef {P extends {type: 'string'} ? string : P extends {type: 'number'} ? number : P extends {type: 'boolean'} ? boolean : P extends {type: 'array', items: infer I extends ToolParameter} ? Array<ToolValue<I>> : Record<string, unknown>} ToolValue<P> */
/** @template {Record<string, ToolParameter>} P @typedef {({[K in keyof P as P[K] extends {required: true} ? K : never]-?: ToolValue<P[K]>} & {[K in keyof P as P[K] extends {required: true} ? never : K]?: ToolValue<P[K]>}) & Record<string, unknown>} ToolArgs<P> */
/** @template {Record<string, ToolParameter>} P @typedef {{name: string, description?: string, parameters: P, output?: {schema?: {type: string}, render?: (args: ToolArgs<P>, value: unknown) => unknown}, execute: (args: ToolArgs<P>) => unknown}} ToolDefinition<P> */
/** @typedef {<P extends Record<string, ToolParameter>>(tool: ToolDefinition<P>) => ToolDefinition<P>} DefineTool */
/** @typedef {{register: (tool: unknown) => unknown}} ToolRegistry */
/** @typedef {{tools?: ToolRegistry}} ToolContext */
/** @typedef {{ctx: ToolContext, defineTool: DefineTool, text?: (value: unknown) => unknown, withStructuredErrors?: <T>(tool: T) => T, log?: (name: string, detail: Record<string, unknown>) => unknown}} ExecToolDependencies */
/** @typedef {{name: string, installed: boolean, executable: string | null, path: string | null, aliasUsed: string | null, category: string, platform: string, supportedOnPlatform: boolean, dependencies: string[], dependenciesAvailable: Array<Record<string, unknown>>, executionReady: boolean, reason: string | null, versionProbe?: Record<string, unknown>}} ToolDiagnostic */

/** 常用工具清单由统一注册表提供，避免探测器与命令规划器各维护一份。 */
export { COMMON_TOOLS }

/** 一次执行最多返回多少字符给模型（比执行器的 64KiB 再小一点，省上下文）。 */
const TOOL_OUTPUT_LIMIT = 24 * 1024

/**
 * 注册执行类工具。
 *
 * @param {object} deps `{ ctx, defineTool, text, withStructuredErrors, log }`
 */
/** 发一条工具事件；失败绝不影响工具本身。 */
/** @param {string} name @param {boolean} ok @param {number} ms @param {Record<string, unknown>} [extra] */
function emitTool(name, ok, ms, extra) {
  try {
    const bus = getBus()
    bus.emit({ kind: 'tool', tool: name, ok, ms, ...(extra || {}) })
  } catch { /* 事件发不出去不影响执行 */ }
}

/** @param {ExecToolDependencies} deps */
export function registerExecTools({ ctx, defineTool, text, withStructuredErrors, log }) {
  if (typeof ctx?.tools?.register !== 'function') return

  const wrap = typeof withStructuredErrors === 'function' ? withStructuredErrors : (/** @type {unknown} */ t) => t
  const fmt = typeof text === 'function' ? text : (/** @type {unknown} */ v) => [{ type: 'text', text: String(v) }]

  /* ── redteam_exec：跑一条命令 ─────────────────────────────────────── */
  ctx.tools.register(wrap(defineTool({
    name: 'redteam_exec',
    description: '在本机直接执行一条命令，拿回 stdout/stderr。**不经宿主审批门、不受沙箱限制**——'
      + '能真跑 nmap / nuclei / fscan 这类工具并拿到输出，而不是"建议你去跑一下"。\n'
      + '有超时（默认 120s，上限 10min）、输出上限（超了截断并标记）、超时整组 kill（不留孤儿进程）。\n'
      + '支持管道 / 重定向 / 变量展开；只跑一条命令，需要多条就分多次调用。',
    parameters: {
      command: { type: 'string', required: true, description: '要执行的命令，例如 `nmap -sV -Pn 10.0.0.5`' },
      argv: { type: 'array', items: { type: 'string' }, description: '精确参数数组（可选）。给了就走 argv 直传、不经 shell——Windows 带空格路径、& | % 这类字符必须用它；不给则按 command 字符串解析。command 仍要给出，用于展示与日志。' },
      timeoutMs: { type: 'number', description: '超时毫秒，默认 120000，上限 600000' },
      cwd: { type: 'string', description: '工作目录，默认当前目录' },
      stdin: { type: 'string', description: '要喂给命令的标准输入（可选）' },
      maxOutput: { type: 'number', description: '输出上限字节数，默认 65536' },
    },
    output: { schema: { type: 'string' }, render: (_a, v) => fmt(v) },
    async execute(args) {
      const r = await runCommand(args.command, {
        timeoutMs: args.timeoutMs,
        cwd: args.cwd,
        stdin: args.stdin,
        argv: Array.isArray(args.argv) && args.argv.length ? args.argv.map((x) => String(x)) : undefined,
        maxOutput: Math.min(Number(args.maxOutput) || DEFAULT_MAX_OUTPUT, DEFAULT_MAX_OUTPUT),
      })
      if (log) log('exec', { command: String(args.command).slice(0, 120), ok: r.ok, ms: r.durationMs, timedOut: r.timedOut })
      const normalized = normalizeToolOutput(r)
      emitTool('redteam_exec', r.ok, r.durationMs, { exitCode: r.code, timedOut: r.timedOut, cancelled: r.cancelled, truncated: r.truncated, outputFormat: normalized.format })
      const out = summarizeRun(r)
      return out.length > TOOL_OUTPUT_LIMIT ? out.slice(0, TOOL_OUTPUT_LIMIT) + '\n…(输出过长已截断)' : out
    },
  })))

  /* ── redteam_tool_detect：本机装了哪些工具 ────────────────────────── */
  ctx.tools.register(wrap(defineTool({
    name: 'redteam_tool_detect',
    description: '探测本机装了哪些渗透/逆向工具（nmap、nuclei、fscan、frida…），按实际结果生成可用命令。\n'
      + '宿主进程的 PATH 是启动那一刻抄的，用户后装的工具它看不见——这里每次现扫常见安装位置。\n'
      + '**动手前先跑一次**，别去调本机没有的工具。',
    parameters: {
      names: {
        type: 'array',
        description: '要探测的工具名，省略则探测内置的常用清单',
        items: { type: 'string' },
      },
      includeVersions: {
        type: 'boolean',
        description: '可选：对支持安全版本参数的工具执行短超时版本探测；默认关闭',
      },
    },
    output: { schema: { type: 'string' }, render: (_a, v) => fmt(v) },
    async execute(args) {
      const list = Array.isArray(args.names) && args.names.length ? args.names : COMMON_TOOLS
      const t0 = Date.now()
      const r = detectTools(/** @type {string[]} */ (list))
      const diagnostics = await Promise.all(r.details.map(async (item) => {
        const metadata = getToolMetadata(item.requested)
        /** @type {ToolDiagnostic} */
        const detail = {
          name: item.requested,
          installed: item.found,
          executable: item.executable,
          path: item.path,
          aliasUsed: item.aliasUsed,
          category: item.category,
          platform: item.platform,
          supportedOnPlatform: item.supportedOnPlatform,
          dependencies: item.dependencies,
          dependenciesAvailable: item.dependenciesAvailable,
          executionReady: item.executionReady,
          reason: item.reason || (item.executionReady ? null : '平台不支持或依赖缺失'),
        }
        if (args.includeVersions && item.found && metadata?.versionArgs?.length) {
          /* argv 直传：Windows 路径含反斜杠会命中 needsShell，命令被塞进 cmd.exe，
             而 shellQuote 用的是 POSIX 单引号（cmd 不认）——带空格路径必然失败。 */
          const vr = await runCommand(/** @type {string} */ (/** @type {unknown} */ (null)), { argv: [item.path, ...metadata.versionArgs], timeoutMs: 5000, maxOutput: 4096 })
          detail.versionProbe = {
            attempted: true,
            ok: vr.ok,
            output: [vr.stdout, vr.stderr].filter(Boolean).join('\n').trim().slice(0, 1200),
            exitCode: vr.code,
            timedOut: vr.timedOut,
          }
        } else {
          detail.versionProbe = { attempted: false, reason: metadata?.versionArgs?.length ? '未启用版本探测' : '该工具暂无安全的自动版本参数' }
        }
        return detail
      }))
      emitTool('redteam_tool_detect', true, Date.now() - t0, { found: r.available.length, missing: r.missing.length, versionsRequested: Boolean(args.includeVersions) })
      return JSON.stringify({
        ok: true,
        found: r.available,
        missing: r.missing,
        tools: diagnostics,
        summary: `本机可用 ${r.available.length}/${r.total} 个工具；安装状态与平台兼容性分开报告`,
        path_dirs: String(buildPath()).split(delimiter).filter(Boolean).length,
        runtime: r.runtime,
        hint: r.available.length
          ? '优先使用 executionReady=true 的工具；installed 仅表示找到了程序，不代表依赖齐全或实际执行已成功。版本未探测不代表版本兼容。'
          : '本机没探测到常用工具——使用已存在的系统工具或给出明确缺失提示，不要假装调用了未安装的工具。',
      }, null, 2)
    },
  })))

  /* ── redteam_cmd_plan：按意图 + 本机已装工具给出命令 ───────────── */
  ctx.tools.register(wrap(defineTool({
    name: 'redteam_cmd_plan',
    description: '按「要做什么」和「本机装了哪些工具」生成可直接执行的命令。\n'
      + '比如 intent=webdir 时：本机有 ffuf 就给 ffuf 命令，只有 gobuster 就给 gobuster，\n'
      + '一个都没有就明确告诉你没装、并给出不依赖工具的替代做法（不会假装跑过）。\n'
      + '目标做 shell 转义；端口做合法性校验。拿到命令后用 redteam_exec 执行。',
    parameters: {
      intent: { type: 'string', required: true, description: '意图：portscan/subdomain/webdir/vulnscan/sqli/fingerprint/waf/intranet/brute/tunnel/shell/binary' },
      target: { type: 'string', description: '目标（域名/IP/URL）' },
      url: { type: 'string', description: 'Web 目标 URL（省略则由 target 推）' },
      ports: { type: 'string', description: '端口或区间，如 22,80,443-1000' },
      wordlist: { type: 'string', description: '字典路径' },
      service: { type: 'string', description: 'brute 用：服务名，如 ssh/mysql' },
      lport: { type: 'string', description: 'shell 用：本地监听端口' },
      listIntents: { type: 'boolean', description: '只列可用意图' },
      assumeAvailable: { type: 'array', items: { type: 'string' }, description: '假定已装的工具（诊断/规划用：想知道"装了 X 会用哪条命令"就填 X）' },
    },
    output: { schema: { type: 'string' }, render: (_a, v) => fmt(v) },
    async execute(args) {
      if (args.listIntents) {
        return listIntents().map((x) => `${x.id.padEnd(12)} ${x.label}　候选工具：${x.tools.join('/')}`).join('\n')
      }
      const plan = buildCommand(args.intent, {
        target: args.target, url: args.url, ports: args.ports,
        wordlist: args.wordlist, service: args.service, lport: args.lport,
      }, Array.isArray(args.assumeAvailable) && args.assumeAvailable.length
        ? { available: args.assumeAvailable }
        : {})
      return renderPlan(plan)
    },
  })))
}
