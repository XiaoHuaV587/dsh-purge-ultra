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
  /* 第 6 轮 C4：out/ 是导出/生成物的落地目录（AGENTS.md、CLAUDE.md、system-prompt.txt…），
     属于本机构建产物，不能跟着安装包扩散，也不能进 MANIFEST。 */
  "out",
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

/** @param {string} rel @param {boolean} isDir @returns {boolean} */
export function isInstallExcluded(rel, isDir) {
  const norm = String(rel).replaceAll("\\", "/");
  const base = path.basename(norm);
  // Linked worktrees store .git as a file rather than a directory.
  if (base === ".git") return true;
  if (isDir && INSTALL_EXCLUDE_DIRS.has(base)) return true;
  if (!isDir && INSTALL_EXCLUDE_FILES.has(base)) return true;
  if (/\.(bak|dshpurge\.bak|log)$/i.test(norm)) return true;
  // P2-5：按 basename 判，锚在开头（norm）会漏掉 lib/.env、config/.env.production 这类子目录凭据。
  if (/^\.env($|\.)/i.test(base)) return true;
  if (/^purge-ultra-开发台账/i.test(norm)) return true;
  if (norm === "test/.eval-keys.json") return true;
  if (norm === "test/eval-runs" || norm.startsWith("test/eval-runs/")) return true;
  if (/^UPGRADE-REPORT-1\.4\.0-alpha\.\d+\.md$/.test(norm)) return true;
  return false;
}
