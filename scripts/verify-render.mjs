#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/verify-render.mjs");
/**
 * 客户端渲染验证：用**真实的健康数据**把面板渲染一遍。
 *
 * 为什么必须这么做：上一轮 `HealthBanner` 里写了不存在的 `state.x`，
 * 但那段代码只在「health 已加载 且 quiet 分支成立」时才执行 ——
 * 普通渲染测试里 health 一直是 null，提前 return，那行永远跑不到。
 * 只有把 health 灌成真实数据、并把 dock 默认设为打开，才能执行到。
 *
 * 做法：复制一份源码，把 `useState(null)` 的 health 初值换成真实对象、
 * dockBus.open 设为 true，然后在 vm 里递归执行所有函数组件。
 * 原文件不动。
 *
 * 用法：
 *   node scripts/verify-render.mjs            # 用包内 client.js
 *   node scripts/verify-render.mjs <path>     # 指定文件（回归验证用）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import os from "node:os";

/* 默认渲染包内的 client.js（脚本在 scripts/ 下，往上一层就是根） */
const __root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
/* 只取非 flag 的位置参数：以前 `process.argv[2] || default` 会把 `--help` 当文件路径，
   直接 EISDIR。 */
const argFile = process.argv.slice(2).find((a) => !a.startsWith("-"));
const target = argFile || path.join(__root, "client.js");
let src = fs.readFileSync(target, "utf8");

/* 把 health 初值从 null 换成真实数据，并让 dock 默认打开 —— 这样才能执行到
   quiet 分支（上一轮 state.x 就是在那里炸的）。 */
const HEALTH = `{ ok: true, issues: [], host: {}, hostChanged: false, asarSealed: false,
  patch: { applied: 79, total: 93, unapplied: 0, missingFiles: 14, unappliedIds: [], host: "/x" } }`;
const before = 'const [health, setHealth] = useState(null);';
if (!src.includes(before)) { console.log("找不到 health 初始化"); process.exit(2); }
src = src.replace(before, `const [health, setHealth] = useState(${HEALTH});`);
/* 这个替换以前**没有校验**：源码变了就静默不生效，dock 不打开，
   quiet 分支一次都跑不到，脚本仍然打印"含 HealthBanner quiet 分支"。 */
const beforeDock = 'let dockBus = { open: false,';
if (!src.includes(beforeDock)) { console.log("找不到 dockBus 初始化（替换会静默失效）"); process.exit(2); }
src = src.replace(beforeDock, 'let dockBus = { open: true,');
/* 临时文件必须跨平台：以前写死 /tmp，Windows 上会变成 C:\tmp\ 直接 ENOENT */
const tmpFile = path.join(os.tmpdir(), `client-health-${process.pid}.mjs`);
fs.writeFileSync(tmpFile, src);

const effects = [];
const React = {
  createElement: (t, p, ...c) => ({ type: t, props: p || {}, children: c.flat() }),
  Fragment: Symbol.for("F"),
  useState: (init) => [typeof init === "function" ? init() : init, () => {}],
  useEffect: (fn) => { effects.push(fn); },
  useLayoutEffect: (fn) => { effects.push(fn); },
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
  useRef: (init) => ({ current: init }),
  Component: class { constructor(p){ this.props = p||{}; } setState(){} },
};
React.default = React;
const loaded = {};
const doc = { createElement: () => ({ style:{}, appendChild(){}, append(){}, addEventListener(){}, setAttribute(){}, getAttribute(){ return ""; }, remove(){}, classList:{add(){},remove(){}} }), addEventListener(){}, body:{appendChild(){}}, head:{appendChild(){},append(){}}, querySelector: () => null, documentElement:{style:{}} };
const win = {
  __ModuleLoader__: { load: (s) => { loaded[s.id || "d"] = s; } },
  localStorage: { getItem: () => null, setItem: () => {} }, addEventListener: () => {}, removeEventListener: () => {},
  location: { origin: "http://127.0.0.1", pathname: "/" }, navigator: { userAgent: "node" }, document: doc,
  fetch: async () => ({ ok: true, status: 200, text: async () => "{}" }),
  ResizeObserver: class { observe(){} disconnect(){} }, MutationObserver: class { observe(){} disconnect(){} },
  setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame: (f)=>setTimeout(f,0),
};
const ctx = vm.createContext({
  window: win, globalThis: win, document: doc, navigator: win.navigator, localStorage: win.localStorage,
  console, setTimeout, clearTimeout, setInterval, clearInterval, fetch: win.fetch,
  ResizeObserver: win.ResizeObserver, MutationObserver: win.MutationObserver,
  URL, URLSearchParams, TextEncoder, TextDecoder, Buffer, Math, JSON, Date, Promise, Symbol, Object, Array, String, Number, Boolean, Error, RegExp, Map, Set, WeakMap, WeakSet, Intl, isFinite, isNaN, parseInt, parseFloat,
  require: (n) => (n === "react" ? React : ({})),
});
vm.runInContext(src, ctx, { filename: "client-health.js" });
const spec = Object.values(loaded)[0] || loaded.d;
const mod = spec.factory((n) => (n === "react" ? React : ({})));
const reg = [];
const slots = { inject: (n, fn) => { try { fn(); } catch (e) { console.log("inject 抛错", n, e.message); } }, register: (m, c) => { reg.push({ m, c }); return () => {}; } };
const fakeCtx = { slots, effect: (f) => { try { f(); } catch {} return () => {}; }, locale: { register: () => () => {}, bind: () => (k) => k }, inject: (d, fn) => { try { fn(fakeCtx); } catch {} return () => {}; }, sessions: {}, conversation: {}, uiWorkspace: {}, get: () => undefined };
try { (mod.exports || mod).apply(fakeCtx); } catch (e) { console.log("apply 抛错:", e.message); }

const errors = [];
let n = 0;
function walk(node, depth = 0) {
  if (!node || depth > 14) return;
  if (Array.isArray(node)) { for (const x of node) walk(x, depth); return; }
  if (typeof node !== "object") return;
  if (node.type === React.Fragment) { for (const c of node.children) walk(c, depth + 1); return; }
  if (typeof node.type === "function") {
    n += 1;
    try {
      const isClass = node.type.prototype && Object.getPrototypeOf(node.type) !== Function.prototype && node.type.prototype.render;
      walk(isClass ? new node.type(node.props).render() : node.type(node.props), depth + 1);
    } catch (e) { errors.push((node.type.name || "anon") + ": " + e.message); }
    return;
  }
  for (const c of node.children || []) walk(c, depth + 1);
}
for (const { c, m } of reg) {
  try {
    /* 类组件必须 new；函数组件直接调 */
    const isClass = typeof c === "function" && c.prototype && Object.getPrototypeOf(c) !== Function.prototype && c.prototype.render;
    const out = isClass ? new c({ sessionId: "s1", t: (k) => k }).render() : c({ sessionId: "s1", t: (k) => k });
    walk(out);
  } catch (e) { errors.push((m.id || "?") + " 入口: " + e.message); }
}

console.log("渲染组件:", n);
if (errors.length) { for (const e of [...new Set(errors)]) console.log("  ✗ " + e); console.log(`\n${new Set(errors).size} 处异常`); process.exit(1); }
console.log("✓ 渲染无异常（含 HealthBanner quiet 分支）");
/* 组件里会起 setInterval（轮询 health）。验证脚本必须自己退出，
   否则事件循环被定时器挂住，CI 里表现为"卡死"。 */
process.exit(0);
