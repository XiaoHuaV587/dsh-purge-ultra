/**
 * 写库前的校验与规范化（零依赖）。
 *
 * 从 core.js 抽出来的模块：这些函数决定"什么值允许进库"，
 * 是安全边界所在（路径穿越、非法枚举），值得单独一处、单独读、单独测。
 */

import { resolve, join, basename, dirname } from 'node:path'
import { realpathSync, lstatSync, existsSync } from 'node:fs'

export const WEBSHELL_TYPES = ['behinder', 'godzilla', 'antSword', 'antsword', 'custom']
export const WEBSHELL_STATUSES = ['online', 'offline', 'dead', 'unknown']

/**
 * 规范化马类型：大小写不敏感、允许中文别名（冰蝎/哥斯拉/蚁剑）。
 * 认不出就抛错而不是静默存原文 —— 面板的"用户连不上"红标、会话页的连接口令复制
 * 都按这个字段判断，存进去一个拼错的值不会报错，只会让这两处判定静默失效。
 * @param {unknown} value 原始值（可为空）。
 * @returns {string | null} 规范化后的值或 null（空值合法 = 未声明）。
 */
export function normalizeShellType(value) {
  const raw = value === undefined || value === null ? '' : String(value).trim()
  if (raw === '') return null
  const lower = raw.toLowerCase()
  if (/behinder|冰蝎/.test(lower)) return 'behinder'
  if (/godzilla|哥斯拉/.test(lower)) return 'godzilla'
  if (/antsword|蚁剑/.test(lower)) return 'antSword'
  if (lower === 'custom' || lower === 'custom-shell' || /自定义|自研/.test(raw)) return 'custom'
  throw new Error("webshell shell_type 非法：" + JSON.stringify(value)
    + '。交付要求是**冰蝎马（behinder）/ 哥斯拉马（godzilla）**（用户要能自己连上）；'
    + '其它类型请填 custom（只作临时中转，面板会标"用户连不上"）。')
}

/**
 * 规范化马状态（界面按 online/offline/unknown 三态显示）。
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeShellStatus(value) {
  const raw = String(value === undefined || value === null ? '' : value).trim().toLowerCase()
  /** @type {Record<string, string>} */
  const aliases = { up: 'online', alive: 'online', down: 'offline', failed: 'offline', removed: 'dead' }
  const normalized = aliases[raw] || raw
  if (normalized === '') return 'online'
  if (!WEBSHELL_STATUSES.includes(normalized)) {
    throw new Error("webshell status 非法：" + JSON.stringify(value) + "。合法值只有 " + WEBSHELL_STATUSES.join(" / ") + "。")
  }
  return normalized
}


/**
 * 路径必须在允许的根目录内（防目录穿越）。
 *
 * 为什么需要：`readAttackFile` / `pocGet` 读的是**数据库里的 path 列**，
 * 而那个列是智能体自己经 `addAttackFile` / `savePoc` 写进去的 —— 也就是不可信输入。
 * 一旦填成 `/etc/passwd` 或 `~/.ssh/id_rsa`，面板点一下就把文件读到浏览器里了。
 * `deletePoc` 早有 startsWith 防护，读路径与写路径却漏了，这里补成一处共用实现。
 * @param {string} target 待校验的路径。
 * @param {string[]} allowedRoots 允许的根目录（数组）。
 * @returns {string} 规范化后的绝对路径。
 * @throws 越界时抛错（调用方按"查不到"处理，不要静默返回内容）。
 */
export function assertPathWithin(target, allowedRoots) {
  const abs = resolve(String(target || ""))
  const roots = (allowedRoots || []).filter((r) => typeof r === "string" && r !== "").map((r) => resolve(r))
  /* r7fix8：大小写敏感的文件系统上不能 toLowerCase 比较，否则 /pocs 会放行 /Pocs。
     Windows 才按不区分大小写折叠。 */
  /** @param {string} v */
  const fold = (v) => (process.platform === "win32" ? String(v).toLowerCase() : String(v))
  /** @param {string} v */
  const norm = (v) => fold(String(v || "").replace(/\\/g, "/")).replace(/\/+$/, "")
  /* 第 6 轮 A3：只做词法 resolve 不够 —— 根内一个软链就能把读写带出树外
     （pocs/evil -> /tmp/target：写落在根外、读能把外部文件读回来）。
     把「最近的存在祖先」realpath 出来再拼回剩余段，这样叶子尚未创建
     （savePoc 的 mkdir 之前）也能被真实路径判定覆盖，不会漏成词法前缀通过。 */
  /**
   * @param {string} p
   * @returns {string}
   */
  const realish = (p) => {
    try { return norm(realpathSync(p)) } catch { /* 往下找存在的祖先 */ }
    let cur = p
    const tail = []
    for (let i = 0; i < 64; i += 1) {
      const up = dirname(cur)
      if (up === cur) break
      tail.unshift(basename(cur))
      cur = up
      if (existsSync(cur)) {
        try { return norm(join(realpathSync(cur), ...tail)) } catch { return norm(join(cur, ...tail)) }
      }
    }
    return norm(p)
  }
  const nReal = realish(abs)
  const inside = roots.some((root) => {
    const rn = norm(root)
    const rr = realish(root)
    return nReal === rn || nReal.startsWith(rn + "/") || nReal === rr || nReal.startsWith(rr + "/")
  })
  if (!inside) {
    throw new Error("path outside allowed roots: " + abs
      + "（允许的根：" + roots.join(", ") + "）。这条记录的文件路径不在本靶标目录内，已拒绝读取。")
  }
  /* 目标本身是符号链接：读写都会跟随到别处（旧记录里的 path 完全可能指向一个软链），
     一律拒绝，让调用方按"查不到"处理；父目录软链由上面的真路径判定兜住。 */
  try {
    if (lstatSync(abs).isSymbolicLink()) {
      throw new Error("path outside allowed roots: " + abs
        + "（该路径是符号链接，已拒绝读写）。")
    }
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("path outside allowed roots")) throw e
    /* 文件还不存在（ENOENT）就是正常的新建场景 */
  }
  return abs
}
