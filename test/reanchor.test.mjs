/**
 * C1 重锚覆盖单测（临时目录）
 * 运行：node --test test/reanchor.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadReanchor, applyReanchor, describe, reanchorPath } from "../lib/reanchor.js";

/** @param {unknown} [cfg] @returns {string} */
function sandbox(cfg) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "reanchor-"));
  if (cfg !== undefined) fs.writeFileSync(reanchorPath(home), typeof cfg === "string" ? cfg : JSON.stringify(cfg));
  return home;
}
/** @param {string} home */
const cleanup = (home) => fs.rmSync(home, { recursive: true, force: true });

/** @type {Array<{id:number,surfaces:string[],replacements:Array<{pattern:string,replace?:string}>,reanchored?:string}>} */
const PATCHES = [
  { id: 1, surfaces: ["web"], replacements: [{ pattern: "a", replace: "b" }] },
  { id: 36, surfaces: ["web"], replacements: [{ pattern: "x" }, { pattern: "y" }, { pattern: "z" }] },
  { id: 71, surfaces: ["web"], replacements: [] },
];

test("没有覆盖文件时正常返回空配置", () => {
  const home = sandbox();
  const cfg = loadReanchor(home);
  assert.equal(cfg.ok, false);
  assert.equal(cfg.obsolete.size, 0);
  assert.deepEqual(applyReanchor(PATCHES, cfg), PATCHES);
  cleanup(home);
});

test("obsolete 把补丁标成 na", () => {
  const home = sandbox({ obsolete: [71] });
  const cfg = loadReanchor(home);
  assert.equal(cfg.ok, true);
  const out = applyReanchor(PATCHES, cfg);
  const p71 = /** @type {NonNullable<typeof out[number]>} */ (out.find((p) => p.id === 71));
  assert.deepEqual(p71.surfaces, ["__none__"]);
  assert.equal(p71.reanchored, "obsolete");
  assert.equal(out.length, PATCHES.length);
  cleanup(home);
});

test("drop 按下标删替换项", () => {
  const home = sandbox({ drop: { 36: [0, 1] } });
  const cfg = loadReanchor(home);
  const out = applyReanchor(PATCHES, cfg);
  const p36 = /** @type {NonNullable<typeof out[number]>} */ (out.find((p) => p.id === 36));
  const replacements = /** @type {Array<{pattern:string,replace?:string}>} */ (p36.replacements);
  assert.equal(replacements.length, 1);
  assert.equal(replacements[0].pattern, "z");
  cleanup(home);
});

test("drop 的下标支持字符串形态", () => {
  const home = sandbox({ drop: { 36: ["2"] } });
  const cfg = loadReanchor(home);
  const out = applyReanchor(PATCHES, cfg);
  assert.equal(/** @type {Array<{pattern:string,replace?:string}>} */ ((/** @type {NonNullable<typeof out[number]>} */ (out.find((p) => p.id === 36))).replacements).length, 2);
  cleanup(home);
});

test("不修改入参", () => {
  const home = sandbox({ obsolete: [71], drop: { 36: [0] } });
  const cfg = loadReanchor(home);
  const before = JSON.stringify(PATCHES);
  applyReanchor(PATCHES, cfg);
  assert.equal(JSON.stringify(PATCHES), before);
  cleanup(home);
});

test("JSON 损坏时整份忽略并给警告", () => {
  const home = sandbox("{ not json");
  const cfg = loadReanchor(home);
  assert.equal(cfg.ok, false);
  assert.match(/** @type {string} */ (cfg.warnings[0]), /解析失败/);
  assert.deepEqual(applyReanchor(PATCHES, cfg), PATCHES);
  cleanup(home);
});

test("字段类型错误时整份忽略", () => {
  const home = sandbox({ obsolete: "abc" });
  const cfg = loadReanchor(home);
  assert.equal(cfg.ok, false);
  assert.match(/** @type {string} */ (cfg.warnings[0]), /obsolete/);
  cleanup(home);
});

test("负数或非整数下标被拒绝", () => {
  const home = sandbox({ drop: { 36: [-1] } });
  const cfg = loadReanchor(home);
  assert.equal(cfg.ok, false);
  cleanup(home);
});

test("patterns 不支持时明确警告而不是静默", () => {
  const home = sandbox({ patterns: { "36": { "0": "新neeeeedle" } } });
  const cfg = loadReanchor(home);
  assert.equal(cfg.ok, true);
  assert.ok(cfg.warnings.some((w) => /patterns/.test(w)));
  cleanup(home);
});

test("describe 能给出摘要", () => {
  const home = sandbox({ obsolete: [4, 71], drop: { 36: [0] } });
  const s = describe(loadReanchor(home));
  assert.match(s, /obsolete 2/);
  assert.match(s, /drop 1/);
  cleanup(home);
});

test("数组形态的覆盖文件被拒绝", () => {
  const home = sandbox([1, 2, 3]);
  const cfg = loadReanchor(home);
  assert.equal(cfg.ok, false);
  cleanup(home);
});
