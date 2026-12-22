#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/rebuild-manifest.mjs");
/**
 * rebuild-manifest.mjs —— 只重建 MANIFEST.json（不打包、不改 README、不动版本号）。
 *
 * 文件清单与哈希口径与 scripts/release.mjs 的打包阶段完全一致：目录遍历 + install-exclude 黑名单过滤，
 * 每文件 sha256，MANIFEST 自身不列。
 *
 * 第 4 轮修：以前优先 `git ls-files`，只列已 tracked 的文件。工作树里新增但还没 `git add`
 * 的模块（lib/startup-selfcheck.js、lib/http-guard.js、新增的 test/regression/*.test.mjs 等）
 * 会被静默漏掉 —— 清单看着「一致」，包里却少文件。改为与 release 同口径的目录遍历，
 * 这样「没 add 也照样进清单」，不发版也能自查。
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isInstallExcluded } from "../lib/install-exclude.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = /** @type {{name:string, version?:string}} */ (
  JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"))
);
const VERSION = String(pkg.version || "0.0.0");

/** @param {string} rel @returns {boolean} */
function isDenied(rel) {
  const isDir = rel.endsWith("/");
  return isInstallExcluded(isDir ? rel.slice(0, -1) : rel, isDir);
}

/** @returns {string[]} */
function listFiles() {
  /** @type {string[]} */
  const files = [];
  /** @param {string} dir */
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = path.relative(ROOT, path.join(dir, ent.name)).split(path.sep).join("/");
      if (ent.isDirectory()) {
        if (!isDenied(rel + "/")) walk(path.join(dir, ent.name));
      } else if (ent.isFile() && !isDenied(rel)) {
        files.push(rel);
      }
    }
  };
  walk(ROOT);
  return files.sort();
}

// 统一按 UTF-16 码元排序（语言规范确定，不依赖 readdir/平台），
// 派生出与目录遍历一致的键序，不产生跨平台无意义 diff。
const files = listFiles().sort();
if (!files.length) throw new Error("文件清单为空");
/** @type {Record<string, string>} */
const hashes = {};
for (const rel of files) {
  if (rel === "MANIFEST.json") continue;
  hashes[rel] = createHash("sha256").update(fs.readFileSync(path.join(ROOT, rel))).digest("hex");
}
fs.writeFileSync(
  path.join(ROOT, "MANIFEST.json"),
  JSON.stringify({ name: pkg.name, version: VERSION, files: hashes }, null, 2) + "\n",
  "utf8",
);
console.log(`MANIFEST 已重建：${Object.keys(hashes).length} 个文件（version ${VERSION}）`);
