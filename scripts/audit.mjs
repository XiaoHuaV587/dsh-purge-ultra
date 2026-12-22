#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/audit.mjs");
/**
 * purge-ultra 补丁审计（只读）
 *
 *   node scripts/audit.mjs                # 自动探测宿主
 *   node scripts/audit.mjs --ai-base <path>
 *   node scripts/audit.mjs --json         # 机器可读
 *   node scripts/audit.mjs --fail-if-unapplied   # CI 用：有待适配就非零退出
 *
 * 输出每条补丁的：状态 / 命中的 replacement 序号 / 是否 retired / 目标文件。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** @typedef {{id: string, name: string, applies: boolean, retiredIn: string | null, matchedIndex: number, status: string | null, applied: boolean}} AuditRow */

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const json = argv.includes("--json");
const failIfUnapplied = argv.includes("--fail-if-unapplied");
/* --ai-base 支持 `--ai-base=X` 与 `--ai-base X` 两种写法。
   以前只 indexOf("--ai-base") 取下一个元素：等号写法被整条丢掉（argv[aiIdx+1] 是
   别的参数甚至 undefined），缺值时也静默回退去扫全盘 —— CI 门禁因此可能打到另一棵宿主树还报绿。 */
const aiEqArg = argv.find((a) => a.startsWith("--ai-base="));
const aiIdx = argv.indexOf("--ai-base");
const aiArg = (() => {
  if (aiEqArg) return aiEqArg.slice("--ai-base=".length);
  if (aiIdx < 0) return "";
  const next = argv[aiIdx + 1];
  if (!next || /^-{1,2}/.test(next)) {
    console.error("[ERROR] --ai-base 后面必须跟宿主包目录路径");
    console.error("  例：node scripts/audit.mjs --ai-base \"D:\\DSH\\resources\\app\\dsh\\node_modules\\@deepseek-ai\"");
    process.exit(2);
  }
  return /** @type {string} */ (next);
})();
if (aiEqArg && !aiArg) {
  console.error("[ERROR] --ai-base= 后面是空的");
  process.exit(2);
}

const core = await import(pathToFileURL(path.join(HERE, "lib", "core.js")).href);

/** 插件常跑在纯 node 宿主里（findAiBase 会判 web 拿不到），这里自己扫安装目录兜底。 */
function findDesktopAiBase() {
  const roots = /** @type {string[]} */ ([process.env.DSH_AI_BASE, process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs"), "C:\\", "D:\\", "E:\\"].filter(Boolean));
  for (const r of roots) {
    for (const name of ["DSH", "dsh", "DeepSeek Harness"]) {
      for (const rel of [["resources", "app", "dsh", "node_modules", "@deepseek-ai"], ["resources", "app.asar.unpacked", "dsh", "node_modules", "@deepseek-ai"]]) {
        const c = path.join(r, name, ...rel);
        try { if (fs.existsSync(path.join(c, "dsh-agent-instructions", "lib", "index.js"))) return c; } catch { /* ignore */ }
      }
    }
  }
  return null;
}

const aiBase = aiArg || (typeof core.findAiBase === "function" ? core.findAiBase() : null) || findDesktopAiBase();
if (!aiBase) {
  console.error("没找到宿主包目录；用 --ai-base <.../resources/app/dsh/node_modules/@deepseek-ai> 指定");
  process.exit(2);
}

const host = typeof core.hostInfo === "function" ? core.hostInfo(aiBase) : null;
const rows = /** @type {AuditRow[]} */ (await core.auditPatches(aiBase));

if (json) {
  console.log(JSON.stringify({ host, rows }, null, 2));
} else {
  console.log("宿主      " + (host ? `${host.version || "?"}  build=${String(host.buildCommit || "?").slice(0, 12)}` : "?"));
  console.log("包目录    " + aiBase);
  if (host) console.log("asar      " + (host.asarSealed ? "密封（补丁不会生效！）" : "已让开（解包树生效）"));
  /** @type {Record<string, number>} */
  const tally = {};
  for (const r of rows) tally[/** @type {string} */ (r.status)] = (tally[/** @type {string} */ (r.status)] || 0) + 1;
  console.log("状态分布  " + JSON.stringify(tally));
  console.log("");
  console.log("id    状态       命中  retired  名称");
  for (const r of rows) {
    if (r.status === "applied" && !process.env.AUDIT_ALL) continue;
    console.log(
      String(r.id).padEnd(5) + String(r.status || "?").padEnd(11)
      + String(r.matchedIndex).padEnd(6)
      + String(r.retiredIn || "-").padEnd(9)
      + r.name,
    );
  }
  console.log("\n（默认只列未 applied 的；AUDIT_ALL=1 可看全部）");
}

const bad = rows.filter((r) => r.applies && !r.applied && !r.retiredIn);
if (failIfUnapplied && bad.length > 0) {
  console.error("\n待适配补丁: " + bad.map((r) => r.id).join(", "));
  process.exit(1);
}
