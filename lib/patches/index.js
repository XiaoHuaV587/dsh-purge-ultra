/**
 * Patch data tables grouped by layer/type.
 *
 * The merged ALL_PATCHES array stays owned by core.js because it is produced
 * by mergeRc5Variants; exporting a second unmerged ALL_PATCHES here would make
 * imports ambiguous.
 */
export { PATCHES } from "./patches.js";
export { CODE_PATCHES } from "./code-patches.js";
export { ENGINE_PATCHES } from "./engine-patches.js";
export { NEW_TOOL_PATCHES } from "./new-tool-patches.js";
