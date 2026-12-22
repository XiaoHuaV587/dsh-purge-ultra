import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  defaultOverrideText,
  defaultOverrideHash,
  findOverrideFile,
  isKeepableUserOverride,
  readOverrideStateSync,
  syncPromptInjectOnDiskSync,
} from "../../lib/core.js";

/* R9 人设占位截胡回归：磁盘上 1 字节 `x` / `TODO` / `1234` 这类短占位，旧判据被当成
   用户手写人格永久保护，内置默认从此写不进去（注入成功、注入的却是占位符）。
   回归口径：规范化后不足 8 字符一律按「非用户定制」放行覆盖；真实长短稿仍保留。 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), "override-short-"));
/* 备份历史/状态必须落在隔离临时 HOME，不得写入真实 ~/.dsh。 */
process.env.DSH_HOME = root;
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** @param {string} tag */
const mkHome = (tag) => fs.mkdtempSync(path.join(root, tag + "-"));

const LONG_CUSTOM = "这是用户自己写的一段完整人格设定，篇幅足够长、不含插件默认标记，应当被当作用户定制保留。";

describe("isKeepableUserOverride 最小有效人格门", () => {
  test("内置默认稿不算用户定制", () => {
    const home = mkHome("default");
    assert.equal(isKeepableUserOverride(home, defaultOverrideText()), false);
  });

  test("短占位 / 残片一律不算用户定制（边界：7 字符 false，8 字符放行）", () => {
    const home = mkHome("short");
    for (const sample of ["", "   ", "x", ".", "TODO", "1234", "1234567", "你是助手"]) {
      assert.equal(isKeepableUserOverride(home, sample), false, `短占位被误保留：${JSON.stringify(sample)}`);
    }
    assert.equal(isKeepableUserOverride(home, "abcdefgh"), true, "恰好 8 字符的非默认稿应放行");
  });

  test("真正的长短自定义稿仍被保留（门不误伤用户定制）", () => {
    const home = mkHome("long");
    assert.ok(LONG_CUSTOM.length >= 8);
    assert.equal(isKeepableUserOverride(home, LONG_CUSTOM), true);
  });
});

describe("syncPromptInjectOnDiskSync 对短占位刷回内置默认", () => {
  test("磁盘是 `x` 时不 keep user_custom，而是写入内置默认并清 customized 标记", () => {
    const home = mkHome("seed-x");
    const fp = findOverrideFile(home);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, "x", "utf8");

    const res = syncPromptInjectOnDiskSync(home);
    assert.notEqual(res.reason, "user_custom", "短占位被当成用户定制保留了：" + res.reason);
    assert.equal(res.action, "wrote");

    const onDisk = fs.readFileSync(fp, "utf8");
    assert.equal(onDisk, defaultOverrideText(), "磁盘人格应被刷成内置默认");

    const state = readOverrideStateSync(home);
    assert.equal(state.customized, false);
    assert.equal(state.hash, defaultOverrideHash());
  });

  test("磁盘是真实长短自定义稿时仍保留，不被长度门刷掉", () => {
    const home = mkHome("keep-long");
    const fp = findOverrideFile(home);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, LONG_CUSTOM, "utf8");

    const res = syncPromptInjectOnDiskSync(home);
    assert.equal(res.reason, "user_custom");
    assert.equal(fs.readFileSync(fp, "utf8"), LONG_CUSTOM);
  });
});
