/**
 * 脚本入口守卫：判断「当前文件是不是被 node 直接执行的那个入口」。
 * 第 6 轮 C3：scripts/ 下都是 CLI，平铺的顶层代码在 import 时也会执行。
 * 用法：
 *   import { isMainModule } from "./_entry.mjs";
 *   if (isMainModule(import.meta.url)) main();
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

/** @param {string} metaUrl @returns {boolean} */
export function isMainModule(metaUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === path.resolve(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

/**
 * CLI 脚本专用硬守卫：不是被当作入口执行就立刻抛错。
 * scripts/ 下这些脚本顶层就是 main（会写文件 / 起子进程 / process.exit），
 * 被 import 一次就等于把命令跑了一遍。抛错比静默执行安全得多。
 */
/** @param {string} metaUrl @param {string} [label] @returns {void} */
export function requireMain(metaUrl, label = "该脚本") {
  if (isMainModule(metaUrl)) return;
  throw new Error(`${label} 是 CLI 入口，不支持被 import（import 会执行主流程并产生副作用）`);
}
