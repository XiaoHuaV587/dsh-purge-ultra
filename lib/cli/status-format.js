/**
 * CLI 状态输出的纯格式化辅助。
 *
 * 这里不读 globalThis、不碰文件系统；由 bin/purge-ultra.js 采集全局暂存标记后传入。
 */

/**
 * 宿主探测只找到暂存副本时，追加到 --status 输出里的提示行。
 * @param {unknown} kind
 * @param {string} [where]
 * @returns {string[]}
 */
export function stagingHintLines(kind, where = "") {
  /** @type {string[]} */
  const out = [];
  if (!kind) return out;
  const label = kind === "matrix" ? "scripts/matrix.mjs 的多版本预检缓存（%TEMP%/purge-ultra-matrix-cache）"
    : kind === "bkhost" ? "安装器打补丁时的宿主暂存（%TEMP%/bkhost-*）"
    : kind === "release" ? "release.mjs 的打包暂存（%TEMP%/purge-ultra-rel-*）"
    : "临时目录里的宿主副本";
  out.push("  ! 没有定位到真宿主，只找到 " + label);
  if (where) out.push("    找到的副本：" + where);
  out.push("    fix: 用 --ai-base <真宿主 @deepseek-ai 目录> 或设 DSH_BASE 指过去（--status 也认这个参数）");
  return out;
}
