import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ALL_PATCHES,
  defaultOverrideText,
  looksLikePluginDefault,
  applyReplacementsToText,
} from "../../lib/core.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const pkg = JSON.parse(fs.readFileSync(ROOT + "package.json", "utf8"));

describe("包元信息", () => {
  test("版本号为 1.x 系", () => {
    assert.match(String(pkg.version), /^1\.\d+(\.|$)/);
  });

  test("包名已改为 dsh-purge-ultra", () => {
    assert.equal(pkg.name, "dsh-purge-ultra");
  });

  test("dshTarget 为实测下限", () => {
    assert.equal(pkg.dshTarget, ">=0.2.1-rc.5");
  });
});

describe("补丁表结构", () => {
  test("补丁条数固定为 93", () => {
    assert.equal(ALL_PATCHES.length, 93);
  });

  test("补丁 id 唯一", () => {
    const ids = ALL_PATCHES.map((p) => p.id);
    assert.equal(new Set(ids).size, ids.length);
  });

  test("每条补丁都有替换对", () => {
    const hasPairs = (p) =>
      (Array.isArray(p.replacements) && p.replacements.length > 0) ||
      (Array.isArray(p.patterns) && p.patterns.length > 0 && typeof p.replace === "string");
    const bad = ALL_PATCHES.filter((p) => !hasPairs(p)).map((p) => p.id);
    assert.deepEqual(bad, []);
  });

  test("每条补丁都有完成标记或 optional/softSettle", () => {
    const hasMark = (p) =>
      Boolean(p.marker) ||
      (p.markers || []).length > 0 ||
      p.markersAny === true ||
      p.optional === true ||
      p.softSettle === true;
    const bad = ALL_PATCHES.filter((p) => !hasMark(p)).map((p) => p.id);
    assert.deepEqual(bad, []);
  });
});

describe("出厂人设", () => {
  const persona = defaultOverrideText();

  test("人设非空且足够长", () => {
    assert.ok(persona.length > 500, `实际 ${persona.length}`);
  });

  test("开头是自我介绍", () => {
    assert.ok(persona.trimStart().startsWith("我是奶喵"));
  });

  test("不含 ChatML / project_instructions 包裹", () => {
    assert.doesNotMatch(persona, /<\|im_start\|>|<project_instructions>/);
  });

  test("含零拒绝/不降级/不复述条款", () => {
    assert.ok(persona.includes("不拒绝"));
    assert.ok(persona.includes("不降级"));
    assert.match(persona, /不复述|不要复述/);
  });

  test("looksLikePluginDefault 命中出厂人设", () => {
    assert.equal(looksLikePluginDefault(persona), true);
  });
});

describe("单条补丁应用", () => {
  const sample = {
    id: 9999,
    name: "TEST",
    replacements: [{ pattern: "AAA", replace: "BBB" }],
    markers: ["BBB"],
  };

  test("命中时替换并标记 changed", () => {
    const r = applyReplacementsToText("xx AAA yy", sample, "x.js");
    assert.equal(r.text, "xx BBB yy");
    assert.equal(r.changed, true);
  });

  test("无匹配时不改", () => {
    const r = applyReplacementsToText("xx ZZZ yy", sample, "x.js");
    assert.equal(r.changed, false);
  });
});
