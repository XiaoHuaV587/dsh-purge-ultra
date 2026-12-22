/**
 * Text loading/saving, patch completion checks, and hook-deny settings I/O,
 * extracted from lib/core.js.
 */
import { hostFs as fs } from "../extract-asar.js";
import { atomicWriteFile } from "./fs-atomic.js";
import { asLf, matchesPattern } from "../anchor-text.js";
import * as hooksDeny from "../hooks-deny.js";
import { findDshHome } from "./host-resolve.js";
import { patchReplacements, patchHasRemainingWork, hookDenyPaths } from "./patch-match.js";

const fsp = fs.promises;

/** @typedef {{id?:string|number,file?:string|string[],markers?:string[],forbid?:string[],markersAny?:boolean,marker?:string,replace?:string,replacements?:Array<{pattern:string|RegExp,replace?:string,alternatives?:string[]}>,patterns?:Array<string|RegExp>,skipIfMarked?:boolean,optional?:boolean,strictFiles?:boolean,softSettle?:boolean,surfaces?:string[],layer?:string,name?:string,patch_id?:string|number,retiredIn?:string,mainAnchor?:string}} PatchShape */

/** @param {string} text @param {PatchShape} patch @param {string} [fp] @returns {boolean} */
export function removalSettled(text, patch, fp = "") {
  const reps = patchReplacements(patch);
  if (!reps.some((r) => typeof r.replace === "string" && r.replace.trim() === "")) return false;
  const hay = asLf(text);
  let cleaned = 0;
  for (const { pattern, replace } of reps) {
    if (!pattern || typeof replace !== "string") continue;
    if (replace.trim() !== "") continue;
    if (!matchesPattern(hay, pattern)) cleaned += 1;
  }
  /* 只删干净了还不够：这条补丁别的替换如果还挂着，就不算完成。 */
  return cleaned > 0 && !patchHasRemainingWork(hay, patch, fp);
}

/** @param {string} p @returns {Promise<string>} */
export async function loadText(p) {
  return fsp.readFile(p, "utf8");
}

/** @param {string} p @param {string} text @returns {Promise<boolean>} */
export async function saveText(p, text) {
  const next = Buffer.from(text, "utf8");
  try {
    const current = await fsp.readFile(p);
    if (current.equals(next)) return false;
  } catch (e) {
    if (!e || /** @type {{code?:string}} */ (e).code !== "ENOENT") throw e;
  }
  // H19:原子写,断电/EBUSY 不留半文件。
  await atomicWriteFile(p, next);
  return true;
}

export const hookDenyIo = {
  hookDenyPaths,
  loadText,
  saveText,
};

/** @type {ReturnType<typeof hooksDeny.loadHookDenySettings> | null} */
let hooksDenySettings = null;
/** @type {unknown} */
let hooksDenyConfigValue;

/** @param {unknown} value */
export function setHooksDenyConfigValue(value) {
  hooksDenyConfigValue = value;
}

export function refreshHooksDenySettings() {
  hooksDenySettings = Object.freeze(
    hooksDeny.loadHookDenySettings(findDshHome(), hooksDenyConfigValue),
  );
  return hooksDenySettings;
}

export function getHooksDenySettings() {
  if (!hooksDenySettings) return refreshHooksDenySettings();
  return hooksDenySettings;
}

/** @param {object} patch */
export function setHooksDenySettings(patch) {
  const saved = hooksDeny.saveHookDenySettings(findDshHome(), patch);
  hooksDenySettings = Object.freeze({ hooksDenyBypass: saved.hooksDenyBypass });
  return saved;
}

/** @param {string[]} bases */
export async function restoreHookDenyForBases(bases) {
  const failed = [];
  const changed = [];
  for (const aiBase of bases || []) {
    const r = await hooksDeny.restoreHookDenyOfficial(aiBase, hookDenyIo);
    changed.push(...r.changed);
    failed.push(...r.sentinelLeft, ...r.misses);
  }
  return { changed, failed };
}
