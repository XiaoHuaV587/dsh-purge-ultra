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
import { checkOverlay } from "./overlay-check.js";

export const STATE_NAME = "startup-selfcheck.json";
/** 只有这些 kind 连续两次异常才自动回滚，其余只告警。 */
export const ROLLBACK_KINDS = Object.freeze(["patch"]);
/** 连续多少次才回滚。 */
export const ROLLBACK_STRIKES = 2;
const KEY_FILES = ["lib/index.js", "lib/core.js", "bin/purge-ultra.js", "package.json"];
const MAX_CONFIG_FILES = 30;

export const LIMITS = Object.freeze({ MAX_CONFIG_FILES });

/** @typedef {{kind:string,detail:string}} SelfcheckIssue */
/** @typedef {{dshHome?:string,pluginRoot?:string,aiBase?:string}} SelfcheckPaths */
/** @typedef {{at?:string,aiBase?:string|null,action?:string,issues?:SelfcheckIssue[],strikes?:Record<string,number>,rollback?:unknown,lastOkAt?:string|null}} SelfcheckState */

/** @param {unknown} e */
const msg = (e) => String((e && /** @type {{message?:string}} */ (e).message) || e);

/** @param {string} dshHome */
export function stateFile(dshHome) {
  return path.join(String(dshHome), "purge-ultra", STATE_NAME);
}

/** @param {string} fp */
export function sha256File(fp) {
  return crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
}

/** 清单对账：文件缺了、或者内容被改过（sha 不符）都算一项异常。 */
/** @param {string} pluginRoot @returns {SelfcheckIssue|null} */
export function checkManifest(pluginRoot) {
  const fp = path.join(pluginRoot, "MANIFEST.json");
  let manifest;
  try {
    manifest = /** @type {{files?:Record<string,string>}} */ (JSON.parse(fs.readFileSync(fp, "utf8")));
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
/** @param {string|undefined} aiBase @returns {Promise<SelfcheckIssue|null>} */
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

  /* 只有**非可选**补丁未落地才值得回滚。
     启动期 apply 用的是 preserveClientBundles:true，两条打前端 bundle 的可选补丁
     （#56/#77）永远写不进去、永远是 pending —— 早先没区分，连续两次启动就把
     93 条已落地补丁整树回滚掉（实测发生过）。 */
  /* 判断"这台宿主到底有没有被我们打过补丁"。
     刚装好没点应用、或刚被回滚完的宿主，绝大多数补丁都是 pending —— 那不是
     "打了一半坏掉"，回滚毫无意义，还会把用户准备应用的状态搅乱。
     用一半为界：健康宿主约 77/93，回滚后的宿主只有 6/93（软布局补丁的误判）。 */
  const counts = Object.values(status || {});
  const appliedCount = counts.filter((v) => v === "applied" || v === "already").length;
  if (appliedCount * 2 < counts.length) return null;

  const patches = /** @type {{id:string|number,optional?:boolean,file?:string|string[]}[]} */ (core.ALL_PATCHES);
  const byId = new Map(patches.map((p) => [String(p.id), p]));
  const blocking = pending.filter((id) => {
    const p = byId.get(id);
    if (!p) return true;              // 认不出来的补丁按阻塞处理
    if (p.optional === true) return false;
    const files = Array.isArray(p.file) ? p.file : [p.file];
    /* 目标是前端 client bundle 的，启动期本就不写，不该算失败。
       只认 conversation-client 这一个键：以前 includes("client") 会把
       client-product-analytics（#89，启动期可写的 node 模块）也当成前端，
       它的 pending 永不计入 blocking。 */
    if (files.every((f) => String(f) === "conversation-client")) return false;
    return true;
  });
  if (!blocking.length) return null;
  return { kind: "patch", detail: `${blocking.length} 个补丁未落地：${blocking.slice(0, 6).join(",")}` };
}

/** 状态目录里的 json 全部要能解析，半截文件最容易在启动期造成误判。 */
/** @param {string} dshHome @returns {SelfcheckIssue|null} */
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
/** @param {string} pluginRoot @returns {SelfcheckIssue|null} */
export function checkFiles(pluginRoot) {
  const bad = KEY_FILES.filter((rel) => !fs.existsSync(path.join(pluginRoot, rel)));
  if (!bad.length) return null;
  return { kind: "files", detail: `关键文件缺失：${bad.join("、")}` };
}

/** @param {SelfcheckPaths} [paths] @returns {Promise<SelfcheckIssue[]>} */
export async function collectIssues({ dshHome, pluginRoot, aiBase } = {}) {
  const issues = [];
  /** @param {SelfcheckIssue|null} x */
  const push = (x) => { if (x) issues.push(x); };
  if (pluginRoot) {
    push(checkManifest(pluginRoot));
    push(checkFiles(pluginRoot));
  }
  if (dshHome) push(checkConfig(dshHome));
  /* 我们的功能层是否还在：整包被官方新版替换后，下面这几项全部为 0，
     而原来的三项检查（清单/关键文件/补丁）都会报 ok。 */
  try {
    /* 只对"真正的 purge-ultra 包"做 overlay 检查：单测/诊断脚本会造只有几个文件的
       假插件目录，那些不该被判成"功能缺失"。 */
    let isOurPackage = false;
    try {
      const pkg = /** @type {{name?:string}} */ (JSON.parse(fs.readFileSync(path.join(/** @type {string} */ (pluginRoot), "package.json"), "utf8")));
      isOurPackage = pkg?.name === "dsh-purge-ultra";
    } catch { isOurPackage = false; }
    const overlay = isOurPackage ? await checkOverlay({ pluginRoot: /** @type {string} */ (pluginRoot) }) : [];
    if (overlay.length) {
      issues.push({
        kind: "overlay",
        detail: `${overlay.length} 项功能自检未通过：${overlay.slice(0, 3).map((i) => i.detail).join("；")}`,
      });
    }
  } catch (e) {
    issues.push({ kind: "overlay", detail: `功能自检自身出错：${msg(e)}` });
  }
  push(await checkPatches(aiBase));
  return issues;
}

/** 连击计数：本轮还出现的 kind 加一，没出现过的清零。 */
/** @param {Record<string,number>|undefined} prevStrikes @param {SelfcheckIssue[]} issues @returns {Record<string,number>} */
export function mergeStrikes(prevStrikes, issues) {
  const kinds = new Set((issues || []).map((i) => i.kind));
  const next = /** @type {Record<string,number>} */ ({});
  for (const kind of kinds) {
    next[kind] = (Number(prevStrikes?.[kind]) || 0) + 1;
  }
  return next;
}

/** 只有回滚名单里的 kind 连击达标才回滚。 */
/** @param {Record<string,number>} strikes @param {SelfcheckIssue[]} issues @returns {string} */
export function decideAction(strikes, issues) {
  if (!(issues || []).length) return "ok";
  const hit = Object.entries(strikes || {})
    .filter(([kind, n]) => ROLLBACK_KINDS.includes(/** @type {"patch"} */ (kind)) && Number(n) >= ROLLBACK_STRIKES)
    .map(([kind]) => kind);
  return hit.length ? "rollback" : "warn";
}

/** @param {string} dshHome @returns {SelfcheckState} */
export function readState(dshHome) {
  try {
    const parsed = /** @type {SelfcheckState} */ (JSON.parse(fs.readFileSync(stateFile(dshHome), "utf8")));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** @param {string} dshHome @param {SelfcheckState} state */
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
/** @param {SelfcheckPaths & {revert?:()=>Promise<{errors?:unknown[]}>,now?:number,collect?:(paths:SelfcheckPaths)=>Promise<SelfcheckIssue[]>}} [options] */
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
