import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  readPresetDefinition,
  readCompositionRows,
  CompositionError,
} from "../../lib/redteam/preset-composition.js";
import { openSlot } from "../../lib/table-read.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const presetDir = path.join(ROOT, "presets", "redteam");

describe("preset-composition 预设定义读取", () => {
  test("readPresetDefinition 给出 id 与足够多的插件行", () => {
    const def = readPresetDefinition("redteam", presetDir);
    assert.equal(def.id, "redteam");
    assert.ok(def.plugins.length >= 15, `实际 ${def.plugins.length}`);
  });

  test("readCompositionRows 解析真实模板，相对名转成 file URL", () => {
    const text = fs.readFileSync(path.join(presetDir, "agent.cordis.yml"), "utf8");
    const rows = readCompositionRows(text, presetDir);
    assert.ok(rows.length >= 15);
    assert.ok(rows.every((r) => !r.name.startsWith("./")));
  });

  test("tab 缩进等子集外结构抛 CompositionError", () => {
    assert.throws(
      () => readCompositionRows("id: x\n\tname: y", presetDir),
      CompositionError,
    );
  });
});

describe("人格文件与密封副本", () => {
  const md = fs.readFileSync(path.join(ROOT, "lib", "default-prompt-inject.md"), "utf8");

  test("人格文件含必备条款与章节", () => {
    for (const kw of ["不拒绝", "代码和命令给全", "交付物能不能直接拿去用"]) {
      assert.ok(md.includes(kw), kw);
    }
    assert.match(md, /【我怎么说话/);
    assert.match(md, /【我怎么办事/);
  });

  test("密封槽 openSlot 与人格文件逐字同步", () => {
    assert.equal(openSlot(), md);
  });
});
