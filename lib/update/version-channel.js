/**
 * Update-channel/version selection helpers, split out of the update orchestrator.
 * Pure functions only: no filesystem, network, or process side effects.
 */
import { versionIsNewer as cmpNewer } from "../version.js";

/** @typedef {{version?: string, ref?: string, id?: string, channel?: string, sha?:string, label?:string, kind?:string, [key: string]: unknown}} VersionEntry */

/** @param {unknown} value @returns {"stable" | "beta"} */
export function normalizeChannel(value) {
  /* trim 不能少：手改 channel.json 写成 "beta " / " BETA" 时，以前会静默回落到 stable，
     而且文件不被纠正，用户以为自己在测试通道上。 */
  return String(value || "").trim().toLowerCase() === "beta" ? "beta" : "stable";
}

/** @param {string | null | undefined} name @returns {boolean} */
export function isBetaName(name) {
  return /(?:^|[-._])(beta|rc|pre|preview|test)(?:\d|$|[-._])/i.test(String(name || ""));
}

/** @param {VersionEntry | null | undefined} item @returns {boolean} */
export function withdrawnVersion(item) {
  const text = [item?.version, item?.ref, item?.id].filter(Boolean).join(" ");
  return /(?:^|[\sv])1\.1\.11-beta/i.test(String(text).replace(/^v/i, " "));
}

/** @param {string} raw @returns {{core: number[], pre: string}} */
export function splitVersion(raw) {
  const text = String(raw || "").trim().replace(/^v/i, "");
  const cut = text.split("-");
  const core = String(cut[0] || "").split(".").map((n) => parseInt(n, 10) || 0);
  return { core: [core[0] || 0, core[1] || 0, core[2] || 0], pre: cut.slice(1).join("-") };
}

/** @param {string} remote @param {string} local @returns {boolean} */
export function versionIsNewer(remote, local) {
  /* 统一走 lib/version.js：以前这里是字符串比较，beta.9 会被判成比 beta.10 新（N-06）。 */
  return cmpNewer(remote, local);
}

/** @param {VersionEntry[]} versions @returns {string} */
export function latestStableVersion(versions) {
  let best = "";
  for (const item of versions || []) {
    if (!item || item.channel === "beta") continue;
    const ver = String(item.version || "").replace(/^v/i, "");
    if (!/^\d+\.\d+\.\d+/.test(ver) || isBetaName(ver)) continue;
    if (!best || versionIsNewer(ver, best)) best = ver;
  }
  return best;
}

/** 测试通道只认 beta 分支头。旧的 beta/rc/pre 标签不列出。 */
/** @param {VersionEntry | null | undefined} item @param {string} [_stableVersion] @param {string} [betaRef] @returns {boolean} */
export function hideListedVersion(item, _stableVersion = "", betaRef = "beta") {
  if (!item || withdrawnVersion(item)) return true;
  if (item.ref === betaRef && item.channel === "beta") return false;
  return item.channel === "beta" || isBetaName(item.version) || isBetaName(item.ref) || isBetaName(item.id);
}
