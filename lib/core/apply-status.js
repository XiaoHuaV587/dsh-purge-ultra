/**
 * Apply pipeline, optional package repair, patch status cache, and backup checks,
 * extracted from lib/core.js.
 */
import path from "node:path";
import nodeFs from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { hostFs as fs } from "../extract-asar.js";
import { atomicWriteSync, cleanupStaleTempArtifactsFor } from "./fs-atomic.js";
import { isYamlPath } from "./yaml-cleanup.js";
import { fileKeysOf, isLayoutSoftPatch } from "./patch-match.js";
import * as hooksDeny from "../hooks-deny.js";
import { isFile } from "./host-discovery.js";
import { readHostVersion, readBackupIndex } from "./backup-history.js";
import { restoreMissingOriginalsFromBak } from "./patch-state.js";
import { sanitizeYamlPersonaScalars } from "./yaml-cleanup.js";
import { ALL_PATCHES, clientBundlePackageName, flattenTargetPaths, getHooksDenySettings, hookDenyIo, isUserProfilePatchFile, isWatchedClientBundle, loadText, patchOptionalPkg, patchRetiredAt, pathsOf, recordAppliedHashes, saveText, targetFiles, refreshStaleBaksForUpgrade, backupAll, patchAppliesHere, filePatchSettled, patchHasRemainingWork, applyReplacementsToText, rollupPatchStatus, findAiBase, filePatchOutcome } from "../core.js";

/** @typedef {{id?:string|number,file?:string|string[],markers?:string[],forbid?:string[],markersAny?:boolean,marker?:string,replace?:string,replacements?:Array<{pattern:string|RegExp,replace?:string,alternatives?:string[]}>,patterns?:Array<string|RegExp>,skipIfMarked?:boolean,optional?:boolean,strictFiles?:boolean,softSettle?:boolean,surfaces?:string[],layer?:string,name?:string,patch_id?:string|number,retiredIn?:string,mainAnchor?:string}} PatchShape */
/** @typedef {{status:string,patch_id?:number,id?:number,name?:string,degraded?:boolean,fallback?:boolean,anchor?:string,reason?:string,path?:string|string[],applied?:number,already?:number,missing?:number}} ApplyReportRow */
/** @typedef {{_lockHeld?: boolean, skipShims?: boolean, hooksDeny?: {settings?: ReturnType<typeof getHooksDenySettings>, selectPatches?: typeof hooksDeny.selectPatches}, onlyAiBase?: string, discover?: boolean, forApply?: boolean, skipGlobalFlash?: boolean, scoped?: boolean, [key: string]: unknown}} MultiHostOptions */

async function repairPluginCordisYaml() {
  const fp = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "cordis.patch.yml");
  if (!isFile(fp)) return;
  const text = await loadText(fp);
  const cleaned = sanitizeYamlPersonaScalars(text);
  if (cleaned !== text) await saveText(fp, cleaned);
}

/** @param {string} aiBase @param {PatchShape[]} [patches] @param {MultiHostOptions} [options] */
export async function applyPatches(aiBase, patches = ALL_PATCHES, options = {}) {
  const hostVersion = readHostVersion(aiBase);
  restoreMissingOriginalsFromBak(aiBase);
  refreshStaleBaksForUpgrade(aiBase);
  /* 上次被 kill/断电留下的原子写中间态，先清掉：不清的话「回滚后逐字节一致」
     这个验证永远失败（清单里多出几个 .tmp），而且没有任何逻辑会负责清理。 */
  try {
    const tf = targetFiles(aiBase);
    const all = new Set();
    for (const v of Object.values(tf)) {
      if (Array.isArray(v)) { for (const f of v) if (typeof f === "string") all.add(f); }
      else if (typeof v === "string" && v) all.add(v);
    }
    cleanupStaleTempArtifactsFor(all);
  } catch { /* 清理失败不影响主流程 */ }
  /* 关键：任何入口（安装器 / 面板「重新应用」）都必须先落备份，
     否则打完补丁没有原件可还原，回滚就是空转。备份只在缺失时创建，重复调用无成本。 */
  /* 备份失败就**不能**打补丁：没有原件的回滚等于空转，宿主会被永久改动（R-06）。
     以前这里是 catch 后继续，用户完全不知道自己已经没有退路了。 */
  /* backupAll 对单文件失败是 errors.push 后正常返回，不会抛——所以必须看返回值，
     否则"备份失败就中止"这句只是摆设（R-06）。 */
  let backup = null;
  try {
    backup = await backupAll(aiBase);
  } catch (e) {
    throw new Error(`备份宿主原文件失败，已中止打补丁（否则无法回滚）：${e && /** @type {{message?:string}} */ (e).message ? /** @type {{message?:string}} */ (e).message : String(e)}`);
  }
  if (backup && Array.isArray(backup.errors) && backup.errors.length) {
    const first = backup.errors[0];
    throw new Error(`备份宿主原文件失败，已中止打补丁（否则无法回滚）：${first && first[1] ? first[1] : String(first)}`);
  }
  const files = targetFiles(aiBase);
  /** @type {ApplyReportRow[]} */
  const report = [];
  /* 实际被改写过的文件：记进 applied-hashes，回滚时用它判断"bak 是不是被补丁内容覆盖"。 */
  const touchedFiles = new Set();
  const preserveClientBundles = options.preserveClientBundles === true;
  if (options.skipGlobalFlash !== true) await repairPluginCordisYaml();
  for (const p of patches) {
    if (!patchAppliesHere(p)) {
      report.push({
        patch_id: /** @type {number} */ (/** @type {unknown} */ (p.id)),
        name: p.name,
        status: "na",
        path: "",
        applied: 0,
        already: 0,
        missing: 0,
      });
      continue;
    }
    const keys = fileKeysOf(p);
    const paths = [];
    let applied = 0;
    let already = 0;
    let missing = 0;
    let notFound = 0;
    let lastError = null;
    /* 1.0.1：记录每条补丁是靠哪种锚点命中的，降级命中要在报告里看得见。 */
    /** @type {Record<string,number>} */
    const ways = { ast: 0, exact: 0, structured: 0, flex: 0, struct: 0, regex: 0, alternative: 0, pre: 0 };
    for (const key of keys) {
      const fps = pathsOf(files, key);
      if (fps.length === 0) {
        missing += 1;
        continue;
      }
      for (const fp of fps) {
        paths.push(fp);
        let text;
        try {
          text = await loadText(fp);
        } catch {
          lastError = "read_error";
          continue;
        }
        // 启动自愈才跳过。点应用/重启若也跳过，client.js 上的补丁会一直 pending，重启被取消。
        if (preserveClientBundles && isWatchedClientBundle(fp)) {
          if (filePatchSettled(text, p, fp)) already += 1;
          else if (patchHasRemainingWork(text, p, fp) || p.strictFiles) notFound += 1;
          continue;
        }
        const appliedText = applyReplacementsToText(text, p, fp);
        let textOut = appliedText.text;
        let changed = appliedText.changed;
        if (isYamlPath(fp)) {
          const cleaned = sanitizeYamlPersonaScalars(textOut);
          if (cleaned !== textOut) {
            textOut = cleaned;
            changed = true;
          }
        }
        if (changed) {
          for (const h of appliedText.hits || []) {
            /* 不在 ways 里的 tag（例如 skip-already）一律不计数：
               以前 via==="alternative" 那行没有这层守卫，一条被跳过的 alternative
               会让 degraded=true、anchor 出现 alt:1，报出一个并不存在的降级。 */
            if (!(h.how in ways)) continue;
            ways[h.how] += 1;
            if (h.via === "alternative") ways.alternative += 1;
          }
          try {
            const wrote = await saveText(fp, textOut);
            if (wrote) { applied += 1; touchedFiles.add(fp); }
            else already += 1;
          } catch (e) {
            /* 写盘失败（EBUSY/EPERM/磁盘满）必须抛出：
               以前只记进 lastError 继续跑完，前面已写入的文件保持"已打补丁"，
               磁盘上留半套补丁；而 applyPatches 的 withHostRollback 只在抛错时才回滚。 */
            throw new Error(`写盘失败（${fp}）：${e && /** @type {{message?:string}} */ (e).message ? /** @type {{message?:string}} */ (e).message : e}`);
          }
          continue;
        }
        if (filePatchSettled(text, p, fp)) {
          already += 1;
        } else if (patchHasRemainingWork(text, p, fp) || p.strictFiles) {
          notFound += 1;
        }
      }
    }
    const status = rollupPatchStatus({
      applied, already, missing, notFound, lastError, keyCount: keys.length,
      layoutSoft: isLayoutSoftPatch(p),
      strictFiles: !!p.strictFiles,
    });
    /* 上游已删除实现的补丁、以及 optional 且本版整包缺失的补丁，
       都不该算 missing_file：报告里归 na 并写明原因，避免面板红字误报。
       M10（第 3 轮审查）：skipped 也要进这一类 —— #24/#80 已 retiredIn，
       却因为 selected 分支把它判成 skipped，CLI 报"原文未命中（宿主可能改写法）"，
       用户以为锚点漂了。退役与"锚点漂移"必须分开说。 */
    const retired = patchRetiredAt(p, hostVersion)
      && (status === "missing_file" || status === "pattern_not_found" || status === "skipped");
    const optionalAbsent = status === "missing_file" && p.optional === true;
    const finalStatus = retired || optionalAbsent ? "na" : status;
    const finalReason = retired ? "retired" : (optionalAbsent ? "package-absent" : (status === "skipped" ? "no-target" : ""));
    const anchorParts = [];
    if (ways.pre) anchorParts.push(`pre:${ways.pre}`);
    if (ways.ast) anchorParts.push(`ast:${ways.ast}`);
    if (ways.exact) anchorParts.push(`exact:${ways.exact}`);
    if (ways.structured) anchorParts.push(`structured:${ways.structured}`);
    if (ways.regex) anchorParts.push(`regex:${ways.regex}`);
    if (ways.flex) anchorParts.push(`flex:${ways.flex}`);
    if (ways.struct) anchorParts.push(`struct:${ways.struct}`);
    if (ways.alternative) anchorParts.push(`alt:${ways.alternative}`);
    const degraded = (ways.flex + ways.struct + ways.alternative) > 0;
    /* 非 AST 回退：字符串主锚本应先走 AST，实际却靠 exact/flex/struct 命中。
       regex 是正则主锚的正常路径，不算降级；degraded 继续只表示最危险的 flex/struct/备用。 */
    const fallback = (ways.exact + ways.flex + ways.struct) > 0;
    report.push({
      patch_id: /** @type {number} */ (/** @type {unknown} */ (p.id)),
      name: p.name,
      status: finalStatus,
      reason: finalReason,
      path: paths[0] || files[keys[0]],
      applied,
      already,
      missing,
      anchor: anchorParts.join(","),
      degraded,
      fallback,
    });
  }
  try { recordAppliedHashes(aiBase, touchedFiles); } catch { /* 记录失败不影响本次应用 */ }
  return report;
}

/**
 * 页面加载前同步写入前端 client.js。只在字节真的变化时写盘。
 * 启动 4 秒后的 settle 不得再写这些文件，否则 client-hmr 会把旧 rev 从缓存里拿掉（#63）。
 * @returns 实际写过的包名
 */
/** @param {string|null} [aiBase] @returns {string[]} */
export function patchWatchedClientBundlesSync(aiBase = findAiBase()) {
  if (!aiBase) return [];
  const files = targetFiles(aiBase);
  /** @type {string[]} */
  const written = [];
  for (const p of ALL_PATCHES) {
    if (!patchAppliesHere(p)) continue;
    for (const key of fileKeysOf(p)) {
      for (const fp of pathsOf(files, key)) {
        if (!isWatchedClientBundle(fp)) continue;
        // L29:每个 bundle 独立 try,一个被占/损坏不要让其余宿主也跟着炸。
        try {
          const text = fs.readFileSync(fp, "utf8");
          const appliedText = applyReplacementsToText(text, p, fp);
          if (!appliedText.changed) continue;
          const next = Buffer.from(appliedText.text, "utf8");
          const current = fs.readFileSync(fp);
          if (current.equals(next)) continue;
          const bak = `${fp}.dshpurge.bak`;
          if (!fs.existsSync(bak)) fs.copyFileSync(fp, bak);
          atomicWriteSync(fp, next);
          const packageName = clientBundlePackageName(fp);
          if (packageName && !written.includes(packageName)) written.push(packageName);
        } catch {
          // 文件被 EBUSY/ENOENT,继续处理下一个 bundle
        }
      }
    }
  }
  return written;
}

/** 同步版补丁状态（只给 looksPatched 这类同步场景用，逻辑与 patchStatus 一致）。 */
/** @param {string} aiBase @param {PatchShape[]} [patches] @returns {Record<string,string>} */
export function patchStatusMap(aiBase, patches = ALL_PATCHES) {
  const hostVersion = readHostVersion(aiBase);
  const files = targetFiles(aiBase);
  /** @type {Record<string,string>} */
  const status = {};
  for (const p of patches) {
    if (!patchAppliesHere(p)) { status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "na"; continue; }
    const keys = fileKeysOf(p);
    let applied = 0;
    let pending = 0;
    let skipped = 0;
    let unmatched = 0;
    let missing = 0;
    for (const key of keys) {
      const fps = pathsOf(files, key);
      if (fps.length === 0) { missing += 1; continue; }
      for (const fp of fps) {
        let text;
        try { text = fs.readFileSync(fp, "utf8"); } catch { pending += 1; continue; }
        const outcome = filePatchOutcome(text, p, fp);
        if (outcome === "applied") applied += 1;
        else if (outcome === "pending") pending += 1;
        else if (p.strictFiles) unmatched += 1;
        else skipped += 1;
      }
    }
    /* 与 async 版 patchStatus **同序**。以前这里是另一套判定链：`unmatched` 永远不增长
       所以 partial 是死分支，`pending` 又排在 `applied` 之后 —— 结果是「一个文件已落地、
       另一个还挂着未命中的 pattern」被判成 applied。两个调用方（isCleanHost / hasChanges）
       都只看 applied|already，所以 pending 不再算 applied 会让事务外壳更保守：
       少一次「误判这台宿主之前就是干净的」。 */
    if (pending > 0) status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "pending";
    else if (applied > 0 && unmatched > 0) status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "partial";
    else if (applied > 0) status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "applied";
    else if (unmatched > 0) status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "unmatched";
    else if (skipped > 0) status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "skipped";
    else {
      const retired = patchRetiredAt(p, hostVersion);
      status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = retired ? "na" : (p.optional ? "na" : "missing_file");
    }
  }
  return status;
}

/* patchStatus 被面板轮询调用，每次全量读 300+ 文件做正则太贵。
   按目标文件 mtime+size 做签名，5 秒内同签名直接复用上次结果。 */
const _patchStatusCache = new Map();
/** @param {Record<string,unknown>} files @returns {string} */
export function patchStatusSignature(files) {
  /** @type {string[]} */
  const parts = [];
  /** @param {unknown} fp */
  const pushFile = (fp) => {
    if (typeof fp !== "string") return;
    try {
      const st = nodeFs.statSync(fp);
      parts.push(`${fp}:${st.mtimeMs}:${st.size}`);
    } catch { parts.push(`${fp}:0`); }
  };
  for (const value of Object.values(files)) {
    // 数组型文件键（如 session-reference 的多个候选）也要纳入，
    // 否则这些文件被改动后签名不失效，状态缓存会一直返回旧结果。
    if (Array.isArray(value)) {
      for (const fp of value) pushFile(fp);
    } else {
      pushFile(value);
    }
  }
  return createHash("sha1").update(parts.join("|")).digest("hex");
}

/* patchStatus 只给状态字符串，看不出「为什么跳过」。
   skipped 可能来自：目标文件不在、原文 pattern 没命中、本版已移除、可选且缺包。
   这几类处理方式完全不同（尤其 pattern-miss = 宿主改写法了，要补锚点），
   所以单独记一份原因，供 --doctor / 面板展开。 */
const _patchStatusReasons = new Map();

/** @param {string|null} aiBase @returns {Record<string,string>} */
export function patchStatusReasons(aiBase) {
  const m = _patchStatusReasons.get(String(aiBase || ""));
  return m ? { ...m } : {};
}

const SKIP_REASON_TEXT = {
  "no-target": "目标文件不在",
  "pattern-miss": "原文未命中（宿主可能改写法）",
  "not-in-version": "本版无此实现",
  "optional-absent": "可选补丁，本版缺包",
  "optional-drift": "可选补丁，本版无对应实现",
  "surface-mismatch": "不属于当前宿主形态",
  "retired": "上游已移除",
};

/** @param {keyof typeof SKIP_REASON_TEXT} code @returns {string} */
export function patchSkipReasonText(code) {
  return SKIP_REASON_TEXT[code] || "";
}

/* 原文没命中时先分级：上游已经删掉实现的（retired）、以及**真的依赖可选包**
   而那个包没装的，不该混进「需要补锚点」那一类 —— 那会让用户去改根本不可能命中的锚点。

   注意 optional 与「可选包缺失」不是一回事：optional:true 有 43 条（含义是「打不上不算失败」，
   大多是多版本替代锚），而真正依赖可选包的只有 OPTIONAL_PKG_PATCH_IDS 那 6 条。
   以前这里按 patch.optional 一律返回 optional-drift，而 bin 只把 pattern-miss 计入
   「⚠ 原文未命中」—— 于是 37 条 optional 补丁的锚点漂移完全静默，看起来像「本版没这功能」。 */
/** @param {PatchShape} patch @param {string|null} hostVersion */
function classifyNoMatch(patch, hostVersion) {
  if (patchRetiredAt(patch, hostVersion)) return "retired";
  if (typeof patchOptionalPkg === "function" && patchOptionalPkg(patch)) return "optional-absent";
  return "pattern-miss";
}

/** @param {string} aiBase @param {PatchShape[]} [patches] @returns {Promise<Record<string,string>>} */
export async function patchStatus(aiBase, patches = ALL_PATCHES) {
  const hostVersion = readHostVersion(aiBase);
  const files = targetFiles(aiBase);
  let sig = "";
  try {
    const ids = patches.map((p) => String(p && p.id)).join(",");
    sig = patchStatusSignature(files) + ":" + createHash("sha1").update(ids).digest("hex");
  } catch { sig = ""; }
  const hit = _patchStatusCache.get(aiBase);
  if (hit && sig && hit.sig === sig && Date.now() - hit.at < 5000) {
    /* 缓存命中也要把 reasons 放回去，否则调用方刚读一次 patchStatus 再读
       patchStatusReasons 会拿到空表（上一个 aiBase 的残留）。 */
    try {
      _patchStatusReasons.set(String(aiBase || ""), { ...(hit.reasons || {}) });
    } catch { /* ignore */ }
    return { ...hit.value };
  }
  /** @type {Record<string,string>} */
  const status = {};
  /** @type {Record<string,string>} */
  const reasons = {};
  for (const p of patches) {
    if (!patchAppliesHere(p)) {
      status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "na";
      reasons[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "surface-mismatch";
      continue;
    }
    const keys = fileKeysOf(p);
    let applied = 0;
    let pending = 0;
    let skipped = 0;
    let unmatched = 0;
    let missing = 0;
    for (const key of keys) {
      const fps = pathsOf(files, key);
      if (fps.length === 0) {
        missing += 1;
        continue;
      }
      for (const fp of fps) {
        let text;
        try {
          text = await loadText(fp);
        } catch {
          pending += 1;
          continue;
        }
        const outcome = filePatchOutcome(text, p, fp);
        if (outcome === "applied") applied += 1;
        else if (outcome === "pending") pending += 1;
        else if (p.strictFiles) unmatched += 1;
        else skipped += 1;
      }
    }
    /* 多文件补丁只命中一部分 → partial：面板要能看出"没全打上"，
       不能显示绿色 applied 却还有文件挂着未命中的 pattern。
       原因只在「确实没打上」的终态才记：applied/pending/partial 挂一句
       「目标文件不在」会自相矛盾（多文件补丁常有某个 key 在本版布局里不存在）。 */
    if (pending > 0) status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "pending";
    else if (applied > 0 && unmatched > 0) status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "partial";
    else if (applied > 0) status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "applied";
    else if (unmatched > 0) {
      status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "unmatched";
      reasons[/** @type {string} */ (/** @type {unknown} */ (p.id))] = classifyNoMatch(p, hostVersion);
    } else if (skipped > 0) {
      status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = "skipped";
      reasons[/** @type {string} */ (/** @type {unknown} */ (p.id))] = classifyNoMatch(p, hostVersion);
    } else {
      const retired = patchRetiredAt(p, hostVersion);
      status[/** @type {string} */ (/** @type {unknown} */ (p.id))] = retired ? "na" : (p.optional ? "na" : "missing_file");
      reasons[/** @type {string} */ (/** @type {unknown} */ (p.id))] = retired ? "retired" : (p.optional ? "optional-absent" : "no-target");
    }
  }
  await hooksDeny.annotateHookDenyStatus(status, getHooksDenySettings(), aiBase, hookDenyIo);
  try {
    _patchStatusReasons.set(String(aiBase || ""), reasons);
  } catch { /* 记不下原因不影响状态 */ }
  if (sig) {
    try {
      if (_patchStatusCache.size > 16) _patchStatusCache.clear();
      _patchStatusCache.set(aiBase, { at: Date.now(), sig, value: { ...status }, reasons: { ...reasons } });
    } catch { /* 缓存失败不影响结果 */ }
  }
  return status;
}

/** @param {string} aiBase @returns {Promise<boolean>} */
export async function hasBackup(aiBase) {
  const files = targetFiles(aiBase);
  for (const fp of flattenTargetPaths(files)) {
    if (isUserProfilePatchFile(fp)) continue;
    if (fs.existsSync(fp + ".dshpurge.bak")) return true;
  }
  /* 第 4 轮 P2：还要查集中备份索引。集中备份后兄弟 .bak 被移走，
     但索引里的 bak 仍在、回滚照样能做，以前这种情况误报 has_backup:false。 */
  const idx = readBackupIndex(aiBase);
  for (const rec of Object.values(idx.entries || {})) {
    if (rec && rec.bak && fs.existsSync(rec.bak)) return true;
  }
  return false;
}
