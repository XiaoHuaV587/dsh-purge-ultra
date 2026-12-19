/**
 * 重锚覆盖（C1）—— 第一版只做减法
 *
 * 宿主换版后补丁表里的 needle 会漂移，现有实现只能等作者改 lib/core.js。
 * 这里允许用户在 $DSH_HOME/purge-reanchor.json 里做两件事：
 *
 *   { "obsolete": [4, 71],           // 该补丁本轮不适用 → 显示 na
 *     "drop": { "36": [0, 1] } }     // 删掉某条补丁里的第 0、1 个替换项
 *
 * **刻意不支持 patterns（改写 needle）。** 那是唯一能把宿主文件改烂的能力：
 * 一条太泛的 needle 会被「替换所有出现」。等减法这一版跑稳再谈。
 *
 * 覆盖文件是外部输入：整段 try 包裹，任何字段类型错误 → 整份忽略，
 * 静默回退到原补丁表，绝不让它把模块加载搞挂。
 */
import fs from "node:fs";
import path from "node:path";

export const REANCHOR_FILE = "purge-reanchor.json";

/** @typedef {{ok:boolean,obsolete:Set<number>,drop:Map<number,number[]>,warnings:string[]}} ReanchorConfig */
/** @typedef {Record<string,unknown> & {id?:string|number,surfaces?:string[],reanchored?:string,replacements?:unknown[],patches?:unknown[],pairs?:unknown[]}} ReanchorPatch */

/** @param {string} home @returns {string} */
export function reanchorPath(home) {
  return path.join(home, REANCHOR_FILE);
}

/** @param {unknown} v @returns {number[]|null} */
const asIntList = (v) => {
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const x of v) {
    const n = Number(x);
    if (!Number.isInteger(n) || n < 0) return null;
    out.push(n);
  }
  return out;
};

/**
 * 读取并校验覆盖文件。
 * @returns {{ok:boolean, obsolete:Set<number>, drop:Map<number,number[]>, warnings:string[]}}
 */
/** @param {string} home @returns {ReanchorConfig} */
export function loadReanchor(home) {
  const empty = /** @type {ReanchorConfig} */ ({ ok: false, obsolete: new Set(), drop: new Map(), warnings: [] });
  const fp = reanchorPath(home);
  let raw;
  try {
    raw = fs.readFileSync(fp, "utf8");
  } catch {
    return empty; // 没有文件是正常情况
  }
  try {
    const cfg = /** @type {{obsolete?:unknown,drop?:unknown,patterns?:unknown,patchReplacements?:unknown}} */ (JSON.parse(raw));
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
      return { ...empty, warnings: ["覆盖文件不是对象，整份忽略"] };
    }
    /** @type {string[]} */
    const warnings = [];

    /** @type {number[]} */
    let obsolete = [];
    if (cfg.obsolete !== undefined) {
      const list = asIntList(cfg.obsolete);
      if (!list) return { ...empty, warnings: ["obsolete 必须是整数数组，整份忽略"] };
      obsolete = list;
    }

    /** @type {Map<number,number[]>} */
    const drop = new Map();
    if (cfg.drop !== undefined) {
      if (!cfg.drop || typeof cfg.drop !== "object" || Array.isArray(cfg.drop)) {
        return { ...empty, warnings: ["drop 必须是对象，整份忽略"] };
      }
      for (const [k, v] of Object.entries(cfg.drop)) {
        const id = Number(k);
        if (!Number.isInteger(id) || id < 0) return { ...empty, warnings: [`drop 的键非法：${k}，整份忽略`] };
        const list = asIntList(v);
        if (!list) return { ...empty, warnings: [`drop["${k}"] 必须是整数数组，整份忽略`] };
        drop.set(id, list);
      }
    }

    if (cfg.patterns !== undefined || cfg.patchReplacements !== undefined) {
      warnings.push("patterns / patchReplacements 本版不支持，已忽略（只做减法）");
    }

    return { ok: true, obsolete: new Set(obsolete), drop, warnings };
  } catch (e) {
    return { ...empty, warnings: [`覆盖文件解析失败，整份忽略：${String(e && /** @type {{message?:string}} */ (e).message || e).slice(0, 60)}`] };
  }
}

/** 一条补丁的替换项数组字段名在不同版本里可能是 replacements / patches / pairs。 */
/** @param {ReanchorPatch} patch @returns {"replacements"|"patches"|"pairs"|null} */
function replaceListOf(patch) {
  for (const k of /** @type {Array<"replacements"|"patches"|"pairs">} */ (["replacements", "patches", "pairs"])) {
    if (Array.isArray(patch?.[k])) return k;
  }
  return null;
}

/**
 * 把覆盖应用到补丁数组上，返回新数组（不修改入参）。
 * - drop：删掉指定下标的替换项
 * - obsolete：把补丁标成 surfaces=["__none__"]（沿用上游 na 的表达方式）
 */
/** @param {ReanchorPatch[]} patches @param {ReanchorConfig|null|undefined} cfg @returns {ReanchorPatch[]} */
export function applyReanchor(patches, cfg) {
  if (!Array.isArray(patches) || !cfg?.ok) return patches;
  const { obsolete, drop } = cfg;

  /** @type {ReanchorPatch[]} */
  const out = [];
  for (const p of patches) {
    if (!p || typeof p !== "object") {
      out.push(p);
      continue;
    }
    const id = Number(p.id);
    if (!Number.isInteger(id)) {
      out.push(p);
      continue;
    }

    if (obsolete.has(id)) {
      out.push({ ...p, surfaces: ["__none__"], reanchored: "obsolete" });
      continue;
    }

    const key = replaceListOf(p);
    const idxs = drop.get(id);
    if (!key || !idxs) {
      out.push(p);
      continue;
    }
    const kept = /** @type {unknown[]} */ (p[key]).filter((_, i) => !idxs.includes(i));
    out.push({ ...p, [key]: kept, reanchored: "drop" });
  }
  return out;
}

/** 汇总一行人类可读说明。 */
/** @param {ReanchorConfig|null|undefined} cfg @returns {string} */
export function describe(cfg) {
  if (!cfg?.ok) return cfg?.warnings?.length ? cfg.warnings.join("；") : "未启用";
  const parts = [];
  if (cfg.obsolete.size) parts.push(`obsolete ${cfg.obsolete.size} 条`);
  if (cfg.drop.size) parts.push(`drop ${cfg.drop.size} 条`);
  if (cfg.warnings.length) parts.push(`警告：${cfg.warnings.join("；")}`);
  return parts.length ? parts.join(" / ") : "已启用但内容为空";
}
