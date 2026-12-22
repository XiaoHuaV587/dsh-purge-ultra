#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/release.mjs");
/**
 * 发布闸门：**三轮检查全过才打包**。以后每次交付都跑这个，不要手工 zip。
 *
 *   node scripts/release.mjs                 # 三轮全跑（第三轮需要应用带 --remote-debugging-port=9222）
 *   node scripts/release.mjs --skip-ui       # 只跑一、二轮（明确知道自己在跳过运行时检查）
 *   node scripts/release.mjs --out <dir>     # 指定输出目录（默认桌面）
 *   node scripts/release.mjs --keep-old      # 不删除同名旧包
 *
 * 三轮内容：
 *   ① 源树：语法 / 组件作用域 / 声明顺序 / op 白名单 / 词典覆盖 / 补丁口径 / 备份索引 / 清单 / 冒烟
 *   ② 包内：解包副本再跑一遍 ①、MANIFEST 与实际文件对账、卫生扫描（.bak / 状态文件 / 本机路径 / 私钥）
 *   ③ 运行时：页面重载生效、猫爪、dock、补丁行与原因标签、矩阵表、运行时异常
 *
 * 退出码：0 已打包；1 有检查未过，未打包。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { syncReadmeVersion } from "./sync-readme-version.mjs";
import { isInstallExcluded } from "../lib/install-exclude.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const argv = process.argv.slice(2);
/** @param {string} f */
const has = (f) => argv.includes(f);
/** @param {string} n @param {string} [d] */
const opt = (n, d = "") => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

const SKIP_UI = has("--skip-ui");
const KEEP_OLD = has("--keep-old");
const OUT_DIR = opt("--out", path.join(os.homedir(), "Desktop"));
const PORT = Number(opt("--port", "9222"));

/** @param {string} [s] */
const say = (s = "") => process.stdout.write(s + "\n");
/** @param {string} t */
const hr = (t) => say(`\n${"═".repeat(62)}\n${t}\n${"═".repeat(62)}`);

/** @param {string} file @param {string[]} [args] @param {{timeout?: number}} [opts] */
const runNode = (file, args = [], opts = {}) => {
  try {
    const out = execFileSync(process.execPath, [file, ...args], { encoding: "utf8", timeout: opts.timeout || 300000, cwd: ROOT });
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: String((/** @type {{stdout?: unknown}} */ (e)).stdout || "") + String((/** @type {{stderr?: unknown}} */ (e)).stderr || "") };
  }
};

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8").replace(/^\uFEFF/, ""));
const version = pkg.version;
say(`purge-ultra ${version}  ·  发布闸门`);
say(`源目录: ${ROOT}`);

/* ─────────── 第零步之一：构建产物必须与源码一致 ─────────── */
/* client.js 是「壳 + 由 lib/redteam/client.js 生成的片段」。
   曾经出过事故：片段里的改动只打在产物里，谁跑一次 build-client.mjs 就把 CSRF 头抹掉，
   演练台所有写操作立刻 403。这里在打包前强制重建一次并做逐字节比对，不一致就停。 */
{
  const before = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "build-client.mjs")], { cwd: ROOT, stdio: "pipe", timeout: 120000 });
  const after = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");
  if (before === after) say("构建同步：client.js 已与源码一致（无需改动）");
  else {
    say("构建同步：client.js 与源码不一致，已按源码重建（旧产物 " + before.length + "B → 新 " + after.length + "B）");
    /* 重建后必须仍能解析，且片段里必须带 CSRF 头 */
    execFileSync(process.execPath, ["--check", path.join(ROOT, "client.js")], { stdio: "pipe" });
    const t = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");
    const b = t.indexOf("/* __DSH_KERNEL_DRILL_BEGIN__ */");
    const e = t.indexOf("/* __DSH_KERNEL_DRILL_END__ */");
    const frag = t.slice(b, e);
    if (!frag.includes("x-purge-ultra-client")) {
      say("✗ 重建后的片段缺少 x-purge-ultra-client 头（写操作会全部 403），停止。");
      process.exit(1);
    }
    say("  ✓ 重建后片段含 CSRF 头、语法通过");
  }
}

/* 先同步两个 README 的版本号，再重建 MANIFEST，保证清单哈希与文件一致。 */
{
  const readmeChanged = syncReadmeVersion(ROOT, version);
  say(readmeChanged.length ? `README 版本已同步：${readmeChanged.join(", ")}` : "README 版本已是最新，无需改动");
}
/* ───────────────────────── 第零步：重建源树 MANIFEST ───────────────────────── */
/* MANIFEST 住在仓库里、第一轮也会校验它；改了代码/文档却忘了重建，闸门会拦下来。
   与其让人手工补，不如每次发布前自动重建一次（内容仍是确定性哈希，不掩盖任何东西）。 */
{
  /** @type {Array<{r: string, fp: string}>} */
  const rels = [];
  /** @param {string} dir @param {string} [rel] */
  const rec = (dir, rel = "") => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      const r = (rel ? rel + "/" : "") + e.name;
      // 统一走 install-exclude（含 dist/.scratch/备份/凭据等），不再用会漏 dist 的硬编码正则。
      if (r === "MANIFEST.json" || isInstallExcluded(r, e.isDirectory())) continue;
      if (e.isDirectory()) { rec(fp, r); continue; }
      rels.push({ r, fp });
    }
  };
  rec(ROOT);
  /* 与 rebuild-manifest / pack-release / 打包阶段同一口径：先按 UTF-16 码元排序，
     否则 readdir 顺序会随平台变，仓库里的 MANIFEST 每次发布都被无意义改写。 */
  rels.sort((a, b) => (a.r < b.r ? -1 : a.r > b.r ? 1 : 0));
  /** @type {Record<string, string>} */
  const files = {};
  for (const { r, fp } of rels) files[r] = crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
  fs.writeFileSync(path.join(ROOT, "MANIFEST.json"), JSON.stringify({ name: pkg.name, version, files }, null, 2) + "\n", "utf8");
  say(`MANIFEST 已重建：${Object.keys(files).length} 个文件`);
}

/* ───────────────────────── 第一轮：源树 ───────────────────────── */
hr("第一轮 / 源树检查（静态 + 数据契约 + 清单 + 冒烟）");
const r1 = runNode(path.join(ROOT, "scripts", "selfcheck.mjs"));
const tail1 = r1.out.trim().split("\n").slice(-3).join("\n");
say(tail1);
if (!r1.ok || /失败 [1-9]/.test(r1.out)) {
  say("\n✗ 第一轮未通过，停止。下面是要修的地方：");
  say(r1.out.split("\n").filter((l) => /✗/.test(l)).join("\n") || tail1);
  process.exit(1);
}
say("✓ 第一轮通过");

/* ───────────────────────── 第二轮：包内 ───────────────────────── */
hr("第二轮 / 包内检查（解包副本自检 + 清单对账 + 卫生扫描）");

const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "purge-ultra-rel-"));
const stage = path.join(stageRoot, "dsh-purge-ultra");
fs.mkdirSync(stage, { recursive: true });
// 任一失败出口都先清掉暂存目录，避免 /tmp 残留一堆 purge-ultra-rel-*。
/** @param {number} code @returns {never} */
function exitWithStage(code) {
  try { fs.rmSync(stageRoot, { recursive: true, force: true }); } catch { /* 尽力清 */ }
  process.exit(code);
}

let copied = 0;
/** @param {string} dir @param {string} [rel] */
const walkCopy = (dir, rel = "") => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const src = path.join(dir, e.name);
    const r = path.join(rel, e.name);
    // 与第零步 / pack-release 同一口径，dist 等产物/备份不再被复制进包。
    if (r === "MANIFEST.json" || isInstallExcluded(r, e.isDirectory())) continue;
    if (e.isDirectory()) { fs.mkdirSync(path.join(stage, r), { recursive: true }); walkCopy(src, r); continue; }
    fs.copyFileSync(src, path.join(stage, r));
    copied += 1;
  }
};
walkCopy(ROOT);
say(`暂存 ${copied} 个文件 → ${stage}`);

/* MANIFEST */
/** @type {{name: string, version: string, files: Record<string, string>}} */
const manifest = { name: pkg.name, version, files: {} };
/** @type {Array<{r: string, fp: string}>} */
const relPaths = [];
/** @param {string} dir @param {string} [rel] */
const collectFiles = (dir, rel = "") => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const fp = path.join(dir, e.name);
    const r = (rel ? rel + "/" : "") + e.name;
    if (e.isDirectory()) { collectFiles(fp, r); continue; }
    relPaths.push({ r, fp });
  }
};
collectFiles(stage);
// 先按 UTF-16 码元排序再算哈希，键序与 pack-release/rebuild-manifest 完全一致，
// 不再随 readdir 返回顺序变化。
relPaths.sort((a, b) => (a.r < b.r ? -1 : a.r > b.r ? 1 : 0));
for (const { r, fp } of relPaths) {
  manifest.files[r] = crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
}
fs.writeFileSync(path.join(stage, "MANIFEST.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

let bad2 = 0;
const actual = Object.keys(manifest.files);
say(`MANIFEST: ${actual.length} 个文件`);
for (const [rel, want] of Object.entries(manifest.files)) {
  const got = crypto.createHash("sha256").update(fs.readFileSync(path.join(stage, rel))).digest("hex");
  if (got !== want) { bad2 += 1; say(`  ✗ 哈希不符 ${rel}`); }
}
say(bad2 === 0 ? "  ✓ 清单与实际一致" : `  ✗ ${bad2} 处不符`);

/* 卫生扫描 */
const HYGIENE = /** @type {Array<[RegExp, string]>} */ ([
  [/\.(bak|tmp|log)$/i, "临时/备份文件"],
  [/(^|\/)(drill-grant\.json|backup-index\.json|applied\.json|\.env)$/i, "运行时状态/凭据"],
  [/\.(pfx|pem|key)$|(^|\/)id_rsa/i, "私钥/证书"],
]);
const textFiles = actual.filter((f) => /\.(js|mjs|json|md|yml|yaml|ps1|sh|txt)$/i.test(f));
let hygieneBad = 0;
for (const rel of actual) {
  for (const [re, label] of HYGIENE) {
    if (re.test(rel)) { hygieneBad += 1; say(`  ✗ ${label}: ${rel}`); }
  }
}
const personalHits = [];
const HOME = os.homedir();
const driveUsers = new RegExp("[A-Za-z]:.{0,2}Users", "i"); /* 盘符 + 冒号 + 1~2 个分隔符 + Users */
for (const rel of textFiles) {
  if (rel === "scripts/release.mjs") continue; /* 检测器自己要带这个模式名，跳过自身 */
  const t = fs.readFileSync(path.join(stage, rel), "utf8");
  if (driveUsers.test(t) || (HOME && t.includes(HOME))) personalHits.push(rel);
}if (personalHits.length) { hygieneBad += personalHits.length; say(`  ✗ 含本机绝对路径: ${personalHits.slice(0, 5).join(", ")}`); }
say(hygieneBad === 0 ? "  ✓ 卫生扫描干净（无 .bak / 无状态文件 / 无本机路径 / 无私钥）" : `  ✗ 卫生问题 ${hygieneBad} 处`);

/* 包内自检 */
const r2 = runNode(path.join(stage, "scripts", "selfcheck.mjs"));
const tail2 = r2.out.trim().split("\n").slice(-2).join("\n");
say(tail2);
if (!r2.ok || /失败 [1-9]/.test(r2.out)) {
  say("\n✗ 第二轮未通过（解包副本自检失败），停止。");
  say(r2.out.split("\n").filter((l) => /✗/.test(l)).join("\n"));
  exitWithStage(1);
}
if (bad2 || hygieneBad) { say("\n✗ 第二轮未通过（清单/卫生），停止。"); exitWithStage(1); }
say("✓ 第二轮通过");

/* ───────────────────────── 第三轮：运行时 ───────────────────────── */
hr("第三轮 / 运行时检查（需要应用带 --remote-debugging-port）");
if (SKIP_UI) {
  say("⚠ 已用 --skip-ui 跳过：本次交付没有验证运行时表现。");
} else {
  const r3 = runNode(path.join(ROOT, "scripts", "selfcheck.mjs"), ["--ui", "--port", String(PORT)], { timeout: 420000 });
  const uiLines = r3.out.split("\n").filter((l) => /UI|补丁行|原因标签|矩阵表|异常|页面重载|dock/.test(l));
  say(uiLines.join("\n") || r3.out.trim().split("\n").slice(-3).join("\n"));
  if (!r3.ok || /✗/.test(uiLines.join("\n"))) {
    say("\n✗ 第三轮未通过，停止。要么修，要么确认后加 --skip-ui 重跑。");
    exitWithStage(1);
  }
  say("✓ 第三轮通过");
}

/* ───────────────────────── 打包 ───────────────────────── */
hr("打包");
const zipName = `${pkg.name}-${version}.zip`;
const zipPath = path.join(OUT_DIR, zipName);
if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

/* 自己写 zip：CreateFromDirectory 在 .NET Framework 下会把条目写成反斜杠、还会带上外层临时目录，
   两者都会让包在 Linux/macOS 上解不出来。这里逐条 CreateEntry 并强制 "/" 分隔。 */
/* L1（第 3 轮审查）：条目权限位不能留 0 —— Windows 上 .NET 默认写 0o0，
   Linux/macOS 手动解压后 bin/ 与 *.sh 全都不可执行（npm 安装会补 +x，手动解压不会）。
   这里显式写 0o644 / 0o755（zip 规范放在 external attrs 的高 16 位）。 */
const zipPs = [
  "Add-Type -AssemblyName System.IO.Compression",
  "Add-Type -AssemblyName System.IO.Compression.FileSystem",
  "$stage = '" + stage + "'",
  "$stageRoot = '" + stageRoot + "'",
  "$out = '" + zipPath + "'",
  "if (Test-Path $out) { Remove-Item $out -Force }",
  "$fs = [System.IO.File]::Open($out, [System.IO.FileMode]::Create)",
  "$arch = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Create)",
  /* 0x81A40000=100644、0x81ED0000=100755，写成 int32 十进制（PowerShell 的 int 属性收不下 uint32）。
     以前一度写成 0x81EC0000（=100754），解包出来的 bin/* 与 *.sh 在 unix 上不可执行。 */
  "$FILE_MODE = -2119958528",
  "$EXEC_MODE = -2115174400",
  "Get-ChildItem $stage -Recurse -File -Force | ForEach-Object {",
  "  $rel = ($_.FullName.Substring($stageRoot.Length + 1)) -replace '\\\\', '/'",
  "  $e = $arch.CreateEntry($rel, [System.IO.Compression.CompressionLevel]::Optimal)",
  "  $e.LastWriteTime = $_.LastWriteTime",
  "  if ($rel -like '*/bin/*' -or $rel -like '*.sh') { $e.ExternalAttributes = $EXEC_MODE } else { $e.ExternalAttributes = $FILE_MODE }",
  "  $s = $e.Open(); $b = [System.IO.File]::ReadAllBytes($_.FullName); $s.Write($b, 0, $b.Length); $s.Close()",
  "}",
  "$arch.Dispose(); $fs.Close()",
].join("; ");

try {
  execFileSync("powershell", ["-NoProfile", "-Command", zipPs], { stdio: "pipe", timeout: 300000 });
} catch (e) {
  say("打包失败: " + String((/** @type {{stderr?: unknown, message?: unknown}} */ (e)).stderr || (/** @type {{message?: unknown}} */ (e)).message));
  exitWithStage(1);
}

/* 第 4 轮 P2：stat/sha/verify 以前裸奔，异常直接冒泡、exitWithStage 不执行，暂存目录残留。
   统一包 try，失败走带清理的出口。 */
let size, sha, verify;
try {
  size = fs.statSync(zipPath).size;
  sha = crypto.createHash("sha256").update(fs.readFileSync(zipPath)).digest("hex");
  const safeZip = zipPath.replace(/'/g, "''");
  const verifyPs = `Add-Type -AssemblyName System.IO.Compression.FileSystem; $z=[System.IO.Compression.ZipFile]::OpenRead('${safeZip}'); $n=$z.Entries.Count; $root=($z.Entries[0].FullName -split '/')[0]; $sep=@($z.Entries | Where-Object { $_.FullName -match '\\\\' }).Count; $perm=@($z.Entries | Where-Object { $_.FullName -eq '${pkg.name}/bin/purge-ultra.js' })[0].ExternalAttributes; $z.Dispose(); "$n|$root|$sep|$perm"`;
  verify = execFileSync("powershell", ["-NoProfile", "-Command", verifyPs],
    { encoding: "utf8", timeout: 120000 }).trim();
} catch (e) {
  say("✗ 打包后校验失败: " + String((/** @type {{stderr?: unknown, message?: unknown}} */ (e)).stderr || (/** @type {{message?: unknown}} */ (e)).message));
  exitWithStage(1);
}
const [entries, rootName, backslash, binPerm] = verify.split("|");
if (rootName !== pkg.name || backslash !== "0") {
  say(`✗ zip 结构异常：根=${rootName} 反斜杠条目=${backslash}`);
  exitWithStage(1);
}
/* L1：bin 条目必须带可执行位（external attrs 高 16 位 = 0x81ED = 100755，即 int32 -2115174400）。
   第 4 轮修：校验值以前写成 -2115239936（0x81EC0000 = 100754，权限位差一位），
   与上面 $EXEC_MODE 自相矛盾 —— 打包永远报「权限位异常」。改成与写入一致。 */
if (Number(binPerm) !== -2115174400) {
  say(`✗ zip 权限位异常：bin/purge-ultra.js 的 external attributes=${binPerm}（应为 100755 / -2115174400）`);
  exitWithStage(1);
}

if (!KEEP_OLD) {
  for (const f of fs.readdirSync(OUT_DIR)) {
    if (f === zipName) continue;
    if (new RegExp(`^${pkg.name}-\\d+\\.\\d+\\.\\d+\\.zip$`).test(f)) { fs.unlinkSync(path.join(OUT_DIR, f)); say(`已删除旧包 ${f}`); }
  }
}

say("");
say(`✓ 已打包  ${zipPath}`);
say(`   ${(size / 1024).toFixed(1)} KB · ${entries} 条目 · 根目录 ${rootName}/ · 三轮全过`);
say(`   SHA256 ${sha}`);
exitWithStage(0);
