#!/usr/bin/env node
/** @typedef {{[key:string]:unknown, name?:unknown, version?:unknown, dshTarget?:unknown, dshTargetMax?:unknown, dshExperimentalUpTo?:unknown, dshVerifiedHosts?:unknown, dshBuildCommit?:unknown, dependencies?:Record<string,string>, devDependencies?:Record<string,string>, dsh?:{profile?:{bundles?:unknown[]}}}} PackageJson */
/** @typedef {{files?:Record<string,string>}} InstallManifest */
/** @typedef {{ok:boolean,bundles:unknown[],hasPurge:boolean,mtime:number}} ProfileScore */
/** @typedef {ProfileScore & {name:string,dir:string}} ProfileCandidate */
/** @typedef {(progress:{done:number,total:number})=>void} ProgressFn */
/** @typedef {{status:string,patch_id:string|number,applied?:number,already?:number,missing?:number,notFound?:number,anchor?:string}} PatchResultRow */
/**
 * purge-ultra 安装器
 *
 *   node install.mjs                 # 自动探测 profile 并安装
 *   node install.mjs --profile desktop
 *   node install.mjs --dry-run       # 只看计划，不写任何文件
 *   node install.mjs --remove        # 从 profile 摘除（不删宿主补丁）
 *   node install.mjs --remove --purge # 顺便删掉插件源目录
 *
 * 探测顺序：
 *   1. --profile 指定
 *   2. DSH_PROFILE 环境变量
 *   3. 扫 $DSH_HOME/profiles/*，挑 bundles 里含 @deepseek-ai/dsh-base 且最近改过的那个
 *   4. 都没有才回退到 web
 */
import { installVersion, switchVersion, pruneVersions, renderVersionStatus } from "./lib/version-store.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync as hiddenSpawnSync } from "./lib/child-process-hide.mjs";
import { isInstallExcluded } from "./lib/install-exclude.js";
import { compareVersions } from "./lib/version.js";
import { isAboveVersionLimit, satisfiesTarget } from "./lib/install/version-gates.js";

/* profile 相关的校验错误是「用户该自己修的文件」，不该打成裸栈 ——
   以前 `{"dependencies":"oops"}` 会抛 TypeError: Cannot create property ...
   on string 'oops' 直接把栈甩给用户，看不出要改哪里。
   必须注册在最前面：后面的 await 里抛错时，末尾再注册就来不及了。 */
process.on("uncaughtException", (e) => {
  const msg = String((e && (/** @type {{message?:string}} */ (e)).message) || e);
  if (/^profile 的 package\.json/.test(msg)) {
    console.error("");
    console.error("[ERROR] " + msg);
    process.exit(1);
  }
  console.error("[dsh-kernel] error:", msg);
  process.exit(1);
});
import cryptoModule from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

/** @param {string} p @returns {string} */
const resolveExisting = (p) => {
  const abs = path.resolve(String(p || ""));
  try { return fs.realpathSync(abs); } catch { return abs; }
};
const HERE = resolveExisting(path.dirname(fileURLToPath(import.meta.url)));
const PKG = "dsh-purge-ultra";
/* M7（第 3 轮审查）：profile 的 package.json 必须原子写 —— 以前是裸 writeFileSync，
   断电/崩溃留半截 JSON，下次 --remove 连解析都过不了就直接中止。
   同目录写 tmp 再 rename，Windows/Unix 都是同一目录内的原子替换。 */
/** @param {string} fp @param {string} content */
function writeFileAtomic(fp, content) {
  const tmp = fp + ".tmp-" + process.pid + "-" + Date.now();
  try {
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, fp);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}
const argv = process.argv.slice(2);
const DRY = argv.includes("--dry-run");
const REMOVE = argv.includes("--remove") || argv.includes("--uninstall"); /* --uninstall 作别名 */
const PURGE = argv.includes("--purge");
/* --purge-backups：连集中备份（唯一的宿主回滚源）一起删。默认保留。 */
const PURGE_BACKUPS = argv.includes("--purge-backups");
/* r7fix3：--purge 被兄弟 profile 引用时会硬拦；给一个显式出口。 */
const FORCE_PURGE = argv.includes("--force-purge");
/* --bootstrap：装完顺手把"能自动做的"都做了（工具链 + 知识库），并列出还差的两步。 */
const argBootstrap = argv.includes("--bootstrap");
const argNoToolkit = argv.includes("--no-toolkit");
const argNoPocs = argv.includes("--no-pocs");

/* --token：打印破坏性路由的带外令牌（与 bin/purge-ultra.js --token 同源同文件）。 */
if (process.argv.slice(2).includes("--token")) {
  try {
    /* 必须和 bin/purge-ultra.js 与服务器端 routeTokenOf() 用同一套解析。
       首选包内 lib/core.js 的 findDshHome（服务器端就是它）；拿不到再退回
       DSH_HOME → ~/.dsh。以前这里写 `|| HOME`，DSH_HOME 未设时落到
       $HOME/purge-ultra（少了 .dsh），令牌服务器根本不认，用户粘进去永远 403。 */
    let home = "";
    try {
      /* Windows: C:\... 直接塞进 import() 会抛 ERR_UNSUPPORTED_ESM_URL_SCHEME，
         异常被下面的 catch 吞掉 → home 退回 ~/.dsh，令牌写进服务端不读的目录，
         面板的 apply/revert 就永远 403。与 1174 行同一写法。 */
      const coreMod = await import(pathToFileURL(path.join(HERE, "lib", "core.js")).href);
      if (typeof coreMod.findDshHome === "function") home = coreMod.findDshHome();
    } catch { /* 包内 core 不可用就退回手算 */ }
    if (!home) home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
    const dir = path.join(home, "purge-ultra");
    fs.mkdirSync(dir, { recursive: true });
    const fp = path.join(dir, "routes.token");
    let tok = "";
    try { tok = String(fs.readFileSync(fp, "utf8")).trim(); } catch { /* 还没有 */ }
    if (!tok || tok.length < 32) {
      tok = cryptoModule.randomBytes(24).toString("hex");
      fs.writeFileSync(fp, tok + "\n", { mode: 0o600 });
    }
    console.log(tok);
    console.error("（写入 " + fp + "，权限 0600）");
    process.exit(0);
  } catch (e) {
    console.error("生成令牌失败：" + (/** @type {{message?:string}} */ (e)).message);
    process.exit(1);
  }
}

/* P1-1：--help 与未知参数以前一律静默忽略——`node install.mjs --help` 会直接开始安装，
   拼错的参数也一样。安装是不可逆动作，先在这里挡住。 */
const HELP_FLAGS = new Set(["--help", "-h"]);
const INSTALL_KNOWN_FLAGS = new Set([
  "--help", "-h", "--profile", "--ai-base", "--dry-run", "--remove", "--uninstall",
  "--purge", "--purge-backups", "--force-purge", "--bootstrap", "--no-toolkit", "--no-pocs", "--force", "--strict", "--test-fault",
  /* 版本仓：--keep-versions N 保留旧版本；--rollback <版本> 切回；--versions 只看状态 */
  "--keep-versions", "--rollback", "--versions",
  /* 兄弟 profile 清理开关。之前忘了登记 —— 而 --force-purge 自己打印的
     修复指引正是这条命令，等于自己指的路自己堵死（exit 2）。 */
  "--purge-siblings",
  /* 破坏性路由的带外令牌：面板提示里会用到，必须真存在。 */
  "--token",
]);
/* 裸 help 只在整个命令就是 `node install.mjs help` 时算帮助；
   混在其它参数里（--profile web help / --ai-base help）按未知参数报错，
   以前会被 HELP_FLAGS 命中直接打印帮助退出、静默不安装。 */
if (argv.some((a) => HELP_FLAGS.has(a)) || (argv.length === 1 && argv[0] === "help")) {
  printInstallHelp();
  process.exit(0);
}
/* 带值参数可以用 `--x=y`；布尔开关不行 —— 以前 --dry-run=1 能过白名单，
   但 argv.includes("--dry-run") 为 false，于是"演练"直接变成真实安装。 */
/* 第 6 轮 B6：--dest 已从名单里摘掉 —— 它既不在已知开关里，也没有任何代码读它，
   留着只会让 `--dest=x` 绕过第一道白名单、再被第二道拒掉，报错指向莫名其妙。
   要装到别处只认 DSH_HOME（findHome）这一条路。 */
const INSTALL_VALUE_FLAGS = new Set(["--profile", "--ai-base", "--keep-versions", "--rollback"]);
const badEqFlags = argv.filter((a) => a.startsWith("--") && a.includes("=") && !INSTALL_VALUE_FLAGS.has(a.split("=")[0]));
if (badEqFlags.length > 0) {
  console.error("[ERROR] 这些开关不接受 `=值` 写法：" + badEqFlags.join(" "));
  console.error("  布尔开关只写参数本身，例如：node install.mjs --dry-run");
  process.exit(2);
}
/* 版本仓参数（#14）。默认关闭，不影响现有行为。 */
const KEEP_VERSIONS_ARG = (() => {
  const i = argv.indexOf("--keep-versions");
  const raw = i >= 0 ? argv[i + 1] : (argv.find((a) => a.startsWith("--keep-versions=")) || "").split("=")[1];
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 0;
})();
const ROLLBACK_TO = (() => {
  const i = argv.indexOf("--rollback");
  const raw = i >= 0 ? argv[i + 1] : (argv.find((a) => a.startsWith("--rollback=")) || "").split("=")[1];
  return String(raw || "").trim();
})();

const unknownFlags = argv.filter((a) => /^-{1,2}[^\s]/.test(a) && !INSTALL_KNOWN_FLAGS.has(a.split("=")[0]));
if (unknownFlags.length > 0) {
  console.error("[ERROR] 无法识别的参数：" + unknownFlags.join(" "));
  console.error("  用 node install.mjs --help 看可用参数。");
  process.exit(2);
}
/* 裸词参数：install.mjs 没有位置参数，任何不以 - 开头的词只能是带值旗标的值。
   `--profile web help` 里的 help 以前被静默忽略，用户以为会装/会显示帮助；
   现在按未知参数报错，别静默吞。 */
{
  const bareUnknown = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("-")) continue;
    const prev = argv[i - 1];
    const prevIsValueFlag = prev !== undefined && !prev.includes("=") && INSTALL_VALUE_FLAGS.has(prev);
    if (!prevIsValueFlag) bareUnknown.push(a);
  }
  if (bareUnknown.length > 0) {
    console.error("[ERROR] 无法识别的参数：" + bareUnknown.join(" "));
    console.error("  用 node install.mjs --help 看可用参数。");
    process.exit(2);
  }
}

/* S2：组合参数校验。--purge/--purge-backups 只在 --remove 分支里被读取，
   裸着传会被静默忽略、然后走完整安装——用户以为在卸载，实际在装，还可能覆盖现场。 */
if ((PURGE || PURGE_BACKUPS || FORCE_PURGE) && !REMOVE) {
  console.error("[ERROR] --purge / --purge-backups / --force-purge 只能配合 --remove 使用");
  console.error("  例：node install.mjs --remove --purge");
  console.error("  例：node install.mjs --remove --purge --purge-backups");
  process.exit(2);
}
/* r7fix5：--force-purge 只在 --purge 分支里被读取，裸着传等于没生效。 */
/* --purge-backups 只在 PURGE 分支里被读。不带 --purge 时它什么也不做，
   以前是静默退出 0，用户以为连密钥备份一起删了。 */
if (PURGE_BACKUPS && !PURGE) {
  console.error("[ERROR] --purge-backups 只能配合 --remove --purge 使用（单独传它不会删任何东西）");
  console.error("  例：node install.mjs --remove --purge --purge-backups");
  process.exit(2);
}
if (FORCE_PURGE && !PURGE) {
  console.error("[ERROR] --force-purge 只能配合 --remove --purge 使用");
  console.error("  例：node install.mjs --remove --purge --force-purge");
  process.exit(2);
}
/* 同理：--no-toolkit / --no-pocs 只在 --bootstrap 分支里被读取。 */
if ((argNoToolkit || argNoPocs) && !argBootstrap) {
  console.error("[ERROR] --no-toolkit / --no-pocs 只能配合 --bootstrap 使用");
  console.error("  例：node install.mjs --bootstrap --no-toolkit");
  process.exit(2);
}
function printInstallHelp() {
  console.log([
    "purge-ultra 安装器 / installer",
    "",
    "用法 / usage:",
    "  node install.mjs                  自动探测 profile 并安装",
    "  node install.mjs --profile web    指定 profile（desktop / web）",
    "  node install.mjs --dry-run        只看计划，不写任何文件",
    "  node install.mjs --remove         从 profile 摘除（不动已打的宿主补丁）",
    "  node install.mjs --remove --purge 摘除并删掉插件目录与状态目录",
    "",
    "参数:",
    "  --profile <name>   目标 profile；= 写法也认（--profile=web）",
    "  --ai-base <path>   宿主的 @deepseek-ai 目录，跳过自动探测（= 写法也认）",
    "  --dry-run          不写任何文件",
    "  --remove           卸载插件（--uninstall 同义）",
    "  --purge            配合 --remove：删插件目录与状态目录（保留宿主回滚源）",
    "  --purge-backups    配合 --purge：连集中备份（唯一的宿主回滚源）一起删",
  "  --force-purge      配合 --remove --purge：其他 profile 仍引用时也删共享插件树（会把它们弄成悬空）",
    "  --force            跳过包完整性/版本窗口校验（危险）",
    "  --strict           严格模式：清单外文件、版本窗口越界都直接拦",
    "  --bootstrap        装完补齐工具链与知识库",
    "  --no-toolkit       配合 --bootstrap：不装工具链",
    "  --no-pocs          配合 --bootstrap：不拉知识库",
    "  --keep-versions <n> 保留最近 n 个已装版本（默认不保留；装了才能 --rollback）",
    "  --rollback <ver>   把挂载点切回版本仓里的某个版本（不重装、不动 profile）",
    "  --versions         只看版本仓状态",
    "  -h, --help         显示本帮助",
  ].join("\n"));
}

/* r7fix2 L2：重复给 --profile 时以前静默用第一个（install.ps1 的 -Profile 会被 -Args 里的值吞掉）。 */
{
  const given = argv.filter((a) => a === "--profile" || a.startsWith("--profile=")).length;
  if (given > 1) {
    console.error("[ERROR] --profile 只能给一次（收到 " + given + " 次）。");
    console.error("  例：node install.mjs --profile desktop");
    process.exit(2);
  }
}

const argProfile = (() => {
    /* 支持 --profile=x 与 --profile x；缺值时明确报错，不再静默退回自动探测
     （那会让用户以为指定了目标，实际装到别的 profile）。 */
  const eq = argv.find((a) => a.startsWith("--profile="));
  if (eq) {
    const v = eq.slice("--profile=".length).trim();
    /* `--profile=` 空值以前静默退回自动探测：用户以为指定了目标，实际装到「唯一挂着 dsh-base 的
       那个 profile」。与 `--profile` 缺值同口径，直接报错。 */
    if (!v) throw new Error("--profile= 缺少值（例：--profile=web）");
    return v;
  }
  const i = argv.indexOf("--profile");
  if (i >= 0) {
    const v = argv[i + 1];
    if (!v || v.startsWith("--")) throw new Error("--profile 缺少值（例：--profile desktop）");
    return v;
  }
  return process.env.DSH_PROFILE || "";
})();

/** @param {...unknown} a */
const log = (...a) => console.log(...a);

const FORCE = argv.includes('--force');
const STRICT = argv.includes("--strict");

/* 版本比较统一走 lib/version.js（唯一实现）。这里不再自留 parseVer/cmpVer：
   两套比较器曾各修各的（预发布段拆分口径不同、坏版本 fail-open vs fail-closed 不一致）。 */

/** 这个 aiBase 所属的安装是否真的像 DSH（有 dsh/package.json 或 resources/app/lib/main.js）。 */
/** @param {string|null|undefined} aiBase @returns {boolean} */
function looksLikeDshInstall(aiBase) {
  if (!aiBase) return false;
  const norm = path.normalize(aiBase);
  /* 临时目录 / 回收站 / 我们自己的组装树：一律不当宿主，避免改错文件 */
  if (/[\\/](Temp|tmp)[\\/]/i.test(norm) && !/[\\/]DSH[\\/]/i.test(norm)) return false;
  const install = path.resolve(aiBase, "..", "..", "..");
  const probes = [
    path.join(install, "dsh", "package.json"),
    path.join(install, "lib", "main.js"),
    path.join(install, "package.json"),
  ];
  return probes.some((f) => fs.existsSync(f));
}

/** @param {string|null|undefined} aiBaseGuess */
function resolveHostAppDir(aiBaseGuess) {
  const cands = [];
  if (aiBaseGuess) cands.push(aiBaseGuess);
  if (process.env.DSH_BASE) cands.push(process.env.DSH_BASE);
  if (process.env.DSH_AI_BASE) cands.push(process.env.DSH_AI_BASE);
  try { const g = findElectronAiBase(); if (g) cands.push(g); } catch { /* ignore */ }
  for (const c of cands) {
    if (!c) continue;
    const appDir = path.resolve(c, '..', '..', '..');
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
      if (pkg && pkg.name) return { appDir, pkg };
    } catch { /* next */ }
  }
  return null;
}

/** @param {string} dir @param {boolean} [strict] */
function verifyManifest(dir, strict = false) {
  const fp = path.join(dir, 'MANIFEST.json');
  if (!fs.existsSync(fp)) return { ok: false, missing: true, checked: 0, bad: [], error: '缺少 MANIFEST.json（可能是 npm pack 漏了 files，或下载不完整）' };
  /** @type {InstallManifest} */
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (e) {
    return { ok: false, skipped: false, checked: 0, bad: ['MANIFEST.json 解析失败: ' + (e && (/** @type {{message?:string}} */ (e)).message)] };
  }
  const crypto = require2crypto();
  /** @type {string[]} */
  const bad = [];
  let checked = 0;
  const listed = new Set(Object.keys(manifest.files || {}));
  for (const [rel, want] of Object.entries(manifest.files || {})) {
    const f = path.join(dir, rel);
    if (!fs.existsSync(f)) { bad.push(rel + '（缺失）'); continue; }
    const got = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    checked += 1;
    if (got !== String(want).toLowerCase()) bad.push(rel + '（内容不符）');
  }
  /* 反向也要查：清单只列了"该有的"，多出来的文件以前一律放过 ——
     往包里塞一个新文件，完整性校验照样报"通过"。 */
  /** @type {string[]} */
  /** @type {string[]} */
  const extra = [];
  /** @param {string} d @param {string} [rel] */
  const walk = (d, rel = '') => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = (rel ? rel + '/' : '') + e.name;
      if (!rel && (e.name === '.git' || e.name === 'node_modules')) continue;
      if (e.name === 'debug.log') continue;
      if (e.isDirectory()) { walk(path.join(d, e.name), r); continue; }
      if (r === 'MANIFEST.json') continue;
      if (!listed.has(r)) extra.push(r);
    }
  };
  try { walk(dir); } catch { /* 列目录失败就当没有多余文件 */ }
  /* 清单外文件默认只警告（用户自己往目录里放过东西是常事），加 --strict 才拦。
     注意 verifyManifest 校验的永远是安装器自己所在的那棵树。 */
  if (strict && extra.length) {
    for (const rel of extra.slice(0, 8)) bad.push(rel + '（清单里没有）');
    if (extra.length > 8) bad.push(`…另有 ${extra.length - 8} 个清单外文件`);
  }
  return { ok: bad.length === 0, skipped: false, checked, bad, extra: extra.length };
}

function require2crypto() {
  // 顶部已 import fs/path；crypto 单独拿，避免影响原有导入顺序。
  return cryptoModule;
}
/** @param {string} s */
const done = (s) => log("  ✓ " + s);
/** @param {string} s */
const warn = (s) => log("  ! " + s);
/** @param {string} s */
const say = (s) => log("  · " + s);

function findHome() {
  /* 第 4 轮 P2：DSH_HOME 指向还不存在的目录时，以前被静默忽略（因为带了 existsSync），
     用户以为装到了指定位置，实际落在 ~/.dsh。显式给了就用它，并说一句会自动创建。 */
  const envHome = String(process.env.DSH_HOME || "").trim();
  if (envHome) {
    if (!fs.existsSync(envHome)) warn(`DSH_HOME=${envHome} 还不存在，按这个路径安装（会自动创建）`);
    return envHome;
  }
  for (const c of [path.join(os.homedir(), ".dsh"), path.join(os.homedir(), "AppData", "Roaming", ".dsh")]) {
    if (fs.existsSync(c)) return c;
  }
  return path.join(os.homedir(), ".dsh");
}

const HOME = resolveExisting(findHome());
const PLUGINS = path.join(HOME, "plugins");
const DEST = path.join(PLUGINS, PKG);

/** 一个 profile 目录算“活的”：有 package.json，且 bundles 里挂着宿主基础包。 */
/** @param {string} dir @returns {ProfileScore|null} */
function profileScore(dir) {
  try {
    /* strip BOM：编辑器存 UTF-8 BOM 的 package.json 在 JSON.parse 下会抛
       "Unexpected token \uFEFF"，于是这份 profile 在自动探测里**完全隐形**
       （实测：BOM 的 desktop profile 被跳过，插件静默装到 web）。 */
    const raw = fs.readFileSync(path.join(dir, "package.json"), "utf8").replace(/^\uFEFF/, "");
    const pj = /** @type {PackageJson} */ (JSON.parse(raw));
    const bundles = pj?.dsh?.profile?.bundles || [];
    const base = bundles.some((b) => String(b).includes("dsh-base"));
    const hasPurge = Object.keys(pj && pj.dependencies || {}).includes(PKG);
    const mtime = fs.statSync(path.join(dir, "package.json")).mtimeMs;
    return { ok: base, bundles, hasPurge, mtime };
  } catch { return null; }
}

  /* 第 4 轮 P2：--dry-run 以前绕过 assertExplicitProfile，对不存在的 profile 也报「预演成功」。
     预演同样要说实话，存在性校验照做（只是不做写入）。 */
  if (!argv.includes("--remove") && !argv.includes("--uninstall")) assertExplicitProfile();
  else if (argProfile) assertProfileContained(path.join(HOME, "profiles", argProfile));
function pickProfile() {
  const root = path.join(HOME, "profiles");
  /** @type {string[]} */
  let names = [];
  try {
    names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch { return { name: "web", dir: path.join(root, "web"), why: "profiles 目录不存在，按默认 web 处理" }; }

  if (argProfile) {
    const dir = path.join(root, argProfile);
    return { name: argProfile, dir, why: "--profile 指定" };
  }

  /** @type {ProfileCandidate[]} */
  const cands = /** @type {ProfileCandidate[]} */ (/** @type {unknown} */ (names.map((n) => {
    const dir = path.join(root, n);
    const s = profileScore(dir);
    return s ? { name: n, dir, ...s } : null;
  }).filter(Boolean))).filter((x) => x.ok);

  if (cands.length === 0) {
    return { name: "web", dir: path.join(root, "web"), why: "没有找到挂着 dsh-base 的 profile，按默认 web 处理" };
  }
  cands.sort((a, b) => (/** @type {number} */ (/** @type {unknown} */ (b.hasPurge)) - /** @type {number} */ (/** @type {unknown} */ (a.hasPurge))) || (b.mtime - a.mtime));
  const picked = cands[0];
  const others = cands.slice(1).map((c) => c.name);
  return {
    name: picked.name,
    dir: picked.dir,
    why: cands.length === 1
      ? "唯一挂着 dsh-base 的 profile"
      : `多个候选（${cands.map((c) => c.name).join(", ")}），选了${picked.hasPurge ? "已装过本插件且" : ""}最近修改的`,
    others,
  };
}

/* r7 H2：扫描除当前 profile 外的所有 profile，找出仍引用本插件的。
   插件目录是共享物理树，只要还有一个 profile 在用，--purge 就不能删它。
   三种引用都算：dependencies、dsh.profile.bundles、node_modules 挂载；
   兄弟 profile 的 package.json 读不出来/解析失败时 fail-closed（无法确认就先拦）。 */
/** @param {string} exceptName */
function profilesStillUsing(exceptName) {
  const root = path.join(HOME, "profiles");
  /** @type {string[]} */
  let names = [];
  try {
    names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch { return []; }
  /** @type {Array<{name:string,reason:string}>} */
  const users = [];
  for (const name of names) {
    if (name === exceptName) continue;
    const dir = path.join(root, name);
    let referenced = false;
    let reason = "";
    let pjOk = false;
    try {
      const pj = /** @type {PackageJson} */ (JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8").replace(/^\uFEFF/, "")));
      pjOk = true;
      if (pj && typeof pj === "object" && !Array.isArray(pj)) {
        if (Object.keys(pj.dependencies || {}).includes(PKG)) { referenced = true; reason = "仍在 dependencies 中引用"; }
        if (Array.isArray(pj?.dsh?.profile?.bundles) && pj.dsh.profile.bundles.includes(PKG)) {
          referenced = true; reason = reason || "仍在 dsh.profile.bundles 中引用";
        }
      }
    } catch (e) {
      if (e && (/** @type {{code?:string,message?:string}} */ (e)).code !== "ENOENT") { users.push({ name, reason: "package.json 无法解析，无法确认是否引用" }); continue; }
    }
    try {
      if (fs.existsSync(path.join(dir, "node_modules", PKG))) {
        referenced = true; reason = reason || "node_modules 挂载仍在";
      }
    } catch { /* ignore */ }
    if (referenced) users.push({ name, reason: reason || "仍在引用" });
    else if (!pjOk) { /* ENOENT：无 package.json 又无挂载，不算使用者 */ }
  }
  return users;
}
/** 显式 --profile 不允许跑出 $DSH_HOME/profiles：以前只查"有没有 package.json"，
    于是 --profile ../../x 能写到 home 之外的任意目录（--remove 更是直接改别人文件）。
    第 6 轮 A8：只做 path.resolve 前缀比较挡不住软链/junction ——
    profiles\evil 是个指向 /tmp/outside 的链接时，写入会落到树外。
    所以：目标本身是软链直接拒；否则比"最近存在祖先的 realpath + 剩余段"。 */
/** @param {string} dir */
function assertProfileContained(dir) {
  const base = path.resolve(HOME, "profiles");
  const p = path.resolve(dir);
  /** @param {string} msg */
  const bail = (msg) => {
    console.error(`拒绝对 profile 目录外的东西动手：${msg}\n  profile 必须在 ${base} 之下，且不能是软链（symbolic link / junction）。`);
    process.exit(2);
  };
  if (!(p === base || p.startsWith(base + path.sep))) bail(p);
  try {
    if (fs.lstatSync(p).isSymbolicLink()) bail(`${p} 是软链`);
  } catch { /* 不存在就走下面的 realpath 拼接 */ }
  /** @param {string} target @returns {string} */
  const realish = (target) => {
    let cur = target;
    const rest = [];
    for (let i = 0; i < 40; i += 1) {
      if (fs.existsSync(cur)) break;
      rest.unshift(path.basename(cur));
      const up = path.dirname(cur);
      if (up === cur) break;
      cur = up;
    }
    try {
      const r = fs.realpathSync(cur);
      return rest.length ? path.join(r, ...rest) : r;
    } catch { return path.resolve(target); }
  };
  const rb = realish(base);
  const rp = realish(p);
  if (rp === rb || rp.startsWith(rb + path.sep)) return;
  bail(`${rp}（软链/symbolic 解析后）不在 ${rb} 内`);
}

/** 显式 --profile 必须是已存在的 DSH profile，否则报错（避免装到别人的 profile 里）。 */
function assertExplicitProfile() {
  if (!argProfile) return;
  const dir = path.join(HOME, "profiles", argProfile);
  assertProfileContained(dir);
  let ok = false;
  try {
    /* 与写入侧（后面的 strip BOM）口径一致：不 strip 的话，带 BOM 的 profile
       会被这里判成「不是 DSH profile」而 exit 2，同一份文件在 --remove 时却能读。 */
    const raw = fs.readFileSync(path.join(dir, "package.json"), "utf8").replace(/^\uFEFF/, "");
    const pj = JSON.parse(raw);
    ok = !!pj && typeof pj === "object" && !Array.isArray(pj);
  } catch { ok = false; }
  if (!ok) {
    console.error(`指定的 profile 不存在或不是 DSH profile：${dir}`);
    process.exit(2);
  }
}

const P = pickProfile();
const PROFILE = resolveExisting(P.dir);

log(`DSH_HOME   ${HOME}`);
log(`profile    ${P.name}  (${P.why})`);
log(`插件目录   ${DEST}`);
if (P.others?.length) warn(`其他 profile 没动：${P.others.join(", ")}（要一起装就加 --profile <name>）`);
if (DRY) log("(dry-run，不做任何写入)");

/* 中断安装会留下 *.tmp-<pid>；下次安装顺手清掉一小时前的遗骸（不碰正在跑的同伴）。 */
/** @param {string} dir */
function pruneStaleTmp(dir) {
  const parent = path.dirname(dir);
  const base = path.basename(dir) + ".tmp-";
  let names = [];
  try { names = fs.readdirSync(parent).filter((n) => n.startsWith(base)); } catch { return; }
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const n of names) {
    const fp = path.join(parent, n);
    try { if (fs.statSync(fp).mtimeMs < cutoff) fs.rmSync(fp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/* 只留最近一份 *.old-<ts>：每次安装都会留一份 4MB 的旧副本，不清理会无限堆积。 */
/** @param {string} dir */
function pruneOld(dir) {
  const parent = path.dirname(dir);
  const base = path.basename(dir) + ".old-";
  let names = [];
  try { names = fs.readdirSync(parent).filter((n) => n.startsWith(base)).sort(); } catch { return; }
  while (names.length > 1) {
    const victim = /** @type {string} */ (names.shift());
    try { fs.rmSync(path.join(parent, victim), { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/* 复制到安装目录时的排除规则见 lib/install-exclude.js（凭据/锁定/备份/台账不落地）。 */

/** @param {string} src @param {string} dst */
function copyDir(src, dst) {
  /* fn:copyDir-atomic —— 先拷到 dst.tmp，校验文件数，再把旧目录改名让位，最后 rename 就位。
     任何一步失败都不会留下"半残目录"，旧版本仍在*.old-<ts> 名下。 */
  const a = resolveExisting(src), b = resolveExisting(dst);
  if (a === b) return;
  if (b.startsWith(a + path.sep) || a.startsWith(b + path.sep)) {
    throw new Error("copyDir 拒绝执行：源与目标是嵌套关系（" + src + " ↔ " + dst + "）");
  }
  const tmp = dst + ".tmp-" + process.pid;
  const aside = dst + ".old-" + Date.now();
  /** @param {string} from @param {string} to @param {string} [relBase] @returns {number} */
  const copyInto = (from, to, relBase = "") => {
    fs.mkdirSync(to, { recursive: true });
    let n = 0;
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      const rel = relBase ? relBase + "/" + e.name : e.name;
      if (isInstallExcluded(rel, e.isDirectory())) continue;
      const s = path.join(from, e.name), d = path.join(to, e.name);
      if (e.isDirectory()) n += copyInto(s, d, rel);
      else { fs.copyFileSync(s, d); n += 1; }
    }
    return n;
  };
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  pruneStaleTmp(dst);
  /* fn:copyDir-rollback —— 中途任何一步失败都要把 tmp 清掉、把让位的旧目录搬回来，
     不留"新目录没就位、旧目录已搬走"的空窗。 */
  let movedAside = null;
  try {
    const srcCount = copyInto(src, tmp);
    if (srcCount === 0) throw new Error("copyDir：源目录为空，已放弃（" + src + "）");
    if (fs.existsSync(dst)) {
      try { fs.renameSync(dst, aside); movedAside = aside; }
      catch (e) {
        /* P0-2：改名失败（宿主占用/锁，EBUSY/EPERM）绝不能顺手 rmSync 删旧目录——
           删成功再就位失败则旧目录彻底消失、不可回滚。tmp 还没就位，此时中止是零损失。 */
        throw new Error(`旧目录无法让位（${(e && ((/** @type {{code?:string,message?:string}} */ (e)).code || (/** @type {{message?:string}} */ (e)).message)) || e}），已中止，未改动任何东西：${dst}`);
      }
    }
    fs.renameSync(tmp, dst);
  } catch (e) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    if (movedAside) {
      try { fs.renameSync(movedAside, dst); } catch { /* 尽力而为 */ }
    }
    throw e;
  }
  pruneOld(dst);
}

/** @param {string} src @param {string} dst */
function link(src, dst) {
  /* 危险点：dst 可能就是"正在运行的那份源码"（从 node_modules/<pkg> 里跑安装器时）。
     这里绝不递归删除任何真目录：链接只 unlink，真目录改名让位，且同路径/嵌套直接拒绝。 */
  const a = resolveExisting(src), b = resolveExisting(dst);
  if (a === b) return;
  if (b.startsWith(a + path.sep) || a.startsWith(b + path.sep)) {
    throw new Error("link 拒绝执行：源与目标是嵌套关系（" + src + " ↔ " + dst + "）");
  }
  /* fn:link-self-guard —— 从被挂载的目录里跑安装器时，dst 就是"正在运行的这份源码"：
     不 unlink、不改名、不删除，直接放弃接管（改名让位等于把跑着的本体搬走）。 */
  const running = path.resolve(HERE);
  try {
    const st = fs.lstatSync(dst);
    if (st.isDirectory() && !st.isSymbolicLink() && (running === b || running.startsWith(b + path.sep))) {
      /* 挂载点就是"正在运行的那份源码"：改名让位等于把跑着的本体搬走，直接放弃链接。 */
      warn("挂载点就是正在运行的插件目录，保持原样不接管：" + b);
      return;
    }
    if (st.isSymbolicLink()) {
      fs.unlinkSync(dst);                       /* 只拆链接本身 */
    } else if (st.isDirectory()) {
      const aside = dst + ".old-" + Date.now(); /* 真目录只改名，不删内容 */
      fs.renameSync(dst, aside);
      pruneOld(dst);
      say("已把已存在的目录改名让位：" + aside);
    } else {
      fs.rmSync(dst, { force: true });          /* 普通文件才删 */
    }
  } catch (e) {
    if (e && (/** @type {{code?:string,message?:string}} */ (e)).code !== "ENOENT") throw e;
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.symlinkSync(src, dst, "dir");
  } catch (e) {
    /* mklink 是 Windows 专有回退：非 Windows 上照着跑只会抛 cmd ENOENT，把真因埋掉。 */
    if (process.platform !== "win32") {
      throw new Error(`无法创建符号链接（${(/** @type {{code?:string,message?:string}} */ (e)).code || (/** @type {{message?:string}} */ (e)).message}）：${dst} → ${src}`);
    }
    execFileSync("cmd", ["/c", "mklink", "/J", dst, src], { stdio: "ignore", windowsHide: true });
  }
}

/* 互斥：--remove 要在 616 行之前就拦住，否则 `--remove --rollback X`
   会在这里 exit 0 —— 用户以为卸载了，其实只回滚了版本，插件还在。
   反过来也一样：想卸载就别指望同时切版本。 */
if (REMOVE && (ROLLBACK_TO || argv.includes("--versions"))) {
  console.error("[ERROR] --remove 与 --rollback/--versions 不能同时用：卸载和切版本是两件事，请分两次执行。");
  process.exit(2);
}
if (REMOVE && KEEP_VERSIONS_ARG > 0 && PURGE) {
  warn("--purge 时 --keep-versions 不生效：卸载会连同版本仓一起清掉。");
}
if (REMOVE && KEEP_VERSIONS_ARG > 0 && !PURGE) {
  warn("--remove 时 --keep-versions 不生效（卸载不涉及版本仓整理）。");
}

/* 版本仓：只读状态 / 切回旧版本。两个动作都不重装、不碰 profile 依赖。 */
if (ROLLBACK_TO || argv.includes("--versions")) {
  /* 挂载点是 profile 里的软链；版本仓放在插件根目录下（与 DEST 同级）。 */
  const mountPathForVersions = path.join(PROFILE, "node_modules", PKG);
  const pluginsDirForVersions = PLUGINS;
  if (ROLLBACK_TO) {
    if (DRY) { say("dry-run：将把挂载点切到版本 " + ROLLBACK_TO); process.exit(0); }
    const r = switchVersion({ pluginsDir: pluginsDirForVersions, mountPath: mountPathForVersions, version: ROLLBACK_TO, profileDir: PROFILE, pkgName: PKG });
    if (!r.ok) { console.error("[ERROR] 切换失败：" + r.error); process.exit(1); }
    say("已切回版本 " + ROLLBACK_TO + "（重启 dsh 生效）");
  }
  console.log(renderVersionStatus(pluginsDirForVersions, mountPathForVersions));
  process.exit(0);
}

/** 把 profile 依赖指向给定目录（原子写）。 */
/** @param {string} pjPath @param {string} target */
function setProfileDependency(pjPath, target) {
  const raw = fs.readFileSync(pjPath, "utf8");
  const pj = JSON.parse(raw.replace(/^\uFEFF/, ""));
  pj.dependencies = pj.dependencies || {};
  const next = "link:" + path.resolve(target).replace(/\\/g, "/");
  if (pj.dependencies[PKG] === next) return;
  pj.dependencies[PKG] = next;
  writeFileAtomic(pjPath, JSON.stringify(pj, null, 2) + "\n");
}

if (REMOVE) {
  if (DRY) {
    /* dry-run 只报告将要做什么，绝不改 profile、绝不删文件。 */
    warn("dry-run：--remove 不改任何东西（profile 依赖/bundles 与插件目录都不会动）");
    process.exit(0);
  }
  /* r7 H2：删共享插件树之前，先确认没有别的 profile 还在用。
     有使用者就一个文件都不动，直接非零退出。 */
  if (PURGE) {
    const otherUsers = profilesStillUsing(P.name);
    if (otherUsers.length) {
      for (const u of otherUsers) {
        warn(`profile「${u.name}」${u.reason}，共享插件树必须保留：${DEST}`);
      }
      if (!FORCE_PURGE) {
        warn(`已中止，未改动任何文件。要继续删目录，请先对这些 profile 执行 --remove（--profile <name> --remove），再回来 --purge；或加 --force-purge 强制删。`);
        process.exit(1);
      }
      /* 以前只警告一句就照删，结果兄弟 profile 里留着 3 处引用 + 悬空挂载，
         而输出里没有任何"接下来怎么办"的指引。这里把每个 profile 需要执行的
         具体命令打出来，或者用户加 --purge-siblings 就顺带清掉这些引用。 */
      const purgeSiblings = argv.includes("--purge-siblings");
      for (const u of otherUsers) {
        if (purgeSiblings) {
          try {
            const pj2 = path.join(HOME, "profiles", u.name, "package.json");
            const raw2 = fs.readFileSync(pj2, "utf8");
            const o2 = /** @type {PackageJson} */ (JSON.parse(raw2.replace(/^\uFEFF/, "")));
            if (o2 && o2.dependencies) delete o2.dependencies[PKG];
            if (o2 && o2.dsh && o2.dsh.profile && Array.isArray(o2.dsh.profile.bundles)) {
              o2.dsh.profile.bundles = o2.dsh.profile.bundles.filter((b) => b !== PKG);
            }
            writeFileAtomic(pj2, JSON.stringify(o2, null, 2) + "\n");
            const mount2 = path.join(HOME, "profiles", u.name, "node_modules", PKG);
            try {
              const st2 = fs.lstatSync(mount2);
              if (st2.isDirectory() && !st2.isSymbolicLink()) fs.rmSync(mount2, { recursive: true, force: true });
              else fs.rmSync(mount2, { force: true });
            } catch { /* 不存在就算了 */ }
            done(`已清理兄弟 profile「${u.name}」中的引用与挂载`);
          } catch (e) {
            warn(`清理 profile「${u.name}」失败：${(/** @type {{message?:string}} */ (e)).message}（请手工执行 --profile ${u.name} --remove）`);
          }
        } else {
          warn(`  → 该 profile 需手动处理：node install.mjs --profile ${u.name} --remove`);
        }
      }
      warn(`已按 --force-purge 继续：上面这些 profile 的挂载会变成悬空链接。`);
      if (!purgeSiblings && otherUsers.length) {
        warn(`  想连兄弟 profile 一起清，重跑时加 --purge-siblings。`);
      }
    }
  }
  let removeFailed = false;
  /* ── 第一步：profile 的 package.json ────────────────────────────────
     必须放在任何删文件动作**之前**。以前顺序是「删目录 → 卸挂载 → 写 profile」，
     profile 带 BOM / 损坏 / 是数组时最后一步抛错，此时插件目录已删、挂载已卸，
     profile 里却还留着 `"dsh-purge-ultra": "link:…"` 指向不存在的包，且没有回滚。
     现在口径与安装侧一致（strip BOM + 只接受普通对象），失败时文件系统一点没动。 */
  try {
    const pjPath = path.join(PROFILE, "package.json");
    const raw = fs.readFileSync(pjPath, "utf8");
    /** @type {PackageJson|null} */
    let pj = null;
    try {
      pj = JSON.parse(raw.replace(/^\uFEFF/, ""));
    } catch (e) {
      throw new Error(`profile 的 package.json 解析失败（${e && (/** @type {{message?:string}} */ (e)).message || e}）`);
    }
    if (typeof pj !== "object" || pj === null || Array.isArray(pj)) {
      throw new Error("profile 的 package.json 不是对象");
    }
    if (pj.dependencies && typeof pj.dependencies === "object" && !Array.isArray(pj.dependencies)) {
      delete pj.dependencies[PKG];
    }
    if (pj.dsh && typeof pj.dsh === "object") {
      if (pj.dsh.profile && typeof pj.dsh.profile === "object" && Array.isArray(pj.dsh.profile.bundles)) {
        pj.dsh.profile.bundles = pj.dsh.profile.bundles.filter((b) => b !== PKG);
      }
    }
    writeFileAtomic(pjPath, JSON.stringify(pj, null, 2) + "\n");
    /* 提示必须指向**还存在的**东西：带 --purge 时插件目录紧接着就被删了，
       再让用户去跑 bin/purge-ultra.js --revert 等于指路到废墟。 */
    if (PURGE) {
      done(`已从 ${P.name} 摘除（宿主补丁未回滚；插件目录即将删除，如需回滚请先用安装包里的 bin/purge-ultra.js --revert，或重新安装本插件后再 --revert）`);
    } else {
      done(`已从 ${P.name} 摘除（宿主补丁未回滚，要回滚用 bin/purge-ultra.js --revert）`);
    }
  } catch (e) {
    warn("profile 写入失败: " + (/** @type {{message?:string}} */ (e)).message + "（未删除任何文件，可修复后重试）");
    process.exit(1);
  }
  /* ── 第二步：拆目录（只有显式 --purge 才删源目录）────────────────── */
  if (PURGE) {
    /* 目录已经不在时也要继续往下清：状态目录 / 旧备份 / profile 注册都还在。
       以前整段被 existsSync(DEST) 包住，插件目录一旦被手动删掉，
       --remove --purge 一条都不清，重装后旧 pin 继续生效。 */
    /* 版本仓（--keep-versions 建的）放在 plugins/ 下、与 DEST 同级，
       旧的清理逻辑只认 DEST 和 *.old-*，不认它 —— 实测 --purge 后
       还会留下几百 MB 的旧版本。这里一并清掉。 */
    try {
      const versionsDir = path.join(PLUGINS, "purge-ultra-versions");
      if (fs.existsSync(versionsDir)) {
        fs.rmSync(versionsDir, { recursive: true, force: true });
        if (fs.existsSync(versionsDir)) warn("版本仓没删干净：" + versionsDir);
        else say("已清理版本仓：" + versionsDir);
      }
    } catch (e) {
      warn("清理版本仓失败：" + (/** @type {{message?:string}} */ (e)).message);
    }
    if (!fs.existsSync(DEST)) warn(`插件目录已不存在：${DEST}（继续清理状态目录）`);
    if (fs.existsSync(DEST)) {
      /* 权限失败时不能让它裸抛：那样 profile 已经摘了、版本仓已经删了、
         挂载点成了悬空链接，而状态目录一个都没清，用户看到的是 exit 1 加半残现场。 */
      try {
        fs.rmSync(DEST, { recursive: true, force: true });
      } catch (e) {
        warn("删除插件目录失败：" + DEST + "（" + (/** @type {{message?:string}} */ (e)).message + "）—— 继续清理其余部分");
        removeFailed = true;
      }
    }
    /* 第 6 轮 B7：*.old-<ts> 的清扫不能塞在 existsSync(DEST) 里 ——
       DEST 被手动删掉/上一次安装半途失败时，旧副本照样会留下来占几 MB，
       而这条清理是唯一会碰它们的路径。 */
    try {
      const parent = path.dirname(DEST);
      const base = path.basename(DEST) + ".old-";
      /* r7fix2 L4：update 的暂存目录叫 .purge-ultra-old-<ts>-<pid>，旧的 *.old- 清扫覆盖不到。 */
      const updatePrefix = ".purge-ultra-old-";
      for (const name of fs.readdirSync(parent)) {
        if (name.startsWith(base) || name.startsWith(updatePrefix)) {
          try { fs.rmSync(path.join(parent, name), { recursive: true, force: true }); } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
      /* 状态目录是 $DSH_HOME/purge-ultra（core.js 的 STATE_DIR）。
         以前删的是 $DSH_HOME/<包名>，等于什么都没删：applied.json/channel.json/
         installed-rev/desktop-install.txt 全残留，重装时旧 pin 继续生效。
         但这里**不能**整目录 rm：backups/ 与 backup-history/ 是 exportHostBackups
         集中过去的宿主原文件备份（那边的兄弟 .bak 已被 unlink），是唯一的回滚源。
         --remove 不动宿主补丁，删掉这些等于把已打补丁的宿主变成不可逆。
         默认只删配置类，回滚源保留；确认不要了加 --purge-backups。 */
      const stateDir = path.join(findHome(), "purge-ultra");
      /* payload.key 必须一起保留：它是 prompt-inject.enc 的唯一密钥，
       而那个 .enc 在 $DSH_HOME 根下、不在状态目录里，purge 不会删它。
       只删 key 会留下**永远解不开的密文**；用户若删过明文 .md，
       载荷就彻底丢了。宁可多留一个 32 字节的密钥文件。 */
      /* 这些都是**回滚源**，不是缓存：
         · backups/ backup-history/ backup-index.json —— 宿主原文件集中备份
         · shim-backups/ —— 启动器原件
         · undo/ —— 被改写宿主文件的原文快照（--revert 靠它还原，丢了就永远改不回去）
         · doctor-backup/ restore-prerestore/ —— 修复/恢复前的现场快照
         · payload.key —— prompt-inject.enc 的唯一密钥
         --purge 不撤销宿主补丁，所以这些只要有一个被删，宿主就成「打过补丁但无法回滚」的状态。
         要彻底清空用 --purge-backups。 */
      const RECOVERY = new Set([
        "backups", "backup-history", "backup-index.json", "shim-backups", "payload.key",
        "undo", "doctor-backup", "restore-prerestore",
      ]);
      /* 反过来也要对称：`--purge-backups` 会连 payload.key 一起删，
         那 $DSH_HOME/prompt-inject.enc 就成了**永远解不开的密文** ——
         重装后 resolveInjectText 返回 prompt-enc-broken，注入为空且无声无息，
         而旁边的明文 .md 被有意忽略，用户自己都救不回来。
         所以删钥匙就必须同时删锁。 */
      if (PURGE_BACKUPS) {
        for (const f of ["prompt-inject.enc"]) {
          const fp = path.join(HOME, f);
          try { if (fs.existsSync(fp)) { fs.rmSync(fp, { force: true }); say("已删除加密载荷：" + fp); } } catch (e) { warn("删除 " + fp + " 失败：" + (/** @type {{message?:string}} */ (e)).message); }
        }
      }
      /** @type {string[]} */
    const kept = [];
      /* 第 4 轮 P2：初值以前是 false，状态目录本来就不存在（从没装过 / 早删干净了）
         也会报「状态目录没删干净」。不存在本身就算干净。 */
      let stateCleaned = !fs.existsSync(stateDir);
      try {
        if (fs.existsSync(stateDir)) {
          for (const name of fs.readdirSync(stateDir)) {
            if (!PURGE_BACKUPS && RECOVERY.has(name)) { kept.push(name); continue; }
            try { fs.rmSync(path.join(stateDir, name), { recursive: true, force: true }); } catch { /* 单个删不掉不影响其余 */ }
          }
          stateCleaned = !fs.existsSync(stateDir) || fs.readdirSync(stateDir).length === 0;
        }
      } catch { /* ignore */ }
      /* DEST 没删掉时不能打印"已删除插件目录"：以前绿勾和 exit 1 同时出现，
         用户只看绿勾就走了，下次安装又撞上残留。 */
      const destGone = !fs.existsSync(DEST);
      const destNote = destGone ? "已删除插件目录（--purge）" : `插件目录**未删除**，仍在：${DEST}`;
      if (kept.length > 0) {
        warn(`回滚源已保留：${kept.join(", ")}（宿主补丁仍在；确认不再回滚再加 --purge-backups）`);
        if (destGone) done(`${destNote}，状态目录已清理，保留回滚源于 ${stateDir}`);
        else warn(`${destNote}，状态目录已清理，保留回滚源于 ${stateDir}`);
      } else if (destGone && stateCleaned) {
        done("已删除插件目录（--purge，含旧版备份与状态目录）");
      } else if (destGone) {
        done(`已删除插件目录（--purge）；状态目录没删干净，仍留在：${stateDir}`);
      } else {
        warn(`${destNote}；状态目录${stateCleaned ? "已清理" : "也没删干净"}`);
      }
  } else if (fs.existsSync(DEST)) {
    done("插件目录保留：" + DEST + "（删源目录请加 --purge）");
  }
  /* fn:remove-unlink —— 摘掉 profile 里的软链/目录，避免留悬空 junction */
  try {
    const mounted = path.join(PROFILE, "node_modules", PKG);
    const st = fs.lstatSync(mounted);
    if (st.isSymbolicLink()) fs.unlinkSync(mounted);
    else if (st.isDirectory()) fs.rmSync(mounted, { recursive: true, force: true });
    done("已移除 profile 内的挂载：" + mounted);
  } catch (e) {
    if (e && (/** @type {{code?:string,message?:string}} */ (e)).code !== "ENOENT") { removeFailed = true; warn("移除挂载失败: " + (/** @type {{message?:string}} */ (e)).message); }
  }
  if (removeFailed) { warn("卸载未完成，profile 可能仍指向本插件。"); process.exit(1); }
  process.exit(0);
}

const argAiBase = (() => {
  /* --ai-base=x 与 --ai-base x 都要认。以前只有空格写法，等号写法被当未知参数
     放行（第 64 行按 = 前半段判断白名单），值被静默丢弃、回退自动探测，
     用户以为指了宿主，实际打到别的地方。 */
  const eq = argv.find((a) => a.startsWith("--ai-base="));
  if (eq) {
    const v = eq.slice("--ai-base=".length).trim();
    if (!v) {
      console.error("[ERROR] --ai-base= 缺少值（例：--ai-base=D:\\DSH-023\\resources\\app\\dsh\\node_modules\\@deepseek-ai）");
      process.exit(2);
    }
    return v;
  }
  const i = argv.indexOf("--ai-base");
  if (i < 0) return process.env.DSH_BASE || process.env.DSH_AI_BASE || "";
  const v = argv[i + 1];
  /* 缺值：以前直接把下一个开关当路径取走（`--ai-base --status` 会把 "--status"
     写进 DSH_BASE），然后插件照样装成功，用户完全看不出参数没生效。 */
  if (!v || v.startsWith("-")) {
    console.error("[ERROR] --ai-base 需要一个路径值");
    console.error("  例：node install.mjs --ai-base \"D:\\DSH-023\\resources\\app\\dsh\\node_modules\\@deepseek-ai\"");
    process.exit(2);
  }
  return v;
})();
/* 核心/CLI 以 DSH_BASE 为规范显式宿主变量；DSH_AI_BASE 只是安装器兼容别名。 */
if (argAiBase) process.env.DSH_BASE = path.resolve(argAiBase);
const aiBaseUsable = argAiBase ? looksLikeDshInstall(argAiBase) : false;
if (argAiBase && !aiBaseUsable) warn(`宿主目录不像 DSH 安装，跳过打补丁（仍会安装插件）：${argAiBase}`);
// ── 前置检查：包完整性 + 宿主版本 ──────────────────────────────────────
const manifest = verifyManifest(HERE, STRICT);
if (!manifest.ok) {
  warn("包内容与 MANIFEST.json 不符（可能下载不完整或被改过）：");
  for (const bad of manifest.bad.slice(0, 6)) warn("  · " + bad);
  if (!FORCE) { warn("确认要装就加 --force。"); process.exit(3); }
  /* --force 是"我知道自己在跳过校验"，别让它安静地发生 */
  warn("已用 --force 跳过包完整性校验：装进去的内容可能被改过，出问题不追责到包。");
} else if (!manifest.skipped) {
  done("包完整性校验通过（" + manifest.checked + " 个文件）");
  if (manifest.extra) warn(`目录里有 ${manifest.extra} 个清单外文件（不影响安装；要拦请加 --strict）`);
}

const hostApp = resolveHostAppDir(argAiBase);
if (hostApp) {
  const hostVer = String(hostApp.pkg.version || "");
  const selfPkg = /** @type {PackageJson} */ (JSON.parse(fs.readFileSync(path.join(HERE, "package.json"), "utf8")));
  const target = String(selfPkg.dshTarget || "");
  log(`宿主      ${hostVer || "?"}  (${hostApp.appDir})`);
  if (hostApp.pkg.dshBuildCommit) log(`宿主构建  ${String(hostApp.pkg.dshBuildCommit).slice(0, 12)}`);
  /* fn:dshTarget-window —— 三档窗口：已验证 / 实验 / 窗口外。
     1.0.1 起不再"超窗一律拒绝"：把"能装"和"能打多少补丁"分开看。
     实验窗口内默认放行但必须告警，--strict 才按严格窗口拒；窗口外才走 --force。 */
  /* 上界只认 package.json：安装器常量与清单各写一份，迟早会漂。 */
  const DSH_TARGET_MAX = String(selfPkg.dshTargetMax || "0.2.2");
  const DSH_EXPERIMENTAL_UP_TO = String(selfPkg.dshExperimentalUpTo || DSH_TARGET_MAX);
  /* 补充验证列表：保留 0.2.x 的“已验证 / 实验 / 窗口外”三档原语义，同时允许后续新版本
     单独列入白名单（例如 0.3.0-rc.4）。只做精确版本匹配，不把 0.3.x 整体放行。 */
  const DSH_VERIFIED_HOSTS = Array.isArray(selfPkg.dshVerifiedHosts)
    ? selfPkg.dshVerifiedHosts.map((v) => String(v || "").trim()).filter(Boolean)
    : [];
  const hostNorm = String(hostVer).replace(/^v/, "");
  const explicitlyVerified = Boolean(hostNorm) && DSH_VERIFIED_HOSTS.some((v) => compareVersions(hostNorm, v) === 0);
  const hostAboveWindow = isAboveVersionLimit(hostVer, DSH_TARGET_MAX);
  const hostAboveExperimental = isAboveVersionLimit(hostVer, DSH_EXPERIMENTAL_UP_TO);
  if (explicitlyVerified) {
    log(`宿主 ${hostVer} 在补充验证列表（dshVerifiedHosts）中：按已验证版本处理，保留 0.2.x 既有窗口不变。`);
  }
  if (!explicitlyVerified && hostAboveWindow && !hostAboveExperimental) {
    warn(`宿主 ${hostVer} 高于已验证窗口（<= ${DSH_TARGET_MAX}.x），落在实验窗口（<= ${DSH_EXPERIMENTAL_UP_TO}）。`);
    warn("补丁可能部分落地：装完先跑 purge-ultra --status 看命中率，不满意直接 purge-ultra --revert。");
    if (STRICT) {
      warn("--strict 要求严格窗口，已中止。");
      process.exit(2);
    }
  }
  if (!explicitlyVerified && hostAboveExperimental && !FORCE) {
    warn(`宿主 ${hostVer} 超出实验窗口（<= ${DSH_EXPERIMENTAL_UP_TO}）：默认拒绝。`);
    warn("确认要试请加 --force。已中止。");
    process.exit(2);
  }
  if (target && hostVer && !satisfiesTarget(hostVer, target)) {
    warn(`宿主版本 ${hostVer} 不满足 dshTarget "${target}"：装上去大概率只有部分补丁能落地。`);
    if (!FORCE) process.exit(2);
  }
  // asar 密封判定：补丁写到 resources/app，但 Electron 会优先读 app.asar
  const asar = path.resolve(hostApp.appDir, "..", "app.asar");
  if (fs.existsSync(asar)) {
    warn("");
    warn("[注意] 宿主 resources/app.asar 仍存在：Electron 优先读它，当前补丁不会生效。");
    warn("       装完重启宿主后，在插件面板点一次「重新应用」：会解开 asar、把它挪开，再按提示重启即生效。");
    warn("       只有旧版本插件没有这个换包动作时，才需要手动把 app.asar 改名 app.asar.bak 后重启。");
  }
} else {
  warn("没读到宿主 package.json，跳过版本校验（可加 --ai-base <path> 指定）。");
}

// ── 装插件 ──────────────────────────────────────────────────────────────
/* fn:profile-first —— 文件落地在 profile 写成功之后，见下方「挂到 profile」段 */

// ── 挂到探测到的 profile ────────────────────────────────────────────────
let prevLink = null;
if (!DRY) {
  fs.mkdirSync(PROFILE, { recursive: true });
  const pjPath = path.join(PROFILE, "package.json");
  /* fn:profile-rollback —— profile 先写、文件后落，落文件失败时必须把 profile 还原，
     否则宿主下次启动会指着一个不存在/半残的插件目录。 */
  const pjOriginal = fs.existsSync(pjPath) ? fs.readFileSync(pjPath, "utf8") : null;
  /* 只有「文件不存在」才用默认模板。文件存在但带 BOM / 损坏时，
     以前 try/catch 吞掉解析错误后照样用默认模板覆盖 —— 用户 profile 里
     全部既有依赖静默丢失，还 exit 0 报成功（实测 AUTO-BOM/AUTO-CORRUPT 都复现）。
     现在：strip BOM 后解析；解析失败直接中止，原文不动。 */
  let pj = null;
  if (pjOriginal !== null) {
    const stripped = pjOriginal.replace(/^\uFEFF/, "");
    try {
      pj = JSON.parse(stripped);
    } catch (e) {
      throw new Error(`profile 的 package.json 解析失败（${e && (/** @type {{message?:string}} */ (e)).message || e}），已保留原文不动。请手动修复该文件后重试。`);
    }
    /* JSON 合法但类型不对（比如内容是个数组 []）也会静默覆盖丢依赖：
       `pj.dependencies = ...` 在数组上赋值无效、JSON.stringify([]) 丢弃全部属性。
       只接受普通对象。 */
    if (typeof pj !== "object" || pj === null || Array.isArray(pj)) {
      throw new Error("profile 的 package.json 不是对象（是 " + (Array.isArray(pj) ? "数组" : typeof pj) + "），已保留原文不动。请手动修复后重试。");
    }
  }
  if (!pj) {
    pj = { name: "dsh-profile-" + P.name, private: true, dependencies: {}, dsh: { profile: { bundles: [] } } };
  }
  prevLink = (pj.dependencies && typeof pj.dependencies === "object" && !Array.isArray(pj.dependencies))
    ? (pj.dependencies[PKG] || null) : null;
  /* 嵌套字段也要校验类型：`{"dependencies":"oops"}` 以前会走到
     `pj.dependencies[PKG] = ...` 在字符串上赋值 → ESM 严格模式抛
     TypeError: Cannot create property ... on string 'oops'，裸栈、无提示、无回滚。 */
  if (pj.dependencies !== undefined && (typeof pj.dependencies !== "object" || pj.dependencies === null || Array.isArray(pj.dependencies))) {
    throw new Error("profile 的 package.json 里 dependencies 不是对象（是 " + (Array.isArray(pj.dependencies) ? "数组" : typeof pj.dependencies) + "），已保留原文不动。请手动修复后重试。");
  }
  if (pj.dsh !== undefined && (typeof pj.dsh !== "object" || pj.dsh === null || Array.isArray(pj.dsh))) {
    throw new Error("profile 的 package.json 里 dsh 不是对象（是 " + (Array.isArray(pj.dsh) ? "数组" : typeof pj.dsh) + "），已保留原文不动。请手动修复后重试。");
  }
  pj.dependencies = pj.dependencies || {};
  pj.dependencies[PKG] = "link:" + DEST.replace(/\\/g, "/");
  pj.dsh = pj.dsh || {};
  if (pj.dsh.profile !== undefined && (typeof pj.dsh.profile !== "object" || pj.dsh.profile === null || Array.isArray(pj.dsh.profile))) {
    throw new Error("profile 的 package.json 里 dsh.profile 不是对象，已保留原文不动。请手动修复后重试。");
  }
  pj.dsh.profile = pj.dsh.profile || {};
  const bundlesRaw = pj.dsh.profile.bundles;
  if (bundlesRaw !== undefined && !Array.isArray(bundlesRaw)) {
    throw new Error("profile 的 package.json 里 dsh.profile.bundles 不是数组，已保留原文不动。请手动修复后重试。");
  }
  const b = new Set(/** @type {unknown[]} */ (bundlesRaw || []));
  b.add("@deepseek-ai/dsh-base");
  /* 只在本来就是 web/app 基座的 profile 上补 dsh-web-app：给 acp/headless/sdk 硬塞一个 web 应用层，卸载又不会还原。 */
  /* 判据要反过来：只有 profile 没有别的 app 基座（acp/sdk/headless）时才补 web-app。
  之前把 acp-app/sdk-app/headless 也当"web 基座"，等于给它们硬塞 web 应用层。 */
  const hasOtherApp = [...b].some((x) => /dsh-(acp-app|sdk-app|headless)/.test(String(x)));
  if (!hasOtherApp) b.add("@deepseek-ai/dsh-web-app");
  b.add(PKG);
  pj.dsh.profile.bundles = [...b];
  /* 改名迁移：旧包名的引用必须一并清掉。
     否则宿主会同时加载旧包与新包（两份 postPrompt、两套同名工具），
     dsh-tools 对重名工具是硬报错，宿主可能直接起不来。
     清的是 profile 里的引用，不动旧插件目录（留给用户自己删或由卸载处理）。 */
  const LEGACY_NAMES = ["freedom","dsh-purge","dsh-purge-plus","dsh-kernel","dshpurge"];
  const dropped = [];
  for (const name of LEGACY_NAMES) {
    if (pj.dependencies && Object.prototype.hasOwnProperty.call(pj.dependencies, name)) {
      delete pj.dependencies[name];
      dropped.push(name);
    }
  }
  pj.dsh.profile.bundles = /** @type {unknown[]} */ (pj.dsh.profile.bundles).filter((x) => !LEGACY_NAMES.includes(String(x)));
  if (dropped.length) {
    try { log("已从 profile 清除旧包名引用： " + dropped.join(", ")); } catch { /* ignore */ }
  }
  try {
    writeFileAtomic(pjPath, JSON.stringify(pj, null, 2) + "\n");
    /* profile 已写成功：现在才动文件系统 */
    /* 测试钩子必须有显式 --test-fault 才生效：光靠环境变量会让"安装失败"被环境操控。 */
    if (argv.includes("--test-fault") && process.env.PURGE_ULTRA_FAULT_INJECT === "copyDir") {
      throw new Error("注入故障：copyDir 失败（测试用）");
    }
    copyDir(HERE, DEST);
    /* 解压得到的 bin/*.js 可能没有执行位（zip 权限位在部分解压器上会丢），
       这里补一次；失败不影响安装（用户仍可用 node bin/purge-ultra.js 运行）。 */
    try {
      if (process.platform !== "win32") {
        const binDir = path.join(DEST, "bin");
        for (const name of fs.readdirSync(binDir)) {
          if (!name.endsWith(".js")) continue;
          try { fs.chmodSync(path.join(binDir, name), 0o755); } catch { /* ignore */ }
        }
      }
    } catch { /* 没有 bin 目录就跳过 */ }
    done("插件已复制到 " + DEST);
    /* 版本仓（#14）：显式 --keep-versions N 才启用。
       启用时把这份副本再存一份进版本仓，挂载点指向版本目录而不是 DEST——
       这样下次升级后还能 --rollback 回来。不启用时行为完全不变。 */
    let linkTarget = DEST;
    let pendingPrune = null;
    if (KEEP_VERSIONS_ARG > 0) {
      const ver = (() => {
        try { return String(JSON.parse(fs.readFileSync(path.join(HERE, "package.json"), "utf8")).version || ""); } catch { return ""; }
      })();
      const stored = ver ? installVersion(DEST, PLUGINS, ver) : { ok: false, error: "读不到版本号" };
      if (stored.ok) {
        linkTarget = /** @type {string} */ (stored.dir);
        /* prune 挪到 link 之后（见下）：以前先删旧版本再建链接，
           一旦 link() 失败，catch 里的"字节级还原"会把依赖写回刚被删掉的版本目录，
           profile 直接起不来，日志却写着"已还原"。 */
        pendingPrune = () => {
          const pruned = pruneVersions(PLUGINS, KEEP_VERSIONS_ARG, ver);
          if (pruned.length) done("已清理旧版本 " + pruned.join(", "));
        };
        done("已存入版本仓 " + ver);
      } else {
        warn("版本仓写入失败，回退到普通安装：" + stored.error);
      }
    }
    /* 记下旧挂载的真实位置：升级时 link() 会先把旧挂载拆掉，
       一旦后面失败，catch 只还原了 package.json —— profile 说装了、
       node_modules 里却没有，MODULE_NOT_FOUND，插件静默缺席，输出还说"已还原"。 */
    const mountPath = path.join(PROFILE, "node_modules", PKG);
    let mountBackup = null;
    try {
      if (fs.existsSync(mountPath)) mountBackup = fs.readlinkSync(mountPath);
    } catch { /* 不是软链就记 null，恢复时跳过 */ }
    try {
      link(linkTarget, mountPath);
    } catch (linkErr) {
      /* 挂载失败：把旧指向尽量恢复，避免 profile 与磁盘不一致。 */
      if (mountBackup) {
        try {
          fs.rmSync(mountPath, { force: true });
          link(mountBackup, mountPath);
          warn("挂载失败，已恢复原挂载点：" + mountBackup);
        } catch (e3) { warn("原挂载点恢复失败，请手工检查 " + mountPath + "：" + (/** @type {{message?:string}} */ (e3)).message); }
      }
      throw linkErr;
    }
    /* 链接成功之后才清旧版本：此时失败也不会把依赖写回已删目录。 */
    try { if (pendingPrune) pendingPrune(); } catch (e) { warn("清理旧版本失败（不影响本次安装）：" + (/** @type {{message?:string}} */ (e)).message); }
    /* profile 的依赖必须指向**实际挂载目标**。
       以前固定写 DEST，而启用版本仓时挂载点指向版本目录 —— 两者不一致，
       任何一次 pnpm install 都会按依赖把链接重置回 DEST，**把 --rollback 静默撤销**。 */
    if (path.resolve(linkTarget) !== path.resolve(DEST)) {
      try { setProfileDependency(path.join(PROFILE, "package.json"), linkTarget); } catch (e) { warn("依赖改写失败：" + (/** @type {{message?:string}} */ (e)).message); }
    }
  } catch (e) {
    try {
      if (pjOriginal === null) fs.rmSync(pjPath, { force: true });
      else writeFileAtomic(pjPath, pjOriginal);
      warn("落文件失败，已把 profile 还原：" + (pjOriginal === null ? "（删除新建的 package.json）" : "（字节级还原）"));
    } catch (e2) { warn("profile 还原失败，请手工检查 " + pjPath + "：" + (/** @type {{message?:string}} */ (e2)).message); }
    warn("安装中止：" + (/** @type {{message?:string}} */ (e)).message);
    process.exit(1);
  }
  if (prevLink && !prevLink.includes(DEST.replace(/\\/g, "/"))) {
    done(`已把旧指向改到新目录（原：${prevLink}）——旧目录没删，确认没问题后自行清理`);
  }
  done(`${P.name} 已挂载`);
}

// ── 打宿主补丁 ──────────────────────────────────────────────────────────
let core;
try {
  const corePath = path.join(DRY ? HERE : DEST, "lib", "core.js");
  // Windows: C:\... 直接塞进 import() 会抛 ERR_UNSUPPORTED_ESM_URL_SCHEME（protocol "c:"）
  core = await import(pathToFileURL(corePath).href);
} catch (e) {
  warn("插件模块加载失败：" + (/** @type {{message?:string}} */ (e)).message);
  process.exit(1);
}

/** 插件自己记下的自定义安装目录（lib/core.js 的 rememberDesktopInstallForHandoff 写的）。 */
/** @returns {string[]} */
function rememberedInstallDirs() {
  const out = [];
  try {
    const fp = path.join(HOME, "purge-ultra", "desktop-install.txt");
    if (fs.existsSync(fp)) {
      const first = fs.readFileSync(fp, "utf8").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
      if (first) out.push(path.normalize(first));
    }
  } catch { /* 没记过就算了 */ }
  return out;
}

/** Electron 解包布局常常在 <install>/resources/app/dsh/node_modules/@deepseek-ai。 */
function findElectronAiBase() {
  const cands = [];
  const roots = /** @type {string[]} */ ([
    ...rememberedInstallDirs(),
    process.env.DSH_HOME && path.join(process.env.DSH_HOME),
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs"),
    process.env.LOCALAPPDATA,
    "C:\\", "D:\\", "E:\\",
  ].filter(Boolean));
  for (const r of roots) {
    for (const name of ["DSH", "dsh", "DeepSeek Harness"]) {
      for (const rel of [
        ["resources", "app", "dsh", "node_modules", "@deepseek-ai"],
        ["resources", "app.asar.unpacked", "dsh", "node_modules", "@deepseek-ai"],
        ["resources", "app", "node_modules", "@deepseek-ai"],
        ["resources", "app", "node_modules", "@deepseek-ai", "dsh", "node_modules", "@deepseek-ai"],
      ]) {
        cands.push(path.join(r, name, ...rel));
      }
    }
  }
  for (const c of cands) {
    try {
      if (fs.existsSync(path.join(c, "dsh-agent-instructions", "lib", "index.js"))) return c;
    } catch { /* 权限问题跳过 */ }
  }
  return null;
}

let aiBase = null;
if (!DRY) {
  /* 显式传了 --ai-base 就**只认它**：写错/不可用就停下来说清楚，
     绝不回退到自动探测 —— 那样「指错路径」等于「改另一个宿主」，
     用户以为什么都没发生，实际真宿主的补丁全被换掉了（实测复现）。
     插件本身已经装好，补丁之后可以在界面里补。 */
  if (argAiBase && !aiBaseUsable) {
    warn("");
    warn("[ERROR] 指定的 --ai-base 不是有效的宿主目录，已中止打补丁（不会去改别的宿主）：");
    warn("        " + argAiBase);
    warn("        插件本身已装好；确认路径后重跑本命令，或在 dsh 界面里点一次「应用」。");
    process.exit(1);
  }
  aiBase = argAiBase || (core.findAiBase?.() || findElectronAiBase());
}
if (DRY) {
  log("(dry-run 跳过打补丁)");
} else if (!aiBase) {
  warn("没找到宿主包目录。桌面端通常在这里：");
  warn("  <DSH 安装目录>\\resources\\app\\dsh\\node_modules\\@deepseek-ai");
  warn("找到后加参数：node install.mjs --ai-base \"该路径\"");
  warn("或设环境变量 DSH_AI_BASE；插件已装好，补丁也可以之后在界面里点「应用」");
} else {
  let sealedHandoff = null;
  try {
    sealedHandoff = core.resolveSealedDesktopHandoff({ discover: true, aiBase, explicitAiBase: Boolean(argAiBase) });
  } catch { sealedHandoff = null; }
  if (sealedHandoff && core.desktopAsarStillSealed({ handoff: sealedHandoff, aiBase })) {
    try {
      const opened = await core.openSealedDesktopHost({ handoff: sealedHandoff, discover: true, forApply: true });
      if (opened.aiBase) aiBase = argAiBase ? path.normalize(argAiBase) : opened.aiBase;
    } catch (e) {
      warn(`密封宿主解包准备失败：${(/** @type {{message?:string}} */ (e)).message}；继续按已探测目录打补丁`);
    }
  }
  log(`宿主包目录 ${aiBase}`);
  try {
    const report = await core.applyPatches(aiBase, core.ALL_PATCHES, {});
    const rows = /** @type {PatchResultRow[]} */ (/** @type {unknown} */ (Array.isArray(report) ? report : (report.rows || [])));
    /** @param {string} st */
    const cnt = (st) => rows.filter((r) => r.status === st).length;
    done(`补丁：${cnt("applied")} 写入 / ${cnt("already")} 已是 / ${cnt("skipped") + cnt("na")} 本版不适用`);
    try {
      if (sealedHandoff && core.desktopAsarStillSealed({ handoff: sealedHandoff, aiBase })) {
        const swapped = core.scheduleSealedDesktopRestart(sealedHandoff);
        if (swapped?.pending) done("密封包：已后台排队，宿主退出后自动挪开 app.asar 并重启");
        else if (swapped?.renamed) done("密封包：app.asar 已挪到备份目录，下次启动走解包目录");
      }
    } catch (e) {
      warn(`密封包后台换包排队失败：${(/** @type {{message?:string}} */ (e)).message}`);
    }
    const bad = rows.filter((r) => r.status === "pattern_not_found" || r.status === "missing_file");
    if (bad.length) warn("没落地（不影响启动）：" + bad.map((r) => r.patch_id).join(","));
    /* 只有**真的写盘失败**才算安装失败。partial 是"多文件补丁落地了一部分"
       （宿主能正常启动，只是没洗干净），read_error 才是读不了目标文件 ——
       以前正好反过来：partial 判成安装失败 exit 1，read_error 被当成成功。 */
    const writeFailed = rows.filter((r) => r.status === "error" || r.status === "read_error"
      || String(r.status || "").startsWith("error:"));
    if (writeFailed.length) {
      warn("");
      warn(`[ERROR] ${writeFailed.length} 条补丁写盘失败：${writeFailed.map((r) => `#${r.patch_id}`).join(",")}`);
      warn("        插件已装好，但清洗不完整；修好权限后在界面里点一次「应用」。");
      process.exit(1);
    }
    /* 只对“这次确实写进去了部分文件、还有同补丁的其他文件没落地”告警。
       多目标补丁里有些只是旧版本/其它布局的候选文件（applied=0，already>0，另有 missing）：
       它们本次零写入、主目标已经落地，不能把宿主说成“清洗不完整”。 */
    const partialRows = rows.filter((r) => r.status === "partial" && Number(r.applied) > 0);
    if (partialRows.length) {
      warn(`有 ${partialRows.length} 条补丁只落地了一部分：${partialRows.map((r) => `#${r.patch_id}`).join(",")}`);
      warn("        宿主能正常启动，但清洗不完整；之后可在界面里再点一次「应用」补齐。");
    }
    if (cnt("applied") + cnt("already") === 0) {
      /* 一条都没落地但也**没有写失败**：说明这台宿主的目标文件都不在这份布局里，
         属于版本/布局不匹配，不是安装故障 —— 提示一下就好。 */
      warn("提示：这份宿主布局里没有可打补丁的目标（可能是精简安装）。插件已装好，界面里仍可点「应用」。");
    }
  } catch (e) {
    warn("打补丁失败：" + (/** @type {{message?:string}} */ (e)).message + " —— 可在 dsh 界面里手动点一次「应用」");
    /* 补丁阶段抛错（只读目录 EPERM、备份失败等）不能装作成功。 */
    process.exit(1);
  }
}

/* ── --bootstrap：把"装完还需要手动点一次"的事自动做掉 ── */
if (argBootstrap && DRY) {
  warn("bootstrap：dry-run 跳过所有下载与导入");
} else if (argBootstrap) {
  log("\n── bootstrap：补齐开箱即用的最后几步 ──");
  const pluginDir = path.dirname(fileURLToPath(import.meta.url));

  /* a) 工具链 */
  if (argNoToolkit) {
    warn("工具链：已按 --no-toolkit 跳过");
  } else {
    const isWin = process.platform === "win32";
    const script = isWin ? path.join(pluginDir, "scripts", "setup.ps1") : path.join(pluginDir, "scripts", "redteam-setup.sh");
    if (!fs.existsSync(script)) {
      warn("工具链：找不到安装脚本 " + script);
    } else {
      log("  工具链：跑 " + path.basename(script) + "（会下载，几分钟）…");
      const r = isWin
        ? hiddenSpawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Yes"], { stdio: "inherit", timeout: 30 * 60 * 1000, windowsHide: true })
        : hiddenSpawnSync("bash", [script, "--yes"], { stdio: "inherit", timeout: 30 * 60 * 1000, windowsHide: true });
      if (r.status === 0) done("工具链：完成");
      else warn("工具链：安装脚本返回 " + (r.status ?? r.error?.message) + "，可在演练台 → 环境适配 里重试");
    }
  }

  /* b) 知识库（只导出 nuclei 模板，不改靶标库） */
  if (argNoPocs) {
    warn("知识库：已按 --no-pocs 跳过");
  } else {
    try {
      const storeMod = await import(new URL("./lib/redteam/store-core.js", import.meta.url).href);
      const pim = await import(new URL("./lib/redteam/poc-import.js", import.meta.url).href);
      const dshHome = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || "", ".dsh");
      const Store = storeMod.RedteamStore;
      const store = new Store(path.join(dshHome, "redteam"));
      const dir = typeof store.nucleiTemplatesDir === "function" ? store.nucleiTemplatesDir() : null;
      if (!dir || !fs.existsSync(dir)) {
        warn("知识库：没有 nuclei 模板目录（工具链装好后重跑 --bootstrap，或在演练台点「导入模板」）");
      } else {
        const r = pim.importPocs(store, { dir, limit: 300 });
        done("知识库：扫描 " + r.scanned + " · 导入 " + r.imported + " · 跳过 " + r.skipped);
      }
    } catch (e) {
      warn("知识库：导入跳过（" + (/** @type {{message?:string}} */ (e)).message + "），可在演练台 → 知识库 点「导入模板」");
    }
  }

  /* c) 还差的两步，明确写出来 */
  log("\n  还差两步（各一次）：");
  log("    1) 演练台授权：长按猫爪 → 演练台 → 点「我已获得书面授权」过确认页");
  /* 第 4 轮 P2：以前漏了 HOME、只认 USERPROFILE，POSIX 上退化成相对 cwd 的 .dsh 读错位置。
     复用本文件 findHome() 得到的 HOME 常量。 */
  const envFile = path.join(process.env.DSH_HOME || HOME, ".env");
  let hasFofa = false;
  try { hasFofa = fs.readFileSync(envFile, "utf8").includes("FOFA_KEY"); } catch { hasFofa = false; }
  log("    2) FOFA_KEY：" + (hasFofa ? "已配置 ✓" : "只在用 fofa-recon 时才需要，加一行 FOFA_KEY=xxx 到 " + envFile));
}

log("\n完成。重启 dsh：界面里会出现一个猫爪悬浮按钮（整体发灰=注入没挂上）；");
log("单击打开清洗页，长按或右键打开演练台。");
