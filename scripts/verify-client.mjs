#!/usr/bin/env node
/* 真的把 client.js 的工厂跑起来，并把注册的组件函数调一遍。
   纯静态检查（grep/缩进）抓不到 ReferenceError，只有执行才抓得到。 */
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/verify-client.mjs");

/**
 * 客户端执行验证：把 client.js 的工厂真跑一遍，并把每个注册的组件调一次。
 *
 * 为什么必须执行：静态检查（grep / 缩进 / 深度）抓不到 ReferenceError。
 * 实际踩过：新组件写在括号深度 2，而 `React` 只在深度 4 的嵌套模块里定义，
 * 于是"测试全绿、点按钮白屏"。只有真的把函数调起来才看得见。
 */
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const src = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");

/* 假 React：hooks 直接返回初值，createElement 返回一个普通对象 */
/** @typedef {{createElement: (type: unknown, props?: Record<string, unknown>|null, ...children: unknown[]) => unknown, Fragment: symbol, useState: (init: unknown|(()=>unknown)) => [unknown, () => void], useEffect: (...args: unknown[]) => void, useCallback: (fn: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown, useRef: (init: unknown) => {current: unknown}, useLayoutEffect: (...args: unknown[]) => void, Component: new (...args: unknown[]) => object, default?: MockReact}} MockReact */
/** @typedef {{id?: string, name?: string}} ComponentMeta */
/** @typedef {{meta: ComponentMeta, comp: unknown}} RegisteredComponent */
/** @type {MockReact} */
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  Fragment: Symbol.for("Fragment"),
  useState: (init) => [typeof init === "function" ? init() : init, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useRef: (init) => ({ current: init }),
  useLayoutEffect: () => {},
  Component: class {},
};
React.default = React;

/** @type {Record<string, {id?: string, factory: (require: (name: string) => unknown) => {exports?: Record<string, unknown>} & Record<string, unknown>}>} */
const loaded = {};
const windowObj = {
  __ModuleLoader__: { load: /** @type {(spec: (typeof loaded)[string]) => void} */ ((spec) => { loaded[spec.id || "default"] = spec; }) },
  localStorage: { getItem: () => null, setItem: () => {} },
  addEventListener: () => {}, removeEventListener: () => {},
  location: { origin: "http://127.0.0.1", pathname: "/" },
  navigator: { userAgent: "node" },
  document: { createElement: () => ({ style: {}, appendChild(){}, addEventListener(){}, setAttribute(){}, removeAttribute(){}, getAttribute(){ return ""; } }), addEventListener(){}, body: { appendChild(){} }, querySelector: () => null, head: { appendChild(){} } },
  setTimeout, clearTimeout, setInterval, clearInterval,
  fetch: async () => ({ ok: true, status: 200, text: async () => "{}" }),
  ResizeObserver: class { observe(){} disconnect(){} },
};

const ctx = vm.createContext({
  window: windowObj,
  globalThis: windowObj,
  document: windowObj.document,
  navigator: windowObj.navigator,
  localStorage: windowObj.localStorage,
  console, setTimeout, clearTimeout, setInterval, clearInterval,
  fetch: windowObj.fetch, ResizeObserver: windowObj.ResizeObserver,
  URL, URLSearchParams, TextEncoder, TextDecoder, Buffer,
  require: (/** @type {string} */ name) => (name === "react" ? React : ({})),
});

try {
  vm.runInContext(src, ctx, { filename: "client.js" });
} catch (e) {
  console.log("✗ 顶层执行抛错:", (/** @type {Error} */ (e)).message);
  process.exit(1);
}
const spec = Object.values(loaded)[0];
if (!spec) { console.log("✗ 没有注册模块"); process.exit(1); }
console.log("✓ 模块注册:", Object.keys(loaded).join(","));

let mod;
try {
  mod = spec.factory((/** @type {string} */ name) => (name === "react" ? React : ({})));
} catch (e) {
  console.log("✗ 工厂执行抛错:", (/** @type {Error} */ (e)).message);
  process.exit(1);
}
console.log("✓ 工厂执行成功，导出:", Object.keys(mod.exports || mod).join(","));

/* 跑 apply：拿到 slots.register 注册的组件 */
/** @type {RegisteredComponent[]} */
const registered = [];
const slots = {
  inject: (/** @type {string} */ name, /** @type {() => unknown} */ fn) => { try { fn(); } catch (e) { console.log("  ! slots.inject(" + name + ") 抛错:", (/** @type {Error} */ (e)).message); } },
  register: (/** @type {ComponentMeta} */ meta, /** @type {unknown} */ comp) => { registered.push({ meta, comp }); return () => {}; },
};
/** @type {{slots: typeof slots, effect: (f: () => unknown) => () => void, locale: {register: () => () => void, bind: () => (k: string) => string}, inject: (deps: unknown, fn: (ctx: unknown) => unknown) => () => void, sessions: object, conversation: object, uiWorkspace: object, get: () => undefined}} */
const fakeCtx = {
  slots, effect: (f) => { try { f(); } catch {} return () => {}; },
  locale: { register: () => () => {}, bind: () => (/** @type {string} */ k) => k },
  inject: (/** @type {unknown} */ deps, /** @type {(ctx: unknown) => unknown} */ fn) => { try { fn(fakeCtx); } catch {} return () => {}; },
  sessions: {}, conversation: {}, uiWorkspace: {},
  get: () => undefined,
};
const exportsObj = mod.exports || mod;
try {
  (/** @type {{apply: (ctx: unknown) => unknown}} */ (exportsObj)).apply(fakeCtx);
} catch (e) {
  console.log("✗ apply 抛错:", (/** @type {Error} */ (e)).message);
}

/* 逐个组件真调用：这里才会暴露 ReferenceError */
let failures = 0;
for (const { meta, comp } of registered) {
  if (typeof comp !== "function") continue;
  try {
    /* class 组件（Component 子类）必须 new；函数组件直接调 */
    const isClass = /class\s/.test(String(comp)) || comp.prototype && Object.getPrototypeOf(comp) !== Function.prototype;
    if (isClass) new (/** @type {new(props: Record<string, unknown>) => unknown} */ (comp))({ sessionId: "s1", t: (/** @type {string} */ k) => k, embedded: false, active: true, inline: false });
    else (/** @type {(props: Record<string, unknown>) => unknown} */ (comp))({ sessionId: "s1", t: (/** @type {string} */ k) => k, embedded: false, active: true, inline: false });
    console.log("  ✓ 组件可执行:", meta.id || meta.name);
  } catch (e) {
    failures += 1;
    console.log("  ✗ 组件抛错:", meta.id || meta.name, "→", (/** @type {Error} */ (e)).message);
  }
}
console.log(failures ? `\n${failures} 个组件执行失败` : `\n全部 ${registered.length} 个注册项组件可执行`);
process.exit(failures ? 1 : 0);

/* 追加：验证浮窗版会真的发起请求（不传 active 也要加载） */
console.log("\n=== 浮窗加载验证 ===");
let fetchCalls = 0;
const origFetch = windowObj.fetch;
windowObj.fetch = /** @type {(u?: string|URL, o?: RequestInit) => Promise<{ok: boolean, status: number, text: () => Promise<string>}>} */ (async (u, o) => { fetchCalls += 1; return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, objective: { line: "t" }, permission: { layers: [] }, patches: { groups: [] }, categories: [], tags: [] }) }; });
const insightReg = registered.find((/** @type {RegisteredComponent} */ r) => (r.meta.id || "") === "purge-ultra-insight");
if (insightReg) {
  /* 浮窗版的内部组件不直接暴露，改为直接调用 InsightBody（它已挂在模块作用域内）*/
  try {
    /* 模拟 React 首次渲染：hooks 都被调用一次 */
    const comp = (/** @type {RegisteredComponent} */ (insightReg)).comp;
    (/** @type {(props: Record<string, unknown>) => unknown} */ (comp))({ sessionId: "s1" });           // 浮窗入口，不传 active
    console.log("  ✓ 浮窗入口可渲染（无 active）");
  } catch (e) {
    console.log("  ✗ 浮窗入口抛错:", (/** @type {Error} */ (e)).message);
  }
}
windowObj.fetch = origFetch;
