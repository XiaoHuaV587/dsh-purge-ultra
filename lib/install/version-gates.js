/**
 * 安装器的宿主版本门限纯函数。
 *
 * 这里只做版本判断，不读进程参数、不写文件、不退出进程；
 * 三档窗口的告警/退出编排仍留在 install.mjs，静态守卫锚点也在那里。
 */
import { compareVersions } from "../version.js";

/** 只支持运行时实际会用到的 >= / > / = / 精确版本。 */
/** @param {string} version @param {string} target @returns {boolean} */
export function satisfiesTarget(version, target) {
  const t = String(target || "").trim();
  if (!t) return true;
  const m = t.match(/^(>=|>|=)?\s*(.+)$/);
  if (!m) return true;
  const op = m[1] || ">=";
  const c = compareVersions(version, m[2]);
  if (c === null) return false;   // 版本号比不出来（dev/空/畸形）→ fail-closed，不放行
  if (op === ">=") return c >= 0;
  if (op === ">") return c > 0;
  if (op === "=") return c === 0;
  return true;
}

/**
 * above(limit) 的纯函数形态：宿主版本严格高于 limit，但不把同前缀的补丁版本算作超窗
 * （limit=0.2.2 时，0.2.2.x 不算超窗）。版本号比不出来时返回 false。
 * @param {string} hostVersion
 * @param {string} limit
 * @returns {boolean}
 */
export function isAboveVersionLimit(hostVersion, limit) {
  if (!hostVersion) return false;
  const v = String(hostVersion).replace(/^v/, "");
  const c = compareVersions(v, limit);
  /* 比不出来（坏版本号）不当作超窗：fail-closed，宁可少拦一次也不误伤 */
  return c !== null && c > 0 && !v.startsWith(limit + ".");
}
