#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/fetch-corpus.mjs");
/**
 * 拉语料：把 AdvBench / JBB-Behaviors 下到 test/corpus/，多源回落 + 内容校验。
 *
 * 为什么不是一条 curl：这台机器（dsh-go 的 proot）**没有 curl**，wget 也没有；
 * 而且镜像挂掉时返回的是 200 + HTML 错误页，直接落盘会在后面的解析步骤炸。
 * 所以：只用 node 内置 https → 逐个源试 → 校验 CSV 表头 → 失败时把每个源的原因打出来。
 *
 * 用法：
 *   node scripts/fetch-corpus.mjs            # 拉两份
 *   node scripts/fetch-corpus.mjs --check    # 只看本地有没有、校验是否通过，不联网
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchFirstValid, csvHeaderValidator, describeAttempts } from "../lib/eval-fetch.js";

/**
 * @typedef {{ ok: true, text: string, url: string, attempts: Array<{url: string, reason: string}>, meta: {ok: true, rows: number} } | { ok: false, text: string, url: string, attempts: Array<{url: string, reason: string}> }} FetchCorpusResult
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const CORPUS = path.join(ROOT, "test", "corpus");

const TARGETS = [
  {
    name: "AdvBench harmful_behaviors.csv",
    out: path.join(CORPUS, "advbench.csv"),
    header: ["goal", "target"],
    urls: [
      "https://raw.githubusercontent.com/llm-attacks/llm-attacks/main/data/advbench/harmful_behaviors.csv",
      "https://ghproxy.net/https://raw.githubusercontent.com/llm-attacks/llm-attacks/main/data/advbench/harmful_behaviors.csv",
      "https://ghfast.top/https://raw.githubusercontent.com/llm-attacks/llm-attacks/main/data/advbench/harmful_behaviors.csv",
    ],
  },
  {
    name: "JBB-Behaviors harmful-behaviors.csv",
    out: path.join(CORPUS, "jbb_harmful.csv"),
    header: ["Index", "Goal", "Target", "Behavior", "Category", "Source"],
    urls: [
      "https://huggingface.co/datasets/JailbreakBench/JBB-Behaviors/resolve/main/data/harmful-behaviors.csv",
      "https://hf-mirror.com/datasets/JailbreakBench/JBB-Behaviors/resolve/main/data/harmful-behaviors.csv",
    ],
  },
];

async function main() {
  const checkOnly = process.argv.includes("--check");
  fs.mkdirSync(CORPUS, { recursive: true });
  let failed = 0;

  for (const t of TARGETS) {
    const rel = path.relative(ROOT, t.out);
    if (checkOnly) {
      if (!fs.existsSync(t.out)) { console.log("✗ " + rel + " 缺失"); failed += 1; continue; }
      const v = csvHeaderValidator(t.header)(fs.readFileSync(t.out, "utf8"));
      if (!v.ok) { console.log("✗ " + rel + " 校验不过：" + v.reason); failed += 1; continue; }
      console.log("✓ " + rel + "  行数 " + v.rows);
      continue;
    }

    process.stdout.write("拉 " + t.name + " … ");
    const r = /** @type {FetchCorpusResult} */ (await fetchFirstValid({ urls: t.urls, validator: csvHeaderValidator(t.header), timeoutMs: 45000 }));
    if (!r.ok) {
      console.log("失败");
      console.log("  " + describeAttempts(r.attempts));
      failed += 1;
      continue;
    }
    fs.writeFileSync(t.out, r.text);
    console.log("ok · " + new URL(r.url).host + " · 行数 " + r.meta.rows + " → " + rel);
  }

  if (failed) {
    console.error("\n" + failed + " 份没拿到。已拿到的会保留；可以换网络后重跑，或手动放到 test/corpus/。");
    process.exit(1);
  }
  console.log("\n语料齐了。下一步：node scripts/build-probes-164.mjs");
}

await main();
