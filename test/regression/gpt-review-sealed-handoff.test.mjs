import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const HERE = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const core = await import(pathToFileURL(path.join(HERE, "lib", "core.js")).href);
/** @type {NodeJS.Process & {resourcesPath?:string}} */
const runtimeProcess = process;
/** @param {string} rel */
const read = (rel) => fs.readFileSync(path.join(HERE, rel), "utf8");

/** @param {string} src @param {string} name */
function extractFunction(src, name) {
  const re = new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`);
  const m = re.exec(src);
  assert.ok(m, `提取不到 ${name}`);
  return new Function(`${m[0]}; return ${name};`)();
}

test("desktop：PowerShell 路径按单引号字面量传入，$() 不被展开", () => {
  const src = read("lib/desktop.js");
  const psLiteral = extractFunction(src, "psLiteral");
  const evil = String.raw`C:\Program Files\DSH Desktop\app.asar$(whoami)'x`;
  const literal = psLiteral(evil);
  assert.equal(literal, `'C:\\Program Files\\DSH Desktop\\app.asar$(whoami)''x'`);
  assert.ok(literal.startsWith("'") && literal.endsWith("'"), "PowerShell 字面量必须用单引号包裹");
  assert.ok(literal.includes("$(whoami)"), "$() 必须保持普通文本");

  const idle = src.slice(src.indexOf("export function scheduleAsarRenameWhenIdle"), src.indexOf("export function scheduleAsarSwapRestart"));
  assert.match(idle, /\$AsarPath = \$\{psLiteral\(asar\)\}/);
  assert.match(idle, /\$ExePath = \$\{psLiteral\(exe\)\}/);
  assert.match(idle, /\$LockPath = \$\{psLiteral\(lock\)\}/);
  assert.match(idle, /const action = `powershell\.exe -NoProfile -ExecutionPolicy Bypass -File "\$\{script\}"`/);
  assert.ok(!/const launcher =/.test(idle), "仍在生成第二个 launcher PowerShell 临时文件");
  assert.ok(!/& "\$\{script\}" -AsarPath "\$\{asar\}"/.test(idle), "仍把宿主路径拼进 PowerShell 双引号字符串");
});

test("desktop：idle helper 清理自身脚本路径，不再保留第二个 launcher 临时文件", () => {
  const src = read("lib/desktop.js");
  const idle = src.slice(src.indexOf("export function scheduleAsarRenameWhenIdle"), src.indexOf("export function scheduleAsarSwapRestart"));
  assert.ok(!/idle-launcher/.test(idle), "活动路径仍生成 launcher 临时文件");

  const helperMatch = src.match(/const ASAR_RENAME_WHEN_IDLE_PS1 = (\[[\s\S]*?\])\.join\("\\r\\n"\);/);
  assert.ok(helperMatch, "提取不到 idle helper PowerShell 源码数组");
  const helperLines = eval(helperMatch[1]);
  assert.match(helperLines.join("\r\n"), /\$ScriptPath = \$PSCommandPath/);
  assert.match(helperLines.join("\r\n"), /Remove-Item -LiteralPath \$ScriptPath -Force/);
  assert.match(helperLines.join("\r\n"), /function Remove-PurgeUltraIdleArtifacts/);
  assert.match(helperLines.join("\r\n"), /Remove-PurgeUltraIdleArtifacts/);

  if (process.platform !== "win32") return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gpt-review-ps-"));
  try {
    const psPath = path.join(tmp, "idle-helper.ps1");
    fs.writeFileSync(psPath, helperLines.join("\r\n"), "utf8");
    const escapedPsPath = psPath.replace(/'/g, "''");
    const errors = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command",
        `$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${escapedPsPath}', [ref]$null, [ref]$errors); $errors.Count`],
      { encoding: "utf8", windowsHide: true, timeout: 10000 },
    ).trim();
    assert.equal(errors, "0", "idle helper PowerShell 存在解析错误");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("core：discover 模式只允许已发现的官方 exe 穿透 web/profile 表面误判", () => {
  const src = read("lib/core/asar-handoff.js");
  const handoff = src.slice(src.indexOf("export function sealedAsarHandoff"), src.indexOf("export function sealedAsarHandoffForAiBase"));
  assert.match(handoff, /input\.discover === true && desktop\.isOfficialHarnessExecutable\(exe\)/);
  assert.match(handoff, /const surfaceIsDesktop = adapterFor\(surface\) === "desktop"/);
});

test("core：web/profile 表面下 discover + 官方 exe 能拿到 sealed handoff，普通 CLI 不穿透", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gpt-review-handoff-"));
  try {
    const install = path.join(tmp, "DeepSeek Harness");
    const resources = path.join(install, "resources");
    const exe = path.join(install, "DeepSeek Harness.exe");
    const asar = path.join(resources, "app.asar");
    const profileBase = path.join(tmp, "profile", "resources", "app");
    fs.mkdirSync(resources, { recursive: true });
    fs.mkdirSync(profileBase, { recursive: true });
    fs.writeFileSync(exe, "isolated official fixture");
    fs.writeFileSync(asar, Buffer.alloc(16));

    const oldSurface = process.env.DSH_SURFACE;
    const oldResources = runtimeProcess.resourcesPath;
    try {
      process.env.DSH_SURFACE = "web";
      delete runtimeProcess.resourcesPath;

      const handoff = core.sealedAsarHandoff({ discover: true, execPath: exe, aiBase: profileBase });
      assert.ok(handoff, "discover 模式应从官方 exe 反推 sealed asar handoff");
      assert.equal(handoff.exe, exe);
      assert.equal(handoff.asar, asar);

      const blocked = core.sealedAsarHandoff({ execPath: exe, aiBase: profileBase });
      assert.equal(blocked, null, "非 discover 的普通 web/profile CLI 不应穿透去碰桌面宿主");
    } finally {
      if (oldSurface === undefined) delete process.env.DSH_SURFACE; else process.env.DSH_SURFACE = oldSurface;
      if (oldResources === undefined) delete runtimeProcess.resourcesPath; else runtimeProcess.resourcesPath = oldResources;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ui：profile 优先命中且反推不到桌面 handoff 时，reapply 走 discover 兜底", () => {
  const src = read("lib/redteam/ui.js");
  const locate = src.slice(src.indexOf("const sealedLook ="), src.indexOf("const aiBase = locate.aiBase"));
  assert.match(locate, /if \(!handoff && needExtract && typeof core\.resolveSealedDesktopHandoff === 'function'\)/);
  assert.match(locate, /core\.resolveSealedDesktopHandoff\(\{ discover: true, aiBase: base \}\)/);
});
