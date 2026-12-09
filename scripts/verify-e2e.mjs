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

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let fail = 0;
const ok = (n, c, d = "") => { if (c) console.log("  ✓ " + n); else { fail += 1; console.log("  ✗ " + n + (d ? "  " + d : "")); } };

/* ── 1 · 起插件，拿全部路由 ─────────────────────────────────────── */
const routes = {};
async function* gen(c) { for (const x of c) yield x; }
const services = {
  llm: { stream: () => gen([{ type: "text-delta", text: "ok" }, { type: "finish", reason: { kind: "stop" } }]) },
  agentDefaultModel: { currentSelection: () => ({ provider: "d", model: "m" }) },
  commands: { register() {} }, tools: { register() {} },
  systemPrompt: { section: () => () => {} },
  settings: { section: { get: () => ({}), set() {}, update() {}, onUpdate: () => () => {} } },
  webServer: { register(sp) { routes[sp.path] = sp.handler; return () => {}; } },
};
const pctx = { get: (n) => services[n], on() { return () => {}; }, effect(f) { try { f(); } catch { /* ignore */ } return () => {}; },
  inject(d, f) { const s = { ...pctx }; for (const x of (Array.isArray(d) ? d : [d])) s[x] = services[x]; try { f(s); } catch { /* ignore */ } return () => {}; },
  tools: services.tools, commands: services.commands, systemPrompt: services.systemPrompt, settings: services.settings };
/* Windows 下动态 import 必须 file:// URL，否则 "D:\..." 被当成 scheme 'd:' 直接报错 */
const mod = await import(pathToFileURL(path.join(ROOT, "lib/index.js")).href);
await mod.apply(pctx, {});
ok("路由全部注册", Object.keys(routes).length >= 20, "实际 " + Object.keys(routes).length);

const call = async (p, method = "GET") => {
  const h = routes[p];
  if (!h) return null;
  let body = "";
  const res = { writeHead() {}, end(b) { body = String(b || ""); }, setHeader() {}, write(b) { body += String(b || ""); } };
  const req = { method, url: "http://127.0.0.1" + p, socket: { remoteAddress: "127.0.0.1" },
    headers: { host: "127.0.0.1", origin: "http://127.0.0.1" }, on() {}, async* [Symbol.asyncIterator]() {} };
  try { await h(req, res); } catch (e) { return { __err: e.message }; }
  try { return JSON.parse(body); } catch { return { __raw: body.slice(0, 80) }; }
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
const needA = 'const [data, setData] = react.useState(null)';
const needB = 'let dockBus = { open: false, tab: "clean"';
if (!src.includes(needA)) { console.log("找不到 data 初始化（替换会静默失效）"); process.exit(2); }
if (!src.includes(needB)) { console.log("找不到 dockBus 初始化（替换会静默失效）"); process.exit(2); }
src = src.replace(needA, `const [data, setData] = react.useState(${real})`);
src = src.replace(needB, 'let dockBus = { open: true, tab: "insight"');

const effects = [];
const React = { createElement: (t, p, ...c) => ({ type: t, props: p || {}, children: c.flat() }), Fragment: Symbol.for("F"),
  useState: (i) => [typeof i === "function" ? i() : i, () => {}], useEffect: (f) => { effects.push(f); }, useLayoutEffect: (f) => { effects.push(f); },
  useCallback: (f) => f, useMemo: (f) => f(), useRef: (i) => ({ current: i }),
  Component: class { constructor(p) { this.props = p || {}; } setState() {} } };
React.default = React;
const loaded = {};
const doc = { createElement: () => ({ style: {}, appendChild() {}, append() {}, addEventListener() {}, setAttribute() {}, getAttribute() { return ""; }, remove() {}, classList: { add() {}, remove() {} } }), addEventListener() {}, body: { appendChild() {} }, head: { appendChild() {}, append() {} }, querySelector: () => null, documentElement: { style: {} } };
const win = { __ModuleLoader__: { load: (s) => { loaded[s.id || "d"] = s; } }, localStorage: { getItem: () => null, setItem() {} },
  addEventListener() {}, removeEventListener() {}, location: { origin: "http://127.0.0.1", pathname: "/" }, navigator: { userAgent: "node" }, document: doc,
  fetch: async () => ({ ok: true, status: 200, text: async () => "{}" }),
  ResizeObserver: class { observe() {} disconnect() {} }, MutationObserver: class { observe() {} disconnect() {} },
  setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame: (f) => setTimeout(f, 0), confirm: () => true, alert() {} };
const ctxv = vm.createContext({ window: win, globalThis: win, document: doc, navigator: win.navigator, localStorage: win.localStorage,
  console, setTimeout, clearTimeout, setInterval, clearInterval, fetch: win.fetch, ResizeObserver: win.ResizeObserver, MutationObserver: win.MutationObserver,
  confirm: win.confirm, URL, URLSearchParams, TextEncoder, TextDecoder, Buffer, Math, JSON, Date, Promise, Symbol, Object, Array, String, Number, Boolean, Error, RegExp, Map, Set, WeakMap, WeakSet, Intl, isFinite, isNaN, parseInt, parseFloat,
  require: (n) => (n === "react" ? React : ({})) });
vm.runInContext(src, ctxv, { filename: "client.js" });
const cm = Object.values(loaded)[0].factory((n) => (n === "react" ? React : ({})));
const reg = [];
const slots = { inject: (n, f) => { try { f(); } catch { /* ignore */ } }, register: (m, c) => { reg.push({ m, c }); return () => {}; } };
const fctx = { slots, effect: (f) => { try { f(); } catch { /* ignore */ } return () => {}; }, locale: { register: () => () => {}, bind: () => (k) => k },
  inject: (d, f) => { try { f(fctx); } catch { /* ignore */ } return () => {}; }, sessions: {}, conversation: {}, uiWorkspace: {},
  get: () => undefined, sidebarRight: { openTab: () => true } };
(cm.exports || cm).apply(fctx);

const errors = [];
let rendered = 0;
function walk(node, depth = 0) {
  if (!node || depth > 14) return;
  if (Array.isArray(node)) { for (const x of node) walk(x, depth); return; }
  if (typeof node !== "object") return;
  if (typeof node.type === "function") {
    rendered += 1;
    try {
      const isCls = node.type.prototype && Object.getPrototypeOf(node.type) !== Function.prototype && node.type.prototype.render;
      walk(isCls ? new node.type(node.props).render() : node.type(node.props), depth + 1);
    } catch (e) { errors.push((node.type.name || "anon") + ": " + e.message); }
    return;
  }
  for (const c of node.children || []) walk(c, depth + 1);
}
const isClsOf = (t) => typeof t === "function" && t.prototype && Object.getPrototypeOf(t) !== Function.prototype && !!t.prototype.render;
for (const { c, m } of reg) {
  try { walk(isClsOf(c) ? new c({ sessionId: "s1", t: (k) => k }).render() : c({ sessionId: "s1", t: (k) => k })); }
  catch (e) { errors.push((m.id || "?") + " 入口: " + e.message); }
}
ok("客户端渲染出组件", rendered > 10, "实际 " + rendered);
if (errors.length) for (const e of [...new Set(errors)]) console.log("    ✗ " + e);
ok("用真实路由数据渲染无异常", errors.length === 0);

console.log(fail ? `\n${fail} 处问题` : "\n端到端验证通过");
process.exit(fail ? 1 : 0);
