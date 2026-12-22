import path from "node:path";
import fs from "node:fs";

/** @typedef {{env?: NodeJS.ProcessEnv, execPath?: string, resourcesPath?: string, argv?: string[], parentPort?: unknown}} SurfaceInput */
/** @typedef {{env?: NodeJS.ProcessEnv, runtimeFile?: string}} MobileInput */

/** 当前已接线的宿主面。gui / tui 先能识别，适配仍回退 web。 */
export const SURFACES = Object.freeze(["web", "desktop", "gui", "tui"]);

/** @param {unknown} value @returns {string} */
function norm(value) {
  return String(value || "").trim().toLowerCase();
}

/** @param {unknown} value @returns {string} */
function slash(value) {
  return String(value || "").replace(/\\/g, "/").toLowerCase();
}

/** @param {unknown} execPath @returns {string} */
function exeName(execPath) {
  return path.basename(String(execPath || "")).toLowerCase();
}

/** @param {unknown} p @returns {boolean} */
export function pathLooksDesktop(p) {
  const n = slash(p);
  if (!n) return false;
  // 安装目录可能叫 "DeepSeek Harness" / "deepseek-harness" / "DeepseekHarnessDesktop"。
  // 源码仓库也常带 deepseek-harness 名字，所以还要带 resources/、exe、.app/ 才算桌面安装。
  const harnessDir =
    n.includes("/deepseek harness/") ||
    n.includes("/deepseek-harness/") ||
    n.includes("/deepseekharness") ||
    /\/deepseek[\s._-]*harness/.test(n);
  return (
    n.includes("/dsh desktop/") ||
    n.includes("/dsh desktop.app/") ||
    n.includes("dsh-desktop") ||
    n.includes("dsh-plugin-desktop") ||
    n.includes("/deepseek harness.app/") ||
    (harnessDir && (n.includes("/resources/") || n.includes("/contents/resources/") || n.endsWith("/resources"))) ||
    /\/dsh desktop\.exe$/i.test(n) ||
    /\/deepseek[\s._-]*harness\.exe$/i.test(n) ||
    n.endsWith("/host-process-entry.js") ||
    n.endsWith("/desktop-cli.js")
  );
}

/** @param {string | undefined} resourcesPath @returns {boolean} */
function resourcesLookLikeDesktopInstall(resourcesPath) {
  if (!resourcesPath) return false;
  if (pathLooksDesktop(resourcesPath)) return true;
  const n = slash(resourcesPath);
  if (!(n.endsWith("/resources") || n.includes("/contents/resources"))) return false;
  try {
    const asar = path.join(resourcesPath, "app.asar");
    if (fs.existsSync(asar) && fs.statSync(asar).isFile()) return true;
    if (fs.existsSync(path.join(resourcesPath, "app", "dsh"))) return true;
    if (fs.existsSync(path.join(resourcesPath, "app.asar.unpacked", "dsh"))) return true;
  } catch {
    /* ignore */
  }
  return false;
}

/** @param {SurfaceInput} [input] @returns {boolean} */
export function isDesktopSurface(input = {}) {
  const env = input.env ?? process.env;
  const forced = norm(env.DSH_SURFACE);
  if (forced === "desktop") return true;
  if (forced && SURFACES.includes(forced)) return false;

  const execPath = input.execPath ?? process.execPath;
  const name = exeName(execPath);
  if (
    name === "dsh desktop.exe" ||
    name === "dsh desktop" ||
    name === "deepseek harness.exe" ||
    name === "deepseek-harness.exe" ||
    name === "deepseek harness" ||
    name === "deepseek-harness" ||
    /^deepseek[\s._-]*harness(\.exe)?$/.test(name)
  ) return true;
  if (pathLooksDesktop(execPath)) return true;

  const resourcesPath = input.resourcesPath ?? /** @type {NodeJS.Process & { resourcesPath?: string, parentPort?: unknown }} */ (process).resourcesPath;
  if (resourcesLookLikeDesktopInstall(resourcesPath)) return true;

  const argv = input.argv ?? process.argv;
  if ((Array.isArray(argv) ? argv : []).some((arg) => pathLooksDesktop(arg))) return true;

  const parentPort = input.parentPort !== undefined ? input.parentPort : /** @type {NodeJS.Process & { resourcesPath?: string, parentPort?: unknown }} */ (process).parentPort;
  if (parentPort && (pathLooksDesktop(execPath) || resourcesLookLikeDesktopInstall(resourcesPath))) return true;

  if (env.ELECTRON_RUN_AS_NODE && (pathLooksDesktop(execPath) || resourcesLookLikeDesktopInstall(resourcesPath))) return true;
  return false;
}

/** @param {NodeJS.ProcessEnv} env @returns {"web" | "desktop" | "gui" | "tui" | ""} */
function forcedSurface(env) {
  const forced = norm(env.DSH_SURFACE);
  return /** @type {"web" | "desktop" | "gui" | "tui" | ""} */ (SURFACES.includes(forced) ? forced : "");
}

/** @param {SurfaceInput} [input] @returns {"web" | "desktop" | "gui" | "tui"} */
export function detectSurface(input = {}) {
  const env = input.env ?? process.env;
  const forced = forcedSurface(env);
  if (forced) return forced;
  if (isDesktopSurface(input)) return "desktop";
  return "web";
}

/** gui / tui 尚未单独适配，先走 web 重启与探测。 */
/** @param {string} kind @returns {"web" | "desktop"} */
export function adapterFor(kind) {
  return kind === "desktop" ? "desktop" : "web";
}

/** dsh-go 手机本机引擎在 proot 内固定写出的运行时标志文件。 */
export const DSH_GO_RUNTIME_MARKER = "/etc/dsh-app/runtime.json";

/** @param {NodeJS.ProcessEnv} env @returns {boolean | undefined} */
function forcedMobileFlag(env) {
  const raw = norm(env.DSH_GO_MOBILE);
  if (raw === "1" || raw === "true" || raw === "yes") return true;
  if (raw === "0" || raw === "false" || raw === "no") return false;
  return undefined;
}

/**
 * 是否跑在 dsh-go 手机本机引擎里。
 * 判据：手机引擎会在 proot 内写 /etc/dsh-app/runtime.json（含 dshGoBridge 版本）；
 * 桌面 / 普通 web 主机没有这个文件，默认 false。
 * 可用 DSH_GO_MOBILE 强制、DSH_GO_RUNTIME_FILE 改标志路径，便于测试。
 */
/** @param {MobileInput} [input] @returns {boolean} */
export function isDshGoMobile(input = {}) {
  const env = input.env ?? process.env;
  const forced = forcedMobileFlag(env);
  if (forced !== undefined) return forced;

  const marker = input.runtimeFile ?? env.DSH_GO_RUNTIME_FILE ?? DSH_GO_RUNTIME_MARKER;
  try {
    if (!fs.existsSync(marker)) return false;
    const parsed = JSON.parse(fs.readFileSync(marker, "utf8"));
    // 双重验证：文件存在且确实是 dsh-go 桥接写出的运行时清单。
    return Boolean(parsed && typeof parsed === "object" && parsed.dshGoBridge);
  } catch {
    return false;
  }
}
