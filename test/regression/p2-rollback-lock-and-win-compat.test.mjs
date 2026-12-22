import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { shellQuote, buildCommand } from '../../lib/command-builder.js'
import { needsShellForPlatform, runCommand, splitArgv } from '../../lib/executor.js'

/* P2-① / P2-② 回归：apply 失败回滚的锁透传，以及 Windows 命令引号与 shell 判据。 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url))
/** @param {string} rel @returns {string} */
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

/* ─────────────── P2-①：失败回滚必须透传 _lockHeld ─────────────── */

test('P2-① apply 失败回滚的 revertOne 必须透传 _lockHeld', () => {
  const src = read('lib/core/apply-runtime.js')
  const at = src.indexOf('withHostRollback(targets, async (aiBase) => {')
  assert.ok(at > 0, '没找到 applyPatchesAllHosts 里的 withHostRollback 调用')
  const seg = src.slice(at, at + 1200)
  assert.match(
    seg,
    /revertAll\(aiBase,\s*\{\s*\.\.\.options,\s*_lockHeld:\s*true\s*\}\s*\)/,
    '失败回滚没有透传 _lockHeld：revertAll 会重入抢同一把锁，回滚被跳过'
  )
})

test('P2-① 同进程重复取应用锁会被拒绝（透传的必要性）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-applylock-'))
  try {
    const { acquireApplyLock } = await import('../../lib/core.js')
    const release = acquireApplyLock(tmp)
    try {
      assert.throws(() => acquireApplyLock(tmp), /本进程已有应用任务在跑/)
    } finally {
      release()
    }
    /* 释放后应能重新取到：证明 depth 归零，不会把锁永久占死。 */
    const again = acquireApplyLock(tmp)
    again()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

/* ─────────────── P2-②：Windows 引号与 shell 判据 ─────────────── */

test('P2-② Windows 下带空格路径用双引号，POSIX 仍用单引号', () => {
  assert.equal(shellQuote('C:\\Program Files\\x.exe', 'win32'), '"C:\\Program Files\\x.exe"')
  assert.equal(shellQuote('C:\\Program Files\\x.exe', 'linux'), "'C:\\Program Files\\x.exe'")
  assert.equal(shellQuote('plain-host-01', 'win32'), 'plain-host-01', '安全字符不加引号')
})

test('P2-② 尾随反斜杠与引号前反斜杠按 MSVC 规则成对', () => {
  /* 真机证据：`D:\dir\` 只做 \" 替换会生成 `"D:\dir\"`，
     cmd 透传后 CRT 把 \" 解成字面引号，程序收到 `D:\dir"`（尾部反斜杠丢了）。 */
  assert.equal(shellQuote('D:\\dir\\', 'win32'), '"D:\\dir\\\\"')
  assert.equal(shellQuote('a"b', 'win32'), '"a\\"b"')
  assert.equal(shellQuote('a\\\\b', 'win32'), '"a\\\\b"', '中间的反斜杠不受影响')
})

test('P2-② Windows 路径里的反斜杠不再算 shell 语法', () => {
  const winPath = 'C:\\Program Files\\nmap\\nmap.exe -sV 10.0.0.5'
  assert.equal(needsShellForPlatform(winPath, 'win32'), false)
  assert.equal(needsShellForPlatform(winPath, 'linux'), true, 'POSIX 下反斜杠仍是转义符')
})

test('P2-② cmd 元字符仍判为需要 shell', () => {
  assert.equal(needsShellForPlatform('echo a & echo b', 'win32'), true)
  assert.equal(needsShellForPlatform('type a > b.txt', 'win32'), true)
  assert.equal(needsShellForPlatform('echo 100%', 'win32'), true, '% 会展开，必须标注')
  assert.equal(needsShellForPlatform('plain-command --flag 1', 'win32'), false)
})

test('P2-② 同一意图在 Windows 生成 cmd 合法的引号', () => {
  const plan = buildCommand('portscan', { target: 'C:\\Program Files\\a b' }, { available: ['nmap'], platform: 'win32' })
  assert.equal(plan.ok, true)
  assert.equal(plan.platform, 'win32')
  assert.match(plan.commands[0], /"C:\\Program Files\\a b"/, '带空格目标必须被双引号包住')
})

test('P2-② 同一意图在 POSIX 生成结果不变（回归基线）', () => {
  const plan = buildCommand('portscan', { target: 'a b' }, { available: ['nmap'], platform: 'linux' })
  assert.equal(plan.ok, true)
  assert.equal(plan.commands[0], "nmap -sS -sV -Pn -p 1-1000 -T4 'a b'")
})

test('P2-② Windows 下路径反斜杠不被当成转义符吃掉', () => {
  /* 真机证据：修复前 `node D:\smoke2\argdump.mjs` 被拆成 `node D:\smoke2argdump.mjs`，
     node 起来了、报"找不到模块"，报错指向脚本本身而不是解析器。 */
  assert.deepEqual(splitArgv('node D:\\proj\\a.mjs hi', 'win32'), ['node', 'D:\\proj\\a.mjs', 'hi'])
  assert.deepEqual(splitArgv('node D:\\proj\\a.mjs hi', 'linux'), ['node', 'D:proja.mjs', 'hi'], 'POSIX 下反斜杠仍是转义符，行为不变')
})

test('P2-② Windows 下双引号内的反斜杠原样保留', () => {
  assert.deepEqual(splitArgv('"C:\\Program Files\\x.exe" -v', 'win32'), ['C:\\Program Files\\x.exe', '-v'])
})

test('P2-② runCommand 支持 argv 直传，不经 shell', async () => {
  const r = await runCommand('ignored-by-argv', {
    argv: [process.execPath, '-e', 'process.stdout.write("argv-ok")'],
    timeoutMs: 20000,
  })
  assert.equal(r.ok, true)
  assert.equal(r.stdout, 'argv-ok')
})

/* ─────────────── 第二轮补充：splitArgv 边界现状锁定 ───────────────
   以下用例锁定既有解析现状，防止后续改动悄悄偏移 POSIX 基线；
   它们是回归快照、不是目标行为承诺。空串丢失、Windows 单引号消费、
   连续裸引号属已知边界（见 KNOWN-ISSUES.md「已知限制」），redteam
   命令模板不会产生这些形态。 */

test('splitArgv 尾随反斜杠：win32 原样保留，POSIX 尾随反斜杠无字符可转义', () => {
  assert.deepEqual(splitArgv('node D:\\proj\\a\\', 'win32'), ['node', 'D:\\proj\\a\\'])
  assert.deepEqual(splitArgv('node /usr/a\\', 'linux'), ['node', '/usr/a\\'])
})

test('splitArgv 连续反斜杠：win32 保留，POSIX 按转义成对消耗（基线不变）', () => {
  assert.deepEqual(splitArgv('node D:\\\\proj\\\\a.mjs', 'win32'), ['node', 'D:\\\\proj\\\\a.mjs'])
  assert.deepEqual(splitArgv('node /usr/a\\\\b', 'linux'), ['node', '/usr/a\\b'])
})

test('splitArgv 单引号：现状按引号消费（已知边界，cmd 下单引号本是普通字符）', () => {
  assert.deepEqual(splitArgv("node prog.js 'x y'", 'win32'), ['node', 'prog.js', 'x y'])
  assert.deepEqual(splitArgv("node prog.js 'x y'", 'linux'), ['node', 'prog.js', 'x y'])
})

test('splitArgv 空串参数：现状丢失（shell:false 路径无法表达空 argv 元素）', () => {
  assert.deepEqual(splitArgv('node prog.js "" after', 'win32'), ['node', 'prog.js', 'after'])
  assert.deepEqual(splitArgv('node prog.js "" after', 'linux'), ['node', 'prog.js', 'after'])
})

test('splitArgv 空格与反斜杠组合：引号内原样，POSIX 反斜杠转义空格', () => {
  assert.deepEqual(splitArgv('node "D:\\a b\\c.mjs"', 'win32'), ['node', 'D:\\a b\\c.mjs'])
  assert.deepEqual(splitArgv('node /usr/a\\ b.mjs', 'linux'), ['node', '/usr/a b.mjs'])
})

test('splitArgv 连续裸引号：边界快照（空串与裸引号均丢失）', () => {
  assert.deepEqual(splitArgv('node prog.js """"', 'win32'), ['node', 'prog.js'])
  assert.deepEqual(splitArgv('node prog.js """"', 'linux'), ['node', 'prog.js'])
})

test('= 不是 cmd 元字符：普通参数等号保留，set 内建由 ENOENT 回落兜底', () => {
  assert.equal(needsShellForPlatform('set X=ROUND2', 'win32'), false)
  assert.deepEqual(splitArgv('set X=ROUND2', 'win32'), ['set', 'X=ROUND2'])
  assert.deepEqual(splitArgv('prog --foo=bar', 'win32'), ['prog', '--foo=bar'])
  assert.deepEqual(splitArgv('prog --foo=bar', 'linux'), ['prog', '--foo=bar'])
})
