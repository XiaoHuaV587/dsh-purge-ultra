/**
 * CLI shim 回滚结果分类（纯函数）。
 *
 * 只有白名单里的状态算成功；no_backup 需要调用方再查源文件是否真的不带补丁标记；
 * error:... / *_skipped_symlink / 不认识的串一律算失败，交调用方计入退出码。
 */
const SHIM_REVERT_OK = new Set([
  "reverted",
  "reverted_legacy_in_bin",
  "reverted_symlink",
  "stripped_inject",
  "missing",
]);

/**
 * @param {unknown} status revertShim 返回的单项状态
 * @returns {"ok" | "check-patched" | "failed"}
 */
export function classifyShimRevertStatus(status) {
  const st = String(status == null ? "" : status);
  if (SHIM_REVERT_OK.has(st)) return "ok";
  if (st === "no_backup") return "check-patched";
  return "failed";
}
