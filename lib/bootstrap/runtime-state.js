/**
 * Shared bootstrap runtime state used by the entry, gateway routes, and hooks.
 */

/** @type {any} */
let gatewayRuntime = null;
let webTreeReady = false;
let bootFullQuit = false;
/** @type {Record<string, unknown>|null} */
let watchdogStats = null;
let lastObservedSessionId = "";

export function getGatewayRuntime() { return gatewayRuntime; }
/** @param {any} gw */
export function setGatewayRuntime(gw) { gatewayRuntime = gw; }

export function isWebTreeReady() { return webTreeReady; }
/** @param {boolean} value */
export function setWebTreeReady(value) { webTreeReady = value; }

export function isBootFullQuit() { return bootFullQuit; }
/** @param {boolean} value */
export function setBootFullQuit(value) { bootFullQuit = value; }

export function getWatchdogStats() { return watchdogStats; }
/** @param {Record<string, unknown>|null} value */
export function setWatchdogStats(value) { watchdogStats = value; }

export function getLastObservedSessionId() { return lastObservedSessionId; }
/** @param {string} value */
export function setLastObservedSessionId(value) { lastObservedSessionId = value; }
