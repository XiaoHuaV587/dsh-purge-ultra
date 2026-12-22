/**
 * Patch retirement/audit helpers, host install info, and backup statistics/pruning,
 * extracted from lib/core.js.
 */
import path from "node:path";
import { createHash } from "node:crypto";
import { hostFs as fs } from "../extract-asar.js";
import { asLf, matchesPattern } from "../anchor-text.js";
import { detectSurface } from "../surface.js";
import { isDir } from "./host-discovery.js";
import { findAiBase, findDshHome } from "./host-resolve.js";
import { ALL_PATCHES, stateDir } from "../core.js";
import { OPTIONAL_PKG_PATCH_IDS } from "../patch-retired-data.js";
import { compareHostVersion, readHostVersion, readBackupIndex } from "./backup-history.js";
import { targetFiles } from "./target-files.js";
import { pathsOf } from "./target-paths.js";
import { patchStatus } from "./apply-status.js";
import { fileKeysOf, patchAppliesHere, patchReplacements } from "./patch-match.js";

/** @typedef {{id?:string|number,file?:string|string[],markers?:string[],forbid?:string[],markersAny?:boolean,marker?:string,replace?:string,replacements?:Array<{pattern:string|RegExp,replace?:string,alternatives?:string[]}>,patterns?:Array<string|RegExp>,skipIfMarked?:boolean,optional?:boolean,strictFiles?:boolean,softSettle?:boolean,surfaces?:string[],layer?:string,name?:string,patch_id?:string|number,retiredIn?:string,mainAnchor?:string}} PatchShape */
/** @typedef {{aiBase:string|null,appDir:string|null,installDir:string|null,version:string|null,buildCommit:string|null,dshBaseVersion:string|null,mainJs:string|null,mainJsPatched:boolean,asarPath:string|null,asarSealed:boolean,profileRoot:string|null}} HostInfo */
/** @typedef {{id:string,patch_id?:number,name:string,layer:string,applies:boolean,retiredIn:string|null,files:string[],replacements:number,matchedIndex:number,matchedPath:string|null,status:string|null,applied:boolean,retired?:boolean}} AuditPatchRow */
/** @typedef {{status:string,patch_id?:number,id?:number,name?:string,degraded?:boolean,anchor?:string,reason?:string,path?:string|string[],applied?:number,already?:number,missing?:number}} ApplyReportRow */


/** @param {PatchShape|null} p @returns {boolean} */
export function patchOptionalPkg(p) {
  return !!p && OPTIONAL_PKG_PATCH_IDS.has(String(p.patch_id ?? p.id));
}

/* 仅表示补丁是否"声明"了 retiredIn，不代表当前宿主已到该版本。 */
/** @param {PatchShape|null} patch @returns {boolean} */
export function patchRetired(patch) {
  return Boolean(patch && patch.retiredIn);
}

/* 真正的退役判定：当前宿主版本达到/超过 retiredIn 才算上游已移除。
   版本读不到或无法比较时返回 false（不静默判退役），让锚点漂移按 missing/pattern-miss 暴露。 */
/** @param {PatchShape|null} patch @param {string|null} hostVersion @returns {boolean} */
export function patchRetiredAt(patch, hostVersion) {
  if (!patch || !patch.retiredIn) return false;
  const cmp = compareHostVersion(hostVersion, patch.retiredIn);
  if (cmp === null) return false;
  return cmp >= 0;
}

/**
 * 宿主安装信息：版本、构建提交、解包布局、asar 是否密封。
 * @param aiBase - `<install>/resources/app/dsh/node_modules/@deepseek-ai`
 */
/** @param {string|null} [aiBase] @returns {HostInfo} */
export function hostInfo(aiBase = null) {
  /** @type {HostInfo} */
  const out = {
    aiBase: aiBase || null,
    appDir: null,
    installDir: null,
    version: null,
    buildCommit: null,
    dshBaseVersion: null,
    mainJs: null,
    mainJsPatched: false,
    asarPath: null,
    asarSealed: false,
    profileRoot: null,
  };
  try {
    const base = aiBase || findAiBase();
    out.aiBase = base || null;
    if (!base) return out;
    const appDir = path.resolve(base, "..", "..", "..");
    out.appDir = appDir;
    out.installDir = path.resolve(appDir, "..", "..");
    /** @param {string} fp */
    const readPkg = (fp) => {
      try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; }
    };
    const appPkg = readPkg(path.join(appDir, "package.json"));
    if (appPkg) {
      out.version = appPkg.version || null;
      out.buildCommit = appPkg.dshBuildCommit || null;
    }
    const basePkg = readPkg(path.join(base, "dsh-base", "package.json"));
    if (basePkg) out.dshBaseVersion = basePkg.version || null;
    const main = path.join(appDir, "lib", "main.js");
    if (fs.existsSync(main)) {
      out.mainJs = main;
      try {
        const head = fs.readFileSync(main, "utf8").slice(0, 400000);
        out.mainJsPatched = head.includes("[dsh-kernel-82]") || head.includes("[dsh-kernel]");
      } catch { /* ignore */ }
    }
    const asar = path.resolve(appDir, "..", "app.asar");
    if (fs.existsSync(asar) && fs.statSync(asar).isFile()) {
      out.asarPath = asar;
      out.asarSealed = true; // Electron 优先读 asar → 打到 resources/app 的补丁不生效
    }
  } catch { /* ignore */ }
  return out;
}

/**
 * 逐条审计：命中哪个 replacement、目标文件是哪几个、是否 retired。
 * 只读，不写任何文件。
 */
/**
 * retired 优先：上游删了实现的补丁，即使文件缺失也不该算 missing_file。
 * 面板与统计都按这个归一后的 status 走，避免同一补丁在两处各算一遍。
 */
/** @param {ApplyReportRow|null} row @param {string|null} hostVersion */
/** @param {AuditPatchRow} row @param {string|null} hostVersion @returns {AuditPatchRow} */
function normalizeRetiredStatus(row, hostVersion) {
  if (!row) return row;
  try {
    const p = /** @type {PatchShape|undefined} */ (ALL_PATCHES.find((/** @type {PatchShape} */ x) => String(x.id) === String(row.id ?? row.patch_id)));
    if (patchRetiredAt(p || null, hostVersion)) {
      if (row.status === "missing_file" || row.status === "pattern_not_found") return Object.assign({}, row, { status: "na", retired: true });
    }
  } catch { /* ignore */ }
  return row;
}

/** @param {string|null} [aiBase] @returns {Promise<AuditPatchRow[]>} */
export async function auditPatches(aiBase = findAiBase()) {
  /** @type {AuditPatchRow[]} */
  const rows = [];
  if (!aiBase) return rows;
  const hostVersion = readHostVersion(aiBase);
  const files = targetFiles(aiBase);
  const surface = detectSurface();
  /** @type {Map<string,string>} */
  const textCache = new Map();
  /** @type {Record<string,string>} */
  let statusMap = {};
  try { statusMap = await patchStatus(aiBase); } catch { statusMap = {}; }
  for (const p of /** @type {PatchShape[]} */ (ALL_PATCHES)) {
    const keys = fileKeysOf(p);
    /** @type {string[]} */
    const paths = [];
    for (const k of keys) for (const fp of pathsOf(files, k)) if (!paths.includes(fp)) paths.push(fp);
    let matchedIndex = -1;
    let matchedPath = null;
    for (const fp of paths) {
      let text = "";
      try {
        if (!textCache.has(fp)) textCache.set(fp, fs.readFileSync(fp, "utf8"));
        text = /** @type {string} */ (textCache.get(fp));
      } catch { continue; }
      const hay = asLf(text);
      const reps = patchReplacements(p);
      for (let i = 0; i < reps.length; i += 1) {
        const { pattern } = reps[i];
        if (!pattern) continue;
        if (matchesPattern(hay, pattern)) { matchedIndex = i; matchedPath = fp; break; }
      }
      if (matchedIndex >= 0) break;
    }
    rows.push({
      id: String(p.id),
      name: p.name || "",
      layer: p.layer || "",
      applies: patchAppliesHere(p, surface),
      retiredIn: p.retiredIn || null,
      files: paths,
      replacements: patchReplacements(p).length,
      matchedIndex,
      matchedPath: matchedPath || (Array.isArray(paths) ? (paths.find((f) => fs.existsSync(f)) || null) : null),
      status: statusMap[String(p.id)] || null,
      applied: statusMap[String(p.id)] === "applied",
    });
  }
  return rows.map((row) => normalizeRetiredStatus(row, hostVersion));
}

/** 宿主树里 .bak 备份的统计（体积与条目）。 */
/**
 * 备份是否已被污染：.bak 里带着补丁标记，说明它是在"已打过补丁"之后才建的，
 * 拿它回滚只会把补丁再写一遍，回不到原始态。这类备份必须在界面上标出来。
 */
/** @param {string} bakPath @returns {boolean} */
export function isBackupContaminated(bakPath) {
  try {
    const text = fs.readFileSync(bakPath, "utf8");
    return text.includes("[dsh-kernel") || text.includes("[purge-ultra");
  } catch {
    return false;
  }
}

/** @param {string|null} [aiBase] */
/** @param {string|null} [aiBase] */
export function hostBackupStats(aiBase = findAiBase()) {
  /** @type {{count:number,bytes:number,groups:number,bySuffix:Record<string,number>,indexCount:number,indexBytes:number,indexUnknownSource:number,contaminated:number,contaminatedSamples:string[],centralDir:string}} */
  const stat = { count: 0, bytes: 0, groups: 0, bySuffix: {}, indexCount: 0, indexBytes: 0, indexUnknownSource: 0, contaminated: 0, contaminatedSamples: [], centralDir: "" };
  if (!aiBase) return stat;
  try {
    const root = path.resolve(aiBase, "..", "..", ".."); // <install>/resources/app
    /** @type {Map<string,string[]>} */
    const groups = new Map();
    /** @param {string} dir @param {number} depth */
    const walk = (dir, depth) => {
      if (depth > 6) return;
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const fp = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== "node_modules" || depth < 2) walk(fp, depth + 1); continue; }
        if (!/\.bak$/i.test(e.name)) continue;
        stat.count += 1;
        try { stat.bytes += fs.statSync(fp).size; } catch { /* ignore */ }
        if (isBackupContaminated(fp)) {
          stat.contaminated += 1;
          if (stat.contaminatedSamples.length < 5) stat.contaminatedSamples.push(fp);
        }
        const suffix = (e.name.match(/(\.[a-z0-9-]+\.bak|\.bak)$/i) || [".bak"])[0];
        /** @type {Record<string,number>} */ (stat.bySuffix)[suffix] = (/** @type {Record<string,number>} */ (stat.bySuffix)[suffix] || 0) + 1;
        const original = fp.replace(/\.bak$/i, "");
        if (!groups.has(original)) groups.set(original, []);
        /** @type {string[]} */ (groups.get(original)).push(fp);
      }
    };
    walk(root, 0);
    stat.groups = groups.size;
  } catch { /* ignore */ }
  /* 集中目录：索引里指向的备份单独统计，不与宿主树重复计数。 */
  try {
    const idx = readBackupIndex(aiBase);
    const seen = new Set();
    for (const rec of Object.values(idx.entries || {})) {
      const bak = rec && rec.bak;
      if (!bak || seen.has(bak) || !fs.existsSync(bak)) continue;
      seen.add(bak);
      stat.indexCount += 1;
      try {
        if (rec && rec.bak && fs.existsSync(rec.bak)) {
          const targetKey = Object.keys(idx.entries).find((k) => idx.entries[k] === rec);
          if (targetKey && fs.existsSync(targetKey)) {
            if (fs.readFileSync(rec.bak).equals(fs.readFileSync(targetKey))) stat.indexUnknownSource += 1;
          }
        }
      } catch { /* ignore */ }
      try { stat.indexBytes += fs.statSync(bak).size; } catch { /* ignore */ }
      try {
        const home = findDshHome() || "";
        const centralRoot = home ? path.join(stateDir(home), "backups") : "";
        if (!stat.centralDir && centralRoot && path.normalize(bak).startsWith(path.normalize(centralRoot))) {
          stat.centralDir = path.dirname(bak);
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return stat;
}

/**
 * 清理重复备份：同一原文件的多份 .bak 里，内容完全相同的只保留最旧的一份（最接近原始），
 * 内容不同的（真·多版本）一律不动。返回删除了多少个。
 */
/** @param {string|null} [aiBase] @param {{dryRun?:boolean}} [options] */
export function pruneHostBackups(aiBase = findAiBase(), options = {}) {
  const dryRun = options.dryRun === true;
  let removed = 0;
  if (!aiBase) return { removed, scanned: 0 };
  const root = path.resolve(aiBase, "..", "..", "..");
  /** @type {Map<string,string[]>} */
  const groups = new Map();
  /** @param {string} dir @param {number} depth */
  const walk = (dir, depth) => {
    if (depth > 6) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== "node_modules" || depth < 2) walk(fp, depth + 1); continue; }
      if (!/\.bak$/i.test(e.name)) continue;
      /* `.dshpurge.bak` 也要归到同一个原文件分组：只剥末尾 `.bak` 会得到
         `xxx.dshpurge`，与 `xxx` 永远分成两组，清理功能恒为空转。 */
      const original = fp.replace(/\.(dshpurge\.)?bak$/i, "");
      if (!groups.has(original)) groups.set(original, []);
      /** @type {string[]} */ (groups.get(original)).push(fp);
    }
  };
  walk(root, 0);
  try {
    const central = path.join(findDshHome() || "", "purge-ultra", "backups");
    if (isDir(central)) walk(central, 0);
  } catch { /* ignore */ }
  for (const [, list] of groups) {
    if (list.length < 2) continue;
    const withHash = list.map((/** @type {string} */ fp) => {
      let hash = "";
      let mtime = 0;
      try { hash = createHash("sha1").update(fs.readFileSync(fp)).digest("hex"); mtime = fs.statSync(fp).mtimeMs; } catch { /* ignore */ }
      return { fp, hash, mtime };
    }).filter((/** @type {{fp:string,hash:string,mtime:number}} */ x) => x.hash);
    if (withHash.length < 2) continue;
    const first = withHash[0].hash;
    if (!withHash.every((/** @type {{fp:string,hash:string,mtime:number}} */ x) => x.hash === first)) continue; // 内容不同 → 都留着
    withHash.sort((/** @type {{mtime:number}} */ a, /** @type {{mtime:number}} */ b) => a.mtime - b.mtime);
    for (const extra of withHash.slice(1)) {
      if (!dryRun) { try { fs.rmSync(extra.fp, { force: true }); } catch { continue; } }
      removed += 1;
    }
  }
  return { removed, scanned: groups.size, dryRun };
}
