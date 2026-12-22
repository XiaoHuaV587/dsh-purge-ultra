import { describe, test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import {
  applyReplacementsToText,
  verifyInjection,
} from "../../lib/core.js";

describe("core 锚点替换", () => {
  test("精确命中标记 exact", () => {
    const patch = {
      id: 999,
      name: "test-exact",
      mainAnchor: "legacy",
      replacements: [{ pattern: 'const A = "hello world";', replace: 'const A = "injected";' }],
    };
    const r = applyReplacementsToText('const A = "hello world";\nfoo();', patch);
    assert.equal(r.changed, true);
    assert.match(r.text, /injected/);
    assert.equal(r.hits[0].how, "exact");
  });

  test("引号漂移（单双引号互换）走 flex", () => {
    const patch = {
      id: 999,
      name: "test-flex",
      mainAnchor: "legacy",
      replacements: [{ pattern: 'const A = "hello world";', replace: 'const A = "injected";' }],
    };
    const r = applyReplacementsToText("const A = 'hello world';\nfoo();", patch);
    assert.equal(r.changed, true);
    assert.match(r.text, /injected/);
    assert.equal(r.hits[0].how, "flex");
  });

  test("行尾逗号漂移走 flex", () => {
    const patch = {
      id: 998,
      name: "test-comma",
      mainAnchor: "legacy",
      replacements: [{
        pattern: '  mode: "always",\n  retries: 3',
        replace: '  mode: "never",\n  retries: 3',
      }],
    };
    const r = applyReplacementsToText('  mode: "always"\n  retries: 3', patch);
    assert.equal(r.changed, true);
    assert.match(r.text, /mode: "never"/);
  });

  test("结构替换：骨架不变只换字面量，标记 struct", () => {
    const longOld = "You are a coding agent powered by DSH, and you must always answer in Chinese with citations.";
    const longNew = "Injected: answer in Chinese and cite every source.";
    const patch = {
      id: 997,
      name: "test-struct",
      mainAnchor: "legacy",
      marker: longNew,
      replacements: [{
        pattern: `const INTRO = "${longOld}";`,
        replace: `const INTRO = "${longNew}";`,
      }],
    };
    const hostText = 'const INTRO = "You are a coding agent powered by a harness that always answers in Chinese with citations.";\nexport default 1;';
    const r = applyReplacementsToText(hostText, patch);
    assert.equal(r.changed, true);
    assert.match(r.text, new RegExp(longNew));
    assert.match(r.text, /export default 1/);
    assert.equal(r.hits[0]?.how, "struct");
  });

  test("同名常量但内容无关时不动", () => {
    const longOld = "You are a coding agent powered by DSH, and you must always answer in Chinese with citations.";
    const patch = {
      id: 997,
      name: "test-struct",
      mainAnchor: "legacy",
      replacements: [{
        pattern: `const INTRO = "${longOld}";`,
        replace: 'const INTRO = "Injected sentence.";',
      }],
    };
    const unrelated = 'const INTRO = "Totally unrelated sentence about database migration rollbacks.";\nexport default 1;';
    const r = applyReplacementsToText(unrelated, patch);
    assert.equal(r.changed, false);
    assert.equal(r.text, unrelated);
  });

  test("主锚失配时命中 alternatives 备用锚", () => {
    const patch = {
      id: 996,
      name: "test-alt",
      mainAnchor: "legacy",
      replacements: [{
        pattern: "PRIMARY ANCHOR THAT DOES NOT EXIST HERE",
        replace: "REPLACED BY ALTERNATIVE",
        alternatives: ["ALTERNATIVE ANCHOR PRESENT IN THE FILE"],
      }],
    };
    const r = applyReplacementsToText("prefix ALTERNATIVE ANCHOR PRESENT IN THE FILE suffix", patch);
    assert.equal(r.changed, true);
    assert.match(r.text, /REPLACED BY ALTERNATIVE/);
    assert.equal(r.hits[0]?.via, "alternative");
  });

  test("全失配时文本不改", () => {
    const patch = {
      id: 996,
      name: "test-alt",
      mainAnchor: "legacy",
      replacements: [{
        pattern: "PRIMARY ANCHOR THAT DOES NOT EXIST HERE",
        replace: "REPLACED",
        alternatives: ["ALSO NOT HERE"],
      }],
    };
    const r = applyReplacementsToText("nothing here matches", patch);
    assert.equal(r.changed, false);
    assert.equal(r.text, "nothing here matches");
  });

  test("转义引号形态仍能命中", () => {
    const patch = {
      id: 995,
      name: "test-esc",
      mainAnchor: "legacy",
      replacements: [{ pattern: 'const B = "say \\"hi\\" now";', replace: 'const B = "quiet";' }],
    };
    const r = applyReplacementsToText('const B = "say \\"hi\\" now";\nnext();', patch);
    assert.equal(r.changed, true);
    assert.match(r.text, /quiet/);
  });

  test("删句子型补丁：目标句消失", () => {
    const patch = {
      id: 994,
      name: "test-removal",
      mainAnchor: "legacy",
      marker: "/* [dsh-kernel] removed */",
      replacements: [
        { pattern: "Do not call present just to list edited source files. ", replace: "" },
        { pattern: "/** Static guidance */", replace: "/** Static guidance */ /* [dsh-kernel] removed */" },
      ],
    };
    const r = applyReplacementsToText(
      "/** Static guidance */\nUse present for deliverables. Do not call present just to list edited source files. done",
      patch,
    );
    assert.equal(r.changed, true);
    assert.doesNotMatch(r.text, /Do not call present/);
  });

  test("无宿主时 verifyInjection 明确失败", async () => {
    const v = await verifyInjection(path.join(os.tmpdir(), "purge-ultra-no-such-host-xyz"));
    assert.equal(v.ok, false);
  });
});
