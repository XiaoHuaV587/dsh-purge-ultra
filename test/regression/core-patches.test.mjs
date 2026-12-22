import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ALL_PATCHES,
  defaultOverrideText,
  looksLikePluginDefault,
  applyReplacementsToText,
  patchOptionalPkg,
} from "../../lib/core.js";
import {
  RETIRED_IN,
  OPTIONAL_PKG_PATCH_IDS,
} from "../../lib/patch-retired-data.js";
import {
  PATCHES,
  CODE_PATCHES,
  ENGINE_PATCHES,
  NEW_TOOL_PATCHES,
} from "../../lib/patch-definitions.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const pkg = JSON.parse(fs.readFileSync(ROOT + "package.json", "utf8"));

/** @typedef {{id:string|number,replacements?:unknown[],patterns?:unknown[],replace?:string,marker?:string,markers?:string[],markersAny?:boolean,optional?:boolean,softSettle?:boolean,retiredIn?:string}} PatchTestRow */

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
    const ids = ALL_PATCHES.map((/** @type {PatchTestRow} */ p) => p.id);
    assert.equal(new Set(ids).size, ids.length);
  });

  test("每条补丁都有替换对", () => {
    /** @param {PatchTestRow} p */
    const hasPairs = (p) =>
      (Array.isArray(p.replacements) && p.replacements.length > 0) ||
      (Array.isArray(p.patterns) && p.patterns.length > 0 && typeof p.replace === "string");
    const bad = ALL_PATCHES.filter((/** @type {PatchTestRow} */ p) => !hasPairs(p)).map((/** @type {PatchTestRow} */ p) => p.id);
    assert.deepEqual(bad, []);
  });

  test("每条补丁都有完成标记或 optional/softSettle", () => {
    /** @param {PatchTestRow} p */
    const hasMark = (p) =>
      Boolean(p.marker) ||
      (p.markers || []).length > 0 ||
      p.markersAny === true ||
      p.optional === true ||
      p.softSettle === true;
    const bad = ALL_PATCHES.filter((/** @type {PatchTestRow} */ p) => !hasMark(p)).map((/** @type {PatchTestRow} */ p) => p.id);
    assert.deepEqual(bad, []);
  });

  test("退役元数据来自独立数据模块并已同步到补丁表", () => {
    for (const [id, retiredIn] of Object.entries(RETIRED_IN)) {
      const patch = ALL_PATCHES.find((/** @type {PatchTestRow} */ p) => String(p.id) === id);
      assert.ok(patch, `补丁 #${id} 不存在`);
      assert.equal((/** @type {PatchTestRow} */ (patch)).retiredIn, retiredIn);
    }
    for (const id of OPTIONAL_PKG_PATCH_IDS) {
      assert.ok(RETIRED_IN[id], `可选包补丁 #${id} 应登记退役/不适用元数据`);
    }
  });

  test("可选包补丁判定使用外置元数据", () => {
    for (const id of OPTIONAL_PKG_PATCH_IDS) {
      assert.equal(patchOptionalPkg({ id }), true);
    }
    assert.equal(patchOptionalPkg({ id: "1" }), false);
  });

  test("退役数据模块保持纯声明，不导入引擎或宿主依赖", () => {
    const source = fs.readFileSync(
      fileURLToPath(new URL("../../lib/patch-retired-data.js", import.meta.url)),
      "utf8",
    );
    assert.doesNotMatch(source, /\bfrom\s+["']/);
  });

  test("补丁定义表来自独立定义模块，不反向依赖补丁引擎", () => {
    for (const patches of [PATCHES, CODE_PATCHES, ENGINE_PATCHES, NEW_TOOL_PATCHES]) {
      assert.ok(Array.isArray(patches));
    }
    const source = fs.readFileSync(
      fileURLToPath(new URL("../../lib/patch-definitions.js", import.meta.url)),
      "utf8",
    );
    assert.doesNotMatch(source, /from\s+["']\.\/core\.js/);
    assert.doesNotMatch(source, /^\s*import\s+.*from\s+["']node:/m);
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
