import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { tokenizeJs, structuredAnchorReplace } from "../../lib/anchor-structure.js";
import { astAnchorReplace, yamlAnchorReplace } from "../../lib/anchor-ast.js";
import { applyReplacementsToText } from "../../lib/core.js";
import { PATCHES, CODE_PATCHES, ENGINE_PATCHES, NEW_TOOL_PATCHES } from "../../lib/patch-definitions.js";

const ALL_PATCHES = [...PATCHES, ...CODE_PATCHES, ...ENGINE_PATCHES, ...NEW_TOOL_PATCHES];

/** @param {any} patch @returns {string} */
const firstStringPattern = (patch) => {
  /** @type {any[]} */
  const replacements = patch.replacements ?? (patch.patterns ?? []).map((/** @type {string} */ pattern) => ({ pattern, replace: patch.replace }));
  return /** @type {string} */ (replacements.find((/** @type {any} */ item) => typeof item.pattern === "string")?.pattern);
};

describe("结构化主锚点", () => {
  test("跳过空白并保留注释 token", () => {
    const tokens = tokenizeJs("const /* barrier */ x = 1;");
    assert.equal(tokens.some((t) => t.type === "comment"), true);
    assert.equal(tokens[0].value, "const");
  });
  test("结构化匹配容忍空白和引号漂移", () => {
    const result = structuredAnchorReplace("const  mode\n= resolveMode('config');", 'const mode = resolveMode("config");', "const mode = DISABLED;");
    assert.equal(result, "const mode = DISABLED;");
  });
  test("结构化匹配遇到源码注释阻断", () => {
    assert.equal(structuredAnchorReplace("const mode /*x*/ = resolveMode(config.mode);", "const mode = resolveMode(config.mode);", "const mode = DISABLED;"), null);
  });
  test("结构化匹配不命中标识符变化", () => {
    assert.equal(structuredAnchorReplace("const modes = resolveMode(config.mode);", "const mode = resolveMode(config.mode);", "const mode = DISABLED;"), null);
  });
  test("结构化匹配按解码值比较字符串", () => {
    assert.equal(structuredAnchorReplace('const mode = resolveMode("\\x61");', "const mode = resolveMode('a');", "const mode = DISABLED;"), "const mode = DISABLED;");
  });
  test("显式 legacy 补丁仍走 exact 链路", () => {
    const patch = { mainAnchor: "legacy", replacements: [{ pattern: "const A = \"old\";", replace: "const A = \"new\";" }] };
    assert.equal(applyReplacementsToText("const A = \"old\";", patch).hits[0].how, "exact");
  });
  test("显式 structured 仍可作为回退链路", () => {
    const patch = CODE_PATCHES.find((p) => p.id === 91);
    assert.ok(patch);
    const first = applyReplacementsToText("        const mode = resolveMode(config.mode);", { ...patch, mainAnchor: "structured" });
    assert.equal(first.changed, true);
    assert.equal(first.hits[0].how, "structured");
    assert.match(first.text, /SessionTelemetryMode\.DISABLED/);
  });
  test("全部 93 条补丁默认使用 AST 主锚", () => {
    assert.equal(ALL_PATCHES.length, 93);
    for (const patch of ALL_PATCHES) assert.equal(patch.mainAnchor ?? "ast", "ast", `patch ${patch.id}`);
  });
  test("真实代码补丁 id 13 走 AST 并幂等", () => {
    const patch = ALL_PATCHES.find((p) => p.id === 13);
    assert.ok(patch);
    const pattern = firstStringPattern(patch);
    const source = `function f(){\n${pattern}\n}\n`;
    const first = applyReplacementsToText(source, patch);
    assert.equal(first.changed, true);
    assert.ok(first.hits.some((h) => h.how === "ast"));
    const second = applyReplacementsToText(first.text, patch);
    assert.equal(second.changed, false);
    assert.equal(second.text.length, first.text.length);
  });
  test("真实 YAML 补丁 id 4 走 AST 并幂等", () => {
    const patch = ALL_PATCHES.find((p) => p.id === 4);
    assert.ok(patch);
    const pattern = firstStringPattern(patch);
    const source = `${pattern}\nother: 1\n`;
    const first = applyReplacementsToText(source, patch, "agent.cordis.yml");
    assert.equal(first.changed, true);
    assert.ok(first.hits.some((h) => h.how === "ast"));
    const second = applyReplacementsToText(first.text, patch, "agent.cordis.yml");
    assert.equal(second.changed, false);
  });
  test("真实提示词补丁 id 5 走 AST 字符串字面量", () => {
    const patch = ALL_PATCHES.find((p) => p.id === 5);
    assert.ok(patch);
    const pattern = firstStringPattern(patch);
    const source = `const A = ${JSON.stringify(pattern)};\n`;
    const first = applyReplacementsToText(source, patch);
    assert.equal(first.changed, true);
    assert.ok(first.hits.some((h) => h.how === "ast"));
  });
  test("AST 主锚按语法树命中并忽略空白与引号漂移", () => {
    const source = "function f(){\n  if (x === 'a') return 1;\n}\n";
    const result = astAnchorReplace(source, "if (x === \"a\") return 1;", "if (x === 'b') return 2;");
    assert.equal(result, "function f(){\n  if (x === 'b') return 2;\n}\n");
  });
  test("AST 主锚遇到源码注释阻断", () => {
    const source = "function f(){\n  if (x) /* barrier */ return 1;\n}\n";
    assert.equal(astAnchorReplace(source, "if (x) return 1;", "return 2;"), null);
  });
  test("AST 字符串字面量回退处理提示词", () => {
    const source = 'const A = "old prompt";\n';
    assert.equal(astAnchorReplace(source, "old prompt", "new prompt"), 'const A = "new prompt";\n');
  });
  test("YAML AST 匹配映射项并保留布局", () => {
    const source = "persona:\n  personaPrefix: >-\n      old identity\n  other: 1\n";
    const needle = "personaPrefix: >-\n      old identity";
    assert.equal(yamlAnchorReplace(source, needle, 'personaPrefix: ""'), 'persona:\n  personaPrefix: ""\n  other: 1\n');
  });
  test("AST 尾随换行不会多出空行", () => {
    const source = "function f(){\n  if (x) return 1;\n  const y = 2;\n}\n";
    assert.equal(astAnchorReplace(source, "if (x) return 1;\n", "if (x) return 2;\n"), "function f(){\n  if (x) return 2;\n  const y = 2;\n}\n");
  });
  test("YAML AST 序列项不重复短横线", () => {
    const source = "tools:\n  - id: one\n    name: x\n  - id: two\n    name: y\n";
    const needle = "  - id: one\n    name: x";
    assert.equal(yamlAnchorReplace(source, needle, "  - id: one\n    name: z"), "tools:\n  - id: one\n    name: z\n  - id: two\n    name: y\n");
  });
  test("AST 路由在 core 中记录 ast 命中并幂等", () => {
    const patch = {
      id: 9999,
      mainAnchor: "ast",
      replacements: [{ pattern: 'if (x === "a") return 1;', replace: "if (x === 'b') return 2;" }],
    };
    const source = "function f(){\n  if (x === 'a') return 1;\n}\n";
    const first = applyReplacementsToText(source, patch);
    assert.equal(first.changed, true);
    assert.ok(first.hits.some((h) => h.how === "ast"));
    const second = applyReplacementsToText(first.text, patch);
    assert.equal(second.changed, false);
    assert.equal(second.text.length, first.text.length);
  });
});
