/**
 * H1（第 2 轮审计）：多文件补丁“半套落地”的判态与重启决策。
 *
 * 真实事故形态：宿主升级后某个目标文件的锚点变了，多文件补丁里一部分文件打进去了、
 * 另一部分没命中。以前 strictFiles 下先返回 pattern_not_found（“整条都没对上”），
 * 面板/总结看不出宿主已被改了一半；重启时还按“只差锚点”判 promptReady，
 * 照样重启并武装启动守卫，起不来就莫名回滚。
 *
 * 跑法：node --test test/regression/patch-partial.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const core = await import(pathToFileURL(path.join(ROOT, "lib", "core.js")).href);
const policy = await import(pathToFileURL(path.join(ROOT, "lib", "settle-policy.js")).href);

test("H1 半套落地一律报 partial（含 strictFiles）", () => {
  const strict = core.rollupPatchStatus({ applied: 2, already: 0, missing: 0, notFound: 1, keyCount: 3, strictFiles: true });
  assert.equal(strict, "partial", "strictFiles 下 applied>0 且 notFound>0 必须是 partial");
  const loose = core.rollupPatchStatus({ applied: 2, already: 0, missing: 0, notFound: 1, keyCount: 3, strictFiles: false });
  assert.equal(loose, "partial");
});

test("H1 一条都没落地时 strictFiles 仍报 pattern_not_found", () => {
  const s = core.rollupPatchStatus({ applied: 0, already: 0, missing: 0, notFound: 2, keyCount: 2, strictFiles: true });
  assert.equal(s, "pattern_not_found");
});

test("H1 全命中仍是 applied", () => {
  assert.equal(core.rollupPatchStatus({ applied: 3, already: 0, missing: 0, notFound: 0, keyCount: 3 }), "applied");
});

test("H1 写盘报错优先于一切（strictFiles）", () => {
  assert.equal(core.rollupPatchStatus({ applied: 1, already: 0, missing: 0, notFound: 1, keyCount: 2, strictFiles: true, lastError: "EACCES" }), "EACCES");
});

test("H1 promptReady：只有“一条没落地 + 全锚点漂移”才算", () => {
  const pure = { failed: [{ status: "pattern_not_found" }], soft: [], applied: 0, already: 0 };
  assert.equal(core.onlyAnchorDrift(pure), true);
});

test("H1 promptReady：有实际落地不算（半套重启风险）", () => {
  assert.equal(core.onlyAnchorDrift({ failed: [{ status: "pattern_not_found" }], soft: [], applied: 2, already: 0 }), false);
});

test("H1 promptReady：有 partial 不算", () => {
  assert.equal(
    core.onlyAnchorDrift({ failed: [{ status: "pattern_not_found" }], soft: [{ status: "partial" }], applied: 0, already: 0 }),
    false,
  );
});

test("H1 promptReady：宿主本来就是这个样子（already>0）不算", () => {
  assert.equal(core.onlyAnchorDrift({ failed: [{ status: "pattern_not_found" }], soft: [], applied: 0, already: 1 }), false);
});

test("H1 promptReady：没有失败项、或有非锚点失败，都不算", () => {
  assert.equal(core.onlyAnchorDrift({ failed: [], soft: [], applied: 0, already: 0 }), false);
  assert.equal(core.onlyAnchorDrift({ failed: [{ status: "missing_file" }], soft: [], applied: 0, already: 0 }), false);
});

test("H1 重启决策：真落地要重启，纯锚点漂移不靠 promptReady 硬重启", () => {
  assert.equal(policy.applyShouldRestart({ complete: false, sealed: false, appliedCount: 1, promptReady: false }), true);
  assert.equal(policy.applyShouldRestart({ complete: false, sealed: false, appliedCount: 0, promptReady: false }), false);
  assert.equal(policy.applyShouldRestart({ complete: true, sealed: false, appliedCount: 0, promptReady: false }), true);
});
