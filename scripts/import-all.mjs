#!/usr/bin/env node
/** 把所有模块都 import 一遍：语法通过不代表能加载，
 *  F-01（迁移常量未导入）、F-09（隐式全局 fs）这类只有真导入才会炸。 */
import { readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
/* 第 6 轮 C3：以前顶层平铺执行 + process.exit —— 谁 import 这个脚本，
   就会把导入方进程直接杀掉。改成只在作为入口执行时才跑。 */
import { isMainModule } from "./_entry.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
/* 只扫库模块：scripts/ 下都是 CLI（import 即执行 main），扫它们等于跑一遍命令 */
const dirs = ["lib", "lib/redteam"];
/* 这几个是 CLI 入口（import 即执行 main：reapply-cli / restart-* ），不进导入自检 */
const SKIP_FILES = new Set(["reapply-cli.js", "restart-desktop.js", "restart-web.js", "uninstall-restart.js"]);
const skip = new Set(["build-client.mjs", "import-all.mjs", "release.mjs", "matrix.mjs"]);
/* 预期导不进来的：
   · lib/redteam/client.js —— 浏览器端 bundle，依赖 window
   · lib/redteam/tools.js  —— 需要宿主解析 @deepseek-ai/dsh-tools */
const EXPECTED = new Set(["redteam/client.js", "redteam/tools.js"]);
async function main() {
let failed = 0;
let loaded = 0;
let skipped = 0;
for (const d of dirs) {
  const abs = join(root, d);
  if (!existsSync(abs)) continue;
  for (const f of readdirSync(abs).filter((n) => /\.(mjs|js)$/.test(n) && !skip.has(n) && !SKIP_FILES.has(n))) {
    const fp = join(abs, f);
    try {
      await import(pathToFileURL(fp).href);
      loaded += 1;
    } catch (e) {
      if (EXPECTED.has(`${d.replace(/^lib\//, "")}/${f}`) || EXPECTED.has(`redteam/${f}`)) {
        skipped += 1;
        continue;
      }
      failed += 1;
      console.error(`✗ ${d}/${f}: ${e && /** @type {Error} */ (e).message}`);
    }
  }
}
console.log(`导入 ${loaded} 个模块，跳过 ${skipped} 个（浏览器/宿主依赖），失败 ${failed} 个`);
return failed ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  const code = await main();
  process.exit(code);
}
