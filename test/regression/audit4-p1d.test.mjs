import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const HERE = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "dshp-a4p1d-"));
const PS_COMMAND = process.platform === "win32" ? "powershell.exe" : "pwsh";
function powerShellAvailable() {
  try {
    execFileSync(PS_COMMAND, ["-NoProfile", "-Command", "$PSVersionTable.PSVersion"],
      { stdio: "pipe", timeout: 5000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/* ---------- P1-204 zip-extract：外部工具路径也要量上限 ---------- */
test("zip：measureTree 统计总字节与条目数", async () => {
  const { measureTree } = await import(pathToFileURL(path.join(HERE, "lib/zip-extract.js")).href);
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "a"));
  fs.writeFileSync(path.join(dir, "a", "x.txt"), "1234567890");
  fs.writeFileSync(path.join(dir, "y.txt"), "12345");
  const r = measureTree(dir);
  assert.equal(r.bytes, 15);
  assert.equal(r.entries, 3); // a + a/x.txt + y.txt
});

test("zip：外部工具解出的体积超限 → 抛错并清空目录", async (t) => {
  if (process.platform !== "win32") {
    t.skip("该用例依赖 Windows 上的 Compress-Archive 与 tar 行为，非 Windows 跳过");
    return;
  }
  const { extractZipArchive } = await import(pathToFileURL(path.join(HERE, "lib/zip-extract.js")).href);
  const stamp = tmp();
  // 用系统工具造一个真 zip（内含 64KB 文件），再用外部 tar 解压，上限设 1KB
  const payload = path.join(stamp, "payload");
  fs.mkdirSync(payload);
  fs.writeFileSync(path.join(payload, "big.bin"), Buffer.alloc(64 * 1024, 7));
  const zipPath = path.join(stamp, "real.zip");
  try {
    execFileSync(PS_COMMAND, ["-NoProfile", "-Command",
      `Compress-Archive -Path '${path.join(payload, "*")}' -DestinationPath '${zipPath}' -Force`],
      { stdio: "pipe", timeout: 60000 });
  } catch (e) {
    t.skip("系统没有 Compress-Archive，跳过");
    return;
  }
  if (!fs.existsSync(zipPath)) { t.skip("zip 未生成，跳过"); return; }
  // 确认 tar 可用，否则这个断言测不到外部路径
  try { execFileSync("tar", ["--version"], { stdio: "pipe", timeout: 10000 }); }
  catch { t.skip("系统没有 tar，跳过"); return; }

  const dest = path.join(stamp, "out");
  assert.throws(
    /* preflight:false：这一条专测"外部工具解出后才发现超限"的兜底，跳过解压前预检；
       解压前预检本身由 r8-security-fixes.test.mjs 覆盖。 */
    () => extractZipArchive(zipPath, dest, ["tar"], { maxBytes: 1024, preflight: false }),
    /超过上限/,
    "外部工具解出的体积没有按 maxBytes 检查",
  );
  const left = fs.existsSync(dest) ? fs.readdirSync(dest) : [];
  assert.deepEqual(left, [], "超限后必须把已解出的内容清掉，不能留半套");
});

/* ---------- P1-77 index：多宿主核对吞异常 ---------- */
test("index：verifyAllHosts 源码必须收集宿主异常并置 ok=false", () => {
  const src = fs.readFileSync(path.join(HERE, "lib/index.js"), "utf8");
  assert.match(src, /failures\.push\(\{ base, error:/, "异常仍然被空 catch 吞掉");
  assert.match(src, /ok: failures\.length === 0 &&/);
  assert.match(src, /hostErrors: failures/);
  assert.ok(!/catch \{ \/\* 单台失败不影响其余 \*\/ \}/.test(src), "旧的空 catch 还在");
});

/* ---------- P1-1902 index：技能状态读不到调用方式 ---------- */
test("skills：skillsStatus 必须带出 userInvocable / modelInvocable", async () => {
  const src = fs.readFileSync(path.join(HERE, "lib/skills.js"), "utf8");
  const statusBlock = src.slice(src.indexOf("export async function skillsStatus"));
  assert.match(statusBlock, /userInvocable: item\.userInvocable/);
  assert.match(statusBlock, /modelInvocable: item\.modelInvocable/);
  const idx = fs.readFileSync(path.join(HERE, "lib/index.js"), "utf8");
  // undefined 不能被当成 false（否则"没解析出来"也显示成"不可调"）
  assert.match(idx, /item\.userInvocable === false \? "不可 \/名称"/);
});

/* ---------- P1-2232 index：设置页改了当前进程不生效 ---------- */
test("index：continue-retry 的磁盘设置在 getConfig 里现读，不是闭包快照", () => {
  const src = fs.readFileSync(path.join(HERE, "lib/index.js"), "utf8");
  assert.ok(!/const savedContinueSettings = continueRetry\.loadSettings/.test(src),
    "还在 apply 时读一次存闭包");
  assert.match(src, /getConfig: \(\) => continueRetry\.mergeConfig\(continuePluginCfg, continueRetry\.loadSettings\(core\.findDshHome\(\)\)\)/);
});

/* ---------- P1-2363 index：purge_apply 不看失败行 ---------- */
test("index：purge_apply 有失败行时不能回「清洗完成」", () => {
  const src = fs.readFileSync(path.join(HERE, "lib/index.js"), "utf8");
  const block = src.slice(src.indexOf("const flash = core.silenceCmdFlash(toolMulti.hosts[0]"));
  const head = block.slice(0, block.indexOf("ctx.tools.register"));
  /* 与 /purge apply 和面板同口径：badRows 取 summarizeApplyReport 的 failed
     （锚点漂移/缺文件算 soft），不再用 isBlockingApplyStatus 把 pattern_not_found 一律判死。 */
  assert.match(head, /summarizeApplyReport\(report\)/);
  assert.match(head, /const badRows = summary\.failed/);
  assert.match(head, /if \(badRows\.length\) \{/);
  assert.match(head, /清洗未完成/);
  // 失败分支必须在 armStartupGuard 之前 return，绝不能顺手武装守卫
  assert.ok(head.indexOf("if (badRows.length)") < head.indexOf('armStartupGuard("tool-apply")'),
    "失败分支排在武装之后，失败也照样武装");
});

/* ---------- P1-2903 index：HTTP /apply 吞提示词写盘失败 ---------- */
test("index：commitOverrideOnApply 失败必须 500 并中止", () => {
  const src = fs.readFileSync(path.join(HERE, "lib/index.js"), "utf8");
  const block = src.slice(src.indexOf("await core.commitOverrideOnApply(state.dsh_home, incoming)"));
  const tail = block.slice(0, 700);
  assert.match(tail, /sendJson\(response, 500,/);
  assert.match(tail, /overrideWriteFailed: true/);
  assert.ok(tail.indexOf("sendJson(response, 500,") < tail.indexOf("applyPatchesAllHosts"),
    "返回 500 之前已经继续往下清洗了");
});

/* ---------- P1-1036 desktop：锁够新 ≠ 脚本在跑 ---------- */
test("desktop：rename-pending 锁按 pid 判活，旧格式一律当残留", () => {
  const src = fs.readFileSync(path.join(HERE, "lib/desktop.js"), "utf8");
  assert.match(src, /function pidAlive\(pid\)/);
  assert.match(src, /const ownerPid = Number\(lines\[1\]\)/);
  assert.match(src, /\$\{Date\.now\(\)\} \$\{process\.pid\}/, "新锁没写 pid");
  assert.ok(!/if \(age >= 0 && age < 30 \* 60 \* 1000\) return \{ pending: true, already: true \}/.test(src),
    "仍然只看锁文件年龄");
});

test("desktop：pidAlive 对自己 pid 为真、对已不存在 pid 为假", () => {
  const src = fs.readFileSync(path.join(HERE, "lib/desktop.js"), "utf8");
  const m = /function pidAlive\(pid\) \{[\s\S]*?\n\}/.exec(src);
  assert.ok(m, "提取不到 pidAlive 函数体");
  const pidAlive = new Function("process", m[0] + "; return pidAlive;")(process);
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(999999), false);
});

test("desktop：idle 换包优先走计划任务外部进程，失败再回退 detached PowerShell", () => {
  const src = fs.readFileSync(path.join(HERE, "lib/desktop.js"), "utf8");
  const idle = src.slice(src.indexOf("export function scheduleAsarRenameWhenIdle"), src.indexOf("export function scheduleAsarSwapRestart"));
  assert.match(idle, /schtasks\.exe/);
  assert.match(idle, /\/Create/);
  assert.match(idle, /\/Run/);
  assert.match(idle, /PurgeUltraAsarSwap-/);
  assert.match(idle, /renameResult\.engine = "task-scheduler"/);
  assert.match(idle, /let taskRegistered = false/);
  assert.match(idle, /if \(!taskRegistered\)/);
  assert.match(idle, /child\.on\("error", failSpawn\)/);
});

test("desktop：计划任务 helper 参数合法，launcher 即使失败也清理旧任务", (t) => {
  const src = fs.readFileSync(path.join(HERE, "lib/desktop.js"), "utf8");
  const idle = src.slice(src.indexOf("export function scheduleAsarRenameWhenIdle"), src.indexOf("export function scheduleAsarSwapRestart"));
  assert.match(idle, /\$LockPath = \$\{psLiteral\(lock\)\}/);
  assert.match(src, /function cleanupLegacyIdleSwapTasks\(\)/);
  assert.match(idle, /cleanupLegacyIdleSwapTasks\(\)/);
  assert.match(idle, /\$TaskName = \$\{psLiteral\(taskName\)\}/);
  assert.match(idle, /\$AsarPath = \$\{psLiteral\(asar\)\}/);
  assert.match(idle, /const action = `powershell\.exe -NoProfile -ExecutionPolicy Bypass -File "\$\{script\}"`/);
  assert.ok(!/const launcher =/.test(idle), "仍在生成第二个 launcher PowerShell 临时文件");

  const helperMatch = src.match(/const ASAR_RENAME_WHEN_IDLE_PS1 = (\[[\s\S]*?\])\.join\("\\r\\n"\);/);
  assert.ok(helperMatch, "提取不到 idle helper PowerShell 源码数组");
  const helperLines = eval(helperMatch[1]);
  if (!powerShellAvailable()) {
    t.skip("当前环境没有 PowerShell，跳过 helper PowerShell 解析检查");
    return;
  }
  const psPath = path.join(tmp(), "purge-ultra-helper.ps1");
  fs.writeFileSync(psPath, helperLines.join("\r\n"), "utf8");
  const escapedPsPath = psPath.replace(/'/g, "''");
  const errors = execFileSync(
    PS_COMMAND,
    ["-NoProfile", "-Command",
      `$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${escapedPsPath}', [ref]$null, [ref]$errors); $errors.Count`],
    { encoding: "utf8", windowsHide: true, timeout: 10000 },
  ).trim();
  assert.equal(errors, "0", "idle helper PowerShell 存在解析错误");
});

/* ---------- P1-1161 desktop：spawn 未确认就退出 ---------- */
test("desktop：asar swap 要等子进程确认存活再 gracefulExit", () => {
  const src = fs.readFileSync(path.join(HERE, "lib/desktop.js"), "utf8");
  const block = src.slice(src.indexOf('const script = path.join(os.tmpdir(), `purge-ultra-asar-swap-'));
  const tail = block.slice(0, 3000);
  assert.ok(!/child\.unref\(\);\s*if \(exit !== false\) gracefulExit\(\);/.test(tail),
    "spawn 完直接 gracefulExit，没确认子进程起来");
  assert.match(tail, /spawnFailed/);
  assert.match(tail, /setTimeout\(\(\) => \{/);
});

/* ---------- P1-1552 desktop：wscript detached 无 error 监听 ---------- */
test("desktop：wscript 重启挂了 error 监听并能报失败", () => {
  const src = fs.readFileSync(path.join(HERE, "lib/desktop.js"), "utf8");
  const block = src.slice(src.indexOf('spawn("wscript.exe"'));
  const tail = block.slice(0, 1500);
  assert.match(tail, /child\.on\("error"/);
  assert.match(tail, /restarting: false, engine: "wscript", error/);
});
