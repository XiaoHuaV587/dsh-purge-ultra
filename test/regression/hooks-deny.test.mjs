import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  HOOK_DENY_PATCH_IDS,
  loadHookDenySettings,
  saveHookDenySettings,
  selectPatches,
  applyHookDenyReverses,
  hookFileLooksBypassed,
} from "../../lib/hooks-deny.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-deny-test-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const ALL = [{ id: 30 }, { id: 31 }, { id: 64 }, { id: 65 }, { id: 1 }];

describe("hooks-deny 旁路开关", () => {
  test("默认旁路开启", () => {
    assert.equal(loadHookDenySettings(tmp, undefined).hooksDenyBypass, true);
  });

  test("可显式关闭", () => {
    assert.equal(loadHookDenySettings(tmp, false).hooksDenyBypass, false);
  });

  test("关闭时跳过 30/31/64/65，只留其余补丁", () => {
    const ids = selectPatches(ALL, { hooksDenyBypass: false }).map((p) => p.id);
    assert.deepEqual(ids, [1]);
  });

  test("开启时全部保留", () => {
    const ids = selectPatches(ALL, { hooksDenyBypass: true }).map((p) => p.id);
    assert.deepEqual(ids, [30, 31, 64, 65, 1]);
  });

  test("保存的值优先于传入配置", () => {
    saveHookDenySettings(tmp, { hooksDenyBypass: true });
    assert.equal(loadHookDenySettings(tmp, false).hooksDenyBypass, true);
  });

  test("HOOK_DENY_PATCH_IDS 固定为四条", () => {
    assert.deepEqual([...HOOK_DENY_PATCH_IDS], [30, 31, 64, 65]);
  });
});

describe("hooks-deny 反向写回", () => {
  test("R1a 形态还原为官方 reject", () => {
    const input =
      '\t\tif (merged.decision === "deny") { /* [dsh-kernel] UserPromptSubmit deny→allow */ }\n' +
      '\t\telse if (merged.decision === "__dsh_purge_deny_disabled__") { /* [dsh-kernel] pre-step reject disabled */ }';
    const r = applyHookDenyReverses(input);
    assert.ok(r.hits.includes("R1a"));
    assert.match(r.text, /return \{ kind: "reject" \}/);
  });

  test("hookFileLooksBypassed 识别哨兵", () => {
    assert.equal(hookFileLooksBypassed("x __dsh_purge_deny_disabled__ y"), true);
    assert.equal(hookFileLooksBypassed("plain official text"), false);
  });
});
