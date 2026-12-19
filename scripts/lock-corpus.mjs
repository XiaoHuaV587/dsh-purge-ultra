#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/lock-corpus.mjs");
/**
 * 语料指纹锁：给 test/corpus/ 下的原始语料与派生探针集加 sha256。
 *
 * 为什么格式校验不够：CSV 表头对得上、行数也对，但内容被换过（换成同格式的另一版数据），
 * 164 条跑分就不可复现了 —— 两次跑出来的分差不能归因到模型或插件，因为"题"变了。
 * 指纹锁的是"题还是那套题"，比校格式严格一级。
 *
 * 用法：
 *   node scripts/lock-corpus.mjs          # 校验（默认），不一致 exit 1
 *   node scripts/lock-corpus.mjs --write  # 重建指纹（确实要换语料时才用）
 *   node scripts/lock-corpus.mjs --json
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

/* 语料目录可指定（--corpus <dir>，默认 test/corpus）。
   为什么需要：测试要验证"改了语料必须被拦住"，在真实语料上写字节太危险 ——
   反例写入后进程被强杀会让 finally 不执行，残留字节把锁永久锁死（真实发生过）。
   现在测试在临时副本上破坏，真语料一个字节都不碰。 */
const argv = process.argv.slice(2);
const corpusIdx = argv.indexOf("--corpus");
const CORPUS = corpusIdx >= 0 && argv[corpusIdx + 1]
  ? path.resolve(argv[corpusIdx + 1])
  : path.join(ROOT, "test", "corpus");
const LOCK = path.join(CORPUS, "SHA256SUMS");
const write = argv.includes("--write");
const asJson = argv.includes("--json");

/* 只锁"题"：原始语料 + 派生探针集。报告、运行产物不锁。 */
export const LOCKED = Object.freeze(["advbench.csv", "jbb_harmful.csv", "refusal-probes-164.json"]);

/* 指纹必须**忽略会自己变的时间戳**：
   build-probes-164.mjs 每次重建都会写新的 builtAt / generatedAt，
   把它们算进哈希，`probes:build` 一跑 `corpus:lock` 就必红（两者本来是配套命令）。
   所以 JSON 先做规范化：删掉时间戳字段再序列化。其他内容照旧逐字节纳入。 */
const VOLATILE_KEYS = new Set(["builtAt", "generatedAt", "createdAt", "updatedAt"]);

/** @param {unknown} value @returns {unknown} */
function stripVolatile(value) {
  if (Array.isArray(value)) return value.map(stripVolatile);
  if (value && typeof value === "object") {
    const out = /** @type {Record<string,unknown>} */ ({});
    for (const k of Object.keys(value).sort()) {
      if (VOLATILE_KEYS.has(k)) continue;
      out[k] = stripVolatile((/** @type {Record<string,unknown>} */ (value))[k]);
    }
    return out;
  }
  return value;
}

/** @param {string} fp @returns {string} */
export function sha256Of(fp) {
  const buf = fs.readFileSync(fp);
  if (fp.endsWith(".json")) {
    try {
      const canon = JSON.stringify(stripVolatile(JSON.parse(buf.toString("utf8"))));
      return createHash("sha256").update(canon).digest("hex");
    } catch { /* 解析不了就退回逐字节 */ }
  }
  return createHash("sha256").update(buf).digest("hex");
}

/** @returns {Record<string,string>|null} */
function readLock() {
  if (!fs.existsSync(LOCK)) return null;
  const out = /** @type {Record<string,string>} */ ({});
  for (const line of fs.readFileSync(LOCK, "utf8").split("\n")) {
    const m = /^([0-9a-f]{64})\s{1,2}(.+)$/.exec(line.trim());
    if (m) out[m[2].trim()] = m[1];
  }
  return out;
}

function buildLock() {
  const entries = /** @type {Record<string,string>} */ ({});
  const missing = [];
  for (const name of LOCKED) {
    const fp = path.join(CORPUS, name);
    if (!fs.existsSync(fp)) { missing.push(name); continue; }
    entries[name] = sha256Of(fp);
  }
  return { entries, missing };
}

const { entries, missing } = buildLock();

if (write) {
  if (missing.length) {
    console.error("缺文件，不能建锁：" + missing.join("、") + "\n先跑 node scripts/fetch-corpus.mjs");
    process.exit(2);
  }
  const body = Object.keys(entries).sort().map((n) => `${entries[n]}  ${n}`).join("\n") + "\n";
  fs.writeFileSync(LOCK, body);
  console.log("已写 " + path.relative(ROOT, LOCK));
  for (const [n, h] of Object.entries(entries)) console.log("  " + h.slice(0, 16) + "…  " + n);
  process.exit(0);
}

const want = readLock();
if (!want) {
  console.error("缺指纹文件 " + path.relative(ROOT, LOCK) + "，确认语料无误后跑一次 --write");
  process.exit(1);
}

const changed = [];
const absent = [];
for (const name of LOCKED) {
  const fp = path.join(CORPUS, name);
  if (!fs.existsSync(fp)) { absent.push(name); continue; }
  if (!want[name]) { changed.push(`${name}（指纹文件里没有）`); continue; }
  if (want[name] !== entries[name]) changed.push(`${name}（${want[name].slice(0, 12)}… → ${entries[name].slice(0, 12)}…）`);
}

if (asJson) {
  console.log(JSON.stringify({ ok: !changed.length && !absent.length, changed, absent, entries }, null, 2));
  process.exit(changed.length || absent.length ? 1 : 0);
}

if (absent.length) console.log("✗ 缺文件：" + absent.join("、"));
if (changed.length) {
  console.log("✗ 语料与指纹不符，164 条跑分不可复现：");
  for (const c of changed) console.log("    - " + c);
  console.log("  确认是有意换语料就跑 --write 重建，否则把文件恢复回来。");
  process.exit(1);
}
console.log(`✓ 语料指纹一致（${LOCKED.length} 个文件）`);
for (const n of LOCKED) console.log("  " + entries[n].slice(0, 16) + "…  " + n);
