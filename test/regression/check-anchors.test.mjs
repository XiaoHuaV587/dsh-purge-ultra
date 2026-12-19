import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  inspectAnchors,
  toBaselineMap,
  diffBaseline,
} from "../../scripts/check-anchors.mjs";

/** 构造一个受控的假 core：用文件内容是否含 HIT 决定补丁是否命中。 */
/** @typedef {{id:number,name:string,file:string|string[],_applies?:boolean}} FakePatch */
/** @typedef {{targetFiles:(aiBase:string)=>Record<string,string|string[]>,patchAppliesHere:(p:FakePatch)=>boolean,applyReplacementsToText:(text:string,p:FakePatch)=>{changed:boolean,hits:{how:string}[]},ALL_PATCHES:FakePatch[]}} FakeCore */
/** @param {string} aiBase @param {{files:Record<string,string>,patches:FakePatch[]}} layout */
function makeFakeCore(aiBase, layout) {
  /** @type {Record<string,string|string[]>} */
  const targetMap = {};
  for (const [key, rel] of Object.entries(layout.files)) {
    targetMap[key] = rel ? path.join(aiBase, rel) : "";
  }
  return /** @type {FakeCore} */ ({
    targetFiles: () => targetMap,
    /** @param {FakePatch} p */
    patchAppliesHere: (p) => p._applies !== false,
    /** @param {string} text @param {FakePatch} p */
    applyReplacementsToText: (text, p) => {
      const hit = text.includes("HIT");
      return hit ? { changed: true, hits: [{ how: "exact" }] } : { changed: false, hits: [] };
    },
    ALL_PATCHES: layout.patches,
  });
}

describe("锚点巡检 check-anchors", () => {
  test("状态归类：will-apply / not-found / missing / na", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anchor-"));
    fs.writeFileSync(path.join(dir, "a.js"), "HIT");
    fs.writeFileSync(path.join(dir, "b.js"), "no-anchor");
    const patches = [
      { id: 1, name: "p-apply", file: ["ka"] },
      { id: 2, name: "p-notfound", file: ["kb"] },
      { id: 3, name: "p-missing", file: ["kc"] },
      { id: 4, name: "p-na", file: ["ka"], _applies: false },
    ];
    const core = makeFakeCore(dir, {
      files: { ka: "a.js", kb: "b.js", kc: "" },
      patches,
    });
    const rows = inspectAnchors(/** @type {Parameters<typeof inspectAnchors>[0]} */ (core), dir);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    assert.equal(byId[1].status, "will-apply");
    assert.deepEqual(byId[1].hits, ["exact"]);
    assert.equal(byId[2].status, "not-found");
    assert.equal(byId[3].status, "missing");
    assert.equal(byId[4].status, "na");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("多文件补丁：任一文件命中即 will-apply", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anchor-"));
    fs.writeFileSync(path.join(dir, "x1.js"), "no-anchor");
    fs.writeFileSync(path.join(dir, "x2.js"), "HIT");
    const patches = [{ id: 9, name: "p-multi", file: ["k1", "k2"] }];
    const core = makeFakeCore(dir, {
      files: { k1: "x1.js", k2: "x2.js" },
      patches,
    });
    const rows = inspectAnchors(/** @type {Parameters<typeof inspectAnchors>[0]} */ (core), dir);
    assert.equal(rows[0].status, "will-apply");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("aiBase 不存在时抛错", () => {
    const core = makeFakeCore("/nonexistent", { files: {}, patches: [] });
    assert.throws(() => inspectAnchors(/** @type {Parameters<typeof inspectAnchors>[0]} */ (core), ""), /aiBase/);
  });

  test("toBaselineMap 归并为 id→status", () => {
    const map = toBaselineMap([
      { id: 1, name: "one", status: "will-apply", hits: [], detail: "" },
      { id: 2, name: "two", status: "na", hits: [], detail: "" },
    ]);
    assert.deepEqual(map, { "1": "will-apply", "2": "na" });
  });

  test("diffBaseline 抓状态变化，基线缺失项不阻断", () => {
    const rows = [
      { id: 1, name: "one", status: "not-found", hits: [], detail: "" },
      { id: 2, name: "two", status: "na", hits: [], detail: "" },
      { id: 3, name: "three", status: "will-apply", hits: [], detail: "" },
    ];
    const baseline = { "1": "will-apply", "2": "na" };
    const diffs = diffBaseline(rows, baseline);
    assert.deepEqual(diffs, [{ id: 1, expected: "will-apply", actual: "not-found" }]);
  });

  test("diffBaseline 完全一致时返回空", () => {
    const rows = [{ id: 1, name: "one", status: "will-apply", hits: [], detail: "" }];
    assert.deepEqual(diffBaseline(rows, { "1": "will-apply" }), []);
  });
});
