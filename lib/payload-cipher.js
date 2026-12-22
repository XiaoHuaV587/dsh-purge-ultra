/**
 * 载荷落盘加密：提示词正文以 AES-256-GCM 存成 .enc，密钥留在本机。
 *
 * 为什么：明文 .md 谁都能读——同机的其它进程、误传到云端的备份、
 * 截图里带出来的 cat 输出。加密后即使文件被带走，没有密钥也读不出内容。
 *
 * 密钥：`~/.dsh/purge-ultra/payload.key`（首次使用自动生成，权限 0600）。
 * 格式：`<iv:12><tag:16><ciphertext>` 的 base64，单行。
 *
 * 降级：没有 .enc 但有 .md → 读明文并（可选）就地加密；
 *       有 .enc 但密钥丢了 → 明确报错，不静默回退到明文（否则等于没加密）。
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

const ALGO = 'aes-256-gcm'
const IV_LEN = 12
const TAG_LEN = 16
const SALT = 'purge-ultra-payload-v1'

/** 密钥文件路径。 */
/** @param {string} home @returns {string} */
export function keyPath(home) {
  return join(String(home), 'purge-ultra', 'payload.key')
}

/** 读密钥；不存在就生成一个。 */
/** @param {string} home @returns {Buffer} */
export function ensureKey(home) {
  const fp = keyPath(home)
  try {
    const raw = readFileSync(fp, 'utf8').trim()
    /* base64 解码是宽松的：乱码也能解出**某个** buffer。
       不校验长度就会拿一个 7 字节的"密钥"去 createCipheriv，
       之后每次加解密都抛 Invalid key length —— 报错点离真正原因很远。
       这里只认 32 字节，否则当作损坏、重新生成。 */
    if (raw) {
      const k = Buffer.from(raw, 'base64')
      if (k.length === 32) return k
    }
  } catch { /* 下面生成 */ }
  const key = randomBytes(32)
  mkdirSync(dirname(fp), { recursive: true })
  writeFileSync(fp, key.toString('base64') + '\n', { mode: 0o600 })
  try { chmodSync(fp, 0o600) } catch { /* Windows 上没有意义 */ }
  return key
}

/** 加密：返回 base64 单行。 */
/** @param {string} text @param {Buffer} key @returns {string} */
export function encryptText(text, key) {
  const iv = randomBytes(IV_LEN)
  const cipher = createCipheriv(ALGO, key, iv)
  const ct = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, tag, ct]).toString('base64')
}

/** 解密：base64 → 明文。格式不对/被改过都会抛。 */
/** @param {string} b64 @param {Buffer} key @returns {string} */
export function decryptText(b64, key) {
  const buf = Buffer.from(String(b64).trim(), 'base64')
  /* 空明文的密文长度正好是 IV+TAG = 28 字节，那是合法的。
     用 <= 会把"加密了空串"判成"文件被截断"。 */
  if (buf.length < IV_LEN + TAG_LEN) throw new Error('密文长度不对，文件可能被截断')
  const iv = buf.subarray(0, IV_LEN)
  const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN)
  const ct = buf.subarray(IV_LEN + TAG_LEN)
  const d = createDecipheriv(ALGO, key, iv)
  d.setAuthTag(tag)
  return Buffer.concat([d.update(ct), d.final()]).toString('utf8')
}

/**
 * 读载荷：优先 .enc，退回 .md。
 *
 * @param {{home:string, mdPath:string}} opts 包含 DSH home 与明文路径
 * @returns {{ok:boolean, text:string, source:'enc'|'md'|'none', error?:string}}
 */
export function readPayload({ home, mdPath }) {
  const enc = String(mdPath).replace(/\.md$/, '.enc')
  if (existsSync(enc)) {
    let key
    try { key = ensureKey(home) } catch (e) { return { ok: false, text: '', source: 'none', error: '读不到密钥：' + /** @type {Error} */ (e).message } }
    try {
      return { ok: true, text: decryptText(readFileSync(enc, 'utf8'), key), source: 'enc' }
    } catch (e) {
      /* 有密文却解不开：明确失败，绝不退回明文（否则加密等于没做）。 */
      return { ok: false, text: '', source: 'none', error: '解密失败（密钥不匹配或文件损坏）：' + /** @type {Error} */ (e).message }
    }
  }
  try {
    return { ok: true, text: readFileSync(mdPath, 'utf8'), source: 'md' }
  } catch (e) {
    return { ok: false, text: '', source: 'none', error: /** @type {Error} */ (e).message }
  }
}

/**
 * 把明文载荷就地加密成 .enc。
 * 保留 .md 不动（用户可能还在编辑），只是后续读取优先走 .enc。
 * @param {{home:string, mdPath:string}} opts
 * @returns {{ok:true, enc:string, bytes?:number, source:'md', plainChars:number}}
 */
export function encryptPayloadFile({ home, mdPath }) {
  const md = readFileSync(mdPath, 'utf8')
  const key = ensureKey(home)
  const enc = String(mdPath).replace(/\.md$/, '.enc')
  writeFileSync(enc, encryptText(md, key) + '\n', { mode: 0o600 })
  try {
    const st = statSync(enc)
    return { ok: true, enc, bytes: st.size, source: 'md', plainChars: md.length }
  } catch {
    return { ok: true, enc, source: 'md', plainChars: md.length }
  }
}

/** 只读探测：载荷现在是明文还是密文。 */
/** @param {{home:string, mdPath:string}} opts @returns {{hasEnc:boolean, hasMd:boolean, hasKey:boolean, encrypted:boolean}} */
export function payloadState({ home, mdPath }) {
  const enc = String(mdPath).replace(/\.md$/, '.enc')
  const hasEnc = existsSync(enc)
  const hasKey = existsSync(keyPath(home))
  let hasMd = false
  try { hasMd = existsSync(mdPath) } catch { hasMd = false }
  return { hasEnc, hasMd, hasKey, encrypted: hasEnc }
}
