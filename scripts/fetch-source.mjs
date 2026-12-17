#!/usr/bin/env node
/**
 * 多源下载 + 摘要校验（C5）
 *
 * 动机：github.com:443 在本机实测不稳（GnuTLS recv error），
 * 需要镜像兜底；但镜像 = 第三方中转你要执行的代码，因此
 * **每个源下载完都必须过 MANIFEST 校验，校验失败就换源，绝不跳过。**
 *
 * 用法：
 *   node scripts/fetch-source.mjs --out /tmp/purge-src
 *   node scripts/fetch-source.mjs --out /tmp/x --source github
 *
 * 退出码：0 = 某个源下载并通过校验；1 = 全部源失败或校验全不过
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { verifyBundle } from "../lib/source-integrity.js";
import { requireMain } from "./_entry.mjs";

requireMain(import.meta.url, "fetch-source.mjs");

const ROOT = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const REPO = "XiaoHuaV587/dsh-purge-ultra";
const REF = "main";

/** @typedef {{id:string,url:string}} Source */
/** 源顺序：官方优先，镜像兜底。 */
/** @type {Source[]} */
export const SOURCES = [
  { id: "github", url: `https://github.com/${REPO}/archive/refs/heads/${REF}.tar.gz` },
  { id: "ghproxy", url: `https://ghproxy.net/https://github.com/${REPO}/archive/refs/heads/${REF}.tar.gz` },
  { id: "ghfast", url: `https://ghfast.top/https://github.com/${REPO}/archive/refs/heads/${REF}.tar.gz` },
];

const argv = process.argv.slice(2);
/** @param {string} n @returns {string|undefined} */
const opt = (n) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : "";
};

const outDir = opt("--out") || path.join(os.tmpdir(), "purge-src-fetch");
const only = opt("--source");

/** 只接受真·gzip（镜像挂掉常回 HTML 错误页）。 */
/** @param {Buffer} buf @returns {boolean} */
function looksLikeTarball(buf) {
  return buf.length > 1024 && buf[0] === 0x1f && buf[1] === 0x8b;
}

/** @param {Source} src @returns {Promise<Buffer>} */
async function trySource(src) {
  const res = await fetch(src.url, { redirect: "follow", signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!looksLikeTarball(buf)) throw new Error(`不是 gzip（${buf.length} 字节，可能是错误页）`);
  return buf;
}

/** @param {Buffer} buf @param {string} dest */
function extract(buf, dest) {
  const tgz = path.join(os.tmpdir(), `purge-src-${process.pid}.tgz`);
  fs.writeFileSync(tgz, buf);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  execFileSync("tar", ["-xzf", tgz, "-C", dest, "--strip-components=1"], { timeout: 120000 });
  fs.rmSync(tgz, { force: true });
}

// ── 仅校验模式（离线可测）──
const verifyOnly = opt("--verify-only");
if (verifyOnly) {
  const r = verifyBundle(verifyOnly);
  if (r.ok) console.log(`✓ ${r.reason}`);
  else console.log(`✗ ${r.reason}`);
  process.exit(r.ok ? 0 : 1);
}

/* `list` 以前**从未定义**：脚本一进主循环就 ReferenceError，等于从没跑通过。
   这里把它定义成「按 --source 过滤后的源列表」，顺带让 `--source` 真正生效。 */
const onlyId = String(only || "").trim();
const list = onlyId ? SOURCES.filter((s) => s.id === onlyId) : SOURCES;
if (list.length === 0) {
  console.error(`✗ 未知的源：${onlyId}（可选：${SOURCES.map((s) => s.id).join(" / ")}）`);
  process.exit(2);
}
console.log(`目标：${REPO}@${REF} → ${outDir}\n`);

for (const src of list) {
  process.stdout.write(`  ${src.id.padEnd(8)} … `);
  try {
    const buf = await trySource(src);
    const tmp = `${outDir}.tmp`;
    extract(buf, tmp);
    const v = verifyBundle(tmp);
    if (!v.ok) {
      process.stdout.write(`下载成功但${v.reason}\n`);
      fs.rmSync(tmp, { recursive: true, force: true });
      continue;
    }
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.renameSync(tmp, outDir);
    console.log(`✓ ${(buf.length / 1024 / 1024).toFixed(1)} MB，${v.reason}`);
    console.log(`\n✓ 已落盘：${outDir}\n`);
    process.exit(0);
  } catch (e) {
    console.log(`✗ ${String(/** @type {{message?:unknown}} */ (e)?.message || e).slice(0, 80)}`);
  }
}

console.log(`\n✗ 全部 ${list.length} 个源都失败 —— 未安装任何文件\n`);
process.exit(1);
