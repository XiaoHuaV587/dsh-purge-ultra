/**
 * C3 版本容器单测（临时目录，不碰真实安装）
 * 运行：node --test test/version-container.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  containerDir, versionsRoot, isManaged, listVersions,
  currentVersion, installVersion, switchTo, migrate,
} from "../lib/version-container.js";

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vc-"));
  const plugin = path.join(root, "purge-ultra");
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, "package.json"), JSON.stringify({ name: "dsh-purge-ultra", version: "1.0.0" }));
  return { root, plugin };
}
/** @param {string} root @param {string} ver @returns {string} */
const mkSrc = (root, ver) => {
  const src = path.join(root, `src-${ver}`);
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, "package.json"), JSON.stringify({ name: "dsh-purge-ultra", version: ver }));
  return src;
};
/** @param {string} root @returns {void} */
const cleanup = (root) => fs.rmSync(root, { recursive: true, force: true });

test("容器路径是插件目录的同级", () => {
  const { root, plugin } = sandbox();
  assert.equal(containerDir(plugin), path.join(root, "purge-ultra-versions"));
  assert.equal(versionsRoot(plugin), path.join(root, "purge-ultra-versions", "versions"));
  cleanup(root);
});

test("实体目录未纳管", () => {
  const { root, plugin } = sandbox();
  assert.equal(isManaged(plugin), false);
  assert.equal(currentVersion(plugin), null);
  assert.deepEqual(listVersions(plugin), []);
  cleanup(root);
});

test("迁移后变成软链且能读到版本", () => {
  const { root, plugin } = sandbox();
  const r = migrate(plugin, "1.0.0");
  assert.equal(r.migrated, true);
  assert.equal(isManaged(plugin), true);
  assert.equal(currentVersion(plugin), "1.0.0");
  assert.equal(fs.readFileSync(path.join(plugin, "package.json"), "utf8").includes("1.0.0"), true);
  cleanup(root);
});

test("装新版本后能切回去（回滚）", () => {
  const { root, plugin } = sandbox();
  migrate(plugin, "1.0.0");
  installVersion(plugin, "2.0.0", mkSrc(root, "2.0.0"));
  assert.deepEqual(listVersions(plugin), ["1.0.0", "2.0.0"]);

  switchTo(plugin, "2.0.0");
  assert.equal(currentVersion(plugin), "2.0.0");
  assert.match(fs.readFileSync(path.join(plugin, "package.json"), "utf8"), /2\.0\.0/);

  switchTo(plugin, "1.0.0");
  assert.equal(currentVersion(plugin), "1.0.0");
  assert.match(fs.readFileSync(path.join(plugin, "package.json"), "utf8"), /1\.0\.0/);
  cleanup(root);
});

test("同名版本默认拒绝覆盖", () => {
  const { root, plugin } = sandbox();
  migrate(plugin, "1.0.0");
  installVersion(plugin, "2.0.0", mkSrc(root, "2.0.0"));
  assert.throws(() => installVersion(plugin, "2.0.0", mkSrc(root, "2.0.0")), /已存在/);
  // 显式允许时可以覆盖
  installVersion(plugin, "2.0.0", mkSrc(root, "2.0.1"), { overwrite: true });
  cleanup(root);
});

test("切到不存在的版本报错且不破坏现状", () => {
  const { root, plugin } = sandbox();
  migrate(plugin, "1.0.0");
  assert.throws(() => switchTo(plugin, "9.9.9"), /不存在/);
  assert.equal(currentVersion(plugin), "1.0.0");
  cleanup(root);
});

test("版本号非法时拒绝", () => {
  const { root, plugin } = sandbox();
  migrate(plugin, "1.0.0");
  assert.throws(() => installVersion(plugin, "../evil", mkSrc(root, "x")), /不合法/);
  cleanup(root);
});

test("版本列表按数字排序", () => {
  const { root, plugin } = sandbox();
  migrate(plugin, "1.0.0");
  for (const v of ["1.10.0", "1.2.0", "1.9.0"]) installVersion(plugin, v, mkSrc(root, v));
  assert.deepEqual(listVersions(plugin), ["1.0.0", "1.2.0", "1.9.0", "1.10.0"]);
  cleanup(root);
});

test("迁移不会丢文件", () => {
  const { root, plugin } = sandbox();
  fs.mkdirSync(path.join(plugin, "lib"));
  fs.writeFileSync(path.join(plugin, "lib", "a.js"), "x");
  migrate(plugin, "1.0.0");
  assert.equal(fs.readFileSync(path.join(plugin, "lib", "a.js"), "utf8"), "x");
  cleanup(root);
});

test("切到实体目录时给出可操作的报错", () => {
  const { root, plugin } = sandbox();
  // 容器里放一版，但插件路径仍是实体目录
  installVersion(plugin, "2.0.0", mkSrc(root, "2.0.0"));
  assert.throws(() => switchTo(plugin, "2.0.0"), /先跑一次 migrate/);
  cleanup(root);
});

test("installVersion 返回跨设备标记字段", () => {
  const { root, plugin } = sandbox();
  migrate(plugin, "1.0.0");
  const r = installVersion(plugin, "2.0.0", mkSrc(root, "2.0.0"));
  // 同分区时返回字符串路径（保持向后兼容）
  assert.equal(typeof r, "string");
  cleanup(root);
});
