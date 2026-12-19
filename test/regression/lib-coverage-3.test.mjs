/**
 * 补齐 7 个"只能在真机里跑"的模块：纯函数真测，进程/宿主相关的部分做源码断言。
 *
 * desktop / web / host / extract-asar / hide-console / reapply / redteam.store。
 * 真跑不起来的部分（解 asar、重启宿主、隐藏控制台）只断言关键保护还在，
 * 不假装跑过。
 *
 * 跑法：node --test test/regression/lib-coverage-3.test.mjs
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/** @param {string} rel */
const imp = async (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
/** @param {string} rel */
const srcOf = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const desktop = await imp("lib/desktop.js");
const web = await imp("lib/web.js");
const host = await imp("lib/host.js");
const asar = await imp("lib/extract-asar.js");
const hideConsole = await imp("lib/hide-console.js");
const reapply = await imp("lib/reapply.js");
const storePlugin = await imp("lib/redteam/store.js");

describe("desktop：asar 密封判定与桌面目录识别", () => {
  test("路径里有 app.asar 段算密封，unpacked 目录不算", () => {
    assert.equal(desktop.isAsarSealedPath("C:/app/resources/app.asar/lib/index.js"), true);
    assert.equal(desktop.isAsarSealedPath("/opt/app/resources/app.asar/lib/index.js"), true);
    assert.equal(desktop.isAsarSealedPath("/opt/app/resources/app.asar.unpacked/lib/index.js"), false);
    assert.equal(desktop.isAsarSealedPath("lib/index.js"), false, "只有一段不算密封");
    assert.equal(desktop.isAsarSealedPath(""), false);
    assert.equal(desktop.isAsarSealedPath(null), false);
  });

  test("桌面安装目录的几种写法都认", () => {
    for (const p of ["/opt/dsh desktop/resources/app", "/opt/dsh-desktop/bin", "/opt/deepseek harness/app", "C:/Program Files/DSH Desktop/DSH Desktop.exe"]) {
      assert.equal(desktop.looksLikeDesktopName(p), true, `${p} 应识别为桌面`);
    }
  });

  test("web / 普通目录不能被误判成桌面", () => {
    for (const p of ["/opt/dsh web/bin", "/opt/dsh-cli", "", null]) {
      assert.equal(desktop.looksLikeDesktopName(p), false, `${p} 不该判桌面`);
    }
  });
});

describe("web：从请求里取端口与主机", () => {
  test("Host 带端口取端口，没端口回落 PORT/3080", () => {
    assert.equal(web.portFromRequest({ headers: { host: "127.0.0.1:3080" } }), 3080);
    assert.equal(web.portFromRequest({ headers: { host: "[::1]:41234" } }), 41234);
    const old = process.env.PORT;
    try {
      process.env.PORT = "9999";
      assert.equal(web.portFromRequest({ headers: {} }), 9999);
      process.env.PORT = "";
      assert.equal(web.portFromRequest({ headers: {} }), 3080);
    } finally {
      if (old === undefined) delete process.env.PORT; else process.env.PORT = old;
    }
    assert.equal(web.portFromRequest(undefined), 3080);
  });

  test("IPv6 字面量不能被剥端口剥坏", () => {
    assert.equal(web.hostFromRequest({ headers: { host: "[::1]:3080" } }), "::1", "方括号要剥掉，但不能留 [::1]");
    assert.equal(web.hostFromRequest({ headers: { host: "::1" } }), "::1", "裸 IPv6 原样返回");
    assert.equal(web.hostFromRequest({ headers: { host: "127.0.0.1:3080" } }), "127.0.0.1");
    assert.equal(web.hostFromRequest({ headers: {} }), "127.0.0.1");
    assert.equal(web.hostFromRequest(undefined), "127.0.0.1");
  });
});

describe("host：平台适配层", () => {
  test("currentSurface 与 hostAdapter 都能给出可用值", () => {
    const s = host.currentSurface();
    assert.equal(typeof s, "string");
    assert.ok(s.length > 0);
    const adapter = host.hostAdapter();
    assert.equal(typeof adapter.scheduleRestart, "function");
    assert.equal(typeof adapter.restartNote, "function");
  });
});

describe("hide-console：三条分支", () => {
  test("非 Windows 直接跳过；Electron 宿主跳过；其余才包 builtin", () => {
    assert.equal(hideConsole.hideConsoleDecision("linux", {}), "not_win32");
    assert.equal(hideConsole.hideConsoleDecision("darwin", {}), "not_win32");
    assert.equal(hideConsole.hideConsoleDecision("win32", { electron: "30.0.0" }), "electron_host");
    assert.equal(hideConsole.hideConsoleDecision("win32", {}), "wrap_builtin");
  });

  test("isElectronHost 只认 versions.electron", () => {
    assert.equal(hideConsole.isElectronHost({ electron: "1.0" }), true);
    assert.equal(hideConsole.isElectronHost({ node: "22.0" }), false);
    assert.equal(hideConsole.isElectronHost(null), false);
  });
});

describe("extract-asar：解包边界", () => {
  test("导出齐全（能被自己在宿主里用到）", () => {
    for (const name of ["diskFs", "fsFor", "hostFs", "asarShadowsPath", "overlayAsarUnpacked", "restoreExtractedDir", "withFsProbeCache"]) {
      assert.ok(name in asar, `缺少导出 ${name}`);
    }
  });

  test("条目拼接必须挡越界（源码断言：越界直接抛）", () => {
    const src = srcOf("lib/extract-asar.js");
    assert.match(src, /asar 条目越界，已中止/);
    assert.match(src, /out !== destRoot && !out\.startsWith\(destRoot \+ path\.sep\)/);
  });

  test("软链条目要被拒（源码断言）", () => {
    assert.match(srcOf("lib/extract-asar.js"), /symlink|软链/i);
  });
});

describe("reapply：应用戳判定", () => {
  test("版本与 rev 都对上才算对齐", () => {
    assert.equal(reapply.stampMatches({ version: "1.3.1", sha: "abc123" }, "1.3.1", "abc123"), true);
    assert.equal(reapply.stampMatches({ version: "1.3.0", sha: "abc123" }, "1.3.1", "abc123"), false, "版本不同不能算对齐");
    assert.equal(reapply.stampMatches({ version: "1.3.1", sha: "abc123" }, "1.3.1", "def456"), false, "rev 不同不能算对齐");
    assert.equal(reapply.stampMatches({ version: "1.3.1", sha: "" }, "1.3.1", "abc"), false, "空 sha 是残缺戳，不能当已对齐");
    assert.equal(reapply.stampMatches(null, "1.3.1", "abc"), false);
    assert.equal(reapply.stampMatches({ version: "1.3.1", sha: "abc" }, "1.3.1", ""), true, "没有 rev 时只校版本");
  });

  test("空戳能自愈的三个前提", () => {
    assert.equal(reapply.canHealEmptyStamp({ sealed: true, hasAiBase: true, markersPresent: true }), false, "密封态不能自愈");
    assert.equal(reapply.canHealEmptyStamp({ sealed: false, hasAiBase: true, markersPresent: false }), false, "宿主在但清洗标记没了，不算空戳");
    assert.equal(reapply.canHealEmptyStamp({ sealed: false, hasAiBase: true, markersPresent: true }), true);
    assert.equal(reapply.canHealEmptyStamp({}), true, "没有宿主信息时不该无限重打，按可自愈处理");
  });

  test("导出面覆盖对外承诺的函数", () => {
    for (const name of ["readAppliedStamp", "resolveApplySha", "patchesMatchInstall", "hostPatchesStillPending", "markPatchesApplied", "healEmptyAppliedStamp"]) {
      assert.equal(typeof reapply[name], "function", `缺少导出 ${name}`);
    }
  });
});

describe("redteam/store 插件壳", () => {
  test("插件契约：名字、注入、apply、RedteamStore", () => {
    assert.equal(storePlugin.name, "redteam-store");
    assert.ok(Array.isArray(storePlugin.inject));
    assert.equal(typeof storePlugin.apply, "function");
    assert.equal(typeof storePlugin.RedteamStore, "function");
  });
});
