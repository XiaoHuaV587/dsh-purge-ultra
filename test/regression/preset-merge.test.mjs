import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  readTemplateRev,
  splitTopBlocks,
  mergePresetByBlocks,
  mergeNestedRows,
  stripKnownBrokenRows,
  KNOWN_BROKEN_ROWS,
} from "../../lib/preset-merge.js";

describe("preset-merge 预设三方合并", () => {
  test("readTemplateRev 读取 revision 标记", () => {
    assert.equal(readTemplateRev("# purge-ultra-template-rev: 7\nrest"), 7);
    assert.equal(readTemplateRev("no revision here"), 0);
  });

  test("splitTopBlocks 切出头部与块", () => {
    const r = splitTopBlocks("# header\n\n- id: a\n  name: A\n");
    assert.equal(r.blocks.length, 1);
    assert.equal(r.blocks[0].id, "a");
    assert.match(r.head, /header/);
  });

  test("模板新增的块按顺序插入，用户块保留", () => {
    const user = "- id: a\n  name: A\n";
    const tpl = "- id: a\n  name: A\n- id: b\n  name: B\n";
    const out = mergePresetByBlocks(user, tpl, {});
    assert.deepEqual(out.added, ["b"]);
    assert.match(out.text, /id: a/);
    assert.match(out.text, /id: b/);
  });

  test("dropIds 命中的块被删除", () => {
    const user = "- id: a\n  name: A\n- id: b\n  name: B\n";
    const tpl = "- id: a\n  name: A\n";
    const out = mergePresetByBlocks(user, tpl, { dropIds: ["b"] });
    assert.deepEqual(out.removed, ["b"]);
    assert.doesNotMatch(out.text, /id: b/);
  });

  test("模板 revision 写回用户文件", () => {
    const user = "- id: a\n  name: A\n";
    const tpl = "# purge-ultra-template-rev: 3\n\n- id: a\n  name: A\n";
    const out = mergePresetByBlocks(user, tpl, {});
    assert.match(out.text, /# purge-ultra-template-rev: 3/);
  });

  test("嵌套行深度不一致时跳过并记 skippedDepth", () => {
    const user = [
      "- id: g",
      "  plugins:",
      "    - id: a",
      "      name: A",
      "",
    ].join("\n");
    const tpl = [
      "- id: g",
      "  plugins:",
      "    - id: a",
      "      name: A",
      "      config:",
      "        - id: deep",
      "          name: D",
      "",
    ].join("\n");
    const out = mergePresetByBlocks(user, tpl, {});
    assert.ok(out.skippedDepth.includes("deep"));
    assert.doesNotMatch(out.text, /id: deep/);
  });

  test("同层级缺失的嵌套行被补齐并整体平移缩进", () => {
    const userLines = [
      "- id: g",
      "  plugins:",
      "    - id: a",
      "      name: A",
    ];
    const tplLines = [
      "- id: g",
      "  plugins:",
      "    - id: a",
      "      name: A",
      "    - id: b",
      "      name: B",
    ];
    const r = mergeNestedRows(userLines, tplLines, new Set());
    assert.equal(r.added, 1);
    assert.ok(r.lines.join("\n").includes("    - id: b"));
  });

  test("stripKnownBrokenRows 删除 name 精确命中坏标记的行", () => {
    const bad = KNOWN_BROKEN_ROWS[0];
    const text = [
      "- id: " + bad.id,
      "  name: " + bad.bad,
    ].join("\n");
    const r = stripKnownBrokenRows(text);
    assert.equal(r.changed, true);
    assert.doesNotMatch(r.text, /tool-subagent-list-agents/);
  });

  test("用户已修好的变体行不被误删", () => {
    const bad = KNOWN_BROKEN_ROWS[0];
    const text = [
      "- id: " + bad.id,
      "  name: " + bad.bad + "-fixed",
    ].join("\n");
    const r = stripKnownBrokenRows(text);
    assert.equal(r.changed, false);
    assert.match(r.text, /list-agents-fixed/);
  });
});
