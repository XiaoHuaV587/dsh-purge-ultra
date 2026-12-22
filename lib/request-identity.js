/**
 * 请求身份保持（随宿主更新自动适配）
 *
 * 我们在 llm/stream 上重建一份请求对象去改写用户文本。宿主里有两处按**对象身份**
 * 记账的地方，一换对象就丢：
 *   ① dsh-llm 的 AGENT_LOOP_REQUESTS（WeakSet）：session-title 靠它判断"这是主请求"，
 *      认不出来就不自动生成标题；
 *   ② companion 的手机记忆 / 自动回忆：键是原请求对象，重建后拿不到，回忆会话还可能
 *      被 guardLlm 判成"辅助请求"而直接拒掉。
 *
 * 所以重建之前必须拿到宿主自己的 markAgentLoopRequest。这个函数的位置随宿主版本变过
 * （早期只在 types/call-config.js、后来主入口也再导出），因此这里做**自适应定位**：
 *   · 候选路径按优先级逐个试，并校验导出的确实是个函数；
 *   · 用宿主 dsh-llm/package.json 的 version + mtime 做指纹，指纹变了就重新解析；
 *   · 解析失败不当成"永久不可用"，按退避时间重试，宿主升级后能自己接上。
 */

import nodeFs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import * as core from "./core.js";

/** @typedef {(request:object)=>void} LoopMarker */
/** @typedef {{aiBase:string,fingerprint:string,mark:LoopMarker|null,resolvedAt:number,failedAt:number}} LoopMarkerCache */
/** @typedef {{type?:string,[key:string]:unknown}} RecallEvent */

/**
 * 候选入口，**主入口优先**。
 *
 * 宿主里这个标记有两份独立实现、两个独立 WeakSet：
 *   · dsh-llm/lib/index.js 自己定义了一份（agent-loop 与 session-title 都从包主入口
 *     `@deepseek-ai/dsh-llm` 导入，用的就是这一份）；
 *   · dsh-llm/lib/types/call-config.js 也导出一份，但除了它自己的测试没人用。
 * 早先按"先具体文件"排，结果标进了一个没人读的 WeakSet，标题照样失效。
 * 主入口拿不到时才回落到 call-config（老版本布局）。
 */
const CANDIDATE_RELS = [
  ["dsh-llm", "lib", "index.js"],
  ["dsh-llm", "lib", "types", "call-config.js"],
];

/** 解析失败后的重试间隔（毫秒）；宿主刚升级完、文件还没就位时也能自己接上 */
const RETRY_MS = 60_000;

/** 缓存：{ aiBase, fingerprint, mark, resolvedAt, failedAt } */
/** @type {LoopMarkerCache} */
let cache = { aiBase: "", fingerprint: "", mark: null, resolvedAt: 0, failedAt: 0 };

/** @param {string} fp */
function safeStat(fp) {
  try {
    const st = nodeFs.statSync(fp);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

/**
 * 宿主指纹：dsh-llm 的版本 + 包描述文件 mtime/size。
 * 宿主升级会改这几个值，指纹一变我们就重新解析入口。
 */
/* 指纹缓存：每个请求都 stat + 读 package.json 太浪费。
   1 秒内的重复查询复用上次结果；宿主升级后最多 1 秒被发现。 */
const FINGERPRINT_TTL_MS = 1000;
/** @type {{aiBase:string,at:number,value:string}} */
let fingerprintCache = { aiBase: "", at: 0, value: "" };

/** @param {string} aiBase @returns {string} */
function hostFingerprint(aiBase) {
  const now = Date.now();
  if (fingerprintCache.aiBase === aiBase && now - fingerprintCache.at < FINGERPRINT_TTL_MS) {
    return fingerprintCache.value;
  }
  const pkg = path.join(aiBase, "dsh-llm", "package.json");
  const st = safeStat(pkg);
  let version = "";
  try {
    version = String(JSON.parse(nodeFs.readFileSync(pkg, "utf8")).version || "");
  } catch { /* 读不到就用 mtime 当指纹 */ }
  const value = `${aiBase}|${version}|${st ? `${st.mtimeMs}:${st.size}` : "none"}`;
  fingerprintCache = { aiBase, at: now, value };
  return value;
}

/** 从包描述里取主入口，作为额外候选 */
/** @param {string} aiBase @returns {string|null} */
function mainEntryOf(aiBase) {
  try {
    const pkg = JSON.parse(nodeFs.readFileSync(path.join(aiBase, "dsh-llm", "package.json"), "utf8"));
    const main = typeof pkg.main === "string" ? pkg.main : "";
    if (!main) return null;
    return path.join(aiBase, "dsh-llm", main);
  } catch {
    return null;
  }
}

/** @param {string} fp @returns {Promise<LoopMarker|null>} */
async function tryImport(fp) {
  try {
    const mod = await import(pathToFileURL(fp).href);
    if (typeof mod?.markAgentLoopRequest === "function") return mod.markAgentLoopRequest;
  } catch { /* 该候选不可用，继续下一个 */ }
  return null;
}

/**
 * 取宿主的 markAgentLoopRequest；取不到返回 null（调用方降级为"不改写请求"）。
 *
 * @param {{ force?: boolean }} [options] force 忽略缓存与退避，立即重新解析
 */
export async function resolveLoopMarker(options = {}) {
  const aiBase = (() => {
    try { return core.findAiBase?.() || ""; } catch { return ""; }
  })();
  if (!aiBase) return null;

  /* 退避期内直接返回：连 hostFingerprint 的 stat 都不做。
     代价是宿主恰好在这 60 秒内升级时，最多晚 60 秒才接上，可接受。 */
  const now = Date.now();
  if (!options.force && cache.failedAt && now - cache.failedAt < RETRY_MS) return null;

  const fingerprint = hostFingerprint(aiBase);
  const sameHost = cache.aiBase === aiBase && cache.fingerprint === fingerprint;

  /* 命中缓存：宿主没变、已经拿到函数 */
  if (!options.force && sameHost && typeof cache.mark === "function") return cache.mark;
  /* 退避：上一次解析失败，且宿主没变、还没到重试时间 */
  if (!options.force && sameHost && cache.failedAt && now - cache.failedAt < RETRY_MS) return null;

  const candidates = [...CANDIDATE_RELS.map((rel) => path.join(aiBase, ...rel))];
  const mainEntry = mainEntryOf(aiBase);
  if (mainEntry && !candidates.includes(mainEntry)) candidates.push(mainEntry);

  for (const fp of candidates) {
    const mark = await tryImport(fp);
    if (mark) {
      cache = { aiBase, fingerprint, mark, resolvedAt: now, failedAt: 0 };
      return mark;
    }
  }

  /* 全都不行：记下失败时间，等宿主升级/修复后按退避重试 */
  cache = { aiBase, fingerprint, mark: null, resolvedAt: 0, failedAt: now };
  return null;
}

/** 给重建的请求补主请求标记。返回是否成功。 */
/** @param {unknown} request @returns {Promise<boolean>} */
export async function markAsLoopRequest(request) {
  const mark = await resolveLoopMarker();
  if (typeof mark !== "function" || !request || typeof request !== "object") return false;
  try {
    mark(request);
    return true;
  } catch {
    return false;
  }
}

/** 当前解析状态（给状态页/doctor 用） */
export function loopMarkerStatus() {
  return {
    available: typeof cache.mark === "function",
    aiBase: cache.aiBase,
    resolvedAt: cache.resolvedAt || null,
    failedAt: cache.failedAt || null,
  };
}

function dshHome() {
  const env = String(process.env.DSH_HOME || "").trim();
  if (env) return env;
  try {
    const found = core.findDshHome?.();
    if (found) return found;
  } catch { /* 没配置时用默认 */ }
  return path.join(os.homedir(), ".dsh");
}

/**
 * 复刻宿主的 recallMarker 判定：$DSH_HOME/companion/recall-sessions/<sha256(id)>.json 存在即受保护。
 * 读不到（非 ENOENT）按受保护处理 —— 与宿主同口径的保守方向。
 */
/** @param {string} sessionId @returns {boolean} */
export function isRecallProtected(sessionId) {
  if (typeof sessionId !== "string" || !sessionId) return false;
  try {
    const file = path.join(
      dshHome(),
      "companion",
      "recall-sessions",
      `${createHash("sha256").update(sessionId, "utf8").digest("hex")}.json`,
    );
    nodeFs.lstatSync(file);
    return true;
  } catch (error) {
    if (/** @type {{code?:string}} */ (error)?.code === "ENOENT") return false;
    return true;
  }
}

/** 会话事件里是否带 companion 回忆历史标记 */
const RECALL_HISTORY_TYPE = "plugin:dsh-go/companion-recall";

/** @param {unknown} events @returns {boolean} */
export function hasRecallHistory(events) {
  return Array.isArray(events) && events.some((event) => event?.type === RECALL_HISTORY_TYPE);
}

/**
 * 这个会话能不能安全地重建请求。
 * 回忆会话、手机记忆会话一律不改写：那些路径按对象身份记账，换了对象会丢保护。
 */
/** @param {{get?:(name:string)=>unknown}|null|undefined} ctx @param {string} sessionId @returns {boolean} */
export function canRebuildRequest(ctx, sessionId) {
  if (isRecallProtected(sessionId)) return false;
  try {
    // 手机侧伴生上下文存在时不碰请求（guardRequest 按对象绑定的）
    if (typeof ctx?.get === "function" && ctx.get("dshGoCompanionContext") != null) return false;
  } catch { /* 取不到就不当限制 */ }
  return true;
}
