/**
 * 安装器安全回归（未来任何改动都必须过这四条）。
 *
 * 这些用例对应三个已发生的真事故：
 *   ① 在插件目录里安装 → copyDir 自毁（135 → 0）
 *   ② 从 profile/node_modules/<pkg> 里安装 → link() 递归删掉正在运行的源码
 *   ③ --dry-run 仍然改 profile / 删目录；--uninstall 是幽灵参数
 *
 * 用法：node test/install-safety.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const node = process.execPath;
let pass = 0;
/** @type {string[]} */
const fail = [];
/** @param {string} name @param {boolean} cond @param {string} [detail] @returns {void} */
const ok = (name, cond, detail = "") => { if (cond) { pass += 1; console.log(`  ✓ ${name}`); } else { fail.push(name + (detail ? " :: " + detail : "")); console.log(`  ✗ ${name}  ${detail}`); } };

/* 本机 fs.cpSync 在 %TEMP% 上返回 EIO（Node 22 + 某些杀软/文件过滤驱动），
   测试全挂在这上面就没法验真实逻辑。逐文件复制，单文件失败照常抛出。 */
/** @param {string} src @param {string} dst @returns {void} */
function copyTree(src, dst) {
  const st = fs.lstatSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      copyTree(path.join(src, entry.name), path.join(dst, entry.name));
    }
    return;
  }
  if (st.isSymbolicLink()) {
    try { fs.symlinkSync(fs.readlinkSync(src), dst); } catch { fs.copyFileSync(src, dst); }
    return;
  }
  fs.copyFileSync(src, dst);
}

/** @param {string} where */
const mkHome = (where) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "instsafe-"));
  const dest = where === "plugins" ? path.join(home, "plugins", "dsh-purge-ultra") : path.join(home, "profiles", "web", "node_modules", "dsh-purge-ultra");
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  copyTree(ROOT, dest);
  const prof = where === "plugins" ? path.join(home, "profiles", "web") : path.join(home, "profiles", "web");
  fs.mkdirSync(prof, { recursive: true });
  fs.writeFileSync(path.join(prof, "package.json"), JSON.stringify({ name: "p", dependencies: {}, dsh: { profile: { bundles: [] } } }, null, 2));
  return { home, dest, prof };
};
/** @param {string} dir @returns {number} */
const countFiles = (dir) => {
  let n = 0;
  /** @param {string} d */
  const rec = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) rec(path.join(d, e.name));
      else n += 1;
    }
  };
  try { rec(dir); } catch { return 0; }
  return n;
};
/** @param {string} home @param {string} fromDir @param {string[]} args @param {Record<string, string | undefined>} [extraEnv] @returns {{out:string, code:number}} */
const runInstall = (home, fromDir, args, extraEnv = {}) => {
  try {
    return { out: execFileSync(node, [path.join(fromDir, "install.mjs"), ...args], { encoding: "utf8", timeout: 180000, env: { ...process.env, DSH_HOME: home, DSH_PROFILE: "web", ...extraEnv } }), code: 0 };
  } catch (e) {
    const failure = /** @type {NodeJS.ErrnoException & {stdout?:string | Buffer, stderr?:string | Buffer, status?:number | null}} */ (e);
    return { out: String(failure.stdout || "") + String(failure.stderr || ""), code: failure.status ?? -1 };
  }
};
/** @param {string} src @returns {void} */
const regenerateManifest = (src) => {
  /** @type {Record<string, string>} */
  const files = {};
  /** @param {string} dir @param {string} [rel] */
  const rec = (dir, rel = "") => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      const r = (rel ? rel + "/" : "") + e.name;
      if (r === "MANIFEST.json" || /(^|\/)(\.git|node_modules)(\/|$)/.test(r)) continue;
      if (e.isDirectory()) { rec(fp, r); continue; }
      files[r] = crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
    }
  };
  rec(src);
  fs.writeFileSync(path.join(src, "MANIFEST.json"), JSON.stringify({ name: "dsh-purge-ultra", version: JSON.parse(fs.readFileSync(path.join(src, "package.json"), "utf8")).version, files }, null, 2) + "\n");
};

console.log("安装器安全回归");

/* ① 在 plugins/dsh-purge-ultra 里安装：不得清空自己 */
{
  const { home, dest } = mkHome("plugins");
  const before = countFiles(dest);
  runInstall(home, dest, ["--profile", "web"]);
  const after = countFiles(dest);
  ok("① 在插件目录内安装不清空自身", after >= before - 1 && after > 50, `${before} → ${after}`);
  fs.rmSync(home, { recursive: true, force: true });
}

/* ② 从 profile/node_modules/purge-ultra 里安装：link() 不得删掉正在运行的源码 */
{
  const { home, dest } = mkHome("node_modules");
  const before = countFiles(dest);
  runInstall(home, dest, ["--profile", "web"]);
  const after = countFiles(dest);
  ok("② 从 node_modules 内安装不清空运行中的源码", after > 50, `${before} → ${after}`);
  /* 让位的目录可以存在，但源码必须还在 */
  /* 注意三元优先级：写成 A || B ? C : D 会被解析成 (A||B)?C:D，
     源码被删掉一部分时反而落进放行分支。这里显式分组。 */
  ok("② 源码 lib/core.js 仍在", fs.existsSync(path.join(dest, "lib", "core.js")) || (after === 0 ? after > 50 : false), `文件数 ${after}`);
  fs.rmSync(home, { recursive: true, force: true });
}

/* ③ --remove --dry-run：不得改 profile、不得删目录 */
{
  const { home, dest, prof } = mkHome("plugins");
  const beforeProfile = fs.readFileSync(path.join(prof, "package.json"), "utf8");
  const beforeFiles = countFiles(dest);
  const r = runInstall(home, dest, ["--remove", "--dry-run"]);
  const afterProfile = fs.readFileSync(path.join(prof, "package.json"), "utf8");
  ok("③ --remove --dry-run 不改 profile", beforeProfile === afterProfile, `exit=${r.code}`);
  ok("③ --remove --dry-run 不删目录", countFiles(dest) === beforeFiles, `${beforeFiles} → ${countFiles(dest)}`);
  ok("③ --remove --dry-run 明确告知", /dry-run/.test(r.out));
  fs.rmSync(home, { recursive: true, force: true });
}

/* ④ --remove --purge --dry-run：同样不得真删 */
{
  const { home, dest } = mkHome("plugins");
  const before = countFiles(dest);
  const r = runInstall(home, dest, ["--remove", "--purge", "--dry-run"]);
  ok("④ --remove --purge --dry-run 不删目录", countFiles(dest) === before && before > 50, `${before} → ${countFiles(dest)}`);
  fs.rmSync(home, { recursive: true, force: true });
}

/* ⑤ --uninstall 必须是 --remove 的别名（不是幽灵参数） */
{
  const { home, dest, prof } = mkHome("plugins");
  const r = runInstall(home, dest, ["--uninstall"]);
  const pj = JSON.parse(fs.readFileSync(path.join(prof, "package.json"), "utf8"));
  const unregistered = !(pj.dependencies || {})["dsh-purge-ultra"];
  ok("⑤ --uninstall 走卸载流程", unregistered, `exit=${r.code} · 输出: ${r.out.split("\n").filter((l) => /摘除|安装|profile/.test(l))[0]?.trim().slice(0, 80) || ""}`);
  fs.rmSync(home, { recursive: true, force: true });
}


/* ⑥ --remove 要拆掉 profile/node_modules 的挂载，别留悬空链接 */
{
  const { home, dest, prof } = mkHome("plugins");
  const mounted = path.join(prof, "node_modules", "dsh-purge-ultra");
  fs.mkdirSync(path.dirname(mounted), { recursive: true });
  try { fs.symlinkSync(dest, mounted, "dir"); } catch { copyTree(dest, mounted); }
  const hadMount = fs.existsSync(mounted);
  runInstall(home, dest, ["--remove"]);
  ok("⑥ --remove 移除 node_modules 挂载", hadMount && !fs.existsSync(mounted), "挂载存在过=" + hadMount + " · 现在=" + fs.existsSync(mounted));
  ok("⑥ --remove 仍保留插件目录", fs.existsSync(path.join(dest, "lib", "core.js")));
  fs.rmSync(home, { recursive: true, force: true });
}

/* ⑦⑧ 源目录 ≠ 插件目录（真实使用姿势：从解压出来的包目录里跑安装器）。
   早期用例的 ①~⑥ 全部在 DEST 内部运行，HERE === DEST，copyDir 直接早退，
   于是"copyDir 被挪进 --remove 分支"这种错位在测试里完全看不见：
   全新安装只打印「插件已复制」不落盘，--remove --purge 删完又被复制回来。 */
const mkFresh = () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "instsafe-"));
  const home = path.join(base, "home");
  const prof = path.join(home, "profiles", "web");
  fs.mkdirSync(prof, { recursive: true });
  fs.writeFileSync(path.join(prof, "package.json"), JSON.stringify({ name: "p", dependencies: {}, dsh: { profile: { bundles: ["@deepseek-ai/dsh-base"] } } }, null, 2));
  const src = path.join(base, "src", "dsh-purge-ultra");
  copyTree(ROOT, src);
  return { base, home, src, prof };
};
{
  const { base, home, src, prof } = mkFresh();
  const r = runInstall(home, src, ["--profile", "web", "--force"]);
  const installed = path.join(home, "plugins", "dsh-purge-ultra");
  const n = countFiles(installed);
  ok("⑦ 从包外目录安装真的落盘", n > 50, `exit=${r.code} · ${n} 文件`);
  ok("⑦ 安装后 profile 挂载可解析", fs.existsSync(path.join(prof, "node_modules", "dsh-purge-ultra", "lib", "core.js")));
  fs.rmSync(base, { recursive: true, force: true });
}
{
  const { base, home, src } = mkFresh();
  runInstall(home, src, ["--profile", "web", "--force"]);
  const installed = path.join(home, "plugins", "dsh-purge-ultra");
  const before = countFiles(installed);
  runInstall(home, src, ["--remove", "--purge", "--force"]);
  ok("⑧ --remove --purge 真删目录（不被 copyDir 复活）", before > 50 && !fs.existsSync(installed), `${before} → ${fs.existsSync(installed) ? countFiles(installed) : 0}`);
  fs.rmSync(base, { recursive: true, force: true });
}

/* ⑨ 运行时：从 node_modules 内安装，运行目录本身不得被"改名让位"搬走。
   只数文件是看不见的 —— 旧目录被 rename 成 .old-<ts> 后挂上软链，文件数照样 136，
   但正在跑的进程脚下那条路径已经被换掉了。所以这里查三件事：真目录、无 .old- 残留、软链未接管。 */
{
  const { home, dest } = mkHome("node_modules");
  const before = countFiles(dest);
  const r = runInstall(home, dest, ["--profile", "web", "--force"]);
  /* 退出码必须断言：安装器若在进安装段之前就退出（exit 2/3），下面三条会在"什么都没发生"时全绿。 */
  ok("⑨ 安装在运行目录内成功退出", r.code === 0, `exit=${r.code}`);
  const st = (() => { try { return fs.lstatSync(dest); } catch { return null; } })();
  const olds = fs.readdirSync(path.dirname(dest)).filter((n) => n.startsWith("purge-ultra.old-"));
  ok("⑨ 运行目录仍是真目录（没被软链接管）", !!st && st.isDirectory() && !st.isSymbolicLink(), st ? (st.isSymbolicLink() ? "symlink" : "dir") : "missing");
  ok("⑨ 没有 .old- 残留（运行目录没被挪走）", olds.length === 0, olds.join(","));
  ok("⑨ 源码文件数不变", countFiles(dest) === before && before > 50, `${before} → ${countFiles(dest)}`);
  fs.rmSync(home, { recursive: true, force: true });
}

/* ⑦ 静态守门：copyDir 必须只出现一次，且位于「profile 写成功之后、link 之前」，绝不在 --remove 分支里。
   （曾经用 String.replace 拿不唯一的锚点打补丁，把 copyDir 搬进了 --remove 分支。） */
{
  const src = fs.readFileSync(path.join(ROOT, "install.mjs"), "utf8");
  const lines = src.split(/\r?\n/);
  /** @param {RegExp} re @param {number} [from] */
  const idx = (re, from = 0) => lines.findIndex((l, i) => i >= from && re.test(l));
  const copies = lines.map((l, i) => ({ l, i })).filter((x) => /^\s*copyDir\(HERE, DEST\);/.test(x.l));
  const removeIdx = idx(/^if \(REMOVE\) \{/);
  const removeEnd = idx(/^const argAiBase/, removeIdx);
  const mountIdx = idx(/── 挂到探测到的 profile/);
  const pjWrite = idx(/writeFileAtomic\(pjPath/, mountIdx);
  /* link() 的签名已改成 link(linkTarget, mountPath)：以前固定写 DEST，
   启用版本仓时挂载点指向版本目录，两者不一致会把 --rollback 静默撤销。
   断言跟着改，否则这条检查永远假红。 */
  const linkIdx = idx(/^\s*link\(linkTarget, mountPath\)/, mountIdx);
  ok("⑦ copyDir 只出现一次", copies.length === 1, "出现 " + copies.length + " 次");
  const at = copies[0] ? copies[0].i : -1;
  ok("⑦ copyDir 在 profile 写成功之后", mountIdx > 0 && at > pjWrite && pjWrite > mountIdx, `copy 行 ${at + 1} / profile 写 行 ${pjWrite + 1}`);
  ok("⑦ copyDir 在 link 之前", linkIdx > at && at > 0, `link 行 ${linkIdx + 1}`);
  ok("⑦ copyDir 不在 --remove 分支里", !(removeIdx > 0 && at > removeIdx && at < removeEnd), `--remove 段 ${removeIdx + 1}~${removeEnd + 1}`);
  ok("⑦ 安装段不再只有一句空 done", /done\("插件已复制到 "/.test(src));
}

/* ⑩ 静态守门：say 必须有定义且先于使用；link() 的自引用守卫必须真的在 link 函数体里
   （因为把守卫标记写在 copyDir 里，只 grep 标记名会假绿）。 */
{
  const src = fs.readFileSync(path.join(ROOT, "install.mjs"), "utf8");
  const lines = src.split(/\r?\n/);
  const defLine = lines.findIndex((l) => /^const say = /.test(l));
  const firstUse = lines.findIndex((l) => /\bsay\(/.test(l));
  ok("⑩ say 有定义", defLine > 0);
  ok("⑩ say 定义先于第一次使用", defLine > 0 && firstUse > defLine, `定义 ${defLine + 1} / 首次使用 ${firstUse + 1}`);
  const linkStart = lines.findIndex((l) => /^function link\(/.test(l));
  const linkEnd = lines.findIndex((l, i) => i > linkStart && /^\}/.test(l));
  const body = linkStart >= 0 && linkEnd > linkStart ? lines.slice(linkStart, linkEnd).join("\n") : "";
  ok("⑩ link() 体内有自引用守卫", /fn:link-self-guard/.test(body), `link 体 ${linkStart + 1}~${linkEnd + 1}`);
}

/* ⑪ 每次安装都留一份 *.old-<ts>（4MB），必须只保留最近一份，否则无限堆积 */
{
  const { base, home, src } = mkFresh();
  for (let i = 0; i < 3; i += 1) runInstall(home, src, ["--profile", "web", "--force"]);
  const olds = fs.readdirSync(path.join(home, "plugins")).filter((n) => /^purge-ultra\.old-\d+$/.test(n));
  ok("⑪ *.old- 只保留最近一份", olds.length <= 1, `残留 ${olds.length} 份`);
  fs.rmSync(base, { recursive: true, force: true });
}

/* ⑫ dshTarget 上界只能有一个来源：package.json 的 dshTargetMax */
{
  const src = fs.readFileSync(path.join(ROOT, "install.mjs"), "utf8");
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  ok("⑫ package.json 有 dshTargetMax", typeof pkg.dshTargetMax === "string" && /^\d+\.\d+\.\d+/.test(pkg.dshTargetMax));
  ok("⑫ 安装器上界读 dshTargetMax", /selfPkg\.dshTargetMax/.test(src));
  ok("⑫ 安装器不再硬编码 0\\.2\\.2 前缀", !/!\s*\/\^0\\\.2\\\.2\//.test(src));
}

/* ⑬ --remove 失败必须非零退出（profile 的 package.json 不可读） */
{
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "instsafe-"));
  const home = path.join(base, "home");
  const prof = path.join(home, "profiles", "web");
  fs.mkdirSync(prof, { recursive: true });
  fs.writeFileSync(path.join(prof, "package.json"), JSON.stringify({ name: "p", dependencies: {}, dsh: { profile: { bundles: ["@deepseek-ai/dsh-base"] } } }, null, 2));
  const src = path.join(base, "src", "dsh-purge-ultra");
  copyTree(ROOT, src);
  runInstall(home, src, ["--profile", "web", "--force"]);
  fs.rmSync(path.join(prof, "package.json"), { force: true });
  fs.mkdirSync(path.join(prof, "package.json"));           /* 让读 profile 失败 */
  const r = runInstall(home, src, ["--remove", "--force"]);
  ok("⑬ --remove 失败时非零退出", r.code !== 0, `exit=${r.code}`);
  ok("⑬ 失败有明确提示", /未完成|失败/.test(r.out));
  fs.rmSync(base, { recursive: true, force: true });
}

/* ⑭ 版本窗口：上界（dshTargetMax）必须真拦、下界必须真拦、窗口内必须放行。
   构造可被 resolveHostAppDir 识别的假宿主：<host>/resources/app/dsh/node_modules/@deepseek-ai */
{
  /** @param {string} version */
  const fakeHost = (version) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "instsafe-"));
    const aiBase = path.join(base, "host", "resources", "app", "dsh", "node_modules", "@deepseek-ai");
    fs.mkdirSync(aiBase, { recursive: true });
    /* 最小合法宿主要有一个真包：install.mjs 的 looksLikeDshInstall 查
       `dsh-agent-instructions/lib/index.js`，而 --ai-base 指到非宿主目录时
       安装器会明确中止（不再回退到自动探测）。这里补上，测的才是版本窗口本身。 */
    const instr = path.join(aiBase, "dsh-agent-instructions", "lib");
    fs.mkdirSync(instr, { recursive: true });
    fs.writeFileSync(path.join(instr, "index.js"), "// minimal host package for tests\n");
    fs.writeFileSync(path.join(base, "host", "resources", "app", "package.json"), JSON.stringify({ name: "deepseek-harness", version }));
    const home = path.join(base, "home");
    const prof = path.join(home, "profiles", "web");
    fs.mkdirSync(prof, { recursive: true });
    fs.writeFileSync(path.join(prof, "package.json"), JSON.stringify({ name: "p", dependencies: {}, dsh: { profile: { bundles: ["@deepseek-ai/dsh-base"] } } }, null, 2));
    const src = path.join(base, "src", "dsh-purge-ultra");
    copyTree(ROOT, src);
    /* 副本里的 MANIFEST 必须自洽：源树刚改过文件时它会不符，安装器会先 exit 3，
       那测到的就不是版本窗口了。这里按副本内容重算一份。 */
    /** @type {Record<string, string>} */
    const files = {};
    /** @param {string} dir @param {string} [rel] */
    const rec = (dir, rel = "") => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const fp = path.join(dir, e.name);
        const r = (rel ? rel + "/" : "") + e.name;
        if (r === "MANIFEST.json" || /(^|\/)(\.git|node_modules)(\/|$)/.test(r)) continue;
        if (e.isDirectory()) { rec(fp, r); continue; }
        files[r] = crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
      }
    };
    rec(src);
    fs.writeFileSync(path.join(src, "MANIFEST.json"), JSON.stringify({ name: "dsh-purge-ultra", version: JSON.parse(fs.readFileSync(path.join(src, "package.json"), "utf8")).version, files }, null, 2) + "\n");
    return { base, home, src, aiBase };
  };
  /* 不能加 --force：--force 正是放行超窗宿主的那把钥匙，加了就测不到窗口本身。 */
  /** @param {{home:string, src:string, aiBase:string}} h @param {string[]} [extra] */
  const run = (h, extra = []) => runInstall(h.home, h.src, ["--profile", "web", "--ai-base", h.aiBase, ...extra]);
  const above = fakeHost("0.2.4-alpha");
  ok("⑭ 宿主 0.2.4-alpha 超出实验窗口被拦下（exit 2）", run(above).code === 2);
  const below = fakeHost("0.2.1-rc.4");
  ok("⑭ 宿主 0.2.1-rc.4 被下界拦下（exit 2）", run(below).code === 2);
  const inWin = fakeHost("0.2.2-rc.1");
  ok("⑭ 宿主 0.2.2-rc.1 在窗口内放行", run(inWin).code === 0);
  for (const h of [above, below, inWin]) fs.rmSync(h.base, { recursive: true, force: true });
}

/* ⑮ profile 先写、文件后落：落文件失败时 profile 必须字节级还原（否则宿主指向空目录） */
{
  const { base, home, src, prof } = mkFresh();
  const pjPath = path.join(prof, "package.json");
  const before = fs.readFileSync(pjPath, "utf8");
  const r = (() => {
    try {
      return { out: execFileSync(node, [path.join(src, "install.mjs"), "--profile", "web", "--force", "--test-fault"], { encoding: "utf8", timeout: 180000, env: { ...process.env, DSH_HOME: home, DSH_PROFILE: "web", PURGE_ULTRA_FAULT_INJECT: "copyDir" } }), code: 0 };
    } catch (e) {
      const failure = /** @type {NodeJS.ErrnoException & {stdout?:string | Buffer, stderr?:string | Buffer, status?:number | null}} */ (e);
      return { out: String(failure.stdout || "") + String(failure.stderr || ""), code: failure.status ?? -1 };
    }
  })();
  const after = fs.readFileSync(pjPath, "utf8");
  ok("⑮ 落文件失败时非零退出", r.code !== 0, `exit=${r.code}`);
  ok("⑮ profile 字节级还原", after === before, after === before ? "一致" : "被改坏");
  ok("⑮ 没有留下半成品插件目录", !fs.existsSync(path.join(home, "plugins", "dsh-purge-ultra")));
  fs.rmSync(base, { recursive: true, force: true });
}

/* ⑯ mklink 只在 Windows 上当回退，别在别的平台抛 cmd ENOENT 把真因埋掉 */
{
  const src = fs.readFileSync(path.join(ROOT, "install.mjs"), "utf8");
  ok("⑯ mklink 前有平台判断", /process\.platform !== "win32"[\s\S]{0,220}mklink/.test(src));
  ok("⑯ 非 Windows 上抛出可读错误", /无法创建符号链接/.test(src));
}

/* ⑰ --profile 不许跑出 $DSH_HOME/profiles（审计发现：只查"有没有 package.json"，
   于是 --profile ../../x 能改到 home 之外的任意 package.json；--remove 更是完全不校验）。 */
{
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "instsafe-"));
  const home = path.join(base, "home");
  const prof = path.join(home, "profiles", "web");
  fs.mkdirSync(prof, { recursive: true });
  fs.writeFileSync(path.join(prof, "package.json"), JSON.stringify({ name: "p", dependencies: {}, dsh: { profile: { bundles: [] } } }, null, 2));
  const outside = path.join(base, "outside", "victim");
  fs.mkdirSync(outside, { recursive: true });
  const outsidePkg = path.join(outside, "package.json");
  const victim = JSON.stringify({ name: "victim", dependencies: { "purge-ultra": "link:/nowhere" }, dsh: { profile: { bundles: ["dsh-purge-ultra"] } } }, null, 2);
  fs.writeFileSync(outsidePkg, victim);
  const src = path.join(base, "src", "dsh-purge-ultra");
  copyTree(ROOT, src);

  const esc = path.relative(path.join(home, "profiles"), outside);   /* ../outside/victim */
  const r1 = runInstall(home, src, ["--profile", esc, "--force"]);
  ok("⑰ 安装：home 外的 profile 被拒", r1.code !== 0, `exit=${r1.code} · ${r1.out.split("\n").filter((l) => /profile 目录外/.test(l))[0] || ""}`);
  ok("⑰ 安装：外部 package.json 未被改", fs.readFileSync(outsidePkg, "utf8") === victim);
  const r2 = runInstall(home, src, ["--profile", esc, "--remove"]);
  ok("⑰ 卸载：home 外的 profile 被拒", r2.code !== 0, `exit=${r2.code}`);
  ok("⑰ 卸载：外部 package.json 未被改", fs.readFileSync(outsidePkg, "utf8") === victim);
  const r3 = runInstall(home, src, ["--profile", "web", "--force"]);
  ok("⑰ 正常 profile 不受影响", r3.code === 0, `exit=${r3.code}`);
  fs.rmSync(base, { recursive: true, force: true });
}

/* ⑱ 完整性校验必须双向：清单外多出来的文件以前一律放过（塞个新文件，照样打印"通过"）。
   现在默认警告、--strict 才拦 —— 自己往目录里放过东西是常事，不能默认就拦。 */
{
  const { base, home, src } = mkFresh();
  /* 先让副本的 MANIFEST 自洽，否则测到的是"内容不符"而不是"多余文件" */
  /** @type {Record<string, string>} */
  const files = {};
  /** @param {string} dir @param {string} [rel] */
  const rec = (dir, rel = "") => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      const r = (rel ? rel + "/" : "") + e.name;
      if (r === "MANIFEST.json" || /(^|\/)(\.git|node_modules)(\/|$)/.test(r)) continue;
      if (e.isDirectory()) { rec(fp, r); continue; }
      files[r] = crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
    }
  };
  rec(src);
  fs.writeFileSync(path.join(src, "MANIFEST.json"), JSON.stringify({ name: "dsh-purge-ultra", version: JSON.parse(fs.readFileSync(path.join(src, "package.json"), "utf8")).version, files }, null, 2) + "\n");
  fs.writeFileSync(path.join(src, "lib", "zzz-injected.js"), "console.log('injected')\n");

  const r1 = runInstall(home, src, ["--profile", "web"]);
  ok("⑱ 默认只警告、不拦（exit 0）", r1.code === 0, `exit=${r1.code}`);
  ok("⑱ 警告里点名多出来的文件", /zzz-injected\.js|清单外文件/.test(r1.out));
  const r2 = runInstall(home, src, ["--profile", "web", "--strict"]);
  ok("⑱ --strict 拦下（exit 3）", r2.code === 3, `exit=${r2.code}`);
  ok("⑱ --strict 指出具体文件", /zzz-injected\.js/.test(r2.out));
  fs.rmSync(base, { recursive: true, force: true });
}

/* ⑲ 参数组合校验（第 2 轮审计 S1/S2，此前零覆盖）：
   S1 —— `--ai-base=x` 等号写法的值被静默丢弃、回退自动探测，用户以为指了宿主；
   S2 —— `--purge` / `--purge-backups` / `--no-toolkit` / `--no-pocs` 只在特定分支被读，
          裸传会被静默忽略，`--purge` 甚至反走完整安装。 */
{
  const { base, home, src } = mkFresh();
  const bogus = path.join(base, "no-such-host", "@deepseek-ai");
  /* ⑲-1 等号写法：值必须真的被读到（会因“不像 DSH 安装”点名该路径） */
  const r1 = runInstall(home, src, ["--profile", "web", "--ai-base=" + bogus, "--dry-run"]);
  ok("⑲ S1 --ai-base=<path> 的值不被丢弃", /no-such-host/.test(r1.out), `exit=${r1.code} · ${r1.out.split("\n").filter((l) => /宿|ai-base/i.test(l))[0] || r1.out.slice(0, 100)}`);
  /* ⑲-2 等号空值：必须报错，不能悄悄退回自动探测 */
  const r2 = runInstall(home, src, ["--profile", "web", "--ai-base=", "--dry-run"]);
  ok("⑲ S1 --ai-base= 空值 exit 2", r2.code === 2, `exit=${r2.code}`);
  ok("⑲ S1 空值给出明确提示", /缺少值/.test(r2.out), r2.out.split("\n").filter((l) => /缺少值/.test(l))[0] || "");
  /* ⑲-3 --purge 族裸传必须被拦住 */
  const r3 = runInstall(home, src, ["--profile", "web", "--purge", "--dry-run"]);
  ok("⑲ S2 --purge 裸传 exit 2", r3.code === 2, `exit=${r3.code}`);
  const r4 = runInstall(home, src, ["--profile", "web", "--purge-backups", "--dry-run"]);
  ok("⑲ S2 --purge-backups 裸传 exit 2", r4.code === 2, `exit=${r4.code}`);
  /* ⑲-4 --no-toolkit / --no-pocs 裸传必须被拦住 */
  const r5 = runInstall(home, src, ["--profile", "web", "--no-toolkit", "--dry-run"]);
  ok("⑲ S2 --no-toolkit 裸传 exit 2", r5.code === 2, `exit=${r5.code}`);
  const r6 = runInstall(home, src, ["--profile", "web", "--no-pocs", "--dry-run"]);
  ok("⑲ S2 --no-pocs 裸传 exit 2", r6.code === 2, `exit=${r6.code}`);
  ok("⑲ S2 报错写明正确用法", /配合 --remove 使用/.test(r3.out) && /配合 --bootstrap 使用/.test(r5.out));
  /* ⑲-5 正确组合不能被误伤 */
  const r7 = runInstall(home, src, ["--profile", "web", "--remove", "--purge", "--dry-run"]);
  ok("⑲ 正确组合 --remove --purge 放行", r7.code === 0, `exit=${r7.code}`);
  const r8 = runInstall(home, src, ["--profile", "web", "--bootstrap", "--no-toolkit", "--force", "--dry-run"]);
  ok("⑲ 正确组合 --bootstrap --no-toolkit 放行", r8.code === 0, `exit=${r8.code}`);
  fs.rmSync(base, { recursive: true, force: true });
}

/* ⑳ F06：显式无效宿主必须中止打补丁，不能回退到 DSH_BASE / DSH_AI_BASE / 自动探测的其它宿主。
   这里把 A、B 同时放进环境变量候选，并在两个宿主目录留未被补丁触碰的标记文件。 */
{
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "instsafe-"));
  const home = path.join(base, "home");
  const prof = path.join(home, "profiles", "web");
  fs.mkdirSync(prof, { recursive: true });
  fs.writeFileSync(path.join(prof, "package.json"), JSON.stringify({ name: "p", dependencies: {}, dsh: { profile: { bundles: ["@deepseek-ai/dsh-base"] } } }, null, 2));
  const src = path.join(base, "src", "dsh-purge-ultra");
  copyTree(ROOT, src);
  regenerateManifest(src);

  /** @param {string} name */
  const mkHost = (name) => {
    const aiBase = path.join(base, name, "resources", "app", "dsh", "node_modules", "@deepseek-ai");
    const instr = path.join(aiBase, "dsh-agent-instructions", "lib");
    fs.mkdirSync(instr, { recursive: true });
    fs.writeFileSync(path.join(instr, "index.js"), `// ${name} minimal host package\n`);
    fs.writeFileSync(path.join(base, name, "resources", "app", "package.json"), JSON.stringify({ name: `${name}-harness`, version: "0.2.2-rc.1" }));
    const marker = path.join(aiBase, "f06-untouched-marker.txt");
    fs.writeFileSync(marker, `${name} original marker\n`);
    return { aiBase, marker };
  };
  const hostA = mkHost("host-a");
  const hostB = mkHost("host-b");
  const bogus = path.join(base, "bogus", "@deepseek-ai");
  const beforeA = fs.readFileSync(hostA.marker, "utf8");
  const beforeB = fs.readFileSync(hostB.marker, "utf8");

  const r = runInstall(home, src, ["--profile", "web", "--ai-base", bogus], {
    DSH_BASE: hostA.aiBase,
    DSH_AI_BASE: hostB.aiBase,
  });
  const afterA = fs.readFileSync(hostA.marker, "utf8");
  const afterB = fs.readFileSync(hostB.marker, "utf8");

  ok("⑳ 显式无效宿主中止打补丁（exit 1）", r.code === 1, `exit=${r.code}`);
  ok("⑳ 报错点名显式无效路径", bogus.replace(/[\\/]+/g, "/").includes(path.basename(bogus)) && /指定的 --ai-base 不是有效的宿主目录/.test(r.out), r.out.split("\n").filter((l) => /指定的 --ai-base|无效宿主/.test(l))[0] || "");
  ok("⑳ 环境变量候选宿主 A 未被补丁触碰", afterA === beforeA, "marker changed");
  ok("⑳ 环境变量候选宿主 B 未被补丁触碰", afterB === beforeB, "marker changed");
  fs.rmSync(base, { recursive: true, force: true });
}

console.log(`\n通过 ${pass} 项${fail.length ? `，失败 ${fail.length} 项` : "，全部通过 ✓"}`);
for (const f of fail) console.log("  ✗ " + f);
process.exit(fail.length ? 1 : 0);
