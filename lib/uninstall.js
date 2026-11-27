import fs from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { copyTree } from "./fs-copy.js";
import * as core from "./core.js";
import * as hostctl from "./host.js";
import * as rules from "./rules.js";
import * as updater from "./update.js";
import { clearDrillGrant } from "./drill-grant.js";

export function wasApplied(state) {
  if (!state) return false;
  if (state.has_backup) return true;
  if (Number(state.patches_applied) > 0) return true;
  return [state.shim_cmd, state.shim_ps1, state.shim_bin].includes("patched");
}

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
const isOwnName = (v) => {
  const s = String(v || "").trim();
  if (!s) return false;
  if (OWN_NAMES.has(s)) return true;
  /* 兼容 "name@version" 与 link:/file: 形式 */
  const bare = s.replace(/^link:|^file:/, "").replace(/\\/g, "/").split("/").pop();
  const head = s.split("@")[0];
  return OWN_NAMES.has(bare) || OWN_NAMES.has(head);
};

export function stripPluginFromPackage(pkg) {
  if (!pkg || typeof pkg !== "object") return false;
  let changed = false;
  for (const key of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    for (const name of OWN_NAMES) {
      if (pkg[key] && Object.prototype.hasOwnProperty.call(pkg[key], name)) {
        delete pkg[key][name];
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

function readJson(fp) {
  try {
    return JSON.parse(fs.readFileSync(fp, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(fp, value) {
  fs.writeFileSync(fp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function pkgMentionsPurge(pkg) {
  if (!pkg) return false;
  if (pkg.dependencies?.["dsh-purge-ultra"] || pkg.devDependencies?.["dsh-purge-ultra"]) return true;
  for (const key of ["bundles", "plugins"]) {
    if (!Array.isArray(pkg[key])) continue;
    if (pkg[key].some((item) => {
      if (typeof item === "string") return item === "dsh-purge-ultra" || item.startsWith("purge-ultra@");
      return item && (item.id === "dsh-purge-ultra" || item.name === "dsh-purge-ultra");
    })) return true;
  }
  return false;
}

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
    const nm = path.join(dir, "node_modules", "dsh-purge-ultra");
    if (!pkgMentionsPurge(pkg) && !fs.existsSync(nm)) continue;
    const spec = pkg?.dependencies?.["dsh-purge-ultra"] || pkg?.devDependencies?.["dsh-purge-ultra"] || "";
    out.push({ name, dir, spec: String(spec || ""), pkgPath, hasModule: fs.existsSync(nm) });
  }
  return out;
}

async function unlinkIfExists(fp) {
  try {
    await fsp.unlink(fp);
    return true;
  } catch (e) {
    /* 「本来就没有」= 无事可删，也是成功。
       以前返回 false，于是 removeOverride 的 `removed:false` 被当成「删除失败」，
       正常卸载（文件从未 seed / 用户手删过）误报 partial 并 exit 1。
       真失败（EPERM/EBUSY）走 throw，由调用方 catch 处理。 */
    if (e && e.code === "ENOENT") return true;
    throw e;
  }
}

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
async function backupBeforeRemove(dshHome, kinds = ["override", "rules"]) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const root = path.join(dshHome, "purge-ultra-backups", `uninstall-${stamp}`);
  const saved = [];
  const failed = [];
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
      failed.push({ from, error: String(e && e.message ? e.message : e) });
    }
  };
  if (kinds.includes("override")) await put(core.findOverrideFile(dshHome), "prompt-inject.md");
  if (kinds.includes("rules")) await put(rules.rulesDir(dshHome), "rules");
  return { root: saved.length ? root : "", saved, failed };
}

export async function removeOverride(dshHome) {
  const fp = core.findOverrideFile(dshHome);
  const backup = await backupBeforeRemove(dshHome, ["override"]);
  const ok = await unlinkIfExists(fp);
  return { path: fp, removed: ok, backup: backup.root, backed_up: backup.saved.map((x) => x.to), backup_failed: backup.failed || [] };
}

export async function resetRules(dshHome) {
  /* 卸载路径：插件马上要被删掉，宿主里不能继续留着规则正文，
     所以带 strip ——用户手改的部分保留，我们写进去的那段摘掉（R-03）。 */
  const reset = await rules.resetToOriginal(dshHome, { strip: true });
  const dir = rules.rulesDir(dshHome);
  const backup = await backupBeforeRemove(dshHome, ["rules"]);
  /* 备份失败就别删：失败 = 用户自定义规则没有副本，删了不可恢复。 */
  const backupFailed = (backup.failed || []).length > 0;
  const removedDir = backupFailed ? false : await rmIfExists(dir);
  return { ...reset, rules_dir: dir, rules_dir_removed: removedDir, backup: backup.root, backup_failed: backup.failed || [] };
}

function collectCleanupDirs(profiles, dshHome) {
  const seen = new Set();
  const cleanup = [];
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
  const rememberLiteral = (dir) => {
    if (!dir) return;
    const real = path.resolve(dir);
    const key = real.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    cleanup.push(real);
  };

  for (const p of profiles) {
    const nm = path.join(p.dir, "node_modules", "dsh-purge-ultra");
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

  /* 状态目录保留：backup-index / host-fingerprint / 上次审计结果都在这里，
     卸载后重装或手工回滚还要用；只清插件本体和 profile 注册。 */

  const root = updater.pluginRoot();
  if (shouldDeletePluginTree(root, dshHome)) remember(root);

  return cleanup;
}

function unregisterProfiles(profiles) {
  const stripped = [];
  const errors = [];
  for (const p of profiles) {
    try {
      const pkg = readJson(p.pkgPath) || {};
      if (stripPluginFromPackage(pkg)) {
        writeJson(p.pkgPath, pkg);
        stripped.push(p.name);
      }
    } catch (e) {
      errors.push({ profile: p.name, error: String(e && e.message ? e.message : e) });
    }
  }
  return { stripped, errors };
}

export async function uninstallPurge() {
  const state = await core.gatherState();
  const applied = wasApplied(state);
  const dshHome = state.dsh_home || core.findDshHome();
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
    errors: [],
    /* 非阻断但真实失败的步骤（shim/flash/override/rules）：
       以前只进 errors，CLI 只看 ok，于是这些失败被当成卸载成功。 */
    partial: [],
  };

  try {
    if (state.ai_base) {
      report.patches = await core.revertAll(state.ai_base);
      /* reverted 代表「补丁真的回去了」，不是「检测到补丁」。
         放在这里会被下面的版本不一致分支推翻，改成在全部判定之后再置位。 */
    }
  } catch (e) {
    report.errors.push(`revert patches: ${e.message || e}`);
  }
  /* 宿主升级后备份属于旧版本，revertAll 会拒绝回滚。这不该把卸载整个锁死 ——
     用户想卸就让他卸：跳过补丁回滚，继续摘 profile 与删目录，并在结果里说清楚。
     其它错误（写盘失败、备份损坏）仍然中止。 */
  const revertErrs = report.patches?.errors || [];
  const onlyVersionMismatch = revertErrs.length > 0
    && revertErrs.every(([, msg]) => /宿主版本已从/.test(String(msg)));
  if (applied && revertErrs.length && !onlyVersionMismatch) {
    report.ok = false;
    report.needRestart = false;
    report.cleanup = [];
    return report;
  }
  if (onlyVersionMismatch) {
    report.patchRevertSkipped = true;
    report.errors.push("宿主版本已变，补丁未回滚（现有备份属于旧版本）。卸载继续；宿主里可能残留补丁，建议重装宿主后再重新应用。");
  } else if (applied) {
    /* 到这儿说明没有回滚错误（或者根本没检测到补丁），补丁确实回去了。 */
    report.reverted = true;
  }

  /* 这四步失败以前只 push 到 errors，ok 不变 —— CLI 只看 ok，
     于是「注入文件删不掉、规则库清不掉、shim 还挂着」也会打印
     「卸载完成。请重启 dsh。」并 exit 0。现在分开记 partial，由调用方判失败。 */
  try {
    report.shim = await core.revertAllShims();
    if (state.shim_cmd === "patched" || state.shim_ps1 === "patched" || state.shim_bin === "patched") {
      report.reverted = true;
    }
  } catch (e) {
    report.errors.push(`revert shims: ${e.message || e}`);
    report.partial.push({ step: "revert-shim", error: String(e && e.message || e) });
  }

  try {
    report.flash = core.revertCmdFlash(state.ai_base, dshHome);
  } catch (e) {
    report.errors.push(`revert flash: ${e.message || e}`);
    report.partial.push({ step: "revert-flash", error: String(e && e.message || e) });
  }

  try {
    report.override = await removeOverride(dshHome);
    /* removeOverride 可能「正常返回但没删掉」（文件被占用时只记 removed:false）。 */
    if (report.override && report.override.removed === false && report.override.path) {
      report.partial.push({ step: "remove-override", error: `注入文件没删掉：${report.override.path}` });
    }
  } catch (e) {
    report.errors.push(`remove override: ${e.message || e}`);
    report.partial.push({ step: "remove-override", error: String(e && e.message || e) });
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
    report.errors.push(`reset rules: ${e.message || e}`);
    report.partial.push({ step: "reset-rules", error: String(e && e.message || e) });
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
    return report;
  }

  try {
    report.drillGrantCleared = clearDrillGrant(dshHome);
  } catch (e) {
    report.ok = false;
    report.needRestart = false;
    report.cleanup = [];
    report.errors.push(`clear drill grant: ${e.message || e}`);
    return report;
  }

  report.cleanup = collectCleanupDirs(profiles, dshHome);
  return report;
}

export function scheduleCleanupRestart(opts = {}) {
  hostctl.scheduleCleanupRestart(opts);
}
