/**
 * Engagement metadata file helpers for the redteam store.
 *
 * This module isolates the small key/value metadata file format used by
 * engagements and probes from the SQLite/query layer in store-core.js. The
 * caller still owns the allowed root and path checks; this module only reads
 * and writes the approved metadata path atomically.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";

/**
 * Read a simple `key: value` metadata file. Arrays are encoded as `[a, b]`.
 * @param {string} path
 * @returns {Record<string, string | string[]> | undefined}
 */
export function readMeta(path) {
  if (!existsSync(path)) return undefined;
  const out = /** @type {Record<string, string | string[]>} */ ({});
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(line);
    if (!m) continue;
    const v = m[2].trim();
    if (v.startsWith("[") && v.endsWith("]")) {
      out[m[1]] = v.slice(1, -1).split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    } else {
      out[m[1]] = v.replace(/^["']|["']$/g, "");
    }
  }
  return out;
}

/**
 * Atomic write: temporary file plus rename. A crash leaves no half-written
 * target metadata file.
 * @param {string} filePath
 * @param {string} content
 */
export function atomicWrite(filePath, content) {
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, "wx");
  try {
    try {
      writeFileSync(fd, content, "utf8");
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, filePath);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/**
 * Serialize and write metadata through {@link atomicWrite}.
 * @param {string} path
 * @param {Record<string, unknown>} meta
 */
export function writeMeta(path, meta) {
  const lines = [];
  /** @param {unknown} v */
  const singleLine = (v) => String(v).replace(/[\r\n]+/g, " ");
  for (const [k, v] of Object.entries(meta)) {
    if (Array.isArray(v)) lines.push(`${k}: [${v.map(singleLine).join(", ")}]`);
    else if (v !== undefined && v !== null) lines.push(`${k}: ${singleLine(v)}`);
  }
  atomicWrite(path, lines.join("\n") + "\n");
}
