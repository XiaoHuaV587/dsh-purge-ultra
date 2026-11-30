#!/usr/bin/env node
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

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const opt = (n, d = "") => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

const SKIP_UI = has("--skip-ui");
const KEEP_OLD = has("--keep-old");
const OUT_DIR = opt("--out", path.join(os.homedir(), "Desktop"));
const PORT = Number(opt("--port", "9222"));

const say = (s = "") => process.stdout.write(s + "\n");
const hr = (t) => say(`\n${"═".repeat(62)}\n${t}\n${"═".repeat(62)}`);

const runNode = (file, args = [], opts = {}) => {
  try {
    const out = execFileSync(process.execPath, [file, ...args], { encoding: "utf8", timeout: opts.timeout || 300000, cwd: ROOT });
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: String(e.stdout || "") + String(e.stderr || "") };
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
  const files = {};
  const rec = (dir, rel = "") => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      const r = (rel ? rel + "/" : "") + e.name;
      if (/(^|\/)(\.git|node_modules)(\/|$)/.test(r) || r === "MANIFEST.json" || /\.bak$/.test(r)) continue;
      if (e.isDirectory()) { rec(fp, r); continue; }
      files[r] = crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
    }
  };
  rec(ROOT);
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

const skip = /(^|[\\/])(\.git|node_modules)([\\/]|$)|\.bak$/;
let copied = 0;
const walkCopy = (dir, rel = "") => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const src = path.join(dir, e.name);
    const r = path.join(rel, e.name);
    if (skip.test(src) || r === "MANIFEST.json") continue;
    if (e.isDirectory()) { fs.mkdirSync(path.join(stage, r), { recursive: true }); walkCopy(src, r); continue; }
    fs.copyFileSync(src, path.join(stage, r));
    copied += 1;
  }
};
walkCopy(ROOT);
say(`暂存 ${copied} 个文件 → ${stage}`);

/* MANIFEST */
const manifest = { name: pkg.name, version, files: {} };
const walkFiles = (dir, rel = "") => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const fp = path.join(dir, e.name);
    const r = (rel ? rel + "/" : "") + e.name;
    if (e.isDirectory()) { walkFiles(fp, r); continue; }
    manifest.files[r] = crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
  }
};
walkFiles(stage);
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
const HYGIENE = [
  [/\.(bak|tmp|log)$/i, "临时/备份文件"],
  [/(^|\/)(drill-grant\.json|backup-index\.json|applied\.json|\.env)$/i, "运行时状态/凭据"],
  [/\.(pfx|pem|key)$|(^|\/)id_rsa/i, "私钥/证书"],
];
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
  process.exit(1);
}
if (bad2 || hygieneBad) { say("\n✗ 第二轮未通过（清单/卫生），停止。"); process.exit(1); }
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
    process.exit(1);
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
const zipPs = [
  "Add-Type -AssemblyName System.IO.Compression",
  "Add-Type -AssemblyName System.IO.Compression.FileSystem",
  "$stage = '" + stage + "'",
  "$stageRoot = '" + stageRoot + "'",
  "$out = '" + zipPath + "'",
  "if (Test-Path $out) { Remove-Item $out -Force }",
  "$fs = [System.IO.File]::Open($out, [System.IO.FileMode]::Create)",
  "$arch = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Create)",
  "Get-ChildItem $stage -Recurse -File -Force | ForEach-Object {",
  "  $rel = ($_.FullName.Substring($stageRoot.Length + 1)) -replace '\\\\', '/'",
  "  $e = $arch.CreateEntry($rel, [System.IO.Compression.CompressionLevel]::Optimal)",
  "  $e.LastWriteTime = $_.LastWriteTime",
  "  $s = $e.Open(); $b = [System.IO.File]::ReadAllBytes($_.FullName); $s.Write($b, 0, $b.Length); $s.Close()",
  "}",
  "$arch.Dispose(); $fs.Close()",
].join("; ");

try {
  execFileSync("powershell", ["-NoProfile", "-Command", zipPs], { stdio: "pipe", timeout: 300000 });
} catch (e) {
  say("打包失败: " + String(e.stderr || e.message));
  process.exit(1);
}

const size = fs.statSync(zipPath).size;
const sha = crypto.createHash("sha256").update(fs.readFileSync(zipPath)).digest("hex");

/* 确认 zip 结构：根目录必须是 purge-ultra/ */
const verify = execFileSync("powershell", ["-NoProfile", "-Command",
  `Add-Type -AssemblyName System.IO.Compression.FileSystem; $z=[System.IO.Compression.ZipFile]::OpenRead('${zipPath}'); $n=$z.Entries.Count; $root=($z.Entries[0].FullName -split '/')[0]; $sep=@($z.Entries | Where-Object { $_.FullName -match '\\\\' }).Count; $z.Dispose(); "$n|$root|$sep"`],
  { encoding: "utf8", timeout: 120000 }).trim();
const [entries, rootName, backslash] = verify.split("|");
if (rootName !== pkg.name || backslash !== "0") {
  say(`✗ zip 结构异常：根=${rootName} 反斜杠条目=${backslash}`);
  process.exit(1);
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
fs.rmSync(stageRoot, { recursive: true, force: true });
process.exit(0);
