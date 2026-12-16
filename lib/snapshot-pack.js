/**
 * 现场快照：把一次排查需要的上下文打成一个**单文件**带走。
 *
 * 为什么不是 tar：tar 能打，但读回来要靠系统命令（Android proot 有、其它环境不一定），
 * 而且跨平台换行/权限位会变。这里用纯 Node 的 JSON 归档：
 *   · 写和读都不依赖外部命令；
 *   · 能逐字段校验（谁在什么时候、什么版本、哪些文件）；
 *   · 体积可控（只收文本类文件，二进制与 db 明确跳过并记录原因）。
 *
 * 收什么、不收什么很关键——**收多了就是泄密，收少了没法排查**：
 *   收：插件版本指纹、补丁状态、权限层状态、最近跑分摘要、配置（**脱敏后**）
 *   不收：会话内容、模型原文、db、二进制、任何形如密钥的串
 *
 * 脱敏不是可选项：快照是要发给别人看的，凭据必须在打包这一步就去掉，
 * 而不是指望看的人自己注意。
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

/** 归档格式版本。 */
export const SNAPSHOT_SCHEMA = 1;

/** 永不收录的路径片段（按路径名判，比按后缀可靠）。 */
const DENY_PATH = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)(credentials|secrets?)(\.|$)/i,
  /\.(db|db-wal|db-shm|sqlite3?)$/i,
  /(^|\/)(node_modules|\.git)(\/|$)/i,
  /\.(zip|tar|gz|tgz|bin|so|dll|exe|apk|p12|pfx|pem|key)$/i,
];

/** 文本类才收。 */
const TEXT_EXT = /\.(json|ya?ml|md|txt|log|js|mjs|cjs|ts|sh|ps1|ini|conf|toml)$/i;

/** 单文件上限：超过就不收（大概率是日志，收进来只会把包撑大）。 */
export const MAX_FILE_BYTES = 256 * 1024;

/** 归档总上限。 */
export const MAX_TOTAL_BYTES = 8 * 1024 * 1024;

/** 元数据白名单：未列出的字段一律不进入快照。 */
const ALLOWED_META_KEYS = new Set([
  "version", "surface", "created_at", "engagement", "host", "status",
]);

/* ── 脱敏 ──────────────────────────────────────────────────────────────── */
/** @type {Array<[RegExp, string]>} */
const SECRET_PATTERNS = [
  /* sk-xxxx / AKIAxxxx / ghp_xxxx */
  [/\b(sk-[A-Za-z0-9_-]{8})[A-Za-z0-9_-]{6,}/g, "$1***"],
  [/\b(AKIA[0-9A-Z]{4})[0-9A-Z]{12,}/g, "$1***"],
  [/\b(ghp_)[A-Za-z0-9]{20,}/g, "$1***"],
  /* Bearer / token= / password: 之类 */
  [/\b(Bearer\s+)[A-Za-z0-9._-]{12,}/gi, "$1***"],
  /* 键名里能出现的都要覆盖：漏一个 "pass:" 就等于没脱敏 */
  [/((?:token|secret|password|passwd|pass|pwd|api[_-]?key|access[_-]?key|access[_-]?token|private[_-]?key)\s*[:=]\s*["']?)[^\s"',}]{4,}/gi, "$1***"],
  /* ── 下面几条是补漏：审查实测 8 类常见凭据里有 4 类完全没被遮 ── */
  /* PEM 私钥（多行，必须整段遮掉，只遮头行等于没遮） */
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]"],
  /* JWT：三段 base64url，头一般是 eyJ */
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[REDACTED JWT]"],
  /* Slack token */
  [/\b(xox[abposr]-)[A-Za-z0-9-]{10,}/g, "$1***"],
  /* Google API key */
  [/\b(AIza)[A-Za-z0-9_-]{30,}/g, "$1***"],
  /* Azure / generic connection string */
  [/((?:AccountKey|SharedAccessKey|sig)=)[^;&\s"']{8,}/gi, "$1***"],
  /* 邮箱与手机号：不是密钥，但属于个人信息，快照里没必要带 */
  [/\b([A-Za-z0-9._%+-]{2})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, "$1***@$2"],
  [/\b(1[3-9]\d)\d{8}\b/g, "$1****"],
];

/**
 * 脱敏一段文本。**宁可多遮，不可漏遮**。
 * @param {string} text
 */
export function redact(text) {
  let out = String(text ?? "");
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}

/**
 * 元数据按白名单过滤，并对字符串做统一脱敏。
 * @param {unknown} meta 原始元数据。
 * @returns {Record<string, string | number | boolean>}
 */
export function sanitizeMeta(meta) {
  const out = /** @type {Record<string, string | number | boolean>} */ ({});
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return out;
  for (const [key, value] of Object.entries(meta)) {
    if (!ALLOWED_META_KEYS.has(key)) continue;
    if (typeof value === "string") out[key] = redact(value);
    else if (typeof value === "number" || typeof value === "boolean") out[key] = value;
  }
  return out;
}

/**
 * 这个路径该不该收。
 * @param {unknown} relPath
 */
export function shouldInclude(relPath) {
  const rel = String(relPath || "").replace(/\\/g, "/");
  if (!rel) return false;
  for (const re of DENY_PATH) if (re.test(rel)) return false;
  return TEXT_EXT.test(rel);
}

/**
 * 把若干文件收进归档。
 * @param {{root?: string, files?: unknown, meta?: unknown}} [opts]
 * @returns {{ok:boolean, snapshot?: Record<string, unknown>, skipped?: Array<{path:string,reason:string}>, error?:string}}
 */
export function buildSnapshot(opts = {}) {
  const root = String(opts.root || "");
  const files = Array.isArray(opts.files) ? opts.files : [];
  const meta = sanitizeMeta(opts.meta);
  const skipped = [];
  const entries = [];
  let total = 0;
  for (const rel of files) {
    if (!shouldInclude(rel)) { skipped.push({ path: rel, reason: "not-text-or-denied" }); continue; }
    const fp = path.join(root, rel);
    let st;
    try { st = fs.statSync(fp); } catch { skipped.push({ path: rel, reason: "missing" }); continue; }
    if (!st.isFile()) { skipped.push({ path: rel, reason: "not-a-file" }); continue; }
    if (st.size > MAX_FILE_BYTES) { skipped.push({ path: rel, reason: "too-large:" + st.size }); continue; }
    if (total + st.size > MAX_TOTAL_BYTES) { skipped.push({ path: rel, reason: "budget-exceeded" }); continue; }
    let text = "";
    try { text = fs.readFileSync(fp, "utf8"); } catch { skipped.push({ path: rel, reason: "read-failed" }); continue; }
    total += st.size;
    entries.push({ path: rel, bytes: st.size, text: redact(text) });
  }
  return {
    ok: true,
    skipped,
    snapshot: {
      schema: SNAPSHOT_SCHEMA,
      createdAt: new Date().toISOString(),
      meta,
      files: entries,
      skipped,
      totalBytes: total,
    },
  };
}

/**
 * 生成带随机后缀的快照路径，避免同毫秒请求撞名。
 * @param {string} dir 快照目录。
 * @param {string} [prefix] 文件名前缀。
 * @returns {string}
 */
export function uniqueSnapshotPath(dir, prefix = "snap-") {
  return path.join(dir, `${prefix}${Date.now()}-${randomUUID()}.json`);
}

/**
 * 写成一个文件；目标已存在时拒绝覆盖。
 * @param {unknown} snapshot
 * @param {string | number | URL} outFile
 */
export function writeSnapshot(snapshot, outFile) {
  const file = String(outFile);
  let fd;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fd = fs.openSync(file, "wx");
    fs.writeFileSync(fd, JSON.stringify(snapshot, null, 2) + "\n");
    return { ok: true, file };
  } catch (e) {
    const error = /** @type {{message?: unknown} | null | undefined} */ (e);
    return { ok: false, error: String((error && error.message) || e) };
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/**
 * 读回快照并做基本校验。
 * @param {string | number | URL} file
 */
export function readSnapshot(file) {
  try {
    const doc = JSON.parse(fs.readFileSync(String(file), "utf8"));
    if (!doc || doc.schema !== SNAPSHOT_SCHEMA) {
      return { ok: false, error: "不是本模块生成的快照（schema 不符）：" + String(doc && doc.schema) };
    }
    if (!Array.isArray(doc.files)) return { ok: false, error: "缺少 files 字段" };
    return { ok: true, snapshot: doc };
  } catch (e) {
    const error = /** @type {{message?: unknown} | null | undefined} */ (e);
    return { ok: false, error: String((error && error.message) || e) };
  }
}

/**
 * 还原：把快照里的文件写回一个目录（**不覆盖已有文件**，除非显式 force）。
 * @param {{snapshot?: {files?: Array<{path?: unknown, text?: unknown}>}, outDir?: string, force?: boolean}} [opts]
 */
export function restoreSnapshot(opts = {}) {
  const snap = opts.snapshot || {};
  const outDir = String(opts.outDir || "");
  const force = opts.force === true;
  if (!outDir) return { ok: false, error: "没有输出目录" };
  const written = [];
  const skipped = [];
  for (const f of Array.isArray(snap.files) ? snap.files : []) {
    const rel = String(f.path || "");
    if (!rel || rel.includes("..")) { skipped.push({ path: rel, reason: "unsafe-path" }); continue; }
    const fp = path.join(outDir, rel);
    if (!force && fs.existsSync(fp)) { skipped.push({ path: rel, reason: "exists" }); continue; }
    try {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, String(f.text ?? ""));
      written.push(rel);
    } catch (e) {
      const error = /** @type {{message?: unknown} | null | undefined} */ (e);
      skipped.push({ path: rel, reason: "write-failed:" + String((error && error.message) || e) });
    }
  }
  return { ok: true, written, skipped };
}

/**
 * 一行摘要。
 * @param {{files?: unknown[], totalBytes?: number, createdAt?: string} | null | undefined} snap
 */
export function snapshotLine(snap) {
  const s = snap || {};
  const n = Array.isArray(s.files) ? s.files.length : 0;
  const bytes = Number(s.totalBytes || 0);
  const kb = bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + " MB" : Math.round(bytes / 1024) + " KB";
  return `快照 ${n} 个文件 · ${kb} · ${String(s.createdAt || "").slice(0, 16)}`;
}
