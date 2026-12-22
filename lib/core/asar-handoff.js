/**
 * Sealed asar handoff, unpack progress, and unpacked-archive stamp helpers.
 */
import path from "node:path";
import nodeFs from "node:fs";
import { createRequire } from "node:module";
import * as desktop from "../desktop.js";
import { adapterFor, detectSurface } from "../surface.js";
import { asarArchiveIsFile, asarFileIdentity, hostFs } from "../extract-asar.js";
import { atomicWriteSync } from "./fs-atomic.js";
import { isAiBase } from "./host-discovery.js";
import { stateDir } from "../core.js";

const require = createRequire(import.meta.url);
const PLUGIN_VERSION = (() => {
  try { return String(require("../../package.json").version || "unknown"); } catch { return "unknown"; }
})();

/** @param {string} appDir @returns {string | null} */
function aiBaseUnderAppDir(appDir) {
  const cands = [
    path.join(appDir, "dsh", "node_modules", "@deepseek-ai"),
    path.join(appDir, "node_modules", "@deepseek-ai"),
  ];
  return cands.find((p) => isAiBase(p)) || null;
}

/** @param {{surface?: string, execPath?: string, resourcesPath?: string, discover?: boolean, env?: NodeJS.ProcessEnv, argv?: string[]}} [input] @returns {{exe:string,asar:string,swapAsar:true} | null} */
export function sealedAsarHandoff(input = {}) {
  const surface = input.surface ?? detectSurface(input);
  const surfaceIsDesktop = adapterFor(surface) === "desktop";
  const hinted = input.execPath;
  let exe = hinted && desktop.isDesktopExecutable(hinted)
    ? path.normalize(hinted)
    : desktop.findDesktopAppExecutable(input);
  const resourcesPath = input.resourcesPath ?? /** @type {NodeJS.Process & { resourcesPath?: string }} */ (process).resourcesPath;
  let asar = exe ? desktop.appAsarPath(exe) : "";
  if (!asarArchiveIsFile(asar) && resourcesPath) {
    const candidate = path.join(path.normalize(resourcesPath), "app.asar");
    if (asarArchiveIsFile(candidate)) {
      asar = candidate;
      if (!exe) {
        exe = desktop.findDesktopAppExecutable({ ...input, resourcesPath })
          || (desktop.isDesktopExecutable(process.execPath) ? path.normalize(process.execPath) : "")
          || path.normalize(process.execPath);
      }
    }
  }
  if (!exe || !asarArchiveIsFile(asar)) return null;
  /* 面板后端被 DSH 当 web/profile 拉起时 surface 会误判；discover 模式下只接受已发现的官方 exe，
     不能让普通 CLI 顺手去碰旁边安装的桌面宿主。 */
  if (!surfaceIsDesktop && !(input.discover === true && desktop.isOfficialHarnessExecutable(exe))) return null;
  // 官方密封包：已知 exe 名，或当前进程 resources 里就有 app.asar。
  if (
    !desktop.isOfficialHarnessExecutable(exe)
    && !(resourcesPath && asarArchiveIsFile(path.join(path.normalize(resourcesPath), "app.asar")))
  ) {
    return null;
  }
  return { exe, asar, swapAsar: true };
}

/**
 * 面板后端可能被 DSH 当成 web/profile 进程拉起：sealedAsarHandoff() 按
 * detectSurface() 判定会返回 null，但 aiBase 已经落在 <install>/resources/app 下。
 * 这时直接从解包目录反推 resources/app.asar，避免第二次点「重新应用」丢掉换包 handoff。
 */
/** @param {string | null | undefined} aiBaseInput @returns {{exe:string,asar:string,swapAsar:true,aiBase:string} | null} */
export function sealedAsarHandoffForAiBase(aiBaseInput) {
  const aiBase = path.normalize(String(aiBaseInput || ""));
  if (!aiBase || !isAiBase(aiBase)) return null;
  const installDir = desktop.inferDesktopInstallDir(aiBase);
  if (!installDir) return null;
  const resourcesDir = path.join(installDir, "resources");
  const asar = path.join(resourcesDir, "app.asar");
  if (!asarArchiveIsFile(asar)) return null;
  let exe = "";
  try { exe = desktop.findDesktopAppExecutable({ resourcesPath: resourcesDir, env: process.env }) || ""; } catch { exe = ""; }
  return { exe, asar, swapAsar: true, aiBase };
}

function unpackedAsarStampPath() {
  return path.join(stateDir(), "unpacked-asar.json");
}

function unpackProgressPath() {
  return path.join(stateDir(), "unpack-progress.json");
}

export function readUnpackProgress() {
  try {
    const raw = JSON.parse(/** @type {typeof nodeFs} */ (hostFs).readFileSync(unpackProgressPath(), "utf8"));
    if (!raw || !Number.isFinite(Number(raw.total))) return null;
    const at = typeof raw.at === "string" ? raw.at : "";
    const age = at ? Date.now() - Date.parse(at) : Infinity;
    return {
      done: Number(raw.done) || 0,
      total: Number(raw.total) || 0,
      at,
      // 解包进程被杀会留下 active:true，10 分钟没人更新就按已失效处理
      active: raw.active === true && Number.isFinite(age) && age < 600000,
    };
  } catch {
    return null;
  }
}

/** @param {{done:number,total:number,active:boolean,at:string}} state */
function writeUnpackProgress(state) {
  try {
    /** @type {typeof nodeFs} */ (hostFs).writeFileSync(unpackProgressPath(), JSON.stringify(state), "utf8");
  } catch { /* 进度写不进去不影响解包 */ }
}

function clearUnpackProgress() {
  try { /** @type {typeof nodeFs} */ (hostFs).unlinkSync(unpackProgressPath()); } catch { /* 本来就没有 */ }
}

export function readUnpackedAsarStamp() {
  try {
    const raw = JSON.parse(/** @type {typeof nodeFs} */ (hostFs).readFileSync(unpackedAsarStampPath(), "utf8"));
    const size = Number(raw.size);
    const mtimeMs = Number(raw.mtimeMs);
    if (!Number.isFinite(size) || !Number.isFinite(mtimeMs)) return null;
    return {
      size,
      mtimeMs,
      exe: String(raw.exe || ""),
      asar: String(raw.asar || ""),
      appDir: String(raw.appDir || ""),
      version: String(raw.version || ""),
      recordedAt: String(raw.recordedAt || ""),
      result: String(raw.result || "ok"),
    };
  } catch {
    return null;
  }
}

/** @param {{size:number,mtimeMs:number}} identity @param {{exe?:string,asar?:string,appDir?:string,result?:string,error?:string,version?:string,recordedAt?:string}} [meta] */
export function writeUnpackedAsarStamp(identity, meta = {}) {
  if (!identity || !Number.isFinite(identity.size) || !Number.isFinite(identity.mtimeMs)) return;
  const fp = unpackedAsarStampPath();
  // H19:atomic write。stamp 半写坏会让下次启动误判 asar 未解包,重复解。
  const data = {
    size: identity.size,
    mtimeMs: identity.mtimeMs,
    exe: "",
    asar: "",
    appDir: "",
    result: "ok",
    ...meta,
    version: PLUGIN_VERSION,
    recordedAt: new Date().toISOString(),
  };
  atomicWriteSync(fp, `${JSON.stringify(data)}\n`, "utf8");
}

/** 目录已经在用、归档不在时，记住旁边 .bak 的大小和时间。同一份再出现就不重新解。 */
export function rememberUnpackedArchive() {
  if (readUnpackedAsarStamp()) return;
  const exe = desktop.findDesktopAppExecutable();
  if (!exe || !desktop.isOfficialHarnessExecutable(exe)) return;
  const asar = desktop.appAsarPath(exe);
  if (!asar || asarArchiveIsFile(asar)) return;
  const ident = asarFileIdentity(`${asar}.bak`);
  if (ident) writeUnpackedAsarStamp(ident);
}
export { aiBaseUnderAppDir, writeUnpackProgress, clearUnpackProgress };
