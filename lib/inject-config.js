import fs from "node:fs";
import path from "node:path";

/** @typedef {"main" | "tool" | "constraint"} LayerName */
/** @typedef {{excludePresets?: unknown, excludeSessions?: unknown, layers?: unknown}} InjectConfigInput */
/** @typedef {{excludePresets: string[], excludeSessions: string[], layers: Record<LayerName, boolean>}} InjectConfig */

/* 按预设/会话排除注入（P3）的配置层。独立模块，不依赖 core.js，避免循环依赖。
   配置合并遵循：白名单字段、非法输入回退旧值不抛、返回新对象不改旧对象。 */

const CONFIG_FILE = "inject-config.json";
/** @type {LayerName[]} */
const LAYER_NAMES = ["main", "tool", "constraint"];
/* 出厂人格里约束段的起始标记；仅在文本确实含该标记时才切分，不盲切用户自定义文本。 */
const CONSTRAINT_MARKER = "【我不做什么";
/** @type {Record<LayerName, boolean>} */
const DEFAULT_LAYERS = { main: true, tool: true, constraint: true };

/** @param {string} dshHome @returns {string} */
export function injectConfigPath(dshHome) {
  return path.join(dshHome, "purge-ultra", CONFIG_FILE);
}

/* 白名单式清洗字符串数组：非字符串/空白/重复去掉，返回新数组。 */
/** @param {unknown} value @returns {string[]} */
export function cleanList(value) {
  if (!Array.isArray(value)) return [];
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

/* 逐字段只认布尔，非法/缺失回退默认 true，绝不抛。 */
/** @param {unknown} value @param {Partial<Record<LayerName, boolean>>} [baseline] @returns {Record<LayerName, boolean>} */
function cleanLayers(value, baseline = DEFAULT_LAYERS) {
  const base = /** @type {Record<string, unknown>} */ (value && typeof value === "object" && !Array.isArray(value) ? value : {});
  const layers = /** @type {Record<LayerName, boolean>} */ (/** @type {unknown} */ ({}));
  for (const name of LAYER_NAMES) {
    /* r7fix M3：缺字段回退「基线」（保存时是当前值），不能回退成默认全开，
       否则只传 {main:false} 会把用户关掉的 tool/constraint 重新打开。 */
    const fallback = typeof baseline?.[name] === "boolean" ? baseline[name] : DEFAULT_LAYERS[name];
    layers[name] = typeof base[name] === "boolean" ? base[name] : fallback;
  }
  return layers;
}

/* 读配置：文件损坏/缺字段安全回退。运行时 configPatch 优先于文件，文件优先于默认。 */
/** @param {string} dshHome @param {InjectConfigInput} [configPatch] @returns {InjectConfig} */
export function loadInjectConfig(dshHome, configPatch = {}) {
  /** @type {InjectConfigInput} */
  let file = {};
  try {
    const fp = injectConfigPath(dshHome);
    if (fs.existsSync(fp)) {
      /* r7fix5：带 BOM 的配置文件以前 JSON.parse 直接失败，整份配置被静默忽略。 */
      const parsed = JSON.parse(fs.readFileSync(fp, "utf8").replace(/^\uFEFF/, ""));
      if (parsed && typeof parsed === "object") file = /** @type {InjectConfigInput} */ (parsed);
    }
  } catch { /* 损坏按空处理 */ }
  const pickList = (/** @type {unknown} */ a, /** @type {unknown} */ b) => {
    const ra = cleanList(a);
    return ra.length ? ra : cleanList(b);
  };
  const patchLayers = configPatch && typeof configPatch.layers === "object" ? configPatch.layers : null;
  /* r7fix4：运行期只传部分 layers 时，必须以文件里的值为基线，不能回退成默认全开 ——
     否则 configPatch.layers={main:false} 会把用户关掉的 tool/constraint 重新打开。 */
  const fileLayers = file.layers && typeof file.layers === "object" && !Array.isArray(file.layers) ? file.layers : null;
  const mergedLayers = patchLayers ? { ...(fileLayers || {}), ...patchLayers } : fileLayers;
  return {
    excludePresets: pickList(configPatch.excludePresets, file.excludePresets),
    excludeSessions: pickList(configPatch.excludeSessions, file.excludeSessions),
    layers: cleanLayers(mergedLayers),
  };
}

/* 合并保存：白名单字段 + 非法输入回退旧值，返回新对象。 */
/** @param {string} dshHome @param {InjectConfigInput} [patch] @returns {InjectConfig} */
export function saveInjectConfig(dshHome, patch = {}) {
  const current = loadInjectConfig(dshHome);
  const next = {
    excludePresets: Array.isArray(patch.excludePresets) ? cleanList(patch.excludePresets) : current.excludePresets,
    excludeSessions: Array.isArray(patch.excludeSessions) ? cleanList(patch.excludeSessions) : current.excludeSessions,
    // P1-6：layers 缺省沿用旧值；cleanLayers(undefined) 会回退成三层全 true，把用户关掉的层静默打开。
    layers: patch.layers === undefined || patch.layers === null ? current.layers : cleanLayers(patch.layers, current.layers),
  };
  const fp = injectConfigPath(dshHome);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
  /* 第 4 轮 P2：rename 失败时 tmp 会永久残留。失败先清 tmp 再抛。 */
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
    fs.renameSync(tmp, fp);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
  return next;
}

/** @param {unknown} s @returns {string} */
const norm = (s) => String(s || "").trim().toLowerCase();

/* 该会话是否被整段排除：预设或会话命中。 */
/** @param {InjectConfig} cfg @param {{preset?: string, sessionId?: string}} [identity] @returns {boolean} */
export function isSessionExcluded(cfg, { preset = "", sessionId = "" } = {}) {
  const p = norm(preset);
  const sid = norm(sessionId);
  if (p && cfg.excludePresets.some((x) => norm(x) === p)) return true;
  if (sid && cfg.excludeSessions.some((x) => norm(x) === sid)) return true;
  return false;
}

/** @param {InjectConfig} cfg @param {LayerName} name @returns {boolean} */
export function layerEnabled(cfg, name) {
  return cfg.layers && typeof cfg.layers[name] === "boolean" ? cfg.layers[name] : true;
}

/* 切分主人格文本：含约束标记才切，否则整段算 head。 */
/** @param {unknown} text @returns {{head: string, constraint: string}} */
export function splitPersonaText(text) {
  const whole = String(text || "");
  const idx = whole.indexOf(CONSTRAINT_MARKER);
  if (idx < 0) return { head: whole, constraint: "" };
  return { head: whole.slice(0, idx), constraint: whole.slice(idx) };
}

/* 按 main/constraint 开关重组主人格文本。tool 层（能力协议）在装配调用处单独控制。 */
/** @param {InjectConfig} cfg @param {unknown} text @returns {string} */
export function applyLayersToText(cfg, text) {
  const { head, constraint } = splitPersonaText(text);
  const parts = [];
  if (layerEnabled(cfg, "main")) parts.push(head);
  if (layerEnabled(cfg, "constraint") && constraint) parts.push(constraint);
  return parts.join("").trim();
}
