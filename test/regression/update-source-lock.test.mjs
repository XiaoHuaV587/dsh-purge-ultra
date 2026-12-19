/**
 * 更新源锁定回归：浮动分支/标签必须先解析成 commit；显式 commit 可以不依赖远端解析。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyUpdate, resolvedSourceRef, requireResolvedSourceRef } from "../../lib/update.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const COMMIT = "a".repeat(40);

test("浮动 ref 解析出 commit 后，下载与安装记录都钉到 commit", () => {
  assert.equal(resolvedSourceRef("main", COMMIT), COMMIT);
  assert.equal(requireResolvedSourceRef("v1.4.4", COMMIT), COMMIT);
});

test("分支或标签解析不到 commit 时 fail-closed，不按浮动 ref 安装", () => {
  assert.throws(() => requireResolvedSourceRef("main", ""), /浮动分支或标签/);
  assert.throws(() => requireResolvedSourceRef("v1.4.4", "not-a-sha"), /浮动分支或标签/);
});

test("显式 40 位 commit 不需要远端解析结果", () => {
  assert.equal(resolvedSourceRef(COMMIT, ""), COMMIT);
  assert.equal(requireResolvedSourceRef(COMMIT, ""), COMMIT);
});

test("远端 commit 解析失败时，Git fetch/checkout/reset 之前就中止", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "purge-source-lock-"));
  const oldAllow = process.env.PURGE_ULTRA_ALLOW_UPSTREAM_UPDATE;
  process.env.PURGE_ULTRA_ALLOW_UPSTREAM_UPDATE = "1";
  /** @type {string[]} */
  const remoteCalls = [];
  /** @type {Array<[string,string,{force?:boolean}?]>} */
  const gitCalls = [];
  try {
    await assert.rejects(
      applyUpdate(
        [{ kind: "git", dir: tmp }],
        {
          ref: "main",
          force: true,
          pin: false,
          internalHooks: {
            remoteHeadSha: async (ref) => {
              remoteCalls.push(/** @type {string} */ (ref));
              return "";
            },
            gitResetTo: (dir, ref, options) => {
              gitCalls.push([dir, ref, options]);
              throw new Error("Git reset 不应在 commit 锁定前被调用");
            },
          },
        },
      ),
      /浮动分支或标签/,
    );
    assert.deepEqual(remoteCalls, ["main"]);
    assert.deepEqual(gitCalls, []);
  } finally {
    if (oldAllow === undefined) delete process.env.PURGE_ULTRA_ALLOW_UPSTREAM_UPDATE;
    else process.env.PURGE_ULTRA_ALLOW_UPSTREAM_UPDATE = oldAllow;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Git 更新必须使用解析后的 sourceRef，且锁定检查先于 Git 变更", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "update.js"), "utf8");
  const resolveIdx = src.indexOf("const sourceRef = requireResolvedSourceRef");
  const resetIdx = src.indexOf("resetGit(job.dir, sourceRef");
  assert.ok(resolveIdx >= 0, "源码中必须先解析 sourceRef");
  assert.ok(resetIdx > resolveIdx, "Git reset 必须在 sourceRef 锁定之后执行");
  assert.match(src, /resetGit\(job\.dir, sourceRef/, "Git 路径必须传入解析后的 sourceRef");
});
