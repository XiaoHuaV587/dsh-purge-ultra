import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import * as core from "./core.js";

/** @typedef {{headers?:{host?:unknown}|null}|null|undefined} WebRequest */
/** @typedef {{kind:"web",execPath:string,argv:string[],cwd:string,host:string,port:number,pid?:number,openBrowser:boolean,cleanup?:string[],helper?:string}} RestartPayload */
/** @typedef {{request?:WebRequest,restartArgv?:string[],cleanup?:string[]}} CleanupRestartOptions */

export function uniqSuffix() {
  return `${process.pid}-${randomBytes(4).toString("hex")}`;
}

/* 安全复制：lstat 不跟随软链，软链拒绝，只复制普通文件。 */
/** @param {string} src @param {string} dest */
export function copyHelperScript(src, dest) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) throw new Error("拒绝复制符号链接形式的辅助脚本：" + src);
  if (!st.isFile()) throw new Error("辅助脚本不是普通文件：" + src);
  fs.copyFileSync(src, dest);
}

export function restartNote() {
  return "正在重启 dsh web…";
}

/** @param {WebRequest} request @returns {number} */
export function portFromRequest(request) {
  const host = String(request?.headers?.host || "");
  const m = host.match(/:(\d+)$/);
  if (m) return Number(m[1]);
  return Number(process.env.PORT) || 3080;
}

/** @param {WebRequest} request @returns {string} */
export function hostFromRequest(request) {
  const hostHeader = String(request?.headers?.host || "127.0.0.1");
  // P2-4：IPv6 字面量是 [::1]:3080，只剥端口会留下方括号，net.connect("[::1]") 报 EAI_AGAIN，
  // 调用方会把 connect 报错误判为「端口已空」，导致重启/卸载清理静默失效。
  // 带方括号的标准 IPv6 Host：直接取括号内主机。
  if (hostHeader.startsWith("[")) {
    const end = hostHeader.indexOf("]");
    if (end > 0) return hostHeader.slice(1, end) || "127.0.0.1";
  }
  // 容错裸 IPv6（无方括号、含两个及以上冒号，如 ::1）：剥端口正则会误删末段，原样返回。
  if ((hostHeader.match(/:/g) || []).length >= 2) return hostHeader;
  const bare = hostHeader.replace(/:\d+$/, "");
  return bare || "127.0.0.1";
}

/** @param {{argv?:string[],findBinRoot?:()=>string|null|undefined}} [options] @returns {string[]} */
export function restartArgv({
  argv = process.argv,
  findBinRoot = core.findDshBinRoot,
} = {}) {
  const root = findBinRoot();
  const binJs = root ? path.join(root, "lib", "bin.js") : null;
  if (binJs && fs.existsSync(binJs)) {
    const rest = argv.slice(2).filter((arg) => arg !== "--no-open");
    if (!rest.includes("web") && !rest.includes("desktop")) {
      const port = Number(process.env.PORT) || 3080;
      rest.unshift("web", "--port", String(port));
    }
    rest.push("--no-open");
    return [binJs, ...rest];
  }
  const next = argv.slice(1).filter((arg) => arg !== "--no-open");
  if (next[0] && /\.(cmd|bat)$/i.test(next[0])) {
    const dir = path.dirname(next[0]);
    const candidates = [
      path.resolve(dir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
      path.resolve(dir, "..", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
    ];
    const hit = candidates.find((p) => fs.existsSync(p));
    if (hit) next[0] = hit;
  }
  next.push("--no-open");
  return next;
}

/** @param {string} helper @param {RestartPayload} payload @param {number} [exitAfter] */
function spawnRestartHelper(helper, payload, exitAfter = 250) {
  try {
    core.silenceCmdFlash();
  } catch {}
  const child = spawn(process.execPath, [helper], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    shell: false,
    env: {
      ...core.envForDetachedSpawn(),
      DSH_KERNEL_RESTART: JSON.stringify(payload),
    },
  });
  child.unref();
  setTimeout(() => process.exit(0), exitAfter);
}

/**
 * @param {WebRequest} [request]
 * @param {unknown} [_ctx]
 * @param {{ openBrowser?: boolean }} [options]
 * settle / 自愈重启传 request=null → 默认不弹浏览器，避免关窗后仍被反复拉起新窗口（#59/#61）。
 */
export function scheduleRestart(request, _ctx, options = {}) {
  const openBrowser = options.openBrowser ?? (request != null);
  const helper = fileURLToPath(new URL("./restart-web.js", import.meta.url));
  spawnRestartHelper(helper, {
    kind: "web",
    execPath: process.execPath,
    argv: restartArgv(),
    cwd: process.cwd(),
    host: hostFromRequest(request),
    port: portFromRequest(request),
    pid: process.pid,
    openBrowser: openBrowser !== false,
  });
}

/** @param {CleanupRestartOptions} [options] */
export function scheduleCleanupRestart({ request, restartArgv: argv, cleanup = [] } = {}) {
  const src = fileURLToPath(new URL("./uninstall-restart.js", import.meta.url));
  /* 同 desktop：helper 依赖 ./safe-remove.js，单独复制 .mjs 会加载即崩。 */
  const dir = path.join(os.tmpdir(), `purge-ultra-uninst-${uniqSuffix()}`);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, "uninstall-restart.mjs");
  copyHelperScript(src, dest);
  try {
    fs.copyFileSync(path.join(path.dirname(src), "safe-remove.js"), path.join(dir, "safe-remove.js"));
  } catch { /* 依赖复制失败时 helper 会自己报错 */ }
  spawnRestartHelper(dest, {
    kind: "web",
    execPath: process.execPath,
    argv: argv || restartArgv(),
    cwd: process.cwd(),
    host: hostFromRequest(request),
    port: portFromRequest(request),
    cleanup,
    helper: dest,
    openBrowser: request != null,
  }, 400);
}
