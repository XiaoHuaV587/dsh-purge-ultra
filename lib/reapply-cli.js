import { reapplyInstalled } from "./reapply.js";

const result = await reapplyInstalled();
/* 只设 exitCode，让进程自然退出：先 write 再 exit 在 Windows 管道/大输出下会被截断，
   父进程解析不到 JSON 就误判"文件已更新但重新应用失败"。 */
process.stdout.write(`${JSON.stringify(result)}\n`, () => {
  process.exitCode = result.ok ? 0 : 1;
});
