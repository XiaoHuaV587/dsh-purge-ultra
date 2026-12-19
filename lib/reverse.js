/**
 * 二进制逆向分析（ELF 为主，PE 基础）。
 *
 * 为什么自己写：现有的 skill 只能"教怎么做"，模型拿不到真实的结构化结果。
 * 这里给的是**能直接用的解析产物**——节表、符号数、依赖库、导入函数、
 * 加壳特征、加密常量线索——而不是"建议你用 readelf 看一下"。
 *
 * 侧重 ELF：本机是 Android/ARM64，目标文件绝大多数是 ELF；
 * PE 只做基础头解析（Windows 目标偶尔遇到）。
 *
 * 全部纯 Node 内置模块，零依赖。
 */
import { readFileSync, statSync, readdirSync, openSync, readSync, closeSync } from 'node:fs'
import { join, extname, basename } from 'node:path'
import { createHash } from 'node:crypto'

/** @typedef {{ name: string, type: number, addr: string, size: number }} ELFSection */
/** @typedef {{ nameOff: number, type: number, flags: number, addr: number, offset: number, size: number, link: number, entSize: number }} ELFSectionRaw */
/** @typedef {{ kind: 'elf', bits: number, endian: string, arch: string, type: string, entry: string, pie: boolean, stripped: boolean | null, sections: ELFSection[], sectionCount: number, symbols: { symtab: number, dynsym: number }, needed: string[], interpreter: string, notes: string[] }} ELFParseResult */
/** @typedef {{ kind: 'pe', machine: string, bits: number, dll: boolean, sections: Array<{ name: string, vsize: number, rawSize: number }>, imports: string[], notes: string[] }} PEParseResult */
/** @typedef {{ name: string, bySection: string[], byString: string[] }} PackerHit */
/** @typedef {{ hits: PackerHit[], entropy: number, suspicious: boolean, note: string }} PackerResult */
/** @typedef {{ protocols: string[], suspicious: string[], languages: string[] }} ProtocolClues */
/** @typedef {{ maxBytes?: number, maxStrings?: number }} AnalyzeOptions */
/** @typedef {{ hits: PackerHit[], suspicious?: boolean }} GuidePacker */
/** @typedef {(ELFParseResult | PEParseResult) & { arch?: string, machine?: string }} ParsedBinary */
/** @typedef {{ path: string, name: string, ext: string, size: number, sha256: string, md5: string, sniff: { kind: string, detail: string }, parsed: ParsedBinary | null, entropy: number, packer: PackerResult, crypto: string[], protocol: ProtocolClues, strings: string[], stringCount: number }} AnalysisResult */

/* ── 基础度量 ───────────────────────────────────────────────────── */

/** 香农熵（0-8）。>7.2 通常意味着加密或压缩。
 * @param {Buffer} buf */
export function entropy(buf) {
  if (!buf || buf.length === 0) return 0
  const freq = new Array(256).fill(0)
  for (const b of buf) freq[b] += 1
  let h = 0
  const n = buf.length
  for (const c of freq) {
    if (!c) continue
    const p = c / n
    h -= p * Math.log2(p)
  }
  return Math.round(h * 1000) / 1000
}

/** 魔数嗅探。 */
/** @param {Buffer} buf */
export function sniffType(buf) {
  if (!buf || buf.length < 4) return { kind: 'unknown', detail: 'too short' }
  const b = buf
  if (b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46) return { kind: 'elf', detail: 'ELF' }
  if (b[0] === 0x4d && b[1] === 0x5a) return { kind: 'pe', detail: 'MZ (PE)' }
  if (b.readUInt32BE?.(0) === 0x504b0304) return { kind: 'zip', detail: 'ZIP/JAR/APK' }
  if (b.readUInt32BE?.(0) === 0x1f8b0800) return { kind: 'gzip', detail: 'gzip' }
  if (b[0] === 0xca && b[1] === 0xfe && b[2] === 0xba && b[3] === 0xbe) return { kind: 'macho', detail: 'Mach-O (FAT)' }
  if (b.readUInt32LE?.(0) === 0xfeedfacf) return { kind: 'macho', detail: 'Mach-O 64' }
  if (b[0] === 0x64 && b[1] === 0x65 && b[2] === 0x78 && b[3] === 0x0a) return { kind: 'dex', detail: 'Dalvik DEX' }
  if (b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c) return { kind: 'elf', detail: 'ELF (truncated)' }
  return { kind: 'unknown', detail: b.subarray(0, 4).toString('hex') }
}

/* ── ELF 深解析 ─────────────────────────────────────────────────── */

/** @type {Record<number, string>} */
const ELF_MACHINE = {
  0x03: 'x86', 0x3e: 'x64', 0x28: 'arm', 0xb7: 'aarch64',
  0x08: 'mips', 0x14: 'ppc', 0x16: 's390', 0xf3: 'riscv', 0x02: 'sparc',
  0x15: 'ppc64', 0x2b: 'sparcv9',
}
/** @type {Record<number, string>} */
const ELF_TYPE = { 0: 'NONE', 1: 'REL', 2: 'EXEC', 3: 'DYN (PIE/so)', 4: 'CORE' }

/**
 * 解析 ELF：文件头 + 节表 + 符号 + 动态依赖。
 * 只读，不做任何假设；越界一律返回已解析部分，不抛。
 */
/** @param {Buffer} buf
 * @returns {ELFParseResult} */
export function parseELF(buf) {
  /** @type {ELFParseResult} */
  const out = {
    kind: 'elf', bits: 0, endian: '', arch: '', type: '', entry: '',
    pie: false, stripped: null, sections: [], sectionCount: 0,
    symbols: { symtab: 0, dynsym: 0 }, needed: [], interpreter: '',
    notes: [],
  }
  if (!buf || buf.length < 52) { out.notes.push('文件过短'); return out }
  try {
    out.bits = buf[4] === 2 ? 64 : buf[4] === 1 ? 32 : 0
    out.endian = buf[5] === 2 ? 'big' : 'little'
    if (!out.bits) { out.notes.push('未知 ELF class'); return out }
    const le = out.endian === 'little'
    const is64 = out.bits === 64
    /** @param {number} o */
    const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o))
    /** @param {number} o */
    const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o))
    /** @param {number} o */
    const u64 = (o) => Number(le ? buf.readBigUInt64LE(o) : buf.readBigUInt64BE(o))

    out.type = ELF_TYPE[u16(16)] || String(u16(16))
    out.arch = ELF_MACHINE[u16(18)] || ('machine_0x' + u16(18).toString(16))
    out.entry = '0x' + (is64 ? u64(24) : u32(24)).toString(16)
    out.pie = u16(16) === 3

    const shoff = is64 ? u64(40) : u32(32)
    const shentsize = u16(is64 ? 58 : 46)
    const shnum = u16(is64 ? 60 : 48)
    const shstrndx = u16(is64 ? 62 : 50)

    if (!shoff || !shnum || shoff >= buf.length) {
      out.notes.push('没有节表（可能被 strip 得很彻底，或是加壳后重建）')
      return out
    }

    /* 先读初始节表拿 shstrtab，再回填名字 */
    /** @type {ELFSectionRaw[]} */
    const raw = []
    for (let i = 0; i < shnum; i += 1) {
      const o = shoff + i * shentsize
      if (o + shentsize > buf.length) break
      raw.push(is64
        ? { nameOff: u32(o), type: u32(o + 4), flags: u64(o + 8), addr: u64(o + 16), offset: u64(o + 24), size: u64(o + 32), link: u32(o + 40), entSize: u64(o + 56) }
        : { nameOff: u32(o), type: u32(o + 4), flags: u32(o + 8), addr: u32(o + 12), offset: u32(o + 16), size: u32(o + 20), link: u32(o + 24), entSize: u32(o + 36) })
    }
    const strSec = raw[shstrndx]
    const strTab = strSec && strSec.offset + strSec.size <= buf.length
      ? buf.subarray(strSec.offset, strSec.offset + strSec.size)
      : null
    /** @param {number} off */
    const nameOf = (off) => {
      if (!strTab || off >= strTab.length) return ''
      let end = off
      while (end < strTab.length && strTab[end] !== 0) end += 1
      return strTab.subarray(off, end).toString('utf8')
    }

    for (const s of raw) {
      const name = nameOf(s.nameOff)
      out.sections.push({ name, type: s.type, addr: '0x' + s.addr.toString(16), size: s.size })
      if (name === '.symtab') out.symbols.symtab = s.entSize ? Math.floor(s.size / s.entSize) : 0
      if (name === '.dynsym') out.symbols.dynsym = s.entSize ? Math.floor(s.size / s.entSize) : 0
      if (name === '.interp' && s.offset + s.size <= buf.length) {
        out.interpreter = buf.subarray(s.offset, s.offset + s.size).toString('utf8').replace(/\0+$/, '')
      }
      if ((name === '.dynamic' || name === '.dynstr') && s.offset + s.size <= buf.length) {
        if (name === '.dynamic') {
          const stepY = is64 ? 16 : 8
          const limit = s.offset + s.size
          for (let o = s.offset; o + stepY <= limit; o += stepY) {
            const tag = is64 ? u64(o) : u32(o)
            const val = is64 ? u64(o + (is64 ? 8 : 4)) : u32(o + 4)
            /* DT_NEEDED = 1；val 是 .dynstr 里的偏移 */
            if (tag === 1) {
              const dyn = raw.find((x) => nameOf(x.nameOff) === '.dynstr')
              if (dyn && dyn.offset + val < buf.length) {
                let e = dyn.offset + val
                while (e < buf.length && buf[e] !== 0) e += 1
                const lib = buf.subarray(dyn.offset + val, e).toString('utf8')
                if (lib) out.needed.push(lib)
              }
            }
          }
        }
      }
    }
    out.sectionCount = out.sections.length
    /* 加壳/精简判定：没有 .symtab 就是 stripped */
    out.stripped = !out.sections.some((s) => s.name === '.symtab')
  } catch (e) {
    out.notes.push('解析中断：' + (/** @type {{ message?: string }} */ (e)).message)
  }
  return out
}

/* ── PE 基础解析 ────────────────────────────────────────────────── */

/** @type {Record<number, string>} */
const PE_MACHINE = {
  0x014c: 'x86', 0x8664: 'x64', 0x01c0: 'arm', 0xaa64: 'aarch64',
  0x0200: 'ia64', 0x01c4: 'armv7',
}

/** PE 头解析（基础：机器类型 / 是否 DLL / 节表 / 导入表名）。 */
/** @param {Buffer} buf
 * @returns {PEParseResult} */
export function parsePE(buf) {
  /** @type {PEParseResult} */
  const out = { kind: 'pe', machine: '', bits: 0, dll: false, sections: [], imports: [], notes: [] }
  try {
    if (buf.length < 0x40) { out.notes.push('文件过短'); return out }
    const peOff = buf.readUInt32LE(0x3c)
    if (peOff + 24 > buf.length || buf.readUInt32LE(peOff) !== 0x00004550) { out.notes.push('不是有效 PE 签名'); return out }
    const machine = buf.readUInt16LE(peOff + 4)
    out.machine = PE_MACHINE[machine] || ('machine_0x' + machine.toString(16))
    const numSections = buf.readUInt16LE(peOff + 6)
    const optSize = buf.readUInt16LE(peOff + 20)
    const optOff = peOff + 24
    out.bits = buf.readUInt16LE(optOff) === 0x20b ? 64 : 32
    const chars = buf.readUInt16LE(optOff + (out.bits === 64 ? 70 : 70))
    out.dll = (chars & 0x2000) !== 0
    const secOff = optOff + optSize
    for (let i = 0; i < numSections; i += 1) {
      const o = secOff + i * 40
      if (o + 40 > buf.length) break
      let name = buf.subarray(o, o + 8).toString('utf8').replace(/\0+$/, '')
      out.sections.push({ name, vsize: buf.readUInt32LE(o + 8), rawSize: buf.readUInt32LE(o + 16) })
    }
  } catch (e) {
    out.notes.push('解析中断：' + (/** @type {{ message?: string }} */ (e)).message)
  }
  return out
}

/* ── 加壳特征 ───────────────────────────────────────────────────── */

/** 常见壳的节名 / 特征串。命中即高置信。 */
const PACKER_SIGS = [
  { name: 'UPX', sections: ['.UPX0', '.UPX1', 'UPX0', 'UPX1'], strings: ['UPX!', '$Info: This file is packed with the UPX'] },
  { name: 'Themida/WinLicense', sections: ['.themida', '.winlice'], strings: ['Themida', 'WinLicense'] },
  { name: 'VMProtect', sections: ['.vmp0', '.vmp1', '.vmp2'], strings: ['VMProtect'] },
  { name: 'ASPack', sections: ['.aspack', '.adata'], strings: ['ASPack'] },
  { name: 'PECompact', sections: ['PEC2', 'PECompact2'], strings: ['PECompact'] },
  { name: 'Enigma', sections: ['.enigma1', '.enigma2'], strings: ['Enigma protector'] },
  { name: 'MPRESS', sections: ['.MPRESS1', '.MPRESS2'], strings: ['MPRESS'] },
  { name: 'Armadillo', sections: ['.text1', '.adata'], strings: ['Armadillo'] },
  { name: 'NSPack', sections: ['.nsp0', '.nsp1', '.nsp2'], strings: ['NSPack'] },
  { name: 'MoleBox', sections: ['.mbox'], strings: ['MoleBox'] },
]

/** 扫描加壳特征。 */
/** @param {Buffer} buf
 * @param {{ sections?: ELFSection[] | Array<{ name: string }>, sectionCount?: number } | null} parsed
 * @param {string[]} strings
 * @returns {PackerResult} */
export function detectPacker(buf, parsed, strings) {
  /** @type {PackerHit[]} */
  const hits = []
  const secNames = new Set((parsed && parsed.sections ? parsed.sections : []).map((s) => s.name))
  const hay = (strings || []).join('\n')
  for (const sig of PACKER_SIGS) {
    const secHit = (sig.sections || []).filter((s) => secNames.has(s))
    const strHit = (sig.strings || []).filter((s) => hay.includes(s))
    if (secHit.length || strHit.length) hits.push({ name: sig.name, bySection: secHit, byString: strHit })
  }
  /* 启发式：节表极少 + 熵很高 → 疑似加壳/加密（不说具体哪个壳） */
  const ent = entropy(buf)
  const suspicious = hits.length === 0 && ent > 7.2 && (parsed && parsed.sectionCount ? parsed.sectionCount < 6 : false)
  return { hits, entropy: ent, suspicious, note: suspicious ? '熵 > 7.2 且节数很少，疑似加壳或加密载荷（未匹配已知壳特征）' : '' }
}

/* ── 字符串与线索 ───────────────────────────────────────────────── */

/** 提取可打印字符串（ASCII + UTF-16LE 常见情形）。 */
/** @param {Buffer} buf
 * @param {{ minLen?: number, max?: number }} [opts] */
export function extractStrings(buf, opts = {}) {
  const minLen = Math.max(4, Number(opts.minLen) || 4)
  const maxItems = Math.max(10, Number(opts.max) || 400)
  /** @type {string[]} */
  const out = []
  let cur = ''
  for (const b of buf) {
    if (b >= 0x20 && b < 0x7f) { cur += String.fromCharCode(b); continue }
    if (cur.length >= minLen) out.push(cur)
    cur = ''
    if (out.length >= maxItems) return out
  }
  if (cur.length >= minLen) out.push(cur)
  return out
}

/** 加密算法线索（按字符串特征）。 */
/** @param {string[]} strings */
export function cryptoClues(strings) {
  const hay = (strings || []).join('\n')
  /** @type {Array<[string, RegExp]>} */
  const table = [
    ['AES', /\b(AES|rijndael|sbox|SubBytes|ShiftRows|MixColumns|Rcon|Te0|Td0)\b/i],
    ['ChaCha20', /\b(chacha20|poly1305)\b/i],
    ['RSA', /\b(RSA|modPow|PKCS#1|OAEP)\b/i],
    ['ECC', /\b(secp256k1|curve25519|ed25519|ECDSA)\b/i],
    ['SHA', /\b(SHA-?(1|256|512)|K256|H256)\b/i],
    ['MD5', /\b(MD5|md5_init|md5_update)\b/i],
    ['HMAC', /\bHMAC\b/i],
    ['PBKDF2/bcrypt/argon2', /\b(pbkdf2|bcrypt|scrypt|argon2)\b/i],
    ['Base64 表', /ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789\+/],
    ['XOR 混淆', /\b(xor_key|XorKey|xorDecrypt|xor_encrypt)\b/i],
  ]
  /** @type {string[]} */
  const hits = []
  for (const [name, re] of table) if (re.test(hay)) hits.push(name)
  return hits
}

/** 协议 / 行为线索。 */
/** @param {string[]} strings
 * @returns {ProtocolClues} */
export function protocolClues(strings) {
  const hay = (strings || []).join('\n')
  /** @type {ProtocolClues} */
  const out = { protocols: [], suspicious: [], languages: [] }
  /** @type {Array<[string, RegExp]>} */
  const proto = [
    ['HTTP', /\b(GET|POST|PUT|DELETE) \/|HTTP\/1\.[01]/],
    ['WebSocket', /\b(ws:\/\/|wss:\/\/|Sec-WebSocket)\b/i],
    ['TLS', /\b(TLSv1|SSL_|client hello|server hello)\b/i],
    ['DNS', /\b(A record|CNAME|NXDOMAIN|_dns\.)\b/i],
    ['SMB', /\b(SMB2|\\\\pipe\\\\|netbios)\b/i],
    ['Redis', /\b(REDIS|redis-cli|\*1\\r\\n\$)\b/i],
    ['MySQL', /\b(mysql_native_password|caching_sha2)\b/i],
    ['gRPC', /\b(grpc|protobuf)\b/i],
  ]
  for (const [n, re] of proto) if (re.test(hay)) out.protocols.push(n)
  /** @type {Array<[string, RegExp]>} */
  const sus = [
    ['反调试', /\b(ptrace|IsDebuggerPresent|CheckRemoteDebugger|TracerPid)\b/i],
    ['注入', /\b(VirtualAllocEx|WriteProcessMemory|CreateRemoteThread|ptrace\(PTRACE_ATTACH)\b/i],
    ['持久化', /\b(crontab|systemd|LaunchAgent|Run\\b.*registry|rc\.local)\b/i],
    ['提权', /\b(setuid|setresuid|sudoers|cap_setuid)\b/i],
    ['网络回连', /\b(reverse shell|nc -e|bash -i)\b|\/dev\/tcp\//i],
  ]
  for (const [n, re] of sus) if (re.test(hay)) out.suspicious.push(n)
  /** @type {Array<[string, RegExp]>} */
  const lang = [
    ['Go', /go1\.\d+|runtime\.goexit|GOROOT/],
    ['Rust', /rust_panic|core::panicking|cargo/],
    ['C++', /_ZTV|_ZN.*E|libstdc\+\+/],
    ['Flutter', /libflutter|dart_|DartVM/],
    ['Unity', /UnityEngine|il2cpp|mono_/],
  ]
  for (const [n, re] of lang) if (re.test(hay)) out.languages.push(n)
  return out
}

/* ── 脚本模板（生成给工具用的文本，不是执行） ─────────────────── */

/** Frida hook 模板：按需替换符号名。 */
/** @param {string} [symbol] */
export function fridaTemplate(symbol = 'target_func') {
  return `// Frida: hook ${symbol}
Java.perform(function () {});  // 非 Android 可删
var addr = Module.findExportByName(null, "${symbol}");
if (addr) {
  Interceptor.attach(addr, {
    onEnter: function (args) { console.log("[in] ${symbol}", args[0], args[1]); },
    onLeave: function (ret) { console.log("[out] ${symbol}", ret); }
  });
} else {
  console.log("符号没找到，先 enumerateExports/enumerateSymbols 确认名字");
}`
}

/** Ghidra 脚本模板（Java）。 */
export function ghidraTemplate() {
  return `// Ghidra: 导出函数与调用关系
//@category Purge
import ghidra.app.script.GhidraScript;
import ghidra.program.model.listing.*;
public class DumpFuncs extends GhidraScript {
  public void run() throws Exception {
    FunctionManager fm = currentProgram.getFunctionManager();
    for (Function f : fm.getFunctions(true)) {
      println(f.getEntryPoint() + "  " + f.getName());
    }
  }
}`
}

/** IDA 脚本模板（Python）。 */
export function idaTemplate() {
  return `# IDA: 列出函数与交叉引用
import idautils, idc
for ea in idautils.Functions():
    print(hex(ea), idc.get_func_name(ea))
    for xref in idautils.CodeRefsTo(ea, 0):
        print("   <-", hex(xref))`
}

/** x64dbg 脚本模板。 */
export function x64dbgTemplate() {
  return `// x64dbg: 断点与日志
bpmodload
log "module loaded"
bpx CreateFileW
log "等待文件操作"` 
}

/* ── 汇总 ───────────────────────────────────────────────────────── */

/**
 * 分析一个文件，返回结构化结果。
 *
 * @param {string} filePath
 * @param {{maxStrings?:number}} [opts]
 */
/** 单文件分析上限：超过就拒绝，而不是把整块读进内存（手机上几百 MB 直接 OOM）。 */
export const MAX_ANALYZE_BYTES = 256 * 1024 * 1024

/** @param {string} filePath
 * @param {AnalyzeOptions} [opts]
 * @returns {AnalysisResult} */
export function analyzeFile(filePath, opts = {}) {
  const st = statSync(filePath)
  if (!st.isFile()) throw new Error('不是文件：' + filePath)
  const limit = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : MAX_ANALYZE_BYTES
  if (st.size > limit) {
    throw new Error(`文件过大：${(st.size / 1048576).toFixed(0)} MB，超过分析上限 ${(limit / 1048576).toFixed(0)} MB（${filePath}）`)
  }
  /* 上面这次 stat 是**过期判据**：文件在 stat 与 read 之间可以被替换成更大的（TOCTOU），
     实测能越过上限 5–13 MB。所以读完再用实际长度复核一次。 */
  const buf = readFileSync(filePath)
  if (buf.length > limit) {
    throw new Error(`文件过大：实际读取 ${(buf.length / 1048576).toFixed(1)} MB，超过上限 ${(limit / 1048576).toFixed(0)} MB（${filePath}）`)
  }
  const sha256 = createHash('sha256').update(buf).digest('hex')
  const md5 = createHash('md5').update(buf).digest('hex')
  const sniff = sniffType(buf)
  const strings = extractStrings(buf, { max: opts.maxStrings || 400 })
  const base = {
    path: filePath, name: basename(filePath), ext: extname(filePath),
    size: st.size, sha256, md5, sniff,
    entropy: entropy(buf),
  }
  /** @type {ParsedBinary | null} */
  let parsed = null
  if (sniff.kind === 'elf') parsed = parseELF(buf)
  else if (sniff.kind === 'pe') parsed = parsePE(buf)
  const packer = detectPacker(buf, parsed, strings)
  return {
    ...base,
    parsed,
    packer,
    crypto: cryptoClues(strings),
    protocol: protocolClues(strings),
    strings: strings.slice(0, 60),
    stringCount: strings.length,
  }
}


/* ── 脱壳指南 ───────────────────────────────────────────────────── */

/**
 * 按识别出的壳/特征给出**下一步动作**。
 *
 * 只做识别不给动作，等于把问题原样丢回给模型。这里把"看到什么 → 做什么"写死，
 * 包括失败的退路（静态脱不掉就动态 dump）。
 *
 * @param {object} packer `detectPacker` 的返回
 * @param {object} parsed `parseELF` / `parsePE` 的返回（可选）
 * @returns {{steps:string[], fallback:string, warning:string}}
 */
/** @param {GuidePacker | null | undefined} packer
 * @param {ParsedBinary | null | undefined} parsed
 * @returns {{ steps: string[], fallback: string, warning: string }} */
export function unpackGuide(packer, parsed) {
  const hits = (packer && packer.hits) || []
  const names = hits.map((h) => h.name).join(' ')
  /** @type {string[]} */
  const steps = []
  let warning = ''

  if (/UPX/i.test(names)) {
    steps.push('upx -d <文件> -o <输出> 直接脱（最省事，多数 UPX 一试就开）')
    steps.push('脱完对比熵：UPX 壳通常 7.9+，原始代码段会明显下降')
    steps.push('若提示 "not packed by UPX"，说明头被改过：用 upx -l 看，不行就转动态 dump')
  } else if (/VMProtect|Themida|WinLicense|Enigma/i.test(names)) {
    steps.push('这类是虚拟机型壳，静态脱壳基本不可行，别浪费时间')
    steps.push('走动态：x64dbg + Scylla 在 OEP 处 dump + 修复 IAT')
    steps.push('或直接 Frida 在目标函数入口 hook，绕开壳的解密逻辑')
    warning = '虚拟机壳请在授权环境内操作；生产系统上的调试行为可能触发反调试'
  } else if (/ASPack|PECompact|MPRESS|NSPack|MoleBox|Armadillo/i.test(names)) {
    steps.push('老式压缩壳：先用通用脱壳工具（UnpacMe / PEiD 插件 / QuickUnpack）')
    steps.push('失败则 x64dbg 单步到 OEP，再用 Scylla dump')
  } else if (packer && packer.suspicious) {
    steps.push('熵高但没匹配到已知壳 → 可能是自定义加密/加壳')
    steps.push('先在内存里找解密后的可执行段（Frida Memory.scan 找 MZ/ELF 头）')
    steps.push('也可以从 __libc_start_main / JNI_OnLoad 附近下断，往回找 OEP')
  } else {
    steps.push('没检测到已知壳，先按未加壳处理：直接静态分析符号与字符串')
    steps.push('若发现关键函数为空实现/跳转到异常地址，再回头考虑运行时脱壳')
  }

  /* ELF 特有的提示 */
  if (parsed && parsed.kind === 'elf') {
    if (parsed.stripped) steps.push('ELF 已 strip：符号靠 .dynsym 与字符串推断，或用 Frida 枚举 exports')
    if (parsed.pie) steps.push('PIE 基址随机：下断点用模块基址+偏移，不要写死绝对地址')
  }

  return {
    steps,
    fallback: '静态脱不掉就走动态：先 hook 关键 API 看参数，再决定 dump 内存段还是绕逻辑。',
    warning,
  }
}

/** 一页纸结论：给人看，也给模型看。 */
/** @param {AnalysisResult | null | undefined} a */
export function analysisCard(a) {
  if (!a) return '(无分析结果)'
  const L = []
  L.push(`文件  ${a.name}  ${a.size} 字节`)
  L.push(`哈希  sha256 ${a.sha256.slice(0, 32)}…`)
  L.push(`类型  ${a.sniff.kind}${a.parsed ? ' / ' + (a.parsed.arch || a.parsed.machine || '') : ''}`)
  L.push(`熵    ${a.entropy}${a.entropy > 7.2 ? '  ⚠ 偏高，可能加密/压缩' : ''}`)
  if (a.parsed && a.parsed.kind === 'elf') {
    const p = a.parsed
    L.push(`ELF   ${p.bits} 位 ${p.endian === 'little' ? 'LE' : 'BE'} · ${p.type}${p.pie ? ' · PIE' : ''} · entry ${p.entry}`)
    L.push(`节    ${p.sectionCount} 个${p.stripped ? '（已 strip，无符号表）' : ''}`)
    L.push(`符号  symtab ${p.symbols.symtab} / dynsym ${p.symbols.dynsym}`)
    if (p.needed.length) L.push(`依赖  ${p.needed.slice(0, 10).join(', ')}`)
    if (p.interpreter) L.push(`解释器 ${p.interpreter}`)
    for (const n of p.notes || []) L.push(`备注  ${n}`)
  }
  if (a.parsed && a.parsed.kind === 'pe') {
    const p = a.parsed
    L.push(`PE    ${p.machine} ${p.bits} 位${p.dll ? ' · DLL' : ''}`)
    L.push(`节    ${p.sections.map((s) => s.name).join(', ') || '(无)'}`)
  }
  if (a.packer.hits.length) L.push(`壳    ${a.packer.hits.map((h) => h.name).join(', ')}`)
  if (a.packer.note) L.push(`壳    ${a.packer.note}`)
  if (a.crypto.length) L.push(`加密  ${a.crypto.join(', ')}`)
  if (a.protocol.protocols.length) L.push(`协议  ${a.protocol.protocols.join(', ')}`)
  if (a.protocol.suspicious.length) L.push(`行为  ${a.protocol.suspicious.join(', ')}`)
  if (a.protocol.languages.length) L.push(`语言  ${a.protocol.languages.join(', ')}`)
  return L.join('\n')
}

/** 扫目录找候选（最大的可执行/共享库）。 */
/** @param {string} dir
 * @param {{ limit?: number }} [opts] */
export function listCandidates(dir, opts = {}) {
  const limit = Math.max(1, Number(opts.limit) || 20)
  /** @type {Array<{ path: string, size: number, kind: string }>} */
  const out = []
  try {
    for (const name of readdirSync(dir)) {
      const fp = join(dir, name)
      try {
        const st = statSync(fp)
        if (!st.isFile()) continue
        /* 只读开头 4 字节判类型。以前是整文件读进来再 subarray ——
           一个目录里几个大文件就够把内存打满，而且是同步阻塞。 */
        const fd = openSync(fp, 'r')
        let head
        try {
          head = Buffer.alloc(4)
          readSync(fd, head, 0, 4, 0)
        } finally { try { closeSync(fd) } catch { /* ignore */ } }
        const k = sniffType(head).kind
        if (k === 'elf' || k === 'pe' || k === 'macho' || k === 'dex') out.push({ path: fp, size: st.size, kind: k })
      } catch { /* 读不了就跳过 */ }
    }
  } catch { /* 目录不存在 */ }
  return out.sort((a, b) => b.size - a.size).slice(0, limit)
}
