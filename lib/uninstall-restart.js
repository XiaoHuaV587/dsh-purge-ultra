import { removeTreeNoFollowSync } from "./safe-remove.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

const encoded = process.env.DSH_KERNEL_RESTART;
if (!encoded) process.exit(1);

let info;
try {
  info = JSON.parse(encoded);
} catch {
  process.exit(1);
}

const port = Number(info.port) || 3080;
const host = typeof info.host === "string" && info.host ? info.host : "127.0.0.1";
const cleanup = Array.isArray(info.cleanup) ? info.cleanup : [];

/* 固定文件名 + appendFileSync 会跟随软链：同机其他用户可预先放一个链接指向别处。
   每次用随机名，写失败也不影响清理。 */
const logPath = path.join(os.tmpdir(), `purge-ultra-uninstall-restart-${process.pid}-${randomBytes(4).toString("hex")}.log`);
/** @param {string} msg @returns {void} */
function log(msg) {
  try {
    fs.appendFileSync(logPath, `${new Date().toISOString()} ${String(msg)}\n`, "utf8");
  } catch {
    // 日志写失败不影响清理
  }
}

function spawnEnv() {
  const env = { ...process.env };
  delete env.DSH_PERMISSION_MODE;
  delete env.DSH_KERNEL_RESTART;
  return env;
}

function portFree() {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port }, () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", () => resolve(true));
  });
}

async function waitFree() {
  for (let i = 0; i < 80; i++) {
    if (await portFree()) return true;
    await new Promise((r) => setTimeout(r, 120));
  }
  return false;
}

/** @param {string} dir @returns {boolean} */
function rmTree(dir) {
  if (!dir) return true;
  try {
    removeTreeNoFollowSync(dir, { fs, maxRetries: 8, retryDelayMs: 120 });
  } catch {
    // 锁着就留下，删完再核对残留
  }
  return !fs.existsSync(dir);
}

const freed = await waitFree();
log("port freed within window = " + freed);
// 端口等待只是给主进程退出留时间，不是"是否清理"的硬门槛：即使超时也照样尝试清理
// （rmTree 自带重试），避免用户看到"卸载完成"但文件原封不动。
const residual = [];
for (const dir of cleanup) {
  if (!rmTree(dir)) residual.push(dir);
}
if (residual.length) log("残留未删（可能被占用）：" + residual.join(" | "));
if (info.helper) {
  try {
    fs.unlinkSync(info.helper);
  } catch {
    // ignore
  }
}

const child = spawn(info.execPath, info.argv, {
  detached: true,
  stdio: "ignore",
  cwd: info.cwd || process.cwd(),
  env: spawnEnv(),
  windowsHide: true,
  shell: false,
});
child.on("error", () => process.exit(1));
child.unref();
await new Promise((r) => setTimeout(r, 400));
/* 有残留就不能报成功（第 2 轮审计低级项）：以前清理没删干净照样 exit 0，
   脚本里 `uninstall && echo done` 会说 done，目录其实还在。 */
process.exit(residual.length ? 1 : 0);
