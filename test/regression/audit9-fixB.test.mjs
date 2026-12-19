/**
 * 第九轮（fixB）真行为用例：卸载 reverted 标志、shim 回滚失败、备份失败不删用户文件、清单外后缀豁免。
 * 全部走真实实现 + 真实临时目录，不做源码形状断言。
 * 跑法：node --test test/regression/audit9-fixB.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/** @param {string} rel */
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

/* shim 发现走 PATH（core 内部有 memo）：先把假 bin 塞进 PATH，再 import core。 */
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), "dsh9-"));
const SHIM = path.join(BASE, "bin");
fs.mkdirSync(SHIM, { recursive: true });
const HOME = path.join(BASE, "home");
fs.mkdirSync(HOME, { recursive: true });
/* 假宿主：uninstall/revert 必须打在夹具上，绝不能落到本机真实安装（真机上会真的去回滚补丁）。 */
const FAKE_HOST = path.join(BASE, "host");
fs.mkdirSync(path.join(FAKE_HOST, "dsh-agent-instructions", "lib"), { recursive: true });
fs.writeFileSync(path.join(FAKE_HOST, "dsh-agent-instructions", "package.json"), '{"name":"dsh-agent-instructions","version":"0.0.0"}', "utf8");
fs.writeFileSync(path.join(FAKE_HOST, "dsh-agent-instructions", "lib", "index.js"), "export const x = 1;\n", "utf8");
process.env.PATH = `${SHIM}${path.delimiter}${process.env.PATH || ""}`;
process.env.HOME = HOME;

const core = await imp("lib/core.js");
const uninst = await imp("lib/uninstall.js");
const update = await imp("lib/update.js");

/** @template T @param {Record<string,string|undefined>} overrides @param {()=>T} fn @returns {T} */
function withEnv(overrides, fn) {
  const prev = /** @type {Record<string,string|undefined>} */ ({});
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** @param {string} tag */
function freshHome(tag) {
  const dir = path.join(BASE, tag);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function resetShim() {
  fs.rmSync(SHIM, { recursive: true, force: true });
  fs.mkdirSync(SHIM, { recursive: true });
  core.resetPathMemo();
}

/* 缺陷 2：shim 备份读失败（EISDIR）以前只塞进 errors，ok 不变 → CLI 照样 exit 0。
   现在必须 ok=false、partial 里带文件路径与状态，reverted 也不能置 true。 */
test("shim 回滚失败必须进 partial 并让 ok=false", async () => {
  resetShim();
  const home = freshHome("shimfail");
  const fp = path.join(SHIM, "dsh");
  fs.writeFileSync(fp, "#!/bin/sh\nexec node \"$0\" \"$@\"\n", "utf8");
  const patched = await core.patchShim(SHIM);
  assert.equal(patched.dsh, "patched");
  /* 把备份做成目录：revertShim 的 copyFile 报 EISDIR。 */
  const bak = core.shimBackupPath(fp);
  fs.rmSync(bak, { force: true });
  fs.mkdirSync(bak, { recursive: true });
  try {
    const t = await withEnv({ DSH_HOME: home, DSH_BASE: FAKE_HOST }, () => uninst.uninstallPurge({}));
    assert.equal(t.ok, false, "shim 回滚失败必须判失败");
    assert.equal(t.reverted, false, "没回滚成功不能报 reverted=true");
    const hit = t.partial.find((/** @type {{step:string,error:string}} */ p) => p.step === "revert-shim");
    assert.ok(hit, "partial 里必须有 revert-shim，实际：" + JSON.stringify(t.partial));
    assert.match(hit.error, /dsh/);
    assert.match(hit.error, /error|EISDIR/);
  } finally {
    resetShim();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/* 缺陷 3：override 备份失败（backups 路径被占成普通文件）时绝不能删 prompt-inject.md。 */
test("备份失败时 removeOverride 不删 prompt-inject.md", async () => {
  const home = freshHome("bakfail");
  const inject = path.join(home, "prompt-inject.md");
  fs.writeFileSync(inject, "我的自定义人格", "utf8");
  /* 备份根被普通文件占住：mkdir 直接 ENOTDIR。 */
  fs.writeFileSync(path.join(home, "purge-ultra-backups"), "not a dir", "utf8");
  try {
    const r = await uninst.removeOverride(home);
    assert.equal(r.removed, false);
    assert.equal(r.existed, true);
    assert.equal(r.skipped, "backup-failed");
    assert.ok((r.backup_failed || []).length > 0, "必须带回备份失败原因");
    assert.ok(fs.existsSync(inject), "没有备份就不能删用户注入文件");
    assert.equal(fs.readFileSync(inject, "utf8"), "我的自定义人格");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/* 缺陷 3 的卸载侧：备份失败仍然不删，但必须出现在 partial 里（ok 不因此变 false）。 */
test("卸载报告把 override 备份失败放进 partial，ok 仍为 true", async () => {
  resetShim();
  const home = freshHome("uninstallbak");
  const inject = path.join(home, "prompt-inject.md");
  fs.writeFileSync(inject, "人格正文", "utf8");
  fs.writeFileSync(path.join(home, "purge-ultra-backups"), "not a dir", "utf8");
  try {
    const r = await withEnv({ DSH_HOME: home, DSH_BASE: FAKE_HOST }, () => uninst.uninstallPurge({}));
    assert.equal(r.ok, true, "保守不删是安全行为，不该因此判卸载失败");
    const hit = r.partial.find((/** @type {{step:string,error:string}} */ p) => p.step === "remove-override");
    assert.ok(hit, "必须让用户知道没删，实际：" + JSON.stringify(r.partial));
    assert.match(hit.error, /没有备份/);
    assert.ok(fs.existsSync(inject), "注入文件必须还在");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/* 缺陷 6：.tmp/.log/.dshpurge.bak 只允许出现在包根，子目录里算清单外文件。 */
test("verifyStaged：后缀豁免只限包根，子目录里的 payload.tmp 算清单外", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh9stage-"));
  try {
    fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
    const body = "x";
    fs.writeFileSync(path.join(dir, "lib", "a.js"), body, "utf8");
    fs.writeFileSync(
      path.join(dir, "MANIFEST.json"),
      JSON.stringify({ files: { "lib/a.js": crypto.createHash("sha256").update(body).digest("hex") } }),
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "payload.tmp"), "t", "utf8");
    let r = update.verifyStaged(dir);
    assert.equal(r.ok, true, "包根 payload.tmp 是允许的，实际：" + JSON.stringify(r.bad));

    fs.writeFileSync(path.join(dir, "lib", "payload.tmp"), "t", "utf8");
    r = update.verifyStaged(dir);
    assert.equal(r.ok, false, "子目录里的 payload.tmp 必须报清单外");
    assert.ok(r.bad.some((/** @type {string} */ x) => x.includes("lib/payload.tmp")), JSON.stringify(r.bad));

    fs.rmSync(path.join(dir, "lib", "payload.tmp"));
    fs.writeFileSync(path.join(dir, "lib", "x.dshpurge.bak"), "b", "utf8");
    r = update.verifyStaged(dir);
    assert.equal(r.ok, false, "子目录里的 .dshpurge.bak 也要报清单外");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
