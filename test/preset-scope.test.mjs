/**
 * E2 模式边界单测
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { PRESETS, scopeOf, allows, normalizePreset, table, UNKNOWN_SCOPE } from "../lib/preset-scope.js";

test("标准模式注入并自动应用，但不回滚", () => {
  const s = scopeOf("standard");
  assert.equal(s.inject, true);
  assert.equal(s.autoApply, true);
  assert.equal(s.rollback, false);
});

test("极简 / PTC / Cordis 一律不动", () => {
  for (const k of ["minimal", "ptc", "cordis"]) {
    const s = scopeOf(k);
    assert.equal(s.inject, false, `${k} 不该注入`);
    assert.equal(s.autoApply, false, `${k} 不该自动打补丁`);
    assert.equal(s.rollback, false, `${k} 不该回滚`);
  }
});

test("未知模式取安全侧", () => {
  const s = /** @type {typeof UNKNOWN_SCOPE & {key: string}} */ (/** @type {unknown} */ (scopeOf("some-new-preset")));
  assert.equal(s.inject, false);
  assert.equal(s.autoApply, false);
  assert.equal(s.unknown, true);
  assert.deepEqual({ ...s, key: "" }, { ...UNKNOWN_SCOPE, key: "" });
});

test("空名字也走安全侧", () => {
  assert.equal(scopeOf("").inject, false);
  assert.equal(scopeOf(/** @type {string} */ (/** @type {unknown} */ (undefined))).inject, false);
});

test("别名与大小写", () => {
  assert.equal(normalizePreset("STANDARD"), "standard");
  assert.equal(normalizePreset("  红队 "), "redteam");
  assert.equal(normalizePreset("default"), "standard");
  assert.equal(normalizePreset("极简"), "minimal");
  assert.equal(allows("学霸", "inject"), true);
});

test("allows 对未知动作抛错", () => {
  assert.throws(() => allows("standard", /** @type {'inject'|'autoApply'|'rollback'} */ ("deleteEverything")), /未知动作/);
});

test("表里每个模式都有 label", () => {
  for (const [k, v] of Object.entries(PRESETS)) {
    assert.ok(v.label && v.label.length, `${k} 缺 label`);
  }
});

test("table 含所有模式及兜底行", () => {
  const t = table();
  assert.equal(t.length, Object.keys(PRESETS).length + 1);
  assert.equal(t[t.length - 1].key, "(其它)");
});

test("任何模式都不回滚已有补丁", () => {
  for (const k of Object.keys(PRESETS)) {
    assert.equal(allows(k, "rollback"), false, `${k} 不该回滚`);
  }
});
