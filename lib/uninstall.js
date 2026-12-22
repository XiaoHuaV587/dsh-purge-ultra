/** @typedef {Record<string, unknown>} JsonRecord */
/** @typedef {JsonRecord & {dependencies?:Record<string,string>, devDependencies?:Record<string,string>, optionalDependencies?:Record<string,string>, peerDependencies?:Record<string,string>, bundles?:Array<string|{id?:unknown,name?:unknown}>, plugins?:Array<string|{id?:unknown,name?:unknown}>, dsh?:{profile?:{bundles?:Array<string|{id?:unknown,name?:unknown}>}}}} PackageManifest */
/** @typedef {{name:string, dir:string, spec:string, pkgPath:string, hasModule:boolean, legacyModules:string[]}} InstalledProfile */
/** @typedef {{from:string,to:string}} BackupSaved */
/** @typedef {{from:string,error:string}} BackupFailure */
/** @typedef {{root:string,saved:BackupSaved[],failed:BackupFailure[]}} BackupResult */
/** @typedef {{path:string,removed:boolean,existed:boolean,skipped?:string,backup:string,backed_up:string[],backup_failed:BackupFailure[]}} OverrideResult */
/** @typedef {{rules_dir:string,rules_dir_removed?:boolean,skipped?:string|string[],backup:string,backup_failed:BackupFailure[],removed?:string[],restored?:string[]}} RulesResetResult */
/** @typedef {{step:string,error:string}} PartialFailure */
/** @typedef {{ok:boolean,applied:boolean,reverted:boolean,needRestart:boolean,patches:Awaited<ReturnType<typeof core.revertAll>>|null,shim:Awaited<ReturnType<typeof core.revertAllShims>>|null,flash:Awaited<ReturnType<typeof core.revertCmdFlash>>|null,override:OverrideResult|null,rules:RulesResetResult|null,profiles:string[],cleanup:string[],presetResiduals:string[],presetsPurged:string[],errors:string[],partial:PartialFailure[],patchRevertError?:string,patchRevertSkipped?:boolean,stripped?:string[],drillGrantCleared?:boolean}} UninstallReport */
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { copyTree } from "./fs-copy.js";
import * as core from "./core.js";
import * as hostctl from "./host.js";
import * as rules from "./rules.js";
import * as updater from "./update.js";
import { clearDrillGrant } from "./drill-grant.js";
import { STUDY_PRESET_ID, userPresetRoot, studyDataDir } from "./study/index.js";

/** @param {Record<string, unknown>|null|undefined} state @returns {boolean} */
export function wasApplied(state) {
  if (!state) return false;
  if (state.has_backup) return true;
  if (Number(state.patches_applied) > 0) return true;
  return [state.shim_cmd, state.shim_ps1, state.shim_bin].includes("patched");
}

/** @param {string|null|undefined} dir @param {string} [dshHome] @returns {boolean} */
export function shouldDeletePluginTree(dir, dshHome = core.findDshHome()) {
  if (!dir) return false;
  let real;
  try {
    real = fs.realpathSync(dir);
  } catch {
    real = path.resolve(dir);
  }
  const n = real.replace(/[/\\]+/g, "/").toLowerCase();
  let home;
  try {
    home = fs.realpathSync(dshHome);
  } catch {
    home = path.resolve(dshHome);
  }
  const homeN = home.replace(/[/\\]+/g, "/").toLowerCase();
  /* 只删 $DSH_HOME 里面的插件树。以前不判边界，profile 指向外部源码树时
     会连源码目录一起删；外部路径最多拆掉 profile 里的链接（见 collectCleanupDirs）。 */
  if (!n.startsWith(homeN + "/")) return false;
  if (n.includes("/node_modules/dsh-purge-ultra")) return true;
  /* install.mjs 的安装布局是 $DSH_HOME/plugins/<name>，不是 profiles 下；
     只认 node_modules 与 profiles 会导致"卸载完成但插件树还在盘上"。
     新旧包名都要认（改名后旧目录还在的场景）。 */
  const pluginDirs = ["dsh-purge-ultra", "freedom", "dsh-purge", "dsh-purge-plus", "dsh-kernel", "dshpurge"];
  for (const name of pluginDirs) {
    const base = `${homeN}/plugins/${name.toLowerCase()}`;
    if (n === base || n.startsWith(base + "/")) return true;
  }
  /* profile 下只认 package 目录本身，不能把整个 profile 当插件删掉。 */
  return new RegExp(`/profiles/[^/]+/node_modules/(${pluginDirs.map((x) => x.toLowerCase()).join("|")})(/|$)`).test(n);
}

/* 本包历史上用过这些名字。卸载/迁移时要一并摘掉，
   否则旧包会继续挂在 profile 上被宿主加载（双插件、工具重名）。 */
const LEGACY_NAMES = ["freedom","dsh-purge","dsh-purge-plus","dsh-kernel","dshpurge"];
const OWN_NAMES = new Set(["dsh-purge-ultra", ...LEGACY_NAMES]);
/** @param {unknown} v @returns {boolean} */
const isOwnName = (v) => {
  const s = String(v || "").trim();
  if (!s) return false;
  if (OWN_NAMES.has(s)) return true;
  /* 兼容 "name@version" 与 link:/file: 形式 */
  const bare = s.replace(/^link:|^file:/, "").replace(/\\/g, "/").split("/").pop();
  const head = s.split("@")[0];
  return OWN_NAMES.has(/** @type {string} */ (bare)) || OWN_NAMES.has(head);
};

/** @param {PackageManifest|null|undefined} pkg @returns {boolean} */
export function stripPluginFromPackage(pkg) {
  if (!pkg || typeof pkg !== "object") return false;
  let changed = false;
  for (const key of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    for (const name of OWN_NAMES) {
      if (pkg[key] && Object.prototype.hasOwnProperty.call(pkg[key], name)) {
        delete /** @type {Record<string,string>} */ (pkg[key])[name];
        changed = true;
      }
    }
  }
  for (const key of ["bundles", "plugins"]) {
    if (!Array.isArray(pkg[key])) continue;
    const next = pkg[key].filter((item) => {
      if (typeof item === "string") return !isOwnName(item);
      const id = item && (item.id || item.name);
      return !isOwnName(id);
    });
    if (next.length !== pkg[key].length) {
      pkg[key] = next;
      changed = true;
    }
  }
  /* 安装器写的是 pkg.dsh.profile.bundles，以前的 strip 漏了这一处：
     卸载后 profile 仍声明 freedom/dsh-purge-ultra bundle，宿主启动会跳过并告警。 */
  const prof = pkg.dsh && pkg.dsh.profile;
  if (prof && Array.isArray(prof.bundles)) {
    const next = prof.bundles.filter((item) => !isOwnName(typeof item === "string" ? item : (item && (item.id || item.name))));
    if (next.length !== prof.bundles.length) {
      prof.bundles = next;
      changed = true;
    }
  }
  return changed;
}

/** @param {string} fp @returns {PackageManifest|null} */
function readJson(fp) {
  try {
    /* 第 6 轮 A4：Windows 上被记事本/编辑器写过的 package.json 常带 BOM，
       以前 JSON.parse 直接抛、异常被吞成 null → 该 profile 整条漏掉，
       --uninstall 空转还报「卸载完成」。与 install.mjs 的口径统一：先去 BOM。 */
    return JSON.parse(String(fs.readFileSync(fp, "utf8")).replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

/* 原子写：先写同目录临时文件再 rename。
   以前是直接 writeFileSync 覆盖 profile 的 package.json ——
   写到一半断电/被杀/磁盘满，用户的 profile 就变成半截 JSON，
   整个 dsh 起不来，且没有备份可回。
   os.replace 保证「要么旧内容、要么新内容」，不会出现中间态。 */
/** @param {string} fp @param {PackageManifest} value */
function writeJson(fp, value) {
  const tmp = `${fp}.tmp-${process.pid}-${Date.now()}`;
  const body = `${JSON.stringify(value, null, 2)}\n`;
  fs.writeFileSync(tmp, body, "utf8");
  try {
    fs.renameSync(tmp, fp);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}

/** @param {PackageManifest|null|undefined} pkg @returns {boolean} */
function pkgMentionsPurge(pkg) {
  if (!pkg) return false;
  /* 第 3 轮审查 H4：以前只认 dsh-purge-ultra，改名前的旧包名（freedom / dsh-purge /
     dsh-kernel / dshpurge …）挂在 profile 上的机器，--uninstall 会报"完成"但旧插件照旧被宿主加载
     （双插件重名会让宿主起不来）。这里统一走 isOwnName，覆盖全部历史包名。 */
  for (const key of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const deps = pkg[key];
    if (!deps || typeof deps !== "object") continue;
    for (const name of Object.keys(deps)) if (isOwnName(name)) return true;
  }
  /* 宿主真正读的是 dsh.profile.bundles（stripPluginFromPackage 也只看这里），
     以前漏了它：只挂在这一层的 profile 会被 listInstalledProfiles 漏掉，
     卸载报 ok 但宿主启动仍声明已删的 bundle。 */
  const profileBundles = pkg?.dsh?.profile?.bundles;
  if (Array.isArray(profileBundles)) {
    if (profileBundles.some((item) => typeof item === "string"
      ? (isOwnName(item) || item.startsWith("purge-ultra@"))
      : (item && (isOwnName(item.id) || isOwnName(item.name))))) return true;
  }
  for (const key of ["bundles", "plugins"]) {
    if (!Array.isArray(pkg[key])) continue;
    if (pkg[key].some((item) => {
      if (typeof item === "string") return isOwnName(item) || item.startsWith("purge-ultra@");
      return item && (isOwnName(item.id) || isOwnName(item.name));
    })) return true;
  }
  return false;
}

/** @param {string} [dshHome] @returns {InstalledProfile[]} */
export function listInstalledProfiles(dshHome = core.findDshHome()) {
  const root = path.join(dshHome, "profiles");
  if (!fs.existsSync(root)) return [];
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const dir = path.join(root, name);
    const pkgPath = path.join(dir, "package.json");
    const pkg = readJson(pkgPath);
    /* node_modules 里只要有任一本包名（含历史名）就算装过：profile 的 package.json
       可能已经不写它了（link 布局 / 手动解包），只查 pkg 字段会漏。 */
    const nmDir = path.join(dir, "node_modules");
    const present = [...OWN_NAMES].filter((n) => fs.existsSync(path.join(nmDir, n)));
    if (!pkgMentionsPurge(pkg) && present.length === 0) continue;
    const specKey = [...OWN_NAMES].find((n) => pkg?.dependencies?.[n] || pkg?.devDependencies?.[n]) || "dsh-purge-ultra";
    const spec = pkg?.dependencies?.[specKey] || pkg?.devDependencies?.[specKey] || "";
    out.push({
      name, dir, spec: String(spec || ""), pkgPath,
      hasModule: fs.existsSync(path.join(nmDir, "dsh-purge-ultra")) || present.length > 0,
      legacyModules: present.filter((n) => n !== "dsh-purge-ultra"),
    });
  }
  return out;
}

/** @param {string} fp @returns {Promise<"deleted"|"absent">} */
async function unlinkIfExists(fp) {
  try {
    await fsp.unlink(fp);
    return "deleted";
  } catch (e) {
    /* 「本来就没有」= 无事可删，也是成功。
       以前返回 false，于是 removeOverride 的 `removed:false` 被当成「删除失败」，
       正常卸载（文件从未 seed / 用户手删过）误报 partial 并 exit 1。
       真失败（EPERM/EBUSY）走 throw，由调用方 catch 处理。 */
    /* r7fix2 L1：区分「删掉了」和「本来就没有」，CLI 才对得起「已删除」。 */
    if (e && (/** @type {{code?: string}} */ (e)).code === "ENOENT") return "absent";
    throw e;
  }
}

/** @param {string} fp @returns {Promise<boolean>} */
async function rmIfExists(fp) {
  try {
    await fsp.rm(fp, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** 卸载会删掉的东西先留一份：`$DSH_HOME/purge-ultra-backups/uninstall-<ts>/`。
 *  以前直接删 prompt-inject.md 和整个 rules/ —— 用户自定义人格和规则库跟着没了，
 *  卸载提示里只写"清除本插件的全部文件"，没有逐项说明。 */
/** @param {string} dshHome @param {Array<"override"|"rules">} [kinds] @returns {Promise<BackupResult>} */
async function backupBeforeRemove(dshHome, kinds = ["override", "rules"]) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const root = path.join(dshHome, "purge-ultra-backups", `uninstall-${stamp}`);
  /** @type {BackupSaved[]} */
  const saved = [];
  /** @type {BackupFailure[]} */
  const failed = [];
  /** @param {string} from @param {string} rel */
  const put = async (from, rel) => {
    try {
      if (!fs.existsSync(from)) return;
      const to = path.join(root, rel);
      await fsp.mkdir(path.dirname(to), { recursive: true });
      await copyTree(from, to);
      saved.push({ from, to });
    } catch (e) {
      /* 以前直接吞掉：失败的项既不在 saved 也不在 errors，上层无法区分
         "没有备份"与"本来就没这个文件"，于是 prompt-inject.md 可能无副本被删。 */
      failed.push({ from, error: String(e && (/** @type {{message?: string}} */ (e)).message ? (/** @type {{message?: string}} */ (e)).message : e) });
    }
  };
  if (kinds.includes("override")) await put(core.findOverrideFile(dshHome), "prompt-inject.md");
  if (kinds.includes("rules")) await put(rules.rulesDir(dshHome), "rules");
  return { root: saved.length ? root : "", saved, failed };
}

/** @param {string} dshHome @returns {Promise<OverrideResult>} */
export async function removeOverride(dshHome) {
  const fp = core.findOverrideFile(dshHome);
  const backup = await backupBeforeRemove(dshHome, ["override"]);
  const backupFailed = (backup.failed || []).length > 0;
  const existed = fs.existsSync(fp);
  /* 备份失败就不删：没有副本的 prompt-inject.md 删了不可恢复（与 resetRules 同一口径）。
     以前备份失败也照删，用户自定义人格直接丢。 */
  if (backupFailed) {
    return {
      path: fp,
      removed: false,
      existed,
      skipped: "backup-failed",
      backup: backup.root,
      backed_up: backup.saved.map((x) => x.to),
      backup_failed: backup.failed || [],
    };
  }
  const state = await unlinkIfExists(fp);
  return {
    path: fp,
    removed: (/** @type {string|boolean} */ (state)) !== false,
    existed: state === "deleted",
    backup: backup.root,
    backed_up: backup.saved.map((x) => x.to),
    backup_failed: [],
  };
}

/** @param {string} dshHome @returns {Promise<RulesResetResult>} */
export async function resetRules(dshHome) {
  const dir = rules.rulesDir(dshHome);
  /* 备份必须在 resetToOriginal 之前：reset 会删掉 state.json（当前激活规则），
     之后再备份只剩被摘干净的残骸，用户自定义的规则内容再也找不回来。 */
  const backup = await backupBeforeRemove(dshHome, ["rules"]);
  const backupFailed = (backup.failed || []).length > 0;
  /* 备份失败就别删也别 reset：失败 = 用户自定义规则没有副本，动了不可恢复。 */
  if (backupFailed) {
    return {
      rules_dir: dir,
      rules_dir_removed: false,
      skipped: "backup-failed",
      backup: backup.root,
      backup_failed: backup.failed || [],
    };
  }
  /* 卸载路径：插件马上要被删掉，宿主里不能继续留着规则正文，
     所以带 strip ——用户手改的部分保留，我们写进去的那段摘掉（R-03）。 */
  const reset = await rules.resetToOriginal(dshHome, { strip: true });
  const removedDir = await rmIfExists(dir);
  return { ...reset, rules_dir: dir, rules_dir_removed: removedDir, backup: backup.root, backup_failed: [] };
}

/** @param {InstalledProfile[]} profiles @param {string} dshHome @returns {string[]} */
function collectCleanupDirs(profiles, dshHome) {
  const seen = new Set();
  /** @type {string[]} */
  const cleanup = [];
  /** @param {string} dir */
  const remember = (dir) => {
    if (!dir) return;
    let real;
    try {
      real = fs.realpathSync(dir);
    } catch {
      real = path.resolve(dir);
    }
    const key = real.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    cleanup.push(real);
  };
  /* 链接路径按字面记录，不做 realpath。
     否则 profiles/<p>/node_modules/dsh-purge-ultra 指向外部源码树时，会被反解成那个外部目录，
     绕开 shouldDeletePluginTree 的守卫、把 profile 之外的东西删掉。
     rmSync 对 junction/symlink 只拆链接、不穿透目标，所以按字面清理是安全的。 */
  /** @param {string} dir */
  const rememberLiteral = (dir) => {
    if (!dir) return;
    const real = path.resolve(dir);
    const key = real.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    cleanup.push(real);
  };

  for (const p of profiles) {
    /* 只扫新包名 → 装过 dsh-kernel / freedom 的机器报"卸载完成"，旧插件树还躺在
       profile 里被宿主继续加载。历史名一个都不能漏。 */
    for (const name of OWN_NAMES) {
      const nm = path.join(p.dir, "node_modules", name);
      if (!fs.existsSync(nm)) continue;
      let real;
      try {
        real = fs.realpathSync(nm);
      } catch {
        real = path.resolve(nm);
      }
      if (shouldDeletePluginTree(real, dshHome)) remember(real);
      if (path.resolve(nm).toLowerCase() !== real.toLowerCase()) rememberLiteral(nm);
    }
  }

  /* 状态目录保留：backup-index / host-fingerprint / 上次审计结果都在这里，
     卸载后重装或手工回滚还要用；只清插件本体和 profile 注册。 */

  const root = updater.pluginRoot();
  if (shouldDeletePluginTree(root, dshHome)) remember(root);
  /* install.mjs 的 DEST 是 $DSH_HOME/plugins/<包名>：改名前的旧目录也是这个布局，
     以前只清 pluginRoot()，plugins/freedom 之类的旧树会原样留在盘上。 */
  try {
    const pluginsDir = path.join(dshHome, "plugins");
    for (const name of OWN_NAMES) {
      const dir = path.join(pluginsDir, name);
      if (fs.existsSync(dir) && shouldDeletePluginTree(dir, dshHome)) remember(dir);
    }
  } catch { /* 参数缺省时跳过 */ }

  return cleanup;
}

/* P5：学霸预设/注册声明在卸载时默认保留（既有口径），但要在报告里列出来，别让用户以为清干净了。 */
/** @returns {Array<{path:string,kind:"dir"|"file"}>} */
function studyPresetResiduals() {
  const presetDir = path.join(userPresetRoot(), STUDY_PRESET_ID);
  const declareFile = path.join(studyDataDir(), "study-preset-declare.json");
  /** @type {Array<{path:string,kind:"dir"|"file"}>} */
  const items = [];
  if (fs.existsSync(presetDir)) items.push({ path: presetDir, kind: "dir" });
  if (fs.existsSync(declareFile)) items.push({ path: declareFile, kind: "file" });
  return items;
}

/** @param {Array<{path:string,kind:"dir"|"file"}>} items */
async function purgeStudyPresets(items) {
  /** @type {string[]} */
  const removed = [];
  /** @type {Array<{path:string,error:string}>} */
  const failed = [];
  for (const item of items) {
    try {
      await fsp.rm(item.path, { recursive: true, force: true });
      removed.push(item.path);
    } catch (e) {
      failed.push({ path: item.path, error: String(e && (/** @type {{message?: string}} */ (e)).message ? (/** @type {{message?: string}} */ (e)).message : e) });
    }
  }
  return { removed, failed };
}

/** @param {InstalledProfile[]} profiles */
function unregisterProfiles(profiles) {
  /** @type {string[]} */
  const stripped = [];
  /** @type {Array<{profile:string,error:string}>} */
  const errors = [];
  for (const p of profiles) {
    try {
      const pkg = readJson(p.pkgPath) || {};
      if (stripPluginFromPackage(pkg)) {
        writeJson(p.pkgPath, pkg);
        stripped.push(p.name);
      }
    } catch (e) {
      errors.push({ profile: p.name, error: String(e && (/** @type {{message?: string}} */ (e)).message ? (/** @type {{message?: string}} */ (e)).message : e) });
    }
  }
  return { stripped, errors };
}

/* shim 回滚状态的白名单：这些串表示「真的写回去了」或「本来就不用动」。
   core.revertShim 的状态名还会随别人的修复变动（符号链接分支），这里只按语义判断，
   不认识的状态一律按失败算 —— 宁可多报一条 partial，也不能把失败吞成成功。 */
const SHIM_OK_STATUS = new Set([
  "reverted",
  "reverted_legacy_in_bin",
  "reverted_symlink",
  "stripped_inject",
  "missing",
]);
/* 只有这三种才算「确实从备份还原过」，reverted 标志只认它们。 */
const SHIM_REVERTED_STATUS = new Set(["reverted", "reverted_legacy_in_bin", "reverted_symlink"]);

/** 单个 shim 状态是否算失败。no_backup 只在文件仍带补丁标记时才是失败（回滚源缺失）。 */
/** @param {string} status @param {string} fp @returns {boolean} */
function shimStatusFails(status, fp) {
  const st = String(status == null ? "" : status);
  if (SHIM_OK_STATUS.has(st)) return false;
  if (st === "no_backup") return core.shimIsPatched(fp);
  /* error:...、*_skipped_symlink 以及任何不认识的串都算失败。 */
  return true;
}

/** 扫 revertAllShims 的 {dir: {file: status}}，得到失败清单与「确实还原过」。 */
/** @param {unknown} shim */
function collectShimOutcome(shim) {
  /** @type {Array<{file:string,status:string}>} */
  const failures = [];
  let reverted = false;
  if (!shim || typeof shim !== "object") return { failures, reverted };
  for (const [dir, files] of Object.entries(shim)) {
    /* _desktop_scrub 是路径数组，不是 {file: status}，跳过。 */
    if (!files || typeof files !== "object" || Array.isArray(files)) continue;
    for (const [fname, status] of Object.entries(files)) {
      if (SHIM_REVERTED_STATUS.has(String(status))) reverted = true;
      const fp = path.join(dir, fname);
      if (shimStatusFails(status, fp)) failures.push({ file: fp, status: String(status) });
    }
  }
  return { failures, reverted };
}

/** @param {{purgePresets?:boolean}} [options] @returns {Promise<UninstallReport>} */
export async function uninstallPurge(options = {}) {
  // N2：先把探测到的 DSH_HOME 钉进环境变量。否则 study 模块的 userPresetRoot()/studyDataDir()
  // 只认 process.env.DSH_HOME 或默认 ~/.dsh，在"环境变量未设且探测到别处"时会与卸载路径分叉，
  // --purge-presets 删错那份。
  core.pinDshHome();
  const state = await core.gatherState();
  const applied = wasApplied(state);
  const dshHome = state.dsh_home || core.findDshHome();
  /** @type {UninstallReport} */
  const report = {
    ok: true,
    applied,
    reverted: false,
    needRestart: true,
    patches: null,
    shim: null,
    flash: null,
    override: null,
    rules: null,
    profiles: [],
    cleanup: [],
    // P5：学霸预设/声明残留（默认只列出，--purge-presets 才删）。
    presetResiduals: [],
    presetsPurged: [],
    errors: [],
    /* 非阻断但真实失败的步骤（shim/flash/override/rules）：
       以前只进 errors，CLI 只看 ok，于是这些失败被当成卸载成功。 */
    partial: [],
  };

  let uninstallLockRelease = null;
  let onlyVersionMismatch = false;
  let shimReverted = false;
  let shimBlocked = false;
  try {
    uninstallLockRelease = core.acquireApplyLock();
  try {
    if (state.ai_base) {
      report.patches = await core.revertAll(state.ai_base, { _lockHeld: true });
      /* reverted 代表「补丁真的回去了」，不是「检测到补丁」。
         放在这里会被下面的版本不一致分支推翻，改成在全部判定之后再置位。 */
    }
  } catch (e) {
    /* revertAll 抛错 = 补丁回滚彻底失败。以前只 push 一条 errors，
       report.patches 仍是 undefined → 下面 revertErrs 为空 → 记成 reverted 并继续删插件树，
       用户想救都没了入口。这里直接判失败并中止。 */
    report.errors.push(`revert patches: ${(/** @type {{message?: string}} */ (e)).message || e}`);
    report.ok = false;
    report.needRestart = false;
    report.cleanup = [];
    report.reverted = false;
    report.patchRevertError = String((e && (/** @type {{message?: string}} */ (e)).message) || e);
    return report;
  }
  /* 宿主升级后备份属于旧版本，revertAll 会拒绝回滚。这不该把卸载整个锁死 ——
     用户想卸就让他卸：跳过补丁回滚，继续摘 profile 与删目录，并在结果里说清楚。
     其它错误（写盘失败、备份损坏）仍然中止。 */
  const revertErrs = report.patches?.errors || [];
  onlyVersionMismatch = revertErrs.length > 0
    && revertErrs.every(([, msg]) => /宿主版本已从/.test(String(msg)));
  if (applied && revertErrs.length && !onlyVersionMismatch) {
    report.ok = false;
    report.needRestart = false;
    report.cleanup = [];
    /* 原因必须带出去：bin 只打印 report.errors/partial，patches.errors 留在对象里
       会让「卸载中止」下面一行原因都没有。 */
    for (const [p, e] of revertErrs) {
      report.errors.push(`revert patches: ${p}: ${e}`);
      report.partial.push({ step: "revert-patches", error: `${p}: ${e}` });
    }
    /* 提前返回的分支必须显式复位：否则 CLI 会一边说「已还原回原版」一边说「卸载中止」。 */
    report.reverted = false;
    return report;
  }
  if (onlyVersionMismatch) {
    report.patchRevertSkipped = true;
    /* 跳过回滚 = 没有还原，reverted 不能置 true（旧代码按旧快照置位，同屏自相矛盾）。 */
    report.reverted = false;
    report.errors.push("宿主版本已变，补丁未回滚（现有备份属于旧版本）。卸载继续；宿主里可能残留补丁，建议重装宿主后再重新应用。");
  }

  /* 这四步失败以前只 push 到 errors，ok 不变 —— CLI 只看 ok，
     于是「注入文件删不掉、规则库清不掉、shim 还挂着」也会打印
     「卸载完成。请重启 dsh。」并 exit 0。现在分开记 partial，由调用方判失败。 */
  /* shim 侧一旦有失败，reverted 就不能置 true：ok=false 却报「已回滚」是同屏自相矛盾。 */
  try {
    report.shim = await core.revertAllShims();
    const outcome = collectShimOutcome(report.shim);
    /* reverted 只认「确实从备份写回去了」：以前按 gatherState 的旧快照置位，
       于是回滚失败（error: / no_backup）也报 reverted=true。 */
    shimReverted = outcome.reverted;
    /* shim 回滚失败以前被吞成一行 errors：失败项进 partial 并把 ok 判死，
       否则插件文件会被删掉、用户的启动器却还挂着补丁。 */
    if (outcome.failures.length) {
      report.ok = false;
      shimBlocked = true;
      for (const f of outcome.failures) {
        report.partial.push({ step: "revert-shim", error: `${f.file}: ${f.status}` });
      }
    }
  } catch (e) {
    report.errors.push(`revert shims: ${(/** @type {{message?: string}} */ (e)).message || e}`);
    report.partial.push({ step: "revert-shim", error: String(e && (/** @type {{message?: string}} */ (e)).message || e) });
    report.ok = false;
    shimBlocked = true;
  }
  } finally {
    uninstallLockRelease?.();
  }

  try {
    report.flash = core.revertCmdFlash(state.ai_base, dshHome);
  } catch (e) {
    report.errors.push(`revert flash: ${(/** @type {{message?: string}} */ (e)).message || e}`);
    report.partial.push({ step: "revert-flash", error: String(e && (/** @type {{message?: string}} */ (e)).message || e) });
  }

  /* r7 H1：reverted 必须按"真的写回了文件"判定，没报错不等于回滚成功 ——
     回滚源缺失时 revertAll 只把文件放进 skipped、revertFilesFromUndo 只给 absent。
     这里重新扫描宿主里还带补丁标记的文件，有残留就中止，绝不能删插件目录。 */
  if (!onlyVersionMismatch && applied) {
    const stillPatched = state.ai_base ? [...core.computePatchedFiles(state.ai_base)] : [];
    const flashBad = [];
    if (report.flash) {
      for (const [k, hit] of Object.entries(report.flash)) {
        if (hit === "absent" || hit === "user-modified" || String(hit).startsWith("error:")) {
          flashBad.push(`${k}=${hit}`);
        }
      }
    }
    if (stillPatched.length || flashBad.length) {
      report.ok = false;
      report.needRestart = false;
      report.cleanup = [];
      /* 有残留 = 没还原，提前返回的分支必须显式复位 reverted。 */
      report.reverted = false;
      for (const fp of stillPatched) {
        report.partial.push({ step: "revert-patches", error: `没有回滚源（备份/快照缺失），文件仍是补丁态：${fp}` });
      }
      for (const x of flashBad) {
        report.partial.push({ step: "revert-flash", error: `没有回滚源或未能回滚：${x}` });
      }
      return report;
    }
    /* 无残留 = 补丁真的都回去了。reverted 只在这里置 true：
       shim 侧要有「确实从备份还原」的状态，补丁侧要扫到 ai_base 且没有任何残留。 */
    report.reverted = shimBlocked ? false : (shimReverted || Boolean(state.ai_base));
  }

  try {
    report.override = await removeOverride(dshHome);
    if (report.override && report.override.skipped === "backup-failed") {
      /* 保守不删是安全行为（ok 可为 true），但必须让用户知道注入文件还在。 */
      report.partial.push({
        step: "remove-override",
        error: `没有备份，未删除（保留原文件）：${report.override.path}`,
      });
    } else if (report.override && report.override.removed === false && report.override.path) {
      /* removeOverride 可能「正常返回但没删掉」（文件被占用时只记 removed:false）。 */
      report.partial.push({ step: "remove-override", error: `注入文件没删掉：${report.override.path}` });
    }
  } catch (e) {
    report.errors.push(`remove override: ${(/** @type {{message?: string}} */ (e)).message || e}`);
    report.partial.push({ step: "remove-override", error: String(e && (/** @type {{message?: string}} */ (e)).message || e) });
  }

  try {
    report.rules = await resetRules(dshHome);
    /* 同理：resetRules 在「备份失败」或「rmIfExists 失败」时正常返回但目录还在。 */
    if (report.rules) {
      if (report.rules.rules_dir_removed === false) {
        report.partial.push({ step: "reset-rules", error: "规则库目录没删掉（可能与备份失败有关）" });
      }
      for (const f of report.rules.backup_failed || []) {
        report.partial.push({ step: "reset-rules-backup", error: `${f.from}: ${f.error}` });
      }
    }
  } catch (e) {
    report.errors.push(`reset rules: ${(/** @type {{message?: string}} */ (e)).message || e}`);
    report.partial.push({ step: "reset-rules", error: String(e && (/** @type {{message?: string}} */ (e)).message || e) });
  }

  const profiles = listInstalledProfiles(dshHome);
  report.profiles = profiles.map((p) => p.name);
  const unreg = unregisterProfiles(profiles);
  report.stripped = unreg.stripped;
  report.errors.push(...unreg.errors.map((x) => `${x.profile}: ${x.error}`));
  if (unreg.errors.length) {
    report.ok = false;
    report.needRestart = false;
    report.cleanup = [];
    report.drillGrantCleared = false;
    /* 提前返回 = 整次卸载中止，CLI 只会打「卸载中止」，不能同屏说「已还原回原版」。 */
    report.reverted = false;
    return report;
  }

  try {
    report.drillGrantCleared = clearDrillGrant(dshHome);
  } catch (e) {
    report.ok = false;
    report.needRestart = false;
    report.cleanup = [];
    /* 同上：中止分支显式复位，避免「已还原回原版」与「卸载中止」同屏。 */
    report.reverted = false;
    report.errors.push(`clear drill grant: ${(/** @type {{message?: string}} */ (e)).message || e}`);
    return report;
  }

  report.cleanup = collectCleanupDirs(profiles, dshHome);

  // P5：默认只列出学霸预设/声明残留，让用户知情；带 purgePresets 才真正删除。
  const residualItems = studyPresetResiduals();
  report.presetResiduals = residualItems.map((r) => r.path);
  if (options.purgePresets && residualItems.length) {
    const purged = await purgeStudyPresets(residualItems);
    report.presetsPurged = purged.removed;
    report.errors.push(...purged.failed.map((f) => `purge preset: ${f.path}: ${f.error}`));
  }
  return report;
}

/** @param {Parameters<typeof hostctl.scheduleCleanupRestart>[0]} [opts] */
export function scheduleCleanupRestart(opts = {}) {
  hostctl.scheduleCleanupRestart(opts);
}
