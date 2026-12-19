import test from 'node:test'
import assert from 'node:assert/strict'
import { runCommand, detectTools, summarizeRun } from '../../lib/executor.js'
import { platform } from 'node:os'
import { basename, join } from 'node:path'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

test('executor returns stable result shape for successful command', async () => {
  const command = platform() === 'win32' ? 'cmd /c echo purge-ok' : 'printf purge-ok'
  const result = await runCommand(command)
  assert.equal(result.ok, true)
  assert.equal(result.code, 0)
  assert.equal(result.timedOut, false)
  assert.equal(result.cancelled, false)
  assert.equal(result.stdout.trim(), 'purge-ok')
  assert.equal(typeof result.durationMs, 'number')
})

test('executor enforces maxOutput in UTF-8 bytes', async () => {
  const command = platform() === 'win32' ? 'cmd /c for /L %i in (1,1,1000) do @echo 中文' : "yes '中文' | head -n 1000"
  const result = await runCommand(command, { maxOutput: 1024 })
  assert.equal(Buffer.byteLength(result.stdout, 'utf8') <= 1024, true)
  assert.equal(result.truncated, true)
})

test('executor supports AbortSignal cancellation', async () => {
  const controller = new AbortController()
  const command = platform() === 'win32' ? 'ping -n 10 127.0.0.1' : 'sleep 10'
  const pending = runCommand(command, { signal: controller.signal, timeoutMs: 20000 })
  setTimeout(() => controller.abort(), 100)
  const result = await pending
  assert.equal(result.cancelled, true)
  assert.equal(result.ok, false)
  assert.match(summarizeRun(result), /已取消/)
})

test('executor handles a signal aborted before launch', async () => {
  const controller = new AbortController()
  controller.abort()
  const result = await runCommand('printf should-not-run', { signal: controller.signal })
  assert.equal(result.cancelled, true)
  assert.equal(result.durationMs, 0)
  assert.equal(result.stdout, '')
})

test('tool detection reports known runtime executable', () => {
  const runtimeName = basename(process.execPath).replace(/\.(exe|cmd|bat)$/i, '')
  const result = detectTools([runtimeName, '__purge_ultra_missing_tool__'])
  assert.equal(result.available.includes(runtimeName), true)
  assert.equal(result.missing.includes('__purge_ultra_missing_tool__'), true)
})

test('tool registry exposes metadata and fixed version arguments', async () => {
  const { TOOL_REGISTRY, getToolMetadata } = await import('../../lib/tool-registry.js')
  assert.ok(Object.keys(TOOL_REGISTRY).length >= 45)
  assert.equal(getToolMetadata('nmap').category, 'network')
  assert.deepEqual(getToolMetadata('nmap').versionArgs, ['--version'])
  assert.equal(getToolMetadata('unknown-tool'), null)
  assert.deepEqual(getToolMetadata('sqlmap').dependencies, ['python3'])
})

test('tool detection includes resolved paths and platform diagnostics', () => {
  const runtimeName = basename(process.execPath).replace(/\.(exe|cmd|bat)$/i, '')
  const result = detectTools([runtimeName])
  assert.equal(result.details[0].found, true)
  assert.ok(result.details[0].path)
  assert.equal(result.details[0].requested, runtimeName)
  assert.equal(typeof result.details[0].supportedOnPlatform, 'boolean')
  assert.ok(result.runtime.node)
})

test('tool output normalizer preserves execution status and parses JSON', async () => {
  const { normalizeToolOutput } = await import('../../lib/executor.js')
  const normalized = normalizeToolOutput({
    ok: true, code: 0, stdout: '{"hosts":["127.0.0.1"]}', stderr: '',
    durationMs: 12, truncated: false, timedOut: false, cancelled: false,
  })
  assert.equal(normalized.format, 'json')
  assert.deepEqual(normalized.data, { hosts: ['127.0.0.1'] })
  assert.equal(normalized.exitCode, 0)
})

test('tool name validation rejects shell fragments', async () => {
  const { resolveExecutable } = await import('../../lib/executor.js')
  const result = resolveExecutable('node; echo unsafe')
  assert.equal(result.found, false)
  assert.match(/** @type {string} */ (result.reason), /格式无效/)
})


test('Windows-style PATHEXT lookup resolves the actual executable path', async () => {
  const { resolveExecutable } = await import('../../lib/executor.js')
  const dir = mkdtempSync(join(tmpdir(), 'purge-tool-registry-'))
  try {
    const executable = join(dir, 'sample-tool.EXE')
    writeFileSync(executable, 'placeholder')
    const result = resolveExecutable('sample-tool', {
      platform: 'win32', pathDirs: [dir], pathext: '.EXE;.CMD',
    })
    assert.equal(result.found, true)
    assert.equal(result.path, executable)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('tool detection version probing is opt-in and uses registered fixed arguments', async () => {
  const { registerExecTools } = await import('../../lib/exec-tools.js')
  /** @type {Map<string, { name: string, execute: (input: { names: string[], includeVersions: boolean }) => Promise<string> }>} */
  const registered = new Map()
  registerExecTools({
    ctx: { tools: { register: (tool) => registered.set(
      /** @type {{ name: string, execute: (input: { names: string[], includeVersions: boolean }) => Promise<string> }} */ (tool).name,
      /** @type {{ name: string, execute: (input: { names: string[], includeVersions: boolean }) => Promise<string> }} */ (tool),
    ) } },
    defineTool: (tool) => tool,
    text: (value) => [{ type: 'text', text: String(value) }],
    withStructuredErrors: (tool) => tool,
  })
  const detect = registered.get('redteam_tool_detect')
  assert.ok(detect)
  const result = JSON.parse(await detect.execute({ names: ['node'], includeVersions: true }))
  assert.equal(result.tools[0].versionProbe.attempted, true)
  assert.equal(result.tools[0].versionProbe.ok, true)
  assert.match(result.tools[0].versionProbe.output, /v\d+/)
})


test('command planner retains explicit diagnostic overrides', async () => {
  const { buildCommand } = await import('../../lib/command-builder.js')
  const plan = buildCommand('webdir', { target: 'example.test', url: 'https://example.test' }, { available: ['ffuf'] })
  assert.equal(plan.ok, true)
  assert.equal(plan.tool, 'ffuf')
})

test('argv 直传：元素不被 shell 拆分，且 argv[0] 不存在时不回落 shell', async () => {
  /* 版本探测的真实故障：Windows 路径含反斜杠 → needsShell → 命令进 cmd.exe →
     POSIX 单引号不被识别 → 带空格路径执行失败。argv 通道必须把每个元素原样传给进程。 */
  const arg = 'hello world'
  const ok = await runCommand(/** @type {string} */ (/** @type {unknown} */ (null)), { argv: [process.execPath, '-e', 'console.log(process.argv[1])', arg] })
  assert.equal(ok.ok, true)
  assert.equal(ok.stdout.trim(), arg)
  assert.equal(ok.command, [process.execPath, '-e', 'console.log(process.argv[1])', arg].join(' '))

  const missing = await runCommand(/** @type {string} */ (/** @type {unknown} */ (null)), { argv: [join(tmpdir(), '__purge_ultra_no_such_tool__'), '--version'] })
  assert.equal(missing.ok, false)
  assert.ok(missing.error)
})
