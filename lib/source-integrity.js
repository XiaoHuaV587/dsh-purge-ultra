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

export function sha256File(fp) {
  return crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
}

/** 列出目录树下所有文件（相对路径，正斜杠）。 */
export function walkFiles(root, { skip = ["node_modules", ".git"] } = {}) {
  const out = [];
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
    if (!(rel in files)) extra.push(rel);
  }

  const ok = missing.length === 0 && mismatched.length === 0 && (allowExtra || extra.length === 0);
  return { ok, missing, mismatched, extra, checked };
}

/** 把校验结果转成一行人类可读摘要。 */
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
export function manifestIn(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, "MANIFEST.json"), "utf8"));
    if (!m || typeof m !== "object" || Array.isArray(m)) return null;
    if (!m.files || typeof m.files !== "object" || Array.isArray(m.files)) return null;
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
 */
export function verifyBundle(dir, { allowExtra = true } = {}) {
  const bundled = manifestIn(dir);
  if (!bundled) {
    return { ok: false, reason: "下载包里没有可用的 MANIFEST.json，拒绝未校验的安装", result: null, manifest: null };
  }
  const result = verifyTree(dir, bundled, { allowExtra });
  return { ok: result.ok, reason: summarize(result), result, manifest: bundled };
}
