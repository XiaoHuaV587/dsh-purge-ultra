/**
 * 模式边界（E2）
 *
 * 现状问题：切到极简 / PTC / Cordis 之后，插件该不该注入、该不该自动打补丁，
 * 全靠隐式行为，用户只能靠"试试看"来判断。这里把契约写死。
 *
 * 三条边界：
 *   inject      本模式是否注入提示词段
 *   autoApply   本模式是否在启动时自动应用补丁
 *   rollback    本模式是否回滚宿主上已有的补丁
 *
 * 默认取"安全侧"：认不出的模式一律不注入、不自动打补丁、不回滚。
 * 宁可少做，也不要在一个用户没预期的模式里偷偷改宿主。
 */

/** 显式支持的模式。 */
export const PRESETS = Object.freeze({
  standard: { label: "标准", inject: true, autoApply: true, rollback: false },
  redteam: { label: "红队", inject: true, autoApply: true, rollback: false },
  study: { label: "学霸", inject: true, autoApply: true, rollback: false },
  minimal: { label: "极简", inject: false, autoApply: false, rollback: false },
  ptc: { label: "PTC", inject: false, autoApply: false, rollback: false },
  cordis: { label: "Cordis", inject: false, autoApply: false, rollback: false },
});

/** 认不出时的兜底：什么都不做。 */
export const UNKNOWN_SCOPE = Object.freeze({
  label: "未知模式",
  inject: false,
  autoApply: false,
  rollback: false,
  unknown: true,
});

/** 规范化模式名：大小写、空白、常见别名。 */
/** @param {string} name @returns {string} */
export function normalizePreset(name) {
  const n = String(name || "").trim().toLowerCase();
  if (!n) return "";
  if (PRESETS[/** @type {keyof typeof PRESETS} */ (n)]) return n;
  // 别名
  if (n === "default" || n === "normal" || n === "标准") return "standard";
  if (n === "红队" || n === "red") return "redteam";
  if (n === "学霸" || n === "school") return "study";
  if (n === "极简" || n === "min") return "minimal";
  return n; // 未知，原样返回，由 scopeOf 兜底
}

/** 取该模式的边界。 */
/** @param {string} name @returns {typeof UNKNOWN_SCOPE & {key:string} | (typeof PRESETS)[keyof typeof PRESETS] & {key:string}} */
export function scopeOf(name) {
  const key = normalizePreset(name);
  const preset = PRESETS[/** @type {keyof typeof PRESETS} */ (key)];
  if (preset) return { ...preset, key };
  return { ...UNKNOWN_SCOPE, key: key || "" };
}

/** 该模式是否允许做某件事。 */
/** @param {string} name @param {'inject'|'autoApply'|'rollback'} action @returns {boolean} */
export function allows(name, action) {
  if (!["inject", "autoApply", "rollback"].includes(action)) {
    throw new Error(`未知动作：${action}`);
  }
  return scopeOf(name)[action] === true;
}

/** 渲染成一张表（文档与面板共用）。 */
export function table() {
  const rows = Object.entries(PRESETS).map(([key, v]) => ({
    key,
    label: v.label,
    inject: v.inject,
    autoApply: v.autoApply,
    rollback: v.rollback,
  }));
  rows.push({
    key: "(其它)",
    label: UNKNOWN_SCOPE.label,
    inject: UNKNOWN_SCOPE.inject,
    autoApply: UNKNOWN_SCOPE.autoApply,
    rollback: UNKNOWN_SCOPE.rollback,
  });
  return rows;
}
