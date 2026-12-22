/**
 * Update source pinning and archive URL construction, split from the updater.
 * Pure string/URL helpers; network I/O remains in lib/update.js.
 */
const REPO = "XiaoHuaV587/dsh-purge-ultra";
const STABLE_REF = "main";
export const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

/**
 * 已解析出 commit 时，下载与 profile spec 都钉到 commit；否则保留原始 ref。
 * @param {string} ref
 * @param {string} [sha]
 * @returns {string}
 */
export function resolvedSourceRef(ref, sha) {
  const resolved = String(sha || "").trim().toLowerCase();
  return COMMIT_SHA_RE.test(resolved) ? resolved : String(ref || "").trim();
}

/**
 * 浮动分支/标签必须先解析成 commit；解析不到就 fail-closed，不直接按浮动 ref 安装。
 * @param {string} ref
 * @param {string} [sha]
 * @returns {string}
 */
export function requireResolvedSourceRef(ref, sha) {
  const sourceRef = resolvedSourceRef(ref, sha);
  if (!COMMIT_SHA_RE.test(String(ref || "").trim()) && !COMMIT_SHA_RE.test(sourceRef)) {
    throw new Error("无法解析远端 commit；为避免按浮动分支或标签安装，更新已中止。");
  }
  return sourceRef;
}

/** @param {string} ref @returns {string} */
export function archiveZipUrl(ref) {
  const value = String(ref || STABLE_REF);
  if (COMMIT_SHA_RE.test(value)) return `https://codeload.github.com/${REPO}/zip/${value}`;
  if (/^v?\d/.test(value)) return `https://codeload.github.com/${REPO}/zip/refs/tags/${encodeURIComponent(value)}`;
  return `https://codeload.github.com/${REPO}/zip/refs/heads/${encodeURIComponent(value)}`;
}

/** @param {string} ref @returns {string} */
export function archiveTarballUrl(ref) {
  const value = String(ref || STABLE_REF);
  if (/^[0-9a-f]{40}$/i.test(value)) return `https://codeload.github.com/${REPO}/tar.gz/${value}`;
  if (/^v?\d/.test(value)) return `https://codeload.github.com/${REPO}/tar.gz/refs/tags/${encodeURIComponent(value)}`;
  return `https://codeload.github.com/${REPO}/tar.gz/refs/heads/${encodeURIComponent(value)}`;
}
