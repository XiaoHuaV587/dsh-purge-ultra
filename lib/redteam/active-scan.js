/**
 * 主动扫描（TCP connect）。
 *
 * 设计约束：
 *  - 只用 Node 内置 net，不依赖 nmap/fscan，装了可以用但不强依赖；
 *  - 内外网一视同仁：扫哪里由使用者决定；只保留数量/并发上限；
 *  - 目标数、端口数、并发、超时都有硬上限，防止一条命令打爆网络或自己。
 *
 * 扫描结果写进靶标库（asset / port 两张表，provenance='active'），这样资产测绘页能直接看到。
 */
import net from "node:net";
import { existsSync } from "node:fs";
import { cidrOf, ipToInt } from "./ip-utils.js";

const MAX_TARGETS = 256;
const MAX_PORTS = 4096;
const MAX_CONCURRENCY = 128;
const DEFAULT_PORTS = [21, 22, 23, 25, 53, 80, 110, 135, 139, 143, 443, 445, 1433, 1521, 3306, 3389, 5432, 6379, 8080, 8443, 9200, 11211, 27017];

/** 私有 / 保留地址：本机、内网、回环、链路本地、CGNAT。 */
/** @param {string} ip @returns {boolean} */
export function isPrivateIp(ip) {
  if (!net.isIP(String(ip))) return false;
  const s = String(ip);
  if (net.isIPv4(s)) {
    const [a, b] = s.split(".").map(Number);
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 0) return true;
    return false;
  }
  const low = s.toLowerCase();
  return low === "::1" || low.startsWith("fc") || low.startsWith("fd") || low.startsWith("fe80");
}

/** 端口串：支持 "80,443" 与 "1-1024" 混写。返回去重升序数组（带上限）。 */
/** @param {string | null | undefined} spec @returns {number[]} */
export function parsePorts(spec) {
  if (spec == null || spec === "") return DEFAULT_PORTS.slice();
  const out = new Set();
  for (const part of String(spec).split(/[,\s]+/)) {
    if (!part) continue;
    const m = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (m) {
      const lo = Math.max(1, Math.min(65535, Number(m[1])));
      const hi = Math.max(lo, Math.min(65535, Number(m[2])));
      for (let p = lo; p <= hi && out.size < MAX_PORTS; p += 1) out.add(p);
      continue;
    }
    const n = Number(part);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) out.add(n);
    if (out.size >= MAX_PORTS) break;
  }
  return [...out].sort((a, b) => a - b).slice(0, MAX_PORTS);
}

/** CIDR → 主机列表（最多 /24，即 256 个）。 */
/** @param {string} cidr @returns {string[] | null} */
export function expandCidr(cidr) {
  const m = String(cidr).match(/^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/);
  if (!m) return null;
  const base = m[1].split(".").map(Number);
  /* 各段必须落在 0-255：以前 256/999 这类会被位运算静默回绕成另一个网段（如 999→231），
     导致扫描打到意料之外的目标。fail-closed，非法直接返回 null。 */
  if (base.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
  const bits = Number(m[2]);
  /* 掩码必须在 0-32：以前 /33、/99 会因 hostBits 为负产生 0.0.0.0 之类的错误结果。 */
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return null;
  /* 比 /24 更大的段不要静默失败，也不要去打整个段：截到该段第一个 /24（256 个地址），由上层标记 truncated。 */
  if (bits < 24) return expandCidr(m[1] + "/24");
  const hostBits = 32 - bits;
  const size = 2 ** hostBits;
  const baseInt = ((base[0] << 24) >>> 0) + (base[1] << 16) + (base[2] << 8) + base[3];
  const start = baseInt & (~((size - 1)) >>> 0);
  const list = [];
  for (let i = 0; i < Math.min(size, MAX_TARGETS); i += 1) {
    const v = (start + i) >>> 0;
    list.push([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join("."));
  }
  return list;
}

/** 把用户输入（ip / cidr / 域名 / url）统一成 IP 列表。 */
/** @param {string | string[] | undefined} input @param {Record<string, unknown>} [_options] */
export async function resolveTargets(input, _options = {}) {
  const raw = Array.isArray(input) ? input : String(input || "").split(/[,\s]+/);
  const ips = [];
  /** @type {string[]} */
  const rejected = [];
  const errors = [];
  for (const item of raw) {
    const token = String(item || "").trim();
    if (!token) continue;
    const cidr = expandCidr(token);
    if (cidr) { ips.push(...cidr); continue; }
    let host = token;
    if (/^[a-z]+:\/\//i.test(token)) { try { host = new URL(token).hostname; } catch { /* keep */ } }
    if (net.isIP(host)) { ips.push(host); continue; }
    try {
      const addrs = await new Promise((res, rej) => {
        import("node:dns").then(({ promises: dns }) => dns.lookup(host, { all: true }).then(res, rej));
      });
      for (const a of addrs) ips.push(a.address);
    } catch (e) {
      errors.push(`${token}: ${/** @type {Error} */ (e).message}`);
    }
  }
  const uniq = [...new Set(ips)];
  /* 比 /24 宽的段被截成第一个 /24：必须让上层知道"只扫了这个段的一小块"，
     以前 truncated 只在超过 MAX_TARGETS 时才 true，截断永远看不出来。 */
  const truncatedCidrs = [];
  for (const item of raw) {
    const token = String(item || "").trim();
    const m = token.match(/^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/);
    if (m && Number(m[2]) < 24) truncatedCidrs.push(token);
  }
  /* 不区分内外网：目标由使用者决定。上限仍保留，避免一次打太多把自己网络拖死。 */
  return {
    ips: uniq.slice(0, MAX_TARGETS),
    rejected,
    errors,
    truncated: uniq.length > MAX_TARGETS || truncatedCidrs.length > 0,
    truncatedCidrs,
  };
}

/** 单个 TCP 连接探测。 */
/** @param {string} ip @param {number} port @param {number} timeout @returns {Promise<{ip: string, port: number, open: boolean, banner: string}>} */
function probePort(ip, port, timeout) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    /** @param {boolean} open @param {string} [banner] */
    const finish = (open, banner) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve({ ip, port, open, banner: banner || "" });
    };
    sock.setTimeout(timeout);
    sock.once("connect", () => {
      /* 连上以后必须把空闲超时清掉：以前 connect 成功后 socket 的 timeout 还在，
         timeout<220ms 时"等 banner"的 220ms 还没到，空闲超时先触发 finish(false)，
         开放的端口被判成关闭（done 已置位，后面的 finish(true) 也救不回来）。 */
      try { sock.setTimeout(0); } catch { /* ignore */ }
      /* 有些服务连上就吐 banner，等 200ms 收一下，没有就拉倒 */
      let buf = "";
      sock.on("data", (d) => { if (buf.length < 200) buf += d.toString("latin1"); });
      setTimeout(() => finish(true, buf.replace(/[\r\n]+/g, " ").slice(0, 120)), 220);
    });
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
    try { sock.connect(port, ip); } catch { finish(false); }
  });
}

/**
 * 扫一批目标。
 * @param {{targets?: string | string[], ports?: string | null, timeout?: number | string, concurrency?: number | string}} options
 * @returns {Promise<{ok: boolean, results: Array<{ip: string, port: number, open: boolean, banner: string}>, stats: Record<string, unknown>, error?: string}>}
 */
export async function tcpScan(options = {}) {
  const {
    targets, ports, timeout = 700, concurrency = 32,
  } = options;

  const resolved = await resolveTargets(targets);
  if (!resolved.ips.length) {
    return {
      ok: false,
      error: "没有可扫描的目标" + (resolved.errors.length ? `（${resolved.errors[0]}）` : ""),
      results: [],
      stats: { targets: 0 },
    };
  }

  const portList = parsePorts(ports);
  const limit = Math.max(1, Math.min(MAX_CONCURRENCY, Number(concurrency) || 32));
  const t0 = Date.now();
  /** @type {{ip: string, port: number, open: boolean, banner: string}[]} */
  const results = [];
  let idx = 0;
  const tasks = resolved.ips.length * portList.length;

  const worker = async () => {
    while (idx < tasks) {
      const my = idx;
      idx += 1;
      if (my >= tasks) break;
      const ip = resolved.ips[Math.floor(my / portList.length)];
      const port = portList[my % portList.length];
      const r = await probePort(ip, port, Math.max(50, Math.min(5000, Number(timeout) || 700)));
      if (r.open) results.push(r);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks) }, worker));

  results.sort((a, b) => (a.ip === b.ip ? a.port - b.port : a.ip.localeCompare(b.ip)));
  return {
    ok: true,
    results,
    stats: {
      targets: resolved.ips.length,
      ports: portList.length,
      probes: tasks,
      open: results.length,
      ms: Date.now() - t0,
      rejected: resolved.rejected,
      errors: resolved.errors,
      truncated: resolved.truncated,
      truncatedCidrs: resolved.truncatedCidrs || [],
    },
  };
}

/** /24 段：用来给 asset.segment_cidr 填值。直接复用 store 的 cidrOf：
    IPv4-mapped（::ffff:a.b.c.d）归 IPv4 /24、全零头归 ::/64，与落库口径完全一致，
    否则同一台 IPv6 主机经扫描落库和经 importBundle/工具落库会产生两条重复资产。 */
/** @param {string} ip @returns {string} */
export function cidrOf24(ip) {
  return cidrOf(ip);
}

/**
 * 把扫描结果写进靶标库：asset 上标 live，port 上记 open + provenance='active'。
 * 已存在的资产/端口做 upsert，不重复插入。
 */
/**
 * @param {{db: (id: string) => {prepare: (sql: string) => {run: (...params: unknown[]) => unknown, get: (...params: unknown[]) => Record<string, unknown> | undefined}, exec: (sql: string) => unknown}}} store
 * @param {string} engagementId
 * @param {{ip: string, port: number, banner?: string}[]} results
 * @param {{tool?: string}} [meta]
 */
export function persistScan(store, engagementId, results, meta = {}) {
  const db = store.db(engagementId);
  const now = new Date().toISOString();
  const tool = meta.tool || "purge-ultra-scan";
  const insertAsset = db.prepare(`
    INSERT INTO asset (segment_cidr, ip, ip_int, state, first_seen, last_seen, discovered_at)
    VALUES (?, ?, ?, 'live', ?, ?, ?)
    ON CONFLICT(segment_cidr, ip) DO UPDATE SET
      state='live', last_seen=excluded.last_seen
  `);
  const findAsset = db.prepare('SELECT id FROM asset WHERE segment_cidr = ? AND ip = ?');
  const insertPort = db.prepare(`
    INSERT INTO port (asset_id, proto, port, state, provenance, tool, banner, first_seen, last_seen)
    VALUES (?, 'tcp', ?, 'open', 'active', ?, ?, ?, ?)
    ON CONFLICT(asset_id, proto, port) DO UPDATE SET
      state='open', provenance='active', tool=excluded.tool,
      banner=COALESCE(NULLIF(excluded.banner,''), port.banner), last_seen=excluded.last_seen
  `);
  let assets = 0;
  let ports = 0;
  /* node:sqlite 的 DatabaseSync 没有 better-sqlite3 的 db.transaction()，用显式事务。 */
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const r of results) {
      const seg = cidrOf24(r.ip);
      /* IPv6 走 ipToInt 返回 null（ip_int 保持 NULL、排序退回按文本），与 store
         的 #upsertAsset 同口径。以前 split(".")+位运算会把 IPv6 算成 NaN/0。 */
      const ipInt = ipToInt(r.ip);
      insertAsset.run(seg, r.ip, ipInt, now, now, now);
      const row = findAsset.get(seg, r.ip);
      if (!row) continue;
      insertPort.run(row.id, r.port, tool, r.banner || "", now, now);
      ports += 1;
    }
    assets = Number(db.prepare('SELECT COUNT(DISTINCT ip) AS n FROM asset WHERE last_seen = ?').get(now)?.n || 0);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
  return { assets, ports, at: now };
}

export const SCAN_LIMITS = { MAX_TARGETS, MAX_PORTS, MAX_CONCURRENCY };
