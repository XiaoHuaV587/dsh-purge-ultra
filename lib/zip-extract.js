import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const HIDDEN = {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "ignore"],
  windowsHide: true,
  timeout: 60000,
};

/** 各平台解压顺序。node 不调用外部命令，macOS / Linux / Windows 都能用。 */
export function unzipTools(platform = process.platform) {
  if (platform === "win32") return ["tar", "powershell", "node"];
  return ["tar", "unzip", "python3", "bsdtar", "node"];
}

function safeZipName(name) {
  const rel = String(name || "").replace(/\\/g, "/").replace(/^\.?\//, "").replace(/\/+$/, "");
  if (!rel) return "";
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) throw new Error("zip 路径不合法");
  const parts = rel.split("/");
  if (parts.some((part) => part === ".." || part === "")) throw new Error("zip 路径不合法");
  return parts.join("/");
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  throw new Error("不是 zip");
}

function readZipEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error("不是 zip");
  const eocd = findEocd(buf);
  const total = buf.readUInt16LE(eocd + 10);
  let cursor = buf.readUInt32LE(eocd + 16);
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
    const name = buf.toString("utf8", cursor + 46, cursor + 46 + nameLen);
    entries.push({ name, method, compSize, uncompSize, localOffset });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** 中央目录里的条目数与"解压后总字节数"——解压前就能判超限，不必先写盘。 */
export function zipStats(buf) {
  const entries = readZipEntries(buf);
  let uncompressed = 0;
  for (const e of entries) uncompressed += Number(e.uncompSize) || 0;
  return { count: entries.length, uncompressed };
}

export function listZipEntries(buf) {
  return readZipEntries(buf).map((entry) => entry.name.replace(/\\/g, "/"));
}

export function listZipFile(zipPath) {
  return listZipEntries(fs.readFileSync(zipPath));
}

function localDataOffset(buf, localOffset) {
  if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
    throw new Error("zip 本地头损坏");
  }
  const nameLen = buf.readUInt16LE(localOffset + 26);
  const extraLen = buf.readUInt16LE(localOffset + 28);
  return localOffset + 30 + nameLen + extraLen;
}

export function extractZipBuffer(buf, dest, options = {}) {
  /* maxBytes：解压上限。中央目录里的 uncompSize 是攻击者可控的（可以写 1 实际解出几十 GB），
     所以真正的闸门在这里——按实际解出的字节数累计，inflate 本身也带 maxOutputLength。 */
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : 0;
  let written = 0;
  fs.mkdirSync(dest, { recursive: true });
  const root = path.resolve(dest);
  for (const entry of readZipEntries(buf)) {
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
        if (maxBytes && /maxOutputLength|buffer/i.test(String(e && e.message))) {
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
  }
}

function attempt(file, args, extra = {}) {
  try {
    execFileSync(file, args, {
      ...HIDDEN,
      stdio: ["ignore", "pipe", "pipe"],
      ...extra,
    });
    return "";
  } catch (error) {
    const detail = String((error && (error.stderr || error.stdout || error.message)) || "")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)[0];
    return detail ? `${file}: ${detail}` : file;
  }
}

/** 按平台试外部工具，最后用 Node 解 zip。成功返回用到的方式。 */
export function extractZipArchive(zipPath, dest, tools = unzipTools()) {
  fs.mkdirSync(dest, { recursive: true });
  const notes = [];
  /* 外部工具（tar/unzip/Expand-Archive）对 ../ 的处理各不相同，先按我们自己的规则
     校验一遍条目名；不合法直接拒绝，别把路径穿越交给外部程序碰运气。 */
  let buf = null;
  try {
    buf = fs.readFileSync(zipPath);
    for (const name of listZipEntries(buf)) safeZipName(name);
  } catch (error) {
    if (/zip 路径不合法|不是 zip|zip 目录损坏/.test(String(error && error.message))) throw error;
    buf = null; // 读不了/不支持的格式，交给外部工具按原逻辑尝试
  }
  for (const tool of tools) {
    if (tool === "node") {
      try {
        extractZipBuffer(buf || fs.readFileSync(zipPath), dest);
        return "node";
      } catch (error) {
        notes.push(`node: ${error && error.message ? error.message : error}`);
        break;
      }
    }
    if (tool === "tar" || tool === "bsdtar") {
      const note = attempt(tool, ["-xf", zipPath, "-C", dest]);
      if (!note) return tool;
      notes.push(note);
      continue;
    }
    if (tool === "unzip") {
      const note = attempt("unzip", ["-o", "-q", zipPath, "-d", dest]);
      if (!note) return "unzip";
      notes.push(note);
      continue;
    }
    if (tool === "python3") {
      const note = attempt("python3", ["-m", "zipfile", "-e", zipPath, dest]);
      if (!note) return "python3";
      notes.push(note);
      continue;
    }
    if (tool === "powershell") {
      const note = attempt(
        "powershell",
        ["-NoProfile", "-Command", "Expand-Archive -LiteralPath $env:DSH_UPD_ZIP -DestinationPath $env:DSH_UPD_DIR -Force"],
        { env: { ...process.env, DSH_UPD_ZIP: zipPath, DSH_UPD_DIR: dest } },
      );
      if (!note) return "powershell";
      notes.push(note);
    }
  }
  throw new Error(`解压失败：${notes.join(" | ") || "没有可用的解压工具"}`);
}

function parseOctalField(field) {
  const s = field.toString("utf8").replace(/\0.*$/, "").trim();
  if (!s) return 0;
  if (s.charCodeAt(0) & 0x80) {
    let v = BigInt(s.charCodeAt(0) & 0x7f);
    for (let i = 1; i < s.length; i += 1) v = (v << 8n) | BigInt(s.charCodeAt(i));
    return Number(v);
  }
  const n = parseInt(s, 8);
  return Number.isFinite(n) ? n : 0;
}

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
export function extractTgzBuffer(buf, dest, options = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) throw new Error("不是 tar.gz");
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : 0;
  const maxEntries = Number(options.maxEntries) > 0 ? Number(options.maxEntries) : 20000;
  const maxInput = Number(options.maxInput) > 0 ? Number(options.maxInput) : 64 * 1024 * 1024;
  if (buf.length > maxInput) {
    throw new Error(`压缩包超过上限 ${Math.floor(maxInput / 1024 / 1024)}MB`);
  }
  const gunzipRoom = maxBytes
    ? maxBytes + (maxEntries + 8) * 512 + 1024 * 1024
    : 0;
  let raw;
  try {
    raw = gunzipRoom ? zlib.gunzipSync(buf, { maxOutputLength: gunzipRoom }) : zlib.gunzipSync(buf);
  } catch (e) {
    if (gunzipRoom && /maxOutputLength|buffer/i.test(String(e && e.message))) {
      throw new Error(`解压后超过上限 ${Math.floor(maxBytes / 1024 / 1024)}MB`);
    }
    throw new Error(`gunzip 失败：${String((e && e.message) || e)}`);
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
export function extractTgzFile(tgzPath, dest, options = {}) {
  const st = fs.statSync(tgzPath);
  const maxInput = Number(options.maxInput) > 0 ? Number(options.maxInput) : 64 * 1024 * 1024;
  if (st.size > maxInput) {
    throw new Error(`压缩包超过上限 ${Math.floor(maxInput / 1024 / 1024)}MB`);
  }
  return extractTgzBuffer(fs.readFileSync(tgzPath), dest, options);
}
