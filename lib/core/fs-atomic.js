/**
 * Atomic file I/O and stale temp-artifact cleanup.
 * Uses hostFs for writes and nodeFs for realpath/symlink inspection.
 */
import nodeFs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { hostFs } from "../extract-asar.js";

/** @type {typeof nodeFs} */
const fs = /** @type {typeof nodeFs} */ (/** @type {unknown} */ (hostFs));
const fsp = hostFs.promises;

// H19:原子写。write-to-tmp + rename。EBUSY/ENOSPC 都不会半写坏原文件。
// 不走 FileHandle:hostFs.promises 只包了 readFile/writeFile/mkdir/unlink/rm/copyFile,无 open。
// 不显式 fsync:原子性靠 rename;KB 级配置文件断电丢最新一次写入可接受,下一次 apply 会补。
/* P1-7：目标若是符号链接（npm bin 软链），写到链接位置会把链接变成普通文件、
   真实文件却没改。先解到真实目标再写。用 nodeFs 直接看真实磁盘，避开 hostFs 路由。 */
/** @param {string} fp @returns {string} */
function realTargetOf(fp) {
  try {
    const st = nodeFs.lstatSync(fp);
    if (st.isSymbolicLink()) return nodeFs.realpathSync(fp);
  } catch { /* 不存在就按原路径写 */ }
  return fp;
}

/** P1-7：保留原文件权限位。tmp 走默认 umask（root 下 0755 会变 0600），
    改完 dsh 脚本就不可执行、宿主 JS 同用户也读不了。 */
/** @param {string} target @param {string} tmp */
function carryModeSync(target, tmp) {
  try {
    const mode = nodeFs.statSync(target).mode & 0o7777;
    if (mode) nodeFs.chmodSync(tmp, mode);
  } catch { /* 目标不存在：用默认 */ }
}

/* 临时文件名必须唯一到"同进程、同毫秒、同文件"这一层：以前只用 pid + Date.now()，
   同一毫秒里两次写同一文件会拿到同一个 tmp，第二个把第一个盖掉、随后 rename 互相打架（第 2 轮审计 M5）。
   参照 startup-guard 的 randomBytes(4) 做法，再加 4 字节随机。 */
/** @param {string} fp @returns {string} */
function tmpNameFor(fp) {
  return `${fp}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
}

/** @param {string} fp @param {string | Uint8Array} content @param {BufferEncoding} [encoding] */
export function atomicWriteSync(fp, content, encoding = "utf8") {
  fp = realTargetOf(fp);
  const dir = path.dirname(fp);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = tmpNameFor(fp);
  fs.writeFileSync(tmp, content, encoding);
  carryModeSync(fp, tmp);
  try {
    fs.renameSync(tmp, fp);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/** @param {string} fp @param {string | Uint8Array} content @param {BufferEncoding} [encoding] @returns {Promise<void>} */
export async function atomicWriteFile(fp, content, encoding = "utf8") {
  fp = realTargetOf(fp);
  const dir = path.dirname(fp);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = tmpNameFor(fp);
  await fsp.writeFile(tmp, content, encoding);
  carryModeSync(fp, tmp); // P1-7：保留权限位
  try {
    await fsp.rename(tmp, fp);
  } catch (e) {
    try { await fsp.unlink(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/** @param {string} src @param {string} dst @returns {Promise<void>} */
export async function atomicCopyFile(src, dst) {
  const dir = path.dirname(dst);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${dst}.${process.pid}.${Date.now()}.copytmp`;
  await fsp.copyFile(src, tmp);
  try {
    await fsp.rename(tmp, dst);
  } catch (e) {
    try { await fsp.unlink(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/* 同步版原子拷贝：回滚路径（restoreMissingOriginalsFromBak / 索引自愈）都是同步函数，
   以前直接 copyFileSync —— 中途失败/断电会留下"半截文件"，宿主读到的 JS 是残的，
   而且下一次自愈判据（size > 0）还会把半截文件当正常原文。tmp + rename 一样便宜。 */
/** @param {string} src @param {string} dst */
export function atomicCopyFileSync(src, dst) {
  const dir = path.dirname(dst);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${dst}.${process.pid}.${Date.now()}.copytmp`;
  fs.copyFileSync(src, tmp);
  carryModeSync(dst, tmp);
  try {
    fs.renameSync(tmp, dst);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/* 原子写的中间态（`<文件>.<pid>.<时间戳>.tmp` / `.copytmp`）在进程被 kill、
   断电、或宿主崩溃时会留在原处 —— 它不是宿主文件，但会：
     · 让「回滚后逐字节一致」这个验证永远失败（清单里多出几个文件）；
     · 被 --doctor 的文件计数看见，看起来像残留；
     · 一直占着磁盘，且没有任何逻辑会清它。
   实测：kill 在 3000~3600ms 之间会留下 1~2 个（其中一个 60KB）。
   这里在 apply/revert 开始时，把**目标文件旁边**的陈旧中间态清掉。
   只匹配 `<basename>.<数字>.<数字>.(tmp|copytmp)`，且要求 mtime 老于 60 秒
   （避免误删别的进程正在写的那个）。 */
const TEMP_ARTIFACT_MIN_AGE_MS = 60 * 1000;
/** @param {string} fp @returns {number} */
function cleanupStaleTempArtifacts(fp) {
  let removed = 0;
  try {
    /* atomicWrite/atomicWriteFile 会先 realTargetOf 解析符号链接，tmp 落在**真实目标**
       目录、basename 也是真实文件名；清理必须同样按 realpath 扫，否则 pnpm 布局下
       目标常是 symlink，崩溃残留永远匹配不上、永远清不掉。 */
    const resolved = realTargetOf(fp);
    const dir = path.dirname(resolved);
    const base = path.basename(resolved);
    const esc = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    /* M1（第 3 轮审查）：原子写的临时名现在是 `<base>.<pid>.<ms>.<hex8>.tmp`（四段），
       手里这条清理正则还停在旧的三段形态，于是崩溃残留永远匹配不上、永远清不掉，
       回滚做逐字节校验时会因为这些残渣报不一致。hex 段可选，老的三段名也照旧认。 */
    /* r7fix8：atomicCopyFile 的残渣是 `<base>.dshpurge.bak.<pid>.<ms>.copytmp`，
       普通目标名匹配不到，会永久留在宿主树里。 */
    const re = new RegExp(`^(?:${esc}\\.\\d+\\.\\d+(?:\\.(?:[0-9a-f]{8}|[0-9a-f]{16}))?|${esc}\\.dshpurge\\.bak\\.\\d+\\.\\d+)\\.(?:tmp|copytmp)$`);
    /** @type {string[]} */
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return 0; }
    for (const name of names) {
      if (!re.test(name)) continue;
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        if (Date.now() - st.mtimeMs < TEMP_ARTIFACT_MIN_AGE_MS) continue;
        fs.unlinkSync(full);
        removed += 1;
      } catch { /* 被占用就留给下次 */ }
    }
  } catch { /* 目录读不了就算了 */ }
  return removed;
}

/* 对一组目标文件清一遍陈旧中间态。返回删掉的数量（给调用方记日志用）。 */
/** @param {Iterable<string>} fps @returns {number} */
export function cleanupStaleTempArtifactsFor(fps) {
  let total = 0;
  const seen = new Set();
  for (const fp of fps || []) {
    if (!fp || typeof fp !== "string") continue;
    /* r7fix2 L9：cleanupStaleTempArtifacts 是按「目标文件名」匹配残渣的，
       按目录去重会让同目录第 2 个目标文件的残渣永远清不掉。 */
    if (seen.has(fp)) continue;
    seen.add(fp);
    total += cleanupStaleTempArtifacts(fp);
  }
  return total;
}
