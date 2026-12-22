/**
 * Applied-file hash state and host record helpers,
 * extracted from lib/core.js.
 */
import path from "node:path";
import nodeFs from "node:fs";
import { createHash } from "node:crypto";
import { hostFs as fs } from "../extract-asar.js";
import { atomicWriteSync } from "./fs-atomic.js";
import { normFilePathKey } from "./patch-state.js";
import { flattenTargetPaths, stateDir, targetFiles } from "../core.js";

/* r7fix8：记录「应用后」的文件哈希。回滚前用它判断用户是否在补丁后又改过文件，
   避免 .bak 链直接覆盖用户修改（undo 链早就有 .applied，.bak 链一直没有）。 */
const APPLIED_HASHES_FILE = "applied-hashes.json";
/** @returns {string} */
function appliedHashesPath() { return path.join(stateDir(), APPLIED_HASHES_FILE); }
/** @returns {Record<string, unknown>} */
function readAppliedHashesRaw() {
  try { return /** @type {Record<string,unknown>} */ (JSON.parse(nodeFs.readFileSync(appliedHashesPath(), "utf8")) || {}); } catch { return {}; }
}
/* 宿主键必须归一：同一个宿主写成 `.../@deepseek-ai`、`.../@deepseek-ai/` 或走符号链接时，
   以前算出三个不同的键 —— 索引里明明有备份，revertAll(aiBase + "/") 却一条都匹配不上、
   全部按「没有备份」跳过（revert 0 / errors 0）。统一为：去尾分隔符 → realpath → 小写斜杠。 */
/** @param {string} aiBase @returns {string} */
export function hostKeyOf(aiBase) {
  const raw = String(aiBase || "").trim();
  if (!raw) return "default";
  let p = raw.replace(/[\\/]+$/, "") || raw;
  try { p = nodeFs.realpathSync(p); } catch { /* 宿主不在就按字面归一 */ }
  return path.normalize(p).replace(/\\/g, "/").toLowerCase() || "default";
}
/* 旧版本写进 applied-hashes / backup-index 的键没有 realpath、可能带尾斜杠；
   读的时候还要认得，否则升级上来的安装会瞬间"所有哈希丢失"。 */
/** @param {string} aiBase @returns {string} */
function legacyHostKeyOf(aiBase) {
  return path.normalize(String(aiBase || "")).replace(/\\/g, "/").toLowerCase() || "default";
}
/** @param {Record<string, unknown>|object|null|undefined} hosts @param {string} aiBase @returns {Record<string, unknown> | undefined} */
export function hostRecordOf(hosts, aiBase) {
  if (!hosts || typeof hosts !== "object") return undefined;
  const records = /** @type {Record<string,unknown>} */ (hosts);
  const key = hostKeyOf(aiBase);
  if (records[key]) return /** @type {Record<string,unknown>} */ (records[key]);
  for (const [k, v] of Object.entries(records)) {
    if (hostKeyOf(k) === key) return /** @type {Record<string,unknown>} */ (v);
  }
  return /** @type {Record<string,unknown>|undefined} */ (records[legacyHostKeyOf(aiBase)]);
}
/** @param {string} aiBase @returns {Record<string, string>} */
export function readAppliedHashesFor(aiBase) {
  const raw = readAppliedHashesRaw();
  if (!raw || typeof raw !== "object") return {};
  if (raw.version === 2 && raw.hosts && typeof raw.hosts === "object") {
    const rec = hostRecordOf(/** @type {Record<string,unknown>} */ (raw.hosts), aiBase);
    return (rec && rec.files && typeof rec.files === "object") ? /** @type {Record<string,string>} */ (rec.files) : {};
  }
  /* 旧格式：host 对得上才用，别的宿主写的记录不认（避免误判"用户改过文件"）。
     键归一后旧记录的 host 串可能是无 realpath 的写法，两种都比一次。 */
  if (raw.files && typeof raw.files === "object") {
    const host = String(raw.host || "");
    if (host === path.normalize(String(aiBase || "")) || hostKeyOf(host) === hostKeyOf(aiBase)) return /** @type {Record<string,string>} */ (raw.files);
  }
  return {};
}
/* 本次 apply 实际写过的文件（归一后的路径）：只有它们才可能"备份被补丁内容覆盖"。
   没有这份记录时，bak == 当前文件既可能是"本来就没打过补丁"（正常），也可能是
   "补丁后内容被写回了 .bak"（P0），两种没法区分。 */
/** @param {string} aiBase @returns {Set<string>} */
export function readAppliedChangeSet(aiBase) {
  const raw = readAppliedHashesRaw();
  if (!raw || raw.version !== 2 || !raw.hosts || typeof raw.hosts !== "object") return new Set();
  const rec = hostRecordOf(raw.hosts, aiBase);
  const list = rec && Array.isArray(rec.changed) ? rec.changed : [];
  return new Set(list.map((fp) => normFilePathKey(fp)).filter(Boolean));
}
/** @param {string} aiBase @param {Iterable<string>} changedFiles @returns {Record<string, string>} */
export function recordAppliedHashes(aiBase, changedFiles) {
  /** @type {Record<string, string>} */
  const map = {};
  for (const fp of flattenTargetPaths(targetFiles(aiBase))) {
    try { map[fp] = createHash("sha256").update(nodeFs.readFileSync(fp)).digest("hex"); } catch { /* 文件不在就不记 */ }
  }
  try {
    nodeFs.mkdirSync(stateDir(), { recursive: true });
    /* 按宿主分键：多宿主共用同一个 DSH_HOME 时，单 host + 一份 map 会被后 apply 的
       宿主整个覆盖，先 apply 的宿主回滚时哈希全丢、用户改动被静默盖掉。 */
    const raw = readAppliedHashesRaw();
    /** @type {Record<string, unknown>} */
    const hosts = /** @type {Record<string,unknown>} */ ((raw && raw.version === 2 && raw.hosts && typeof raw.hosts === "object") ? { ...raw.hosts } : {});
    /* 同一个宿主的旧键（无 realpath / 带尾斜杠）顺手删掉，只留归一后的一个，
       否则读取端每次都要线性扫键、写入端越攒越多。 */
    const key = hostKeyOf(aiBase);
    for (const k of Object.keys(hosts)) {
      if (k !== key && hostKeyOf(k) === key) delete hosts[k];
    }
    /* changed 必须是**并集**：幂等 apply / 子集 apply 这次可能一个文件都没改写，
       用"本次集合"覆盖就等于把"这个文件曾被 apply 写过"这条唯一记录抹掉 ——
       备份污染保护（revertAll 里 bak==当前文件时的判据）随之失效，唯一原件被当垃圾删掉。 */
    const hostState = /** @type {{changed?:unknown}|undefined} */ (hosts[key]);
    const prevChanged = hostState && Array.isArray(hostState.changed) ? hostState.changed : [];
    const nextChanged = [...(changedFiles || [])].map((fp) => normFilePathKey(fp)).filter(Boolean);
    hosts[key] = {
      at: new Date().toISOString(),
      files: map,
      changed: [...new Set([...prevChanged, ...nextChanged])],
    };
    atomicWriteSync(appliedHashesPath(), JSON.stringify({ version: 2, hosts }, null, 2));
  } catch { /* 记不了就退回旧行为 */ }
  return map;
}
