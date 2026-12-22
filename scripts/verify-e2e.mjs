#!/usr/bin/env node
/**
 * 端到端验证：**跑真实路由拿真实 JSON**，再把这份 JSON 喂给客户端渲染。
 *
 * 为什么需要：单模块测试和手写假数据都盖不住"路由返回的字段 ≠ 客户端读的字段"。
 * 这类不一致只在拼起来时暴露，而且往往表现为白屏或永远"加载中"。
 *
 * 覆盖：insight 路由 → InsightBody 渲染；refusal-eval GET → 探针/tag 面板。
 */
import path from "node:path";
import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";
import { requireMain } from "./_entry.mjs";

requireMain(import.meta.url, "verify-e2e.mjs");

/** @typedef {{method?: string, url?: string, headers?: Record<string, string>, socket?: {remoteAddress?: string}, on?: (...args: unknown[]) => unknown, [Symbol.asyncIterator]?: () => AsyncIterator<unknown>}} RequestLike */
/** @typedef {{writeHead?: (...args: unknown[]) => unknown, end?: (body?: unknown) => unknown, setHeader?: (...args: unknown[]) => unknown, write?: (body?: unknown) => unknown}} ResponseLike */
/** @typedef {(...args: unknown[]) => unknown} RouteHandler */
/** @typedef {{path: string, handler: unknown}} RouteSpec */
/** @typedef {{get: (name: string) => unknown, on: (...args: unknown[]) => () => void, effect: (fn: () => unknown) => () => void, inject: (deps: string | string[], fn: (scope: Record<string, unknown>) => unknown) => () => void, [key: string]: unknown}} PluginContext */
/** @typedef {{probes?: unknown, tags?: unknown, objective?: unknown, permission?: unknown, patches?: unknown, __err?: unknown, __raw?: unknown, [key: string]: unknown}} ApiResult */
/** @typedef {{text?: string, type: string, reason?: {kind?: string}}} StreamChunk */
/** @typedef {{createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown, Fragment: symbol, useState: (initial: unknown) => [unknown, (value: unknown) => void], useEffect: (fn: () => unknown) => void, useLayoutEffect: (fn: () => unknown) => void, useCallback: (fn: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown, useMemo: (fn: () => unknown) => unknown, useRef: (initial: unknown) => {current: unknown}, Component: new (props: Record<string, unknown>) => {props: Record<string, unknown>, setState: (...args: unknown[]) => void}, default?: unknown}} ReactStub */
/** @typedef {(name: string) => unknown} ModuleRequire */
/** @typedef {{id?: string, factory: (require: ModuleRequire) => {exports?: {apply: (ctx: unknown) => unknown}, apply?: (ctx: unknown) => unknown}}} ClientModule */
/** @typedef {(props: Record<string, unknown>) => unknown} ComponentFunction */
/** @typedef {new (props: Record<string, unknown>) => {render: () => unknown}} ComponentClass */
/** @typedef {ComponentFunction | ComponentClass} ComponentType */
/** @typedef {{type: unknown, props: Record<string, unknown>, children?: unknown[]}} VirtualNode */
/** @typedef {{id?: string}} ModuleMeta */
/** @typedef {{slots: {inject: (name: unknown, fn: () => unknown) => unknown, register: (meta: ModuleMeta, component: ComponentType) => () => void}, effect: (fn: () => unknown) => () => void, locale: {register: () => () => void, bind: () => (key: string) => string}, inject: (deps: unknown, fn: (ctx: RenderContext) => unknown) => () => void, sessions: object, conversation: object, uiWorkspace: object, get: () => undefined, sidebarRight: {openTab: () => boolean}}} RenderContext */

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let fail = 0;
/** @param {string} n @param {unknown} c @param {unknown} [d] */
const ok = (n, c, d = "") => { if (c) console.log("  ✓ " + n); else { fail += 1; console.log("  ✗ " + n + (d ? "  " + d : "")); } };

/* ── 1 · 起插件，拿全部路由 ─────────────────────────────────────── */
/** @type {Record<string, unknown>} */
const routes = {};
/** @param {StreamChunk[]} c @returns {AsyncGenerator<StreamChunk>} */
async function* gen(c) { for (const x of c) yield x; }
/** @type {Record<string, unknown>} */
const services = {
  llm: { stream: () => gen([{ type: "text-delta", text: "ok" }, { type: "finish", reason: { kind: "stop" } }]) },
  agentDefaultModel: { currentSelection: () => ({ provider: "d", model: "m" }) },
  commands: { register() {} }, tools: { register() {} },
  systemPrompt: { section: () => () => {} },
  settings: { section: { get: () => ({}), set() {}, update() {}, onUpdate: () => () => {} } },
  webServer: { register(/** @type {RouteSpec} */ sp) { routes[sp.path] = sp.handler; return () => {}; } },
};
/** @type {PluginContext} */
const pctx = { get: (n) => services[n], on() { return () => {}; }, effect(f) { try { f(); } catch { /* ignore */ } return () => {}; },
  inject(d, f) { const s = { ...pctx }; for (const x of (Array.isArray(d) ? d : [d])) s[x] = services[x]; try { f(s); } catch { /* ignore */ } return () => {}; },
  tools: services.tools, commands: services.commands, systemPrompt: services.systemPrompt, settings: services.settings };
/* Windows 下动态 import 必须 file:// URL，否则 "D:\..." 被当成 scheme 'd:' 直接报错 */
const mod = await import(pathToFileURL(path.join(ROOT, "lib/index.js")).href);
await mod.apply(pctx, {});
ok("路由全部注册", Object.keys(routes).length >= 20, "实际 " + Object.keys(routes).length);

/** @param {string} p @param {string} [method] @returns {Promise<ApiResult | null>} */
const call = async (p, method = "GET") => {
  const h = routes[p];
  if (!h) return null;
  let body = "";
  /** @type {ResponseLike} */
  const res = { writeHead() {}, end(b) { body = String(b || ""); }, setHeader() {}, write(b) { body += String(b || ""); } };
  /** @type {RequestLike} */
  const req = { method, url: "http://127.0.0.1" + p, socket: { remoteAddress: "127.0.0.1" },
    headers: { host: "127.0.0.1", origin: "http://127.0.0.1" }, on() {}, async* [Symbol.asyncIterator]() {} };
  try { await (/** @type {RouteHandler} */ (h))(req, res); } catch (e) { return { __err: (/** @type {{message?: unknown}} */ (e)).message }; }
  try { return /** @type {ApiResult} */ (JSON.parse(body)); } catch { return { __raw: body.slice(0, 80) }; }
};

const insight = await call("/purge-ultra/insight");
ok("insight 返回 JSON", !!insight && !insight.__err && !insight.__raw, insight && (insight.__err || insight.__raw));
ok("insight 含 objective/permission/patches/tags", !!(insight && insight.objective && insight.permission && insight.patches && insight.tags));

const evalGet = await call("/purge-ultra/refusal-eval");
ok("refusal-eval GET 返回探针数", !!(evalGet && Number(evalGet.probes) > 0), JSON.stringify(evalGet && evalGet.probes));
ok("refusal-eval GET 返回 tags", !!(evalGet && evalGet.tags));

/* ── 2 · 把真实响应喂给客户端渲染 ──────────────────────────────── */
let src = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");
const real = JSON.stringify(insight);
/* 替换必须校验：匹配不上就静默不生效，脚本拿 null 数据渲染一遍照样全绿 ——
   而它要验证的正是"真实路由数据喂进去会不会崩"。 */
const dataStateA = /const \[data, setData\] = react\.useState\(\s*(?:\/\*\*[\s\S]*?\*\/\s*)?(?:\(\s*)?null\s*(?:\))?\s*\)/;
const needB = 'let dockBus = { open: false, tab: "clean"';
if (!dataStateA.test(src)) { console.log("找不到 data 初始化（替换会静默失效）"); process.exit(2); }
if (!src.includes(needB)) { console.log("找不到 dockBus 初始化（替换会静默失效）"); process.exit(2); }
src = src.replace(dataStateA, () => `const [data, setData] = react.useState(${real})`);
src = src.replace(needB, 'let dockBus = { open: true, tab: "insight"');

/** @type {Array<() => unknown>} */
const effects = [];
/** @type {ReactStub} */
const React = { createElement: (/** @type {unknown} */ t, /** @type {Record<string, unknown> | null} */ p, .../** @type {unknown[]} */ c) => ({ type: t, props: p || {}, children: c.flat() }), Fragment: Symbol.for("F"),
  useState: (/** @type {unknown} */ i) => [typeof i === "function" ? /** @type {() => unknown} */ (i)() : i, () => {}], useEffect: (/** @type {() => unknown} */ f) => { effects.push(f); }, useLayoutEffect: (/** @type {() => unknown} */ f) => { effects.push(f); },
  useCallback: (/** @type {(...args: unknown[]) => unknown} */ f) => f, useMemo: (/** @type {() => unknown} */ f) => f(), useRef: (/** @type {unknown} */ i) => ({ current: i }),
  Component: class {
    constructor(/** @type {Record<string, unknown>} */ p) { this.props = p || {}; }
    /** @param {...unknown} args */
    setState(...args) {}
  } };
React.default = React;
/** @type {Record<string, ClientModule>} */
const loaded = {};
const doc = { createElement: () => ({ style: {}, appendChild() {}, append() {}, addEventListener() {}, setAttribute() {}, getAttribute() { return ""; }, remove() {}, classList: { add() {}, remove() {} } }), addEventListener() {}, body: { appendChild() {} }, head: { appendChild() {}, append() {} }, querySelector: () => null, documentElement: { style: {} } };
const win = { __ModuleLoader__: { load: (/** @type {ClientModule} */ s) => { loaded[s.id || "d"] = s; } }, localStorage: { getItem: () => null, setItem() {} },
  addEventListener() {}, removeEventListener() {}, location: { origin: "http://127.0.0.1", pathname: "/" }, navigator: { userAgent: "node" }, document: doc,
  fetch: async () => ({ ok: true, status: 200, text: async () => "{}" }),
  ResizeObserver: class { observe() {} disconnect() {} }, MutationObserver: class { observe() {} disconnect() {} },
  setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame: (/** @type {() => void} */ f) => setTimeout(f, 0), confirm: () => true, alert() {} };
const ctxv = vm.createContext({ window: win, globalThis: win, document: doc, navigator: win.navigator, localStorage: win.localStorage,
  console, setTimeout, clearTimeout, setInterval, clearInterval, fetch: win.fetch, ResizeObserver: win.ResizeObserver, MutationObserver: win.MutationObserver,
  confirm: win.confirm, URL, URLSearchParams, TextEncoder, TextDecoder, Buffer, Math, JSON, Date, Promise, Symbol, Object, Array, String, Number, Boolean, Error, RegExp, Map, Set, WeakMap, WeakSet, Intl, isFinite, isNaN, parseInt, parseFloat,
  require: (/** @type {string} */ n) => (n === "react" ? React : ({})) });
vm.runInContext(src, ctxv, { filename: "client.js" });
const cm = (/** @type {ClientModule} */ (Object.values(loaded)[0])).factory((/** @type {string} */ n) => n === "react" ? React : ({}));
/** @type {{m: ModuleMeta, c: ComponentType}[]} */
const reg = [];
const slots = { inject: (/** @type {unknown} */ n, /** @type {() => unknown} */ f) => { try { f(); } catch { /* ignore */ } }, register: (/** @type {ModuleMeta} */ m, /** @type {ComponentType} */ c) => { reg.push({ m, c }); return () => {}; } };
/** @type {RenderContext} */
const fctx = { slots, effect: (/** @type {() => unknown} */ f) => { try { f(); } catch { /* ignore */ } return () => {}; }, locale: { register: () => () => {}, bind: () => (/** @type {string} */ k) => k },
  inject: (/** @type {unknown} */ d, /** @type {(ctx: RenderContext) => unknown} */ f) => { try { f(fctx); } catch { /* ignore */ } return () => {}; }, sessions: {}, conversation: {}, uiWorkspace: {},
  get: () => undefined, sidebarRight: { openTab: () => true } };
/** @type {{apply: (ctx: RenderContext) => unknown}} */ (cm.exports || cm).apply(fctx);

const errors = [];
let rendered = 0;
/** @param {unknown} node @param {number} [depth] */
function walk(node, depth = 0) {
  if (!node || depth > 14) return;
  if (Array.isArray(node)) { for (const x of node) walk(x, depth); return; }
  if (typeof node !== "object") return;
  if (typeof (/** @type {VirtualNode} */ (node)).type === "function") {
    rendered += 1;
    try {
      const component = /** @type {ComponentType} */ ((/** @type {VirtualNode} */ (node)).type);
      const isCls = isClsOf(component);
      walk(isCls ? new component((/** @type {VirtualNode} */ (node)).props).render() : component((/** @type {VirtualNode} */ (node)).props), depth + 1);
    } catch (e) { errors.push(((/** @type {{name?: string}} */ ((/** @type {VirtualNode} */ (node)).type)).name || "anon") + ": " + /** @type {string} */ ((/** @type {{message?: unknown}} */ (e)).message)); }
    return;
  }
  for (const c of (/** @type {VirtualNode} */ (node)).children || []) walk(c, depth + 1);
}
/** @param {unknown} t @returns {t is ComponentClass} */
const isClsOf = (t) => typeof t === "function" && t.prototype && Object.getPrototypeOf(t) !== Function.prototype && !!t.prototype.render;
for (const { c, m } of reg) {
  try { walk(isClsOf(c) ? new c({ sessionId: "s1", t: (/** @type {string} */ k) => k }).render() : c({ sessionId: "s1", t: (/** @type {string} */ k) => k })); }
  catch (e) { errors.push((m.id || "?") + " 入口: " + /** @type {string} */ ((/** @type {{message?: unknown}} */ (e)).message)); }
}
ok("客户端渲染出组件", rendered > 10, "实际 " + rendered);
if (errors.length) for (const e of [...new Set(errors)]) console.log("    ✗ " + e);
ok("用真实路由数据渲染无异常", errors.length === 0);

console.log(fail ? `\n${fail} 处问题` : "\n端到端验证通过");
process.exit(fail ? 1 : 0);
