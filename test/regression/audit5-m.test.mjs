/**
 * 第 5 轮中危 8 条：真实行为测试。
 * 跑法：node --test test/regression/audit5-m.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "audit5-m-"));
test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const indexMod = await import(pathToFileURL(path.join(ROOT, "lib", "index.js")).href);
const guardMod = await import(pathToFileURL(path.join(ROOT, "lib", "startup-guard.js")).href);
const coreMod = await import(pathToFileURL(path.join(ROOT, "lib", "core.js")).href);
const rewindMod = await import(pathToFileURL(path.join(ROOT, "lib", "rewind.js")).href);
const updateMod = await import(pathToFileURL(path.join(ROOT, "lib", "update.js")).href);
const storeCoreMod = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "store-core.js")).href);
// tools.js 顶层要解析宿主 dsh-tools，脱离真实宿主会抛错：惰性加载，拿不到就跳过 M3。
let toolsMod = null;
let toolsErr = "";
try { toolsMod = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "tools.js")).href); }
catch (e) { toolsErr = String(e && /** @type {{message?:string}} */ (e).message ? /** @type {{message?:string}} */ (e).message : e); }
/** @param {import('node:test').TestContext} t */
const needTools = (t) => {
  if (toolsMod) return true;
  t.skip(`tools.js 在当前环境解析不了宿主工具（${toolsErr}）`);
  return false;
};

test("M1 purge_apply 口径：missing_file/partial 不阻断，真失败才阻断", () => {
  const { isBlockingApplyStatus } = indexMod;
  assert.equal(typeof isBlockingApplyStatus, "function");
  for (const soft of ["missing_file", "partial", "already", "applied", "na", "skipped", "off", ""]) {
    assert.equal(isBlockingApplyStatus(soft), false, `${soft} 不应阻断武装守卫`);
  }
  for (const hard of ["failed", "error", "read_error", "pattern_not_found"]) {
    assert.equal(isBlockingApplyStatus(hard), true, `${hard} 应算硬失败`);
  }
  assert.equal(isBlockingApplyStatus("error:boom"), true, "error: 前缀算失败");
});

test("M4 所有宿主核对都抛异常时返回 indeterminate，不伪装成 0/0 失败", async () => {
  const { verifyAllHosts } = indexMod;
  assert.equal(typeof verifyAllHosts, "function");
  const boom = async () => { throw new Error("cdp down"); };
  const r = await verifyAllHosts([{ aiBase: "A" }, { aiBase: "B" }], null, boom);
  assert.equal(r.ok, false);
  assert.equal(r.indeterminate, true);
  assert.equal(r.hostsChecked, 2);
  assert.equal(r.checked, 0);
  assert.equal(r.hostErrors.length, 2);
});

test("M4 对照：部分宿主正常时仍按常规聚合，不误标 indeterminate", async () => {
  const { verifyAllHosts } = indexMod;
  const good = async () => ({ ok: true, missing: [], gatesMissing: [], checked: 3 });
  const r = await verifyAllHosts([{ aiBase: "A" }], null, good);
  assert.equal(r.ok, true);
  assert.equal(r.indeterminate, undefined);
  assert.equal(r.checked, 3);
});

test("M2 dry-run 回滚结果不触发重试，也不写 attempts", () => {
  const { shouldRetryRevert } = guardMod;
  assert.equal(typeof shouldRetryRevert, "function");
  assert.equal(shouldRetryRevert({ ok: false, dry: true }), false, "dry 验证不应重试");
  assert.equal(shouldRetryRevert({ ok: false, skipped: true }), false, "skipped 不应重试");
  assert.equal(shouldRetryRevert({ ok: true }), false, "成功不应重试");
  assert.equal(shouldRetryRevert({ ok: false }), true, "真失败才应重试");
});

test("M3 并发闸门只数直接子代，孙代不计入 running", async (t) => {
  if (!needTools(t)) return;
  const { liveRunningChildren } = toolsMod;
  assert.equal(typeof liveRunningChildren, "function");
  const subagents = {
    listDescendants: async () => [
      { kind: "child", mode: "child", depth: 1, activity: "running", label: "child1" },
      { kind: "child", mode: "child", depth: 2, activity: "running", label: "grand1" },
      { kind: "child", mode: "child", depth: 2, activity: "running", label: "grand2" },
    ],
  };
  const ctx = { get: () => subagents };
  const r = await liveRunningChildren(ctx, "root");
  assert.equal(r.available, true);
  assert.equal(r.running, 1, "修复前孙代被计入，running=3 导致 used 虚高");
  assert.equal(r.total_children, 1);
});

test("M3 对照：listChildren 投影行无 depth 时仍按 mode 计数", async (t) => {
  if (!needTools(t)) return;
  const { liveRunningChildren } = toolsMod;
  const subagents = {
    listChildren: async () => [
      { mode: "child", createdAt: Date.now(), name: "c1" },
      { mode: "child", createdAt: Date.now(), name: "c2" },
    ],
  };
  const ctx = { get: () => subagents };
  const r = await liveRunningChildren(ctx, "root");
  assert.equal(r.available, true);
  assert.equal(r.running, 2);
});

test("M5 补丁后未被用户改动时，undo 可安全还原原文", () => {
  const { saveUndoSnapshot, revertFilesFromUndo } = coreMod;
  const home = fs.mkdtempSync(path.join(tmp, "m5-"));
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const fp = path.join(home, "target.js");
    const before = "original line\n";
    const after = "original line\n// purge-ultra marker\n";
    fs.writeFileSync(fp, before, "utf8");
    saveUndoSnapshot(fp, before, after);
    fs.writeFileSync(fp, after, "utf8");
    const hit = revertFilesFromUndo([fp], "purge-ultra marker");
    assert.equal(hit, "reverted");
    assert.equal(fs.readFileSync(fp, "utf8"), before);
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
  }
});

test("M5 用户在补丁后又编辑过，undo 不覆盖并报 user-modified", () => {
  const { saveUndoSnapshot, revertFilesFromUndo } = coreMod;
  const home = fs.mkdtempSync(path.join(tmp, "m5u-"));
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const fp = path.join(home, "target.js");
    const before = "original line\n";
    const after = "original line\n// purge-ultra marker\n";
    const userEdited = after + "// user's own later edit\n";
    fs.writeFileSync(fp, before, "utf8");
    saveUndoSnapshot(fp, before, after);
    // 用户在补丁结果基础上又改了文件（marker 仍在，但内容已不等于补丁后文本）
    fs.writeFileSync(fp, userEdited, "utf8");
    const hit = revertFilesFromUndo([fp], "purge-ultra marker");
    assert.equal(hit, "user-modified");
    assert.equal(fs.readFileSync(fp, "utf8"), userEdited, "用户编辑绝不能被快照覆盖");
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
  }
});

test("M6 round 回退 partial 时，结果文案必须暴露子代理失败，不静默", () => {
  const { summarizeRewindResult } = rewindMod;
  const partial = {
    ok: true,
    mode: "round",
    partial: true,
    failedChildren: [{ id: "child-1", error: "controller busy" }],
  };
  const out = summarizeRewindResult(partial, "round");
  assert.equal(out.kind, "success");
  assert.match(out.text, /child-1/);
  assert.match(out.text, /controller busy/);
  assert.match(out.text, /部分|子代理|未回退/);
});

test("M6 对照：全成功无警告，失败结果走 error 文案", () => {
  const { summarizeRewindResult } = rewindMod;
  const ok = summarizeRewindResult({ ok: true, mode: "round", partial: false, failedChildren: [] }, "round");
  assert.equal(ok.kind, "success");
  assert.doesNotMatch(ok.text, /未回退/);
  const bad = summarizeRewindResult({ ok: false, error: "没有当前会话" }, "round");
  assert.equal(bad.kind, "error");
  assert.match(bad.text, /没有当前会话/);
});

test("M7 本地修补/构建版本都被识别，含 +build 元数据", () => {
  const { isPatchedVersion } = updateMod;
  for (const v of [
    "1.1.0-patched.6",
    "1.1.0-dshpurge.2",
    "1.1.0-local",
    "1.1.0-fork",
    "1.1.0+build.123",
    "1.1.0+local",
    "1.1.0+patched",
  ]) {
    assert.equal(isPatchedVersion(v), true, `${v} 应判为本地修补/构建版`);
  }
});

test("M7 对照：官方预发布与正式版不被误判为本地修补", () => {
  const { isPatchedVersion } = updateMod;
  for (const v of ["1.3.2-beta.1", "1.3.2-rc.1", "1.3.2-alpha.1", "1.3.1"]) {
    assert.equal(isPatchedVersion(v), false, `${v} 不应判为本地修补版`);
  }
});

test("M8 按 POC 归类筛模板能命中，不再全 0", () => {
  const { RedteamStore } = storeCoreMod;
  const root = fs.mkdtempSync(path.join(tmp, "m8-"));
  const tplDir = path.join(root, "toolkit", "nuclei-templates", "http", "cves");
  fs.mkdirSync(tplDir, { recursive: true });
  /** @param {string} name @param {string} title @param {string} sev @param {string} tags */
  const writeYaml = (name, title, sev, tags) => {
    fs.writeFileSync(
      path.join(tplDir, name),
      `id: ${name.replace(/\.yaml$/, "")}\nname: ${title}\nseverity: ${sev}\ntags: ${tags}\n`,
      "utf8",
    );
  };
  writeYaml("rce-one.yaml", "RCE One", "critical", "cve rce");
  writeYaml("sqli-one.yaml", "SQLI One", "high", "cve sqli");
  const store = new RedteamStore(root);

  const rce = store.searchTemplates("", 40, 0, "rce");
  assert.equal(rce.matched, 1, "修复前 rce 与 nuclei 目录段 http 比对，结果全 0");
  assert.equal(rce.items[0].name, "RCE One");

  const sqli = store.searchTemplates("", 40, 0, "sqli");
  assert.equal(sqli.matched, 1);
  assert.equal(sqli.items[0].name, "SQLI One");
});

test("M8 兜底：未知归类按 nuclei 第一级目录匹配，不破坏旧用法", () => {
  const { RedteamStore } = storeCoreMod;
  const root = fs.mkdtempSync(path.join(tmp, "m8f-"));
  const tplDir = path.join(root, "toolkit", "nuclei-templates", "http", "cves");
  fs.mkdirSync(tplDir, { recursive: true });
  fs.writeFileSync(
    path.join(tplDir, "a.yaml"),
    "id: a\nname: A\nseverity: info\ntags: cve\n",
    "utf8",
  );
  const store = new RedteamStore(root);
  const byDir = store.searchTemplates("", 40, 0, "http");
  assert.equal(byDir.matched, 1);
});
