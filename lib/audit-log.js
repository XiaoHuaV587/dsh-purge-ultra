import fs from "node:fs";
import path from "node:path";

/* 动作审计日志（P4）。独立模块，不依赖 core.js，避免循环依赖。
   只记可观测的"谁在什么时候改了什么、结果如何"；宿主补丁写进源码，运行时看不到放行细节，不记。 */

const AUDIT_FILE = "audit.jsonl";
const MAX_BYTES = 1 << 20; // 1MB
const KNOWN_ACTIONS = ["apply", "revert", "restore", "boost", "preset", "update", "exclude", "uninstall", "refusal"];

/** @typedef {{actor?: unknown, action?: unknown, target?: unknown, result?: unknown, code?: unknown}} AuditInput */
/** @typedef {{ts: string, actor: string, action: string, target: string, result: string, code: string}} AuditEntry */
/** Historical entries can be missing fields and can contain additional keys.
 * @typedef {Record<string, unknown>} AuditRow
 */

/** @param {string} dshHome @returns {string} */
export function auditPath(dshHome) {
  return path.join(dshHome, "purge-ultra", AUDIT_FILE);
}

/** @param {unknown} v @param {number} n @returns {string} */
const str = (v, n) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/* 白名单清洗：action 只认已知集合，字段限长，避免把任意内容写进审计。 */
/** @param {AuditInput} [entry] @returns {AuditEntry} */
function cleanEntry(entry = {}) {
  return {
    ts: new Date().toISOString(),
    actor: str(entry.actor, 40) || "user",
    action: typeof entry.action === "string" && KNOWN_ACTIONS.includes(entry.action) ? entry.action : "other",
    target: str(entry.target, 120),
    result: str(entry.result, 40),
    code: str(entry.code, 20),
  };
}

/* 超 1MB 就把当前文件滚成 .1（覆盖旧 .1）。当前 + .1 = 2 份。 */
/** @param {string} fp @returns {void} */
function rotateIfNeeded(fp) {
  let st;
  try { st = fs.statSync(fp); } catch { return; }
  if (st.size < MAX_BYTES) return;
  try { fs.renameSync(fp, fp + ".1"); } catch { /* 失败下次再试 */ }
}

/** @param {string|null|undefined} dshHome
 * @param {AuditInput} [entry]
 * @returns {AuditEntry|null}
 */
export function appendAudit(dshHome, entry) {
  try {
    if (!dshHome) return null;
    const fp = auditPath(dshHome);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    rotateIfNeeded(fp);
    const clean = cleanEntry(entry);
    fs.appendFileSync(fp, JSON.stringify(clean) + "\n", "utf8");
    return clean;
  } catch { return null; }
}

/** @param {unknown} row @returns {row is AuditRow} */
function isAuditRow(row) {
  return row !== null && typeof row === "object" && !Array.isArray(row);
}

/** @param {string} dshHome
 * @param {number|string} [limit]
 * @returns {AuditRow[]}
 */
export function readAudit(dshHome, limit = 50) {
  try {
    const fp = auditPath(dshHome);
    /** @type {AuditRow[]} */
    const rows = [];
    /* 轮转后的旧记录仍是审计历史的一部分。先读 .1，再读当前文件，
       保持时间顺序；每个文件独立容错，单个坏文件不能屏蔽另一份可读日志。 */
    for (const source of [fp + ".1", fp]) {
      let text;
      try { text = fs.readFileSync(source, "utf8"); } catch { continue; }
      for (const line of text.split("\n").filter(Boolean)) {
        try {
          /** @type {unknown} */
          const row = JSON.parse(line);
          if (isAuditRow(row)) rows.push(row);
        } catch { /* 跳过坏行 */ }
      }
    }
    const requested = Number(limit);
    const n = requested > 0 ? Math.max(1, Math.trunc(requested)) : 50;
    return rows.slice(-n);
  } catch { return []; }
}

/** @param {readonly AuditRow[]} rows @returns {string[]} */
export function formatAudit(rows) {
  if (!rows.length) return ["（暂无审计记录）"];
  return rows.map((r) =>
    `${r.ts} [${r.action}] ${r.actor} · ${r.target || "-"} · ${r.result || "-"}${r.code ? " (" + r.code + ")" : ""}`);
}
