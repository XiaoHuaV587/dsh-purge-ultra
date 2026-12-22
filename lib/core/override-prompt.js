/**
 * Prompt override file state, in-process committed override, hung operator prompt,
 * and DSH_HOME pinning, extracted from lib/core.js.
 */
import path from "node:path";
import { hostFs as fs } from "../extract-asar.js";
import { pinResolvedHome } from "./host-discovery.js";
import { findDshHome } from "./host-resolve.js";
import { normalizeOverride } from "./override-store.js";

/** @param {string} dshHome @returns {string} */
export function findOverrideFile(dshHome) {
  return path.join(dshHome, "prompt-inject.md");
}

/** @type {{home:string,text:string} | null} */
let committedOverride = null;

/** 本次进程里提示词框刚提交的正文；与磁盘上用户自改正文合并使用。 */
/** @param {string} dshHome @param {string} text */
export function rememberCommittedOverride(dshHome, text) {
  const home = path.normalize(String(dshHome || ""));
  if (!home) return;
  committedOverride = { home, text: typeof text === "string" ? text : "" };
}

/** $DSH_HOME/prompt-inject.md 正文（应用/解包后由加密槽落下；注入与设置框以它为准）。 */
/** @param {string} dshHome @returns {string} */
export function readPromptInjectFileSync(dshHome) {
  const fp = findOverrideFile(dshHome);
  let disk = "";
  try {
    if (fp && fs.existsSync(fp)) disk = fs.readFileSync(fp, "utf8");
  } catch {
    disk = "";
  }
  const norm = normalizeOverride(disk);
  return norm ? disk.replace(/\r\n/g, "\n") : "";
}

/** 仅本进程提示词框提交；重启后为空，注入改读 prompt-inject.md（#74）。 */
/** @param {string} dshHome @returns {string | null} */
export function peekCommittedOverride(dshHome) {
  if (!committedOverride) return null;
  const home = path.normalize(String(dshHome || ""));
  if (home !== committedOverride.home) return null;
  return committedOverride.text;
}

let hungOperatorPromptText = "";

/** 本进程挂上的操作者正文。没有框里刚提交的字时，就是插件加密默认。 */
/** @param {string} text */
export function hangOperatorPrompt(text) {
  hungOperatorPromptText = typeof text === "string" ? text : "";
}

export function hungOperatorPrompt() {
  return hungOperatorPromptText;
}

/** 把本次解析到的主目录钉进环境变量，重启后的进程继续读这一份提示词。已有且不同的 DSH_HOME 不改。 */
export function pinDshHome() {
  const envHome = String(process.env.DSH_HOME || "").trim();
  const home = path.normalize(findDshHome() || "");
  if (!home) return "";
  /* env 才是准的：先调 core（缓存了真实 ~/.dsh 的 prefix/shim 结果）再设 DSH_HOME 时，
     缓存的派生值仍指向旧家目录，备份索引会写进 ~/.dsh。发现跟上次钉的值不一致就清缓存。 */
  pinResolvedHome(home);
  if (!envHome) process.env.DSH_HOME = home;
  return path.normalize(findDshHome() || home);
}
