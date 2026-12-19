/**
 * 第 4 轮 P2（lib/redteam/client.js 5 条，findings index 16–20）。源码断言。
 * 跑法：node --test test/regression/audit4-p2c.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const t = fs.readFileSync(path.join(ROOT, "lib", "redteam", "client.js"), "utf8");
/** @param {string} n @returns {boolean} */
const has = (n) => t.includes(n);
/** @param {string} anchor @param {number} [len] @returns {string} */
const slice = (anchor, len = 1400) => {
  const i = t.indexOf(anchor);
  assert.ok(i > 0, `找不到 ${anchor}`);
  return t.slice(i, i + len);
};

test("#16 资产详情：失败可见、过期响应丢弃、可重试", () => {
  assert.ok(has("const [detailErr, setDetailErr] = React.useState(null)"), "缺 detailErr");
  assert.ok(has("const fetchDetail = (id) => {"), "缺 fetchDetail");
  assert.ok(has("const retryDetail = (id) => { setDetail(null); fetchDetail(id) }"), "缺 retryDetail");
  const fn = slice("const fetchDetail = (id) => {");
  assert.match(fn, /setOpenId\(\(\s*(?:\/\*\*[\s\S]*?\*\/\s*)?cur\) => \{ if \(cur === id\) setDetail\((?:\s*(?:\/\*\*[\s\S]*?\*\/\s*)?\(r\.asset\)|r\.asset)\); return cur \}\)/, "必须只在当前展开行落地");
  assert.ok(has("onClick: () => retryDetail(it.id)"), "错误页缺重试按钮");
  assert.ok(!has("}, () => {})\n      }\n\n      const seqs"), "旧的静默 catch 不能残留");
});

test("#17 截图：失败不再缓存成空串，有失败占位与重试", () => {
  assert.ok(has("const shotFailed = new Set()"), "缺 shotFailed");
  assert.ok(has("shotCache.set(key, null)"), "失败必须缓存 null 而不是 ''");
  assert.ok(!has("? 'data:' + (r.mime || 'image/png') + ';base64,' + r.base64 : '')"), "旧的空串缓存必须删");
  const img = slice("const ShotImage = ({ eng, shot, height }) => {", 1200);
  assert.ok(img.includes("rt-shot-fail"), "缺失败占位样式");
  assert.ok(img.includes("onClick: retry"), "缺重试");
});

test("#18 「拿到权限」：无处理函数时不渲染成可点击", () => {
  assert.ok(has("onClick\n          ? Object.assign({ key: key, className: 'rt-concl-i'"), "concl 必须按 onClick 有无分支");
  assert.ok(has("concl('gain', '拿到权限', (stats.withGained || 0), false, null)"), "gain 必须传 null");
  assert.ok(!has("concl('gain', '拿到权限', (stats.withGained || 0), false, () => {})"), "旧的空函数必须删");
});

test("#19 凭据/会话/攻击文件：失败不再静默清空", () => {
  assert.ok(has("const pull = (req, setter, what) => api(req).then((r) => {"), "缺 pull helper");
  const block = slice("const pull = (req, setter, what) =>", 900);
  assert.ok(block.includes("读取失败"), "失败必须落 error");
  assert.ok(has("pull({ op: 'attackFiles', engagement: eng }, setFiles, '攻击文件')"), "攻击文件必须走 pull");
});

test("#20 切靶标：复位在途守卫并清空旧数据", () => {
  const eff = slice("React.useEffect(() => {\n        seq.current += 1\n        inflight.current = false", 400);
  assert.ok(eff.includes("inflight.current = false"), "必须复位 inflight");
  assert.ok(eff.includes("setData(null); setAt(null); setErr(null)"), "必须清空旧数据");
});
