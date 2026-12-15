/**
 * SQLite lifecycle helpers for the redteam store.
 *
 * These helpers isolate database statements that must return explicit,
 * fail-closed status instead of letting the store class infer success from a
 * missing error.
 */

/**
 * @typedef {object} WalCheckpointRow
 * @property {number} busy
 * @property {number} log
 * @property {number} checkpointed
 */

/**
 * Run `PRAGMA wal_checkpoint(TRUNCATE)` and verify the returned status row.
 * @param {{ prepare(sql: string): { all(): unknown } }} db
 * @returns {WalCheckpointRow}
 */
export function runWalCheckpoint(db) {
  const rows = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all();
  if (!Array.isArray(rows) || rows.length !== 1 || !rows[0] || typeof rows[0] !== "object") {
    throw new Error("WAL checkpoint 未返回状态行，无法确认是否完成");
  }
  const { busy, log, checkpointed } = rows[0];
  if (busy !== 0 && busy !== 0n) {
    if (busy === 1 || busy === 1n) throw new Error("WAL checkpoint busy=1");
    throw new Error("WAL checkpoint 返回值缺少有效 busy 字段");
  }
  // SQLite returns (-1, -1) when the database does not use WAL.
  const frameCount = /** @param {unknown} value */ (value) => {
    const n = typeof value === "bigint" ? Number(value) : value;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < -1) {
      throw new Error("WAL checkpoint 返回了无效帧数");
    }
    return n;
  };
  const frames = frameCount(log);
  const written = frameCount(checkpointed);
  if (frames !== written) throw new Error("WAL checkpoint 帧数不一致");
  return { busy: 0, log: frames, checkpointed: written };
}
