#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/boot-stub.mjs");
/**
 * 桩启动：用最小 ctx 跑一遍插件 apply()，在**不重启引擎**的前提下抓构造期崩溃。
 *
 * 为什么需要：宿主对加载失败的插件只写一行 `N entries did not activate`，
 * 不说清是谁、更不说清崩在哪一行。等重启、翻日志、再猜的代价太高。
 * 这个工具把 apply() 单独拉起来，异常直接带栈出来。
 *
 * 桩要"够真"才有意义 —— 只给空对象的话，插件里的正常守卫会被当成崩溃
 * （例如 addPromptSection 在所有宿主都注册不上时**按设计**抛错，
 * 桩缺 systemPrompt 就必然触发）。所以这里按宿主真实形状给最小可用件：
 *   systemPrompt.section()  settings（section 字段）  tools/commands.register
 *   on() 返回退订函数  effect() 立即执行并回收  inject() 直接执行
 *
 * 判定口径：
 *   FAIL   apply() 抛出 —— 这是真问题，插件在这类宿主上起不来
 *   WARN   跑通了但某些能力没接上（记下来，未必是问题）
 *   PASS   跑通且注册了预期入口
 *
 * 用法：
 *   node scripts/boot-stub.mjs                 # 看结论
 *   node scripts/boot-stub.mjs --json          # 机器可读
 *   node scripts/boot-stub.mjs --trace         # 连每个异常都打出来
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const trace = argv.includes("--trace");

/** @typedef {{sections: string[], tools: string[], commands: string[], events: string[], routes: string[], effects: number, dispositions: number}} BootRecord */
/** @typedef {{verdict: string, stage: string, error: string, stack: string, errors: string[], record: BootRecord}} BootOutput */
/** @typedef {{id?: string, name?: string, path?: string, kind?: string}} RegistrationSpec */
/** @typedef {Record<string, unknown> & {get: (name: string) => unknown, inject: (deps: string | string[], fn: (scoped: StubContext) => void) => () => void, on: (event: string, fn: (...args: unknown[]) => unknown) => () => void, effect: (fn: (() => unknown) | unknown) => () => void, tools: {register: (t: RegistrationSpec) => () => void}, commands: {register: (c: RegistrationSpec) => () => void}, host: {webServer: {register: (spec: RegistrationSpec) => () => void}}}} StubContext */

/* 记录桩上发生的所有注册，用来判断"接上了没有" */
/** @type {BootRecord} */
const record = {
  sections: /** @type {string[]} */ ([]),
  tools: /** @type {string[]} */ ([]),
  commands: /** @type {string[]} */ ([]),
  events: /** @type {string[]} */ ([]),
  routes: /** @type {string[]} */ ([]),
  effects: 0,
  dispositions: 0,
};

/** @returns {{section: (spec?: RegistrationSpec) => () => void, add: (spec?: RegistrationSpec) => () => void}} */
function makeSectionRegistry() {
  return {
    /** 宿主形状：section(spec) 可返回退订函数，也接受 spec 里带 id */
    section(spec = {}) {
      record.sections.push(String(spec?.id || spec?.name || "unnamed"));
      return () => { record.dispositions += 1; };
    },
    /** 有些版本用 add() */
    add(spec = {}) {
      record.sections.push(String(spec?.id || spec?.name || "unnamed"));
      return () => { record.dispositions += 1; };
    },
  };
}

function makeCtx() {
  /** @type {string[]} */
  const errors = [];
  /** @type {Record<string, unknown>} */
  const services = {
    systemPrompt: makeSectionRegistry(),
    settings: { section: { get: () => ({}), set: () => undefined, update: () => undefined, onUpdate: () => () => {} } },
    webServer: {
      /** @param {RegistrationSpec} spec */
      register(spec) {
        record.routes.push(String(spec?.path || spec?.kind || "route"));
        return () => { record.dispositions += 1; };
      },
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    skills: { list: () => [], register: () => () => {} },
    /* 插件用 ctx.get("commands") 取命令服务（不是 ctx.commands），桩必须两处都给 */
    commands: {
      /** @param {RegistrationSpec} c */
      register(c) { record.commands.push(String(c?.name || "unnamed")); return () => {}; },
    },
    /* 路由走 ctx.get("host").webServer.register(...)，
       桩里给一个 host.webServer 才能验证路由真的注册了 */
    host: {
      webServer: {
        /** @param {RegistrationSpec} spec */
        register(spec) {
          record.routes.push(String(spec?.path || spec?.kind || "route"));
          return () => { record.dispositions += 1; };
        },
      },
    },
    tools: {
      /** @param {RegistrationSpec} t */
      register(t) { record.tools.push(String(t?.name || "unnamed")); return () => {}; },
    },
    agents: { get: () => undefined, list: () => [] },
    fileUploads: { resolve: () => undefined },
    attachments: { admitPromptContent: /** @type {(c: string) => Promise<string>} */ (async (c) => c) },
  };
  /** @type {StubContext} */
  const ctx = {
    get(name) { return services[name]; },
    /* cordis 的 inject(deps, fn)：依赖到位后回调，回调参数是一个"作用域上下文"，
       被注入的服务直接挂在它上面（插件里写的是 host.webServer.register）。
       桩是真调用的 —— 不调就永远验不到"路由到底注册了没有"。 */
    inject(deps, fn) {
      const names = Array.isArray(deps) ? deps : [deps];
      /** @type {StubContext} */
      const scoped = { ...ctx, effect: ctx.effect };
      for (const name of names) {
        if (name) scoped[name] = services[name];
      }
      try { fn(scoped); } catch (e) { errors.push("inject(" + names.join(",") + "): " + /** @type {{message?: string}} */ (e).message); }
      return () => {};
    },
    on(event, _fn) { record.events.push(String(event)); return () => { record.dispositions += 1; }; },
    effect(fn) {
      record.effects += 1;
      try {
        const d = typeof fn === "function" ? fn() : undefined;
        return () => { try { d?.(); } catch { /* ignore */ } };
      } catch (e) { errors.push("effect: " + /** @type {{message?: string}} */ (e).message); return () => {}; }
    },
    tools: {
      register(t) { record.tools.push(String(t?.name || "unnamed")); return () => {}; },
    },
    commands: {
      register(c) { record.commands.push(String(c?.name || "unnamed")); return () => {}; },
    },
    /* 路由走 ctx.get("host").webServer.register(...)，
       桩里给一个 host.webServer 才能验证路由真的注册了 */
    host: {
      webServer: {
        register(spec) {
          record.routes.push(String(spec?.path || spec?.kind || "route"));
          return () => { record.dispositions += 1; };
        },
      },
    },
    systemPrompt: services.systemPrompt,
    settings: services.settings,
    logger: services.logger,
  };
  return { ctx, errors, services };
}

async function main() {
  const entry = pathToFileURL(path.join(ROOT, "lib", "index.js")).href;
  /** @type {BootOutput} */
  const out = { verdict: "PASS", stage: "", error: "", stack: "", errors: [], record };
  let mod;
  try {
    mod = await import(entry);
    out.stage = "import";
  } catch (e) {
    out.verdict = "FAIL"; out.stage = "import"; out.error = /** @type {{message?: string}} */ (e).message || ""; out.stack = String(/** @type {{stack?: string}} */ (e).stack || "");
    return report(out);
  }
  const apply = mod.apply || mod.default?.apply;
  if (typeof apply !== "function") {
    out.verdict = "FAIL"; out.stage = "export"; out.error = "没有 apply 导出";
    return report(out);
  }
  const { ctx, errors } = makeCtx();
  try {
    await apply(ctx, {});
    out.stage = "apply";
    out.errors = errors;
    if (errors.length) { out.verdict = "WARN"; out.error = errors[0]; }
    else if (!record.tools.length && !record.commands.length && !record.sections.length) {
      out.verdict = "WARN"; out.error = "跑通了但一个入口都没注册，可能依赖的宿主服务全缺";
    }
  } catch (e) {
    out.verdict = "FAIL"; out.stage = "apply"; out.error = /** @type {{message?: string}} */ (e).message || ""; out.stack = String(/** @type {{stack?: string}} */ (e).stack || "");
    out.errors = errors;
  }
  return report(out);
}

/** @param {BootOutput} out */
function report(out) {
  if (asJson) {
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.verdict === "FAIL" ? 1 : 0);
  }
  console.log("桩启动 " + out.verdict + (out.stage ? "（阶段 " + out.stage + "）" : ""));
  if (out.error) console.log("  ! " + out.error);
  if (out.stack && (trace || out.verdict === "FAIL")) console.log(out.stack.split("\n").slice(0, 8).map((l) => "    " + l).join("\n"));
  for (const e of out.errors || []) console.log("  · " + e);
  const r = out.record;
  console.log("  注册  提示词段 " + r.sections.length + " · 工具 " + r.tools.length + " · 命令 " + r.commands.length + " · 事件 " + r.events.length + " · 路由 " + r.routes.length);
  if (r.tools.length) console.log("  工具  " + r.tools.join(", "));
  if (r.commands.length) console.log("  命令  " + r.commands.join(", "));
  console.log("  回收  注册了 " + (r.sections.length + r.events.length + r.routes.length) + " 个可退订项，退回 " + r.dispositions);
  process.exit(out.verdict === "FAIL" ? 1 : 0);
}

await main();
