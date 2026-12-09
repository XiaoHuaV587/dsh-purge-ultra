/**
 * 凭据字段的静态加密（AES-256-GCM）。
 *
 * 为什么加这一层：`secret_value` 以前直接明文写进 SQLite（assets.db），
 * 库文件被复制、被同步网盘、被当成"证据包"发出去时，口令就是明文泄露。
 * 面板"直接显示、随时复用"的产品行为必须保留，所以这一层是**透明**的：
 * 写库时加密（密文进 secret_enc，明文列清空），读取时解密回 secret_value，
 * 调用方（面板 / 报告 / 智能体工具）拿到的仍然是明文，行为不变。
 *
 * 密钥放在 `$DSH_HOME/purge-ultra/credential.key`（0600），与数据库文件分开存放。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'

const PREFIX = 'v1:'
const ENC = 'aes-256-gcm'

/** 密钥文件路径；可用 PURGE_CRED_KEY_FILE 覆盖（测试隔离用）。 */
export function keyFilePath() {
  const override = String(process.env.PURGE_CRED_KEY_FILE || '').trim()
  if (override) return override
  const home = String(process.env.DSH_HOME || '').trim() || path.join(homedir(), '.dsh')
  return path.join(home, 'purge-ultra', 'credential.key')
}

let cachedKey = null
let cachedPath = ''
const ACL_HARDENED = new Set()

/**
 * Windows 上没有 POSIX 的 0600 语义：`chmodSync` 只动只读位，文件 ACL 仍从父目录继承。
 * 实测 `C:\Users\<名>\.dsh\purge-ultra` 会把 `CodexSandboxUsers:(RX)` 这类 ACE 一起继承下来，
 * 也就是同机该组成员能读密钥、再用它解开 assets.db 里的口令 —— 只写 `mode: 0o600` 是不够的。
 * 这里用 icacls 断继承、只授当前账户；失败不阻断（记一条原因，下次启动再试），
 * 绝不因为收紧权限失败就把插件启动搞崩。POSIX 平台上 chmod 本身有效，直接返回。
 */
export function hardenKeyFile(fp = keyFilePath()) {
  if (process.platform !== 'win32' || !fp) return { ok: false, skipped: 'not-windows' }
  if (ACL_HARDENED.has(fp)) return { ok: true, cached: true }
  try {
    /* 必须用 SID 而不是用户名：中文账户名（`DESKTOP-MQ0EER2\小华`）经 execFile 传给 icacls
       时会被按本地代码页解释，实测直接报"找不到账户"。SID 只有 ASCII，稳。 */
    const sid = currentUserSid()
    if (!sid) return { ok: false, reason: '取不到当前账户 SID' }
    execFileSync('icacls', [fp, '/inheritance:r', '/grant:r', `*${sid}:(F)`], { stdio: 'ignore', windowsHide: true })
    ACL_HARDENED.add(fp)
    return { ok: true }
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e) }
  }
}

/** 当前账户 SID；`whoami /user /fo csv` 的输出里形如 `*S-1-5-21-...` 或裸 SID。 */
function currentUserSid() {
  try {
    const out = String(execFileSync('whoami', ['/user', '/fo', 'csv'], { encoding: 'utf8', windowsHide: true }) || '')
    const m = /S-1-5-[0-9-]+/.exec(out)
    return m ? m[0] : ''
  } catch {
    return ''
  }
}

/** 读密钥；不存在就生成（0600）。读不了或格式不对时抛错，绝不静默降级成明文。 */
export function loadKey() {
  const fp = keyFilePath()
  if (cachedKey && cachedPath === fp) return cachedKey
  try {
    if (fs.existsSync(fp)) {
      const raw = fs.readFileSync(fp, 'utf8').trim()
      if (/^[0-9a-f]{64}$/i.test(raw)) {
        cachedKey = Buffer.from(raw, 'hex')
        cachedPath = fp
        hardenKeyFile(fp)
        return cachedKey
      }
      throw new Error('密钥文件格式不正确（应为 64 位十六进制）')
    }
    fs.mkdirSync(path.dirname(fp), { recursive: true })
    const key = crypto.randomBytes(32)
    fs.writeFileSync(fp, key.toString('hex') + '\n', { mode: 0o600 })
    try { fs.chmodSync(fp, 0o600) } catch { /* Windows 上 chmod 语义有限，忽略 */ }
    hardenKeyFile(fp)
    cachedKey = key
    cachedPath = fp
    return cachedKey
  } catch (e) {
    throw new Error(`凭据密钥不可用（${fp}）：${e && e.message ? e.message : e}`)
  }
}

/** 测试用：清掉进程内缓存的密钥。 */
export function resetKeyCache() {
  cachedKey = null
  cachedPath = ''
}

export function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith(PREFIX)
}

/** 明文 → `v1:iv:tag:cipher`（base64）。空值返回 null（不加密"没有口令"）。 */
export function encryptSecret(plain) {
  if (plain === null || plain === undefined) return null
  const s = String(plain)
  if (!s) return null
  if (isEncrypted(s)) return s
  const key = loadKey()
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv(ENC, key, iv)
  const ct = Buffer.concat([cipher.update(s, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return PREFIX + [iv, tag, ct].map((b) => b.toString('base64')).join(':')
}

/** 密文 → 明文；不是密文就原样返回；解密失败返回 null（由调用方标记为不可读）。 */
export function decryptSecret(blob) {
  if (blob === null || blob === undefined) return null
  if (!isEncrypted(blob)) return String(blob)
  try {
    const parts = blob.slice(PREFIX.length).split(':')
    if (parts.length !== 3) return null
    const iv = Buffer.from(parts[0], 'base64')
    const tag = Buffer.from(parts[1], 'base64')
    const ct = Buffer.from(parts[2], 'base64')
    const decipher = crypto.createDecipheriv(ENC, loadKey(), iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

/**
 * 把一行凭据还原成"明文视图"：有 secret_enc 就解密覆盖 secret_value。
 * 解密失败时把 secret_value 置空并打上 secret_error，让面板显示"不可读"而不是空白或乱码。
 */
export function decryptRow(row) {
  if (!row || typeof row !== 'object') return row
  if (row.secret_enc) {
    const plain = decryptSecret(row.secret_enc)
    if (plain === null) {
      row.secret_value = ''
      row.secret_error = '凭据解密失败：密钥不匹配或密文损坏'
    } else {
      row.secret_value = plain
      delete row.secret_error
    }
  }
  return row
}
