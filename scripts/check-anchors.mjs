#!/usr/bin/env node
/**
 * 锚点脱靶巡检（只读干跑，不写盘）
 *
 *   node scripts/check-anchors.mjs --ai-base <aiBase>
 *   node scripts/check-anchors.mjs --ai-base <aiBase> --surface web
 *   node scripts/check-anchors.mjs --ai-base <aiBase> --baseline test/fixtures/anchor-baseline-mobile.json
 *   node scripts/check-anchors.mjs --ai-base <aiBase> --write-baseline <file.json>
 *
 * 用 core 自身的 targetFiles / patchAppliesHere / applyReplacementsToText 在目标引擎
 * 代码上逐条干跑，给出每个补丁的归一化状态：
 *   will-apply 干净原文上能命中并产生改动
 *   not-found  目标文件存在，但所有锚点都不匹配（潜在脱靶）
 *   missing    目标文件不存在（可选插件未安装等）
 *   na         平台不适用
 *
 * 硬失败口径走“基线快照对比”：健康引擎先 --write-baseline 固化预期状态，
 * 之后引擎升级再用 --baseline 对比，状态发生变化（尤其 will-apply→not-found）即告警。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function parseArgs(argv) {
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : "";
  };
  return {
    aiBase: opt("--ai-base"),
    dshHome: opt("--dsh-home"),
    surface: opt("--surface"),
    baseline: opt("--baseline"),
    writeBaseline: opt("--write-baseline"),
    json: argv.includes("--json"),
  };
}

/** 与 core.pathsOf 同口径：把 targetFiles 的单路径/数组归一为存在的绝对路径数组。 */
function existingPaths(files, key) {
  const v = files[key];
  if (v == null || v === "") return [];
  const list = Array.isArray(v) ? v : [v];
  return list.filter((p) => p && fs.existsSync(p));
}

/**
 * 对指定 aiBase 干跑全部补丁。
 * @param {object} core core.js 模块
 * @param {string} aiBase 目标引擎 aiBase
 * @param {object} opts { dshHome?, surface? }
 * @returns {Array<{id:number,name:string,status:string,hits:string[],detail:string}>}
 */
export function inspectAnchors(core, aiBase, opts = {}) {
  if (!aiBase || !fs.existsSync(aiBase)) {
    throw new Error(`aiBase 不存在: ${aiBase || "(空)"}`);
  }
  const files = core.targetFiles(aiBase, opts.dshHome || undefined);
  const rows = [];
  for (const p of core.ALL_PATCHES) {
    const applies = opts.surface
      ? core.patchAppliesHere(p, opts.surface)
      : core.patchAppliesHere(p);
    if (!applies) {
      rows.push({ id: p.id, name: p.name, status: "na", hits: [], detail: "平台不适用" });
      continue;
    }
    const keys = Array.isArray(p.file) ? p.file : [p.file];
    let status = "missing";
    const hits = [];
    const detail = [];
    for (const key of keys) {
      const fps = existingPaths(files, key);
      if (fps.length === 0) {
        detail.push(`${key}:无文件`);
        continue;
      }
      for (const fp of fps) {
        const text = fs.readFileSync(fp, "utf8");
        const r = core.applyReplacementsToText(text, p, fp);
        if (r.changed) {
          status = "will-apply";
          const how = (r.hits || []).map((h) => h.how).filter(Boolean);
          for (const h of how) if (!hits.includes(h)) hits.push(h);
          detail.push(`${key}:命中(${how.join(",") || "?"})`);
        } else {
          if (status !== "will-apply") status = "not-found";
          detail.push(`${key}:锚点未命中`);
        }
      }
    }
    rows.push({ id: p.id, name: p.name, status, hits, detail: detail.join("; ") });
  }
  return rows;
}

/** 把巡检结果归并为 {id:status} 基线映射。 */
export function toBaselineMap(rows) {
  const map = {};
  for (const r of rows) map[String(r.id)] = r.status;
  return map;
}

/**
 * 与基线对比，返回状态发生变化的补丁。
 * @returns {Array<{id:number,expected:string,actual:string}>}
 */
export function diffBaseline(rows, baselineMap) {
  const diffs = [];
  for (const r of rows) {
    const expected = baselineMap[String(r.id)];
    if (expected !== undefined && expected !== r.status) {
      diffs.push({ id: r.id, expected, actual: r.status });
    }
  }
  return diffs;
}

function readBaseline(file) {
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  return data && data.patches ? data.patches : data;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const core = await import(pathToFileURL(path.join(HERE, "lib", "core.js")).href);
  if (!args.aiBase) {
    console.error("缺少 --ai-base <路径>");
    process.exit(2);
  }

  const rows = inspectAnchors(core, args.aiBase, { dshHome: args.dshHome, surface: args.surface });

  if (args.writeBaseline) {
    const payload = {
      generatedAt: new Date().toISOString(),
      aiBase: path.resolve(args.aiBase),
      surface: args.surface || "auto",
      patches: toBaselineMap(rows),
    };
    fs.writeFileSync(args.writeBaseline, JSON.stringify(payload, null, 2) + "\n", "utf8");
    console.log(`已写入基线: ${args.writeBaseline}（${rows.length} 个补丁）`);
  }

  const tally = {};
  for (const r of rows) tally[r.status] = (tally[r.status] || 0) + 1;

  if (args.json) {
    console.log(JSON.stringify({ tally, rows }, null, 2));
  } else {
    console.log("aiBase    " + args.aiBase);
    console.log("surface   " + (args.surface || "auto"));
    console.log("状态分布  " + JSON.stringify(tally));
    console.log("");
    console.log("id    状态        命中方式        名称 / 明细");
    for (const r of rows) {
      console.log(
        String(r.id).padEnd(5) + String(r.status).padEnd(12)
        + String(r.hits.join(",")).padEnd(16)
        + r.name + (r.status === "will-apply" ? "" : `  〔${r.detail}〕`),
      );
    }
  }

  if (args.baseline) {
    const diffs = diffBaseline(rows, readBaseline(args.baseline));
    if (diffs.length) {
      console.error("\n锚点状态与基线不一致（疑似脱靶回归）:");
      for (const d of diffs) {
        console.error(`  #${d.id} 期望 ${d.expected}，实际 ${d.actual}`);
      }
      process.exit(1);
    }
    if (!args.json) console.log("\n与基线一致，无脱靶回归 ✓");
  }
}

// 仅在被直接执行时运行 CLI，被 import 时只导出函数。
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(2);
  });
}
