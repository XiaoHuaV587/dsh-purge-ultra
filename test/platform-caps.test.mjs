/**
 * B2 平台能力标注单测
 * 运行：node --test test/platform-caps.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BACKENDS, PATCH_BACKENDS, detectPlatform, hasBackend, classify, summarize,
} from "../lib/platform-caps.js";

test("平台判定", () => {
  assert.equal(detectPlatform({ platform: "darwin" }), "darwin");
  assert.equal(detectPlatform({ platform: "linux", isProot: true }), "android-proot");
  assert.equal(detectPlatform({ platform: "linux", hasBwrap: true }), "linux-bwrap");
  assert.equal(detectPlatform({ platform: "linux", hasLandlock: true }), "linux-landlock");
  assert.equal(detectPlatform({ platform: "linux" }), "linux-plain");
  assert.equal(detectPlatform({ platform: "win32" }), "win32");
});

test("后端可用性", () => {
  assert.equal(hasBackend("darwin", "seatbelt"), true);
  assert.equal(hasBackend("android-proot", "seatbelt"), false);
  assert.equal(hasBackend("android-proot", "bwrap"), false);
  assert.equal(hasBackend("linux-bwrap", "bwrap"), true);
  assert.equal(hasBackend("android-proot", "no-such-backend"), true, "未知后端不拦");
});

test("沙箱补丁在 Android 上标 no-backend", () => {
  const c = classify(6, "android-proot");
  assert.equal(c.kind, "no-backend");
  assert.equal(c.backend, "seatbelt");
  assert.match(/** @type {string} */ (c.why), /Seatbelt/);
});

test("同一条在 macOS 上是 effective", () => {
  assert.equal(classify(6, "darwin").kind, "effective");
  assert.equal(classify(15, "darwin").kind, "effective");
});

test("未登记的补丁默认 effective", () => {
  assert.equal(classify(1, "android-proot").kind, "effective");
  assert.equal(classify(98, "android-proot").kind, "effective");
});

test("每条登记都写了判定依据", () => {
  for (const [id, reg] of Object.entries(PATCH_BACKENDS)) {
    assert.ok(reg.basis && reg.basis.length > 10, `#${id} 缺 basis`);
    assert.ok(BACKENDS[/** @type {keyof typeof BACKENDS} */ (reg.backend)], `#${id} 指向未知后端 ${reg.backend}`);
  }
});

test("summarize 把 no-backend 从生效数里摘出", () => {
  const entries = [
    { id: 1, status: "applied" },
    { id: 6, status: "applied" },
    { id: 15, status: "applied" },
    { id: 98, status: "applied" },
    { id: 71, status: "na" },
  ];
  const s = summarize(entries, "android-proot");
  assert.equal(s.applied, 4);
  assert.equal(s.noBackend, 2);
  assert.equal(s.effective, 2);
  assert.deepEqual(s.noBackendIds.sort((a, b) => a - b), [6, 15]);
  assert.match(s.verdict, /2\/4/);
});

test("macOS 上不摘任何条", () => {
  const s = summarize([{ id: 6, status: "applied" }, { id: 15, status: "applied" }], "darwin");
  assert.equal(s.noBackend, 0);
  assert.equal(s.effective, 2);
});

test("非 applied 状态不计入", () => {
  const s = summarize([{ id: 1, status: "pending" }, { id: 6, status: "na" }], "android-proot");
  assert.equal(s.applied, 0);
  assert.match(s.verdict, /0\/0/);
});

test("空输入安全", () => {
  const s = summarize(/** @type {Array<{id: number, status: string}>} */ (/** @type {unknown} */ (null)), "android-proot");
  assert.equal(s.applied, 0);
  assert.equal(s.noBackend, 0);
});

test("中文状态名也认", () => {
  const s = summarize([{ id: 6, status: "已清洗" }], "android-proot");
  assert.equal(s.applied, 1);
  assert.equal(s.noBackend, 1);
});

test("partial 状态单独计数，不混进生效数", () => {
  const s = summarize([
    { id: 1, status: "applied" },
    { id: 2, status: "partial" },
    { id: 3, status: "partial" },
  ], "android-proot");
  assert.equal(s.applied, 1);
  assert.equal(s.effective, 1);
  assert.equal(s.partial, 2);
  assert.deepEqual(s.partialIds.sort((a, b) => a - b), [2, 3]);
  assert.match(s.verdict, /2 条只部分生效/);
});

test("没有 partial 时不显示该栏", () => {
  const s = summarize([{ id: 1, status: "applied" }], "android-proot");
  assert.equal(s.partial, 0);
  assert.ok(!/部分生效/.test(s.verdict));
});
