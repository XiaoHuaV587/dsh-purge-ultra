/**
 * SQLite connection lifecycle for RedteamStore.
 *
 * The owner supplies paths and state; this module does not import or depend on
 * the store class, so connection behavior can be reviewed independently.
 */
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync } from 'node:fs'
import { HAS_FTS5, DDL, ASSET_FTS_DDL, migrate } from './schema.js'
import { markLegacyScorePoints, migrateCredentialSecrets } from './store-migrate.js'

const HANDLE_CAP = 32

/**
 * @typedef {object} StoreConnectionOwner
 * @property {Map<string, import('node:sqlite').DatabaseSync>} handles
 * @property {(id: string) => string} dbPathOf
 * @property {(id: string) => string} dirOf
 * @property {Map<string, unknown>} [credentialMigration]
 * @property {{ has(id: string): boolean } | null} [_busyIds]
 * @property {import('node:sqlite').DatabaseSync | null} [kbHandle]
 */

/**
 * Open (or reuse) an engagement database, initializing its schema and legacy
 * migrations with the same fail-soft/fail-closed behavior as the store API.
 * @param {StoreConnectionOwner} store
 * @param {string} id
 * @param {{ create?: boolean }} [options]
 * @returns {import('node:sqlite').DatabaseSync}
 */
export function openEngagementDatabase(store, id, options = {}) {
  let handle = store.handles.get(id)
  if (handle) return handle
  if (!existsSync(store.dbPathOf(id))) {
    if (options.create !== true) throw new Error(`engagement not found: ${id}`)
    mkdirSync(store.dirOf(id), { recursive: true })
  }
  handle = new DatabaseSync(store.dbPathOf(id))
  try {
    /* Keep FTS5 optional: builds without it use the existing LIKE fallback. */
    handle.exec(HAS_FTS5 ? DDL + ASSET_FTS_DDL : DDL)
    migrate(handle)
    /* A failed credential migration is reported, but does not block opening. */
    try {
      const res = migrateCredentialSecrets(handle, store.dbPathOf(id))
      if (!store.credentialMigration) store.credentialMigration = new Map()
      store.credentialMigration.set(id, Object.assign({ at: Date.now() }, res))
    } catch (e) {
      /** @type {{message?: unknown} | null} */
      const error = /** @type {{message?: unknown} | null} */ (e);
      if (!store.credentialMigration) store.credentialMigration = new Map()
      store.credentialMigration.set(id, {
        at: Date.now(), migrated: 0, failed: true,
        reason: String((error && error.message) || e),
      })
    }
    try { markLegacyScorePoints(handle) } catch { /* Preserve existing legacy-store tolerance. */ }
  } catch (e) {
    /* Release an unregistered handle while preserving the initialization error. */
    try { handle.close() } catch { /* keep original exception */ }
    throw e
  }
  store.handles.set(id, handle)
  /*
   * Keep the original cache policy: close the oldest idle handle above the
   * cap, but never close a connection whose transaction is marked busy. When
   * every old handle is busy, leave the cache temporarily above the cap so an
   * active write is not rolled back.
   */
  if (store.handles.size > HANDLE_CAP) {
    const busyKey = typeof store._busyIds === 'object' && store._busyIds ? store._busyIds : null
    while (store.handles.size > HANDLE_CAP) {
      let evicted = false
      for (const key of store.handles.keys()) {
        if (key === id) continue
        if (busyKey && busyKey.has(key)) continue
        const candidate = store.handles.get(key)
        try { candidate?.close() } catch { /* ignore */ }
        store.handles.delete(key)
        evicted = true
        break
      }
      /* Every remaining older handle is busy: keep the temporary overflow. */
      if (!evicted) break
    }
  }
  return handle
}

/**
 * Close all cached engagement and knowledge database handles.
 * @param {StoreConnectionOwner} store
 * @returns {void}
 */
export function closeStoreDatabases(store) {
  for (const handle of store.handles.values()) {
    try { handle.close() } catch { /* Closing errors must not block unload. */ }
  }
  store.handles.clear()
  if (store.kbHandle) {
    try { store.kbHandle.close() } catch { /* ignore */ }
    store.kbHandle = null
  }
}
