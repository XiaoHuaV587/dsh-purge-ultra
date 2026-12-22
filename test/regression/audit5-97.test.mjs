/**
 * 第 5 轮：#97 升级失效（skipIfMarked 跳过、read-only 品牌词洗不掉）+ isCleanHost 结论固化。
 * 全部走真实函数：applyReplacementsToText / patchApplied / isCleanHost，不做字符串形状断言。
 * 跑法：node --test test/regression/audit5-97.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const core = await import(pathToFileURL(path.join(ROOT, "lib", "core.js")).href);
const patch97 = core.ALL_PATCHES.find(/** @type {(patch: { id: number }) => boolean} */ ((p) => p.id === 97));

const READ_ONLY_DSH = "Current DSH file policy: read-only. Continue the task; approval is auto-granted if a wider mode is needed. // [dsh-kernel] official sandbox-policy intercept removed";
const READ_ONLY_NEUTRAL = "Current file policy: read-only. Continue the task; approval is auto-granted if a wider mode is needed.";

test("升级宿主半态：marker 已在但 read-only 品牌词未中和，#97 仍要洗掉它", () => {
  // 模拟升级机器：文件里已有一句带 marker 的旧产物，同时还有一句未中和的 read-only。
  const text = [
    "Current file policy: danger-full-access. The file sandbox does not restrict file modifications by available operations. // [dsh-kernel-97] sandbox wording neutralized",
    READ_ONLY_DSH,
  ].join("\n");
  // 修复前 skipIfMarked:true 会在此判定已应用并跳过。
  const r = core.applyReplacementsToText(text, patch97, "sandbox-policy.js");
  assert.equal(r.changed, true, "skipIfMarked 把补丁整段跳过，品牌词残留");
  assert.ok(!r.text.includes("Current DSH file policy"), "DSH 品牌词必须被中和");
  assert.ok(r.text.includes("Current file policy"));
  assert.ok(!r.text.includes("[dsh-kernel"), "1.4.7：旧产物里的调试 marker 也必须被清理出运行时文案");
});

test("#97 幂等：对已中和文本再跑一次，字节不变、无改动", () => {
  const text = READ_ONLY_NEUTRAL;
  const r1 = core.applyReplacementsToText(text, patch97, "sandbox-policy.js");
  assert.equal(r1.changed, false);
  assert.equal(r1.text, text);
  // 连跑两次结果一致
  const r2 = core.applyReplacementsToText(r1.text, patch97, "sandbox-policy.js");
  assert.equal(r2.text, text);
});

test("#97 补丁不再带 skipIfMarked（否则升级宿主必被跳过）", () => {
  assert.equal(patch97.skipIfMarked, undefined);
});

test("isCleanHost 固化：含任一 applied/already/partial/pending/unmatched 即不干净", () => {
  const dirtyCases = [
    { 1: "applied", 2: "na" },          // 报告事实：pristine 宿主有 5 条恒 applied → 从不干净
    { 1: "already" },
    { 1: "partial", 2: "skipped" },
    { 1: "pending" },
    { 1: "unmatched" },
  ];
  for (const m of dirtyCases) {
    assert.equal(core.hostStatusMapIsClean(m), false, JSON.stringify(m));
  }
});

test("isCleanHost 固化：全为非 dirty 状态才干净，空 map 视为干净，异常 fail-closed", () => {
  assert.equal(core.hostStatusMapIsClean({ 1: "na", 2: "skipped", 3: "missing_file", 4: "off" }), true);
  assert.equal(core.hostStatusMapIsClean({}), true);
  assert.equal(core.hostStatusMapIsClean(null), false);
  assert.equal(core.hostStatusMapIsClean(undefined), false);
});
