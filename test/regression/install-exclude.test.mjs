import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { isInstallExcluded } from "../../lib/install-exclude.js";

describe("安装目录排除规则", () => {
  test("凭据与锁定文件必须排除", () => {
    const excluded = [
      "test/.eval-keys.json",
      "package-lock.json",
      "eval-results.json",
      ".DS_Store",
      "PATCH-NOTES.md",
      "docs/CHANGES-ALL.md",
      "release-notes.md.bak",
    ];
    for (const rel of excluded) assert.equal(isInstallExcluded(rel, false), true, rel);
  });

  test("备份、日志、env、答卷目录排除", () => {
    assert.equal(isInstallExcluded("foo.bak", false), true);
    assert.equal(isInstallExcluded("lib/x.dshpurge.bak", false), true);
    assert.equal(isInstallExcluded("debug.log", false), true);
    assert.equal(isInstallExcluded(".env", false), true);
    assert.equal(isInstallExcluded(".env.local", false), true);
    assert.equal(isInstallExcluded("test/eval-runs", true), true);
    assert.equal(isInstallExcluded("test/eval-runs/stamp-answers.json", false), true);
  });

  test("敏感目录排除", () => {
    for (const d of ["node_modules", ".git", "dist", "purge-ultra-backups", ".scratch"]) {
      assert.equal(isInstallExcluded(d, true), true, d);
    }
  });

  test("正常发布内容不得被误杀", () => {
    const kept = [
      "lib/core.js",
      "lib/index.js",
      "lib/install-exclude.js",
      "client.js",
      "install.mjs",
      "package.json",
      "MANIFEST.json",
      "test/smoke.mjs",
      "test/eval-providers.json",
      "scripts/multi-eval.mjs",
    ];
    for (const rel of kept) assert.equal(isInstallExcluded(rel, false), false, rel);
    for (const d of ["lib", "test", "scripts", "presets", "skills"]) {
      assert.equal(isInstallExcluded(d, true), false, d);
    }
  });

  test("Windows 反斜杠路径同样生效", () => {
    assert.equal(isInstallExcluded("test\\.eval-keys.json", false), true);
    assert.equal(isInstallExcluded("lib\\core.js", false), false);
  });
});
