/**
 * Missing-original restore, patch marker state, applied hashes, and stale bak refresh,
 * extracted from lib/core.js.
 */
import path from "node:path";
import nodeFs from "node:fs";
import { createHash } from "node:crypto";
import { hostFs as fs } from "../extract-asar.js";
import { isDir, isAiBase } from "./host-discovery.js";
import { atomicCopyFileSync, atomicWriteSync } from "./fs-atomic.js";
import { readBackupIndex, isUnderKnownHost, snapshotBakHistorySync } from "./backup-history.js";
import { enumeratePatchAiBases } from "./host-resolve.js";
import { ALL_PATCHES, applyPatches, filePatchOutcome, findAiBase, flattenTargetPaths, isUserProfilePatchFile, patchApplied, patchHasRemainingWork, patchStatusMap, readAppliedHashesFor, revertAll, targetFiles } from "../core.js";

/** @typedef {{pattern:string|RegExp,replace:string}} PatchReplacement */
/** @typedef {{id?:string|number,patch_id?:string|number,replacements?:PatchReplacement[],markers?:string[],[key:string]:unknown}} PatchDefinition */

const BAK_SUFFIX = ".dshpurge.bak";

/** @param {string} original @param {string} bak @returns {boolean} */
function shouldRestoreOriginal(original, bak) {
  /* K9 自愈边界：当前只允许恢复“目标缺失或 0 字节”的情况。任何非空正式文件都视为歧义态：
     它可能是插件写入中断留下的半截文件，也可能是用户或外部工具手工编辑；在写入前哈希、备份哈希、
     原子写状态和置信度规则落地前，不做覆盖式自动自愈，避免把用户编辑回滚成备份。 */
  if (isUserProfilePatchFile(original)) return false;
  let bakStat;
  try {
    bakStat = fs.statSync(bak);
  } catch {
    return false;
  }
  if (!bakStat.isFile() || bakStat.size <= 0) return false;
  try {
    const st = fs.statSync(original);
    if (!st.isFile() || st.size > 0) return false;
  } catch (e) {
    if (!e || /** @type {{code?: string}} */ (e).code !== "ENOENT") return false;
  }
  return true;
}

/**
 * 正式文件不见、或被写成空文件时，从旁边的 .dshpurge.bak 拷回去。
 * 不删 bak。targetFiles 只认还在的文件，所以丢了以后还原/应用都看不见这份备份。
 * @returns 已拷回的正式路径
 */
/** @param {string} aiBase @returns {string[]} */
export function restoreMissingOriginalsFromBak(aiBase) {
  /** @type {string[]} */
  const restored = [];
  if (!aiBase || !isDir(aiBase)) return restored;
  const seen = new Set();
  /** @param {string} original */
  const consider = (original) => {
    if (!original || seen.has(original)) return;
    seen.add(original);
    const bak = original + BAK_SUFFIX;
    if (!shouldRestoreOriginal(original, bak)) return;
    try {
      /* P2：用原子拷贝。copyFileSync 中途失败会留下"半截文件"，宿主读到残缺 JS 起不来，
         而且 size>0 会让下一次自愈判据（shouldRestoreOriginal）把它当成正常原文。 */
      atomicCopyFileSync(bak, original);
      restored.push(original);
    } catch {
      /* 文件被占用时下次启动再试 */
    }
  };
  for (const fp of flattenTargetPaths(targetFiles(aiBase))) consider(fp);
  /* 集中目录里的备份（索引记录）也要参与自愈：目标缺失时据此还原。 */
  try {
    const idx = readBackupIndex(aiBase);
    for (const [target, rec] of Object.entries(idx.entries || {})) {
      const bak = rec && rec.bak;
      if (!bak || !fs.existsSync(bak) || fs.existsSync(target)) continue;
      /* 目标必须落在已知宿主树内。backup-index.json 在 DSH_HOME 下、可被用户
         或任何能写该目录的进程改写，以前 target 原样拿来 mkdirSync+copyFileSync，
         一条 `../../Windows/...` 条目就是任意路径写入（且没有任何守卫）。
         **必须先 path.resolve**：isUnderKnownHost 只做斜杠归一不解析 `..`，
         而 realpathSync 对不存在的叶子会抛错退回未归一化原串 ——
         前缀判定就会成立，于是 `..\..\..\escape\pwned.js`（叶子不存在）照样写到树外。
         bak 也要同源校验，否则「任意可读文件 → 任意可写新路径」是一条链。 */
      let targetResolved = "";
      try { targetResolved = path.resolve(target); } catch { continue; }
      if (!isUnderKnownHost(targetResolved, aiBase)) continue;
      /* 用户自己的 profile patch 层绝不复活（#43）：主路径的 shouldRestoreOriginal
         有这道守卫，索引自愈分支以前漏了 —— 用户删掉的 cordis.patch.yml 会被旧索引重建。 */
      if (isUserProfilePatchFile(targetResolved)) continue;
      /* bak 也必须 resolve 后再校验：`aiBase/../../x.js` 这种带 .. 的条目
         归一化前前缀判定会成立（isUnderKnownHost 只做斜杠归一不解析 ..），
         于是"任意可读文件 → 任意可写新路径"这条链能走通。 */
      let bakResolved = "";
      try { bakResolved = path.resolve(bak); } catch { continue; }
      if (!isUnderKnownHost(bakResolved, aiBase)) continue;
      /* 0 字节备份不是"原文"：复制回去等于把宿主文件写成空的（R-01 的索引回退路径）。
         主路径已有 size 检查，这里以前漏了。 */
      let bakSize = 0;
      try { bakSize = fs.statSync(bak).size; } catch { bakSize = 0; }
      if (bakSize === 0) continue;
      /* 用 resolve 后的路径落盘：校验过的和实际写下的必须是同一个串。 */
      try { fs.mkdirSync(path.dirname(targetResolved), { recursive: true }); atomicCopyFileSync(bak, targetResolved); restored.push(targetResolved); } catch { /* 下次再试 */ }
    }
  } catch { /* 索引坏了不影响主流程 */ }
  /** @type {string[]} */
  const roots = [aiBase];
  const nested = path.join(aiBase, "dsh", "node_modules", "@deepseek-ai");
  if (isDir(nested)) roots.push(nested);
  for (const root of roots) {
    /** @type {string[]} */
    let names = [];
    try { names = fs.readdirSync(root); } catch { continue; }
    for (const name of names) {
      if (!name.startsWith("dsh-") && name !== "dsh") continue;
      const pkg = path.join(root, name);
      consider(path.join(pkg, "lib", "index.js"));
      consider(path.join(pkg, "cordis.patch.yml"));
      consider(path.join(pkg, "lib", "invariant.js"));
      consider(path.join(pkg, "lib", "types", "index.js"));
      consider(path.join(pkg, "lib", "types", "escalation.js"));
      consider(path.join(pkg, "src", "client.js"));
    }
  }
  return restored;
}

/** @param {{boot?:boolean,discover?:boolean}} [options] @returns {string[]} */
export function restoreMissingOriginalsAllHosts(options = {}) {
  /** @type {string[]} */
  const restored = [];
  const bases = /** @type {string[]} */ (options.boot === true
    ? [findAiBase()].filter((p) => p && isAiBase(p))
    : enumeratePatchAiBases({ discover: options.discover === true }));
  for (const aiBase of bases) {
    try {
      restored.push(...restoreMissingOriginalsFromBak(aiBase));
    } catch {
      /* 一个宿主失败不挡住其余 */
    }
  }
  return restored;
}

const DSH_KERNEL_MARKER_NEEDLE = "dsh-purge-ultra";
/* 补丁态识别：不能只看 "dsh-purge-ultra" 一个词——大量补丁写出的文件只有 [dsh-kernel]
   或干脆没有标记，第二次 apply 会被误判成"官方新版"，把补丁态写进 .bak（P0）。 */
/* 已打过补丁的文件里会出现这些标记。FREEDOM / dsh-purge / dshpurge 是历史名称（本包曾叫 freedom，
   上游叫 dsh-purge），必须保留：否则用户从旧版本升级过来时，检测不到宿主已被打过补丁，
   会重复打补丁或漏回滚。 */
const PATCHED_MARKERS = ["[dsh-kernel]", "dsh-purge-ultra", "dshpurge", "dsh-purge", "FREEDOM"];

/* 目标文件 → 作用在它身上的补丁。computePatchedFiles 与新加的 patchedStateOf 共用，
   两边口径必须一致，否则"集合里没有"和"判不出来"会打架。 */
/** @param {object} files @returns {Map<string,PatchDefinition[]>} */
function patchesByTargetFile(files) {
  /** @type {Map<string,PatchDefinition[]>} */
  const byFile = new Map();
  for (const patch of ALL_PATCHES) {
    const named = String(patch.file || "").split(",").map((x) => x.trim()).filter(Boolean);
    for (const name of named) {
      const p = /** @type {Record<string,string|string[]|undefined>} */ (files)[name];
      if (!p) continue;
      for (const fp of (Array.isArray(p) ? p : [p])) {
        if (!byFile.has(fp)) byFile.set(fp, []);
        /** @type {PatchDefinition[]} */ (byFile.get(fp)).push(patch);
      }
    }
  }
  return byFile;
}

/** @param {string} fp @returns {string} */
function normFilePathKey(fp) {
  const raw = String(fp || "").trim();
  if (!raw) return "";
  try { return nodeFs.realpathSync(raw).replace(/\\/g, "/").toLowerCase(); } catch { /* 不存在按字面 */ }
  return path.resolve(raw).replace(/\\/g, "/").toLowerCase();
}

/** @param {string} fp @returns {string} */
function sha256FileSync(fp) {
  try { return createHash("sha256").update(nodeFs.readFileSync(fp)).digest("hex"); } catch { return ""; }
}

/* applied-hashes 里的键可能是旧写法（无 realpath / 不同大小写），查的时候两边都归一。 */
/** @param {Record<string,string>|undefined} hashes @param {string} fp @returns {string} */
function appliedHashFor(hashes, fp) {
  if (!hashes || typeof hashes !== "object") return "";
  if (typeof hashes[fp] === "string") return hashes[fp];
  const want = normFilePathKey(fp);
  for (const [k, v] of Object.entries(hashes)) {
    if (typeof v === "string" && normFilePathKey(k) === want) return v;
  }
  return "";
}

/**
 * P0：三态判定目标文件当前是"确认补丁态 / 确认官方原文 / 判不出来"。
 * 以前只有布尔值，删除/改写类补丁（#73 replace 成换行、#54 删一句）不写 marker，
 * 于是被当成官方新版 → 第二次 apply 把补丁内容刷进唯一的 .bak，原件就没了。
 * 判据（从严）：
 *  ① 任意已知 marker → patched；
 *  ② 在 computePatchedFiles 集合里，或当前 sha256 正好等于 apply 后记下的哈希 → patched；
 *  ③ 该文件对应的补丁里仍能命中原文 pattern → clean（确认还没被打过）；
 *  ④ 其余一律 unknown：既不刷新备份，也不当作已打补丁，交给上层保守处理。
 */
/** @param {string} filePath @param {string|null} [aiBase] @param {Set<string>} [patchedSet] @param {Record<string,string>} [appliedHashes] @param {Map<string,PatchDefinition[]>} [patchMap] @param {string} [curSha] @returns {"unknown"|"patched"|"clean"} */
export function patchedStateOf(filePath, aiBase, patchedSet, appliedHashes, patchMap, curSha) {
  let text;
  try { text = fs.readFileSync(filePath, "utf8"); } catch { return "unknown"; }
  if (PATCHED_MARKERS.some((m) => text.includes(m))) return "patched";
  const norm = normFilePathKey(filePath);
  if (patchedSet && patchedSet.has(String(filePath || "").replace(/\\/g, "/").toLowerCase())) return "patched";
  if (patchedSet && patchedSet.has(norm)) return "patched";
  const recorded = appliedHashFor(appliedHashes, filePath);
  if (recorded) {
    const sha = curSha || sha256FileSync(filePath);
    if (sha && sha === recorded) return "patched";
  }
  try {
    let map = patchMap;
    if (!map && aiBase) map = patchesByTargetFile(targetFiles(aiBase));
    if (map) {
      for (const patch of map.get(filePath) || []) {
        try {
          if (patchHasRemainingWork(text, patch, filePath)) return "clean";
        } catch { /* 单条判不出来就继续看下一条 */ }
      }
    }
  } catch { /* 整体判不出来按 unknown */ }
  return "unknown";
}

/** 目标文件当前是否处于"我们改过"的状态。
 *  ① 已知标记任意命中 → 是；
 *  ② 否则看该文件对应补丁的落地状态。
 *  判不出来按"未打补丁"返回，调用方在不确定时选择不刷新备份。 */
/**
 * 一次性算出"哪些目标文件目前处于补丁态"。
 * 以前每个 .bak 都调一次 looksPatched → 每次都跑 patchStatusMap（读全部目标文件），
 * 宿主补丁多时是 O(n²) 同步 I/O。这里每个 aiBase 只算一遍。
 * 判定粒度也改成**按文件**：多文件补丁里只要目标文件自己不是补丁态，就不算。
 */
/** @param {string|null} aiBase @returns {Set<string>} */
export function computePatchedFiles(aiBase) {
  const out = new Set();
  if (!aiBase) return out;
  /** @param {string} p @returns {string} */
  const norm = (p) => String(p || "").replace(/\\/g, "/").toLowerCase();
  try {
    const files = targetFiles(aiBase);
    const byFile = patchesByTargetFile(files);
    for (const [fp, patches] of byFile) {
      let text;
      try { text = fs.readFileSync(fp, "utf8"); } catch { continue; }
      if (PATCHED_MARKERS.some((m) => text.includes(m))) { out.add(norm(fp)); continue; }
      for (const patch of patches) {
        try {
          /* 只认"确实改过"（markers / 替换产物）。别用 filePatchOutcome：
             软补丁对它而言"没有残留 pattern"就等于 applied，于是一份从未被改写的官方新版
             也被算进补丁集合 → 该刷新的 .bak 被跳过 → 回滚时旧版内容盖回新宿主。 */
          if (patchApplied(text, patch)) { out.add(norm(fp)); break; }
        } catch { /* 单条判不出来就跳过 */ }
      }
    }
  } catch { /* 整体判不出来就返回空集 */ }
  return out;
}

/** @param {string} filePath @param {string|null} [aiBase] @param {Set<string>} [patchedSet] @param {Record<string,string>} [appliedHashes] @returns {boolean} */
export function looksPatched(filePath, aiBase, patchedSet, appliedHashes) {
  try {
    return patchedStateOf(filePath, aiBase, patchedSet, appliedHashes) === "patched";
  } catch { /* 判不出来按未打补丁处理 */ }
  return false;
}

/**
 * DSH 自升级会把宿主文件整个换成官方新版,但旁边的 .dshpurge.bak 不会动
 * (backupAll 对已有 bak 走 wx 独占直接 continue)。老 bak 变过期后:
 *   · revertAll 会把当前的新版文件写回成老版 → 新代码/旧代码混合直接崩
 *   · patchesMatchInstall 的 hostCleanMarkersPresent 只看任一文件存在清洗 marker 就算对齐,
     *     结果 #74/#87 这类放到 agent-loop 的补丁从未被重打,hang-inject 全路径哑火。
 * 这里:current 里不含任何 purge-ultra marker 字串、且和 bak 字节不同 → 把 bak 刷到 current。
 * 本函数不动文件内容,只重做基线;后续 applyPatches 会把 marker 补回去。
 */
/** @param {string|null} aiBase @returns {string[]} */
export function refreshStaleBaksForUpgrade(aiBase) {
  /** @type {string[]} */
  const refreshed = [];
  if (!aiBase || !isDir(aiBase)) return refreshed;
  const historyBatch = new Date().toISOString().replace(/[:.]/g, "-");
  /** @type {string[]} */
  const roots = [aiBase];
  const nested = path.join(aiBase, "dsh", "node_modules", "@deepseek-ai");
  if (isDir(nested)) roots.push(nested);
  /** @type {Set<string> | null} */
  let patched = null;
  const ensurePatched = () => {
    if (!patched) patched = computePatchedFiles(aiBase);
    return patched;
  };
  /* 闸门用的两份额外证据：apply 后记下的哈希、以及每个文件对应的补丁列表。
     都只算一次，避免逐个 .bak 重算（宿主补丁多时是 O(n²)）。 */
  const appliedHashes = readAppliedHashesFor(aiBase);
  /** @type {Map<string,PatchDefinition[]> | null} */
  let patchMap = null;
  const ensurePatchMap = () => {
    if (!patchMap) {
      try { patchMap = patchesByTargetFile(targetFiles(aiBase)); } catch { patchMap = new Map(); }
    }
    return patchMap;
  };
  /** @param {string} dir @param {number} depth */
  const visit = (dir, depth) => {
    if (depth > 10) return;
    /** @type {import('node:fs').Dirent[]} */
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (ent.name === "node_modules" || ent.name === ".git") continue;
      const fp = path.join(dir, ent.name);
      if (ent.isDirectory()) { visit(fp, depth + 1); continue; }
      if (!ent.isFile() || !ent.name.endsWith(BAK_SUFFIX)) continue;
      const original = fp.slice(0, -BAK_SUFFIX.length);
      if (isUserProfilePatchFile(original)) continue;
      let originalBuf;
      let bakBuf;
      try {
        originalBuf = fs.readFileSync(original);
        bakBuf = fs.readFileSync(fp);
      } catch { continue; }
      if (originalBuf.equals(bakBuf)) continue;
      /* ① 先查 applied-hashes：当前 sha256 正好等于我们 apply 后记下的那一份
         → 这就是补丁态，不是官方新版（#73/#54 这类删除/改写不写 marker，
         以前全靠 marker 判，第二次 apply 会把补丁内容写进唯一的 .bak，原件就没了）。 */
      const curSha = sha256FileSync(original);
      if (curSha && appliedHashFor(appliedHashes, original) === curSha) continue;
      /* ② 三态判定：只有**确认官方原文**（clean）才允许刷新备份；确认补丁态不刷新；
         判不出来（unknown）同样不刷新 —— 保持原注释的承诺，宁可留旧备份也不吃掉原件。 */
      if (patchedStateOf(original, aiBase, ensurePatched(), appliedHashes, ensurePatchMap(), curSha) !== "clean") continue;
      try {
        snapshotBakHistorySync(original, fp, historyBatch, aiBase);
        atomicWriteSync(fp, originalBuf);
        refreshed.push(original);
      } catch {
        /* bak 被占用下次再试 */
      }
    }
  };
  for (const root of roots) visit(root, 0);
  return refreshed;
}
export { appliedHashFor, normFilePathKey };
