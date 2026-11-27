#!/usr/bin/env node
/**
 * 提示词链一致性：lib/default-prompt-inject.md 是唯一手写源，
 * lib/asset-table.js 是它的密封副本（脚本生成，不手改）。
 *
 *   node scripts/prompt-sync.mjs --check   # 不一致就 exit 1（发布闸门用）
 *   node scripts/prompt-sync.mjs --write   # 由 md 重建 asset-table.js
 *
 * 为什么要有这条：md 改了却忘了重建，插件就会一直注入旧人格，
 * 而且运行时不报错、测试也不会红 —— 属于"静默跑旧版"。
 */
import { createRequire } from "node:module";
import fs from "node:fs";

const require = createRequire(import.meta.url);
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SRC = path.join(ROOT, "lib", "default-prompt-inject.md");
const TABLE = path.join(ROOT, "lib", "asset-table.js");
const argv = process.argv.slice(2);

/* 重建后必须重算 MANIFEST：asset-table 的密封字节每次都不同，
   不重算的话下一次 install 会以"内容不符"直接 exit 3（用户看到的是"包坏了"）。 */
function refreshManifest() {
  const mf = path.join(ROOT, "MANIFEST.json");
  if (!fs.existsSync(mf)) return false;
  const crypto = require("node:crypto");
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const files = {};
  const rec = (dir, rel = "") => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      const r = (rel ? rel + "/" : "") + e.name;
      if (/(^|\/)(\.git|node_modules|dist)(\/|$)/.test(r) || r === "MANIFEST.json" || /\.bak$/.test(r)) continue;
      if (e.isDirectory()) { rec(fp, r); continue; }
      files[r] = crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
    }
  };
  rec(ROOT);
  fs.writeFileSync(mf, JSON.stringify({ name: pkg.name, version: pkg.version, files }, null, 2) + "\n", "utf8");
  return Object.keys(files).length;
}

if (argv.includes("--write")) {
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "embed-default-prompt.mjs")], { cwd: ROOT, stdio: "inherit" });
  const n = refreshManifest();
  if (n) console.log(`✓ MANIFEST 已重算（${n} 个文件），install 不会再报"内容不符"`);
  process.exit(0);
}

const md = fs.readFileSync(SRC, "utf8");
const { openSlot } = await import(pathToFileURL(path.join(ROOT, "lib", "table-read.js")).href);
const slot = openSlot();

if (!slot) {
  console.error("✗ asset-table 解不开（表键或密文损坏）：" + TABLE);
  process.exit(1);
}
if (slot !== md) {
  console.error("✗ 提示词副本已漂移：lib/default-prompt-inject.md 与 lib/asset-table.js 不一致");
  console.error(`  md ${md.length} 字符 / 表 ${slot.length} 字符`);
  let i = 0;
  while (i < md.length && md[i] === slot[i]) i += 1;
  console.error(`  第一处差异在 ${i}：md=${JSON.stringify(md.slice(i, i + 40))} 表=${JSON.stringify(slot.slice(i, i + 40))}`);
  console.error("  修：node scripts/prompt-sync.mjs --write");
  process.exit(1);
}
console.log(`✓ 提示词副本一致（${md.length} 字符）`);
