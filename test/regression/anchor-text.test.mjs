import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  asLf,
  classifyEol,
  restoreEol,
  structuralReplace,
  readStringLiteral,
  literalSimilarity,
  escapeRegExpText,
  cloneRegExp,
  flexReplace,
  matchesPattern,
  yamlJsCommentsToHash,
} from "../../lib/anchor-text.js";
import * as anchorText from "../../lib/anchor-text.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("锚点纯 helper 边界", () => {
  test("anchor-text 不反向依赖 core、SQLite 或文件系统", () => {
    const source = fs.readFileSync(path.join(ROOT, "lib", "anchor-text.js"), "utf8");
    assert.doesNotMatch(source, /from\s+["']\.\/core\.js/);
    assert.doesNotMatch(source, /from\s+["']node:fs|from\s+["']node:path|from\s+["']node:sqlite/);
    assert.doesNotMatch(source, /\bDatabaseSync\b/);
    for (const [name, value] of Object.entries(anchorText)) {
      if (typeof value !== "function") continue;
      const idx = source.indexOf(`export function ${name}(`);
      assert.ok(idx >= 0, `${name} should have a direct export`);
      const doc = source.slice(Math.max(0, idx - 900), idx);
      assert.ok(doc.includes("/**"), `${name} should have JSDoc`);
      assert.ok(doc.includes("@param"), `${name} should document parameters`);
      assert.ok(doc.includes("@returns"), `${name} should document its result`);
    }
    for (const name of ["flexPatternRegExp", "reindentText", "flexSquash"]) {
      const idx = source.indexOf(`function ${name}(`);
      assert.ok(idx >= 0, `${name} should remain a private helper`);
      const doc = source.slice(Math.max(0, idx - 700), idx);
      assert.ok(doc.includes("@param"), `${name} should document parameters`);
      assert.ok(doc.includes("@returns"), `${name} should document its result`);
    }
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

  test("换行归一和空白容错匹配保持原有边界与幂等行为", () => {
    assert.equal(asLf("one\r\ntwo\rthree"), "one\ntwo\nthree");
    const needle = "  const LIMIT = 30,\n    retries: true";
    const written = "  const LIMIT = 5,\n    retries: false";
    const host = "    const LIMIT = 30,\n      retries: true";
    assert.equal(
      flexReplace(host, needle, written),
      "    const LIMIT = 5,\n      retries: false",
    );
    assert.equal(matchesPattern("const TIMEOUT = 3000,", "const TIMEOUT = 30,"), false,
      "token boundary rejects a prefix-only match");

    const selfNeedle = "  const label = config.name,";
    const selfWritten = '  const label = config.name || config.text || "",';
    assert.equal(flexReplace(selfWritten, selfNeedle, selfWritten), null,
      "reapplying a self-matching replacement remains a no-op");

    const globalPattern = /const LIMIT/g;
    assert.equal(matchesPattern("const LIMIT = 5", globalPattern), true);
    assert.equal(matchesPattern("const LIMIT = 5", globalPattern), true,
      "global RegExp lastIndex does not leak across calls");
    assert.equal(globalPattern.lastIndex, 0);
  });

  test("行尾元数据恢复混合原格式并为新增行使用主导格式", () => {
    const info = classifyEol("a\r\nb\nc\r");
    assert.deepEqual(info.endings, ["\r\n", "\n", "\r"]);
    assert.equal(info.dominant, "\r\n");
    assert.equal(restoreEol("a\nnew\nb\nc\n", info), "a\r\nnew\r\nb\nc\r");

    const crlf = classifyEol("x\r\ny\r\n");
    assert.equal(restoreEol("x\ny\n", crlf), "x\r\ny\r\n");
    const lf = classifyEol("x\ny\n");
    assert.equal(restoreEol("x\ny\n", lf), "x\ny\n");
  });

  test("YAML 行尾注释转换保留字符串、已有注释和 !!js 行", () => {
    const input = [
      'url: "https://example.test/path" // trailing comment',
      'quoted: "value // data"',
      'script: !!js "value // expression" // keep expression intact',
      "single: 'it''s // data' // trailing comment",
      "existing: value # keep // as part of existing comment",
    ].join("\n");
    const expected = [
      'url: "https://example.test/path" # trailing comment',
      'quoted: "value // data"',
      'script: !!js "value // expression" // keep expression intact',
      "single: 'it''s // data' # trailing comment",
      "existing: value # keep // as part of existing comment",
    ].join("\n");
    assert.equal(yamlJsCommentsToHash(input), expected);
  });
});
