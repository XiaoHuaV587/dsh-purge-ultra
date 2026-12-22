/**
 * Full revertAll orchestration and byte comparison helpers,
 * extracted from lib/core.js.
 */
import { hostFs as fs } from "../extract-asar.js";
import { createHash } from "node:crypto";
import { atomicCopyFile } from "./fs-atomic.js";
import { acquireApplyLock } from "./apply-runtime.js";
import { readBackupIndex, readHostVersion, backupIndexFile, writeBackupIndex } from "./backup-history.js";
import { normFilePathKey, restoreMissingOriginalsFromBak, appliedHashFor } from "./patch-state.js";
import { dropStaleUserProfilePatchBackups, flattenTargetPaths, isBackupContaminated, isUserProfilePatchFile, isWatchedClientBundle, readAppliedHashesFor, targetFiles, readAppliedChangeSet } from "../core.js";

const fsp = fs.promises;

/** @typedef {{_lockHeld?: boolean, skipShims?: boolean, hooksDeny?: {settings?: ReturnType<typeof import("../core.js").getHooksDenySettings>, selectPatches?: typeof import("../hooks-deny.js").selectPatches}, onlyAiBase?: string, discover?: boolean, forApply?: boolean, skipGlobalFlash?: boolean, scoped?: boolean, [key: string]: unknown}} MultiHostOptions */
/** @typedef {{bak?:string,sha256?:string,at?:string,size?:number,tag?:string,centralizedAt?:string,[key:string]:unknown}} BackupIndexEntry */


/**
 * @param {string} left
 * @param {string} right
 * @returns {Promise<boolean>}
 */
async function sameFileBytesCore(left, right) {
  try {
    const [a, b] = await Promise.all([fsp.readFile(left), fsp.readFile(right)]);
    return a.equals(b);
  } catch {
    return false;
  }
}

/** @param {string} aiBase @param {MultiHostOptions} [options] */
/** @param {string} aiBase @param {MultiHostOptions} [options] */
export async function revertAll(aiBase, options = {}) {
  /* 回滚也是破坏性写入，必须和 apply 抢同一把锁（见 acquireApplyLock）。
     revertAllHosts 已在循环外持锁，用 _lockHeld 透传，避免每台宿主持放一次。 */
  if (options._lockHeld) return revertAllUnlocked(aiBase, options);
  const release = acquireApplyLock();
  try {
    return await revertAllUnlocked(aiBase, options);
  } finally {
    release();
  }
}

/** @param {string} aiBase @param {MultiHostOptions} [options] */
async function revertAllUnlocked(aiBase, options = {}) {
  const idx = readBackupIndex(aiBase);
  const indexEntries = { ...idx.entries };
  /* 索引键与实际目标文件两边都归一后再比：同一个宿主用 `aiBase + "/"`、符号链接路径
     调进来时键对不上，于是"索引里明明有备份"，循环里却一个都找不到 → reverted 0 /
     skipped 2 / errors 0，文件没还原还报成功（P2）。 */
  const indexByNorm = new Map();
  for (const [target, rec] of Object.entries(indexEntries)) {
    indexByNorm.set(normFilePathKey(target), { key: target, rec });
  }
  const seenTargets = new Set();
  /* 备份记录的是打补丁那一刻的宿主版本。宿主自升级后，磁盘上的文件已经是新版，
     此时把旧版备份盖回去 = 新旧代码混合，宿主可能起不来（见本文件 6342 行注释）。
     两边都有版本且不同 → 整批拒绝，提示先重新「应用」（应用会刷新陈旧备份）。
     任一侧读不到版本（源码部署 / 老索引）→ 放行，保持原行为。 */
  {
    const nowVer = readHostVersion(aiBase);
    const bakVer = String(idx.hostVersion || "");
    if (nowVer && bakVer && nowVer !== bakVer) {
      return {
        reverted: [],
        skipped: [],
        preservedUser: [],
        dropped: [],
        errors: [[aiBase, "宿主版本已从 " + bakVer + " 变为 " + nowVer + "，现有备份属于旧版本，拒绝回滚；请先重新「应用」补丁再回滚"]],
        hostVersionMismatch: { backup: bakVer, current: nowVer },
      };
    }
  }
  /* 版本校验通过（或两侧都没版本信息）后才做自愈：
     否则"拒绝回滚"的路径上已经把旧版备份拷回去了。 */
  restoreMissingOriginalsFromBak(aiBase);
  const files = targetFiles(aiBase);
  const appliedHashes = readAppliedHashesFor(aiBase);
  /* 上一次 apply 真正改写过的文件集合：bak == 当前文件时，只有在这个集合里的文件
     才可能是"备份被补丁内容覆盖"（正常文件本来就不会被动过）。 */
  const appliedChanged = readAppliedChangeSet(aiBase);
  const reverted = [];
  const skipped = [];
  const preservedUser = [];
  const errors = [];
  const preserveClientBundles = options.preserveClientBundles === true;
  /* 索引里有备份、却一个都没还原：这是路径/键层出问题（宿主键没归一、宿主被移动），
     不是"本来就没备份可还原"。以前这里静默返回 errors:[]，用户看到 0 还原还以为已经干净了。
     必须在循环**之前**统计：循环里 bak==目标文件的条目会被当成垃圾删掉，
     事后再看 existsSync 就什么都数不到了。要连"条目挂在别的宿主键下面"也算进来
     —— 那正是键没归一导致的典型症状。 */
  const indexOrphans = (() => {
    let n = 0;
    const rootKey = normFilePathKey(aiBase);
    const usedKeys = new Set(indexByNorm.keys());
    const expected = new Set(flattenTargetPaths(files).map(normFilePathKey));
    /** @param {string} target @param {BackupIndexEntry | null | undefined} rec @param {boolean} fromThisKey */
    const consider = (target, rec, fromThisKey) => {
      if (!rec || !rec.bak || !fs.existsSync(rec.bak)) return;
      const t = normFilePathKey(target);
      if (!t) return;
      if (fromThisKey) {
        if (!expected.has(t)) n += 1;
        return;
      }
      /* 挂在别的宿主键下面的条目：同一条目换个键写法不算孤儿。 */
      if (usedKeys.has(t)) return;
      if (rootKey && t.startsWith(rootKey + "/")) n += 1;
    };
    for (const [target, rec] of Object.entries(indexEntries)) consider(target, rec, true);
    try {
      const raw = /** @type {{hosts?:Record<string,{entries?:Record<string,BackupIndexEntry>}|null>}} */ (JSON.parse(fs.readFileSync(backupIndexFile(), "utf8")));
      for (const host of Object.values(raw && raw.hosts ? raw.hosts : {})) {
        if (!host || !host.entries || typeof host.entries !== "object") continue;
        for (const [target, rec] of Object.entries(host.entries)) consider(target, rec, false);
      }
    } catch { /* 索引读不出来就算了 */ }
    return n;
  })();
  for (const fp of flattenTargetPaths(files)) {
    seenTargets.add(normFilePathKey(fp));
    /* 索引里有（可能已搬到集中目录）就用它，否则退回兄弟 .bak。
       键先归一，免得"同一个文件两种写法"把索引条目跳过。 */
    const idxHit = indexByNorm.get(normFilePathKey(fp));
    const indexed = idxHit && idxHit.rec && idxHit.rec.bak;
    const bak = indexed && fs.existsSync(indexed) ? indexed : fp + ".dshpurge.bak";
    // 启动自愈不能把前端 client.js 盖回去：copyFile 即使字节相同也会改 mtime（#63）。
    if (preserveClientBundles && isWatchedClientBundle(fp)) {
      skipped.push(fp);
      continue;
    }
    // 用户 patch 层：有 bak 也只丢掉 bak，绝不 copy 回去（#43）。
    if (isUserProfilePatchFile(fp)) {
      if (fs.existsSync(bak)) {
        try {
          await fsp.unlink(bak);
          preservedUser.push(fp);
        } catch (e) {
          errors.push([fp, String(e)]);
        }
      }
      continue;
    }
    if (fs.existsSync(bak)) {
      /* r7fix8：应用之后用户又改过这个文件 → 不回滚、不覆盖，留给人处理。 */
      /* 键可能是旧写法/另一种路径拼法（符号链接、大小写、尾斜杠）。裸 use 键会
         静默命中不了 → 这道保护失效 → .bak 把用户编辑盖掉还报 reverted。 */
      const recorded = appliedHashFor(appliedHashes, fp);
      if (recorded && fs.existsSync(fp)) {
        let cur = "";
        try { cur = createHash("sha256").update(fs.readFileSync(fp)).digest("hex"); } catch { cur = ""; }
        if (cur && cur !== recorded) { preservedUser.push(fp); continue; }
      }
      try {
        /* 空备份不能当"原文"用：backupAll 会先写占位文件，中途被打断就留下 0 字节 .bak，
           回滚时把它盖回去等于把宿主文件清空，而且还报成功。 */
        let bakSize = 0;
        try { bakSize = fs.statSync(bak).size; } catch { bakSize = 0; }
        if (bakSize === 0) {
          errors.push([fp, "备份是空文件（0 字节），拒绝回滚以免清空宿主；请从备份索引或原始安装包恢复"]);
          skipped.push(fp);
          continue;
        }
        if (fs.existsSync(fp) && await sameFileBytesCore(fp, bak)) {
          /* 目标已经等于备份内容 = 这个文件本来就没被打过补丁。
             .bak 这时候是垃圾：留着会让 has_backup 永远为真、也会在宿主树里
             堆出孤儿 .bak（实测一次回滚留 9 个）。既然确认无需还原，就顺手清掉。
             P0 例外：备份里带着补丁标记 = 它是在"已打过补丁"之后建的，备份已被补丁
             内容覆盖（旧版第二次 apply 会把补丁后内容写回唯一 .bak）。这时 bak 不是原件，
             删了就永远拿不回来 —— 不删、记 error，别按 skipped 假装无事。
             判据：applied-hashes 记过"这个文件被 apply 改过"，或 bak 里带着补丁标记
             （isBackupContaminated，与面板的"备份已污染"同一口径）。 */
          const polluted = appliedChanged.has(normFilePathKey(fp)) || isBackupContaminated(bak);
          if (polluted) {
            errors.push([fp, "备份已被补丁内容覆盖，缺少原始副本（.bak 与当前文件内容相同，且该文件在 apply 时被改写过）；已保留该备份，请从备份历史或原始安装包恢复"]);
            continue;
          }
          try { await fsp.unlink(bak); } catch { /* 被占用就留给下次 */ }
          skipped.push(fp);
          continue;
        }
        /* P2：回滚也用原子写。copyFile 中途失败/断电会留下"半截文件"，
           宿主读到残缺 JS 就起不来，而且 size>0 让下次自愈也判不出来。 */
        await atomicCopyFile(bak, fp);
        await fsp.unlink(bak);
        reverted.push(fp);
      } catch (e) {
        errors.push([fp, String(e)]);
      }
      continue;
    }
    // 没有 bak 时绝不删除目标。源码部署的构建产物缺备份时，删了无法自愈（#41）。
    if (fs.existsSync(fp)) skipped.push(fp);
  }
  for (const fp of reverted.concat(preservedUser)) {
    const hit = indexByNorm.get(normFilePathKey(fp));
    delete indexEntries[hit ? hit.key : fp];
  }
  if (reverted.length === 0 && indexOrphans > 0) {
    errors.push([aiBase, `备份索引里有 ${indexOrphans} 份备份，但没有一份对得上当前宿主的目标文件（索引键与目标不匹配或宿主已移动），一个文件都没还原`]);
  }
  /* 回滚完成：条目已删，版本也随之清空。
     不写当前版本——否则下一次 apply 会继承这个章，造成"永久版本不一致"。 */
  writeBackupIndex(aiBase, indexEntries, "");
  const dropped = await dropStaleUserProfilePatchBackups();
  return { reverted, skipped, preservedUser, dropped, errors };
}
export { sameFileBytesCore };
