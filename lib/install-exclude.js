import path from "node:path";

/*
 * 复制到安装目录时的排除口径：与 pack-release 的 DENY 规则 + .gitignore 对齐。
 * 凭据 / 锁定 / 备份 / 台账类文件一律不落地，避免 key 填好后随重装扩散到 plugins 目录。
 * 纯逻辑、无副作用，可被 install.mjs 与测试直接引用。
 */
export const INSTALL_EXCLUDE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "purge-ultra-backups",
  ".scratch",
]);

export const INSTALL_EXCLUDE_FILES = new Set([
  ".DS_Store",
  "package-lock.json",
  "eval-results.json",
  "PATCH-NOTES.md",
  "CHANGES-ALL.md",
  "release-notes.md.bak",
]);

export function isInstallExcluded(rel, isDir) {
  const norm = String(rel).split(path.sep).join("/");
  const base = path.basename(norm);
  if (isDir && INSTALL_EXCLUDE_DIRS.has(base)) return true;
  if (!isDir && INSTALL_EXCLUDE_FILES.has(base)) return true;
  if (/\.(bak|dshpurge\.bak|log)$/i.test(norm)) return true;
  if (/^\.env($|\.)/i.test(norm)) return true;
  if (/^purge-ultra-开发台账/i.test(norm)) return true;
  if (norm === "test/.eval-keys.json") return true;
  if (norm === "test/eval-runs" || norm.startsWith("test/eval-runs/")) return true;
  return false;
}
