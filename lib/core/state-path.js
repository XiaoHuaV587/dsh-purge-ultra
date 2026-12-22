/**
 * Plugin state directory and normalized install-path comparison.
 */
import path from "node:path";
import { hostFs as fs } from "../extract-asar.js";
import { findDshHome } from "./host-resolve.js";

const STATE_DIR = "purge-ultra";

/** @param {string} a @param {string} b @returns {boolean} */
export function sameInstallPath(a, b) {
  if (!a || !b) return false;
  /** @param {string} p */
  const norm = (p) => path.normalize(String(p)).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

/** @param {string} [home] @returns {string} */
export function stateDir(home = findDshHome()) {
  const base = home || findDshHome();
  const target = path.join(base, STATE_DIR);
  try { fs.mkdirSync(target, { recursive: true }); } catch { /* caller decides fatal */ }
  return target;
}
