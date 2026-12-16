/**
 * 源码完整性校验（C5）
 *
 * 只做一件事：拿 MANIFEST.json 里逐文件的 sha256，核对一棵目录树。
 * 纯函数、不联网、不写盘 —— 便于离线单测。
 *
 * 设计原则：
 *  - 任何"校验不通过"都必须显式失败，不允许静默降级成"跳过校验"。
 *  - 多出来的文件不算致命（可能是本地构建产物），但会单独报出来。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/** @param {string} fp @returns {string} */
export function sha256File(fp) {
  return crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
}

/** @param {Buffer|Uint8Array|string} buf @returns {string} */
export function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/** @typedef {{ files: Record<string, unknown> }} IntegrityManifest */
/** @typedef {{ ok: boolean, missing: string[], mismatched: string[], extra: string[], checked: number }} TreeVerification */
/** @typedef {{ ok: boolean, reason: string, result: TreeVerification | null, manifest: IntegrityManifest | null }} BundleVerification */

/**
 * 解析 GNU sha256sum 或 BSD 风格校验文件；只接受单行 64 位十六进制摘要。
 * @param {string} text
 * @param {string} [targetName]
 * @returns {{hash:string,fileName:string}|null}
 */
export function parseSha256Sidecar(text, targetName = "") {
  const line = String(text || "").trim().split(/\r?\n/).filter(Boolean)[0];
  if (!line) return null;

  let match = /^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/.exec(line);
  let hash = match?.[1] || "";
  let fileName = (match?.[2] || "").trim();

  if (!match) {
    match = /^SHA256\s+\((.+?)\)\s*=\s*([0-9a-fA-F]{64})$/i.exec(line);
    if (!match) return null;
    fileName = match[1].trim();
    hash = match[2];
  }

  if (targetName && fileName && path.basename(fileName) !== path.basename(String(targetName))) return null;
  return { hash: hash.toLowerCase(), fileName };
}

/**
 * 校验本地文件的 SHA-256。
 *
 * 同时支持显式期望值和相邻 `<file>.sha256` 侧车文件；侧车缺失时返回 skipped，
 * 仍由调用方结合 MANIFEST 完整性校验决定是否放行。侧车格式错误、文件名不符或摘要不符一律失败。
 * @param {string} filePath
 * @param {{expectedSha256?:string,sidecarPath?:string}} [options]
 * @returns {{ok:boolean,skipped?:string,reason?:string,actual:string,expected:string,source:string}}
 */
export function verifyFileChecksum(filePath, options = {}) {
  const actual = sha256File(filePath);
  let expected = String(options.expectedSha256 || "").trim().toLowerCase();
  let source = expected ? "expected" : "";

  if (!expected) {
    const sidecarPath = options.sidecarPath || `${filePath}.sha256`;
    if (!fs.existsSync(sidecarPath)) {
      return { ok: true, skipped: "sidecar-missing", actual, expected: "", source: "" };
    }
    let raw;
    try {
      raw = fs.readFileSync(sidecarPath, "utf8");
    } catch (e) {
      const error = /** @type {{ message?: unknown } | null | undefined} */ (e);
      return { ok: false, reason: `校验文件读取失败：${error && error.message ? error.message : e}`, actual, expected: "", source: "sidecar" };
    }
    const parsed = parseSha256Sidecar(raw, path.basename(filePath));
    if (!parsed) {
      return { ok: false, reason: "校验文件格式无效或文件名不匹配", actual, expected: "", source: "sidecar" };
    }
    expected = parsed.hash;
    source = "sidecar";
  }

  if (!/^[0-9a-f]{64}$/.test(expected)) {
    return { ok: false, reason: "SHA-256 期望值格式无效", actual, expected, source };
  }
  if (actual !== expected) {
    return { ok: false, reason: `SHA-256 不符（${source}）`, actual, expected, source };
  }
  return { ok: true, actual, expected, source };
}

/**
 * 列出目录树下所有文件（相对路径，正斜杠）。
 * @param {string} root
 * @param {{ skip?: string[] }} [options]
 * @returns {string[]}
 */
export function walkFiles(root, { skip = ["node_modules", ".git"] } = {}) {
  const out = /** @type {string[]} */ ([]);
  /** @param {string} dir */
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (skip.includes(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else if (e.isFile()) out.push(path.relative(root, abs).replace(/\\/g, "/"));
      else if (e.isSymbolicLink()) {
        // 软链不参与内容校验，只记录
        out.push(path.relative(root, abs).replace(/\\/g, "/"));
      }
    }
  };
  walk(root);
  return out.sort();
}

/**
 * 核对目录树与 manifest。
 * @param {string} root
 * @param {{ files?: Record<string, unknown> } | null | undefined} manifest
 * @param {{ allowExtra?: boolean }} [options]
 * @returns {{ok:boolean, missing:string[], mismatched:string[], extra:string[], checked:number}}
 */
export function verifyTree(root, manifest, { allowExtra = true } = {}) {
  const files = manifest?.files || {};
  const missing = [];
  const mismatched = [];
  const extra = [];
  let checked = 0;

  for (const [rel, want] of Object.entries(files)) {
    const abs = path.join(root, rel);
    let exists = false;
    try {
      exists = fs.existsSync(abs) && fs.statSync(abs).isFile();
    } catch {
      exists = false;
    }
    if (!exists) {
      missing.push(rel);
      continue;
    }
    checked++;
    let got;
    try {
      got = sha256File(abs);
    } catch {
      mismatched.push(rel);
      continue;
    }
    if (String(got).toLowerCase() !== String(want).toLowerCase()) mismatched.push(rel);
  }

  for (const rel of walkFiles(root)) {
    // MANIFEST 按惯例不登记自身，不能把它误判成未登记文件。
    if (rel !== "MANIFEST.json" && !(rel in files)) extra.push(rel);
  }

  const ok = missing.length === 0 && mismatched.length === 0 && (allowExtra || extra.length === 0);
  return { ok, missing, mismatched, extra, checked };
}

/** 把校验结果转成一行人类可读摘要。 */
/** @param {TreeVerification} result @returns {string} */
export function summarize(result) {
  const { ok, missing, mismatched, extra, checked } = result;
  if (ok) return `校验通过：${checked} 个文件全部匹配${extra.length ? `，另有 ${extra.length} 个未登记文件` : ""}`;
  const parts = [];
  if (missing.length) parts.push(`缺失 ${missing.length}`);
  if (mismatched.length) parts.push(`哈希不符 ${mismatched.length}`);
  if (extra.length) parts.push(`未登记 ${extra.length}`);
  return `校验失败：${parts.join(" / ")}（已核对 ${checked}）`;
}

/** 读某个目录里的清单（没有或形状不对返回 null）。 */
/**
 * @param {string} dir
 * @returns {IntegrityManifest | null}
 */
export function manifestIn(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, "MANIFEST.json"), "utf8"));
    if (!m || typeof m !== "object" || Array.isArray(m)) return null;
    if (!m.files || typeof m.files !== "object" || Array.isArray(m.files)) return null;
    if (!Object.keys(m.files).length) return null;
    return m;
  } catch {
    return null;
  }
}

/**
 * 校验一棵已下载/已解压的树。
 *
 * 关键：用**包内自带的清单**，不是本地仓库那份。
 * 下载源是远端分支，它的文件集合和本地工作树天然不同；
 * 拿本地清单去校验远端包，必然全部 missing。
 *
 * 包里没有可用清单时**拒绝**，不允许未校验安装。
 * @param {string} dir
 * @param {{ allowExtra?: boolean }} [options]
 * @returns {BundleVerification}
 */
export function verifyBundle(dir, { allowExtra = false } = {}) {
  const bundled = manifestIn(dir);
  if (!bundled) {
    return { ok: false, reason: "下载包里没有可用的 MANIFEST.json，拒绝未校验的安装", result: null, manifest: null };
  }
  const result = verifyTree(dir, bundled, { allowExtra });
  return { ok: result.ok, reason: summarize(result), result, manifest: bundled };
}
