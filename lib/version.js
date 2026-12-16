/**
 * 版本比较的唯一实现。
 *
 * 以前有三套：install.mjs 的 cmpVer、update.js 的 versionIsNewer、redteam/ui.js 的 versionLess。
 * 修一处漏两处是必然（曾经只修了安装器一处，另外两处仍把 beta.9 判成比 beta.10 新）。
 */

/** @param {unknown} input @returns {{core: [number, number, number], pre: string}|null} */
export function parseVersion(input) {
  const raw = String(input || "").trim().replace(/^v/i, "");
  /* prerelease 和 build metadata 分开抓：build（+meta）按 semver 不参与优先级比较。
     以前 `(?:[-+](.+))?` 混抓再 split("+")，于是 `1.1.0+meta` 的 pre 被当成 "meta"，
     compareVersions("1.1.0+meta","1.1.0") = -1 —— 违反 semver，
     版本闸门会把同版本带 build 标记的包误判成降级。 */
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw);
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ? m[4] : "",
  };
}

/** a<b → -1，相等 → 0，a>b → 1；**任一侧无法解析 → null**。
 *  第 3 轮审查 H5：以前解析失败返回 0（"当作相同"），于是 `1.3`、`dev`、`abc` 这些
 *  坏版本号会被当成"同版本"直接放行，降级保护与"别覆盖本地修补版"两把闸门同时失效。
 *  现在把"比不出来"和"一样"分开表达，由调用方 fail-closed。 */
/** @param {unknown} a @param {unknown} b @returns {-1|0|1|null} */
export function compareVersions(a, b) {
  const A = parseVersion(a);
  const B = parseVersion(b);
  if (!A || !B) return null;
  for (let i = 0; i < 3; i += 1) {
    if (A.core[i] !== B.core[i]) return A.core[i] < B.core[i] ? -1 : 1;
  }
  if (A.pre === B.pre) return 0;
  if (!A.pre) return 1;   // 正式版 > 预发布
  if (!B.pre) return -1;
  /* 第 4 轮 P2：semver 预发布标识符只按「.」分隔，`alpha-1` 是一个整体标识符。
     以前按 /[.-]/ 再拆，把含字母的标识符拆成纯数字段，数字/字母优先级判错。 */
  const pa = A.pre.split(".").filter(Boolean);
  const pb = B.pre.split(".").filter(Boolean);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
      continue;
    }
    if (nx !== ny) return nx ? -1 : 1;   // 数字段优先级低于字母段
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** @param {unknown} remote @param {unknown} local @returns {boolean} */
export function versionIsNewer(remote, local) {
  if (!remote) return false;
  if (!local) return true;
  /* 比不出来（坏版本号）时不能说"有更新"，否则会静默覆盖本地修补版。 */
  const cmp = compareVersions(remote, local);
  return cmp === null ? false : cmp > 0;
}
