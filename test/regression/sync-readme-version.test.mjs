import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { syncReadmeVersion } from '../../scripts/sync-readme-version.mjs'

test('README 版本同步支持 alpha/beta 预发布后缀并保持幂等', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-readme-version-'))
  try {
    const en = '<p>Version 1.4.0-alpha.4</p> use **1.4.0-alpha.4** (this release) ?version=1.4.0-alpha.4'
    const zh = '<p>Version 1.4.0-alpha.4</p> 用 **1.4.0-alpha.4**（本版） ?version=1.4.0-alpha.4'
    fs.writeFileSync(path.join(root, 'README.md'), en)
    fs.writeFileSync(path.join(root, 'README.zh-CN.md'), zh)
    assert.deepEqual(syncReadmeVersion(root, '1.4.0-alpha.7').sort(), ['README.md', 'README.zh-CN.md'])
    assert.match(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), /Version 1\.4\.0-alpha\.7/)
    assert.match(fs.readFileSync(path.join(root, 'README.zh-CN.md'), 'utf8'), /用 \*\*1\.4\.0-alpha\.7\*\*（本版）/)
    assert.deepEqual(syncReadmeVersion(root, '1.4.0-alpha.7'), [])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
