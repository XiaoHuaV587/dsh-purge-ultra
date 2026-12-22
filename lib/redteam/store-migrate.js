/**
 * RedTeam 老库迁移与遗留得分点标记。
 *
 * 本模块只接收已打开的 SQLite 句柄和数据库路径，不持有 `RedteamStore` 状态、
 * 不管理句柄缓存、不访问宿主或 Cordis；凭据迁移仍保留备份、WAL checkpoint、
 * 失败状态和物理清理两步记账，安全语义不变。
 */
import { copyFileSync, existsSync } from 'node:fs';
import { encryptSecret } from './cred-crypto.js';
import { runWalCheckpoint } from './store-db.js';

/**
 * 旧版（v0.10.0 之前）默认得分点 code → 新规则 code 的对照集合。
 * 迁移时只标 legacy + 停用，不删除；用户可能复用同名 code 自建点。
 * @type {ReadonlySet<string>}
 */
export const OLD_LEGACY_CODES = new Set([
  'web-account-user', 'web-account-admin', 'webshell', 'rce', 'server-shell',
  'db-access', 'sensitive-data', 'boundary', 'internal-pivot', 'core-system',
]);

/**
 * 每次开库幂等标记遗留得分点：内置旧点置 legacy=1、enabled=0。
 * @param {import('node:sqlite').DatabaseSync} db - 已打开的 RedTeam SQLite 句柄。
 * @returns {void}
 */
export function markLegacyScorePoints(db) {
  const ph = [...OLD_LEGACY_CODES].map(() => '?').join(',');
  db.prepare('UPDATE score_point SET legacy = 1, enabled = 0 WHERE code IN (' + ph + ') AND COALESCE(builtin, 0) <> 1 AND COALESCE(legacy, 0) <> 1')
    .run(...[...OLD_LEGACY_CODES]);
}

/**
 * 凭据明文 → 密文迁移结果。
 * @typedef {Object} CredentialMigrationResult
 * @property {number} migrated - 本次成功迁移的凭据条数。
 * @property {boolean} failed - 逻辑迁移或残留清理是否失败。
 * @property {boolean} logicalComplete - 逻辑列是否全部完成。
 * @property {boolean} residualCleanupComplete - 物理残留清理是否完成。
 * @property {{ vacuum: boolean|null, walCheckpoint: boolean|null }} cleanup - 两步物理清理状态。
 * @property {string} reason - 错误摘要；不含口令明文。
 */

/**
 * 把老库 `credential.secret_value` 明文迁移到 `secret_enc`，并清空明文列。
 * @param {import('node:sqlite').DatabaseSync} db - 已打开的 RedTeam SQLite 句柄。
 * @param {string} dbPath - 数据库文件绝对路径，用于迁移前备份。
 * @returns {CredentialMigrationResult} 迁移状态；失败原因只带错误文本，不含口令值。
 */
export function migrateCredentialSecrets(db, dbPath) {
  /** @type {CredentialMigrationResult} */
  const result = {
    migrated: 0,
    failed: false,
    logicalComplete: false,
    residualCleanupComplete: true,
    cleanup: { vacuum: null, walCheckpoint: null },
    reason: '',
  };
  if (!db || !dbPath) return Object.assign(result, { failed: true, residualCleanupComplete: false, reason: '缺少数据库句柄或路径' });
  const reasons = [];
  /** @param {unknown} e */
  const why = (e) => {
    const error = /** @type {{message?: unknown}|null} */ (e);
    return String((e && error?.message) || e || 'unknown').slice(0, 300);
  };
  try {
    const rows = db.prepare(`SELECT id, secret_value FROM credential
      WHERE COALESCE(secret_value,'') <> '' AND COALESCE(secret_enc,'') = ''`).all();
    if (!rows.length) {
      result.logicalComplete = true;
      return result;
    }
    try {
      const bak = dbPath + '.pre-enc.bak';
      if (!existsSync(bak)) {
        /* WAL 模式下最新页还在 -wal 里；checkpoint 忙/失败时不能复制一个不完整的主库冒充备份。 */
        runWalCheckpoint(db);
        copyFileSync(dbPath, bak);
      }
    } catch (e) {
      return Object.assign(result, { failed: true, logicalComplete: false, residualCleanupComplete: false, reason: `备份失败：${why(e)}` });
    }
    const up = db.prepare('UPDATE credential SET secret_enc = ?, secret_value = NULL WHERE id = ?');
    let rowFailures = 0;
    for (const row of rows) {
      let enc = null;
      try { enc = encryptSecret(row.secret_value); }
      catch (e) { rowFailures += 1; reasons.push(`密钥不可用：${why(e)}`); continue; }
      if (!enc) { rowFailures += 1; reasons.push('空口令未加密（保持原样）'); continue; }
      try { up.run(enc, row.id); result.migrated += 1; }
      catch (e) { rowFailures += 1; reasons.push(`凭据写入失败：${why(e)}`); }
    }
    result.logicalComplete = rowFailures === 0;
    if (rowFailures > 0) result.residualCleanupComplete = false;

    /* 逻辑列清空不等于物理文件不再残留旧明文。两个步骤分别记账，任何一步失败都不能报全部完成。 */
    if (result.migrated > 0) {
      try {
        db.exec('VACUUM');
        result.cleanup.vacuum = true;
      } catch (e) {
        result.cleanup.vacuum = false;
        result.residualCleanupComplete = false;
        reasons.push(`VACUUM 清理失败：${why(e)}`);
      }
      try {
        runWalCheckpoint(db);
        result.cleanup.walCheckpoint = true;
      } catch (e) {
        result.cleanup.walCheckpoint = false;
        result.residualCleanupComplete = false;
        reasons.push(`WAL checkpoint 清理失败：${why(e)}`);
      }
    }
    result.failed = !result.logicalComplete || !result.residualCleanupComplete;
    result.reason = reasons.join('；').slice(0, 900);
    return result;
  } catch (e) {
    result.failed = true;
    result.logicalComplete = false;
    result.residualCleanupComplete = false;
    result.reason = why(e);
    return result;
  }
}
