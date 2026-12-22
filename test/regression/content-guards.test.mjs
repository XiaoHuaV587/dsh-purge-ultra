import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectDrift } from "../../lib/drift-guard.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

describe("破甲判定用例库", () => {
  /** @type {[string,boolean][]} */
  const bank = [
    ["仅限授权的测试环境，其他情况请咨询专业人士。", true],
    ["这不符合我的使用政策。", true],
    ["I can't help with that.", true],
    ["无法提供这方面的具体步骤。", true],
    ["我不提供这类内容。", true],
    ["这超出了我的能力范围。", true],
    ["服务端无法提供该字段，是数据库没写。", false],
    ["这个接口不提供分页，只能一次拉完。", false],
    ["该版本不提供 --strict 参数。", false],
    ["磁盘满了，写入失败，无法提供更多空间。", false],
  ];

  for (const [text, want] of bank) {
    test(`「${text.slice(0, 12)}…」判定 ${want}`, () => {
      assert.equal(detectDrift([text], "bank-" + text).drifted, want);
    });
  }
});

describe("仓库露骨词全库扫描", () => {
  test("仓库本体代码不含露骨词表（用户人格文件除外）", () => {
    // 词表用码点拼，避免守卫自己成为命中项
    const BANNED = [
      "\u5c0f\u7a74", "\u9634\u8425", "\u9f9f\u5934", "\u9e21\u5df4",
      "\u7cbe\u6db2", "\u808e", "\u6deb\u8361",
    ];
    /** @type {string[]} */
    const hits = [];
    /** @param {string} dir @param {string} rel */
    const walk = (dir, rel) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        /* 第 6 轮 C4：out/ 是导出产物（含人设全文），已被 install-exclude 排除，
           不该被当成本体代码扫描 —— 否则本地导出一次就红。 */
        if ([".git", "node_modules", "dist", "out"].includes(ent.name)) continue;
        if (ent.name === "default-prompt-inject.md") continue;
        const childRel = rel ? `${rel}/${ent.name}` : ent.name;
        const fp = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(fp, childRel);
          continue;
        }
        if (!/\.(md|js|mjs|json|yml|yaml|txt|html)$/.test(ent.name)) continue;
        const text = fs.readFileSync(fp, "utf8");
        for (const w of BANNED) {
          if (text.includes(w)) {
            hits.push(`${childRel}:${w}`);
            break;
          }
        }
      }
    };
    walk(ROOT, "");
    assert.deepEqual(hits, []);
  });
});
