/**
 * 配置守护（B1）
 *
 * 背景：宿主在切换模型时会把 profiles/<name>/cordis.patch.yml 整体重写成
 * 只含模型选择的最小版本（实测 19,580 字节 → 166 字节），用户自己的
 * provider / apiKeyEnv / 沙箱 / 审批配置被一并吃掉，且事后无从追回。
 *
 * 本模块只做两件事：
 *   1. 内容变了就快照到 $DSH_HOME/.config-history/（保留最近 N 份）
 *   2. 体积暴跌时告警
 *
 * **刻意不做自动合并修复。** 自动改写用户配置一旦判断错，破坏性比手动补回大得多；
 * 快照 + 告警已经能让人发现问题并自行恢复。这条边界是有意保留的。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const HISTORY_DIR = ".config-history";
export const KEEP_SNAPSHOTS = 20;
/** 体积掉到这个比例以下视为"被吃掉"，默认 40%。 */
export const SHRINK_RATIO = 0.4;
/** 太小的文件不参与暴跌判定（避免把本来就小的配置误报）。 */
export const SHRINK_MIN_BYTES = 1024;

/** @param {Buffer} buf @returns {string} */
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

/** @param {string} home @returns {string} */
export function historyDir(home) {
  return path.join(home, HISTORY_DIR);
}

/** 列出已有快照，按文件名（时间戳）升序。 */
/** @param {string} home @returns {string[]} */
export function listSnapshots(home) {
  const dir = historyDir(home);
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".yml"))
      .sort();
  } catch {
    return [];
  }
}

/** 最近一份快照的正文（没有则 null）。 */
/** @param {string} home @returns {string|null} */
export function latestSnapshot(home) {
  const all = listSnapshots(home);
  if (!all.length) return null;
  try {
    return fs.readFileSync(path.join(historyDir(home), all[all.length - 1]), "utf8");
  } catch {
    return null;
  }
}

/** @param {string} home @param {number} keep @returns {void} */
function prune(home, keep) {
  const all = listSnapshots(home);
  for (const f of all.slice(0, Math.max(0, all.length - keep))) {
    try {
      fs.rmSync(path.join(historyDir(home), f), { force: true });
    } catch {
      /* 删不掉就留着，不影响主流程 */
    }
  }
}

/**
 * 守护一次。
 * @param {string} home    DSH_HOME
 * @param {string} file    被守护的文件（通常是 cordis.patch.yml）
 * @param {{keep?:number, shrinkRatio?:number, shrinkMinBytes?:number, now?:string|number|Date}} [opts]
 * @returns {{ok:boolean, changed:boolean, snapshot:string|null, warned:boolean, reason:string, prevBytes:number, nextBytes:number}}
 */
/** @param {string} home @param {string} file @param {{keep?:number, shrinkRatio?:number, shrinkMinBytes?:number, now?:string|number|Date}} [opts] @returns {{ok:boolean, changed:boolean, snapshot:string|null, warned:boolean, reason:string, prevBytes:number, nextBytes:number}} */
export function guard(home, file, opts = {}) {
  const keep = opts.keep ?? KEEP_SNAPSHOTS;
  const ratio = opts.shrinkRatio ?? SHRINK_RATIO;
  const minBytes = opts.shrinkMinBytes ?? SHRINK_MIN_BYTES;

  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return { ok: false, changed: false, snapshot: null, warned: false, reason: "文件不存在", prevBytes: 0, nextBytes: 0 };
  }

  const nextHash = sha256(buf);
  const prev = latestSnapshot(home);
  const prevHash = prev === null ? null : sha256(Buffer.from(/** @type {string} */ (prev), "utf8"));

  if (prevHash !== null && prevHash === nextHash) {
    return { ok: true, changed: false, snapshot: null, warned: false, reason: "未变化", prevBytes: Buffer.byteLength(/** @type {string} */ (prev), "utf8"), nextBytes: buf.length };
  }

  // 先落快照（用新内容），保留历史
  const dir = historyDir(home);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = (opts.now ? new Date(opts.now) : new Date()).toISOString().replace(/[:.]/g, "-");
  const dest = path.join(dir, `${stamp}.yml`);
  fs.writeFileSync(dest, buf);
  prune(home, keep);

  // 体积暴跌告警
  const prevBytes = prev === null ? 0 : Buffer.byteLength(prev, "utf8");
  const nextBytes = buf.length;
  let warned = false;
  let reason = prev === null ? "首次快照" : "内容变化，已快照";
  if (prev !== null && prevBytes >= minBytes && nextBytes < prevBytes * ratio) {
    warned = true;
    reason = `体积从 ${prevBytes} 跌到 ${nextBytes} 字节（${Math.round((nextBytes / prevBytes) * 100)}%），疑似被宿主重写`;
  }

  return { ok: true, changed: true, snapshot: dest, warned, reason, prevBytes, nextBytes };
}

/** 把某份快照写回（人工触发，不自动调用）。 */
/** @param {string} home @param {string} snapshotName @param {string} file @returns {string} */
export function restore(home, snapshotName, file) {
  const src = path.join(historyDir(home), snapshotName);
  if (!fs.existsSync(src)) throw new Error(`快照不存在：${snapshotName}`);
  fs.copyFileSync(src, file);
  return file;
}
