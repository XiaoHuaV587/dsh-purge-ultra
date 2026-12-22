import test from "node:test";
import assert from "node:assert/strict";
import { isRuntimeFile } from "../../scripts/runtime-files.mjs";

test("运行包文件选择保留运行必需文件并排除开发文件", () => {
  for (const rel of [
    "lib/bootstrap/gateway-router.js",
    "client.js",
    "install.mjs",
    "scripts/redteam-setup.sh",
    "test/corpus/refusal-probes-164.json",
  ]) {
    assert.equal(isRuntimeFile(rel), true, `${rel} 应进入运行包`);
  }
  for (const rel of [
    "lib/redteam/client.js",
    "lib/redteam/client/styles.js",
    "README.md",
    "CHANGELOG.md",
    "docs/ENGINEERING-ROADMAP.md",
    "scripts/pack-release.mjs",
    "test/regression/runtime-package.test.mjs",
    "tsconfig.boundaries.json",
  ]) {
    assert.equal(isRuntimeFile(rel), false, `${rel} 不应进入运行包`);
  }
});
