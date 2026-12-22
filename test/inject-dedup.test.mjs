/**
 * C2 注入去重 + 标记块单测
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  wrapBlock, hasBlock, stripBlock, upsertBlock,
  chooseSource, dedupSections, normalize, hashText, MARK_BEGIN, MARK_END,
} from "../lib/inject-dedup.js";

test("标记块可写入可识别", () => {
  const b = wrapBlock("hello");
  assert.ok(hasBlock(b));
  assert.ok(b.includes(MARK_BEGIN) && b.includes(MARK_END));
});

test("剥块保留用户原文", () => {
  const original = "# 我的规则\n- 别动这个\n";
  const withBlock = `${original}\n${wrapBlock("注入正文")}`;
  const stripped = stripBlock(withBlock);
  assert.ok(stripped.includes("我的规则"));
  assert.ok(!stripped.includes("注入正文"));
  assert.ok(!hasBlock(stripped));
});

test("重复 upsert 不叠加", () => {
  let content = "# 用户内容\n";
  content = upsertBlock(content, "第一版");
  content = upsertBlock(content, "第二版");
  assert.equal(content.split(MARK_BEGIN).length - 1, 1, "只应有一个块");
  assert.ok(content.includes("第二版"));
  assert.ok(!content.includes("第一版"));
  assert.ok(content.includes("用户内容"));
});

test("upsert 空正文等于删除块", () => {
  let content = "# 用户内容\n";
  content = upsertBlock(content, "要删的");
  content = upsertBlock(content, "");
  assert.ok(!hasBlock(content));
  assert.ok(content.includes("用户内容"));
});

test("块在文件中间也能剥干净", () => {
  const content = `前文\n${wrapBlock("x")}\n后文\n`;
  const s = stripBlock(content);
  assert.ok(s.includes("前文") && s.includes("后文"));
  assert.ok(!s.includes("x"));
});

test("chooseSource 相同内容只认第一个", () => {
  const r = chooseSource([
    { id: "disk", text: "同一份正文" },
    { id: "workspace", text: "同一份正文" },
  ]);
  assert.equal((/** @type {{id:string,text:string}} */ (r.chosen)).id, "disk");
  assert.deepEqual(r.duplicates, ["workspace"]);
});

test("换行差异视为同一份", () => {
  const r = chooseSource([
    { id: "a", text: "行一\r\n行二" },
    { id: "b", text: "行一\n行二" },
  ]);
  assert.equal((/** @type {{id:string,text:string}} */ (r.chosen)).id, "a");
  assert.deepEqual(r.duplicates, ["b"]);
});

test("不同内容按顺序取第一个，其余记为跳过", () => {
  const r = chooseSource([
    { id: "a", text: "正文甲" },
    { id: "b", text: "正文乙" },
  ]);
  assert.equal((/** @type {{id:string,text:string}} */ (r.chosen)).id, "a");
  assert.deepEqual(r.skipped, ["b"], "低优先级的不同内容记 skipped");
  assert.deepEqual(r.duplicates, [], "不同内容不算重复");
});

test("空候选被跳过", () => {
  const r = chooseSource([{ id: "a", text: "   " }, { id: "b", text: "真内容" }]);
  assert.equal((/** @type {{id:string,text:string}} */ (r.chosen)).id, "b");
  assert.deepEqual(r.skipped, ["a"]);
});

test("全空时返回 null", () => {
  assert.equal(chooseSource([]).chosen, null);
  assert.equal(chooseSource([{ id: "x", text: "" }]).chosen, null);
});

test("dedupSections 摘掉重复段并保留位置", () => {
  const injected = "注入正文";
  const sections = [
    { id: "a", text: "系统说明" },
    { id: "b", text: "注入正文" },
    { id: "c", text: "工具定义" },
  ];
  const r = dedupSections(sections, injected);
  assert.equal(r.sections.length, 3, "位置不能少，避免下游错位");
  assert.deepEqual(r.removed, [1]);
  assert.equal((/** @type {{text?:unknown}} */ (r.sections[1])).text, "");
  assert.equal((/** @type {{text?:unknown}} */ (r.sections[0])).text, "系统说明");
});

test("dedupSections 对字符串段也生效", () => {
  const r = dedupSections(["其它", "注入正文"], "注入正文");
  assert.deepEqual(r.removed, [1]);
  assert.equal(/** @type {string} */ (r.sections[1]), "");
});

test("dedupSections 不误删不相关内容", () => {
  const r = dedupSections([{ text: "完全不相关的段落" }], "注入正文");
  assert.deepEqual(r.removed, []);
});

test("normalize 与 hashText 稳定", () => {
  assert.equal(normalize("  a\r\nb \n"), "a\nb");
  assert.equal(hashText(normalize("a\r\nb")), hashText(normalize("a\nb")));
});

test("孤儿 BEGIN 只删标记行，保留正文", async () => {
  const { hasOrphanBegin } = await import("../lib/inject-dedup.js");
  const bad = "用户原文A\n" + MARK_BEGIN + "\n残留正文\n用户原文B";
  assert.equal(hasOrphanBegin(bad), true);
  const out = stripBlock(bad);
  assert.ok(out.includes("用户原文A"), "原文A 不能丢");
  assert.ok(out.includes("用户原文B"), "原文B 不能丢");
  assert.ok(out.includes("残留正文"), "孤儿块正文按用户内容保留");
  assert.ok(!out.includes(MARK_BEGIN), "标记行必须去掉");
});

test("孤儿 BEGIN 之后重复 upsert 不吞内容", async () => {
  let c = "用户原文A\n" + MARK_BEGIN + "\n残留正文\n用户原文B";
  c = upsertBlock(c, "第一次");
  c = upsertBlock(c, "第二次");
  assert.equal(c.split(MARK_BEGIN).length - 1, 1, "只应有一个 BEGIN");
  assert.ok(c.includes("用户原文B"), "用户内容不能被吞");
  assert.ok(c.includes("第二次"));
});

test("完整块不受孤儿处理影响", () => {
  const ok = "用户原文\n" + wrapBlock("正文");
  const s = stripBlock(ok);
  assert.ok(s.includes("用户原文"));
  assert.ok(!s.includes("正文"), "完整块正文应被剥掉");
});
