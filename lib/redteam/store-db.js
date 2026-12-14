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
  if (!Array.isArray(rows) || rows.length < 1 || !rows[0] || typeof rows[0] !== "object") {
    throw new Error("WAL checkpoint 未返回状态行，无法确认是否完成");
  }
  const busy = Number(/** @type {Record<string, unknown>} */ (rows[0]).busy);
  if (!Number.isFinite(busy)) throw new Error("WAL checkpoint 返回值缺少有效 busy 字段");
  if (busy !== 0) throw new Error(`WAL checkpoint busy=${busy}`);
  return /** @type {WalCheckpointRow} */ (rows[0]);
}
