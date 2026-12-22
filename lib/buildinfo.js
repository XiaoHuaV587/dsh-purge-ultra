/**
 * 构建指纹：回答"现在跑的是哪一版、和包里那份是不是同一份"。
 *
 * 为什么需要：装了插件之后最常见的困惑是"我明明改了/升级了，怎么没变化"。
 * 可能的原因有四种，光看版本号分不出来：
 *   · 装的是旧版本（profile 里指向旧的挂载点）
 *   · 文件被别的插件/编辑器改过（与 MANIFEST 不符）
 *   · 宿主升级覆盖了 node_modules，补丁被冲掉
 *   · 版本号没变但代码变了（手工改过源码树）
 * 这里把"版本 + 清单指纹 + 文件数"打成一个可对比的指纹，四处一比对就知道是哪一种。
 *
 * 只读，不发网络请求。
 */

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

/** 指纹文件名（写在插件根目录）。 */
export const BUILDINFO_NAME = "BUILDINFO.json";

/** @param {string | Buffer} buf @returns {string} */
function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

/** 读 MANIFEST.json（读不到返回 null）。 */
/** @param {string} pluginRoot @returns {{text:string, doc:any, hash:string} | null} */
export function readManifest(pluginRoot) {
  try {
    const text = fs.readFileSync(path.join(String(pluginRoot || ""), "MANIFEST.json"), "utf8");
    const doc = JSON.parse(text);
    return { text, doc, hash: sha256(text) };
  } catch {
    return null;
  }
}

/**
 * 从包里算构建指纹。
 * @param {string} pluginRoot
 * @returns {{ok:false,error:string} | {ok:true,version:string,manifestHash:string,files:number,at:string}}
 */
export function computeBuildInfo(pluginRoot) {
  const root = String(pluginRoot || "");
  if (!root) return { ok: false, error: "没有插件目录" };
  const mf = readManifest(root);
  if (!mf) return { ok: false, error: "读不到 MANIFEST.json" };
  let version = "";
  try {
    version = String(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version || "");
  } catch { version = String((mf.doc && mf.doc.version) || ""); }
  const files = mf.doc && mf.doc.files && typeof mf.doc.files === "object" ? Object.keys(mf.doc.files).length : 0;
  return {
    ok: true,
    version,
    manifestHash: mf.hash.slice(0, 16),
    files,
    at: String((mf.doc && mf.doc.generatedAt) || ""),
  };
}

/** 写 BUILDINFO.json（安装/构建时调用）。 */
/** @param {string} pluginRoot */
export function writeBuildInfo(pluginRoot) {
  const info = computeBuildInfo(pluginRoot);
  if (!info.ok) return info;
  try {
    fs.writeFileSync(
      path.join(String(pluginRoot), BUILDINFO_NAME),
      JSON.stringify({ ...info, at: new Date().toISOString() }, null, 2) + "\n",
    );
    return { ...info, written: true };
  } catch (e) {
    return { ok: false, error: String((e && /** @type {{message?:unknown}} */ (e).message) || e) };
  }
}

/**
 * 比对"磁盘上的实际文件"与 MANIFEST 记录是否一致。
 * 只查清单里列出的文件，不遍历整个目录（目录里可能有 BUILDINFO 这类后写文件）。
 * @param {string} pluginRoot
 * @returns {{ok:boolean, checked:number, mismatched:Array<string>, missing:Array<string>, error?:string}}
 */
export function verifyFilesAgainstManifest(pluginRoot) {
  const root = String(pluginRoot || "");
  const mf = readManifest(root);
  if (!mf) return { ok: false, checked: 0, mismatched: [], missing: [], error: "读不到 MANIFEST.json" };
  const files = (mf.doc && mf.doc.files && typeof mf.doc.files === "object") ? mf.doc.files : {};
  const mismatched = [];
  const missing = [];
  let checked = 0;
  for (const [rel, want] of Object.entries(files)) {
    const fp = path.join(root, rel);
    let buf;
    try { buf = fs.readFileSync(fp); } catch { missing.push(rel); continue; }
    checked += 1;
    if (sha256(buf) !== String(want)) mismatched.push(rel);
  }
  return { ok: mismatched.length === 0 && missing.length === 0, checked, mismatched, missing };
}

/**
 * 一行状态（面板/CLI 用）。
 * @param {string} pluginRoot
 * @param {{deep?:boolean}} [opts] deep=true 时逐文件校验（慢，只在排查时用）
 * @returns {string}
 */
export function renderBuildStatus(pluginRoot, opts = {}) {
  const info = computeBuildInfo(pluginRoot);
  if (!info.ok) return "构建指纹：" + info.error;
  const L = [`构建指纹：v${info.version} · 清单 ${info.manifestHash} · ${info.files} 个文件`];
  if (opts.deep) {
    const v = verifyFilesAgainstManifest(pluginRoot);
    if (v.error) L.push("  " + v.error);
    else if (v.ok) L.push(`  ✓ 逐文件校验通过（${v.checked} 个）`);
    else {
      if (v.mismatched.length) L.push(`  ✗ 内容不符 ${v.mismatched.length} 个：${v.mismatched.slice(0, 5).join(", ")}`);
      if (v.missing.length) L.push(`  ✗ 文件缺失 ${v.missing.length} 个：${v.missing.slice(0, 5).join(", ")}`);
      L.push("  含义：磁盘上的代码与清单不是同一份（升级被覆盖，或源码被手工改过）");
    }
  }
  return L.join("\n");
}
