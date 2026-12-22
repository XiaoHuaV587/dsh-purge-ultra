/**
 * Shared patch-target state. Kept in its own module so targetFiles and
 * path guards can live in separate modules without losing the live binding.
 */
/** @type {string|null} */
export let _patchTargetAiBase = null;
/** @type {string|null} */
export let _lastPatchAiBase = null;

/** @param {string|null} value */
export function setPatchTargetAiBase(value) { _patchTargetAiBase = value; }
/** @param {string|null} value */
export function setLastPatchAiBase(value) { _lastPatchAiBase = value; }
