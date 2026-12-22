import { extractAsar } from "./extract-asar.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

function main() {
  const asarPath = process.argv[2];
  const destDir = process.argv[3];
  if (!asarPath || !destDir) {
    process.stderr.write("usage: extract-worker.mjs <app.asar> <destDir>\n");
    process.exit(2);
  }

  let lastSent = 0;
  try {
    const count = extractAsar(asarPath, destDir, /** @type {(progress: { done: number, total: number }) => void} */ (({ done, total }) => {
      // 最多每 250ms 回报一次，避免两万多行 stdout 反过来拖慢解包
      const now = Date.now();
      if (now - lastSent < 250 && done !== total) return;
      lastSent = now;
      process.stdout.write(`${JSON.stringify({ done, total })}\n`);
    }));
    process.stdout.write(`${JSON.stringify({ ok: count })}\n`);
  } catch (error) {
    process.stderr.write(`${(/** @type {{ message?: string }} */ (error))?.message || error}\n`);
    process.exit(1);
  }
}

// 被 import-all / 语法检查导入时不要执行；只有子进程直接运行时才解包
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
