/**
 * 导入来源路径校验。
 * 只允许 RedTeam 工作区或系统临时目录，按 realpath 判断以拦截软链绕行。
 */
import { existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'

/** @typedef {{ root: string }} RootedStore */

/**
 * @param {RootedStore} store
 * @param {string} input
 * @param {string} baseDir
 * @returns {string} 真实来源路径。
 */
export function assertImportSource(store, input, baseDir) {
  const raw = String(input || '')
  const lexical = resolve(isAbsolute(raw) ? raw : join(baseDir, raw))
  let src = lexical
  try { if (existsSync(lexical)) src = realpathSync(lexical) } catch { /* 不存在时按词法路径报错 */ }
  const allowed = [resolve(store.root), resolve(tmpdir())].map((r) => {
    try { return realpathSync(r) } catch { return r }
  })
  const inside = allowed.some((r) => src === r || src.startsWith(r + sep))
  if (!inside) {
    throw new Error('拒绝导入工作区之外的来源文件：' + src
      + '（只允许 RedTeam 工作区或系统临时目录内的文件；请先把文件复制进工作区再导入）。')
  }
  return src
}
