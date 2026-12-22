/**
 * B3 注入运行时自检单测
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkInjection, describe } from "../lib/injection-selfcheck.js";

const TEXT = "注入正文内容";
/** @param {string} t */
const SEC = (t) => ({ text: t });

test("正常送达", () => {
  const r = checkInjection({ injectedText: TEXT, sections: [SEC("系统说明"), SEC(TEXT)] });
  assert.equal(r.ok, true);
  assert.equal(r.status, "ok");
  assert.equal(r.occurrences, 1);
});

test("换行差异仍算同一份", () => {
  const r = checkInjection({ injectedText: "a\r\nb", sections: [SEC("a\nb")] });
  assert.equal(r.ok, true);
});

test("正文为空", () => {
  const r = checkInjection({ injectedText: "  ", sections: [] });
  assert.equal(r.status, "empty");
  assert.equal(r.ok, false);
});

test("正文不在装配结果里 → missing", () => {
  const r = checkInjection({ injectedText: TEXT, sections: [SEC("完全无关的内容")] });
  assert.equal(r.status, "missing");
  assert.equal(r.ok, false);
});

test("重复注入 → duplicated", () => {
  const r = checkInjection({ injectedText: TEXT, sections: [SEC(TEXT), SEC(TEXT)] });
  assert.equal(r.status, "duplicated");
  assert.equal(r.occurrences, 2);
});

test("sections 不是数组 → unknown 而不是通过", () => {
  const r = checkInjection({ injectedText: TEXT, sections: "oops" });
  assert.equal(r.status, "unknown");
  assert.equal(r.ok, false, "认不出时必须判失败，不能假装通过");
});

test("段里全空 → unknown", () => {
  const r = checkInjection({ injectedText: TEXT, sections: [SEC(""), SEC("  ")] });
  assert.equal(r.status, "unknown");
});

test("超限时给出体积问题", () => {
  const big = "x".repeat(200);
  const r = checkInjection({ injectedText: big, sections: [SEC(big)], maxBytes: 100 });
  assert.equal(r.ok, false);
  assert.equal(r.status, "oversize");
});

test("字符串段也认", () => {
  const r = checkInjection({ injectedText: TEXT, sections: ["别的", TEXT] });
  assert.equal(r.ok, true);
});

test("content 数组形状也认", () => {
  const r = checkInjection({ injectedText: TEXT, sections: [{ content: [{ text: TEXT }] }] });
  assert.equal(r.ok, true);
});

test("describe 各状态都有话说", () => {
  for (const status of ["ok", "empty", "missing", "duplicated", "oversize", "unknown"]) {
    const s = describe({ status, issues: [], occurrences: 1, bytes: 10 });
    assert.ok(s && s.length > 0, status);
  }
});
