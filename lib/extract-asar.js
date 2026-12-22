/** @typedef {{size:number,mtimeMs:number}} AsarIdentity */
/** @typedef {AsarIdentity & {result?:string}} AsarRecord */
/** @typedef {{size?:number,offset?:string,unpacked?:boolean,link?:string,files?:Record<string,AsarHeaderNode>}} AsarHeaderNode */
/** @typedef {{size?:number,offset?:string,unpacked?:boolean,link?:string,files?:Record<string,AsarHeaderNode>}} AsarFileInfo */
/** @typedef {{rel:string,info:AsarFileInfo}} AsarEntry */
/** @typedef {import("node:fs").PathLike} FsPath */
/** @typedef {(first:FsPath,...rest:unknown[])=>unknown} FsRoute */
/** @typedef {(progress:{done:number,total:number})=>void} ProgressFn */
/** @typedef {(...args:unknown[])=>unknown} DynamicFsCall */
/** @typedef {{ok:true,count:number}|{ok:false,reason:string}} WorkerResult */
import { removeTreeNoFollowSync } from "./safe-remove.js";
import nodeFs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/** @type {typeof nodeFs|undefined} */
let cachedDiskFs;

/**
 * 真实磁盘上的 fs。
 * Electron 自带的 fs 会把 `resources/app` 映射进仍在的 `app.asar`，
 * 往里面新建文件会 ENOENT。解开目录，以及归档还在时打补丁，走这里。
 * 非 Electron 环境没有 original-fs，退回 node:fs。
 */
/** @returns {typeof nodeFs} */
export function diskFs() {
  if (cachedDiskFs) return cachedDiskFs;
  process.noDeprecation = true;
  try {
    cachedDiskFs = createRequire(import.meta.url)("original-fs");
  } catch {
    cachedDiskFs = nodeFs;
  }
  return /** @type {typeof nodeFs} */ (cachedDiskFs);
}

/**
 * asar 判定缓存(启动性能修复 / F14 + F17)。
 *
 * `asarShadowsPath()` 每次调用都要向上探最多 12 层,每层 1~2 次 original-fs 系统调用,
 * 于是**每一次**经 hostFs 的调用都变成约 25 次系统调用。实测:
 *   - findAiBaseWeb 的兜底目录扫描 6 万个目录:裸 node:fs 6.2 s → 经这层 94 s;
 *   - 兜底扫描修掉之后,剩下的模块加载期里,光是这套探针自身仍占宿主启动 CPU 的 24%
 *     (4117 ms / 17226 ms)。
 *
 * 缓存分两级:
 *   1) 持久级:5 s 存活期。任何一次经 hostFs 的**写操作**立即清空;插件自己搬 app.asar 的
 *      那些函数(renameAsarAside / extractAsarToSide / commitExtractedDir / …)也显式清空。
 *      进程外的官方更新器换 app.asar 由 5 s 存活期兜底,官方更新后本来也会重启宿主。
 *   2) 作用域级:withFsProbeCache() 显式开合的强缓存。作用域内不改文件系统,
 *      给目录递归扫描那种十万次调用的一次性突发用。
 */

const PROBE_TTL_MS = 5000;
const PROBE_MAX_ENTRIES = 400000;

/** @type {Map<string, boolean>|null} */
let probePersist = null;
let probePersistEpoch = 0;
/** @type {Map<string, boolean>|null} */
let probeScope = null;

/** 丢弃全部 asar 判定缓存。任何可能改动 app.asar 的操作之后都必须调用。 */
export function invalidateAsarProbes() {
  probePersist = new Map();
  probePersistEpoch = Date.now();
}

/** @returns {Map<string,boolean>} */
function activeProbes() {
  if (probeScope) return probeScope;
  const now = Date.now();
  if (!probePersist || now - probePersistEpoch >= PROBE_TTL_MS) invalidateAsarProbes();
  return /** @type {Map<string,boolean>} */ (probePersist);
}

/** 在给定的同步函数内启用强缓存(作用域内不得改动文件系统)。可重入。 */
/** @template T @param {() => T} fn @returns {T} */
export function withFsProbeCache(fn) {
  if (probeScope) return fn();
  probeScope = new Map();
  try {
    return fn();
  } finally {
    probeScope = null;
  }
}

/** @param {string} kind @param {string} p @returns {string} */
function probeKey(kind, p) {
  return kind + String(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** @param {string} dir */
function probeAsarFileIn(dir) {
  try {
    const asar = path.join(dir, "app.asar");
    return diskFs().existsSync(asar) && diskFs().statSync(asar).isFile();
  } catch {
    return false;
  }
}

/** @param {string} dir */
function asarFileIn(dir) {
  if (!dir) return false;
  const cache = activeProbes();
  const k = probeKey("f:", dir);
  const hit = cache.get(k);
  if (hit !== undefined) return hit;
  const v = probeAsarFileIn(dir);
  if (cache.size < PROBE_MAX_ENTRIES) cache.set(k, v);
  return v;
}

/** @param {string} raw */
function computeAsarShadows(raw) {
  let dir = path.normalize(raw);
  for (let i = 0; i < 12; i += 1) {
    const base = path.basename(dir).toLowerCase();
    if ((base === "app" || base.endsWith(".asar")) && asarFileIn(path.dirname(dir))) return true;
    if (asarFileIn(dir)) return true;
    const parent = path.dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }
  return false;
}

/** 这个路径会被 Electron 映射进旁边的 app.asar。已解开且归档已挪走时为假。 */
/** @param {string} targetPath */
/** @param {unknown} targetPath @returns {boolean} */
export function asarShadowsPath(targetPath) {
  const raw = String(targetPath || "").trim();
  if (!raw) return false;
  const cache = activeProbes();
  const k = probeKey("s:", raw);
  const hit = cache.get(k);
  if (hit !== undefined) return hit;
  const v = computeAsarShadows(raw);
  if (cache.size < PROBE_MAX_ENTRIES) cache.set(k, v);
  return v;
}

/**
 * 宿主文件用哪套 fs。
 * 没有 app.asar（Web、第三方桌面、官方包已经解开并挪走归档）时继续用 node:fs。
 * 归档还在、Electron 会把 resources/app 映进去时，改用真实磁盘。
 */
/** @param {unknown} targetPath @returns {typeof nodeFs} */
export function fsFor(targetPath) {
  return asarShadowsPath(targetPath) ? diskFs() : nodeFs;
}

/** @param {FsPath} left @param {FsPath} right @returns {typeof nodeFs} */
function fsForPair(left, right) {
  return asarShadowsPath(left) || asarShadowsPath(right) ? diskFs() : nodeFs;
}

// 这些方法会改动文件系统,可能新增/删除 app.asar,调用前必须让探针缓存失效。
// openSync 故意不列入:它多数时候是只读打开,放进来会把缓存冲掉。
const HOST_WRITE = new Set([
  "writeFileSync", "mkdirSync", "chmodSync", "unlinkSync", "rmSync",
  "renameSync", "appendFileSync", "symlinkSync", "copyFileSync",
]);

/** @param {string} method @param {boolean} pair @returns {FsRoute} */
function route(method, pair) {
  const isWrite = HOST_WRITE.has(method);
  return (first, ...rest) => {
    if (isWrite) invalidateAsarProbes();
    const f = pair ? fsForPair(first, /** @type {FsPath} */ (rest[0])) : fsFor(first);
    return /** @type {Record<string, FsRoute>} */ (/** @type {unknown} */ (f))[method](first, ...rest);
  };
}

const HOST_SYNC = [
  "existsSync", "statSync", "lstatSync", "readFileSync", "writeFileSync",
  "readdirSync", "mkdirSync", "realpathSync", "chmodSync", "unlinkSync",
  "rmSync", "renameSync", "appendFileSync", "openSync", "symlinkSync",
];
/* P1-4：fd 类 API 不走路径路由（fd 不是路径）。白名单缺 readSync/closeSync 时，
   core 里 isTextShim()、backupAll 的 closeSync 全抛 TypeError 被吞——shim 子系统失效、fd 泄漏。 */
const HOST_FD_PASSTHROUGH = ["readSync", "writeSync", "closeSync", "fstatSync"];

/** 按路径自动选择 node:fs 或真实磁盘。补丁、探测、状态都走这一个。 */
/** @type {typeof nodeFs} */
export const hostFs = /** @type {typeof nodeFs} */ ({
  ...Object.fromEntries(HOST_FD_PASSTHROUGH.map((m) => [m, /** @param {...unknown} a */ (...a) =>
    /** @type {Record<string, (...args:unknown[])=>unknown>} */ (/** @type {unknown} */ (nodeFs))[/** @type {keyof typeof nodeFs} */ (m)](...a)])),
  copyFileSync: route("copyFileSync", true),
  promises: {
    readFile: /** @param {Parameters<typeof nodeFs.promises.readFile>[0]} p @param {...unknown} args */ (p, ...args) => /** @type {DynamicFsCall} */ (/** @type {unknown} */ (fsFor(p).promises.readFile))(p, ...args),
    writeFile: /** @param {FsPath} p @param {...unknown} args */ (p, ...args) => { invalidateAsarProbes(); return /** @type {DynamicFsCall} */ (/** @type {unknown} */ (fsFor(p).promises.writeFile))(p, ...args); },
    mkdir: /** @param {FsPath} p @param {...unknown} args */ (p, ...args) => { invalidateAsarProbes(); return /** @type {DynamicFsCall} */ (/** @type {unknown} */ (fsFor(p).promises.mkdir))(p, ...args); },
    unlink: /** @param {FsPath} p @param {...unknown} args */ (p, ...args) => { invalidateAsarProbes(); return /** @type {DynamicFsCall} */ (/** @type {unknown} */ (fsFor(p).promises.unlink))(p, ...args); },
    rm: /** @param {FsPath} p @param {...unknown} args */ (p, ...args) => { invalidateAsarProbes(); return /** @type {DynamicFsCall} */ (/** @type {unknown} */ (fsFor(p).promises.rm))(p, ...args); },
    copyFile: /** @param {FsPath} src @param {FsPath} dest @param {...unknown} args */ (src, dest, ...args) => { invalidateAsarProbes(); return /** @type {DynamicFsCall} */ (/** @type {unknown} */ (fsForPair(src, dest).promises.copyFile))(src, dest, ...args); },
    rename: /** @param {FsPath} src @param {FsPath} dest @param {...unknown} args */ (src, dest, ...args) => { invalidateAsarProbes(); return /** @type {DynamicFsCall} */ (/** @type {unknown} */ (fsForPair(src, dest).promises.rename))(src, dest, ...args); },
  },
});
for (const method of HOST_SYNC) {
  /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (hostFs))[method] = route(method, false);
}

/** Electron 会把 app.asar 伪装成目录。读归档必须走 original-fs，否则 isFile 为假、解不开。 */
/** @returns {typeof nodeFs} */
function archiveFs() {
  return diskFs();
}

/** @param {unknown} error @returns {boolean} */
function renameBusy(error) {
  const code = error && (/** @type {{code?:string}} */ (error)).code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}

/** @param {string} asarPath */
export function renameAsarAside(asarPath) {
  // 这一步直接改动 app.asar 的有无,必须让 asar 判定缓存立刻失效。
  invalidateAsarProbes();
  const afs = archiveFs();
  if (!asarPath || !afs.existsSync(asarPath)) return { renamed: false };
  const bak = `${asarPath}.bak`;
  try {
    if (afs.existsSync(bak)) afs.rmSync(bak, { force: true });
    afs.renameSync(asarPath, bak);
    return { renamed: true, bak };
  } catch (error) {
    if (renameBusy(error)) return { renamed: false, busy: true, bak };
    throw error;
  }
}

/** @param {string} p @returns {boolean} */
export function asarArchiveIsFile(p) {
  try {
    const afs = archiveFs();
    return Boolean(p) && afs.existsSync(p) && afs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** 用大小和修改时间认出是不是同一份归档。 */
/** @param {string} asarPath @returns {AsarIdentity|null} */
export function asarFileIdentity(asarPath) {
  try {
    const st = archiveFs().statSync(asarPath);
    if (!st.isFile()) return null;
    return { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
  } catch {
    return null;
  }
}

/** @param {AsarIdentity|null} left @param {AsarIdentity|null} right @returns {boolean} */
export function sameAsarIdentity(left, right) {
  return Boolean(
    left && right
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs,
  );
}

/**
 * 可用目录配同一份归档：不解包。
 * 目录不在，或记录过的归档大小/时间变了：解一次。
 * 升级标记碰上另一份归档，同样解一次。目录还在、又没记录过、也不是升级：先认这份归档，不解。
 */
/** @param {{usable:boolean,identity:AsarIdentity|null,recorded:AsarRecord|null,upgrade:boolean}} options */
export function shouldExtractAsar({ usable, identity, recorded, upgrade }) {
  if (!identity) return false;
  if (!usable) return true;
  if (recorded && recorded.result && recorded.result !== "ok") return true;
  const same = sameAsarIdentity(identity, recorded);
  if (upgrade && !same) return true;
  if (recorded && !same) return true;
  return false;
}

/** @param {number} fd @param {typeof nodeFs} afs */
/** @param {number} fd @param {typeof nodeFs} afs @returns {{header:AsarHeaderNode,dataOffset:number}} */
function readHeader(fd, afs) {
  const pre = Buffer.alloc(16);
  if (afs.readSync(fd, pre, 0, 16, 0) !== 16) throw new Error("asar header truncated");
  if (pre.readUInt32LE(0) !== 4) throw new Error("not an asar archive");
  const headerSize = pre.readUInt32LE(4);
  const jsonSize = pre.readUInt32LE(12);
  if (!headerSize || !jsonSize || jsonSize > 256 * 1024 * 1024) throw new Error("asar header size invalid");
  const jsonBuf = Buffer.alloc(jsonSize);
  if (afs.readSync(fd, jsonBuf, 0, jsonSize, 16) !== jsonSize) throw new Error("asar header short");
  return {
    header: /** @type {AsarHeaderNode} */ (JSON.parse(jsonBuf.toString("utf8"))),
    dataOffset: 8 + headerSize,
  };
}

/** @param {AsarHeaderNode} node @param {string} prefix @param {AsarEntry[]} out */
function walk(node, prefix, out) {
  const files = node && node.files;
  if (!files) return;
  for (const [name, info] of Object.entries(files)) {
    const rel = prefix ? `${prefix}/${name}` : name;
    if (info && info.files) walk(info, rel, out);
    else if (info) out.push({ rel, info });
  }
}

/** @param {typeof nodeFs} afs @param {number} fd @param {number} offset @param {number} size @param {string} outPath */
function copyRange(afs, fd, offset, size, outPath) {
  const outFs = diskFs();
  const out = outFs.openSync(outPath, "w");
  try {
    const buf = Buffer.alloc(Math.min(1024 * 1024, Math.max(size, 1)));
    let left = size;
    let pos = offset;
    while (left > 0) {
      const n = afs.readSync(fd, buf, 0, Math.min(buf.length, left), pos);
      if (n <= 0) throw new Error(`asar short read at ${outPath}`);
      outFs.writeSync(out, buf, 0, n);
      pos += n;
      left -= n;
    }
  } finally {
    outFs.closeSync(out);
  }
}

/** asar 里标记 unpacked 的原生文件不在归档正文。解开目录启动前必须补到 resources/app。 */
/** @param {string} asarPath @param {string} destDir */
export function overlayAsarUnpacked(asarPath, destDir) {
  const outFs = diskFs();
  const unpacked = `${asarPath}.unpacked`;
  if (!destDir || !outFs.existsSync(unpacked)) return { copied: 0, missing: true };
  let copied = 0;
  /** @param {string} dir */
  const walk = (dir) => {
    for (const ent of outFs.readdirSync(dir, { withFileTypes: true })) {
      const from = path.join(dir, ent.name);
      const to = path.join(destDir, path.relative(unpacked, from));
      if (ent.isDirectory()) {
        outFs.mkdirSync(to, { recursive: true });
        walk(from);
      } else if (ent.isFile()) {
        if (outFs.existsSync(to)) continue;
        outFs.mkdirSync(path.dirname(to), { recursive: true });
        outFs.copyFileSync(from, to);
        copied += 1;
      }
    }
  };
  walk(unpacked);
  return { copied };
}

/** @param {string} dir */
function discardDir(dir) {
  if (!dir) return;
  try { removeTreeNoFollowSync(dir, { fs: diskFs() }); } catch { /* 残留目录下次再清 */ }
}

/** 解到目标旁边的目录。失败时删掉半成品，不碰已经在用的那一份。 */
/** @param {string} asarPath @param {string} destDir */
export function extractAsarToSide(asarPath, destDir) {
  const next = `${destDir}.dshpurge-next`;
  discardDir(next);
  try {
    const count = extractAsar(asarPath, next);
    return { next, count };
  } catch (error) {
    discardDir(next);
    throw error;
  }
}

/** 子进程解包：大归档两万多个文件时别把宿主事件循环锁死；失败自动退回同步解包。 */
/** @param {string} asarPath @param {string} destDir @param {ProgressFn} [onProgress] */
export async function extractAsarToSideAsync(asarPath, destDir, onProgress) {
  const next = `${destDir}.dshpurge-next`;
  discardDir(next);
  const worker = fileURLToPath(new URL("./extract-worker.mjs", import.meta.url));
  const run = await new Promise(/** @param {(result:WorkerResult)=>void} resolve */ (resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [worker, asarPath, next], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      resolve({ ok: false, reason: "spawn-failed" });
      return;
    }
    let buf = "";
    let count = 0;
    let settled = false;
    /** @param {WorkerResult} result */
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish({ ok: false, reason: "timeout" });
    }, 300000);
    timer.unref?.();
    child.stdout.on("data", (chunk) => {
      buf += String(chunk);
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg && msg.total !== undefined) {
            count = Number(msg.done) || count;
            try { onProgress?.({ done: count, total: Number(msg.total) || 0 }); } catch { /* ignore */ }
          } else if (msg && msg.ok !== undefined) {
            count = Number(msg.ok) || count;
          }
        } catch { /* 非 JSON 行忽略 */ }
      }
    });
    child.stderr.on("data", () => { /* 错误交给退出码，避免把栈刷到宿主日志 */ });
    child.on("error", () => finish({ ok: false, reason: "child-error" }));
    child.on("close", (code) => finish(code === 0 ? { ok: true, count } : { ok: false, reason: `exit-${code}` }));
  });
  if (run.ok) return { next, count: run.count, async: true };
  discardDir(next);
  const sync = extractAsarToSide(asarPath, destDir);
  return { ...sync, async: false, fallback: run.reason };
}

/** @param {typeof nodeFs} fs @param {string} destDir @param {string} prev @returns {boolean} */
function restoreFromPrev(fs, destDir, prev) {
  if (!prev || fs.existsSync(destDir)) return false;
  try {
    fs.renameSync(prev, destDir);
    return true;
  } catch {
    return false;
  }
}

/** 解开完成之后才把旧目录挪走、新目录换上。换不上就把旧目录放回去,仍然失败就写 recover.json 保留 nextDir 给下次重试。 */
/** @param {string} destDir @param {string} nextDir */
export function commitExtractedDir(destDir, nextDir) {
  const fs = diskFs();
  if (!nextDir || !fs.existsSync(nextDir)) throw new Error("解包目录不存在");
  let prev = "";
  if (fs.existsSync(destDir)) {
    prev = `${destDir}.dshpurge-prev`;
    if (fs.existsSync(prev)) prev = `${destDir}.dshpurge-prev-${Date.now()}`;
    fs.renameSync(destDir, prev);
  }
  try {
    fs.renameSync(nextDir, destDir);
  } catch (error) {
    const restored = restoreFromPrev(fs, destDir, prev);
    const recoverFp = `${destDir}.dshpurge-recover.json`;
    try {
      fs.writeFileSync(recoverFp, JSON.stringify({
        when: new Date().toISOString(),
        destDir,
        nextDir,
        prev,
        prevRestored: restored,
        error: String((/** @type {{message?: string}} */ (error))?.message || error),
      }, null, 2));
    } catch { /* 救援信息 best effort */ }
    const err = new Error(
      `commitExtractedDir failed; nextDir kept at ${nextDir}, prev at ${prev}, recover=${recoverFp}: ${error && (/** @type {{message?: string}} */ (error)).message || error}`
    );
    err.cause = error;
    /** @type {Error & {recover?:string}} */ (err).recover = recoverFp;
    throw err;
  }
  return { prev };
}

/** 升级脚本事先挪走的旧目录。补丁没写完时用它放回去。 */
/** @param {string} destDir */
export function newestPreservedDir(destDir) {
  const fs = diskFs();
  const parent = path.dirname(destDir);
  const prefix = `${path.basename(destDir)}.dshpurge-prev`;
  let names = [];
  try { names = fs.readdirSync(parent); } catch { return ""; }
  let best = "";
  let bestTime = -1;
  for (const name of names) {
    if (name !== prefix && !name.startsWith(`${prefix}-`)) continue;
    const full = path.join(parent, name);
    let time = 0;
    try { time = fs.statSync(full).mtimeMs; } catch { continue; }
    if (time >= bestTime) {
      best = full;
      bestTime = time;
    }
  }
  return best;
}

/** 补丁没写完时，把刚才挪走的旧目录放回原处。 */
/** @param {string} destDir @param {string} prev */
export function restoreExtractedDir(destDir, prev) {
  const fs = diskFs();
  if (!prev || !fs.existsSync(prev)) return false;
  let failed = "";
  if (fs.existsSync(destDir)) {
    failed = `${destDir}.dshpurge-failed-${Date.now()}`;
    fs.renameSync(destDir, failed);
  }
  try {
    fs.renameSync(prev, destDir);
  } catch (error) {
    if (failed && !fs.existsSync(destDir)) {
      try { fs.renameSync(failed, destDir); } catch { /* 旧目录仍在 prev */ }
    }
    throw error;
  }
  if (failed) {
    try { removeTreeNoFollowSync(failed, { fs }); } catch { /* 坏目录留着不影响已放回的那一份 */ }
  }
  return true;
}

/** @param {string} asarPath @param {string} destDir @param {ProgressFn} [onProgress] */
export function extractAsar(asarPath, destDir, onProgress) {
  const afs = archiveFs();
  const fd = afs.openSync(asarPath, "r");
  let count = 0;
  /* P1-3：asar 是不能全信的容器，header 键名含 `..` 时 path.join 会写到 destDir 外。
     symlink 分支早有校验，文件/目录路径以前漏了，这里统一卡越界。 */
  const destRoot = path.resolve(destDir);
  /** @param {string} rel */
  const safeJoin = (rel) => {
    const out = path.resolve(destRoot, ...String(rel).split("/"));
    if (out !== destRoot && !out.startsWith(destRoot + path.sep)) {
      throw new Error(`asar 条目越界，已中止：${rel}`);
    }
    return out;
  };
  try {
    const { header, dataOffset } = readHeader(fd, afs);
    /** @type {AsarEntry[]} */
    const entries = [];
    walk(header, "", entries);
    const total = entries.length;
    const step = Math.max(1, Math.floor(total / 100));
    if (typeof onProgress === "function") onProgress({ done: 0, total });
    const outFs = diskFs();
    outFs.mkdirSync(destDir, { recursive: true });
    for (const entry of entries) {
      const info = entry.info;
      const outPath = safeJoin(entry.rel);
      outFs.mkdirSync(path.dirname(outPath), { recursive: true });
      if (info.unpacked) continue;
      if (typeof info.link === "string") {
        // symlink 目标解析后不能逃离 destDir(防越界,asar 来源不受信时)
        const linkResolved = path.resolve(path.dirname(outPath), info.link);
        const destResolved = path.resolve(destDir);
        const inside = linkResolved === destResolved
          || linkResolved.startsWith(destResolved + path.sep);
        if (!inside) {
          // 目标在 destDir 外,跳过(主程序原文件仍在归档里)
          continue;
        }
        try {
          outFs.symlinkSync(info.link, outPath);
        } catch {
          // 不能建链接就跳过，主程序文件仍在归档里
        }
        continue;
      }
      const size = Number(info.size || 0);
      const offset = dataOffset + Number(info.offset || 0);
      if (size === 0) {
        outFs.writeFileSync(outPath, Buffer.alloc(0));
      } else {
        copyRange(afs, fd, offset, size, outPath);
      }
      count += 1;
      if (typeof onProgress === "function" && (count % step === 0 || count === total)) {
        onProgress({ done: count, total });
      }
    }
  } finally {
    afs.closeSync(fd);
  }
  return count;
}
