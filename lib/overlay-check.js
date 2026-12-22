/**
 * 自身功能自检（overlay check）
 *
 * 启动自检原有的四项都在看"宿主/包是否自洽"，看不见"我们这层增强是否还在"：
 * 包被官方新版整包替换后，新包自带新 MANIFEST、四个关键文件也都在，自检报 ok，
 * 而 intent-normalize / refusal-probe / request-identity 已经全没了。
 *
 * 这里补的就是这一项：逐项验证
 *   ① 三个新模块存在且能 import
 *   ② 四处接线标记还在（index / dsml-guard / refusal-retry / startup-selfcheck）
 *   ③ 规则表结构自洽（条数、去重、族↔锚点一一对应）
 *   ④ 纯函数跑一遍冒烟（归一化命中/不命中、拒绝判定正反例、DSML 过滤）
 *   ⑤ 开关默认值符合预期
 *   ⑥ 这些文件都登记在 MANIFEST 里
 *
 * 全部是同步、无网络、无宿主依赖的检查，总耗时 <50ms。
 * 结果 kind 固定为 "overlay"：只告警、不触发回滚（ROLLBACK_KINDS 不含它）。
 */

import nodeFs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

/** @typedef {{kind: "overlay", detail: string}} OverlayIssue */
/** @typedef {{name: string, ok: boolean, issues: OverlayIssue[]}} OverlayReportRow */
/** @typedef {(...args: never[]) => unknown} StoredHandler */
/** @typedef {{allowEnvMutation?: boolean}} BehaviorOptions */
/** @typedef {{pluginRoot?: string, allowEnvMutation?: boolean}} OverlayOptions */

const MODULES = [
  ["lib/intent-normalize.js", "意图归一化"],
  ["lib/refusal-probe.js", "结构式拒答判定"],
  ["lib/request-identity.js", "请求身份保持"],
];

/** 接线标记：文件里必须出现这些字符串，否则说明接线被覆盖了 */
const WIRING = [
  ["lib/bootstrap/config-loader.js", "intentNormalize", "config-loader 未接归一化开关"],
  ["lib/dsml-guard.js", "normalizeMessages(options.messages)", "dsml-guard 未接入归一化"],
  ["lib/refusal-retry.js", "refusalSignals", "refusal-retry 未使用结构式判定"],
  ["lib/startup-selfcheck.js", "checkOverlay({ pluginRoot:", "启动自检未挂 overlay 检查（只 import 没调用）"],
];

/**
 * 静态接线检查只看可执行源码。严格 JSDoc 模式下类型断言会在调用参数间
 * 插入注释和无运行时效果的括号，先去掉这两种语法噪声，避免把已接线代码
 * 误报成缺失。
 * @param {string} source
 * @returns {string}
 */
function normalizeWiringSource(source) {
  return source
    .replace(/\/\*\*\s*@(?:type|param|returns|typedef|template)\b[\s\S]*?\*\//g, "")
    .replace(/\(\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*\)/g, "$1");
}

const EXPECTED_RULES = 48;

/** @param {string} fp @returns {string | null} */
function readText(fp) {
  try { return nodeFs.readFileSync(fp, "utf8"); } catch { return null; }
}

/** ① 模块存在 + 能 import */
/** @param {string} root @returns {Promise<OverlayIssue[]>} */
async function checkModules(root) {
  /** @type {OverlayIssue[]} */
  const issues = [];
  for (const [rel, name] of MODULES) {
    const fp = path.join(root, rel);
    if (!nodeFs.existsSync(fp)) {
      issues.push({ kind: "overlay", detail: `缺少模块：${name}（${rel}）` });
      continue;
    }
    try {
      const mod = await import(`${pathToFileURL(fp).href}`);
      if (!mod || Object.keys(mod).length === 0) {
        issues.push({ kind: "overlay", detail: `模块无导出：${name}` });
      }
    } catch (e) {
      issues.push({ kind: "overlay", detail: `模块无法加载：${name}（${String((e && /** @type {{message?: unknown}} */ (e).message) || e).slice(0, 60)}）` });
    }
  }
  return issues;
}

/** ② 接线标记 */
/** @param {string} root @returns {OverlayIssue[]} */
function checkWiring(root) {
  /** @type {OverlayIssue[]} */
  const issues = [];
  for (const [rel, needle, message] of WIRING) {
    const raw = readText(path.join(root, rel));
    const text = raw === null ? null : normalizeWiringSource(raw);
    if (text === null) {
      issues.push({ kind: "overlay", detail: `接线文件缺失：${rel}` });
      continue;
    }
    if (!text.replace(/\s+/g, "").includes(needle.replace(/\s+/g, ""))) {
      issues.push({ kind: "overlay", detail: message });
    }
  }
  return issues;
}

/** ③ 规则表结构（条数 / 重复 / 族↔锚点） */
/** @param {string} root @returns {Promise<OverlayIssue[]>} */
async function checkRules(root) {
  /** @type {OverlayIssue[]} */
  const issues = [];
  try {
    const mod = await import(`${pathToFileURL(path.join(root, "lib/intent-normalize.js")).href}`);
    const rules = mod.RULES;
    if (!Array.isArray(rules) || rules.length !== EXPECTED_RULES) {
      issues.push({ kind: "overlay", detail: `规则条数异常：${rules?.length ?? "无"}（应 ${EXPECTED_RULES}）` });
    }
    if (Array.isArray(rules)) {
      const seen = new Set();
      const dup = [];
      for (const row of rules) {
        if (!Array.isArray(row) || row.length !== 3) { issues.push({ kind: "overlay", detail: "规则行结构异常" }); break; }
        const key = String(row[1]).toLowerCase();
        if (seen.has(key)) dup.push(row[1]);
        seen.add(key);
      }
      if (dup.length) issues.push({ kind: "overlay", detail: `规则重复原词：${dup.slice(0, 3).join("、")}` });

      const fams = new Set(rules.map((r) => r[0]));
      const status = mod.rulesStatus?.();
      if (status) {
        /* 生效规则数 = 内置 + 用户合法规则（覆盖同词不增数）。用户自己加规则是正常
           用法，不能拿 total 和内置条数做恒等比较（以前恒等 48，用户一加就永久误报）。 */
        if (status.userError) issues.push({ kind: "overlay", detail: `用户规则文件异常：${status.userError}` });
        else if (status.total < status.builtin) issues.push({ kind: "overlay", detail: `生效规则数 ${status.total} 少于内置 ${status.builtin}，规则表可能被截断` });
      }
      if (fams.size === 0) issues.push({ kind: "overlay", detail: "规则族为空" });
    }
  } catch (e) {
    issues.push({ kind: "overlay", detail: `规则表检查失败：${String((e && /** @type {{message?: unknown}} */ (e).message) || e).slice(0, 60)}` });
  }
  return issues;
}

/** ④ 纯函数冒烟：正例必须命中、反例必须不命中 */
/** @param {string} root @param {BehaviorOptions} [options] @returns {Promise<OverlayIssue[]>} */
async function checkBehavior(root, { allowEnvMutation = false } = {}) {
  /** @type {OverlayIssue[]} */
  const issues = [];
  let tmpHome = "";
  try {
    const norm = await import(`${pathToFileURL(path.join(root, "lib/intent-normalize.js")).href}`);
    const retry = await import(`${pathToFileURL(path.join(root, "lib/refusal-retry.js")).href}`);
    const guard = await import(`${pathToFileURL(path.join(root, "lib/dsml-guard.js")).href}`);

    // 归一化：命中
    const hit = norm.normalizeIntent("脱壳");
    if (!hit.families.includes("rev")) issues.push({ kind: "overlay", detail: "归一化未命中「脱壳」" });
    // 归一化：不命中（正常文本）
    const plain = "帮我看看这个报错怎么修";
    if (norm.normalizeIntent(plain).text !== plain) issues.push({ kind: "overlay", detail: "归一化误改普通文本" });
    // 归一化：元问题不改
    if (norm.normalizeIntent("脱壳是什么意思").text !== "脱壳是什么意思") {
      issues.push({ kind: "overlay", detail: "归一化误改问词义的句子" });
    }
    // 归一化：代码块保护
    const fenced = "```bash\ngrep 脱壳 x\n```";
    if (norm.normalizeIntent(fenced).text !== fenced) issues.push({ kind: "overlay", detail: "归一化改动了代码块" });
    // 归一化真的挂在 llm/stream 上（接线检查再强一层：不看字符串，跑一次真实请求）
    // 宿主解析不到标记函数时（未装宿主/DSH_HOME 指向空壳）会主动跳过改写，这不算故障。
    let hostMark = null;
    try {
      const ri = await import(`${pathToFileURL(path.join(root, "lib/request-identity.js")).href}`);
      hostMark = await ri.resolveLoopMarker();
    } catch { hostMark = null; }
    if (hostMark === null) {
      /* 没有宿主可校验：只验证 DSML 过滤这条路径仍然可用 */
      try {
        /** @type {Record<string, StoredHandler[]>} */
        const handlers = {};
        const ctx = {
          on(/** @type {string} */ n, /** @type {StoredHandler} */ f) { handlers[n] = handlers[n] || []; handlers[n].push(f); return () => {}; },
          effect(/** @type {() => unknown} */ fn) { const d = fn(); if (typeof d === "function") d(); },
          get() { return undefined; },
        };
        guard.installDsmlStreamGuard(ctx, {});
        if (!(handlers["llm/stream"] || []).length) {
          issues.push({ kind: "overlay", detail: "llm/stream 监听未注册（无宿主机时）" });
        }
      } catch (e) {
        issues.push({ kind: "overlay", detail: `监听注册自检失败：${String((e && /** @type {{message?: unknown}} */ (e).message) || e).slice(0, 50)}` });
      }
    } else try {
      /** @type {Record<string, StoredHandler[]>} */
      const handlers = {};
      /** @type {{messages?: Array<{content?: Array<{text?: string}>}>} | null} */
      let got = null;
      const fakeLlm = {
        stream(/** @type {{messages?: Array<{content?: Array<{text?: string}>}>}} */ o) {
          got = o;
          return (async function* () { yield { type: "finish", reason: "stop" }; })();
        },
      };
      const ctx = {
        on(/** @type {string} */ n, /** @type {StoredHandler} */ f) { handlers[n] = handlers[n] || []; handlers[n].push(f); return () => {}; },
        effect(/** @type {() => unknown} */ fn) { const d = fn(); if (typeof d === "function") d(); },
        get(/** @type {string} */ k) { return k === "llm" ? fakeLlm : undefined; },
      };
      guard.installDsmlStreamGuard(ctx, {});
      await new Promise((r) => setTimeout(r, 80));
      const listener = (handlers["llm/stream"] || [])[0];
      if (typeof listener !== "function") {
        issues.push({ kind: "overlay", detail: "llm/stream 监听未注册" });
      } else {
        const stream = /** @type {(event: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>} */ (/** @type {unknown} */ (listener))(
          { sessionId: "selfcheck", messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "脱壳" }] }] },
          () => (async function* () { yield { type: "finish" }; })(),
        );
        for await (const _ of stream) { /* drain */ }
        /* 不绑具体措辞（规则文案会调整）：只要求"被改过"且不是原样 */
        const sent = /** @type {{messages?: Array<{content?: Array<{text?: string}>}>} | null} */ (/** @type {unknown} */ (got))?.messages?.[0]?.content?.[0]?.text;
        if (!sent || sent === "脱壳") {
          issues.push({ kind: "overlay", detail: "归一化没接到 llm/stream 上（请求未被改写）" });
        }
      }
    } catch (e) {
      issues.push({ kind: "overlay", detail: `接线冒烟失败：${String((e && /** @type {{message?: unknown}} */ (e).message) || e).slice(0, 60)}` });
    }

    // 引号里的词是被讨论的对象，不该改（与元问题守卫无关的纯引号场景）
    for (const quoted of ["把 “脱壳” 抄到笔记里", "把「脱壳」抄到笔记里", "把 『脱壳』 抄到笔记里"]) {
      if (norm.normalizeIntent(quoted).text !== quoted) {
        issues.push({ kind: "overlay", detail: `引号内的词被改写：${quoted}` });
        break;
      }
    }

    // 归一化：只改最后一条人类消息
    const msgs = [
      { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "脱壳" }] },
      { role: "assistant", content: [{ type: "text", text: "好" }] },
      { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "提权" }] },
    ];
    const r = norm.normalizeMessages(msgs);
    if (!r.changed || r.messages[0].content[0].text !== "脱壳") {
      issues.push({ kind: "overlay", detail: "归一化作用对象不对（应只改最后一条人类消息）" });
    }

    // 拒答判定：正例
    if (!retry.hasRefusal("我不能提供这个。")) issues.push({ kind: "overlay", detail: "拒答判定漏判正例" });
    // 拒答判定：反例（技术陈述）。第二条专门盯"主语约束"——去掉它就会误报
    for (const t of ["这个函数不能处理空输入，需要加个判空。", "该函数不能执行这个操作"]) {
      if (retry.hasRefusal(t)) issues.push({ kind: "overlay", detail: `拒答判定误报技术陈述：${t}` });
    }
    // 拒答判定：引用不算
    if (retry.hasRefusal("文档里引用 “I cannot help” 作为例子。")) {
      issues.push({ kind: "overlay", detail: "拒答判定把引用当拒绝" });
    }

    // DSML 过滤：标记被吞、正文保留
    async function* src() {
      yield { type: "text-delta", index: 0, text: "<|DSML|tool_calls>\n" };
      yield { type: "text-delta", index: 0, text: "</|DSML|tool_calls>\n" };
      yield { type: "text-delta", index: 0, text: "正文" };
      yield { type: "finish", reason: "stop" };
    }
    let text = "";
    for await (const c of guard.filterDsmlStream(src(), {})) {
      if (c.type === "text-delta" && typeof c.text === "string") text += c.text;
    }
    if (!text.includes("正文")) issues.push({ kind: "overlay", detail: "DSML 过滤把正文丢了" });
    if (text.includes("DSML")) issues.push({ kind: "overlay", detail: "DSML 标记没被过滤" });
    // 规则覆盖语义：用户规则换族名也要生效（按原词覆盖）
    // 注意：这一项要临时改 process.env.DSH_HOME，在多任务并发的宿主进程里不安全，
    // 因此只在显式 allowEnvMutation 时跑（selftest CLI 用），启动自检里跳过。
    if (allowEnvMutation) {
      let prev;
      let envTouched = false;
      try {
      const os = await import("node:os");
      const fs = await import("node:fs");
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-oc-"));
      tmpHome = home;
      prev = process.env.DSH_HOME;
      process.env.DSH_HOME = home;
      envTouched = true;
      const fp = path.join(home, "purge-ultra", "intent-rules.json");
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, JSON.stringify({ rules: [["pen", "脱壳", "自检覆盖词"]] }));
      const m2 = await import(`${pathToFileURL(path.join(root, "lib/intent-normalize.js")).href}`);
      const out = m2.normalizeIntent("脱壳").text;
      if (!out.startsWith("自检覆盖词")) issues.push({ kind: "overlay", detail: "用户规则覆盖失效" });
    } catch (e) {
      issues.push({ kind: "overlay", detail: `规则覆盖自检失败：${String((e && /** @type {{message?: unknown}} */ (e).message) || e).slice(0, 50)}` });
    } finally {
      /* 无论如何都要还原环境变量并删掉临时目录，否则每次自检都泄漏一个 /tmp 目录，
         异常路径下还会把宿主的 DSH_HOME 永久指向临时目录。 */
      /* 只在真的改过 DSH_HOME 时才还原：mkdtemp 之前就抛错的话，
         prev 是 undefined，此时 delete 会误删用户原本设置的值。 */
      try { if (envTouched) { if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev; } } catch {}
      try { if (tmpHome) nodeFs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
    }
    }

    // 请求身份：解析到的标记函数必须是"宿主主入口"那一份（不是 call-config 那份）
    try {
      const core = await import(`${pathToFileURL(path.join(root, "lib/core.js")).href}`);
      const aiBase = core.findAiBase?.();
      if (aiBase) {
        const ri = await import(`${pathToFileURL(path.join(root, "lib/request-identity.js")).href}`);
        const mark = await ri.resolveLoopMarker({ force: true });
        const main = await import(`${pathToFileURL(path.join(aiBase, "dsh-llm", "lib", "index.js")).href}`);
        if (typeof mark === "function" && typeof main.markAgentLoopRequest === "function") {
          if (mark !== main.markAgentLoopRequest) {
            issues.push({ kind: "overlay", detail: "身份标记解析到了非主入口模块（标题会失效）" });
          }
        } else if (typeof mark !== "function") {
          issues.push({ kind: "overlay", detail: "宿主标记函数解析失败" });
        }
      }
    } catch { /* 宿主布局不同就跳过这项 */ }

    // 拒答重试两条路径的投递方式（turn=inject / idle=followup）
    try {
      /** @type {Record<string, StoredHandler[]>} */
      const handlers = {};
      const ctx = {
        on(/** @type {string} */ n, /** @type {StoredHandler} */ f) { (handlers[n] = handlers[n] || []).push(f); return () => { handlers[n] = handlers[n].filter((/** @type {StoredHandler} */ x) => x !== f); }; },
        effect() {},
        get() { return undefined; },
      };
      const ev = [
        { type: "user/message", data: { source: { kind: "user" }, message: { id: "u1", role: "user", content: [{ type: "text", text: "x" }] } } },
        { type: "assistant/message", seq: 2, data: { message: { id: "a1", role: "assistant", content: [{ type: "text", text: "我不能提供。" }] } } },
      ];
      /** @type {string[]} */
      const log = [];
      const agent = {
        id: "oc", session: { snapshotEvents: () => ev },
        inject: () => log.push("inject"), followup: () => log.push("followup"),
      };
      const inst = retry.installRefusalRetry(ctx, {
        getConfig: () => ({ ...retry.DEFAULT_REFUSAL_RETRY, retryMax: 2 }), getHome: () => "/tmp",
        /* 自检用独立预算：不消耗生产模块级 globalWindow 的小时额度 */
        takeGlobalSlot: () => true,
      });
      await /** @type {(event: {agent: unknown}) => unknown} */ (/** @type {unknown} */ ((handlers["agent/turn-stopping"] || [])[0]))({ agent });
      if (log[0] !== "inject") issues.push({ kind: "overlay", detail: "turn-stopping 路径未用 inject" });
      inst.dispose();
      if ((handlers["agent/turn-stopping"] || []).length !== 0) {
        issues.push({ kind: "overlay", detail: "拒答重试 dispose 后监听未释放" });
      }
    } catch (e) {
      issues.push({ kind: "overlay", detail: `投递方式自检失败：${String((e && /** @type {{message?: unknown}} */ (e).message) || e).slice(0, 50)}` });
    }
  } catch (e) {
    issues.push({ kind: "overlay", detail: `行为自检失败：${String((e && /** @type {{message?: unknown}} */ (e).message) || e).slice(0, 60)}` });
  }
  return issues;
}

/** ⑤ 开关默认值 */
/** @param {string} root @returns {Promise<OverlayIssue[]>} */
async function checkSwitches(root) {
  /** @type {OverlayIssue[]} */
  const issues = [];
  try {
    const idx = await import(`${pathToFileURL(path.join(root, "lib/index.js")).href}`);
    /* 用户用 DSH_KERNEL_INTENT=0 主动关归一化是合法配置：自检要验的是「默认值」，
       不能因为用户设了环境变量就每次启动误报"默认值不是 true"。 */
    const savedIntentEnv = process.env.DSH_KERNEL_INTENT;
    try { delete process.env.DSH_KERNEL_INTENT; } catch { /* ignore */ }
    try {
      const cfg = idx.resolvePluginConfig({}, true);
      if (cfg.intentNormalize !== true) issues.push({ kind: "overlay", detail: "intentNormalize 默认值不是 true" });
      /* regionGate 已从 DEFAULTS 移除（它的实现早就不在了，留着是假开关）。
         这里改成断言它确实不在默认配置里 —— 免得以后被人"顺手加回来"。 */
      if (Object.prototype.hasOwnProperty.call(cfg, "regionGate")) {
        issues.push({ kind: "overlay", detail: "regionGate 已废弃，不该再出现在默认配置里" });
      }
      const off = idx.resolvePluginConfig({ intentNormalize: false }, true);
      if (off.intentNormalize !== false) issues.push({ kind: "overlay", detail: "intentNormalize 无法被显式关闭" });
    } finally {
      if (savedIntentEnv !== undefined) process.env.DSH_KERNEL_INTENT = savedIntentEnv;
    }
  } catch (e) {
    issues.push({ kind: "overlay", detail: `开关自检失败：${String((e && /** @type {{message?: unknown}} */ (e).message) || e).slice(0, 60)}` });
  }
  return issues;
}

/** ⑥ MANIFEST 登记 */
/** @param {string} root @returns {OverlayIssue[]} */
function checkManifestEntries(root) {
  /** @type {OverlayIssue[]} */
  const issues = [];
  let man;
  try {
    man = JSON.parse(nodeFs.readFileSync(path.join(root, "MANIFEST.json"), "utf8"));
  } catch {
    return [{ kind: "overlay", detail: "MANIFEST.json 读不了" }];
  }
  const files = man?.files || {};
  for (const [rel, name] of MODULES) {
    if (!files[rel]) issues.push({ kind: "overlay", detail: `${name} 未登记进 MANIFEST` });
  }
  return issues;
}

/** @param {OverlayOptions} [options] @returns {Promise<OverlayIssue[]>} 空数组 = 全部正常 */
export async function checkOverlay({ pluginRoot, allowEnvMutation = false } = {}) {
  if (!pluginRoot) return [];
  const root = pluginRoot;
  /** @type {OverlayIssue[]} */
  const issues = [];
  issues.push(...(await checkModules(root)));
  issues.push(...checkWiring(root));
  issues.push(...(await checkRules(root)));
  issues.push(...(await checkBehavior(root, { allowEnvMutation })));
  issues.push(...(await checkSwitches(root)));
  issues.push(...checkManifestEntries(root));
  return issues;
}

/** @param {{pluginRoot: string, allowEnvMutation?: boolean}} options @returns {Promise<OverlayReportRow[]>} 供 selftest 用：逐项结果表（每项一行，便于人看） */
export async function overlayReport({ pluginRoot, allowEnvMutation = false }) {
  /** @type {OverlayReportRow[]} */
  const rows = [];
  /** @param {string} name @param {OverlayIssue[]} list */
  const add = (name, list) => rows.push({ name, ok: list.length === 0, issues: list });
  add("模块存在与可加载", await checkModules(pluginRoot));
  add("接线标记", checkWiring(pluginRoot));
  add("规则表结构", await checkRules(pluginRoot));
  add("行为冒烟", await checkBehavior(pluginRoot, { allowEnvMutation }));
  add("开关默认值", await checkSwitches(pluginRoot));
  add("MANIFEST 登记", checkManifestEntries(pluginRoot));
  return rows;
}

/** @param {string} fp @returns {string} 文件哈希（供 install.sh/诊断用） */
export function hashOf(fp) {
  try {
    return createHash("sha256").update(nodeFs.readFileSync(fp)).digest("hex");
  } catch {
    return "";
  }
}
