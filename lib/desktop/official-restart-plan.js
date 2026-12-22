// 从 lib/desktop.js 拆出的官方重启计划纯判定：只根据输入和日志状态推导动作，不读写文件或进程。

export const OFFICIAL_RESTART_WINDOW_MS = 45000;

/**
 * Windows 官方换包走哪条。
 * 本机 wscript 能跑 .js 时仍用原来的脚本。跑不了（云端很多机器没有 JScript 引擎）
 * 才改用已经在用的 PowerShell。没确认脚本已经开始，不把进行中的标记当成成功。
 */
/** @param {{ wshJs?: boolean, scriptAscii?: boolean, inflightAgeMs?: number, logStarted?: boolean, logState?: string }} [input] */
export function planOfficialRestart({ wshJs, scriptAscii, inflightAgeMs, logStarted, logState } = {}) {
  const age = Number(inflightAgeMs);
  const fresh = Number.isFinite(age) && age >= 0 && age < OFFICIAL_RESTART_WINDOW_MS;
  const state = logState || (logStarted === true ? "running" : "none");
  // 只有脚本正在结束当前进程时才算进行中。写过 begin 又停掉的，这次点击要重新开始。
  if (fresh && state === "running") return { action: "already" };
  const kind = wshJs === true && scriptAscii !== false ? "wscript" : "powershell";
  return {
    action: "start",
    kind,
    writeInflight: kind === "wscript",
    clearInflight: kind !== "wscript",
  };
}
