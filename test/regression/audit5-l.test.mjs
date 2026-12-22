/**
 * 第 5 轮低危 5 条：真实行为测试。
 * client.js 是 window.__ModuleLoader__ 工厂（非 ESM，无法直接 import），
 * 这里用括号配平从源码提取内部纯函数，new Function 真实执行，不做字符串形状断言。
 * 跑法：node --test test/regression/audit5-l.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/** @param {string} rel @returns {string} */
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

/** 从源码提取 `function name(...)` 的完整声明（括号/花括号配平），返回可执行函数。 */
/** @param {string} src @param {string} name @returns {Function|null} */
function extractFunction(src, name) {
  const at = src.indexOf(`function ${name}`);
  if (at < 0) return null;
  let i = src.indexOf("{", at);
  let depth = 0;
  for (; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) { i += 1; break; }
    }
  }
  const decl = src.slice(at, i);
  return new Function(`return (${decl});`)();
}

test("L2 复制未落地 id：applied/already 都算已落地，不进未落地集合", () => {
  const fn = extractFunction(readSrc("client.js"), "isUnlandedPatchStatus");
  assert.ok(fn, "client.js 缺 isUnlandedPatchStatus 纯函数");
  const landed = ["applied", "already"];
  for (const st of landed) assert.equal(fn(st), false, `${st} 不应算未落地`);
  const unlanded = ["pending", "failed", "read_error", "pattern_not_found", "na", "partial"];
  for (const st of unlanded) assert.equal(fn(st), true, `${st} 应算未落地`);
});

test("L3 measureTree 超硬阈值不抛错，返回 overflow 标志", async () => {
  const { measureTree } = await import(pathToFileURL(path.join(ROOT, "lib", "zip-extract.js")).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "l3-"));
  try {
    fs.writeFileSync(path.join(dir, "big.bin"), Buffer.alloc(1000, 7));
    // 注入小 hardLimit 触发"异常膨胀"；旧代码在此硬抛错，调用方来不及 clearDir。
    const r = measureTree(dir, 500);
    assert.equal(r.overflow, true);
    assert.ok(r.bytes >= 1000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("L3 对照：未超阈值 overflow=false，统计正确", async () => {
  const { measureTree } = await import(pathToFileURL(path.join(ROOT, "lib", "zip-extract.js")).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "l3ok-"));
  try {
    fs.mkdirSync(path.join(dir, "a"));
    fs.writeFileSync(path.join(dir, "a", "x.txt"), "12345");
    const r = measureTree(dir, 100000);
    assert.equal(r.overflow, false);
    assert.equal(r.bytes, 5);
    assert.equal(r.entries, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("L4 大写完整 IPv6 与小写归一到同一 /64，不重复建资产", async () => {
  const { cidrOf24 } = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "active-scan.js")).href);
  const upper = cidrOf24("2001:DB8:1:2:3:4:5:6");
  const lower = cidrOf24("2001:db8:1:2:3:4:5:6");
  assert.equal(upper, lower);
  assert.equal(upper, "2001:db8:1:2::/64");
  // 含 :: 的大写压缩形式同样归一
  assert.equal(cidrOf24("FE80::ABCD:0:0:1"), cidrOf24("fe80::abcd:0:0:1"));
  assert.match(cidrOf24("FE80::1"), /^[0-9a-f:]+\/64$/);
});

test("L5 interpolate:false 段的字面 {{...}} 原样保留，不被拆开", async () => {
  const { sanitizeUnsupportedPromptVars } = await import(pathToFileURL(path.join(ROOT, "lib", "identity.js")).href);
  const sections = [
    { name: "role", interpolate: false, text: "角色稿里要展示字面 {{TEMPLATE_VAR}} 和 {{cwd}}。" },
  ];
  const out = sanitizeUnsupportedPromptVars(sections, "/work/dir");
  assert.equal(out[0].text, "角色稿里要展示字面 {{TEMPLATE_VAR}} 和 {{cwd}}。");
});

test("L5 对照：默认段（宿主会插值）的未知变量仍拆开，保护渲染", async () => {
  const { sanitizeUnsupportedPromptVars } = await import(pathToFileURL(path.join(ROOT, "lib", "identity.js")).href);
  const sections = [
    { name: "normal", text: "这里有未知 {{evil_var}}。" },
  ];
  const out = sanitizeUnsupportedPromptVars(sections, "");
  assert.match(out[0].text, /\{ \{evil_var\}\}/);
  assert.doesNotMatch(out[0].text, /\{\{evil_var\}\}/);
});
