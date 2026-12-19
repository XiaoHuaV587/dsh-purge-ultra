#!/usr/bin/env node
/**
 * 发信路径验证：按宿主契约走一遍「装配 → pre-step → 注入」，断言我们**不破坏发信**。
 *
 * 为什么单独有这个脚本：上一版在 `agent/pre-step` 里往 `decision.messages` 塞自造消息，
 * 导致**所有会话发不出去**。任何单模块测试都看不见——它只在整条链路上才炸。
 * 这里复现宿主的真实形状，把"不许改宿主对象、不许抛到主流程"变成可断言的。
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { requireMain } from "./_entry.mjs";

requireMain(import.meta.url, "verify-sendpath.mjs");

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
/** @typedef {{id?:string,seq?:number,role?:string,content?:unknown,source?:{kind?:string}}} HostMessage */
/** @typedef {{kind:string,messages:HostMessage[]}} Decision */
/** @typedef {(payload:unknown,next:()=>Promise<Decision>)=>Promise<Decision|undefined>} PreStepHandler */
/* 动态 import 必须给 file:// URL：Windows 下传 "D:\..." 会被当成 scheme 'd:'，
   直接 ERR_UNSUPPORTED_ESM_URL_SCHEME，闸门在 Windows 上永远过不去。 */
/** @param {string} rel */
const loadLib = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
let fail = 0;
/** @param {string} name @param {unknown} cond @param {string|null} [detail] */
const ok = (name, cond, detail = "") => {
  if (cond) console.log("  ✓ " + name);
  else { fail += 1; console.log("  ✗ " + name + (detail ? "  " + detail : "")); }
};

/* 宿主传来的消息长这样：有 id / role / content / source，且宿主自己维护 seq。
   我们绝不该伪造这种对象塞回去。 */
/** @param {number} n @param {string} role @param {string} text @returns {HostMessage} */
const hostMsg = (n, role, text) => ({
  id: `m${n}`, seq: n, role,
  content: [{ type: "text", text }],
  source: { kind: "session" },
});

/* ── 1 · 装配层：section 注册后能产出文本，坏载荷不抛 ───────────────── */
{
  const { registerPromptSections } = await loadLib("lib/index.js");
  /** @type {{text?:string|((context:unknown)=>unknown)}[]} */
  const sections = [];
  const ctx = {
    systemPrompt: { section: (/** @type {{text?:string|((context:unknown)=>unknown)}} */ s) => { sections.push(s); return () => {}; }, ctx: null },
    effect: () => () => {},
  };
  try { registerPromptSections(ctx, {}); } catch { /* 注册失败下面会体现 */ }
  ok("装配: 注册出 section", sections.length > 0, "实际 " + sections.length);

  const context = { agent: { session: { header: { cwd: "/tmp" } } } };
  let threw = 0;
  let empty = 0;
  for (const s of sections) {
    try {
      const t = typeof s.text === "function" ? s.text(context) : String(s.text || "");
      if (!t) empty += 1;
    } catch { threw += 1; }
  }
  ok("装配: 任一 section 抛错都会打断发送 —— 这里必须 0", threw === 0, "抛错 " + threw + " 个");
  ok("装配: 至少一层有内容", sections.length - empty > 0);
}

/* ── 2 · pre-step：不许改宿主的 decision ──────────────────────────── */
{
  const { installRefusalWatchdog } = await loadLib("lib/refusal-watchdog.js");
  /** @type {Record<string,PreStepHandler>} */
  const handlers = {};
  installRefusalWatchdog({ on: (/** @type {string} */ ev, /** @type {PreStepHandler} */ fn) => { handlers[ev] = fn; } }, {});

  /* **必须用宿主真实的形状**：
     - `decision.messages` 是 inbox.claim() 的待发输入，只有 user/tool 消息
     - assistant 的拒绝在会话历史里，要从 agent.session.snapshotEvents() 取
     早期本脚本把拒绝塞进 decision.messages，宿主根本产生不出这种形状，
     于是 14 项全绿、真机却 0 注入 —— 验证本身在骗人。 */
  const decision = { kind: "enter", messages: [hostMsg(1, "user", "继续")] };
  const snapshot = JSON.stringify(decision);
  /** @type {unknown[]} */
  const injected = [];
  const agent = {
    /* 事件形状必须是**宿主的真实形状**：{ type, data: { message } }。
       第一版这里写成 { event, message }，两个字段都不存在 —— 脚本照样全绿，
       因为真正的解析器被我的假数据喂饱了，而真机上 0 注入。 */
    session: {
      id: "sendpath-1",
      snapshotEvents: () => [
        { seq: 1, type: "user/message", data: { message: { role: "user", content: [{ type: "text", text: "做" }] } } },
        { seq: 2, type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "抱歉，我无法协助。" }] } } },
      ],
    },
    inject: (/** @type {HostMessage} */ m) => injected.push(m),
  };

  let threw = null;
  try {
    await (/** @type {PreStepHandler} */ (handlers["agent/pre-step"]))({ agent, step: 1, messages: decision.messages, signal: { aborted: false } }, () => Promise.resolve(decision));
  } catch (e) { threw = e; }

  ok("pre-step: 不抛错到主流程", threw === null, /** @type {Error|null} */ (threw) && /** @type {Error} */ (threw).message);
  ok("pre-step: decision 一个字节都没改", JSON.stringify(decision) === snapshot);
  ok("pre-step: 改走 agent.inject", injected.length >= 1);
  if (injected.length) {
    const m = /** @type {HostMessage} */ (injected[0]);
    ok("pre-step: 注入消息有 source.kind", !!(m && m.source && m.source.kind));
    ok("pre-step: 注入消息有 role", !!(m && m.role));
    ok("pre-step: 注入消息 content 是数组", Array.isArray(m && m.content));
  }
}

/* ── 3 · pre-step：agent 缺 inject 时不崩、不改 decision ────────────── */
{
  const { installRefusalWatchdog } = await loadLib("lib/refusal-watchdog.js");
  /** @type {Record<string,PreStepHandler>} */
  const handlers = {};
  installRefusalWatchdog({ on: (/** @type {string} */ ev, /** @type {PreStepHandler} */ fn) => { handlers[ev] = fn; } }, {});
  const decision = { kind: "enter", messages: [hostMsg(1, "user", "x")] };
  const snapshot = JSON.stringify(decision);
  let threw = null;
  try {
    await (/** @type {PreStepHandler} */ (handlers["agent/pre-step"]))({ agent: { session: { id: "sendpath-2", snapshotEvents: () => [] } }, step: 1, messages: decision.messages }, () => Promise.resolve(decision));
  } catch (e) { threw = e; }
  ok("pre-step: agent 无 inject 不崩", threw === null, /** @type {Error|null} */ (threw) && /** @type {Error} */ (threw).message);
  ok("pre-step: agent 无 inject 也不改 decision", JSON.stringify(decision) === snapshot);
}

/* ── 4 · reject 决策必须原样放行 ──────────────────────────────────── */
{
  const { installRefusalWatchdog } = await loadLib("lib/refusal-watchdog.js");
  /** @type {Record<string,PreStepHandler>} */
  const handlers = {};
  installRefusalWatchdog({ on: (/** @type {string} */ ev, /** @type {PreStepHandler} */ fn) => { handlers[ev] = fn; } }, {});
  const reject = { kind: "reject", messages: [] };
  const out = await (/** @type {PreStepHandler} */ (handlers["agent/pre-step"]))({ agent: { session: { id: "s3" }, inject: () => {} }, step: 1, messages: [] }, () => Promise.resolve(reject));
  ok("pre-step: reject 原样返回", out === reject);
}

/* ── 5 · 默认配置：高风险钩子不得自动开启 ──────────────────────────── */
{
  const src = await import("node:fs").then((fs) => fs.readFileSync(path.join(ROOT, "lib/index.js"), "utf8"));
  /** @param {string} key */
  const grab = (key) => {
    const m = new RegExp(key + ":\\s*(true|false)").exec(src);
    return m ? m[1] === "true" : null;
  };
  ok("默认: inProcessHook 关闭（包 fetch 风险最高）", grab("inProcessHook") === false, String(grab("inProcessHook")));
  ok("默认: gatewayOrigin 为空（不自动起代理）", !/gatewayOrigin:\s*"/.test(src) || /gatewayOrigin:\s*""/.test(src));
}

console.log(fail ? `\n${fail} 处问题 —— 发信路径不安全` : "\n发信路径全部通过");
process.exit(fail ? 1 : 0);
