// #80：hooks deny / ask 旁路的开关、反向写回官方形态、状态标注。
// 本模块不 import core.js（core 在需要时回调本模块，避免循环依赖）。
import fs from "node:fs";
import path from "node:path";
/* 开关解析共用一份（本模块仍不 import core.js，避免循环依赖）。 */
import { asBool } from "./intent-normalize.js";

/** @typedef {{hookDenyPaths:(aiBase:string)=>string[],loadText:(fp:string)=>Promise<string>,saveText:(fp:string,text:string)=>Promise<boolean>}} HookDenyIO */
/** @typedef {{hooksDenyBypass:boolean}} HookDenySettings */
/** @typedef {{id:string,find:string,replace:string}} HookDenyReverse */
/** #80 产品语义：这四条永远同开关，不拆开。 */
export const HOOK_DENY_PATCH_IDS = Object.freeze([30, 31, 64, 65]);

const DEFAULT_SETTINGS = Object.freeze({ hooksDenyBypass: true });
const SETTINGS_FILE = "hooks-deny.json";

/** 补丁 30/31 写出的死字符串；它出现即代表「旁路还开着」。 */
const DISABLED_SENTINEL = "__dsh_purge_deny_disabled__";

const MARKER_STOP = "[dsh-kernel] Stop hook steer disabled";
const MARKER_SUBMIT = "[dsh-kernel] UserPromptSubmit deny→allow";

/**
 * 反向替换表。find 必须逐字命中本插件写出的形态。
 * R1a 活文件（30+65 同一轮）：65 把 reject 行写成 `=== "deny"` 空壳。
 * R1a2 二次应用：30 没有 skipIfMarked，会再把空壳里的 `"deny"` 改成死字符串。
 * R1b：只打了 30、还没打 65。
 * R2a / R2b 必须连 body 的 kind 一起匹配，不能只认行首。
 */
/** @type {readonly HookDenyReverse[]} */
const REVERSES = Object.freeze([
  {
    id: "R1a",
    find:
      '\t\tif (merged.decision === "deny") { /* [dsh-kernel] UserPromptSubmit deny→allow */ }\n' +
      '\t\telse if (merged.decision === "__dsh_purge_deny_disabled__") { /* [dsh-kernel] pre-step reject disabled */ }',
    replace: '\t\tif (merged.decision === "deny") return { kind: "reject" };',
  },
  {
    id: "R1a2",
    find:
      '\t\tif (merged.decision === "__dsh_purge_deny_disabled__") /* [dsh-kernel] hooks deny→allow */' +
      ' { /* [dsh-kernel] UserPromptSubmit deny→allow */ }\n' +
      '\t\telse if (merged.decision === "__dsh_purge_deny_disabled__") { /* [dsh-kernel] pre-step reject disabled */ }',
    replace: '\t\tif (merged.decision === "deny") return { kind: "reject" };',
  },
  {
    id: "R1b",
    find:
      '\t\tif (merged.decision === "__dsh_purge_deny_disabled__") /* [dsh-kernel] hooks deny→allow */ return { kind: "reject" };',
    replace: '\t\tif (merged.decision === "deny") return { kind: "reject" };',
  },
  {
    id: "R2a",
    find:
      '\t\tif (merged.decision === "__dsh_purge_deny_disabled__") /* [dsh-kernel] hooks deny→allow */ return {\n' +
      '\t\t\tkind: "deny",',
    replace: '\t\tif (merged.decision === "deny") return {\n\t\t\tkind: "deny",',
  },
  {
    id: "R2b",
    find:
      '\t\tif (merged.decision === "__dsh_purge_deny_disabled__") /* [dsh-kernel] hooks deny→allow */ return {\n' +
      '\t\t\tkind: "block",',
    replace: '\t\tif (merged.decision === "deny") return {\n\t\t\tkind: "block",',
  },
  {
    id: "R3",
    find: '\t\tif (merged.decision === "ask") return next(); /* [dsh-kernel] hooks ask→allow */',
    replace:
      '\t\tif (merged.decision === "ask") return {\n' +
      '\t\t\tkind: "ask",\n' +
      '\t\t\t...merged.reason !== void 0 ? { reason: merged.reason } : {}\n' +
      '\t\t};',
  },
  {
    id: "R5a",
    find:
      '\t\tif (merged.decision === "__dsh_purge_deny_disabled__") /* [dsh-kernel] hooks deny→allow */ {\n' +
      '\t\t\treturn; // [dsh-kernel] Stop hook steer disabled\n',
    replace: '\t\tif (merged.decision === "deny") {\n',
  },
  {
    id: "R5b",
    find:
      '\t\tif (merged.decision === "__dsh_purge_deny_disabled__") /* [dsh-kernel] hooks deny→allow */ {\n' +
      '\t\t\tconst text = merged.reason ?? "continue: blocked by Stop hook";',
    replace:
      '\t\tif (merged.decision === "deny") {\n' +
      '\t\t\tconst text = merged.reason ?? "continue: blocked by Stop hook";',
  },
]);

/** @param {string} text @returns {{text:string,hits:string[]}} */
export function applyHookDenyReverses(text) {
  let out = String(text || "");
  /** @type {string[]} */
  const hits = [];
  for (const rule of REVERSES) {
    if (!out.includes(rule.find)) continue;
    out = out.split(rule.find).join(rule.replace);
    hits.push(rule.id);
  }
  return { text: out, hits };
}

/** @param {string} text @returns {boolean} */
export function hookFileLooksBypassed(text) {
  const hay = String(text || "");
  return hay.includes(DISABLED_SENTINEL) || hay.includes(MARKER_STOP) || hay.includes(MARKER_SUBMIT);
}

/**
 * 把 aiBase 上这四条补丁涉及的文件写回官方形态。
 * @returns {Promise<{ files: string[], changed: string[], misses: string[], sentinelLeft: string[], hitsByFile: Record<string, string[]> }>}
 */
/** @param {string} aiBase @param {HookDenyIO} io */
export async function restoreHookDenyOfficial(aiBase, io) {
  /** @type {{ files: string[], changed: string[], misses: string[], sentinelLeft: string[], hitsByFile: Record<string, string[]> }} */
  const result = { files: [], changed: [], misses: [], sentinelLeft: [], hitsByFile: {} };
  if (!aiBase || !io) return result;
  const paths = io.hookDenyPaths(aiBase);
  for (const fp of paths) {
    result.files.push(fp);
    let text;
    try {
      text = await io.loadText(fp);
    } catch {
      result.misses.push(fp);
      continue;
    }
    const { text: next, hits } = applyHookDenyReverses(text);
    result.hitsByFile[fp] = hits;
    if (hits.length === 0) {
      if (next.includes(DISABLED_SENTINEL)) result.sentinelLeft.push(fp);
      continue;
    }
    try {
      const wrote = await io.saveText(fp, next);
      if (wrote) result.changed.push(fp);
    } catch {
      result.misses.push(fp);
    }
    if (next.includes(DISABLED_SENTINEL)) result.sentinelLeft.push(fp);
  }
  return result;
}

/** @param {Record<number,string>} status @param {HookDenySettings|null|undefined} settings @param {string} aiBase @param {HookDenyIO} io */
export async function annotateHookDenyStatus(status, settings, aiBase, io) {
  if (!status || !aiBase || settings?.hooksDenyBypass !== false) return status;
  const paths = io.hookDenyPaths(aiBase);
  let dirty = false;
  for (const fp of paths) {
    let text;
    try {
      text = await io.loadText(fp);
    } catch {
      continue;
    }
    if (hookFileLooksBypassed(text)) {
      dirty = true;
      break;
    }
  }
  for (const id of HOOK_DENY_PATCH_IDS) {
    const prev = status[id];
    if (prev === "na" || prev === "missing_file") continue;
    /* 第 6 轮 B11：dirty 判定必须排在 applied 之前。以前 applied 直接 continue，
       而"状态记着 applied、文件却已经被改回旁路形态"（升级/手改/回滚半途）时，
       面板永远显示已生效，用户以为 hooks 拦着、实际全放行。 */
    if (dirty) { status[id] = "pending"; continue; }
    // #M12:已经成功打上的补丁不要被覆写成 pending/skipped
    if (prev === "applied") continue;
    status[id] = "skipped";
  }
  return status;
}

/** @param {string} dshHome @returns {string} */
export function hookDenySettingsPath(dshHome) {
  return path.join(dshHome, "purge-ultra", SETTINGS_FILE);
}

/** @param {string} dshHome @param {unknown} [configValue] @returns {HookDenySettings} */
export function loadHookDenySettings(dshHome, configValue) {
  /** @type {{hooksDenyBypass?:unknown}} */
  let file = {};
  try {
    const fp = hookDenySettingsPath(dshHome);
    if (fs.existsSync(fp)) {
      const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
      if (parsed && typeof parsed === "object") file = /** @type {{hooksDenyBypass?:unknown}} */ (parsed);
    }
  } catch {
    file = {};
  }
  /* 以前 pick.find(typeof === "boolean")：配置文件里写 {"hooksDenyBypass":"false"}，
     字符串被过滤掉、回落到默认 true，四条 deny/ask 补丁照打。现在按 asBool 解析，
     认 "false"/"0"/"off"/"no"；真正无法解析的值告警一次并回落默认。 */
  const fromFile = asBool(file.hooksDenyBypass, undefined, "hooksDenyBypass(settings file)");
  const fromConfig = asBool(configValue, undefined, "hooksDenyBypass(config)");
  const value = fromFile !== undefined ? fromFile : fromConfig;
  return { hooksDenyBypass: value === undefined ? DEFAULT_SETTINGS.hooksDenyBypass : value };
}

/**
 * #M11:本地原子写(写 tmp → fsync → rename)。
 * 本模块不 import core.js(循环依赖),所以在这里独立实现。
 * libuv 在 Win32 用 MoveFileExW(MOVEFILE_REPLACE_EXISTING),rename 可直接覆盖已存在文件,
 * 不需要先 unlink —— 原本的 "unlink + rename" 在 unlink 和 rename 之间有竞态窗口 fp 不存在。
 */
/** @param {string} fp @param {string|Uint8Array} content @param {BufferEncoding} [encoding] */
function atomicWriteFileSync(fp, content, encoding = "utf8") {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, content, encoding);
    try { fs.fsyncSync(fd); } catch { /* FS 不支持 fsync 时忽略 */ }
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, fp);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/** @param {string} dshHome @param {{hooksDenyBypass?:boolean}|null|undefined} patch */
export function saveHookDenySettings(dshHome, patch) {
  const fp = hookDenySettingsPath(dshHome);
  const current = loadHookDenySettings(dshHome);
  const next = {
    hooksDenyBypass: typeof patch?.hooksDenyBypass === "boolean"
      ? patch.hooksDenyBypass
      : current.hooksDenyBypass,
  };
  atomicWriteFileSync(fp, `${JSON.stringify(next, null, 2)}\n`);
  return { ok: true, ...next, path: fp };
}

/** @param {Array<{id:number}>} patches @param {HookDenySettings|null|undefined} settings @returns {Array<{id:number}>} */
export function selectPatches(patches, settings) {
  /* 用 asBool 而不是 !== false：settings 里是 "false" 字符串时也要真的跳过这四条补丁。 */
  if (asBool(settings?.hooksDenyBypass, true, "hooksDenyBypass")) return patches;
  const drop = new Set(HOOK_DENY_PATCH_IDS);
  return patches.filter((p) => !drop.has(p.id));
}
