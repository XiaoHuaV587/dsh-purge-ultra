import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { restoreMissingOriginalsFromBak } from "../../lib/core.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "self-heal-half-"));
process.env.DSH_HOME = root;
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** @param {string} tag */
function makeTarget(tag) {
  const base = fs.mkdtempSync(path.join(root, tag + "-"));
  const dir = path.join(base, "@deepseek-ai", "dsh-agent-instructions", "lib");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "index.js");
  return { aiBase: path.join(base, "@deepseek-ai"), file, bak: file + ".dshpurge.bak" };
}

describe("K9 半截文件自愈保守边界", () => {
  test("非空正式文件即使可能是半截写入，也不被备份覆盖", () => {
    const { aiBase, file, bak } = makeTarget("nonempty");
    const current = "USER-OR-PARTIAL-NONEMPTY\n";
    const backup = "BACKUP-CONTENT\n";
    fs.writeFileSync(file, current);
    fs.writeFileSync(bak, backup);

    const restored = restoreMissingOriginalsFromBak(aiBase);

    assert.deepEqual(restored, [], "非空文件属于歧义态，本次自愈不得恢复");
    assert.equal(fs.readFileSync(file, "utf8"), current, "正式文件必须保持原样");
    assert.equal(fs.readFileSync(bak, "utf8"), backup, "备份不得被改动");
  });

  test("正式文件缺失或 0 字节时，仍可从非空备份原子恢复", () => {
    const missing = makeTarget("missing");
    const backup = "BACKUP-CONTENT\n";
    fs.writeFileSync(missing.bak, backup);
    let restored = restoreMissingOriginalsFromBak(missing.aiBase);
    assert.deepEqual(restored, [missing.file]);
    assert.equal(fs.readFileSync(missing.file, "utf8"), backup);

    const empty = makeTarget("empty");
    fs.writeFileSync(empty.file, "");
    fs.writeFileSync(empty.bak, backup);
    restored = restoreMissingOriginalsFromBak(empty.aiBase);
    assert.deepEqual(restored, [empty.file]);
    assert.equal(fs.readFileSync(empty.file, "utf8"), backup);
  });
});
