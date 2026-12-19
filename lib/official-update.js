// 官方客户端升级后的补丁回写标记。wscript 字面量给重启脚本用。
import { removeTreeNoFollowSync } from "./safe-remove.js";
import path from "node:path";
import { hostFs as fs } from "./extract-asar.js";

const MARKER_NAME = "purge-ultra-reapply-asar";
/* 旧版本写的是 dsh-purge-reapply-asar，而当时 JS 检查的是 purge-ultra-* —— 两边从来没对上，
   导致官方升级后不会自动重新应用补丁。这里两者都认，新写入统一用 MARKER_NAME。 */
const LEGACY_MARKER_NAME = "dsh-purge-reapply-asar";

/** @param {string} exe @returns {boolean} */
function harnessExeName(exe) {
  const base = path.basename(String(exe || "")).toLowerCase();
  return base === "deepseek harness.exe" || base === "deepseek-harness.exe";
}

/** @param {string} exe @returns {string} */
export function upgradeMarkerPath(exe) {
  if (!harnessExeName(exe)) return "";
  return path.join(path.dirname(exe), "resources", MARKER_NAME);
}

/** @param {string} exe @returns {string[]} */
function markerCandidates(exe) {
  const dir = upgradeMarkerPath(exe);
  if (!dir) return [];
  const resources = path.dirname(dir);
  return [dir, path.join(resources, LEGACY_MARKER_NAME)];
}

/** @param {string} exe @returns {boolean} */
export function upgradeMarkerExists(exe) {
  return markerCandidates(exe).some((m) => fs.existsSync(m));
}

/** @param {string} exe */
export function clearUpgradeMarker(exe) {
  for (const marker of markerCandidates(exe)) {
    try { fs.rmSync(marker, { force: true }); } catch { /* 下次启动再试 */ }
  }
}

/** @param {string} exe */
export function clearStaleExtractedApps(exe) {
  if (!harnessExeName(exe)) return;
  const resources = path.join(path.dirname(exe), "resources");
  let names = [];
  try { names = fs.readdirSync(resources); } catch { return; }
  for (const name of names) {
    if (!name.startsWith("app.dshpurge-prev")) continue;
    try { removeTreeNoFollowSync(path.join(resources, name), { fs }); } catch { /* 旧目录删不掉不影响新版本 */ }
  }
}

/** Windows Script Host 无 BOM 时按系统 ANSI 读文件。中文路径写成 \uXXXX，整份脚本保持 ASCII。 */
/** @param {unknown} value @returns {string} */
export function wshLiteral(value) {
  return JSON.stringify(String(value ?? "")).replace(/[\u007f-\uffff]/g, (ch) => {
    return "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0");
  });
}

/** @param {unknown} source @returns {boolean} */
export function isWshAscii(source) {
  const text = String(source || "");
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}
