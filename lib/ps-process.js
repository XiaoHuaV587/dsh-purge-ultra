import path from "node:path";

/** @typedef {{pid: number, comm: string, ucomm: string, command: string}} PsRow */

/** @param {string} cmd @param {string|undefined} exe @returns {boolean} */
export function commandMatchesExe(cmd, exe) {
  if (!cmd || !exe) return false;
  if (cmd.includes("/dsh-desktop-host/lib/cli.js")) return false;
  return cmd === exe || cmd.startsWith(`${exe} `) || cmd.startsWith(`${exe}\t`);
}

/** @param {string} line @returns {PsRow|null} */
export function parsePsRow(line) {
  const m = String(line || "").trim().match(/^(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
  if (m) return { pid: Number(m[1]), comm: m[2], ucomm: m[3], command: m[4].trim() };
  const fallback = String(line || "").trim().match(/^(\d+)\s+(.*)$/);
  if (fallback) return { pid: Number(fallback[1]), comm: "", ucomm: "", command: fallback[2].trim() };
  return null;
}

/** @param {Partial<PsRow>|null} row @param {string} exe @param {string} exeReal @returns {boolean} */
export function rowMatchesHost(row, exe, exeReal) {
  if (!row || !row.pid) return false;
  const cmd = row.command || "";
  if (cmd.includes("/dsh-desktop-host/lib/cli.js")) return false;
  if (cmd) {
    return commandMatchesExe(cmd, exe) || commandMatchesExe(cmd, exeReal);
  }
  const base = path.basename(exeReal || exe || "").toLowerCase();
  if (!base) return false;
  return [row.comm, row.ucomm].some((name) => String(name || "").toLowerCase() === base);
}

/**
 * 解析整段 ps 输出。空输出不可读；任一非空行无法识别为 PID 行时，整段结果按不可靠处理，
 * 调用方必须走 fail-safe 排队，不能把“没匹配到宿主”误判成“宿主确定未运行”。
 */
/** @param {string} output @returns {{rows: PsRow[], reliable: boolean, readable: boolean}} */
export function parsePsRows(output) {
  /** @type {PsRow[]} */
  const rows = [];
  let reliable = true;
  for (const raw of String(output || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const row = parsePsRow(line);
    if (!row) {
      reliable = false;
      break;
    }
    rows.push(row);
  }
  return { rows, reliable, readable: reliable && rows.length > 0 };
}
