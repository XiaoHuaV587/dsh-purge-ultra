import fs from "node:fs";
import path from "node:path";

export const CLIENT_PART_FILES = [
  "index.js",
  "styles.js",
  "api-client.js",
  "state.js",
  "ui-helpers.js",
  "components-assets.js",
  "components-findings.js",
  "components-knowledge.js",
  "components-score.js",
  "entry.js",
];

/** @param {string} root */
export function readClientSource(root) {
  const dir = path.join(root, "lib", "redteam", "client");
  return CLIENT_PART_FILES.map((name) => fs.readFileSync(path.join(dir, name), "utf8")).join("");
}
