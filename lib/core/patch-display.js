/**
 * Patch display grouping and status rollup helpers, extracted from lib/core.js.
 */
import { ALL_PATCHES, patchAppliesHere } from "../core.js";

/** @typedef {{pattern:string|RegExp,replace:string}} PatchReplacement */
/** @typedef {{id?:string|number,patch_id?:string|number,replacements?:PatchReplacement[],markers?:string[],[key:string]:unknown}} PatchDefinition */
/** @typedef {{id:number,layer?:string,replacements?:PatchReplacement[],markers?:string[]}} DisplayPatchDefinition */
/** 同一条清洗的升级链。Apply 仍按 ALL_PATCHES 全打，只有清洗页 / 计数展示合成一行。 */
export const PATCH_DISPLAY_GROUPS = {
  disclaimer: [1, 2, 3],
  approval_sentence: [5, 11, 12],
  approval_policy: [8, 9, 10],
  desktop_update: [45, 46],
  desktop_close: [83, 84],
  followup: [85, 86],
  hang: [87, 88],
  hooks_deny: [30, 31],
  hooks_steer: [64, 65],
};

/** @type {Map<number,string>} */
const DISPLAY_GROUP_BY_ID = new Map();
for (const [key, ids] of Object.entries(PATCH_DISPLAY_GROUPS)) {
  for (const id of ids) DISPLAY_GROUP_BY_ID.set(id, key);
}

/* partial：多文件补丁只落地一部分。算软通过（宿主能起），但面板要能看出来，
   不能混进 skipped 里被当成"本版不需要"。 */
/* partial 不进 SKIP：否则 every(SKIP) 先把它判成 skipped，
   正是注释说的"不能混进 skipped"。它单独成一档。 */
const DISPLAY_SKIP = new Set(["skipped", "missing_file", "off"]);
const DISPLAY_DONE = new Set(["applied", "already"]);

/** @param {string[]} statuses @returns {string} */
export function rollupDisplayStatus(statuses) {
  const list = (statuses || []).filter(Boolean);
  if (list.length === 0) return "skipped";
  if (list.some((s) => s === "pending")) return "pending";
  if (list.some((s) => s === "unmatched")) return "unmatched";
  if (list.every((s) => DISPLAY_SKIP.has(s))) return "skipped";
  /* 有 partial 但没有任何真正 applied → 报 partial，别混进 skipped。 */
  if (list.every((s) => s === "partial")) return "partial";
  if (list.some((s) => DISPLAY_DONE.has(s))) return "applied";
  if (list.some((s) => s === "partial")) return "partial";
  return "skipped";
}

/** @param {DisplayPatchDefinition[]} [patches] @param {Record<number,string>} [patch_status] @param {"web"|"desktop"|"gui"|"tui"} [surface] */
export function groupPatchesForDisplay(patches = ALL_PATCHES, patch_status = {}, surface) {
  /** @type {Map<string,{lead:DisplayPatchDefinition,ids:number[],statuses:string[]}>} */
  const buckets = new Map();
  for (const p of patches) {
    if (!patchAppliesHere(p, surface)) continue;
    const st = patch_status[p.id];
    if (!st || st === "na") continue;
    const key = DISPLAY_GROUP_BY_ID.get(p.id) || `solo:${p.id}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { lead: p, ids: [], statuses: [] };
      buckets.set(key, bucket);
    }
    bucket.ids.push(p.id);
    bucket.statuses.push(st);
    if (p.id < bucket.lead.id) bucket.lead = p;
  }
  return [...buckets.values()]
    .sort((a, b) => a.lead.id - b.lead.id)
    .map((bucket) => ({
      id: bucket.lead.id,
      ids: bucket.ids,
      layer: bucket.lead.layer || "",
      status: rollupDisplayStatus(bucket.statuses),
    }));
}

/** @param {Array<{status?:string,st?:string}>} rows */
export function tallyDisplayPatches(rows) {
  const out = { applied: 0, pending: 0, unmatched: 0, skipped: 0, partial: 0, total: 0, ready: 0 };
  for (const row of rows || []) {
    const st = row.status || row.st;
    out.total += 1;
    if (st === "applied" || st === "already") {
      out.applied += 1;
      out.ready += 1;
    } else if (st === "pending") out.pending += 1;
    else if (st === "unmatched") out.unmatched += 1;
    else if (st === "partial") {
      /* 半套落地：宿主能启动（算 ready），但绝不能混进 skipped —— 面板会显示"全部跳过"，
         用户以为没问题，实际还有文件没打上。 */
      out.partial += 1;
      out.ready += 1;
    } else {
      out.skipped += 1;
      out.ready += 1;
    }
  }
  return out;
}
