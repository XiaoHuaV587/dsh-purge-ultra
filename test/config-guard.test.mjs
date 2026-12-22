/**
 * B1 配置守护 + C1 重锚 单测（临时目录，不联网不碰宿主）
 * 运行：node --test test/config-guard.test.mjs test/reanchor.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  guard, listSnapshots, latestSnapshot, restore, historyDir, KEEP_SNAPSHOTS,
} from "../lib/config-guard.js";

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cguard-"));
  const file = path.join(home, "cordis.patch.yml");
  return { home, file };
}
/** @param {string} home @returns {void} */
const cleanup = (home) => fs.rmSync(home, { recursive: true, force: true });

test("首次调用落快照", () => {
  const { home, file } = sandbox();
  fs.writeFileSync(file, "a: 1\n");
  const r = guard(home, file);
  assert.equal(r.changed, true);
  assert.equal(r.warned, false);
  assert.equal(listSnapshots(home).length, 1);
  cleanup(home);
});

test("内容不变不重复落快照", () => {
  const { home, file } = sandbox();
  fs.writeFileSync(file, "a: 1\n");
  guard(home, file);
  const r = guard(home, file);
  assert.equal(r.changed, false);
  assert.equal(listSnapshots(home).length, 1);
  cleanup(home);
});

test("体积暴跌触发告警", () => {
  const { home, file } = sandbox();
  const big = "x".repeat(20000) + "\n";
  fs.writeFileSync(file, big);
  guard(home, file);
  fs.writeFileSync(file, "model: deepseek-flash\n");
  const r = guard(home, file);
  assert.equal(r.changed, true);
  assert.equal(r.warned, true);
  assert.match(r.reason, /疑似被宿主重写/);
  cleanup(home);
});

test("小文件缩水不误报", () => {
  const { home, file } = sandbox();
  fs.writeFileSync(file, "a".repeat(200));
  guard(home, file);
  fs.writeFileSync(file, "b".repeat(20));
  const r = guard(home, file);
  assert.equal(r.warned, false, "低于 shrinkMinBytes 不该告警");
  cleanup(home);
});

test("快照保留上限", () => {
  const { home, file } = sandbox();
  for (let i = 0; i < KEEP_SNAPSHOTS + 5; i++) {
    fs.writeFileSync(file, `v: ${i}\n${"#".repeat(i)}`);
    guard(home, file);
  }
  assert.ok(listSnapshots(home).length <= KEEP_SNAPSHOTS);
  cleanup(home);
});

test("restore 能把快照写回", () => {
  const { home, file } = sandbox();
  fs.writeFileSync(file, "original: yes\n");
  const r = guard(home, file);
  fs.writeFileSync(file, "wiped: yes\n");
  assert.ok(r.snapshot, "快照路径缺失");
  restore(home, path.basename(r.snapshot), file);
  assert.match(fs.readFileSync(file, "utf8"), /original/);
  cleanup(home);
});

test("文件不存在时安全返回", () => {
  const { home } = sandbox();
  const r = guard(home, path.join(home, "nope.yml"));
  assert.equal(r.ok, false);
  assert.equal(r.changed, false);
  cleanup(home);
});

test("latestSnapshot 无快照时返回 null", () => {
  const { home } = sandbox();
  assert.equal(latestSnapshot(home), null);
  assert.equal(fs.existsSync(historyDir(home)), false);
  cleanup(home);
});
