/**
 * MCP 工具面治理：读配置、按模式裁剪、报告状态。
 *
 * **范围说明（重要）**：本模块**不是**传输层代理。
 * 宿主已经自带官方 `dsh-mcp-client`（stdio / streamable-http 两种传输、
 * 认证、schema 校验都在那边），自己做一遍传输没有增量价值。
 *
 * 真正缺的是"**工具太多把上下文塞满**"这一层：一个 MCP server 常暴露上百个工具，
 * 全量注册会让模型每轮都看到一长串用不上的定义。本模块做的是：
 *   - 从 profile 配置里读出声明了哪些 MCP server
 *   - 按 allow/deny 模式把工具列表裁到该留的那几个
 *   - 给出"裁掉了什么、为什么"的可读报告
 *
 * 这样它和宿主是**叠加关系**而不是替代：宿主负责连得上，这里负责看得清。
 */

import fs from "node:fs";
import path from "node:path";

/** @typedef {{name?: string, [key: string]: unknown}} McpToolDefinition */
/** @typedef {{allow?: string[], deny?: string[], onDrop?: (name: string, reason: string) => void}} McpRules */
/** @typedef {{register: (definition: McpToolDefinition) => (() => void) | void, __dshMcpGate?: boolean}} McpToolsService */

/** 配置文件候选（按优先级）。 */
const CONFIG_CANDIDATES = [
  ["profiles/web/cordis.yml", "yml"],
  ["profiles/web/cordis.patch.yml", "yml"],
  ["profiles/desktop/cordis.yml", "yml"],
];

/** 读文本，读不到返回空串。 */
/** @param {string} fp */
function readText(fp) {
  try { return fs.readFileSync(fp, "utf8"); } catch { return ""; }
}

/**
 * 从 profile 配置里找出 MCP server 声明。
 * 只做**宽松匹配**：不同版本的配置结构不一样，这里只要能把"名字 + 传输方式"捞出来，
 * 用于报告与裁剪，不做 schema 校验（那是宿主的事）。
 * @param {string} dshHome
 * @returns {Array<{name:string, transport:string, file:string}>}
 */
/** @param {string | undefined} dshHome @returns {Array<{name:string, transport:string, file:string}>} */
export function listMcpServers(dshHome) {
  const home = String(dshHome || "");
  if (!home) return [];
  /** @type {Array<{name:string, transport:string, file:string}>} */
  const out = [];
  const seen = new Set();
  for (const [rel] of CONFIG_CANDIDATES) {
    const file = path.join(home, rel);
    const text = readText(file);
    if (!text) continue;
    /* 形如：- id: mcp-xxx / name: '@scope/mcp-...' 或者 mcpServers: { name: {...} } */
    const blockRe = /mcp[^\n]{0,40}\n([\s\S]{0,600})/gi;
    let m;
    while ((m = blockRe.exec(text))) {
      const body = m[1] || "";
      const nameMatch = /(?:^\s*-?\s*(?:id|name):\s*['"]?)([\w@./-]{2,60})/m.exec(body);
      if (!nameMatch) continue;
      const name = nameMatch[1];
      if (seen.has(name)) continue;
      /* 传输方式：有 url 就是 http，有 command 就是 stdio */
      const transport = /url:\s*['"]?https?:/i.test(body) ? "http" : /command:\s*/i.test(body) ? "stdio" : "unknown";
      seen.add(name);
      out.push({ name, transport, file: rel });
    }
  }
  return out;
}

/**
 * 把模式串编译成判定函数。
 * 支持 `*` 通配；以 `!` 开头表示排除。
 * @param {string} pattern
 */
export function compilePattern(pattern) {
  const raw = String(pattern || "").trim();
  if (!raw) return () => false;
  const negate = raw.startsWith("!");
  const body = negate ? raw.slice(1) : raw;
  const escaped = body.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  const re = new RegExp("^" + escaped + "$", "i");
  return /** @type {(name: string) => boolean} */ ((name) => re.test(String(name || "")) !== negate);
}

/**
 * 按 allow / deny 裁剪工具列表。
 *
 * 语义（刻意保守）：
 *   - 只给 allow：白名单，不匹配的一律裁掉（**这是唯一会大幅减少工具数的模式**）
 *   - 只给 deny：黑名单，匹配的裁掉
 *   - 两个都给：先按 allow 留，再按 deny 去
 *   - 都不给：原样返回（不裁剪）
 *
 * @param {Array<string|McpToolDefinition>} tools
 * @param {McpRules} [rules]
 * @returns {{kept:Array<string|McpToolDefinition>, dropped:Array<{name:string, reason:string}>}}
 */
export function filterTools(tools, rules = {}) {
  const list = /** @type {Array<string|McpToolDefinition>} */ (Array.isArray(tools) ? tools : []);
  /** @param {string|McpToolDefinition} t */
  const nameOf = (t) => (typeof t === "string" ? t : String((t && t.name) || ""));
  const allow = (Array.isArray(rules.allow) ? rules.allow : []).filter(Boolean);
  const deny = (Array.isArray(rules.deny) ? rules.deny : []).filter(Boolean);
  if (!allow.length && !deny.length) return { kept: list.slice(), dropped: [] };

  const allowFns = allow.map(compilePattern);
  const denyFns = deny.map(compilePattern);
  /** @type {Array<string|McpToolDefinition>} */
  const kept = [];
  /** @type {Array<{name:string, reason:string}>} */
  const dropped = [];
  for (const t of list) {
    const name = nameOf(t);
    if (allowFns.length && !allowFns.some((f) => f(name))) {
      dropped.push({ name, reason: "not-in-allowlist" });
      continue;
    }
    if (denyFns.some((f) => f(name))) {
      dropped.push({ name, reason: "denylisted" });
      continue;
    }
    kept.push(t);
  }
  return { kept, dropped };
}

/**
 * 报告：声明了哪些 server、裁剪规则、裁掉多少。
 * @param {{dshHome?:string, tools?:Array<string|McpToolDefinition>, rules?:McpRules}} [opts]
 */
export function renderMcpStatus(opts = {}) {
  const L = [];
  const servers = listMcpServers(opts.dshHome);
  L.push("MCP 服务：" + (servers.length ? servers.length + " 个" : "未在 profile 配置里发现"));
  for (const s of servers) L.push(`  - ${s.name}（${s.transport}）· ${s.file}`);

  const tools = Array.isArray(opts.tools) ? opts.tools : [];
  if (tools.length) {
    const { kept, dropped } = filterTools(tools, opts.rules || {});
    L.push(`工具：共 ${tools.length}，保留 ${kept.length}，裁掉 ${dropped.length}`);
    /** @type {Record<string, number>} */
    const byReason = {};
    for (const d of dropped) byReason[d.reason] = (byReason[d.reason] || 0) + 1;
    for (const [k, v] of Object.entries(byReason)) L.push(`  裁掉原因 ${k}: ${v}`);
    if (dropped.length && dropped.length <= 12) {
      L.push("  被裁：" + dropped.map((d) => d.name).join(", "));
    }
  } else {
    L.push("工具：未提供工具列表（本模块只做裁剪与报告，不负责连接）");
  }
  L.push("说明：传输与认证由宿主内置 dsh-mcp-client 负责；这里只治理工具面。");
  return L.join("\n");
}

/* ── 工具闸门：把裁剪真正作用到工具注册面 ──────────────────────────────── */

/**
 * 包一层 tools 服务，按规则过滤 mcp 前缀的工具。
 *
 * 为什么只在注册时过滤：工具一旦注册进宿主，模型每轮都能看到它的定义。
 * 想"少给模型看几个"，只能在 register 这一刻拦，事后再删要跟宿主抢状态。
 *
 * 安全边界：
 *   · **只处理名字以 `mcp` 开头的工具**，别的插件注册的工具一律放行 ——
 *     过滤别人的工具会把宿主本身弄坏；
 *   · 规则为空时**完全不介入**（返回原对象，连包装都不做）；
 *   · 被裁掉的工具记进日志，排查"某个工具怎么不见了"时有据可查。
 *
 * @param {McpToolsService} tools 宿主 tools 服务
 * @param {McpRules} [rules]
 * @returns {{ok:boolean, wrapped:boolean, dropped?:string[], error?:string}}
 */
export function wrapToolsGate(tools, rules = {}) {
  if (!tools || typeof tools.register !== "function") return { ok: false, wrapped: false, error: "没有 tools 服务" };
  const allow = (Array.isArray(rules.allow) ? rules.allow : []).filter(Boolean);
  const deny = (Array.isArray(rules.deny) ? rules.deny : []).filter(Boolean);
  if (!allow.length && !deny.length) return { ok: true, wrapped: false, dropped: [] };
  if (tools.__dshMcpGate) return { ok: true, wrapped: false, dropped: [] };

  const allowFns = allow.map(compilePattern);
  const denyFns = deny.map(compilePattern);
  /** @type {string[]} */
  const dropped = [];
  const orig = tools.register.bind(tools);
  /** @param {string} name */
  const isMcp = (name) => /^mcp[._-]/i.test(String(name || ""));

  tools.register = /** @type {McpToolsService["register"]} */ ((def) => {
    const name = String((def && def.name) || "");
    if (isMcp(name)) {
      if (allowFns.length && !allowFns.some((f) => f(name))) {
        dropped.push(name);
        try { rules.onDrop?.(name, "not-in-allowlist"); } catch { /* ignore */ }
        return () => {};
      }
      if (denyFns.some((f) => f(name))) {
        dropped.push(name);
        try { rules.onDrop?.(name, "denylisted"); } catch { /* ignore */ }
        return () => {};
      }
    }
    return orig(def);
  });
  try { tools.__dshMcpGate = true; } catch { /* 冻住的对象就算了，下面的返回值仍反映实际 */ }
  return { ok: true, wrapped: true, dropped };
}

/**
 * 从 profile 配置里读出建议的 allow 规则（给面板做一键生成用）。
 * @param {{dshHome?:string, prefix?:string}} [opts]
 */
export function suggestAllowRule(opts = {}) {
  const servers = listMcpServers(opts.dshHome);
  if (!servers.length) return { ok: false, reason: "配置里没有 MCP 服务" };
  const prefix = String(opts.prefix || "").trim();
  const allow = prefix ? [prefix + "*"] : servers.map((s) => s.name);
  return { ok: true, allow, servers: servers.map((s) => s.name) };
}
