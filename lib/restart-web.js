import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { envForDetachedSpawn } from "./core.js";

const encoded = process.env.DSH_KERNEL_RESTART;
if (!encoded) process.exit(1);

/** @typedef {{port?:number|string,host?:string,pid?:number|string,execPath:string,argv:string[],cwd?:string,openBrowser?:boolean}} RestartInfo */
/** @type {RestartInfo} */
let info;
try {
  info = JSON.parse(encoded);
} catch {
  process.exit(1);
}

const port = Number(info.port) || 3080;
const host = typeof info.host === "string" && info.host ? info.host : "127.0.0.1";

/** @returns {Promise<boolean>} */
function portFree() {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port }, () => {
      socket.destroy();
      resolve(false);
    });
    /* 没有超时：host 不可达（路由黑洞）时 connect 永不回调，waitFree 的 40×120ms 预算形同虚设，
       helper 不退出、新服务永远不拉起。 */
    socket.setTimeout(800, () => { socket.destroy(); resolve(true); });
    socket.on("error", () => resolve(true));
  });
}

function killOldServer() {
  const pid = Number(info.pid);
  if (!pid || pid === process.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/F"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
}

/** @param {string} url */
function openBrowser(url) {
  if (!url) return;
  /* M8（第 3 轮审查）：三个 spawn 都要挂 error —— 机器上没 xdg-open / 没浏览器时
     ENOENT 走 error 事件，不挂监听就是未捕获异常，把重启流程打成崩溃。 */
  /** @param {string} cmd @param {string[]} args @param {import("node:child_process").SpawnOptions} opts */
  const fire = (cmd, args, opts) => {
    try {
      const child = spawn(cmd, args, opts);
      child.on("error", () => { /* 打不开浏览器不该影响重启本身 */ });
      child.unref();
    } catch { /* spawn 同步抛错也吞掉 */ }
  };
  if (process.platform === "win32") {
    fire("cmd.exe", ["/d", "/s", "/c", "start", "", url], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  fire(opener, [url], { detached: true, stdio: "ignore" });
}

/** @returns {Promise<boolean>} */
async function waitFree() {
  for (let i = 0; i < 40; i++) {
    if (await portFree()) return true;
    if (i === 8) killOldServer();
    await new Promise((r) => setTimeout(r, 120));
  }
  killOldServer();
  for (let i = 0; i < 40; i++) {
    if (await portFree()) return true;
    await new Promise((r) => setTimeout(r, 120));
  }
  return false;
}

const ok = await waitFree();
if (!ok) process.exit(1);

// 接着 stdout 里的新地址打开浏览器。旧页面的 token 在新进程里无效，只刷新会打不开。
let opened = false;
const child = spawn(info.execPath, info.argv, {
  detached: true,
  stdio: ["ignore", "pipe", "pipe"],
  cwd: info.cwd || process.cwd(),
  env: envForDetachedSpawn(),
  windowsHide: true,
  shell: false,
});
child.on("error", () => process.exit(1));
const wantBrowser = info.openBrowser !== false;
let urlBuf = "";
/** @param {Buffer|string} chunk */
const takeUrl = (chunk) => {
  const text = String(chunk || "");
  if (opened) return;
  /* stdout/stderr 按 chunk 到达，`dsh web: http://…` 一行可能被切在两个 chunk 之间，
     单个 chunk 各自 match 会永远匹配不上 → 20 秒窗口超时 exit 1 误报失败。
     拼上残留缓冲再匹配，只保留尾部一小段防止无限增长。 */
  urlBuf += text;
  const match = urlBuf.match(/dsh web:\s+(https?:\/\/\S+)/);
  if (!match) {
    urlBuf = urlBuf.slice(-160);
    return;
  }
  /* 分块到达时 `\S+` 会把半截 URL 当完整（实测 xdg-open 收到 "http://127.0.0.1:"）。
     必须能被 URL 解析且带端口，否则继续等下一块。 */
  const candidate = match[1].replace(/[),.;]+$/, "");
  let okUrl = "";
  try {
    const u = new URL(candidate);
    if (u.port) okUrl = candidate;
  } catch { okUrl = ""; }
  if (!okUrl) { urlBuf = urlBuf.slice(-160); return; }
  opened = true;
  urlBuf = "";
  if (!wantBrowser) return;
  const url = okUrl;
  openBrowser(url);
};
child.stdout?.on("data", takeUrl);
child.stderr?.on("data", takeUrl);
child.unref();
if (wantBrowser) {
  const started = Date.now();
  while (!opened && Date.now() - started < 20000) {
    await new Promise((r) => setTimeout(r, 200));
  }
} else {
  // 等子进程真正起来再退出，避免端口未监听时父链误判失败又拉一把。
  await new Promise((r) => setTimeout(r, 1500));
}
/* 要开浏览器却一直没拿到 URL（20 秒窗口超时）→ 退出码必须非 0（第 2 轮审计低级项）：
   以前无论起没起来都 exit 0，调用方以为重启成功、不会重试也不会报错。 */
process.exit(wantBrowser && !opened ? 1 : 0);
