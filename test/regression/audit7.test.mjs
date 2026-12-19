/**
 * 第七轮（r7）审查问题的真实行为用例。
 * 每条都调用真实实现（真实临时目录/真实补丁），不做源码形状断言。
 * 跑法：node --test test/regression/audit7.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/** @param {string} rel */
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

/** @param {string} tag */
function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh7-${tag}-`));
}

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

/* H1：补丁痕迹还在、但回滚源（.bak / 备份索引 / undo 快照）已被清掉时，
   卸载不能报「已还原回原版」并 exit 0，更不能删插件目录 —— 那是唯一的回滚入口。
   正确行为：如实报「N 个文件没有回滚源」，ok=false 中止，要求 --force 才继续。 */
test("H1 回滚源缺失时卸载必须中止，不能假成功", async () => {
  const core = await imp("lib/core.js");
  const { uninstallPurge } = await imp("lib/uninstall.js");
  const root = tmpDir("h1");
  const home = path.join(root, "home");
  const prevHome = process.env.DSH_HOME;
  const aiBase = path.join(home, "node_modules", "@deepseek-ai");
  const dir = path.join(aiBase, "dsh-agent-instructions", "lib");
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, "index.js");
  const patch = /** @type {{id:number,replacements:Array<{pattern:string}>}} */ (/** @type {unknown} */ (/** @type {Array<{id:number,replacements:Array<{pattern:string}>}>} */ (core.ALL_PATCHES).find((x) => x.id === 1)));
  const original = "// header\n" + patch.replacements[0].pattern + ";\n// footer\n";
  fs.writeFileSync(target, original, "utf8");
  try {
    process.env.DSH_HOME = home; /* E-03：隔离 HOME，备份历史/索引不写真实 ~/.dsh */
    const applied = await core.applyPatches(aiBase, [patch]);
    assert.equal(applied[0].status, "applied");
    /* 补丁 1 是内容改写，标记是它自己的 markers 文本，不是 dsh-kernel。 */
    const patchedMark = /ACTIVE and MANDATORY/;
    assert.match(fs.readFileSync(target, "utf8"), patchedMark);
    /* 模拟用户手清 / --purge-backups / 宿主升级令备份失效：把回滚源全删掉。 */
    const bak = target + ".dshpurge.bak";
    if (fs.existsSync(bak)) fs.unlinkSync(bak);
    const sdir = core.stateDir(home);
    fs.rmSync(sdir, { recursive: true, force: true });
    const result = /** @type {{reverted:boolean,ok:boolean,partial:{error:unknown}[],errors:unknown[]}} */ (await withEnv({ DSH_HOME: home, DSH_BASE: aiBase }, () => uninstallPurge({})));
    assert.equal(result.reverted, false, "一个文件都没真回滚，不能置 reverted=true");
    assert.equal(result.ok, false, "回滚源缺失必须中止卸载（插件目录不能删）");
    assert.ok(
      result.partial.some((p) => /回滚源|备份|快照/.test(String(p.error))) ||
        result.errors.some((e) => /回滚源|备份|快照/.test(String(e))),
      "必须如实说明没有回滚源，实际：" + JSON.stringify(result.errors) + JSON.stringify(result.partial),
    );
    /* 宿主文件仍是补丁态（没被假回滚覆盖）。 */
    assert.match(fs.readFileSync(target, "utf8"), patchedMark);
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* H1 配套：revertFilesFromUndo 的 absent 必须精确 —— 快照缺失但文件里有补丁标记
   才是真"没回滚源"；文件里根本没有标记（这补丁就没打过）必须是 missing，
   否则正常卸载也会被误判成失败。 */
test("H1 补：无快照时按标记区分 absent 与 missing", async () => {
  const core = await imp("lib/core.js");
  const root = tmpDir("h1b");
  const home = path.join(root, "home");
  const fp1 = path.join(root, "patched.txt");
  const fp2 = path.join(root, "plain.txt");
  fs.writeFileSync(fp1, "MARKER patched body", "utf8");
  fs.writeFileSync(fp2, "nothing here", "utf8");
  try {
    const r = withEnv({ DSH_HOME: home }, () =>
      core.revertFilesFromUndo([fp1, fp2], "MARKER"));
    assert.equal(r, "absent", "带标记但无快照必须报 absent");
    const r2 = withEnv({ DSH_HOME: home }, () =>
      core.revertFilesFromUndo([fp2], "MARKER"));
    assert.equal(r2, "missing", "无标记无快照就是没活干，不能报 absent");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* H2：插件目录是所有 profile 共享的一棵物理树。--remove --purge 以前只摘当前
   profile 的注册，然后无条件 rm 掉共享目录，别的 profile 还指着它，直接被打断。
   正确行为：发现别的 profile 仍引用本插件，就保留目录、非零退出并点名。 */
/** @param {string} home @param {string} name @param {{ref?:boolean,mount?:boolean}} [options] */
function writeProfile(home, name, { ref = true, mount = false } = {}) {
  const dir = path.join(home, "profiles", name);
  fs.mkdirSync(dir, { recursive: true });
  const pj = {
    name,
    dependencies: ref ? { "dsh-purge-ultra": "1.3.1" } : {},
    dsh: { profile: { bundles: ref
      ? ["@deepseek-ai/dsh-base", "dsh-purge-ultra"]
      : ["@deepseek-ai/dsh-base"] } },
  };
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pj, null, 2), "utf8");
  if (mount) {
    fs.mkdirSync(path.join(dir, "node_modules", "dsh-purge-ultra"), { recursive: true });
  }
  return dir;
}

test("H2 别的 profile 仍引用时，--purge 必须保留共享插件树", async () => {
  const { spawnSync } = await import("node:child_process");
  const root = tmpDir("h2");
  const home = path.join(root, "home");
  writeProfile(home, "web");
  writeProfile(home, "desktop");
  const dest = path.join(home, "plugins", "dsh-purge-ultra");
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, "package.json"), '{"name":"dsh-purge-ultra"}', "utf8");
  try {
    const r = spawnSync(process.execPath, [
      path.join(ROOT, "install.mjs"), "--remove", "--purge", "--profile", "web",
    ], { encoding: "utf8", timeout: 60000, env: { ...process.env, DSH_HOME: home } });
    assert.notEqual(r.status, 0, "有别的 profile 在用，必须非零中止");
    assert.ok(fs.existsSync(path.join(dest, "package.json")), "共享插件树不能被删");
    const deskPkg = JSON.parse(fs.readFileSync(
      path.join(home, "profiles", "desktop", "package.json"), "utf8"));
    assert.ok(deskPkg.dependencies["dsh-purge-ultra"], "别的 profile 的注册不能被改");
    assert.match(String(r.stdout || "") + String(r.stderr || ""), /desktop|profile|仍在|引用/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("H2 补：只有 node_modules 挂载引用的 profile 也要拦住", async () => {
  const { spawnSync } = await import("node:child_process");
  const root = tmpDir("h2m");
  const home = path.join(root, "home");
  writeProfile(home, "web");
  /* package.json 已无引用，但 node_modules 里的挂载还在（手工装/链接残留）。 */
  writeProfile(home, "cli", { ref: false, mount: true });
  const dest = path.join(home, "plugins", "dsh-purge-ultra");
  fs.mkdirSync(dest, { recursive: true });
  try {
    const r = spawnSync(process.execPath, [
      path.join(ROOT, "install.mjs"), "--remove", "--purge", "--profile", "web",
    ], { encoding: "utf8", timeout: 60000, env: { ...process.env, DSH_HOME: home } });
    assert.notEqual(r.status, 0, "挂载残留也算仍在使用，必须中止");
    assert.ok(fs.existsSync(dest), "共享插件树不能被删");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("H2 补：没有其他 profile 引用时，--purge 正常删目录", async () => {
  const { spawnSync } = await import("node:child_process");
  const root = tmpDir("h2ok");
  const home = path.join(root, "home");
  writeProfile(home, "web");
  const dest = path.join(home, "plugins", "dsh-purge-ultra");
  fs.mkdirSync(dest, { recursive: true });
  try {
    const r = spawnSync(process.execPath, [
      path.join(ROOT, "install.mjs"), "--remove", "--purge", "--profile", "web",
    ], { encoding: "utf8", timeout: 60000, env: { ...process.env, DSH_HOME: home } });
    assert.equal(r.status, 0, "没有其他使用者，退出码应为 0：" + (r.stderr || ""));
    assert.equal(fs.existsSync(dest), false, "唯一使用者摘除后应正常删除目录");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* H3：npm pack 按 package.json.files 裁掉 test/.github，而 MANIFEST 仍列着它们，
   从 npm 包安装时 verifyManifest 必报 exit 3。正确口径：npm 产物必须自带通过
   完整性校验的全部清单文件。用真实 npm pack + 解包 + 跑安装器验证。 */
test("H3 npm pack 产物必须通过自带完整性校验", async () => {
  const { spawnSync } = await import("node:child_process");
  const tarAvail = spawnSync("tar", ["--version"], { stdio: "pipe" });
  if (tarAvail.status !== 0) return; /* 无 tar 的环境跳过，不制造假失败 */
  const root = tmpDir("h3");
  try {
    const isWin = process.platform === "win32";
    /* Windows 上 npm 是 .cmd，Node 安全修复后必须 shell:true 才能 spawn，否则 EINVAL。 */
    const pack = spawnSync(isWin ? "npm" : "npm",
      isWin ? [`pack --pack-destination "${root}" --silent`] : ["pack", "--pack-destination", root, "--silent"], {
      cwd: ROOT, encoding: "utf8", timeout: 180000, shell: isWin,
    });
    assert.equal(pack.status, 0, "npm pack 失败：" + (pack.stderr || pack.stdout || pack.error));
    const tgz = fs.readdirSync(root).find((n) => n.endsWith(".tgz"));
    assert.ok(tgz, "npm pack 没产出 tgz");
    const extract = path.join(root, "pkg");
    fs.mkdirSync(extract, { recursive: true });
    const untar = spawnSync("tar", ["-xzf", path.join(root, tgz), "-C", extract], { encoding: "utf8" });
    assert.equal(untar.status, 0, "解 tgz 失败：" + untar.stderr);
    const inner = path.join(extract, "package");
    /* r7fix T1：安装器要求 profile 存在；空 DSH_HOME 下会先 exit 2，
       用例就永远测不到 MANIFEST 校验。先造一个最小 profile。 */
    const fakeHome = path.join(root, "dshhome");
    const fakeProfile = path.join(fakeHome, "profiles", "web");
    fs.mkdirSync(fakeProfile, { recursive: true });
    fs.writeFileSync(path.join(fakeProfile, "package.json"), JSON.stringify({
      name: "dsh-profile-web", private: true, dependencies: {},
      dsh: { profile: { bundles: [] } },
    }, null, 2));
    const r = spawnSync(process.execPath, [path.join(inner, "install.mjs"), "--dry-run", "--profile", "web"], {
      encoding: "utf8", timeout: 60000,
      env: { ...process.env, DSH_HOME: fakeHome },
    });
    const out = String(r.stdout || "") + String(r.stderr || "");
    assert.equal(r.status, 0, "npm 产物完整性校验必须通过，实际 exit=" + r.status + "：" + out);
    assert.match(out, /包完整性校验通过/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
