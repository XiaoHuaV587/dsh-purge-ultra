/**
 * Retirement and optional-patch metadata kept separate from the patch engine.
 *
 * This module contains declarative data only; no host probing, patching, file
 * mutation, or patch selection logic lives here. Keeping it isolated lets the
 * retirement rules be reviewed without loading the full `core.js` engine.
 *
 * @typedef {Object} RetiredPatchEntry
 * @property {Record<string, string>} retiredIn Map patch id to the first host
 *   version where the upstream target was removed or moved.
 * @property {ReadonlySet<string>} optionalPkgPatchIds Patch ids that depend on
 *   an optional host package; absence of that package is not a patch miss.
 */

/**
 * Patch ids retired because the upstream implementation was deleted or moved
 * in the listed host version.
 *
 * #57 intentionally stays absent: 0.2.3-alpha.2 has a new anchor in the
 * responses-shared optional-chain form, so marking it retired would hide an
 * applied patch.
 * @type {Record<string, string>}
 */
export const RETIRED_IN = {
  28: "0.2.2-rc.5", 30: "0.2.2-rc.5", 31: "0.2.2-rc.5",
  47: "0.2.2-rc.5", 49: "0.2.2-rc.5", 54: "0.2.2-rc.5",
  56: "0.2.2-rc.5", 64: "0.2.2-rc.5",
  65: "0.2.2-rc.5", 71: "0.2.2-rc.5", 76: "0.2.2-rc.5",
  77: "0.2.2-rc.5", 80: "0.2.2-rc.5",
  /* #24 has fetched:true by upstream since 0.2.3-alpha.2. The old
     fetch:false anchor cannot match; retire it instead of reporting a miss. */
  24: "0.2.3-alpha.2",
};

/**
 * Patches that only apply when an optional host package is installed.
 * @type {ReadonlySet<string>}
 */
export const OPTIONAL_PKG_PATCH_IDS = new Set(["28", "30", "31", "64", "65", "76"]);
