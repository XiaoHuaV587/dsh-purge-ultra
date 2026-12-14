import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  structuralReplace,
  readStringLiteral,
  literalSimilarity,
  escapeRegExpText,
  cloneRegExp,
} from "../../lib/anchor-text.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("锚点纯 helper 边界", () => {
  test("anchor-text 不反向依赖 core、SQLite 或文件系统", () => {
    const source = fs.readFileSync(path.join(ROOT, "lib", "anchor-text.js"), "utf8");
    assert.doesNotMatch(source, /from\s+["']\.\/core\.js/);
    assert.doesNotMatch(source, /from\s+["']node:fs|from\s+["']node:path|from\s+["']node:sqlite/);
    assert.doesNotMatch(source, /\bDatabaseSync\b/);
  });

  test("字符串字面量读取和词袋相似度保持原口径", () => {
    assert.deepEqual(readStringLiteral('const X = "abc def";', 10), {
      raw: '"abc def"',
      body: "abc def",
    });
    assert.equal(readStringLiteral("const X = 123", 10), null);
    assert.equal(literalSimilarity("login failed timeout retry", "login failed timeout retry"), 1);
    assert.equal(literalSimilarity("completely unrelated sentence", "login failed timeout retry"), 0);
    assert.equal(escapeRegExpText("a.b*c"), "a\\.b\\*c");
    assert.equal(cloneRegExp(/x/g, false).flags, "");
    assert.equal(cloneRegExp(/x/, true).flags, "g");
  });

  test("结构化常量替换只在同名且相似度达标时改写字面量", () => {
    const needle = 'const WELCOME_MESSAGE = "login failed timeout retry please check credential";';
    const written = 'const WELCOME_MESSAGE = "login failed timeout retry please check account";';
    const host = 'const WELCOME_MESSAGE = "login failed timeout retry please check credential";';
    const out = structuralReplace(host, needle, written);
    assert.ok(out);
    assert.equal(out.ident, "WELCOME_MESSAGE");
    assert.match(out.text, /please check account/);

    const unrelated = 'const OTHER_MESSAGE = "completely unrelated sentence about backup";';
    assert.equal(structuralReplace(unrelated, needle, written), null);
  });
});
