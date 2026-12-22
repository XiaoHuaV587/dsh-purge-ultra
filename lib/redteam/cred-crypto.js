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

const OLD_PREFIX = 'v1:'
const NEW_PREFIX = 'pucred1:'
const ENC = 'aes-256-gcm'
/** @typedef {{iv: Buffer, tag: Buffer, ct: Buffer}} CipherFields */

/** 密钥文件路径；可用 PURGE_CRED_KEY_FILE 覆盖（测试隔离用）。 */
export function keyFilePath() {
  const override = String(process.env.PURGE_CRED_KEY_FILE || '').trim()
  if (override) return override
  const home = String(process.env.DSH_HOME || '').trim() || path.join(homedir(), '.dsh')
  return path.join(home, 'purge-ultra', 'credential.key')
}

/** @type {Buffer|null} */
let cachedKey = null
let cachedPath = ''
const ACL_HARDENED = new Set()

/**
 * Windows 上没有 POSIX 的 0600 语义。使用 Win32 ACL API 重建 DACL：
 * 不依赖 PowerShell.Security 的 Get-Acl/Set-Acl 模块，也不保留旧显式 ACE。
 * 只有回读确认 DACL 受保护且恰好包含当前用户、SYSTEM、Administrators 三条
 * FullControl Allow ACE 后，才允许密钥进入进程缓存。
 */
/** @param {string} [fp] */
export function hardenKeyFile(fp = keyFilePath()) {
  if (process.platform !== 'win32' || !fp) return { ok: false, skipped: 'not-windows' }
  if (ACL_HARDENED.has(fp)) return { ok: true, cached: true, verified: true }
  try {
    const sid = currentUserSid()
    if (!sid) return { ok: false, category: 'unavailable', reason: '取不到当前账户 SID' }
    /** @param {unknown} value */
    const quotePs = (value) => "'" + String(value).replace(/'/g, "''") + "'"
    const script = [
      "$ErrorActionPreference='Stop'",
      "trap { [Console]::Error.WriteLine($_.Exception.ToString()); exit 17 }",
      `$p=${quotePs(path.resolve(fp))}`,
      `$userSid=${quotePs(sid)}`,
      "$allowed=@($userSid,'S-1-5-18','S-1-5-32-544')",
      // Native Win32 ACL calls: no Get-Acl/Set-Acl cmdlet or PowerShell.Security module.
      "$cs=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('dXNpbmcgU3lzdGVtOwp1c2luZyBTeXN0ZW0uUnVudGltZS5JbnRlcm9wU2VydmljZXM7CnB1YmxpYyBzdGF0aWMgY2xhc3MgUHVyZ2VVbHRyYUFjbE5hdGl2ZSB7CiBbRGxsSW1wb3J0KCJhZHZhcGkzMi5kbGwiLCBDaGFyU2V0PUNoYXJTZXQuVW5pY29kZSwgU2V0TGFzdEVycm9yPXRydWUpXSBwdWJsaWMgc3RhdGljIGV4dGVybiBib29sIENvbnZlcnRTdHJpbmdTZWN1cml0eURlc2NyaXB0b3JUb1NlY3VyaXR5RGVzY3JpcHRvcihzdHJpbmcgc2RkbCwgdWludCByZXZpc2lvbiwgb3V0IEludFB0ciBzZCwgb3V0IHVpbnQgc2l6ZSk7CiBbRGxsSW1wb3J0KCJhZHZhcGkzMi5kbGwiLCBTZXRMYXN0RXJyb3I9dHJ1ZSldIHB1YmxpYyBzdGF0aWMgZXh0ZXJuIGJvb2wgR2V0U2VjdXJpdHlEZXNjcmlwdG9yRGFjbChJbnRQdHIgc2QsIG91dCBib29sIHByZXNlbnQsIG91dCBJbnRQdHIgZGFjbCwgb3V0IGJvb2wgZGVmYXVsdGVkKTsKIFtEbGxJbXBvcnQoImFkdmFwaTMyLmRsbCIsIFNldExhc3RFcnJvcj10cnVlKV0gcHVibGljIHN0YXRpYyBleHRlcm4gYm9vbCBHZXRTZWN1cml0eURlc2NyaXB0b3JPd25lcihJbnRQdHIgc2QsIG91dCBJbnRQdHIgb3duZXIsIG91dCBib29sIGRlZmF1bHRlZCk7CiBbRGxsSW1wb3J0KCJhZHZhcGkzMi5kbGwiLCBDaGFyU2V0PUNoYXJTZXQuVW5pY29kZSwgU2V0TGFzdEVycm9yPXRydWUpXSBwdWJsaWMgc3RhdGljIGV4dGVybiB1aW50IFNldE5hbWVkU2VjdXJpdHlJbmZvKHN0cmluZyBuYW1lLCBpbnQgb2JqZWN0VHlwZSwgdWludCBzZWN1cml0eUluZm8sIEludFB0ciBvd25lciwgSW50UHRyIGdyb3VwLCBJbnRQdHIgZGFjbCwgSW50UHRyIHNhY2wpOwogW0RsbEltcG9ydCgiYWR2YXBpMzIuZGxsIiwgQ2hhclNldD1DaGFyU2V0LlVuaWNvZGUsIFNldExhc3RFcnJvcj10cnVlKV0gcHVibGljIHN0YXRpYyBleHRlcm4gdWludCBHZXROYW1lZFNlY3VyaXR5SW5mbyhzdHJpbmcgbmFtZSwgaW50IG9iamVjdFR5cGUsIHVpbnQgc2VjdXJpdHlJbmZvLCBvdXQgSW50UHRyIG93bmVyLCBvdXQgSW50UHRyIGdyb3VwLCBvdXQgSW50UHRyIGRhY2wsIG91dCBJbnRQdHIgc2FjbCwgb3V0IEludFB0ciBzZCk7CiBbRGxsSW1wb3J0KCJhZHZhcGkzMi5kbGwiLCBTZXRMYXN0RXJyb3I9dHJ1ZSldIHB1YmxpYyBzdGF0aWMgZXh0ZXJuIGJvb2wgR2V0U2VjdXJpdHlEZXNjcmlwdG9yQ29udHJvbChJbnRQdHIgc2QsIG91dCB1c2hvcnQgY29udHJvbCwgb3V0IHVpbnQgcmV2aXNpb24pOwogW0RsbEltcG9ydCgiYWR2YXBpMzIuZGxsIiwgQ2hhclNldD1DaGFyU2V0LlVuaWNvZGUsIFNldExhc3RFcnJvcj10cnVlKV0gcHVibGljIHN0YXRpYyBleHRlcm4gYm9vbCBDb252ZXJ0U2VjdXJpdHlEZXNjcmlwdG9yVG9TdHJpbmdTZWN1cml0eURlc2NyaXB0b3IoSW50UHRyIHNkLCB1aW50IHJldmlzaW9uLCB1aW50IGluZm8sIG91dCBJbnRQdHIgc2RkbCwgb3V0IHVpbnQgc2l6ZSk7CiBbRGxsSW1wb3J0KCJrZXJuZWwzMi5kbGwiKV0gcHVibGljIHN0YXRpYyBleHRlcm4gSW50UHRyIExvY2FsRnJlZShJbnRQdHIgbWVtb3J5KTsKfQ==')); Add-Type -TypeDefinition $cs -ErrorAction Stop",
      "$sddl='O:'+$userSid+'D:P(A;;FA;;;'+$userSid+')(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-32-544)'",
      "$newSd=[IntPtr]::Zero; $newSize=[uint32]0",
      "if(-not [PurgeUltraAclNative]::ConvertStringSecurityDescriptorToSecurityDescriptor($sddl,1,[ref]$newSd,[ref]$newSize)){throw ('ACL_SETUP_FAILED Win32Error='+[Runtime.InteropServices.Marshal]::GetLastWin32Error())}",
      "try {",
      "  $present=$false; $dacl=[IntPtr]::Zero; $defaulted=$false",
      "  if(-not [PurgeUltraAclNative]::GetSecurityDescriptorDacl($newSd,[ref]$present,[ref]$dacl,[ref]$defaulted) -or -not $present){throw 'ACL_SETUP_FAILED: generated DACL is absent'}",
      "  $newOwner=[IntPtr]::Zero; $ownerDefaulted=$false",
      "  if(-not [PurgeUltraAclNative]::GetSecurityDescriptorOwner($newSd,[ref]$newOwner,[ref]$ownerDefaulted) -or $newOwner -eq [IntPtr]::Zero){throw 'ACL_SETUP_FAILED: generated owner is absent'}",
      "  $setError=[PurgeUltraAclNative]::SetNamedSecurityInfo($p,1,[uint32]2147483653,$newOwner,[IntPtr]::Zero,$dacl,[IntPtr]::Zero)",
      "  if($setError -ne 0){throw ('ACL_SET_FAILED Win32Error='+$setError)}",
      "} finally { [void][PurgeUltraAclNative]::LocalFree($newSd) }",
      "$owner=[IntPtr]::Zero; $group=[IntPtr]::Zero; $readDacl=[IntPtr]::Zero; $sacl=[IntPtr]::Zero; $readSd=[IntPtr]::Zero",
      "$readError=[PurgeUltraAclNative]::GetNamedSecurityInfo($p,1,[uint32]5,[ref]$owner,[ref]$group,[ref]$readDacl,[ref]$sacl,[ref]$readSd)",
      "if($readError -ne 0){throw ('ACL_VERIFY_FAILED Win32Error='+$readError)}",
      "try {",
      "  $control=[uint16]0; $revision=[uint32]0",
      "  if(-not [PurgeUltraAclNative]::GetSecurityDescriptorControl($readSd,[ref]$control,[ref]$revision)){throw 'ACL_VERIFY_FAILED: cannot read descriptor control'}",
      "  $readOwner=[IntPtr]::Zero; $ownerWasDefaulted=$false",
      "  if(-not [PurgeUltraAclNative]::GetSecurityDescriptorOwner($readSd,[ref]$readOwner,[ref]$ownerWasDefaulted) -or $readOwner -eq [IntPtr]::Zero){throw 'ACL_VERIFY_FAILED: cannot read owner'}",
      "  $ownerValue=[System.Security.Principal.SecurityIdentifier]::new($readOwner).Value",
      "  if($ownerValue -ne $userSid){throw ('ACL_VERIFY_FAILED: unexpected owner '+$ownerValue)}",
      "  if(($control -band 4096) -eq 0){throw 'ACL_VERIFY_FAILED: DACL inheritance is not protected'}",
      "  $readSddlPtr=[IntPtr]::Zero; $readSize=[uint32]0",
      "  if(-not [PurgeUltraAclNative]::ConvertSecurityDescriptorToStringSecurityDescriptor($readSd,1,[uint32]4,[ref]$readSddlPtr,[ref]$readSize)){throw 'ACL_VERIFY_FAILED: cannot serialize DACL'}",
      "  try {",
      "    $readSddl=[Runtime.InteropServices.Marshal]::PtrToStringUni($readSddlPtr)",
      "    $raw=[System.Security.AccessControl.RawSecurityDescriptor]::new($readSddl)",
      "    $rules=$raw.DiscretionaryAcl",
      "    if($null -eq $rules -or $rules.Count -ne 3){throw 'ACL_VERIFY_FAILED: DACL must contain exactly three ACEs'}",
      "    $actual=@()",
      "    foreach($ace in $rules){",
      "      if($ace -isnot [System.Security.AccessControl.CommonAce]){throw 'ACL_VERIFY_FAILED: unsupported ACE type'}",
      "      if($ace.AceQualifier -ne [System.Security.AccessControl.AceQualifier]::AccessAllowed -or $ace.AceFlags -ne [System.Security.AccessControl.AceFlags]::None -or $ace.AccessMask -ne 2032127){throw 'ACL_VERIFY_FAILED: unexpected ACE type, flags, or rights'}",
      "      $principal=$ace.SecurityIdentifier.Value",
      "      if($principal -notin $allowed -or $actual -contains $principal){throw ('ACL_VERIFY_FAILED: unexpected or duplicate principal '+$principal)}",
      "      $actual += $principal",
      "    }",
      "    foreach($required in $allowed){if($actual -notcontains $required){throw ('ACL_VERIFY_FAILED: missing principal '+$required)}}",
      "    [Console]::Out.WriteLine((@{ok=$true;verified=$true;protected=$true;owner=$ownerValue;aceCount=$rules.Count;principals=$actual} | ConvertTo-Json -Compress))",
      "  } finally { [void][PurgeUltraAclNative]::LocalFree($readSddlPtr) }",
      "} finally { [void][PurgeUltraAclNative]::LocalFree($readSd) }",
    ].join(';')
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8', stdio: 'pipe', windowsHide: true, maxBuffer: 1024 * 1024,
    })
    const line = String(output || '').trim().split(/\r?\n/).filter(Boolean).at(-1) || ''
    const verified = JSON.parse(line)
    const expected = [sid, 'S-1-5-18', 'S-1-5-32-544'].sort()
    const actual = Array.isArray(verified.principals) ? verified.principals.slice().sort() : []
    if (verified.ok !== true || verified.verified !== true || verified.protected !== true || verified.owner !== sid || verified.aceCount !== 3 || JSON.stringify(actual) !== JSON.stringify(expected)) {
      return { ok: false, category: 'unsafe', reason: 'ACL 回读结果与预期主体不一致' }
    }
    ACL_HARDENED.add(fp)
    return { ok: true, verified: true, owner: sid, principals: actual }
  } catch (e) {
    const error = /** @type {NodeJS.ErrnoException & {stderr?: Buffer|string, stdout?: Buffer|string}} */ (e)
    const stderrValue = error && error.stderr
    const stdoutValue = error && error.stdout
    const stderr = Buffer.isBuffer(stderrValue) ? stderrValue.toString('utf8') : String(stderrValue || '')
    const stdout = Buffer.isBuffer(stdoutValue) ? stdoutValue.toString('utf8') : String(stdoutValue || '')
    const detail = [stderr, stdout, (error && error.message) || e].filter(Boolean).join(' | ').replace(/\s+/g, ' ').slice(0, 900)
    const category = /ACL_VERIFY_FAILED|ACL_SET_FAILED Win32Error=5|Access is denied|拒绝访问/i.test(detail) ? 'unsafe' : 'unavailable'
    return { ok: false, category, reason: detail || 'Windows ACL 操作失败（无详细错误输出）' }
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

/** @param {string} fp @returns {Buffer} */
function readExistingKey(fp) {
  const raw = fs.readFileSync(fp, 'utf8').trim()
  if (!/^[0-9a-f]{64}$/i.test(raw)) throw new Error('密钥文件格式不正确（应为 64 位十六进制）')
  return Buffer.from(raw, 'hex')
}

/** @param {string} fp */
function reviewCachedKeyPermissions(fp) {
  if (process.platform === 'win32') return
  const before = fs.statSync(fp).mode & 0o777
  if (before !== 0o600) fs.chmodSync(fp, 0o600)
  const after = fs.statSync(fp).mode & 0o777
  if (after !== 0o600) throw new Error(`POSIX 密钥权限为 ${after.toString(8)}，要求 600`)
}

/** @param {string} fp @param {Buffer} key */
function hardenKeyPermissions(fp, key) {
  if (process.platform === 'win32') {
    const acl = hardenKeyFile(fp)
    if (!acl.ok) throw new Error(`Windows 密钥 ACL ${acl.category === 'unsafe' ? '权限不符合安全要求' : '操作环境不可用'}，密钥保持禁用：${acl.reason || '未知原因'}`)
  } else {
    reviewCachedKeyPermissions(fp)
  }
  cachedKey = key
  cachedPath = fp
}

/** @param {string} dir */
function cleanupStaleKeyTemp(dir) {
  let entries
  try { entries = fs.readdirSync(dir) } catch { return }
  for (const name of entries) {
    if (!name.startsWith('.credential.key.tmp-')) continue
    const fp = path.join(dir, name)
    try {
      const st = fs.statSync(fp)
      if (Date.now() - st.mtimeMs > 5 * 60 * 1000) fs.rmSync(fp, { force: true })
    } catch { /* 并发清理/已删除不影响主流程 */ }
  }
}

/**
 * 先把完整密钥写入同目录临时文件并 fsync，再用硬链接以 O_EXCL 语义发布到最终路径。
 * 最终路径要么不存在、要么已经是完整密钥；不会出现“最终文件已创建但内容半截”的状态。
 */
/** @param {string} fp @param {Buffer} key @returns {Buffer} */
function publishKeyAtomic(fp, key) {
  const dir = path.dirname(fp)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.credential.key.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`)
  let fd = -1
  try {
    fd = fs.openSync(tmp, 'wx', 0o600)
    fs.writeSync(fd, key.toString('hex') + '\n')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = -1
    if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600)

    try {
      fs.linkSync(tmp, fp)
    } catch (e) {
      const error = /** @type {NodeJS.ErrnoException} */ (e)
      if (error && error.code === 'EEXIST') {
        const existing = readExistingKey(fp)
        hardenKeyPermissions(fp, existing)
        return /** @type {Buffer} */ (cachedKey)
      }
      throw e
    }
    hardenKeyPermissions(fp, key)
    return /** @type {Buffer} */ (cachedKey)
  } finally {
    if (fd >= 0) { try { fs.closeSync(fd) } catch { /* 句柄清理失败不覆盖已有错误 */ } }
    try { fs.rmSync(tmp, { force: true }) } catch { /* 临时名清理失败不覆盖已有错误 */ }
  }
}

/** 读密钥；不存在就独占生成（0600）。读不了或格式不对时抛错，绝不静默降级成明文。
 * @returns {Buffer}
 */
export function loadKey() {
  const fp = keyFilePath()
  if (cachedKey && cachedPath === fp) {
    reviewCachedKeyPermissions(fp)
    return cachedKey
  }
  try {
    if (fs.existsSync(fp)) {
      const key = readExistingKey(fp)
      hardenKeyPermissions(fp, key)
      return /** @type {Buffer} */ (cachedKey)
    }

    cleanupStaleKeyTemp(path.dirname(fp))
    const key = crypto.randomBytes(32)
    return publishKeyAtomic(fp, key)
  } catch (e) {
    /** @type {{message?: unknown}} */
    const error = /** @type {{message?: unknown}} */ (e)
    throw new Error(`凭据密钥不可用（${fp}）：${error && error.message ? error.message : e}`)
  }
}

/** 测试用：清掉进程内缓存的密钥。 */
export function resetKeyCache() {
  cachedKey = null
  cachedPath = ''
}

const BASE64_FIELD_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const IV_LENGTH = 12
const TAG_LENGTH = 16

/** @param {unknown} value @returns {Buffer|null} */
function decodeBase64Field(value) {
  if (typeof value !== 'string' || !value || value.length > 4096) return null
  if (!BASE64_FIELD_RE.test(value)) return null
  const buf = Buffer.from(value, 'base64')
  if (!buf.length || buf.toString('base64') !== value) return null
  return buf
}

/** @param {Record<string, unknown>} fields @returns {CipherFields|null} */
function decodeCipherFields(fields) {
  const iv = decodeBase64Field(fields && fields.iv)
  const tag = decodeBase64Field(fields && fields.tag)
  const ct = decodeBase64Field(fields && fields.ct)
  if (!iv || !tag || !ct) return null
  if (iv.length !== IV_LENGTH || tag.length !== TAG_LENGTH) return null
  return { iv, tag, ct }
}

/** @param {unknown} blob @returns {CipherFields|null} */
function decodeNewEnvelope(blob) {
  if (typeof blob !== 'string' || !blob.startsWith(NEW_PREFIX)) return null
  try {
    const envelope = JSON.parse(blob.slice(NEW_PREFIX.length))
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return null
    if (envelope.v !== 1) return null
    return decodeCipherFields(envelope)
  } catch {
    return null
  }
}

/** @param {unknown} blob @returns {CipherFields|null} */
function decodeOldEnvelope(blob) {
  if (typeof blob !== 'string' || !blob.startsWith(OLD_PREFIX)) return null
  const parts = blob.slice(OLD_PREFIX.length).split(':')
  if (parts.length !== 3 || parts.some((p) => !p)) return null
  return decodeCipherFields({ iv: parts[0], tag: parts[1], ct: parts[2] })
}

/** @param {unknown} value @returns {boolean} */
export function isEncrypted(value) {
  return decodeNewEnvelope(value) !== null || decodeOldEnvelope(value) !== null
}

/** 明文 → 结构化新密文；旧 `v1:iv:tag:cipher` 仍只读兼容。空值返回 null。 */
/** @param {unknown} plain @returns {string|null} */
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
  return NEW_PREFIX + JSON.stringify({
    v: 1,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
  })
}

/** @param {CipherFields} envelope @returns {string} */
function decryptEnvelope(envelope) {
  const decipher = crypto.createDecipheriv(ENC, loadKey(), envelope.iv)
  decipher.setAuthTag(envelope.tag)
  return Buffer.concat([decipher.update(envelope.ct), decipher.final()]).toString('utf8')
}

/**
 * 密文 → 明文；不是密文就原样返回；解密失败返回 null（由调用方标记为不可读）。
 * 旧 `v1:` 前缀没有独立类型标识，不能只凭“三段冒号”就把用户真实口令判成密文：
 * 直接按值解密时只有通过严格 iv/tag/密文形状校验的旧信封才会尝试解密；数据库里放在
 * `secret_enc` 列的存量值则由 decryptRow 传 `assumeCiphertext`，损坏的旧密文仍报不可读。
 */
/** @param {unknown} blob @param {{assumeCiphertext?: boolean}} [options] @returns {string|null} */
export function decryptSecret(blob, options = {}) {
  if (blob === null || blob === undefined) return null
  const envelope = decodeNewEnvelope(blob) || decodeOldEnvelope(blob)
  if (!envelope) {
    if (typeof blob !== 'string') return String(blob)
    if (blob.startsWith(NEW_PREFIX)) return null
    if (options.assumeCiphertext === true && blob.startsWith(OLD_PREFIX)) return null
    return blob
  }
  try {
    return decryptEnvelope(envelope)
  } catch {
    return null
  }
}

/**
 * 把一行凭据还原成"明文视图"：有 secret_enc 就解密覆盖 secret_value。
 * 解密失败时把 secret_value 置空并打上 secret_error，让面板显示"不可读"而不是空白或乱码。
 */
/** @param {unknown} row @returns {unknown} */
export function decryptRow(row) {
  if (!row || typeof row !== 'object') return row
  const credentialRow = /** @type {Record<string, unknown>} */ (row)
  if (credentialRow.secret_enc) {
    const plain = decryptSecret(credentialRow.secret_enc, { assumeCiphertext: true })
    if (plain === null) {
      credentialRow.secret_value = ''
      credentialRow.secret_error = '凭据解密失败：密钥不匹配或密文损坏'
    } else {
      credentialRow.secret_value = plain
      delete credentialRow.secret_error
    }
  }
  return row
}
