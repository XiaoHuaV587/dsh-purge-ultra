#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/pack-release.mjs");
/**
 * pack-release.mjs —— 发布打包（纯 Node，无外部 zip 依赖）
 *
 * 安全规则：
 *  1. 文件清单优先 `git ls-files`（.gitignore 已生效的目录里）；没有 .git 才走目录遍历。
 *  2. 显式排除内部台账/评估结果/凭据类文件（即使不在 .gitignore 也拒绝打包）。
 *  3. 打包前逐文件内容扫描（私钥/令牌/常见密钥串）；命中即失败。
 *  4. 重建 MANIFEST.json（name/version + 每文件 sha256），与包内容一致。
 *  5. 用内置 zlib 直接写 zip，不依赖系统 zip 命令。
 *
 * 用法：node scripts/pack-release.mjs [--out dist] [--scan-only]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { isInstallExcluded } from "../lib/install-exclude.js";
import { extractZipBuffer, listZipEntries } from "../lib/zip-extract.js";
import { syncReadmeVersion } from "./sync-readme-version.mjs";
import { isRuntimeFile } from "./runtime-files.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** @typedef {{ name: string, version: string, files: Record<string, string> }} ReleaseManifest */
const pkg = /** @type {{ name: string, version?: string }} */ (JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")));
const VERSION = String(pkg.version || "0.0.0");
const TOP_DIR = "dsh-purge-ultra";

// 内部文件黑名单：统一走 lib/install-exclude.js（无论 .gitignore 怎么写，凭据/锁定/备份/台账都不进包）。

// 敏感内容扫描：命中即拒绝打包
const SENSITIVE_CONTENT = [
  /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9]{20,}\b/,
  /\bxox[bap]-[A-Za-z0-9-]{10,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /ghp_[A-Za-z0-9]{30,}/,
  /\b[0-9a-f]{64}\s*[:#]\s*(api[_-]?key|token|secret)\b/i,
];

/** @param {string} rel */
function isDenied(rel) {
  const isDir = rel.endsWith("/");
  const norm = isDir ? rel.slice(0, -1) : rel;
  return isInstallExcluded(norm, isDir);
}

/** 文件清单：git ls-files 优先；无 .git 时走目录遍历。 */
/** @returns {string[]} */
function listFiles() {
  const hasGit = fs.existsSync(path.join(ROOT, ".git"));
  if (hasGit) {
    try {
      const [tracked, untracked] = [
        execFileSync("git", ["-C", ROOT, "ls-files"], {
          encoding: "utf8",
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        }),
        execFileSync("git", ["-C", ROOT, "ls-files", "--others", "--exclude-standard"], {
          encoding: "utf8",
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        }),
      ];
      const files = [tracked, untracked]
        .join("\n")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      return [...new Set(files)].filter((rel) => !isDenied(rel));
    } catch (e) {
      const message = /** @type {{ message?: string }} */ (e)?.message
      console.warn("git ls-files 失败，退回目录遍历：", String(message || e));
    }
  }
  /** @type {string[]} */
  const files = [];
  /** @param {string} dir */
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = path.relative(ROOT, path.join(dir, ent.name)).split(path.sep).join("/");
      if (ent.isDirectory()) {
        if (!isDenied(rel + "/")) walk(path.join(dir, ent.name));
      } else if (ent.isFile() && !isDenied(rel)) {
        files.push(rel);
      }
    }
  };
  walk(ROOT);
  return files.sort();
}

/** 内容扫描：文本文件逐字节查敏感串。 */
/** @param {string} rel @param {Buffer} buf */
function scanContent(rel, buf) {
  if (buf.length === 0 || buf.length > 8 * 1024 * 1024) return;
  const head = buf.subarray(0, 2048);
  if (head.includes(0)) return; // 二进制（PNG/SVG 之外的资源）跳过
  const text = buf.toString("utf8");
  for (const rx of SENSITIVE_CONTENT) {
    if (rx.test(text)) {
      throw new Error(`敏感内容命中（${rx.source}）：${rel}`);
    }
  }
}

/** 重建 MANIFEST.json：name/version + 每文件 sha256（MANIFEST 自身不列，与校验逻辑一致）。 */
/** @param {string[]} files @returns {ReleaseManifest} */
function buildManifest(files) {
  /** @type {Record<string, string>} */
  const hashes = {};
  for (const rel of files) {
    if (rel === "MANIFEST.json") continue;
    hashes[rel] = createHash("sha256").update(fs.readFileSync(path.join(ROOT, rel))).digest("hex");
  }
  return { name: pkg.name, version: VERSION, files: hashes };
}

/* ---------- 纯 Node zip writer（store + deflate） ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
/** @param {Buffer} buf */
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** @param {string} rel @param {Buffer} buf */
function zipFile(rel, buf) {
  const nameBuf = Buffer.from(TOP_DIR + "/" + rel, "utf8");
  const crc = crc32(buf);
  const compressed = zlib.deflateRawSync(buf, { level: 9 });
  const method = compressed.length < buf.length ? 8 : 0;
  const body = method === 8 ? compressed : buf;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(buf.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(buf.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  /* Unix 权限位：以前完全没写，解压后全凭 umask —— bin/*.js 会变成 600，
     从 zip 装完直接 `./bin/purge-ultra.js` 就是 Permission denied。
     made-by 高字节 = 3（Unix），external attrs 高 16 位放 st_mode。 */
  central.writeUInt16LE(0x0314, 4);
  const mode = /^bin\//.test(rel) ? 0o755 : 0o644;
  central.writeUInt32LE((mode << 16) >>> 0, 38);
  return {
    local: Buffer.concat([local, nameBuf]),
    central: Buffer.concat([central, nameBuf]),
    body,
  };
}

/** 只读内容扫描：逐文件读入并跑敏感串检查，不写任何东西。--scan-only 与正式打包都先跑它。 */
/** @param {string[]} files */
function runScan(files) {
  for (const rel of files) {
    scanContent(rel, fs.readFileSync(path.join(ROOT, rel)));
  }
}

/** @param {string[]} files @param {ReleaseManifest} manifest @returns {Buffer} */
function buildZip(files, manifest) {
  /** @type {Buffer[]} */
  const parts = [];
  /** @type {Buffer[]} */
  const centrals = [];
  let offset = 0;
  /** @param {string} rel @param {Buffer} buf */
  const addEntry = (rel, buf) => {
    const entry = zipFile(rel, buf);
    parts.push(entry.local, entry.body);
    entry.central.writeUInt32LE(offset, 42);
    centrals.push(entry.central);
    offset += entry.local.length + entry.body.length;
  };
  for (const rel of files) {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    scanContent(rel, buf);
    addEntry(rel, buf);
  }
  addEntry("MANIFEST.json", fs.readFileSync(path.join(ROOT, "MANIFEST.json")));
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length + 1, 8);
  eocd.writeUInt16LE(files.length + 1, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBuf, eocd]);
}

/** 打包后回读：条目数/文件名对齐，临时解包并逐文件 SHA-256 与 MANIFEST 对齐。 */
/** @param {Buffer} zip @param {ReleaseManifest} manifest @param {string[]} files */
function verifyZipReadback(zip, manifest, files) {
  /** @param {string} name */
  const strip = (name) => (name.startsWith(TOP_DIR + "/") ? name.slice(TOP_DIR.length + 1) : name);
  const entries = listZipEntries(zip).map(strip).sort();
  const expected = [...files, "MANIFEST.json"].sort();
  if (entries.length !== expected.length || entries.some((entry, i) => entry !== expected[i])) {
    throw new Error(`ZIP 回读条目不一致：期望 ${expected.length} 项，实际 ${entries.length} 项`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "purge-ultra-pack-readback-"));
  try {
    extractZipBuffer(zip, tmp, { maxBytes: 512 * 1024 * 1024, maxEntries: 200000 });
    for (const rel of files) {
      const actual = createHash("sha256")
        .update(fs.readFileSync(path.join(tmp, TOP_DIR, rel)))
        .digest("hex");
      if (actual !== manifest.files[rel]) throw new Error(`ZIP 回读哈希不一致：${rel}`);
    }
    const packagedManifest = JSON.parse(fs.readFileSync(path.join(tmp, TOP_DIR, "MANIFEST.json"), "utf8"));
    if (packagedManifest.name !== manifest.name || packagedManifest.version !== manifest.version) {
      throw new Error("ZIP 回读 MANIFEST 名称或版本不一致");
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/* ---------- main ---------- */
/** @param {string[]} argv */
function parseArgs(argv) {
  const args = { out: "dist", scanOnly: false, runtime: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out") {
      /* --out 必须带值：以前直接吞下一个参数，`--out --scan-only` 会把
         --scan-only 当输出目录名；--out 落在末尾则 out 为 undefined，
         下面 path.resolve 裸抛 TypeError。 */
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new Error("--out 需要目录名（如 --out dist），不能以 - 开头");
      }
      args.out = next;
      i += 1;
    } else if (argv[i] === "--scan-only") {
      args.scanOnly = true;
    } else if (argv[i] === "--runtime") {
      args.runtime = true;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
// 统一 UTF-16 排序，与 rebuild-manifest/release 同键序，避免 git 与 readdir 口径产生无意义 diff。
const files = listFiles().sort().filter((rel) => rel !== "MANIFEST.json").filter((rel) => !args.runtime || isRuntimeFile(rel));
if (!files.length) throw new Error("文件清单为空");

// 只读扫描先跑（无论是否 scan-only），命中敏感串即抛错中止。
runScan(files);

if (args.scanOnly) {
  // 只扫不写：不碰 README / MANIFEST / zip，保证工作树零改动。
  console.log(`扫描通过：${files.length} 个文件，未命中内部台账/敏感内容；未写入任何文件。`);
  process.exit(0);
}

const readmeChanged = syncReadmeVersion(ROOT, VERSION);
console.log(readmeChanged.length ? `README 版本已同步：${readmeChanged.join(", ")}` : "README 版本已是最新，无需改动");
const manifest = buildManifest(files);
fs.writeFileSync(path.join(ROOT, "MANIFEST.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
console.log(`MANIFEST 已重建：${files.length} 个文件`);

const zip = buildZip(files, manifest);
verifyZipReadback(zip, manifest, files);
fs.mkdirSync(path.resolve(ROOT, args.out), { recursive: true });
const zipPath = path.resolve(ROOT, args.out, `purge-ultra-${VERSION}${args.runtime ? "-runtime" : ""}.zip`);
const checksum = createHash("sha256").update(zip).digest("hex");
fs.writeFileSync(zipPath, zip);
const sidecarPath = `${zipPath}.sha256`;
fs.writeFileSync(sidecarPath, `${checksum}  ${path.basename(zipPath)}\n`, "utf8");
console.log(`已打包：${zipPath}（${files.length + 1} 文件，${(zip.length / 1024 / 1024).toFixed(2)}MB），回读哈希校验通过`);
console.log(`SHA-256：${checksum}`);
console.log(`校验文件：${sidecarPath}`);
