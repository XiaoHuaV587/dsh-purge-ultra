/**
 * File selection for the runtime-only package.
 * Keep this list in one place so packaging and regression tests agree.
 */

/** @param {string} rel */
export function isRuntimeFile(rel) {
  if (rel === "lib/redteam/client.js" || rel.startsWith("lib/redteam/client/")) return false;
  if ([
    "client.js", "cordis.patch.yml", "screenshots.json", "package.json",
    "install.mjs", "install.ps1", "install-for-ai.md", "LICENSE", "NOTICE.md",
    "scripts/setup.ps1", "scripts/redteam-setup.sh", "test/corpus/refusal-probes-164.json",
  ].includes(rel)) return true;
  return rel.startsWith("lib/") || rel.startsWith("bin/") || rel.startsWith("presets/") || rel.startsWith("skills/");
}
