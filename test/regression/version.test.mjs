import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  parseVersion,
  compareVersions,
  versionIsNewer,
} from "../../lib/version.js";

describe("version 版本比较", () => {
  test("预发布号按段比较：beta.9 小于 beta.10", () => {
    assert.equal(compareVersions("1.0.0-beta.9", "1.0.0-beta.10"), -1);
    assert.equal(versionIsNewer("1.0.0-beta.9", "1.0.0-beta.10"), false);
  });

  test("核心三段版本号逐段比较", () => {
    assert.equal(compareVersions("1.2.0", "1.10.0"), -1);
    assert.equal(compareVersions("2.0.0", "1.99.99"), 1);
    assert.equal(compareVersions("1.0.1", "1.0.1"), 0);
  });

  test("正式版优先级高于预发布版", () => {
    assert.equal(compareVersions("1.0.0", "1.0.0-rc.1"), 1);
    assert.equal(compareVersions("1.0.0-alpha", "1.0.0"), -1);
  });

  test("build metadata（+xxx）不参与优先级比较", () => {
    assert.equal(compareVersions("1.1.0+meta", "1.1.0"), 0);
    assert.equal(compareVersions("1.1.0-build.5", "1.1.0+other"), -1);
  });

  test("带 v 前缀也能解析", () => {
    const parsed = parseVersion("v1.2.3");
    assert.ok(parsed);
    assert.deepEqual(parsed.core, [1, 2, 3]);
  });

  test("无法解析的版本返回 null（不再当成'相同'）", () => {
    assert.equal(parseVersion("not-a-version"), null);
    assert.equal(compareVersions("garbage", "1.0.0"), null);
  });

  test("versionIsNewer 空值语义", () => {
    assert.equal(versionIsNewer("", "1.0.0"), false);
    assert.equal(versionIsNewer("1.0.0", ""), true);
  });

  test("数字段优先级低于字母段（semver 规则）", () => {
    assert.equal(compareVersions("1.0.0-1", "1.0.0-alpha"), -1);
  });
});
