import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
/** @param {string} rel */
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// 关键安全/接线锚点：重构时一旦被悄悄删掉，对应测试立即变红
const ANCHORS = [
  ["client.js", "HealthBanner"],
  ["client.js", '"奶喵"'],
  ["client.js", "maybeSnap"],
  ["client.js", "doAction"],
  ["install.mjs", "pathToFileURL"],
  ["install.mjs", "--ai-base"],
  ["install.mjs", "--profile"],
  ["lib/redteam/client.js", "armOrRun("],
  ["lib/redteam/client.js", "ARM_MS"],
  ["lib/redteam/client.js", "reset-prompts-"],
  ["lib/redteam/client.js", "del-score-point-"],
  ["lib/redteam/client.js", "SCAN_OPS"],
  ["lib/zip-extract.js", "maxOutputLength"],
  ["lib/skills.js", "extractZipBuffer"],
  ["lib/skills.js", "listTarDetail(archivePath)"],
  ["lib/skills.js", "符号链接/硬链接条目"],
];

describe("源码安全锚点守卫", () => {
  for (const [file, anchor] of ANCHORS) {
    test(`${file} 含「${anchor}」`, () => {
      assert.ok(
        read(file).includes(anchor),
        `${file} 缺少锚点 ${anchor}`,
      );
    });
  }
});
