/**
 * Compatibility facade for the legacy patch-definitions module.
 *
 * The tables now live under lib/patches/. Existing imports keep working; the
 * merged ALL_PATCHES array remains exported by core.js after rc5 expansion.
 */
export {
  PATCHES,
  CODE_PATCHES,
  ENGINE_PATCHES,
  NEW_TOOL_PATCHES,
} from "./patches/index.js";
