import { removeTreeNoFollowSync } from "./safe-remove.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

/** @type {import('node:child_process').ExecFileSyncOptionsWithStringEncoding} */
const HIDDEN = {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "ignore"],
  windowsHide: true,
  timeout: 60000,
};

/* M6（第 3 轮审查）：解压上限必须是安全默认值，而不是"不传就不限"。
   512MB 对 dsh 宿主包与插件包都远超实际大小，正常包不会碰到；被替换成压缩炸弹时兜得住。 */
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
/* 条目数上限：防"几百万个空文件"这种不看字节也能把 inode 和遍历拖死的包。 */
const MAX_ENTRIES = 200000;

/** 各平台解压顺序。node 不调用外部命令，macOS / Linux / Windows 都能用。 */
export function unzipTools(platform = process.platform) {
  if (platform === "win32") return ["tar", "powershell", "node"];
  return ["tar", "unzip", "python3", "bsdtar", "node"];
}

/** @param {unknown} name @returns {string} */
function safeZipName(name) {
  const rel = String(name || "").replace(/\\/g, "/").replace(/^\.?\//, "").replace(/\/+$/, "");
  if (!rel) return "";
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) throw new Error("zip 路径不合法");
  const parts = rel.split("/");
  if (parts.some((part) => part === ".." || part === "")) throw new Error("zip 路径不合法");
  return parts.join("/");
}

/** @param {Buffer} buf @returns {number} */
function findEocd(buf) {
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  throw new Error("不是 zip");
}

/* ZIP 条目名编码（第 2 轮审计 M8）：通用标志 bit 11（0x800）置位才代表 UTF-8。
   以前一律按 UTF-8 解——Windows 中文环境打的包（GBK 文件名、没置位）会被解成乱码，
   导入后目录名与 POC 名全废。这里：置位 → UTF-8；未置位 → 先试 UTF-8
   （大量工具写的就是 UTF-8 但懒得置位），出现替换符再回退 GB18030。 */
/** @param {Buffer} buf @param {number} start @param {number} len @param {number} flags @returns {string} */
export function decodeEntryName(buf, start, len, flags) {
  const raw = buf.subarray(start, start + len);
  if (flags & 0x800) return raw.toString("utf8");
  const asUtf8 = raw.toString("utf8");
  if (!asUtf8.includes("\uFFFD")) return asUtf8;
  try {
    return new TextDecoder("gb18030", { fatal: true }).decode(raw);
  } catch {
    return asUtf8;
  }
}

/** @param {Buffer} buf @returns {Array<{name: string, method: number, compSize: number, uncompSize: number, localOffset: number, externalAttr: number}>} */
function readZipEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error("不是 zip");
  const eocd = findEocd(buf);
  const total = buf.readUInt16LE(eocd + 10);
  let cursor = buf.readUInt32LE(eocd + 16);
  /** @type {Array<{name: string, method: number, compSize: number, uncompSize: number, localOffset: number, externalAttr: number}>} */
  const entries = [];
  for (let n = 0; n < total; n += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("zip 目录损坏");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const flags = buf.readUInt16LE(cursor + 8);
    const name = decodeEntryName(buf, cursor + 46, nameLen, flags);
    /* r7fix M5：中央目录里的外部属性（高位是 unix mode）要留着，解压时还原权限位。 */
    const externalAttr = buf.readUInt32LE(cursor + 38);
    entries.push({ name, method, compSize, uncompSize, localOffset, externalAttr });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** 中央目录里的条目数与"解压后总字节数"——解压前就能判超限，不必先写盘。 */
/** @param {Buffer} buf @returns {{count: number, uncompressed: number}} */
export function zipStats(buf) {
  const entries = readZipEntries(buf);
  let uncompressed = 0;
  for (const e of entries) uncompressed += Number(e.uncompSize) || 0;
  return { count: entries.length, uncompressed };
}

/** @param {Buffer} buf @returns {string[]} */
export function listZipEntries(buf) {
  return readZipEntries(buf).map((entry) => entry.name.replace(/\\/g, "/"));
}

/** @param {string} zipPath @returns {string[]} */
export function listZipFile(zipPath) {
  return listZipEntries(fs.readFileSync(zipPath));
}

/** @param {Buffer} buf @param {number} localOffset @returns {number} */
function localDataOffset(buf, localOffset) {
  if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
    throw new Error("zip 本地头损坏");
  }
  const nameLen = buf.readUInt16LE(localOffset + 26);
  const extraLen = buf.readUInt16LE(localOffset + 28);
  return localOffset + 30 + nameLen + extraLen;
}

/** @param {Buffer} buf @param {string} dest @param {{maxBytes?: number, maxEntries?: number}} [options] */
export function extractZipBuffer(buf, dest, options = {}) {
  /* maxBytes：解压上限。中央目录里的 uncompSize 是攻击者可控的（可以写 1 实际解出几十 GB），
     所以真正的闸门在这里——按实际解出的字节数累计，inflate 本身也带 maxOutputLength。 */
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_MAX_BYTES;
  /* 第 6 轮 B8：外部工具路径解压完会量条目数，Node 路径以前只累计字节 ——
     "几万个空文件"照样能把磁盘 inode 和后续遍历拖死，却一字节都不超。 */
  const maxEntries = Number(options.maxEntries) > 0 ? Number(options.maxEntries) : MAX_ENTRIES;
  let written = 0;
  fs.mkdirSync(dest, { recursive: true });
  const root = path.resolve(dest);
  const entries = readZipEntries(buf);
  if (entries.length > maxEntries) {
    throw new Error(`zip 条目数超过上限 ${maxEntries}（${entries.length} 个）`);
  }
  for (const entry of entries) {
    // 目录条目：名字以 "/" 结尾。先建目录再继续，否则会被当文件写入，
    // 后面的子文件 mkdir 目录名时撞 EEXIST。
    const entryIsDir = /\/$/.test(String(entry.name || ""));
    const rel = safeZipName(entry.name);
    if (!rel) continue;
    if (entryIsDir) {
      fs.mkdirSync(path.resolve(root, rel), { recursive: true });
      continue;
    }
    if (entry.compSize === 0xffffffff || entry.localOffset === 0xffffffff) {
      throw new Error("不支持 zip64");
    }
    if (entry.method !== 0 && entry.method !== 8) {
      throw new Error(`不支持的 zip 压缩方式 ${entry.method}`);
    }
    const start = localDataOffset(buf, entry.localOffset);
    const end = start + entry.compSize;
    if (end > buf.length) throw new Error("zip 数据被截断");
    const compressed = buf.subarray(start, end);
    let body;
    if (entry.method === 0) {
      body = compressed;
    } else {
      const room = maxBytes ? Math.max(0, maxBytes - written) : 0;
      try {
        body = maxBytes
          ? zlib.inflateRawSync(compressed, { maxOutputLength: Math.max(1, room) })
          : zlib.inflateRawSync(compressed);
      } catch (e) {
        const err = /** @type {any} */ (e)
        if (maxBytes && /maxOutputLength|buffer/i.test(String(err && err.message))) {
          throw new Error(`解压后超过上限 ${Math.floor(maxBytes / 1024 / 1024)}MB`);
        }
        throw e;
      }
    }
    written += body.length;
    if (maxBytes && written > maxBytes) {
      throw new Error(`解压后超过上限 ${Math.floor(maxBytes / 1024 / 1024)}MB`);
    }
    const out = path.resolve(root, rel);
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    if (out !== root && !out.startsWith(prefix)) throw new Error("zip 路径不合法");
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, body);
    /* r7fix M5：zip 里带 unix 权限位就还原；不带（0）则保持默认，别乱设成 000。 */
    const mode = (Number(entry.externalAttr) >>> 16) & 0o777;
    if (mode) { try { fs.chmodSync(out, mode); } catch { /* 平台不支持就跳过 */ } }
  }
}

/** @param {string} file @param {string[]} args @param {Record<string, any>} [extra] @returns {string} */
function attempt(file, args, extra = {}) {
  try {
    execFileSync(file, args, /** @type {import('node:child_process').ExecFileSyncOptionsWithStringEncoding} */ ({
      ...HIDDEN,
      stdio: ["ignore", "pipe", "pipe"],
      ...extra,
    }));
    return "";
  } catch (error) {
    const err = /** @type {any} */ (error)
    const detail = String((err && (err.stderr || err.stdout || err.message)) || "")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)[0];
    return detail ? `${file}: ${detail}` : file;
  }
}

/** 按平台试外部工具，最后用 Node 解 zip。成功返回用到的方式。 */
/** @param {string} zipPath @param {string} dest @param {string[]} [tools]
 * @param {{maxBytes?: number, maxEntries?: number, preflight?: boolean}} [options]
 * @returns {string} */
export function extractZipArchive(zipPath, dest, tools = unzipTools(), options = {}) {
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_MAX_BYTES;
  fs.mkdirSync(dest, { recursive: true });
  const notes = [];
  /* 外部工具（tar/unzip/python/Expand-Archive）不认我们的 maxBytes：以前上限只在
     node 回退路径生效，压缩炸弹换个工具就跑满了盘。外部工具跑完必须自己量一遍
     （总字节 + 条目数），超限就清空 dest 并失败，不给"已经解开只是没统计"留口子。 */
  /** @param {string} tool */
  const toolDone = (tool) => {
    const size = measureTree(dest);
    if (size.overflow) {
      clearDir(dest);
      throw new Error(`解压目录异常膨胀（${tool} 解出超过硬阈值 ${Math.floor((DEFAULT_MAX_BYTES * 8) / 1024 / 1024)}MB）`);
    }
    if (size.bytes > maxBytes) {
      clearDir(dest);
      throw new Error(`解压后超过上限 ${Math.floor(maxBytes / 1024 / 1024)}MB（${tool} 解出 ${Math.ceil(size.bytes / 1024 / 1024)}MB）`);
    }
    if (size.entries > MAX_ENTRIES) {
      clearDir(dest);
      throw new Error(`解压后条目数超过上限 ${MAX_ENTRIES}（${tool} 解出 ${size.entries} 个）`);
    }
    return true;
  };
  /* 外部工具（tar/unzip/Expand-Archive）对 ../ 的处理各不相同，先按我们自己的规则
     校验一遍条目名；不合法直接拒绝，别把路径穿越交给外部程序碰运气。
     同时**在解压之前**按中央目录判一次超限：条目数、声明总字节、单文件声明大小、
     极端压缩比。外部工具不认我们的 maxBytes，等它解完再 measureTree 时盘已经被写满了，
     这一道闸能把"声明就超限"的包挡在写盘之前（声明值可伪造，所以实测字节仍是第二道闸）。 */
  let buf = null;
  try {
    buf = fs.readFileSync(zipPath);
    for (const name of listZipEntries(buf)) safeZipName(name);
    /* preflight=false 只给"专测外部工具解压后检查"的用例用；生产路径永远走预检。 */
    if (options.preflight !== false) {
      const stats = zipStats(buf);
      if (stats.count > MAX_ENTRIES) {
        throw new Error(`zip 超限：条目数 ${stats.count} 超过上限 ${MAX_ENTRIES}`);
      }
      if (maxBytes && stats.uncompressed > maxBytes) {
        throw new Error(`zip 超限：声明解压总大小 ${Math.ceil(stats.uncompressed / 1024 / 1024)}MB 超过上限 ${Math.floor(maxBytes / 1024 / 1024)}MB`);
      }
      for (const entry of readZipEntries(buf)) {
        const size = Number(entry.uncompSize) || 0;
        const comp = Number(entry.compSize) || 0;
        if (maxBytes && size > maxBytes) {
          throw new Error(`zip 超限：单文件 ${entry.name} 声明 ${Math.ceil(size / 1024 / 1024)}MB 超过上限 ${Math.floor(maxBytes / 1024 / 1024)}MB`);
        }
        /* 压缩炸弹特征：小而声明巨大的条目（正常打包的文本压缩比很难上千倍）。 */
        if (size > 10 * 1024 * 1024 && comp > 0 && size / comp > 1000) {
          throw new Error(`zip 超限：${entry.name} 压缩比异常（${Math.round(size / comp)}:1）`);
        }
      }
    }
  } catch (error) {
    const err = /** @type {any} */ (error)
    const msg = String(err && err.message);
    if (/zip 超限：|zip 路径不合法|不是 zip|zip 目录损坏/.test(msg)) throw error;
    buf = null; // 读不了/不支持的格式，交给外部工具按原逻辑尝试
  }
  for (const tool of tools) {
    if (tool === "node") {
      try {
        extractZipBuffer(buf || fs.readFileSync(zipPath), dest, { maxBytes });
        return "node";
      } catch (error) {
        const err = /** @type {any} */ (error)
        notes.push(`node: ${err && err.message ? err.message : error}`);
        break;
      }
    }
    if (tool === "tar" || tool === "bsdtar") {
      const note = attempt(tool, ["-xf", zipPath, "-C", dest]);
      if (!note) { toolDone(tool); return tool; }
      notes.push(note);
      continue;
    }
    if (tool === "unzip") {
      const note = attempt("unzip", ["-o", "-q", zipPath, "-d", dest]);
      if (!note) { toolDone("unzip"); return "unzip"; }
      notes.push(note);
      continue;
    }
    if (tool === "python3") {
      const note = attempt("python3", ["-m", "zipfile", "-e", zipPath, dest]);
      if (!note) { toolDone("python3"); return "python3"; }
      notes.push(note);
      continue;
    }
    if (tool === "powershell") {
      const note = attempt(
        "powershell",
        ["-NoProfile", "-Command", "Expand-Archive -LiteralPath $env:DSH_UPD_ZIP -DestinationPath $env:DSH_UPD_DIR -Force"],
        { env: { ...process.env, DSH_UPD_ZIP: zipPath, DSH_UPD_DIR: dest } },
      );
      if (!note) { toolDone("powershell"); return "powershell"; }
      notes.push(note);
    }
  }
  throw new Error(`解压失败：${notes.join(" | ") || "没有可用的解压工具"}`);
}

/**
 * 解压产物规模统计：总字节 + 条目数（不看软链指向，只算目录本身）。
 * 第 5 轮 L3：不再在内部直接 throw——硬阈值触发时返回 overflow 标志，
 * 由调用方（toolDone）统一 clearDir，避免抛错绕过清空、残留半套目录。
 * @param {number} hardLimit 异常膨胀硬阈值（可注入，默认 8 倍常规上限）
 */
/** @param {string} dir @param {number} [hardLimit] @returns {{bytes: number, entries: number, overflow: boolean}} */
export function measureTree(dir, hardLimit = DEFAULT_MAX_BYTES * 8) {
  let bytes = 0;
  let entries = 0;
  let overflow = false;
  /** @param {string} d */
  const walk = (d) => {
    /** @type {import('node:fs').Dirent[]} */
    let list = [];
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of list) {
      if (overflow) return; // 已判定膨胀，停止深入，避免对超大目录无限遍历
      const p = path.join(d, ent.name);
      entries += 1;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) { walk(p); continue; }
      try { bytes += fs.statSync(p).size; } catch { /* 统计不到就不计 */ }
      if (bytes > hardLimit) { overflow = true; return; }
    }
  };
  walk(dir);
  return { bytes, entries, overflow };
}

/** @param {string} dir */
function clearDir(dir) {
  /** @type {string[]} */
  let list = [];
  try { list = fs.readdirSync(dir); } catch { return; }
  for (const name of list) {
    try { removeTreeNoFollowSync(path.join(dir, name), { fs }); } catch { /* ignore */ }
  }
}

/** @param {Buffer|string} field @returns {number} */
function parseOctalField(field) {
  // P2-3：必须按字节判，GNU base-256（首字节 0x80）走 UTF-8 会变成 U+FFFD，
  // 算出垃圾 size（实测声明 5 字节却按 512 写入），还会绕过 maxBytes 记账。
  const bytes = Buffer.isBuffer(field) ? field : Buffer.from(String(field ?? ""), "utf8");
  if (bytes.length === 0) return 0;
  if (bytes[0] & 0x80) {
    let v = BigInt(bytes[0] & 0x7f);
    for (let i = 1; i < bytes.length; i += 1) v = (v << 8n) | BigInt(bytes[i]);
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  const s = bytes.toString("utf8").replace(/\0.*$/, "").trim();
  if (!s) return 0;
  const n = parseInt(s, 8);
  return Number.isFinite(n) ? n : 0;
}

/** @param {unknown} name @returns {string} */
function safeTgzName(name) {
  const rel = String(name || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!rel) return "";
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) throw new Error("tar 路径不合法");
  const parts = rel.split("/");
  if (parts.some((part) => part === ".." || part === "")) throw new Error("tar 路径不合法");
  return parts.join("/");
}

/**
 * 纯 Node 解 .tgz/.tar.gz（gunzip + ustar/GNU/PAX），不调用外部命令。
 * 与 extractZipBuffer 同一套安全规则：路径校验、拒绝软链/硬链、解压总量上限。
 * 支持 ustar prefix、GNU 'L' 长文件名、PAX 'x' 的 path 记录。
 */
/** @param {Buffer} buf @param {string} dest @param {{maxBytes?: number, maxEntries?: number, maxInput?: number}} [options] */
export function extractTgzBuffer(buf, dest, options = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) throw new Error("不是 tar.gz");
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_MAX_BYTES;
  const maxEntries = Number(options.maxEntries) > 0 ? Number(options.maxEntries) : 20000;
  const maxInput = Number(options.maxInput) > 0 ? Number(options.maxInput) : 64 * 1024 * 1024;
  if (buf.length > maxInput) {
    throw new Error(`压缩包超过上限 ${Math.floor(maxInput / 1024 / 1024)}MB`);
  }
  const gunzipRoom = maxBytes
    ? maxBytes + (maxEntries + 8) * 512 + 1024 * 1024
    : 0;
  let raw;
  /* 纯 .tar（未压缩）也要能解：以前无条件 gunzip，incorrect header check 直接失败，
     用户拿 .tar 包导入技能永远装不上。gzip 头是 0x1f 0x8b，其余按裸 tar 处理。 */
  const gzipped = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  if (!gzipped) {
    if (buf.length > maxBytes) {
      throw new Error(`解压后超过上限 ${Math.floor(maxBytes / 1024 / 1024)}MB`);
    }
    raw = buf;
  } else {
    try {
      raw = gunzipRoom ? zlib.gunzipSync(buf, { maxOutputLength: gunzipRoom }) : zlib.gunzipSync(buf);
    } catch (e) {
      const err = /** @type {any} */ (e)
      if (gunzipRoom && /maxOutputLength|buffer/i.test(String(err && err.message))) {
        throw new Error(`解压后超过上限 ${Math.floor(maxBytes / 1024 / 1024)}MB`);
      }
      throw new Error(`gunzip 失败：${String((err && err.message) || e)}`);
    }
  }
  // 压缩后的长度可以很小（尾部零块被 gzip 压掉），只在解压后的 tar 流上做长度校验。
  if (raw.length < 512 || raw.length % 512 !== 0) throw new Error("tar 数据长度不合法");
  const root = path.resolve(dest);
  fs.mkdirSync(dest, { recursive: true });
  let off = 0;
  let pendingName = "";
  let written = 0;
  let count = 0;
  while (off + 512 <= raw.length) {
    const block = raw.subarray(off, off + 512);
    if (block.every((b) => b === 0)) {
      off += 512;
      continue;
    }
    count += 1;
    if (count > maxEntries) throw new Error("tar 条目过多");
    const type = String.fromCharCode(block[156] || 48);
    const size = parseOctalField(block.subarray(124, 136));
    const dataStart = off + 512;
    const dataEnd = dataStart + size;
    const padded = Math.ceil(size / 512) * 512;
    if (dataEnd > raw.length) throw new Error("tar 数据被截断");
    if (type === "L") {
      pendingName = raw.subarray(dataStart, dataEnd).toString("utf8").replace(/\0.*$/, "");
      off = dataStart + padded;
      continue;
    }
    if (type === "x") {
      let p = dataStart;
      while (p < dataEnd) {
        const sp = raw.indexOf(0x20, p);
        if (sp < 0 || sp >= dataEnd) break;
        const len = parseInt(raw.subarray(p, sp).toString("utf8"), 10);
        if (!Number.isFinite(len) || len <= 0 || p + len > dataEnd) break;
        const rec = raw.subarray(sp + 1, p + len).toString("utf8");
        if (rec.startsWith("path=")) pendingName = rec.slice(5).replace(/\n$/, "");
        p += len;
      }
      off = dataStart + padded;
      continue;
    }
    if (type === "g") {
      off = dataStart + padded;
      continue;
    }
    const nameField = block.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = block.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const fullName = prefix ? `${prefix}/${nameField}` : nameField;
    const rel = safeTgzName(pendingName || fullName);
    pendingName = "";
    if (type === "1" || type === "2") throw new Error(`tar 不允许链接条目：${rel}`);
    if (type === "5") {
      if (rel) fs.mkdirSync(path.resolve(root, rel), { recursive: true });
      off = dataStart + padded;
      continue;
    }
    if (type !== "0" && type !== "\0" && type !== "7") {
      off = dataStart + padded;
      continue;
    }
    written += size;
    if (maxBytes && written > maxBytes) {
      throw new Error(`解压后超过上限 ${Math.floor(maxBytes / 1024 / 1024)}MB`);
    }
    const out = path.resolve(root, rel);
    const prefix2 = root.endsWith(path.sep) ? root : root + path.sep;
    if (out !== root && !out.startsWith(prefix2)) throw new Error("tar 路径不合法");
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, raw.subarray(dataStart, dataEnd));
    off = dataStart + padded;
  }
}

/** 读文件并解 tar.gz；解压总量默认 512MB，压缩输入默认 64MB。 */
/** @param {string} tgzPath @param {string} dest @param {{maxInput?: number, maxBytes?: number, maxEntries?: number}} [options] */
export function extractTgzFile(tgzPath, dest, options = {}) {
  const st = fs.statSync(tgzPath);
  const maxInput = Number(options.maxInput) > 0 ? Number(options.maxInput) : 64 * 1024 * 1024;
  if (st.size > maxInput) {
    throw new Error(`压缩包超过上限 ${Math.floor(maxInput / 1024 / 1024)}MB`);
  }
  return extractTgzBuffer(fs.readFileSync(tgzPath), dest, options);
}
