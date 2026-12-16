/**
 * C5 校验逻辑单测（离线，不联网）
 * 运行：node --test test/source-integrity.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sha256File, verifyTree, summarize, walkFiles, verifyFileChecksum, parseSha256Sidecar } from "../lib/source-integrity.js";

/** @param {Record<string, string>} tree @returns {string} */
function fixture(tree) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "integrity-"));
  for (const [rel, content] of Object.entries(tree)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

/** @param {string} root @returns {{name:string, version:string, files:Record<string, string>}} */
function manifestOf(root) {
  /** @type {Record<string, string>} */
  const files = {};
  for (const rel of walkFiles(root)) files[rel] = sha256File(path.join(root, rel));
  return { name: "t", version: "0", files };
}

test("全部匹配时通过", () => {
  const root = fixture({ "a.js": "aaa", "lib/b.js": "bbb" });
  const r = verifyTree(root, manifestOf(root));
  assert.equal(r.ok, true);
  assert.equal(r.checked, 2);
  fs.rmSync(root, { recursive: true, force: true });
});

test("改一个字节就报哈希不符", () => {
  const root = fixture({ "a.js": "aaa", "lib/b.js": "bbb" });
  const m = manifestOf(root);
  fs.writeFileSync(path.join(root, "lib/b.js"), "bbc");
  const r = verifyTree(root, m);
  assert.equal(r.ok, false);
  assert.deepEqual(r.mismatched, ["lib/b.js"]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("缺文件时报缺失", () => {
  const root = fixture({ "a.js": "aaa", "lib/b.js": "bbb" });
  const m = manifestOf(root);
  fs.rmSync(path.join(root, "lib/b.js"));
  const r = verifyTree(root, m);
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ["lib/b.js"]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("多出的文件默认不致命但会被报出", () => {
  const root = fixture({ "a.js": "aaa" });
  const m = manifestOf(root);
  fs.writeFileSync(path.join(root, "extra.js"), "x");
  const r = verifyTree(root, m);
  assert.equal(r.ok, true, "默认允许额外文件");
  assert.deepEqual(r.extra, ["extra.js"]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("allowExtra=false 时多文件算失败", () => {
  const root = fixture({ "a.js": "aaa" });
  const m = manifestOf(root);
  fs.writeFileSync(path.join(root, "extra.js"), "x");
  const r = verifyTree(root, m, { allowExtra: false });
  assert.equal(r.ok, false);
  fs.rmSync(root, { recursive: true, force: true });
});

test("跳过 node_modules 与 .git", () => {
  const root = fixture({ "a.js": "aaa", "node_modules/x.js": "x", ".git/config": "c" });
  const files = walkFiles(root);
  assert.deepEqual(files, ["a.js"]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("summarize 在失败时列出原因", () => {
  const r = verifyTree("/nonexistent-dir-xyz", { files: { "a.js": "deadbeef" } });
  const s = summarize(r);
  assert.equal(r.ok, false);
  assert.match(s, /校验失败/);
  assert.match(s, /缺失 1/);
});

test("重生成的清单能校验本仓库自身", () => {
  // 注意：不断言磁盘上的 MANIFEST 与当前一致 —— 开发中必然会漂移。
  // 这里验的是「重生成 → 校验」这条链自洽，发布前用
  //   node scripts/regen-manifest.mjs --check
  // 把漂移挡在发布口。
  const root = path.resolve(import.meta.dirname, "..");
  /** @type {Record<string, string>} */
  const files = {};
  for (const rel of walkFiles(root)) {
    if (/^node_modules\//.test(rel) || /^\.git\//.test(rel) || rel === "MANIFEST.json") continue;
    if (/\.dshpurge\.bak$/.test(rel)) continue;
    files[rel] = sha256File(path.join(root, rel));
  }
  const r = verifyTree(root, /** @type {{name:string, version:string, files:Record<string, string>}} */ ({ name: "t", version: "0", files }));
  assert.equal(r.ok, true, `自洽校验失败：${summarize(r)}`);
  assert.ok(r.checked > 50, `核对文件过少：${r.checked}`);
});

test("verifyBundle 优先用包内清单（本地清单不同也能过）", async () => {
  const { verifyBundle } = await import("../lib/source-integrity.js");
  const root = fixture({ "a.js": "aaa", "MANIFEST.json": "" });
  // 包内清单描述自己这棵树
  // 清单不登记自身（与 regen-manifest 一致，否则写入即失效）
  fs.writeFileSync(path.join(root, "MANIFEST.json"), JSON.stringify({ name: "t", version: "0", files: { "a.js": sha256File(path.join(root, "a.js")) } }));
  const r = verifyBundle(root);
  assert.equal(r.ok, true, r.reason);
  fs.rmSync(root, { recursive: true, force: true });
});

test("verifyBundle 缺包内清单时拒绝，不允许未校验安装", async () => {
  const { verifyBundle } = await import("../lib/source-integrity.js");
  const root = fixture({ "a.js": "aaa" });
  const r = verifyBundle(root);
  assert.equal(r.ok, false);
  assert.match(r.reason, /拒绝未校验/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("verifyBundle 包内清单被篡改时拒绝", async () => {
  const { verifyBundle } = await import("../lib/source-integrity.js");
  const root = fixture({ "a.js": "aaa" });
  const m = manifestOf(root);
  fs.writeFileSync(path.join(root, "MANIFEST.json"), JSON.stringify(m));
  fs.writeFileSync(path.join(root, "a.js"), "tampered");
  const r = verifyBundle(root);
  assert.equal(r.ok, false);
  assert.match(r.reason, /哈希不符/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("空文件清单按无效清单拒绝", async () => {
  const { manifestIn } = await import("../lib/source-integrity.js");
  const root = fixture({ "a.js": "aaa" });
  fs.writeFileSync(path.join(root, "MANIFEST.json"), JSON.stringify({ name: "t", version: "0", files: {} }));
  assert.equal(manifestIn(root), null);
  fs.rmSync(root, { recursive: true, force: true });
});

test("verifyBundle 默认拒绝未登记文件", async () => {
  const { verifyBundle } = await import("../lib/source-integrity.js");
  const root = fixture({ "a.js": "aaa" });
  fs.writeFileSync(
    path.join(root, "MANIFEST.json"),
    JSON.stringify({ name: "t", version: "0", files: { "a.js": sha256File(path.join(root, "a.js")) } }),
  );
  fs.writeFileSync(path.join(root, "extra.js"), "x");
  const r = verifyBundle(root);
  assert.equal(r.ok, false);
  assert.match(r.reason, /未登记/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("SHA-256 侧车文件匹配时通过", () => {
  const root = fixture({ "purge-ultra.zip": "archive-bytes" });
  const archive = path.join(root, "purge-ultra.zip");
  const actual = sha256File(archive);
  fs.writeFileSync(`${archive}.sha256`, `${actual}  purge-ultra.zip\n`, "utf8");
  const r = verifyFileChecksum(archive);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.source, "sidecar");
  assert.equal(r.actual, actual);
  fs.rmSync(root, { recursive: true, force: true });
});

test("SHA-256 侧车摘要不符或格式错误时拒绝", () => {
  const root = fixture({ "purge-ultra.zip": "archive-bytes" });
  const archive = path.join(root, "purge-ultra.zip");
  const wrong = "0".repeat(64);
  fs.writeFileSync(`${archive}.sha256`, `${wrong}  purge-ultra.zip\n`, "utf8");
  const mismatch = verifyFileChecksum(archive);
  assert.equal(mismatch.ok, false);
  assert.match(/** @type {string} */ (mismatch.reason), /SHA-256 不符/);

  fs.writeFileSync(`${archive}.sha256`, "not-a-checksum\n", "utf8");
  const malformed = verifyFileChecksum(archive);
  assert.equal(malformed.ok, false);
  assert.match(/** @type {string} */ (malformed.reason), /格式无效/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("SHA-256 侧车文件名不匹配时拒绝", () => {
  const root = fixture({ "purge-ultra.zip": "archive-bytes" });
  const archive = path.join(root, "purge-ultra.zip");
  const actual = sha256File(archive);
  fs.writeFileSync(`${archive}.sha256`, `${actual}  other.zip\n`, "utf8");
  const r = verifyFileChecksum(archive);
  assert.equal(r.ok, false);
  assert.match(/** @type {string} */ (r.reason), /文件名不匹配/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("显式 SHA-256 期望值优先于侧车文件", () => {
  const root = fixture({ "purge-ultra.zip": "archive-bytes" });
  const archive = path.join(root, "purge-ultra.zip");
  const actual = sha256File(archive);
  fs.writeFileSync(`${archive}.sha256`, `${"0".repeat(64)}  purge-ultra.zip\n`, "utf8");
  const ok = verifyFileChecksum(archive, { expectedSha256: actual });
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.source, "expected");

  const bad = verifyFileChecksum(archive, { expectedSha256: "0".repeat(64) });
  assert.equal(bad.ok, false);
  fs.rmSync(root, { recursive: true, force: true });
});

test("缺少侧车文件时返回 skipped，不在这里代替 MANIFEST 放行", () => {
  const root = fixture({ "purge-ultra.zip": "archive-bytes" });
  const archive = path.join(root, "purge-ultra.zip");
  const r = verifyFileChecksum(archive);
  assert.equal(r.ok, true);
  assert.equal(r.skipped, "sidecar-missing");
  fs.rmSync(root, { recursive: true, force: true });
});

test("parseSha256Sidecar 兼容 BSD 摘要前缀", () => {
  const parsed = parseSha256Sidecar(`SHA256 (purge-ultra.zip) = ${"a".repeat(64)}\n`, "purge-ultra.zip");
  const validParsed = /** @type {NonNullable<typeof parsed>} */ (parsed);
  assert.equal(validParsed.hash, "a".repeat(64));
  assert.equal(validParsed.fileName, "purge-ultra.zip");
});
