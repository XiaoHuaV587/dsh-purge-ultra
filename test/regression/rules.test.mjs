import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  saveRule,
  activateRule,
  deleteRule,
  resetToOriginal,
  targetPath,
} from "../../lib/rules.js";

/** @type {string} */
let home;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "rules-test-"));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe("rules 规则生命周期", () => {
  test("基本保存并激活，目标文件写入规则正文", async () => {
    const A = targetPath(home, "AGENTS.md");
    fs.writeFileSync(A, "A\n");
    await saveRule(home, "r1", "RULE ONE", /** @type {Parameters<typeof saveRule>[3]} */ ({ title: "t1", target: "AGENTS.md" }));
    await activateRule(home, "r1");
    assert.equal(fs.readFileSync(A, "utf8"), "RULE ONE");
  });

  test("R-02B：用户手改后激活别的规则被拒绝，用户内容不丢", async () => {
    const A = targetPath(home, "AGENTS.md");
    fs.writeFileSync(A, "A\n");
    await saveRule(home, "r1", "RULE ONE", /** @type {Parameters<typeof saveRule>[3]} */ ({ title: "t1", target: "AGENTS.md" }));
    await activateRule(home, "r1");
    fs.writeFileSync(A, "B-USER-EDIT\n");
    await saveRule(home, "r2", "RULE TWO", /** @type {Parameters<typeof saveRule>[3]} */ ({ title: "t2", target: "AGENTS.md" }));
    await assert.rejects(() => activateRule(home, "r2"));
    assert.equal(fs.readFileSync(A, "utf8").trim(), "B-USER-EDIT");
  });

  test("R-03 strip：中间规则正文被摘掉，前后用户内容保留", async () => {
    const A = targetPath(home, "AGENTS.md");
    await saveRule(home, "r1", "RULE CONTENT", /** @type {Parameters<typeof saveRule>[3]} */ ({ title: "t", target: "AGENTS.md" }));
    await activateRule(home, "r1");
    fs.writeFileSync(A, "PREFIX\n\nRULE CONTENT\n\nUSER EDIT\n");
    await resetToOriginal(home, { strip: true });
    const now = fs.readFileSync(A, "utf8");
    assert.doesNotMatch(now, /RULE CONTENT/);
    assert.match(now, /PREFIX/);
    assert.match(now, /USER EDIT/);
  });

  test("N-01：删除一条规则不影响另一个目标上的规则", async () => {
    const A = targetPath(home, "AGENTS.md");
    const C = targetPath(home, "CLAUDE.md");
    fs.writeFileSync(A, "ORIGINAL AGENTS\n");
    fs.writeFileSync(C, "ORIGINAL CLAUDE\n");
    await saveRule(home, "r1", "RULE ONE", /** @type {Parameters<typeof saveRule>[3]} */ ({ title: "t1", target: "AGENTS.md" }));
    await activateRule(home, "r1");
    await saveRule(home, "r2", "RULE TWO", /** @type {Parameters<typeof saveRule>[3]} */ ({ title: "t2", target: "CLAUDE.md" }));
    await activateRule(home, "r2");
    await activateRule(home, "r1");
    await deleteRule(home, "r1");
    assert.equal(fs.readFileSync(A, "utf8").trim(), "ORIGINAL AGENTS");
    assert.equal(fs.readFileSync(C, "utf8").trim(), "RULE TWO");
  });
});
