import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
/** @param {string} rel */
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("install.mjs：补丁前打开密封宿主，补丁后排 idle 换包", () => {
  const src = read("install.mjs");
  assert.match(src, /resolveSealedDesktopHandoff\(\{ discover: true, aiBase, explicitAiBase: Boolean\(argAiBase\) \}\)/);
  assert.match(src, /openSealedDesktopHost\(\{ handoff: sealedHandoff, discover: true, forApply: true \}\)/);
  assert.match(src, /scheduleSealedDesktopRestart\(sealedHandoff\)/);
});

test("index.js：桌面自动应用在 sealed 启动路径排队 idle swap，不立即杀进程", () => {
  const src = read("lib/bootstrap/startup.js");
  const settle = src.slice(src.indexOf("async function settleInstalledPatches"), src.indexOf("async function autoApply"));
  assert.doesNotMatch(settle, /settleMayReapply/);
  assert.match(settle, /core\.scheduleSealedDesktopRestart\(\s*(?:\/\*\*[\s\S]*?\*\/\s*)?\(?handoff\)?, \{ idleOnly: true \}\)/);
  assert.match(settle, /queued after host exits/);
  assert.doesNotMatch(settle, /restartSealedDesktopIfNeeded\(/, "启动自愈不能走立即结束进程的换包重启");

  const auto = src.slice(src.indexOf("async function autoApply"), src.indexOf("/\*\* 应用之后的那一次重启"));
  assert.match(auto, /core\.scheduleSealedDesktopRestart\(\s*(?:\/\*\*[\s\S]*?\*\/\s*)?\(?handoff\)?, \{ idleOnly: true \}\)/);
});

test("桌面出厂只放开 autoApplyOnStart，深度介入项仍默认关闭", () => {
  const src = read("lib/bootstrap/config-loader.js");
  const block = src.slice(src.indexOf("const DESKTOP_PLATFORM_DEFAULTS"), src.indexOf("export function resolvePluginConfig"));
  assert.match(block, /autoApplyOnStart: true/);
  assert.match(block, /postPromptEnabled: false/);
  assert.match(block, /autoContinue: false/);
  assert.match(block, /hooksDenyBypass: false/);
});

test("idle 换包用锁时间和 exe 精确匹配判断抢跑，不再依赖 PID 存活", () => {
  const core = read("lib/core/sealed-desktop.js");
  assert.match(core, /export function scheduleSealedDesktopRestart\(handoff, options = \{\}\)/);
  assert.match(core, /const hostRunning = desktop\.detectHostRunning/);
  assert.match(core, /directRenameAllowed = hostRunning === false && options\.idleOnly !== true/);
  assert.match(core, /scheduleAsarRenameWhenIdle\(\{ exe: handoff\.exe, asar: handoff\.asar \}\)/);

  const desktop = read("lib/desktop.js");
  const idle = desktop.slice(desktop.indexOf("export function scheduleAsarRenameWhenIdle"), desktop.indexOf("export function scheduleAsarSwapRestart"));
  assert.match(idle, /const lockTime = Date\.now\(\)/);
  assert.match(idle, /fs\.writeFileSync\(lock, `\$\{lockTime\}\\n`/);
  assert.match(idle, /age < 2000 \* 1000/);
  assert.match(idle, /`\$LockTime = \$\{lockTime\}`/);
  assert.match(idle, /`\$PrematureMaxAgeSeconds = 10`/);

  const ps1 = desktop.slice(desktop.indexOf("const ASAR_RENAME_WHEN_IDLE_PS1"), desktop.indexOf("const ASAR_RENAME_WHEN_IDLE_SH"));
  assert.match(ps1, /FromUnixTimeMilliseconds\(\$LockTime\)/);
  assert.match(ps1, /\$_\.StartTime -gt \$lockEpoch\.AddSeconds\(2\)/);
  assert.match(ps1, /\$age\.TotalSeconds -lt \$PrematureMaxAgeSeconds/);
  assert.doesNotMatch(ps1, /Get-Process -Id \$WaitPid/);

  const sh = desktop.slice(desktop.indexOf("const ASAR_RENAME_WHEN_IDLE_SH"), desktop.indexOf("export function scheduleAsarRenameWhenIdle"));
  assert.match(sh, /locktime=\$\{4:-0\}/);
  assert.match(sh, /maxage=\$\{5:-10\}/);
  assert.ok(sh.includes("start_s=$((now_s - et))"));
  assert.ok(sh.includes('$start_s\\" -gt \\"$lock_s'));
  assert.ok(!sh.includes("lock_age"));
  assert.match(sh, /stamp=\$\{6:-\}/);
  assert.match(sh, /trap cleanup_idle_artifacts EXIT/);
  assert.match(sh, /proc_age_sec\(\)/);
  assert.match(sh, /etimes=/);
  assert.match(sh, /etime=/);
  assert.match(sh, /readlink -f/);
  assert.match(sh, /\/proc\/\$p\/exe/);
  assert.match(sh, /\/proc\/\$p\/comm/);
  assert.match(sh, /\/proc\/\$p\/cmdline/);
  assert.match(sh, /ucomm=/);
  assert.match(sh, /\$\$|PPID/);
  assert.doesNotMatch(sh, /pkill -f/);
  assert.doesNotMatch(sh, /kill -0 "\$waitpid"/);
});

test("restart-desktop：POSIX/macOS 进程探测兼容 comm、ucomm 和 command 字段", () => {
  const src = read("lib/restart-desktop.js");
  assert.match(src, /pid=,comm=,ucomm=,command=/);
  assert.match(src, /from "\.\/ps-process\.js"/);
  assert.match(src, /map\(parsePsRow\)/);
  assert.match(src, /rowMatchesHost\(/);
});

test("解包 stamp 记录宿主路径、插件版本、时间和结果，失败结果会迫使下次重试", () => {
  const core = [read("lib/core.js"), read("lib/core/sealed-desktop.js")].join("\n");
  assert.ok(core.includes("writeUnpackedAsarStamp(archive, {"));
  assert.ok(core.includes('result: extracted ? "extracted" : "verified"'));
  assert.ok(core.includes('result: "failed"'));
  assert.ok(core.includes("sameInstallPath(recorded.exe, handoff.exe)"));

  const extract = read("lib/extract-asar.js");
  assert.match(extract, /recorded\.result && recorded\.result !== "ok"/);
});

test("POSIX host_pids 行为测试：真实宿主进程必须被匹配，不能恒返回空", { skip: process.platform === "win32" }, (t) => {
  const desktop = read("lib/desktop.js");
  const shMatch = desktop.match(/const ASAR_RENAME_WHEN_IDLE_SH = (\[[\s\S]*?\])\.join\("\\n"\);/);
  assert.ok(shMatch, "提取不到 POSIX idle helper 源码数组");
  const helperLines = /** @type {string[]} */ (eval(shMatch[1]));
  const start = helperLines.findIndex((line) => line.includes("host_pids() {"));
  const end = helperLines.findIndex((line, i) => i > start && line.trim() === "}");
  assert.ok(start >= 0 && end > start, "提取不到 host_pids 函数体");
  const hostPids = helperLines.slice(start, end + 1).join("\n");

  assert.match(hostPids, /\[ -z "\$p" \] && continue/);
  assert.match(hostPids, /\[ "\$p" = "\$\$" \] && continue/);
  assert.match(hostPids, /\[ "\$p" = "\$PPID" \] && continue/);
  assert.doesNotMatch(hostPids, /\|\| continue/);

  const shProbe = spawnSync("sh", ["-c", "exit 0"], { encoding: "utf8" });
  if (shProbe.error) {
    t.skip("当前环境没有 sh，跳过 POSIX host_pids 行为测试");
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purge-host-pids-"));
  let child = null;
  try {
    child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    assert.ok(child.pid, "测试宿主进程未启动");
    const script = path.join(dir, "host-pids-probe.sh");
    fs.writeFileSync(script, [
      "#!/bin/sh",
      'exe="$1"',
      'canon_exe=$(readlink -f "$exe" 2>/dev/null || printf \'%s\' "$exe")',
      hostPids,
      "host_pids",
      "exit 0",
    ].join("\n"));

    const result = spawnSync("sh", [script, process.execPath], { encoding: "utf8" });
    if (result.error) {
      t.skip(`POSIX ps/sh 环境不可用：${result.error.message}`);
      return;
    }
    assert.equal(result.status, 0, result.stderr);
    const pids = result.stdout.trim().split(/\s+/).filter(Boolean);
    assert.ok(pids.includes(String(child.pid)), `host_pids 未匹配测试宿主；输出: [${result.stdout.trim()}]`);
  } finally {
    if (child) child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
