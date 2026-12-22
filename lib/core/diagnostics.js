/**
 * Diagnostic ZIP writing, last-audit persistence, and legacy state-dir migration,
 * extracted from lib/core.js.
 */
import path from "node:path";
import { hostFs as fs } from "../extract-asar.js";
import { atomicWriteSync } from "./fs-atomic.js";
import { findDshHome } from "./host-resolve.js";

/* ── 诊断包：极简 ZIP（store，无压缩，无依赖） ───────────────────── */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

/** @param {Uint8Array} buf @returns {number} */
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** entries: [{ name, data(Buffer|string) }] → 写到 filePath，返回字节数。 */
/** @param {string} filePath @param {Array<{name:string,data:Buffer|string}>} entries @returns {number} */
export function writeZipBundle(filePath, entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const item of entries) {
    const name = String(item.name || "file");
    const nameBuf = Buffer.from(name, "utf8");
    const data = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data ?? ""), "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); /* UTF-8 名字 */
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);
    centrals.push({ crc, size: data.length, nameBuf, offset });
    offset += local.length + nameBuf.length + data.length;
  }
  const cdParts = [];
  let cdSize = 0;
  for (const c of centrals) {
    const rec = Buffer.alloc(46);
    rec.writeUInt32LE(0x02014b50, 0);
    rec.writeUInt16LE(20, 4);
    rec.writeUInt16LE(20, 6);
    rec.writeUInt16LE(0x0800, 8);
    rec.writeUInt16LE(0, 10);
    rec.writeUInt16LE(0, 12);
    rec.writeUInt16LE(0, 14);
    rec.writeUInt32LE(c.crc, 16);
    rec.writeUInt32LE(c.size, 20);
    rec.writeUInt32LE(c.size, 24);
    rec.writeUInt16LE(c.nameBuf.length, 28);
    rec.writeUInt16LE(0, 30);
    rec.writeUInt16LE(0, 32);
    rec.writeUInt16LE(0, 34);
    rec.writeUInt16LE(0, 36);
    rec.writeUInt32LE(0, 38);
    rec.writeUInt32LE(c.offset, 42);
    cdParts.push(rec, c.nameBuf);
    cdSize += rec.length + c.nameBuf.length;
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.concat([...locals, ...cdParts, eocd]));
  return fs.statSync(filePath).size;
}

/** 上次「宿主构建变化 → 自动审计」的记录。 */
export function lastAuditPath() {
  const home = findDshHome() || "";
  return home ? path.join(home, "purge-ultra", "last-audit.json") : "";
}

export function readLastAudit() {
  const fp = lastAuditPath();
  if (!fp) return null;
  try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; }
}

/* E-08：写盘失败以前静默 catch 返回 false，调用方和面板都看不出记录没更新。
   保留最近一次错误信息供诊断导出；不抛错——审计记录写不进去不能阻断启动。 */
let lastAuditWriteErr = "";
export function lastAuditWriteError() { return lastAuditWriteErr; }

/** @param {unknown} record @returns {boolean} */
export function writeLastAudit(record) {
  const fp = lastAuditPath();
  if (!fp) { lastAuditWriteErr = "dsh home 不可定位"; return false; }
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    atomicWriteSync(fp, JSON.stringify(record, null, 2) + "\n", "utf8");
    lastAuditWriteErr = "";
    return true;
  } catch (e) {
    lastAuditWriteErr = String((e && /** @type {{message?:string}} */ (e).message) || e || "unknown write error");
    return false;
  }
}

/** @param {string|null} [dshHome] */
export function migrateLegacyHomeDir(dshHome = findDshHome()) {
  const home = String(dshHome || "");
  /** @type {string[]} */
  const migrated = [];
  if (!home) return { migrated };
  const legacy = path.join(home, "dsh-kernel");
  const target = path.join(home, "purge-ultra");
  try {
    if (!fs.existsSync(legacy)) return { migrated };
    fs.mkdirSync(target, { recursive: true });
    for (const name of fs.readdirSync(legacy)) {
      try {
        const src = path.join(legacy, name);
        const dst = path.join(target, name);
        if (!fs.statSync(src).isFile() || fs.existsSync(dst)) continue;
        fs.copyFileSync(src, dst);
        migrated.push(name);
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return { migrated };
}
