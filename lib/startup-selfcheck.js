/**
 * 启动自检：启动后延迟跑一遍，发现问题先落盘告警；
 * 只有「补丁状态」这类会直接影响宿主功能的项，连续两次启动都异常才回滚。
 *
 * 设计约束：
 * - 绝不抛异常到调用方（启动不能被自检弄挂）。
 * - 写盘统一走 core.atomicWriteSync，避免半截文件。
 * - 回滚动作由调用方注入（index.js 传 revertAndFinalize），本模块不认识宿主细节。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import * as core from "./core.js";

export const STATE_NAME = "startup-selfcheck.json";
/** 只有这些 kind 连续两次异常才自动回滚，其余只告警。 */
export const ROLLBACK_KINDS = Object.freeze(["patch"]);
/** 连续多少次才回滚。 */
export const ROLLBACK_STRIKES = 2;
const KEY_FILES = ["lib/index.js", "lib/core.js", "bin/purge-ultra.js", "package.json"];
const MAX_CONFIG_FILES = 30;

export const LIMITS = Object.freeze({ MAX_CONFIG_FILES });

const msg = (e) => String((e && e.message) || e);

export function stateFile(dshHome) {
  return path.join(String(dshHome), "purge-ultra", STATE_NAME);
}

export function sha256File(fp) {
  return crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
}

/** 清单对账：文件缺了、或者内容被改过（sha 不符）都算一项异常。 */
export function checkManifest(pluginRoot) {
  const fp = path.join(pluginRoot, "MANIFEST.json");
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(fp, "utf8"));
  } catch (e) {
    return { kind: "manifest", detail: `MANIFEST.json 读不了：${msg(e)}` };
  }
  const files = manifest && manifest.files;
  if (!files || typeof files !== "object" || !Object.keys(files).length) {
    return { kind: "manifest", detail: "MANIFEST.json 里没有文件清单" };
  }
  const bad = [];
  for (const [rel, want] of Object.entries(files)) {
    const target = path.join(pluginRoot, rel);
    if (!fs.existsSync(target)) {
      bad.push(`${rel}(缺)`);
      continue;
    }
    try {
      if (sha256File(target) !== want) bad.push(`${rel}(改)`);
    } catch (e) {
      bad.push(`${rel}(读不了)`);
    }
  }
  if (!bad.length) return null;
  return { kind: "manifest", detail: `${bad.length}/${Object.keys(files).length} 项对不上：${bad.slice(0, 4).join("、")}` };
}

/** 补丁状态：有 pending 就算异常；读状态本身失败归到 patch-probe，不参与回滚。 */
export async function checkPatches(aiBase) {
  if (!aiBase) return null;
  let status;
  try {
    status = await core.patchStatus(aiBase);
  } catch (e) {
    return { kind: "patch-probe", detail: `补丁状态读不了：${msg(e)}` };
  }
  const pending = Object.entries(status || {})
    .filter(([, v]) => v === "pending")
    .map(([id]) => id);
  if (!pending.length) return null;
  return { kind: "patch", detail: `${pending.length} 个补丁未落地：${pending.slice(0, 6).join(",")}` };
}

/** 状态目录里的 json 全部要能解析，半截文件最容易在启动期造成误判。 */
export function checkConfig(dshHome) {
  const dir = path.join(String(dshHome), "purge-ultra");
  if (!fs.existsSync(dir)) return null;
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch (e) {
    return { kind: "config", detail: `状态目录读不了：${msg(e)}` };
  }
  if (names.length > MAX_CONFIG_FILES) {
    return { kind: "config", detail: `状态目录 json 过多（${names.length} 个），疑似写盘失控` };
  }
  const bad = [];
  for (const n of names) {
    if (n === STATE_NAME) continue;
    try {
      JSON.parse(fs.readFileSync(path.join(dir, n), "utf8"));
    } catch {
      bad.push(n);
    }
  }
  if (!bad.length) return null;
  return { kind: "config", detail: `状态文件解析失败：${bad.slice(0, 4).join("、")}` };
}

/** 关键文件必须在，缺任何一个都说明安装残缺。 */
export function checkFiles(pluginRoot) {
  const bad = KEY_FILES.filter((rel) => !fs.existsSync(path.join(pluginRoot, rel)));
  if (!bad.length) return null;
  return { kind: "files", detail: `关键文件缺失：${bad.join("、")}` };
}

export async function collectIssues({ dshHome, pluginRoot, aiBase } = {}) {
  const issues = [];
  const push = (x) => { if (x) issues.push(x); };
  if (pluginRoot) {
    push(checkManifest(pluginRoot));
    push(checkFiles(pluginRoot));
  }
  if (dshHome) push(checkConfig(dshHome));
  push(await checkPatches(aiBase));
  return issues;
}

/** 连击计数：本轮还出现的 kind 加一，没出现过的清零。 */
export function mergeStrikes(prevStrikes, issues) {
  const kinds = new Set((issues || []).map((i) => i.kind));
  const next = {};
  for (const kind of kinds) {
    next[kind] = (Number(prevStrikes?.[kind]) || 0) + 1;
  }
  return next;
}

/** 只有回滚名单里的 kind 连击达标才回滚。 */
export function decideAction(strikes, issues) {
  if (!(issues || []).length) return "ok";
  const hit = Object.entries(strikes || {})
    .filter(([kind, n]) => ROLLBACK_KINDS.includes(kind) && Number(n) >= ROLLBACK_STRIKES)
    .map(([kind]) => kind);
  return hit.length ? "rollback" : "warn";
}

export function readState(dshHome) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(dshHome), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function writeState(dshHome, state) {
  const fp = stateFile(dshHome);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  core.atomicWriteSync(fp, `${JSON.stringify(state, null, 2)}\n`);
  return fp;
}

/**
 * 跑一次自检并落盘。
 * 返回 { action, issues, strikes, rollback }；revert 抛错不会往外冒。
 */
export async function runStartupSelfcheck({ dshHome, pluginRoot, aiBase, revert, now = Date.now(), collect = collectIssues } = {}) {
  if (!dshHome) return { action: "skip:no-home", issues: [], strikes: {}, rollback: null };
  const prev = readState(dshHome);
  let issues = [];
  try {
    issues = await collect({ dshHome, pluginRoot, aiBase });
  } catch (e) {
    issues = [{ kind: "selfcheck", detail: `自检自身出错：${msg(e)}` }];
  }
  const strikes = mergeStrikes(prev.strikes, issues);
  let action = decideAction(strikes, issues);
  let rollback = null;
  if (action === "rollback" && typeof revert === "function") {
    try {
      const out = await revert();
      rollback = { ok: true, errors: (out && out.errors) || [] };
      // 回滚后补丁项归零，避免下次启动又因为同一条继续加刻。
      strikes.patch = 0;
      action = "rolled-back";
    } catch (e) {
      rollback = { ok: false, error: msg(e) };
      action = "rollback-failed";
    }
  } else if (action === "rollback") {
    action = "rollback-skipped";
  }
  const state = {
    at: new Date(now).toISOString(),
    aiBase: aiBase || null,
    action,
    issues,
    strikes,
    rollback,
    lastOkAt: action === "ok" ? new Date(now).toISOString() : (prev.lastOkAt || null),
  };
  try { writeState(dshHome, state); } catch { /* 写不进不阻断启动 */ }
  return { action, issues, strikes, rollback };
}
