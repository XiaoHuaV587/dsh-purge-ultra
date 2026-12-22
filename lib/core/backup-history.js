/**
 * Backup index, history retention, restore, and export helpers,
 * extracted from lib/core.js.
 */
import path from "node:path";
import nodeFs from "node:fs";
import { createHash } from "node:crypto";
import { removeTreeNoFollowSync } from "../safe-remove.js";
import { atomicCopyFile } from "./fs-atomic.js";
import { isWindows } from "./host-discovery.js";
import { findDshHome, enumeratePatchAiBases } from "./host-resolve.js";
import { hostFs as fs } from "../extract-asar.js";
import { findAiBase, hostInfo, hostKeyOf, hostRecordOf, isBackupCopyAiBase, isTemporaryHostRoot, isUserProfilePatchFile, recordedAiBase, revertAll, sameFileBytes, stateDir, targetFiles, flattenTargetPaths, dropStaleUserProfilePatchBackups } from "../core.js";

const fsp = fs.promises;

function backupIndexFile() {
  const home = findDshHome() || "";
  return home ? path.join(stateDir(home), "backup-index.json") : "";
}

/* 宿主版本：形如 <install>/resources/app/dsh/node_modules/@deepseek-ai，
   版本在 <install>/resources/app/dsh/package.json。读不到就返回空串（调用方据此放行）。 */
/** @param {string|null} aiBase @returns {string} */
export function readHostVersion(aiBase) {
  if (!aiBase) return "";
  /* 前两个候选是桌面布局（resources/app/dsh/node_modules/@deepseek-ai 往上）。
     web/npm-global 布局没有这两个文件，以前恒返回 "" —— 于是 revertAll 的
     「宿主升级后拒绝用旧备份覆盖」闸门对 npm/web 宿主是死代码：
     `npm update` 后直接 --revert 会用旧 .bak 盖回新版文件，新旧混合，宿主起不来。
     补第三个候选：dsh-base/package.json（dsh-base 是 @deepseek-ai 里稳定的包，
     hostInfo 也是这么读的，web/npm 布局下必然存在）。 */
  const cands = [
    path.join(aiBase, "..", "..", "package.json"),
    path.join(aiBase, "..", "..", "..", "package.json"),
    path.join(aiBase, "dsh-base", "package.json"),
  ];
  for (const fp of cands) {
    try {
      const pkg = JSON.parse(fs.readFileSync(fp, "utf8"));
      if (pkg && typeof pkg.version === "string" && pkg.version.trim()) return pkg.version.trim();
    } catch { /* 继续试下一个 */ }
  }
  return "";
}

/* 解析形如 0.2.2-rc.5 / 0.2.3-alpha.2 / 0.2.3 的版本：核心三段 + 可选预发布(名,序号)。 */
/** @param {string} v @returns {{core:[number,number,number],pre:{name:string,num:number}|null} | null} */
/** @param {string|null|undefined} v */
function parseHostVersion(v) {
  const m = String(v || "").trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9a-zA-Z]+)(?:\.(\d+))?)?$/);
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ? { name: m[4], num: Number(m[5] || 0) } : null,
  };
}

/* 比较两个宿主版本：-1 a<b，0 相等，1 a>b，null 无法比较。
   核心三段按数值；同核心时正式版 > 预发布版；预发布按名再按序号。 */
/** @param {string|null|undefined} a @param {string|null|undefined} b @returns {-1|0|1|null} */
export function compareHostVersion(a, b) {
  const pa = parseHostVersion(a);
  const pb = parseHostVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] < pb.core[i] ? -1 : 1;
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  if (pa.pre.name !== pb.pre.name) return pa.pre.name < pb.pre.name ? -1 : 1;
  if (pa.pre.num !== pb.pre.num) return pa.pre.num < pb.pre.num ? -1 : 1;
  return 0;
}

/** @typedef {{bak?:string,sha256?:string,at?:string,size?:number,tag?:string,centralizedAt?:string,[key:string]:unknown}} BackupIndexEntry */
/** @typedef {{updatedAt:string,entries:Record<string,BackupIndexEntry>,hostVersion:string}} BackupHostRecord */
/** @typedef {{version:number,hosts:Record<string,BackupHostRecord>}} BackupIndexDocument */
/** @param {string} aiBase @returns {{aiBase:string,entries:Record<string,BackupIndexEntry>,hostVersion:string}} */
function readBackupIndex(aiBase) {
  const key = String(aiBase || "");
  const out = /** @type {{aiBase:string,entries:Record<string,BackupIndexEntry>,hostVersion:string}} */ ({ aiBase: key, entries: {}, hostVersion: "" });
  const fp = backupIndexFile();
  if (!fp) return out;
  try {
    const all = /** @type {{hosts?:Record<string,unknown>}} */ (JSON.parse(fs.readFileSync(fp, "utf8")));
    /* P2：索引键统一走 hostKeyOf（去尾分隔符 / realpath / 大小写归一）。
       以前直接拿原串当键，`revertAll(aiBase + "/")` 读到的就是空索引
       → 一个文件都没还原却报 reverted 0 / errors 0。旧键读的时候兼容。 */
    const host = hostRecordOf(all && all.hosts, key);
    if (host && host.entries && typeof host.entries === "object") out.entries = /** @type {Record<string,BackupIndexEntry>} */ (host.entries);
    if (host && typeof host.hostVersion === "string") out.hostVersion = host.hostVersion;
  } catch { /* 没有索引就是空 */ }
  return out;
}

/** @param {string} aiBase @param {Record<string,BackupIndexEntry>} entries @param {string} [hostVersion] @returns {boolean} */
function writeBackupIndex(aiBase, entries, hostVersion = "") {
  const fp = backupIndexFile();
  if (!fp) return false;
  try {
    /* 先算 kept（这一步要 statSync 每个 bak，慢），**再**读索引。
       以前是「先读 → 算 kept → 写」：两个进程同时对不同宿主做 export 时，
       后写的会拿自己几分钟前的旧快照把先写的那份整份覆盖 ——
       实测 4 轮里 3 轮出现 135~147 条索引指向已被删掉的 bak（用户点还原看到
       「没有备份可还原」，文件其实已经搬到集中目录）。
       现在把读取挪到落盘前最后一步，窗口从「整个 existsSync 循环」缩到几行。 */
    /** @type {Record<string,BackupIndexEntry>} */
    const kept = {};
    for (const [target, rec] of Object.entries(entries || {})) {
      if (rec && rec.bak && fs.existsSync(rec.bak)) kept[target] = rec;
    }
    let all = /** @type {BackupIndexDocument} */ ({ version: 1, hosts: {} });
    try { all = /** @type {BackupIndexDocument} */ (JSON.parse(fs.readFileSync(fp, "utf8"))) || all; } catch { /* first run */ }
    if (!all.hosts || typeof all.hosts !== "object") all.hosts = {};
    all.version = all.version || 1;
    /* 版本由调用方显式给出，不继承旧值：
       继承会让"回滚时盖的章"被下一次 apply 带走，之后拿旧版本比新宿主 → 永久拒绝回滚。 */
    /* 写新键之前把同宿主的旧键迁掉：留着两份的话，另一种写法的调用方读到的
       可能是那份已经过期的条目（键不同 = 两份独立索引）。 */
    const hostKey = hostKeyOf(aiBase);
    for (const k of Object.keys(all.hosts)) {
      if (k !== hostKey && hostKeyOf(k) === hostKey) delete all.hosts[k];
    }
    all.hosts[hostKey] = {
      updatedAt: new Date().toISOString(),
      entries: kept,
      hostVersion: String(hostVersion || ""),
    };
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    /* tmp 名必须唯一：以前是固定的 `backup-index.json.tmp`，两个进程同时写
       会互相覆盖后 rename，先 rename 的那个拿到别人的内容、后 rename 的 ENOENT
       被 catch 吞掉 → 索引静默丢失，用户看到「没有备份可还原」。 */
    const tmp = `${fp}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, fp);
    return true;
  } catch { return false; }
}

/* 多版本备份快照：.dshpurge.bak 只有一份，宿主升级/多次应用后原件会被换成新的。
   每次真正创建 bak 时，额外存一份到 $DSH_HOME/purge-ultra/backup-history/<批次>/，
   只保留最近 3 个批次，供手工找回旧版本（revert 仍走原来的单份 bak）。 */
const BACKUP_HISTORY_KEEP = 3;

function backupHistoryRoot() {
  return path.join(stateDir(), "backup-history");
}

/* 只给「当前能识别到的宿主」留历史快照。
   以前什么路径都写：测试/临时目录（%TEMP%\p0-*）也会进 backup-history，
   而 pruneBackupHistory 只保留最近 3 批 —— 几次测试就能把真实历史挤掉，
   用户真正需要回退时发现只剩空批次。这些越界目标 restore 时本来也会被
   outside-host 拒掉，写进来只有害处。

   判据要点：
   - 必须包含**本次 apply 的目标宿主**（extraRoot），只靠全局探测会漏掉
     `--ai-base` 指定的宿主（enumeratePatchAiBases discover=false 不含）和
     fingerprint 没写过的机器；
   - 每个 @deepseek-ai 根都补 install root（往上 4 层），否则 desktop-shell 的
     `resources\app\lib\main.js`（宿主起不来的那个关键文件）永远进不了历史，
     与 restoreFromHistory 里专门写了 officialMain 分支自相矛盾；
   - 补 DSH_HOME 本身，覆盖 `.agent-presets\...` 用户预设；
   - 性能：roots 可以预计算（precomputed），apply 每文件调一次 enumerate 会
     拖 14-50s（实测每文件 250-870ms）。 */
/** @param {string|null} [extraRoot] @returns {string[]} */
/** @param {string|null|undefined} [extraRoot] @returns {string[]} */
function knownHostRoots(extraRoot) {
  /** @type {string[]} */
  const roots = [];
  /* E-03：临时 fixture 根不进可信宿主集合，临时目标不会被 isUnderKnownHost 放行。
     注意：临时过滤只作用于「宿主安装根线索」（extraRoot / 记录的 aiBase / 已打补丁宿主）；
     DSH_HOME 是当前进程自己的数据根，其 profiles/preset 等宿主树内目标必须始终可信
     （A10：历史备份恢复要接受 home 树内的非 aiBase 目标），不能因 home 落在 Temp 下
     就被误判成体外。 */
  /** @param {string|null|undefined} r */
  const pushHostRoot = (r) => {
    if (r && !isTemporaryHostRoot(r) && !roots.includes(r)) roots.push(r);
  };
  pushHostRoot(extraRoot);
  try { pushHostRoot(recordedAiBase()); } catch { /* ignore */ }
  try { for (const r of enumeratePatchAiBases()) pushHostRoot(r); } catch { /* ignore */ }
  try {
    const home = findDshHome();
    if (home && !roots.includes(home)) roots.push(home);
  } catch { /* ignore */ }
  /* 每个 @deepseek-ai 根补 install root */
  /** @type {string[]} */
  const extra = [];
  for (const r of roots) {
    const n = String(r || "").replace(/\\/g, "/");
    if (/\/node_modules\/@deepseek-ai$/i.test(n)) {
      extra.push(n.replace(/\/node_modules\/@deepseek-ai$/i, ""));
      /* aiBase = <install>/resources/app/dsh/node_modules/@deepseek-ai：
         剥掉 node_modules/@deepseek-ai 只到 <install>/resources/app/dsh，
         main.js 在 <install>/resources/app/lib/ 下，仍不在任何 root 内。
         补 resources/app 一级（往上 3 段），main.js 的备份/还原才有归属。 */
      extra.push(path.resolve(r, "..", "..", ".."));
    }
  }
  roots.push(...extra);
  return roots;
}

/* 第 6 轮 A10：restoreFromHistory 以前只认 aiBase 前缀，profile / .agent-presets
   这类"宿主树内、但不在 aiBase 之下"的目标一律 rejected:outside-host，
   而 backupAll 明明为它们建过 bak。统一改用宿主树判定（导出供回归用）。 */
/** @param {string} fp @param {string|null} [extraRoot] @param {string[]} [precomputed] @returns {boolean} */
export function isUnderKnownHost(fp, extraRoot, precomputed) {
  /* 只在大小写不敏感的文件系统上折叠大小写。以前无条件 toLowerCase：
     Linux（大小写敏感）上 `/x/host/a.js` 会被判成在 `/x/Host` 之下，
     宿主边界守卫变成假阳性 —— 备份/还原就会跨到另一个目录去。 */
  const fold = isWindows || process.platform === "darwin";
  /** @param {string} v @returns {string} */
  const slash = (v) => String(v || "").replace(/\\/g, "/");
  /** @param {string} v @returns {string} */
  const normRoot = (v) => {
    const t = slash(v).replace(/\/+$/, "");
    return fold ? t.toLowerCase() : t;
  };
  /** @param {string} v @returns {string} */
  const realRoot = (v) => {
    try { return normRoot(nodeFs.realpathSync(v)); } catch { return normRoot(v); }
  };
  try {
    const raw = slash(fp);
    const n = fold ? raw.toLowerCase() : raw;
    if (!n) return false;
    const nReal = (() => {
      try { const rp = slash(nodeFs.realpathSync(fp)); return fold ? rp.toLowerCase() : rp; } catch { return n; }
    })();
    const roots = Array.isArray(precomputed) ? precomputed : knownHostRoots(extraRoot);
    for (const r of roots) {
      if (!r) continue;
      /* 备份副本不是宿主：探测结果里会混进 dsh-backup\asar-extract。 */
      try { if (isBackupCopyAiBase(r)) continue; } catch { /* ignore */ }
      const rn = normRoot(r);
      const rr = realRoot(r);
      if (rn && (n.startsWith(rn + "/") || nReal.startsWith(rn + "/"))) return true;
      if (rr && rr !== rn && nReal.startsWith(rr + "/")) return true;
    }
    return false;
  } catch { return false; }
}

/** @param {string} fp @param {string} bak @param {string} batch @param {string|null} extraRoot @param {string[]} [precomputed] */
/** @param {string} fp @param {string} bak @param {string} batch @param {string|null|undefined} extraRoot @param {string[]} [precomputed] */
function snapshotBakHistorySync(fp, bak, batch, extraRoot, precomputed) {
  try {
    const root = backupHistoryRoot();
    /* 先过滤再建目录：以前先 mkdir 再 return，被过滤掉的宿主仍留下空批次，
       而 prune 只数目录个数 → 空批次照样挤掉真实历史。 */
    if (!isUnderKnownHost(fp, extraRoot, precomputed)) {
      /* 不写日志：core.js 没有 appendLog（那是 startup-guard 的私有函数），
         硬写会 ReferenceError 被下面 catch 吞掉。过滤决策本身照常生效。 */
      return;
    }
    const dir = path.join(root, batch);
    nodeFs.mkdirSync(dir, { recursive: true });
    const digest = createHash("sha1").update(path.normalize(fp)).digest("hex").slice(0, 16);
    const name = `${digest}.bak`;
    nodeFs.copyFileSync(bak, path.join(dir, name));
    const indexPath = path.join(dir, "index.json");
    /** @type {Record<string,{file:string,at:string,size:number}>} */
    let index = {};
    try { index = JSON.parse(nodeFs.readFileSync(indexPath, "utf8")) || {}; } catch { index = {}; }
    index[fp] = { file: name, at: new Date().toISOString(), size: nodeFs.statSync(bak).size };
    nodeFs.writeFileSync(indexPath, JSON.stringify(index, null, 2) + "\n", "utf8");
    pruneBackupHistory(root);
  } catch { /* 历史快照失败不能挡住主备份 */ }
}

/** @param {string} fp @param {string} bak @param {string} batch @param {string|null} extraRoot @param {string[]} [precomputed] */
/** @param {string} fp @param {string} bak @param {string} batch @param {string|null|undefined} extraRoot @param {string[]} [precomputed] */
async function snapshotBakHistory(fp, bak, batch, extraRoot, precomputed) {
  try {
    snapshotBakHistorySync(fp, bak, batch, extraRoot, precomputed);
  } catch { /* 同上 */ }
}

/* 只保留最近 N 个**非空**批次：空目录（所有文件都被过滤掉的批次）不该占名额。 */
/** @param {string} root */
function pruneBackupHistory(root) {
  try {
    const dirs = nodeFs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .filter((n) => {
        try { return nodeFs.existsSync(path.join(root, n, "index.json")); } catch { return false; }
      });
    while (dirs.length > BACKUP_HISTORY_KEEP) {
      const old = dirs.shift();
      try { removeTreeNoFollowSync(path.join(root, /** @type {string} */ (old)), { fs: nodeFs }); } catch { /* 下次再清 */ }
    }
  } catch { /* 没有历史目录 */ }
}

/**
 * 列出所有历史批次（最新在前）。
 * 以前这些目录只写不读，用户想回旧版只能自己翻文件夹找 hash 名。
 */
export function listBackupHistory() {
  const root = backupHistoryRoot();
  let names = [];
  try {
    names = nodeFs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return { root, batches: [], reason: "no-history" };
  }
  /* 按目录名里的 ISO 时间戳排，别用纯字典序。 */
  names.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  const batches = [];
  for (const name of names) {
    const dir = path.join(root, name);
    let index = {};
    try {
      index = JSON.parse(nodeFs.readFileSync(path.join(dir, "index.json"), "utf8")) || {};
    } catch {
      continue;
    }
    const files = Object.entries(index).map(([target, rec]) => ({
      target,
      file: String((rec && rec.file) || ""),
      at: String((rec && rec.at) || ""),
      size: Number((rec && rec.size) || 0),
      exists: Boolean(rec && rec.file && nodeFs.existsSync(path.join(dir, String(rec.file)))),
    }));
    if (files.length === 0) continue;
    batches.push({ batch: name, dir, files });
  }
  return { root, batches, reason: batches.length ? "ok" : "no-history" };
}

/**
 * 从某个历史批次还原文件。
 * batch 不传就用最新一批。覆盖前会先把当前文件另存到 restore-prerestore/<ts>/，
 * 还原只写「宿主目录内的.js/.yml/.mjs」这类可回滚的文本文件，
 * 其他位置一律拒绝（历史索引里的路径是当时写下的，不能无条件信任）。
 */
export async function restoreFromHistory(batch = "") {
  const list = listBackupHistory();
  if (list.reason !== "ok") return { restored: [], rejected: [], reason: list.reason };
  const pick = batch
    ? list.batches.find((b) => b.batch === batch)
    : list.batches[0];
  if (!pick) return { restored: [], rejected: [], reason: "no-such-batch", batches: list.batches.map((b) => b.batch) };

  const stamp = new Date().toISOString().replace(/[:.]/g, "-") + "-" + process.pid.toString(36);
  let preDir = "";
  /* 延迟到真的要覆盖时才建目录：全部被拒时不该在状态目录里留空文件夹。 */
  const ensurePreDir = () => {
    if (preDir) return preDir;
    try {
      const d = path.join(stateDir(), "restore-prerestore", stamp);
      nodeFs.mkdirSync(d, { recursive: true });
      preDir = d;
    } catch {
      preDir = "";
    }
    return preDir;
  };

  const restored = [];
  const rejected = [];
  let preSeq = 0;
  for (const f of pick.files) {
    if (!f.exists) {
      rejected.push(`${f.target}:missing-in-batch`);
      continue;
    }
    /* 只允许还原到宿主目录里：索引是历史写的，不能拿来当任意写入的跳板。
       两条都要校验：来源文件必须真在批次目录内（防 f.file 写 ../ 遍历读），
       目标路径必须先 resolve 再比前缀（裸字符串比较会被 .. 绕过）。 */
    const aiBase = findAiBase();
    const tgt = path.resolve(String(f.target));
    const tgtNorm = tgt.replace(/\\/g, "/").toLowerCase();
    const baseResolved = aiBase ? path.resolve(String(aiBase)) : "";
    const baseNorm = baseResolved ? baseResolved.replace(/\\/g, "/").toLowerCase() : "";
    const inHost = isUnderKnownHost(tgt, aiBase);
    /* main.js 只在「宿主安装根」下认：以前是纯后缀正则，任意目录的
       resources/app/lib/main.js 都能通过，等于往别的应用里写启动代码。 */
    const officialMain = (() => {
      if (!/\/resources\/app\/lib\/main\.js$/.test(tgtNorm)) return false;
      /* tgt = <install>/resources/app/lib/main.js → app 目录是 <install>/resources/app，
         package.json 在 app 目录下，dirname 只需 2 次（3 次会跑到 resources/）。 */
      const appDir = path.dirname(path.dirname(tgt));
      return nodeFs.existsSync(path.join(appDir, "package.json")) && baseNorm && tgtNorm.startsWith(baseNorm.split("/resources/")[0] + "/");
    })();
    if (!inHost && !officialMain) {
      rejected.push(`${path.basename(f.target)}:outside-host`);
      continue;
    }
    if (!/\.(js|mjs|cjs|yml|yaml|json|txt|md)$/i.test(f.target)) {
      rejected.push(`${path.basename(f.target)}:not-a-text-target`);
      continue;
    }
    /* 来源文件名必须是纯文件名，且解析后仍落在批次目录里。 */
    const srcName = path.basename(String(f.file || ""));
    if (!srcName || srcName !== String(f.file || "") || srcName === "." || srcName === "..") {
      rejected.push(`${path.basename(f.target)}:bad-source-name`);
      continue;
    }
    const srcPath = path.resolve(path.join(pick.dir, srcName));
    const batchReal = (() => { try { return nodeFs.realpathSync(pick.dir); } catch { return path.resolve(pick.dir); } })();
    const srcReal = (() => { try { return nodeFs.realpathSync(srcPath); } catch { return srcPath; } })();
    const batchNorm = batchReal.replace(/\\/g, "/").toLowerCase();
    if (!srcReal.replace(/\\/g, "/").toLowerCase().startsWith(batchNorm + "/")) {
      rejected.push(`${path.basename(f.target)}:source-outside-batch`);
      continue;
    }
    try {
      if (nodeFs.existsSync(tgt)) {
        const pd = ensurePreDir();
        /* 还原前快照不能只用 basename + 毫秒：同一批次里同名目标（不同目录的 AGENTS.md）
           会在同一毫秒撞名，后写的覆盖先写的，撤销快照静默丢失。加序号 + 短随机。 */
        if (pd) {
          preSeq += 1;
          const suffix = `${Date.now().toString(36)}.${preSeq}.${Math.random().toString(36).slice(2, 6)}`;
          nodeFs.copyFileSync(tgt, path.join(pd, `${path.basename(tgt)}.${suffix}`));
        }
      }
      nodeFs.copyFileSync(srcReal, tgt);
      restored.push(f.target);
    } catch (e) {
      rejected.push(`${path.basename(f.target)}:${String((e && /** @type {{message?: string}} */ (e).message) || e).slice(0, 60)}`);
    }
  }
  return {
    restored,
    rejected,
    batch: pick.batch,
    preRestore: preDir,
    reason: restored.length === 0 ? "nothing-restored" : (rejected.length ? "partial" : "ok"),
  };
}

/** @param {string} aiBase */
export async function backupAll(aiBase) {
  /** @type {Record<string,BackupIndexEntry>} */
  const indexEntries = { ...readBackupIndex(aiBase).entries };
  const historyBatch = new Date().toISOString().replace(/[:.]/g, "-");
  const files = targetFiles(aiBase);
  /** @type {string[]} */
  const made = [];
  /** @type {Array<[string,string]>} */
  const errors = [];
  /** @type {string[]} */
  const skippedUser = [];
  /* roots 只算一次：isUnderKnownHost 每文件都调 enumeratePatchAiBases 的话，
     57 个文件 × 250-870ms = 一次 apply 拖 14-50s。 */
  const knownRoots = knownHostRoots(aiBase);
  for (const fp of flattenTargetPaths(files)) {
    if (!fs.existsSync(fp)) continue;
    // 用户 patch 层永不建 bak（#43）。
    if (isUserProfilePatchFile(fp)) {
      skippedUser.push(fp);
      continue;
    }
    const bak = fp + ".dshpurge.bak";
    // M36:race-free。existsSync+copyFile 之间可能被覆盖。
    // 先用 wx 独占创建占位,成功就正式写入内容;EEXIST 代表 bak 已经存在,无需重建。
    /** @type {number} */
    let placeholderFd;
    try {
      placeholderFd = fs.openSync(bak, "wx");
    } catch (e) {
      if (e && /** @type {{code?: string}} */ (e).code === "EEXIST") {
        /* 已有 bak 要看大小：0 字节是上次被打断留下的占位，不是原件。
           以前一律当作"已备份"，于是补丁照打、回滚时才发现没有源（R-01R/R-06R）。 */
        let bakSize = 0;
        try { bakSize = fs.statSync(bak).size; } catch { bakSize = 0; }
        if (bakSize === 0) {
          errors.push([fp, "备份是空文件（0 字节），无法保证可回滚；确认宿主文件仍未被改动后删掉该 .bak 再重试"]);
          continue;
        }
        /* 已有 bak：索引里若没记，补记一条（旧安装升级上来的情况）。 */
        indexEntries[fp] = indexEntries[fp] || { bak, at: new Date().toISOString() };
        continue;
      }
      errors.push([fp, String(e)]);
      continue;
    }
    // P1-5：占位 fd 直接走 node:fs 关闭，避免 hostFs 历史版本无 closeSync 抛错被吞、fd 永久泄漏。
    try { nodeFs.closeSync(placeholderFd); } catch { /* ignore */ }
    try {
      await atomicCopyFile(fp, bak);
      made.push(bak);
      await snapshotBakHistory(fp, bak, historyBatch, aiBase, knownRoots);
    } catch (e) {
      // 有些 Windows 环境（杀软 / 句柄占用）拒绝 rename 到 bak，atomicCopyFile 必挂；
      // 这时退回直接覆盖写占位文件，别让 revert 彻底没有源可还原。
      let recovered = false;
      try {
        await fsp.copyFile(fp, bak);
        recovered = true;
        made.push(bak);
        await snapshotBakHistory(fp, bak, historyBatch, aiBase, knownRoots);
      } catch { /* 仍然失败，走下面的清理 */ }
      if (!recovered) {
        // atomicCopyFile 失败时清掉占位,避免下次误判已有有效 bak。
        try { fs.unlinkSync(bak); } catch { /* ignore */ }
        errors.push([fp, String(e)]);
      }
    }
  }
  for (const bak of made) {
    const target = bak.replace(/\.dshpurge\.bak$/, "");
    indexEntries[target] = { bak, at: new Date().toISOString() };
  }
  /* 建备份时就记下宿主版本：revertAll 靠它判断"这份备份是不是当前宿主的"。
     E-03：临时 fixture 宿主不写全局备份索引（索引缺失时 revertAll 退回兄弟 .bak，
     测试断言的 .bak 仍在 fixture 旁，行为不受影响）。 */
  const indexWritten = isTemporaryHostRoot(aiBase)
    ? false
    : writeBackupIndex(aiBase, indexEntries, readHostVersion(aiBase));
  const dropped = await dropStaleUserProfilePatchBackups();
  return { made, errors, skippedUser, dropped, indexWritten };
}

/**
 * 把散落在宿主树里的 .bak 搬到集中目录，并更新索引；revertAll 之后从集中目录还原。
 * 文件名用「相对 aiBase 的路径」压平，避免目录层级。
 */
/** @param {string} aiBase @param {{tag?:string}} [options] */
export async function exportHostBackups(aiBase, options = {}) {
  const ai = String(aiBase || "");
  const home = findDshHome() || "";
  if (!ai || !home || !fs.existsSync(ai)) return { ok: false, moved: 0, error: "aiBase 不存在" };
  let tag = String(options.tag || "");
  if (!tag) {
    try { tag = String(hostInfo(ai).version || "") || ""; } catch { tag = ""; }
    if (!tag) tag = path.basename(path.dirname(ai)) || "host";
  }
  const destRoot = path.join(stateDir(home), "backups", tag.replace(/[\\/:*?"<>|]+/g, "_"));
  /* 同版本的两套 DSH 宿主会有相同的相对文件路径；仅按版本和相对路径命名会让后导出的 .bak
     覆盖前一套宿主的副本，而前一份原件随后也会删除。加入归一化宿主键哈希做隔离。 */
  const hostTag = createHash("sha256").update(hostKeyOf(ai)).digest("hex").slice(0, 16);
  /** @type {Record<string,BackupIndexEntry>} */
  const entries = { ...readBackupIndex(ai).entries };
  /** @type {Array<{target:string,src:string,dst:string}>} */
  const moved = [];
  /** @type {Array<[string,string]>} */
  const errors = [];
  for (const [target, rec] of Object.entries(entries)) {
    const src = rec && rec.bak;
    if (!src || !fs.existsSync(src)) { delete entries[target]; continue; }
    if (path.normalize(src).startsWith(path.normalize(destRoot))) continue;
    const installRoot = path.resolve(ai, "..", "..", "..");
    let rel = path.relative(ai, target);
    if (!rel || rel.startsWith("..")) rel = path.relative(installRoot, target);
    if (!rel || rel.startsWith("..")) rel = path.basename(target);
    /* 扁平名加 rel 哈希：`a/b` 与 `a__b` 会扁平成同一个 `a__b.bak`，
       第二个目标 copyFile 覆盖第一个的副本、随后 unlink 删掉原件，
       第一个目标的备份被静默替换。哈希后缀保证一一对应。 */
    const flat = rel.replace(/[\\/]+/g, "__");
    const tag = createHash("sha1").update(rel).digest("hex").slice(0, 8);
    const dst = path.join(destRoot, `${hostTag}.${flat}.${tag}.bak`);
    try {
      fs.mkdirSync(destRoot, { recursive: true });
      await fsp.copyFile(src, dst);
      if (!(await sameFileBytes(src, dst))) throw new Error("复制后字节不一致");
      entries[target] = { ...rec, bak: dst, centralizedAt: new Date().toISOString() };
      /* 先记录候选移动。原 .bak 必须等索引提交成功后再删：否则索引写失败会让
         目标仍指向已删除的旧路径，而新副本又没有索引，回滚能力就丢了。 */
      moved.push({ target, src, dst });
    } catch (e) {
      errors.push([target, String(e)]);
    }
  }
  const indexWritten = writeBackupIndex(ai, entries, readHostVersion(ai));
  if (!indexWritten) {
    errors.push([backupIndexFile(), "备份索引写入失败；原始 .bak 已保留，集中副本未登记"]);
    for (const item of moved) {
      try { await fsp.unlink(item.dst); } catch (e) {
        if (!e || /** @type {{code?: string,message?:string}} */ (e).code !== "ENOENT") errors.push([item.dst, `清理未登记的集中副本失败：${String(e && /** @type {{code?: string,message?:string}} */ (e).message || e)}`]);
      }
    }
    return { ok: false, moved: 0, dir: destRoot, indexWritten: false, errors };
  }
  let movedCount = 0;
  for (const item of moved) {
    try {
      await fsp.unlink(item.src);
      movedCount += 1;
    } catch (e) {
      /* 索引已指向经过校验的副本。删不掉旧文件只会多留一份安全备份。 */
      if (!e || /** @type {{code?: string,message?:string}} */ (e).code !== "ENOENT") errors.push([item.target, `集中备份已登记，但旧 .bak 清理失败：${String(e && /** @type {{code?: string,message?:string}} */ (e).message || e)}`]);
    }
  }
  return { ok: errors.length === 0, moved: movedCount, dir: destRoot, indexWritten: true, errors };
}

export { readBackupIndex as readHostBackupIndex, backupIndexFile as hostBackupIndexFile, backupIndexFile, readBackupIndex, writeBackupIndex, snapshotBakHistorySync };
