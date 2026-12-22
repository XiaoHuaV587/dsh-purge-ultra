#!/usr/bin/env node
/**
 * 重新生成 MANIFEST.json（C5 配套）
 *
 * 改动任何文件后跑一次，否则 MANIFEST 校验会拒绝该版本。
 * 用法：node scripts/regen-manifest.mjs [--check]
 *   --check  不写盘，只报告是否有漂移（退出码 1 = 有漂移）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256File, walkFiles } from "../lib/source-integrity.js";
import { requireMain } from "./_entry.mjs";

requireMain(import.meta.url, "regen-manifest.mjs");

const ROOT = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const MANIFEST = path.join(ROOT, "MANIFEST.json");

/** 不进清单的路径：构建产物、本地改动、清单自身。 */
const EXCLUDE = [/^node_modules\//, /^\.git\//, /^dist\//, /^out\//, /\.dshpurge\.bak$/, /\.pre-[a-z]+$/, /^package-lock\.json$/, /^UPGRADE-REPORT-1\.4\.0-alpha\.\d+\.md$/, /(?:^|\/)(?:serial-output|test-output|coverage-baseline|coverage-target)\.log$/];

/** @type {{name:string, version:string, files:Record<string, string>}} */
const current = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
/** @type {Record<string, string>} */
const files = {};
for (const rel of walkFiles(ROOT)) {
  if (EXCLUDE.some((re) => re.test(rel))) continue;
  if (rel === "MANIFEST.json") continue;
  files[rel] = sha256File(path.join(ROOT, rel));
}

const next = { name: current.name, version: current.version, files };
const added = Object.keys(files).filter((f) => !(f in current.files));
const removed = Object.keys(current.files).filter((f) => !(f in files));
const changed = Object.keys(files).filter((f) => f in current.files && current.files[f] !== files[f]);

const check = process.argv.includes("--check");
if (check) {
  if (!added.length && !removed.length && !changed.length) {
    console.log(`MANIFEST 与磁盘一致（${Object.keys(files).length} 个文件）`);
    process.exit(0);
  }
  console.log(`MANIFEST 有漂移：新增 ${added.length} / 删除 ${removed.length} / 变更 ${changed.length}`);
  for (const f of [...added, ...removed, ...changed].slice(0, 20)) console.log(`  · ${f}`);
  process.exit(1);
}

fs.writeFileSync(MANIFEST, JSON.stringify(next, null, 2) + "\n");
console.log(`MANIFEST 已更新：${Object.keys(files).length} 个文件`);
if (added.length) console.log(`  新增 ${added.length}：${added.slice(0, 5).join(", ")}`);
if (removed.length) console.log(`  移除 ${removed.length}：${removed.slice(0, 5).join(", ")}`);
if (changed.length) console.log(`  变更 ${changed.length}：${changed.slice(0, 5).join(", ")}`);
