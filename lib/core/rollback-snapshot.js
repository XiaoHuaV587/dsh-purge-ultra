/**
 * Undo snapshots and file rollback, extracted from core.js.
 */
import nodeFs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { hostFs } from "../extract-asar.js";
import { atomicWriteSync } from "./fs-atomic.js";
import { readHostVersion, stateDir } from "../core.js";

/** @type {typeof nodeFs} */
const fs = /** @type {typeof nodeFs} */ (/** @type {unknown} */ (hostFs));

// H17:rank 规则 error:X > user-modified > reverted > absent > missing。坏结果不被成功覆盖。
/** @type {Record<string, number>} */
const REVERT_RANK = { missing: 0, absent: 1, reverted: 2, "user-modified": 3 };
/** @param {string} current @param {string} next @returns {string} */
function worseRevertHit(current, next) {
  const curErr = typeof current === "string" && current.startsWith("error:");
  const nextErr = typeof next === "string" && next.startsWith("error:");
  if (curErr) return current;
  if (nextErr) return next;
  const a = REVERT_RANK[current] ?? 0;
  const b = REVERT_RANK[next] ?? 0;
  return b >= a ? next : current;
}

/* 三类补丁是"就地改写表达式/函数体"（官方 phase-1 白名单、梁神 minimal-prompt
   过滤表达式、mnemon 的 resolveGitBranch），没有配置开关可以反向推回原文。
   以前 revertCmdFlash 只管另外几类，这三类卸载/回滚后仍留在宿主里。
   现在改写前把原文快照进 $DSH_HOME/purge-ultra/undo/，撤销时原样写回；
   没有快照就如实报 absent，不假装撤销成功。 */
/** @returns {string} */
function undoDir() {
  return path.join(stateDir(), "undo");
}
/** @param {string} fp @returns {string} */
function undoKeyFor(fp) {
  let abs = fp;
  try { abs = path.resolve(fp); } catch { /* keep fp */ }
  const h = createHash("sha1").update(String(abs).replace(/\\/g, "/").toLowerCase()).digest("hex").slice(0, 10);
  return `${path.basename(fp)}.${h}.orig`;
}
/** @param {string} fp @returns {string} */
function appliedKeyFor(fp) {
  return undoKeyFor(fp).replace(/\.orig$/, ".applied");
}
/* P1：undo 快照没有版本闸门。V1 apply → 宿主升级 → 再 apply 后，.orig 里还是 V1 原文，
   回滚会把它写进 V2 文件（新旧混合、宿主起不来）。这里给 .orig 配一份 meta 侧车，
   记录"拍快照时的宿主版本 + 原文/补丁后哈希"，还原前先校验。 */
/** @param {string} fp @returns {string} */
function undoMetaKeyFor(fp) {
  return undoKeyFor(fp).replace(/\.orig$/, ".meta.json");
}
/** @param {string} text @returns {string} */
function sha256Text(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}
/* 快照的宿主版本：从祖先路径里定位 node_modules/@deepseek-ai，再按宿主布局读 package.json。
   读不到返回空串——空串不参与"版本变没变"的比较（源码部署/临时目录本来就没有版本）。 */
/** @param {string} fp @returns {string} */
function hostVersionForFile(fp) {
  const norm = String(fp || "").replace(/\\/g, "/");
  const m = norm.match(/^(.*?\/node_modules\/@deepseek-ai)(?:\/|$)/i);
  if (!m) return "";
  try { return readHostVersion(m[1]); } catch { return ""; }
}
/* 这些字串说明"当前文本已经是补丁态"，不是官方原文：此时 .orig 仍是可信的原始实现，
   不能因为"文本和快照不一样"就把它归档掉（二次 apply 换了补丁文本是正常路径）。 */
const UNDO_PATCHED_NEEDLES = [
  "[dsh-kernel]",
  "dsh-purge-ultra",
  "dshpurge",
  "dsh-purge",
  "FREEDOM",
  "dshk-",
  "purge-ultra",
];
/* 过期快照改名归档（不删）：用户还能手工找回旧版原文；保留最近 3 份免得 undo/ 无限长。 */
/** @param {string} p @param {string} mp @param {string} tag @param {number} [keep] */
function archiveUndoSnapshot(p, mp, tag, keep = 3) {
  try {
    const dir = path.dirname(p);
    const base = path.basename(p);
    const metaBase = path.basename(mp);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const safeTag = String(tag || "unknown").replace(/[^0-9A-Za-z._-]+/g, "_");
    const suffix = `.stale-${safeTag}-${stamp}`;
    try { nodeFs.renameSync(p, path.join(dir, base + suffix)); } catch { /* 源不在就算了 */ }
    try { if (nodeFs.existsSync(mp)) nodeFs.renameSync(mp, path.join(dir, metaBase + suffix)); } catch { /* 同上 */ }
    /** @type {string[]} */
    let olds = [];
    try { olds = nodeFs.readdirSync(dir).filter((n) => n.startsWith(base + ".stale-")).sort(); } catch { olds = []; }
    while (olds.length > keep) {
      const name = /** @type {string} */ (olds.shift());
      try { nodeFs.unlinkSync(path.join(dir, name)); } catch { /* 下次再清 */ }
      try { nodeFs.unlinkSync(path.join(dir, name.replace(base + ".stale-", metaBase + ".stale-"))); } catch { /* 没有 meta 就算了 */ }
    }
  } catch { /* 归档失败不能挡住快照 */ }
}
/** @param {string} fp @param {string} beforeText @param {string} afterText */
export function saveUndoSnapshot(fp, beforeText, afterText) {
  try {
    const dir = undoDir();
    nodeFs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, undoKeyFor(fp));
    const mp = path.join(dir, undoMetaKeyFor(fp));
    const hostVersion = hostVersionForFile(fp);
    let meta = null;
    try { meta = JSON.parse(nodeFs.readFileSync(mp, "utf8")); } catch { meta = null; }
    if (nodeFs.existsSync(p)) {
      let oldText = null;
      try { oldText = nodeFs.readFileSync(p, "utf8"); } catch { oldText = null; }
      const versionChanged = Boolean(meta && meta.hostVersion && hostVersion && meta.hostVersion !== hostVersion);
      const textIsPatched = UNDO_PATCHED_NEEDLES.some((n) => String(beforeText ?? "").includes(n));
      const textChanged = oldText !== null && oldText !== beforeText;
      /* 快照对应的宿主文件已经被整个换掉（版本变了，或 .orig 和本次原文都对不上），
         而本次要拍的"原文"又不带任何补丁痕迹 —— 这份 .orig 已经不可信了。
         以前只在 .orig 不存在时才写、存在就复用，于是 V1 原文被留给了 V2 文件（P1）。
         现在把旧快照改名归档，并写一条 stale 标记：回滚时拒绝落盘、给出原因，
         而不是拿旧原文去覆盖新版文件。 */
      if (versionChanged || (textChanged && !textIsPatched)) {
        archiveUndoSnapshot(p, mp, (meta && meta.hostVersion) || "unknown");
        nodeFs.writeFileSync(mp, JSON.stringify({
          hostVersion: (meta && meta.hostVersion) || hostVersion,
          at: new Date().toISOString(),
          stale: versionChanged
            ? `宿主版本已从 ${(meta && meta.hostVersion) || "?"} 变为 ${hostVersion || "?"}，旧原文快照不再适用于当前文件`
            : "宿主文件在拍快照后被整体替换，旧原文快照不再适用于当前文件（原件已归档到 undo/ 下 .stale-*）",
          staleAt: new Date().toISOString(),
        }, null, 2) + "\n", "utf8");
        return "";
      }
      /* 文本是补丁态 / 文本没变：.orig 仍是真原文，只刷新 .applied（第 6 轮 A5）。 */
      if (afterText !== undefined) {
        nodeFs.writeFileSync(path.join(dir, appliedKeyFor(fp)), afterText, "utf8");
      }
      nodeFs.writeFileSync(mp, JSON.stringify({
        hostVersion: (meta && meta.hostVersion) || hostVersion,
        at: (meta && meta.at) || new Date().toISOString(),
        origSha256: sha256Text(oldText ?? beforeText),
        appliedSha256: afterText === undefined ? ((meta && meta.appliedSha256) || "") : sha256Text(afterText),
      }, null, 2) + "\n", "utf8");
      return p;
    }
    nodeFs.writeFileSync(p, beforeText, "utf8");
    /* 第 5 轮 M5：同时落一份"补丁后文本"。回滚时只有当前文件与它逐字节相等，
       才允许整份还原，避免冲掉用户在补丁之后的额外编辑。
       第 6 轮 A5：.applied 必须每次 apply 都刷新 —— 只写一次的话，二次 apply
       换了补丁文本后当前文件永远不等于旧 .applied，revert 恒判 user-modified，
       明明 .orig 里存着真原文却撤不回来。.orig 仍只写一次（要保原始原文）。
       现在 meta 里另记拍快照时的宿主版本与两个哈希，还原前先校验。 */
    if (afterText !== undefined) {
      const ap = path.join(dir, appliedKeyFor(fp));
      nodeFs.writeFileSync(ap, afterText, "utf8");
    }
    nodeFs.writeFileSync(mp, JSON.stringify({
      hostVersion,
      at: new Date().toISOString(),
      origSha256: sha256Text(beforeText),
      appliedSha256: afterText === undefined ? "" : sha256Text(afterText),
    }, null, 2) + "\n", "utf8");
    return p;
  } catch {
    return "";
  }
}
/**
 * 还原 undo 快照。守门口径（第 5 轮 M5）：
 * - 有 .applied 侧车：当前文件必须与补丁后文本逐字节相等才还原（用户没动过）；
 *   否则记 user-modified，不覆盖用户文件。
 * - 旧快照无 .applied：退回 marker 子串判据，保持向后兼容。
 * - P1：meta 标了 stale（宿主升级/文件被整体替换）或宿主版本对不上 → 不落盘，
 *   记 error:stale（带路径和原因），让上层按"回滚失败"处理而不是假成功。
 */
/** @param {Iterable<string>} files @param {string} marker @returns {string} */
export function revertFilesFromUndo(files, marker) {
  let hit = "missing";
  for (const fp of files) {
    let snapText;
    let appliedText;
    let hasApplied = false;
    let meta = null;
    try {
      const dir = undoDir();
      const p = path.join(dir, undoKeyFor(fp));
      const mp = path.join(dir, undoMetaKeyFor(fp));
      try { meta = JSON.parse(nodeFs.readFileSync(mp, "utf8")); } catch { meta = null; }
      /* 快照被判定过期：文件可能已经不在（归档走了），也要先拦住，别按 absent/missing 糊过去。 */
      if (meta && meta.stale) {
        hit = worseRevertHit(hit, `error:stale:${meta.stale} [${fp}]`);
        continue;
      }
      if (!nodeFs.existsSync(p)) {
        /* r7 H1：快照没了先看目标文件还带不带标记。带标记才是真"没回滚源"(absent)；
           没标记说明这补丁压根没打过，按 missing 处理，避免正常卸载被误判成失败。 */
        let bodyText = null;
        try { bodyText = nodeFs.readFileSync(fp, "utf8"); } catch { bodyText = null; }
        hit = worseRevertHit(hit, bodyText !== null && bodyText.includes(marker) ? "absent" : "missing");
        continue;
      }
      snapText = nodeFs.readFileSync(p, "utf8");
      const ap = path.join(dir, appliedKeyFor(fp));
      if (nodeFs.existsSync(ap)) {
        appliedText = nodeFs.readFileSync(ap, "utf8");
        hasApplied = true;
      }
    } catch {
      /* 快照读失败同理：目标还带标记就按 absent 失败；目标读不出来 fail-safe 也按 absent。 */
      let bodyText = null;
      try { bodyText = nodeFs.readFileSync(fp, "utf8"); } catch { bodyText = null; }
      hit = worseRevertHit(hit, bodyText !== null && bodyText.includes(marker) ? "absent" : "missing");
      continue;
    }
    let cur;
    try {
      cur = fs.readFileSync(fp, "utf8");
    } catch {
      hit = worseRevertHit(hit, "absent");
      continue;
    }
    /* 宿主版本闸门：快照是哪一代宿主上拍的，就只允许还原到那一代。 */
    if (meta && meta.hostVersion) {
      const curVer = hostVersionForFile(fp);
      if (curVer && curVer !== meta.hostVersion) {
        hit = worseRevertHit(hit, `error:stale:快照记录的宿主版本 ${meta.hostVersion} 与当前 ${curVer} 不一致，拒绝还原 [${fp}]`);
        continue;
      }
    }
    if (cur === snapText) {
      hit = worseRevertHit(hit, "absent");
      continue;
    }
    if (hasApplied) {
      if (cur !== appliedText) {
        // 当前文件既非原文也非补丁后文本：用户在补丁之后又改过，不覆盖。
        hit = worseRevertHit(hit, "user-modified");
        continue;
      }
    } else if (!cur.includes(marker)) {
      hit = worseRevertHit(hit, "absent");
      continue;
    }
    try {
      atomicWriteSync(fp, snapText, "utf8");
      hit = worseRevertHit(hit, "reverted");
    } catch (e) {
      hit = worseRevertHit(hit, `error:${e}`);
    }
  }
  return hit;
}
export { worseRevertHit };
