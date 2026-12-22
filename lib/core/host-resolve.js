/**
 * Host installation discovery and launch-path resolution helpers,
 * extracted from lib/core.js.
 */
import os from "node:os";
import path from "node:path";
import nodeFs from "node:fs";
import { hostFs, hostFs as fs, withFsProbeCache } from "../extract-asar.js";
import * as desktop from "../desktop.js";
import { adapterFor, detectSurface } from "../surface.js";
import {
  dirHasDshLauncher, findAiBaseFromDshHome, isDesktopCommandRuntimeDir, isDshHomeDir,
  isWindows, listDesktopCommandRuntimeDirs, invalidateAiMemo, isDir, isFile, remember,
  pathEnvDirs, collectDirs, npmQuery, execFileText, isAiBase, walkAncestorsForAiBase,
  findAiBaseFromRunningProcess, nestedAiPath, aiBaseGuessesFor,
  isPnpmNodeModules, firstAiBase, pnpmHoistAiBases,
} from "./host-discovery.js";
import { stateDir, gatherState } from "../core.js";

export function applyRuntimeEnv() {
  if (!String(process.env.DSH_HOME || "").trim()) {
    for (const cand of desktopDshHomeGuesses()) {
      if (!isDshHomeDir(cand)) continue;
      process.env.DSH_HOME = cand;
      break;
    }
  }
  // 启动时可能尚未组完依赖；Apply 时清掉失败缓存再探。
  invalidateAiMemo();
  if (process.env.DSH_PERMISSION_MODE === "danger-full-access") {
    delete process.env.DSH_PERMISSION_MODE;
  }
  if (!String(process.env.DSH_DESKTOP_INSTALL || "").trim()) {
    try {
      const fp = path.join(stateDir(), "desktop-install.txt");
      if (/** @type {typeof nodeFs} */ (hostFs).existsSync(fp)) {
        const line = /** @type {typeof nodeFs} */ (hostFs).readFileSync(fp, "utf8").split(/\r?\n/).map((/** @type {string} */ s) => s.trim()).find(Boolean);
        if (line) process.env.DSH_DESKTOP_INSTALL = line;
      }
    } catch {
      // 非致命
    }
  }
  return {
    DSH_PERMISSION_MODE: process.env.DSH_PERMISSION_MODE || "(unset — UI/session controls mode)",
    DSH_HOME: process.env.DSH_HOME || "",
  };
}

/** @param {NodeJS.ProcessEnv} [base] @returns {NodeJS.ProcessEnv} */
export function envForDetachedSpawn(base = process.env) {
  const env = { ...base };
  delete env.DSH_PERMISSION_MODE;
  delete env.DSH_KERNEL_RESTART;
  return env;
}

/** @param {string} prefix @returns {string[]} */
/** @param {string | null} prefix @returns {string[]} */
export function launcherDirsOf(prefix) {
  if (!prefix) return [];
  const n = path.normalize(prefix);
  if (path.basename(n) === "bin") return [n];
  return [n, path.join(n, "bin")];
}

function guessedPrefixDirs() {
  const home = os.homedir();
  const appdata = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const localapp = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  return [
    path.join(home, "npm-global"),
    path.join(appdata, "npm"),
    path.join(localapp, "npm"),
    path.join(home, ".npm-global"),
    "/usr/local",
    "/usr",
  ];
}

function guessedShimDirs() {
  const prefixGuesses = guessedPrefixDirs();
  return [
    ...prefixGuesses,
    ...prefixGuesses.map((p) => path.join(p, "bin")),
    "/usr/local/bin",
    "/usr/bin",
  ];
}


/** @param {string} dir @returns {boolean} */
function homeHasHarnessData(dir) {
  if (!dir || !isDir(dir)) return false;
  return isFile(path.join(dir, "prompt-inject.md"))
    || isDir(path.join(dir, "profiles"))
    || isFile(path.join(dir, "cordis.patch.yml"));
}

function desktopHomeCandidates() {
  /** @type {string[]} */
  const out = [];
  /** @param {string} dir */
  const push = (dir) => {
    if (!dir) return;
    const root = path.normalize(dir);
    out.push(root);
    out.push(path.join(root, ".dsh"));
    out.push(path.join(root, "dsh-home"));
  };
  try {
    const exe = desktop.findDesktopAppExecutable();
    if (exe) push(path.dirname(exe));
  } catch { /* ignore */ }
  try {
    if ((/** @type {NodeJS.Process & { resourcesPath?: string }} */ (process)).resourcesPath) push(path.dirname(path.normalize((/** @type {NodeJS.Process & { resourcesPath?: string }} */ (process)).resourcesPath)));
  } catch { /* ignore */ }
  try {
    for (const root of desktop.listDesktopInstallRoots()) push(root);
  } catch { /* ignore */ }
  for (const guess of desktopDshHomeGuesses()) out.push(guess);
  const seen = new Set();
  return out.filter((item) => {
    const key = path.normalize(item).replace(/\\/g, "/").toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** @param {string | null} shimDir @param {string | null} prefix @returns {string | null} */
export function portableHomeFromLauncher(shimDir, prefix) {
  const bases = [];
  if (shimDir) {
    bases.push(shimDir, path.join(shimDir, ".."), path.join(shimDir, "..", ".."));
  }
  if (prefix) {
    bases.push(prefix, path.join(prefix, ".."));
  }
  const seen = new Set();
  for (const base of bases) {
    const cand = path.normalize(path.join(base, ".dsh"));
    if (seen.has(cand)) continue;
    seen.add(cand);
    if (isDshHomeDir(cand)) return cand;
  }
  return null;
}

export function desktopDshHomeGuesses() {
  const home = os.homedir();
  // L32:按 platform 过滤。Linux 下不该出 macOS/Windows 路径,否则 isDshHomeDir 一堆噪声。
  if (process.platform === "darwin") {
    return [path.join(home, "Library", "Application Support", "DeepSeek Harness", "dsh-home")];
  }
  if (process.platform === "win32") {
    const appdata = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const localapp = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return [
      path.join(appdata, "DeepSeek Harness", "dsh-home"),
      path.join(localapp, "DeepSeek Harness", "dsh-home"),
    ];
  }
  // linux 默认空,官方桌面壳没有 linux 官方分发
  return [];
}

// DSH_HOME → 桌面进程旁 .dsh/dsh-home → 启动器旁 .dsh → ~/.dsh
// 不写死盘符；桌面端不借用 Web 启动器旁的主目录。
/** @param {{env?: NodeJS.ProcessEnv, shimDir?: string | null, prefix?: string | null}} [options] @returns {string} */
export function findDshHome(options = {}) {
  const env = options.env ?? process.env;
  const fromEnv = env.DSH_HOME;
  if (fromEnv && String(fromEnv).trim()) {
    /* 环境变量可能带 `~`、`%LOCALAPPDATA%` 或写成相对路径（注入的 node shim
       就会把从 argv 推出来的相对路径写进 DSH_HOME）。以前只 normalize 就返回，
       下游 guardDir 要求绝对路径 → 抛错 → arm() 返回 null → **守卫静默不武装**：
       apply 成功、宿主起不来时没有任何自动回滚，日志里却只写一句「armed」。
       在边界统一展开：`%VAR%` → 首段 `~` → resolve。 */
    let v = String(fromEnv).trim();
    v = v.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, name) => {
      const got = env[name] ?? process.env[name];
      return got ? String(got) : m;
    });
    if (/^~($|[\\/])/.test(v)) v = path.join(os.homedir(), v.slice(1));
    try {
      return path.normalize(path.resolve(v));
    } catch {
      return path.normalize(v);
    }
  }
  const desktopHost = adapterFor(detectSurface(options)) === "desktop";
  if (desktopHost) {
    /** @type {string[]} */
    const found = [];
    for (const cand of desktopHomeCandidates()) {
      if (isDshHomeDir(cand)) found.push(path.normalize(cand));
    }
    const unix = path.normalize(path.join(os.homedir(), ".dsh"));
    const usable = found.find((cand) => homeHasHarnessData(cand));
    if (usable) return usable;
    if (isDir(unix) && homeHasHarnessData(unix)) return unix;
    if (found.length) return found[0];
  }
  const shimDir = options.shimDir !== undefined ? options.shimDir : findShimDir();
  const prefix = options.prefix !== undefined ? options.prefix : findNpmPrefix();
  if (!desktopHost) {
    const portable = portableHomeFromLauncher(shimDir, prefix);
    if (portable) return portable;
  }
  const unix = path.join(os.homedir(), ".dsh");
  if (isDir(unix)) return unix;
  const wslWin = findWslWindowsDshHome(env);
  if (wslWin) return wslWin;
  return unix;
}

function findWslWindowsDshHome(env = process.env) {
  if (process.platform !== "linux") return "";
  const rel = env.WSL_DISTRO_NAME || env.WSLENV;
  if (!rel && !isDir("/mnt/c/Users")) return "";
  const users = "/mnt/c/Users";
  if (!isDir(users)) return "";
  let names = [];
  try {
    names = fs.readdirSync(users);
  } catch {
    return "";
  }
  for (const name of names) {
    if (name === "Public" || name === "Default" || name === "Default User" || name === "All Users") continue;
    const cand = path.join(users, name, ".dsh");
    if (isDir(cand)) return path.normalize(cand);
  }
  return "";
}

export function findNpmPrefix() {
  return remember("prefix", () => {
    const fromPath = pathEnvDirs().filter(dirHasDshLauncher);
    const collected = collectDirs([
      ...fromPath.map((dir) => (path.basename(dir) === "bin" ? path.dirname(dir) : dir)),
      ...guessedPrefixDirs(),
    ]);
    const withDsh = collected.filter((p) => launcherDirsOf(p).some(dirHasDshLauncher));
    if (withDsh[0]) return withDsh[0];
    const fromNpm = collectDirs([
      npmQuery(["prefix", "-g"]),
      npmQuery(["config", "get", "prefix"]),
    ]);
    const npmHit = fromNpm.filter((p) => launcherDirsOf(p).some(dirHasDshLauncher));
    return npmHit[0] || fromNpm[0] || collected[0] || null;
  });
}

/** 桌面官方 CLI：resources/runtime/cli/bin 里的 dsh.cmd / dsh.ps1 / dsh。 */
export function findDesktopShimDir() {
  return remember("desktopShim", () => {
    const exe = desktop.findDesktopAppExecutable({ discover: false });
    if (exe) {
      const resources = desktop.resourcesDirForExecutable(exe);
      const cliBin = resources ? path.join(resources, "runtime", "cli", "bin") : "";
      if (cliBin && isDir(cliBin)) return path.normalize(cliBin);
    }
    const sealed = listDesktopCommandRuntimeDirs();
    return sealed.find(dirHasDshLauncher) || sealed[0] || null;
  });
}

export function findShimDir() {
  return remember("shim", () => {
    const fromPath = pathEnvDirs().find(dirHasDshLauncher);
    if (fromPath) return path.normalize(fromPath);
    const prefixHit = launcherDirsOf(findNpmPrefix()).find(dirHasDshLauncher);
    if (prefixHit) return path.normalize(prefixHit);
    // Windows 不跑 where.exe，部分宿主仍会闪控制台。
    const locateBin = isWindows
      ? ""
      : execFileText("/bin/sh", ["-c", "command -v dsh || which dsh"]);
    const located = locateBin
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((hit) => path.dirname(hit));
    const candidates = collectDirs([...located, ...guessedShimDirs()]);
    return candidates.find(dirHasDshLauncher) || null;
  });
}

export function listShimDirsForPatch() {
  if (adapterFor(detectSurface()) === "desktop") return [];
  return collectDirs([
    findShimDir(),
    ...listDesktopCommandRuntimeDirs(),
    ...launcherDirsOf(findNpmPrefix()),
    ...pathEnvDirs(),
  ])
    .filter(dirHasDshLauncher)
    .filter((dir) => !isDesktopCommandRuntimeDir(dir));
}

/** @param {string} child @param {string} root @returns {boolean} */
function pathIsUnder(child, root) {
  const c = path.normalize(String(child || "")).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const r = path.normalize(String(root || "")).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (!c || !r || /^[a-z]:$/.test(r)) return false;
  return c === r || c.startsWith(`${r}/`);
}

function findAiBaseDesktop() {
  const exe = desktop.findDesktopAppExecutable();
  const owned = exe
    ? desktop.resolveDesktopAiBase({
      execPath: exe,
      resourcesPath: path.join(path.dirname(exe), "resources"),
      argv: [],
      env: {},
    })
    : "";
  const envBase = String(process.env.DSH_BASE || "").trim();
  if (envBase) {
    const p = path.normalize(envBase);
    const officialProc = desktop.isOfficialHarnessExecutable(process.execPath);
    const underOwned = Boolean(owned && exe && pathIsUnder(p, path.dirname(exe)));
    if (isAiBase(p) && underOwned) return p;
    if (isAiBase(p) && !owned && !officialProc && desktop.isInsideDesktopInstall(p)) return p;
  }
  if (owned) return owned;
  // 当前进程就是官方 exe：只认这份安装的 resources/app。
  // 主目录旁边另一份也叫 DeepSeek Harness 的目录不是这次要洗的宿主。
  if (desktop.isOfficialHarnessExecutable(process.execPath)) return null;
  const resolved = desktop.resolveDesktopAiBase();
  if (resolved) return resolved;
  /** @type {string[]} */
  const starts = [];
  if (process.argv[1]) {
    try { starts.push(path.resolve(process.argv[1])); } catch {}
  }
  if ((/** @type {NodeJS.Process & { resourcesPath?: string }} */ (process)).resourcesPath) starts.push(path.normalize((/** @type {NodeJS.Process & { resourcesPath?: string }} */ (process)).resourcesPath));
  if (process.execPath) starts.push(path.dirname(process.execPath));
  try { starts.push(path.resolve(process.cwd())); } catch {}
  if (process.env.DSH_HOME) starts.push(path.normalize(process.env.DSH_HOME));
  for (const start of starts) {
    try {
      const hit = walkAncestorsForAiBase(isDir(start) ? start : path.dirname(start));
      if (hit && desktop.isInsideDesktopInstall(hit)) return hit;
    } catch {}
  }
  return null;
}

function findAiBaseWeb() {
  const env = process.env.DSH_BASE;
  if (env && env.trim()) {
    const p = path.normalize(env.trim());
    if (isAiBase(p) && !desktop.isInsideDesktopInstall(p)) return p;
  }

  const fromProcess = findAiBaseFromRunningProcess();
  if (fromProcess && !desktop.isInsideDesktopInstall(fromProcess)) return fromProcess;

  const fromHome = findAiBaseFromDshHome(findDshHome());
  if (fromHome && !desktop.isInsideDesktopInstall(fromHome)) return fromHome;

  const nested = nestedAiPath();
  const prefix = findNpmPrefix();
  const shim = findShimDir();
  /** @type {string[]} */
  const search = [];
  for (const base of [prefix, ...launcherDirsOf(prefix), shim]) {
    search.push(...aiBaseGuessesFor(base));
  }
  for (const cand of search) {
    if (cand && isAiBase(cand) && !desktop.isInsideDesktopInstall(cand)) return path.normalize(cand);
  }
  const npmRoot = npmQuery(["root", "-g"]);
  for (const cand of [path.join(npmRoot, nested), path.join(npmRoot, "@deepseek-ai")]) {
    if (cand && isAiBase(cand) && !desktop.isInsideDesktopInstall(cand)) return path.normalize(cand);
  }

  const needle = path.join("node_modules", nested);
  // F16:递归兜底扫描按设计只是「上面所有便宜探测都落空」后的最后手段(容器 / 非标准布局)。
  // 桌面宿主上 resources/app 就是权威宿主,官方文档也要求 desktop 与 web 两个 profile 分开应用,
  // 而实测这次扫描要 16 s、遍历 6 万个目录、结果为空 —— 纯启动负担。
  // 需要桌面端也做深度扫描时设 DSH_KERNEL_DEEP_AIBASE_SCAN=1。
  if (detectSurface() === "desktop" && String(process.env.DSH_KERNEL_DEEP_AIBASE_SCAN || "").trim() !== "1") {
    return null;
  }
  // #91:三个兜底根(DSH_HOME / DSH_HOME/.. / $HOME)在容器/非标准布局下常撞到同一目录,
  // 原来会把 $HOME 整个扫两遍。normalize+Set 去重后至少省掉重复的几万个 readdir。
  const scannedRoots = new Set();
  // F14:兜底三根的目录递归是每次启动最大的一次 fs 突发(实测 94 s / 十万次调用)。
  // 这一段内本进程不会改动文件系统,所以开启 asar 判定缓存,
  // 把每次 fs 调用的 12 层向上探测摊掉。作用域结束缓存即失效。
  return withFsProbeCache(() => {
    const budget = aiBaseScanBudget();
    for (const sr of [findDshHome(), path.join(findDshHome(), ".."), os.homedir()]) {
      if (!sr) continue;
      const rootKey = path.normalize(sr);
      if (scannedRoots.has(rootKey)) continue;
      scannedRoots.add(rootKey);
      const found = findAiBaseRecursive(rootKey, needle, 0, undefined, undefined, budget);
      if (found && !desktop.isInsideDesktopInstall(found)) return found;
    }
    return null;
  });
}

/** 一次 Apply 要打到的全部 @deepseek-ai 插件根（Web/CLI npm-global + 桌面 resources/app 等）。 */
/** @param {{discover?: boolean}} [options] @returns {string[]} */
export function enumeratePatchAiBases(options = {}) {
  /** @type {Set<string>} */
  const keys = new Set();
  /** @type {string[]} */
  const out = [];
  const discover = options.discover === true;
  /** @param {string | null} p */
  const add = (p) => {
    if (!p) return;
    const n = path.normalize(p);
    if (!isAiBase(n)) return;
    // M37:realpath 归一化,避免 symlink / junction 两条路径打成两套。
    // 第 4 轮 P2：fs 是 hostFs 包装，上面不一定有 realpathSync.native（会抛 TypeError 被吞、去重失效）。
    // 直接用真实磁盘 nodeFs，与本文件其它直连先例一致。
    let real = n;
    try { real = nodeFs.realpathSync.native(n); } catch { try { real = nodeFs.realpathSync(n); } catch { /* 保持 n */ } }
    const k = String(real).replace(/\\/g, "/").toLowerCase();
    if (keys.has(k)) return;
    keys.add(k);
    out.push(n);
  };
  /* 已记录的宿主必须参与枚举：gatherState / revert 都走 findAiBase()，它会读
     上次记录的宿主；而这里以前只看"发现"路径。结果是某些环境（proot / 免安装布局）
     下 apply 一个宿主都找不到、点了没反应，revert 却能工作。
     记录值同样要过 isAiBase 与备份副本判定，不能因此把补丁打到备份上。 */
  const recorded = (() => { try { return recordedAiBase(); } catch { return ""; } })();
  if (recorded && !isBackupCopyAiBase(recorded)) add(recorded);
  add(findAiBaseWeb());
  add(findAiBaseDesktop());
  for (const root of desktop.listDesktopPackageRoots({ discover })) add(root);
  const env = String(process.env.DSH_BASE || "").trim();
  if (env) add(path.normalize(env));
  add(findAiBaseFromDshHome(findDshHome()));
  return out;
}

/**
 * 安装器打补丁时会把宿主复制到 %TEMP%/bkhost-* 做暂存，副本里同样有
 * app/dsh/node_modules/@deepseek-ai，形状和真宿主一模一样。
 * 兜底扫描一旦先撞到它，findAiBase 就指向"某次安装的临时副本"，
 * 表现为 CLI 状态显示"0 已落地"，而真宿主其实是 71/82。
 */
/** @param {string | null} p @returns {"matrix" | "bkhost" | "release" | "temp" | null} */
function stagingKindOf(p) {
  /* 返回 null 表示"不是暂存"；否则返回类型，便于 CLI 说清是哪种副本。 */
  if (!p) return null;
  /** @param {string} s @returns {string} */
  const norm = (s) => String(s || "").replace(/\\/g, "/").toLowerCase();
  const s = norm(p);
  let tmp = "";
  try { tmp = norm(os.tmpdir()); } catch { tmp = ""; }
  if (/\/purge-ultra-matrix-cache\//.test(s)) return "matrix";   // scripts/matrix.mjs 拉包组装的多版本预检缓存
  if (/\/bkhost-[^/]+\//.test(s)) return "bkhost";           // 安装器打补丁时的宿主暂存
  if (/\/purge-ultra-rel-[^/]+\//.test(s)) return "release";     // release.mjs 打包暂存
  if (tmp && s.startsWith(tmp + "/")) return "temp";
  if (/\/temp\//.test(s) || /\/tmp\//.test(s)) return "temp";
  return null;
}

/** @param {string | null} p @returns {boolean} */
function isTempStagingAiBase(p) {
  return stagingKindOf(p) !== null;
}

/* 上次真正写入过的宿主（面板/CLI 应用时盖的指纹）。 */
export function recordedAiBase() {
  try {
    const fp = path.join(stateDir(findDshHome()), "host-fingerprint.json");
    const j = JSON.parse(fs.readFileSync(fp, "utf8"));
    return String(j && j.aiBase ? j.aiBase : "");
  } catch { return ""; }
}

/* 备份/实验副本不是可应用宿主：dsh-backup-*、asar-extract、*.bak、asar-lab。 */
/** @param {string | null} p @returns {boolean} */
export function isBackupCopyAiBase(p) {
  const n = String(p || "").replace(/\\/g, "/").toLowerCase();
  return /\/dsh-backup|asar-extract|\/asar-lab\/|\.bak\//.test(n);
}

/* E-03：测试/临时 fixture 目录不是可应用宿主。临时宿主根的备份不得写进真实
   DSH_HOME 的备份历史（backup-history）或备份索引（backup-index.json）——否则
   自检脚本在未显式配置 DSH_HOME 时，会把 Temp fixture 的 .bak 批次和索引条目
   写进生产 ~/.dsh，挤掉真实历史基线。判据与 install.mjs looksLikeDshInstall 的
   临时目录规则保持一致：路径含 Temp/tmp 段、且不在 DSH 安装树内。 */
/** @param {string | null} p @returns {boolean} */
export function isTemporaryHostRoot(p) {
  const n = String(p || "").replace(/\\/g, "/");
  if (!n) return false;
  return /(^|\/)(Temp|tmp)(\/|$)/i.test(n) && !/\/DSH\//i.test(n);
}

export function findAiBase() {
  return remember("ai", () => {
    /* 显式指定优先：CLI（surface=web）在桌面机器上独立运行时，除了 DSH_BASE
       没有别的可靠线索，所以 --ai-base / DSH_BASE 必须最先认。 */
    const envBase = String(process.env.DSH_BASE || "").trim();
    if (envBase) {
      /* DSH_BASE 是**显式覆盖**：设了就必须认，或者明确报错。
         以前写成「合法才认，不合法就静默往下走」，于是指向沙箱副本时会被判不合法、
         然后回落到真宿主 —— 只读意图的调用方照样改掉整个 /opt/dsh（审查实测撞了 126 个文件）。 */
      if (isAiBase(envBase)) return path.normalize(envBase);
      throw new Error(`DSH_BASE 指向的目录不是有效的宿主目录（缺 @deepseek-ai/* 结构）：${envBase}。请修正或取消该环境变量，不要静默回落到其它宿主。`);
    }

    const surfaceIsDesktop = adapterFor(detectSurface()) === "desktop";

    /* CLI（web surface）在本机独立跑时，web 侧启发式会命中旧的解包备份
       （dsh-backup 下的 asar-extract），拿它算状态会得到一堆假的"文件缺失"。
       桌面宿主内不这么做：当前进程所在安装才是权威，避免把补丁打到另一份。 */
    if (!surfaceIsDesktop) {
      const recorded = recordedAiBase();
      if (recorded && isAiBase(recorded) && !isBackupCopyAiBase(recorded)) return path.normalize(recorded);
    }

    /* 备份副本（dsh-backup / asar-extract / *.bak）不是可应用宿主：
       拿它算状态会报出一堆假的「文件缺失」，而且 --apply 会真的往备份里打补丁。
       以前这道闸只加在 recordedAiBase 分支上，自动探测命中的结果照样能过。 */
    /** @param {string | null} p @returns {string | null} */
    const rejectIfBackupCopy = (p) => {
      if (!p) return p;
      if (!isBackupCopyAiBase(p)) return p;
      try {
        (/** @type {typeof globalThis & {__purgeUltraAiBaseIsBackupCopy?: string}} */ (globalThis)).__purgeUltraAiBaseIsBackupCopy = p;
      } catch { /* ignore */ }
      return null;
    };

    const picked = rejectIfBackupCopy(surfaceIsDesktop ? findAiBaseDesktop() : findAiBaseWeb());
    if (picked && !isTempStagingAiBase(picked)) return picked;

    /* web 侧撞到暂存（或什么都没找到）时，按桌面安装布局再找一次；
       桌面适配器给的本来就是真宿主，不用再兜。 */
    if (!surfaceIsDesktop) {
      try {
        const desktopHit = rejectIfBackupCopy(findAiBaseDesktop());
        if (desktopHit && !isTempStagingAiBase(desktopHit)) return desktopHit;
      } catch { /* ignore */ }
    }

    /* 只剩暂存副本（%TEMP% 的 bkhost / matrix / release 暂存）：**不再降级使用**。
       拿它算补丁状态会给出错误数字 —— 实测 matrix 缓存让 status 报 63/82，真宿主是 68/82。
       这里明确返回 null，把副本类型记到全局供 CLI 说明；调试时可设
       PURGE_ULTRA_ALLOW_STAGING_AIBASE=1 临时放行。 */
    const kind = stagingKindOf(picked);
    if (kind) {
      try {
        (/** @type {typeof globalThis & {__purgeUltraAiBaseIsStaging?: string, __purgeUltraAiBaseStagingPath?: string}} */ (globalThis)).__purgeUltraAiBaseIsStaging = kind;
        (/** @type {typeof globalThis & {__purgeUltraAiBaseIsStaging?: string, __purgeUltraAiBaseStagingPath?: string}} */ (globalThis)).__purgeUltraAiBaseStagingPath = /** @type {string} */ (picked);
      } catch { /* ignore */ }
      if (String(process.env.PURGE_ULTRA_ALLOW_STAGING_AIBASE || "") === "1") return picked;
    }
    return null;
  });
}

/* 兜底扫描预算：无宿主环境（容器 / CI / 手机 proot 异常布局）里 $HOME 常有十万级目录，
   实测单次扫描 94 s。给默认上限（8 s / 2 万目录），命中即返回 null，避免把启动与 CI 卡死。
   非标准布局确实需要扫得更深时：DSH_AIBASE_SCAN_MAXMS / DSH_AIBASE_SCAN_MAXDIRS。 */
/** @returns {{deadline:number,maxDirs:number,dirs:number}} */
export function aiBaseScanBudget() {
  /** @param {string | undefined} v @param {number} d @returns {number} */
  const pick = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
  return {
    deadline: Date.now() + pick(process.env.DSH_AIBASE_SCAN_MAXMS, 8000),
    maxDirs: pick(process.env.DSH_AIBASE_SCAN_MAXDIRS, 20000),
    dirs: 0,
  };
}

/** @param {string} root @param {string} needle @param {number} depth @param {Set<string>} [visited] @param {number | null} [rootDev] @param {{deadline:number,maxDirs:number,dirs:number}} [budget] @returns {string | null} */
export function findAiBaseRecursive(root, needle, depth, visited, rootDev, budget) {
  if (depth > 6) return null;
  if (budget) {
    if (budget.dirs >= budget.maxDirs || Date.now() > budget.deadline) return null;
    budget.dirs += 1;
  }
  // H21:realpath + Set 防 symlink 循环,否则 pnpm/junction 环会把栈打爆。
  const seen = visited || new Set();
  /** @type {string} */
  let real;
  // 第 4 轮 P2：同 2508，hostFs 无 .native，改走真实 nodeFs。
  try { real = (typeof nodeFs.realpathSync.native === "function" ? nodeFs.realpathSync.native(root) : nodeFs.realpathSync(root)); } catch { real = root; }
  const key = String(real).replace(/\\/g, "/").toLowerCase();
  if (seen.has(key)) return null;
  seen.add(key);
  // #91:第一次调用记下根设备号,之后 readdir 下钻时不跨设备 — 云盘/NFS/SMB 每层 readdir
  // 是一次网络往返,挂载点下有巨型目录树(如 macFUSE CloudDrive)会把 apply() 挂死永不返回。
  if (rootDev === undefined) {
    try { rootDev = fs.statSync(root).dev; } catch { rootDev = null; }
  }
  /** @type {import('node:fs').Dirent[]} */
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const child = path.join(root, e.name);
    // #91:跨挂载点不下钻 — 本盘枚举几千个本地目录没问题,踩进云盘就卡死
    // F15:Windows 上跨设备只可能发生在 reparse point(符号链接 / junction / 卷挂载点)上,
    // 普通子目录逐个 statSync 取 dev 是纯浪费 —— 6 万个目录约 7.2 s,占兜底扫描的一半开销。
    // 非 Windows 的挂载点不是符号链接,原判定保留。
    if (rootDev !== null && (process.platform !== "win32" || e.isSymbolicLink())) {
      /** @type {number} */
      let childDev;
      try { childDev = fs.statSync(child).dev; } catch { continue; }
      if (childDev !== rootDev) continue;
    }
    if (e.name === "node_modules") {
      const nestedHit = path.join(root, needle);
      if (isAiBase(nestedHit)) return path.normalize(nestedHit);
      const flatHit = path.join(root, "node_modules", "@deepseek-ai");
      if (isAiBase(flatHit)) return path.normalize(flatHit);
      if (isPnpmNodeModules(path.join(root, "node_modules"))) {
        const pnpmHit = firstAiBase(pnpmHoistAiBases(root));
        if (pnpmHit) return pnpmHit;
      }
    }
    const sub = /** @type {string | null} */ (findAiBaseRecursive(child, needle, depth + 1, seen, rootDev, budget));
    if (sub) return sub;
  }
  return null;
}

export { stagingKindOf, isTempStagingAiBase, findAiBaseDesktop, findAiBaseWeb, pathIsUnder };
