/**
 * r7fix3 回归：--force-purge 出口、预设校验 fail-closed 的错误码路径。
 * 跑法：node --test test/regression/audit8-r7fix3.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmpDir = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), "dsh8-" + tag + "-"));

/* 探测当前文件系统是否大小写敏感：Windows/macOS 常见配置是不敏感，
   不能在不敏感的盘上硬造两个仅大小写不同的目录（会 EEXIST）。 */
function fsIsCaseSensitive(dir) {
  const probe = fs.mkdtempSync(path.join(dir, "case-"));
  try {
    fs.writeFileSync(path.join(probe, "a.txt"), "x");
    return !fs.existsSync(path.join(probe, "A.txt"));
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
}

function setupHome() {
  const home = tmpDir("home");
  const dest = path.join(home, "plugins", "dsh-purge-ultra");
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, "package.json"), JSON.stringify({ name: "dsh-purge-ultra", version: "1.0.0" }));
  for (const name of ["web", "desktop"]) {
    const prof = path.join(home, "profiles", name);
    fs.mkdirSync(path.join(prof, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(prof, "package.json"), JSON.stringify({ name: "dsh-profile-" + name, private: true, dependencies: { "dsh-purge-ultra": "link:" + dest }, dsh: { profile: { bundles: ["dsh-purge-ultra"] } } }, null, 2));
    /* 不用 symlink：Windows CI 建软链要管理员权限，用目录模拟挂载即可（守卫只查存在性）。 */
    fs.mkdirSync(path.join(prof, "node_modules", "dsh-purge-ultra"), { recursive: true });
  }
  return { home, dest };
}

test("--remove --purge 被兄弟 profile 引用时 exit 1，加 --force-purge 才放行", () => {
  const { home, dest } = setupHome();
  try {
    const blocked = spawnSync(process.execPath, [path.join(ROOT, "install.mjs"), "--remove", "--purge", "--profile", "web"], { encoding: "utf8", env: { ...process.env, DSH_HOME: home } });
    assert.equal(blocked.status, 1);
    assert.ok(fs.existsSync(dest));
    assert.match(String(blocked.stdout + blocked.stderr), /--force-purge/);
    const forced = spawnSync(process.execPath, [path.join(ROOT, "install.mjs"), "--remove", "--purge", "--force-purge", "--profile", "web"], { encoding: "utf8", env: { ...process.env, DSH_HOME: home } });
    assert.equal(forced.status, 0, forced.stdout + forced.stderr);
    assert.equal(fs.existsSync(dest), false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("--force-purge 裸传（没有 --remove）必须 exit 2", () => {
  const home = tmpDir("bare");
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, "install.mjs"), "--force-purge"], { encoding: "utf8", env: { ...process.env, DSH_HOME: home } });
    assert.equal(r.status, 2);
    assert.match(String(r.stdout + r.stderr), /只能配合 --remove/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("更新闸门错误带 GATE_ 错误码（不靠中文文案）", async () => {
  const update = await import(pathToFileURL(path.join(ROOT, "lib/update.js")).href);
  const home = tmpDir("gate");
  try {
    const dest = path.join(home, "plugins", "dsh-purge-ultra");
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, "package.json"), JSON.stringify({ name: "dsh-purge-ultra", version: "9.9.9" }));
    const zipPath = path.join(home, "low.zip");
    const py = spawnSync("python3", ["-c", "import zipfile,json\nz=zipfile.ZipFile(" + JSON.stringify(zipPath) + ',"w")\nz.writestr("dsh-purge-ultra/package.json", json.dumps({"name":"dsh-purge-ultra","version":"1.0.0"}))\nz.close()']);
    if (py.status !== 0) return;
    await assert.rejects(() => update.updateFromArchive(zipPath, { dests: [dest] }), (e) => e && e.code === "GATE_DOWNGRADE");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("覆盖开始前的失败带 UPDATE_NOT_STARTED（CLI 才能说「目录没动」）", async () => {
  const update = await import(pathToFileURL(path.join(ROOT, "lib/update.js")).href);
  await assert.rejects(
    () => update.updateFromArchive(path.join(os.tmpdir(), "definitely-missing-" + Date.now() + ".zip"), { dests: [] }),
    (e) => e && e.code === "UPDATE_NOT_STARTED",
  );
});

test("读配置时部分 layers 不覆盖文件里的关闭状态", async () => {
  const inj = await import(pathToFileURL(path.join(ROOT, "lib/inject-config.js")).href);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh8-layers-"));
  try {
    inj.saveInjectConfig(home, { layers: { main: true, tool: false, constraint: false } });
    const got = inj.loadInjectConfig(home, { layers: { main: false } }).layers;
    assert.deepEqual(got, { main: false, tool: false, constraint: false });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("M2：already + 部分 missing 必须报 partial 而不是 already", async () => {
  const { rollupPatchStatus } = await import(pathToFileURL(path.join(ROOT, "lib/core.js")).href);
  assert.equal(rollupPatchStatus({ already: 1, missing: 1, notFound: 0, keyCount: 2 }), "partial");
});

test("inject-config：带 BOM 的配置文件不能被静默忽略", async () => {
  const inj = await import(pathToFileURL(path.join(ROOT, "lib/inject-config.js")).href);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh8-bom-"));
  try {
    fs.mkdirSync(path.join(home, "purge-ultra"), { recursive: true });
    fs.writeFileSync(path.join(home, "purge-ultra", "inject-config.json"),
      "\uFEFF" + JSON.stringify({ layers: { main: false, tool: false, constraint: true } }));
    assert.deepEqual(inj.loadInjectConfig(home).layers, { main: false, tool: false, constraint: true });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("--force-purge 必须配合 --purge", () => {
  const home = tmpDir("fp2");
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, "install.mjs"), "--remove", "--force-purge"], {
      encoding: "utf8", env: { ...process.env, DSH_HOME: home },
    });
    assert.equal(r.status, 2);
    assert.match(String(r.stdout + r.stderr), /只能配合 --remove --purge/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("暂存/校验阶段失败不算已覆盖（UPDATE_NOT_STARTED）", async () => {
  const { updateFromArchive } = await import(pathToFileURL(path.join(ROOT, "lib/update.js")).href);
  const home = tmpDir("stage");
  try {
    const dest = path.join(home, "dest");
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, "package.json"), JSON.stringify({ name: "dsh-purge-ultra", version: "1.0.0" }));
    const zipPath = path.join(home, "bad.zip");
    const py = spawnSync("python3", ["-c", `
import zipfile, json
z = zipfile.ZipFile(${JSON.stringify(zipPath)}, "w")
z.writestr("dsh-purge-ultra/package.json", json.dumps({"name": "dsh-purge-ultra", "version": "9.9.9"}))
z.writestr("dsh-purge-ultra/MANIFEST.json", json.dumps({"version": "9.9.9", "files": {"package.json": "deadbeef"}}))
z.writestr("dsh-purge-ultra/extra.js", "x")
z.close()
`]);
    if (py.status !== 0) return;
    await assert.rejects(
      () => updateFromArchive(zipPath, { dests: [dest] }),
      (e) => e && e.code === "UPDATE_NOT_STARTED",
    );
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("报文 Host 头不带 userinfo；映射地址按 IPv4 /24 归段", async () => {
  const replay = await import(pathToFileURL(path.join(ROOT, "lib/redteam/report-replay.js")).href);
  const ipu = await import(pathToFileURL(path.join(ROOT, "lib/redteam/ip-utils.js")).href);
  const raw = replay.buildHttpRequest({ url: "https://user:pass@host:444/x", data: "a" });
  const host = raw.split("\r\n").find((l) => l.startsWith("Host: "));
  assert.equal(host, "Host: host:444");
  assert.equal(ipu.cidrOf("::ffff:192.168.1.1"), "192.168.1.0/24");
  assert.equal(ipu.cidrOf("::1"), "::/64");
});

test("Windows 保留设备名不能当规则/技能 id", async () => {
  const rules = await import(pathToFileURL(path.join(ROOT, "lib/rules.js")).href);
  const skills = await import(pathToFileURL(path.join(ROOT, "lib/skills.js")).href);
  for (const bad of ["con", "CON", "com1", "a."]) assert.equal(rules.validRuleId(bad), false, bad);
  for (const bad of ["con", "nul", "lpt9"]) assert.equal(skills.validSkillName(bad), false, bad);
  assert.equal(rules.validRuleId("a-b"), true);
  assert.equal(skills.validSkillName("a-b"), true);
});

test("路径围栏大小写敏感；评分键不吃 NaN 资产；报文不吃 CRLF；裸目标保留路径", async () => {
  const v = await import(pathToFileURL(path.join(ROOT, "lib/redteam/validate.js")).href);
  const sr = await import(pathToFileURL(path.join(ROOT, "lib/redteam/score-rules.js")).href);
  const rr = await import(pathToFileURL(path.join(ROOT, "lib/redteam/report-replay.js")).href);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "dsh8-fence-"));
  try {
    /* 仅在大小写敏感的盘上做物理目录断言；不敏感（Windows/部分 macOS）无法建两个
       仅大小写不同的目录，强行建会 EEXIST，这部分跳过，其余断言照常跑。 */
    if (fsIsCaseSensitive(os.tmpdir())) {
      fs.mkdirSync(path.join(base, "Pocs"));
      fs.mkdirSync(path.join(base, "pocs"));
      fs.writeFileSync(path.join(base, "pocs", "secret.txt"), "S");
      assert.throws(() => v.assertPathWithin(path.join(base, "pocs", "secret.txt"), [path.join(base, "Pocs")]), /outside allowed roots/);
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
  assert.equal(sr.scoreServiceKey({ asset_id: "web01", port: 8080 }), null);
  const raw = rr.buildHttpRequest({ url: "http://victim/", headers: ["X-A: 1\r\nX-Evil: 1"] });
  assert.equal(raw.split("\r\n").some((l) => l.trim().startsWith("X-Evil:")), false);
  const t = rr.parseTarget("10.0.0.5:8080/admin/login.php?u=1");
  assert.equal(t.path + (t.search || ""), "/admin/login.php?u=1");
});

test("poc 导入接受带 BOM 的模板与 JSON", async () => {
  const pp = await import(pathToFileURL(path.join(ROOT, "lib/redteam/poc-import.js")).href);
  assert.equal(pp.parseNucleiTemplate("\uFEFFid: x\ninfo:\n  name: X\n", "").title, "X");
  assert.equal(pp.parseJsonPocs("\uFEFF[{\"title\":\"T\"}]").length, 1);
});

test("inline 文本带 BOM 仍按 nuclei 模板导入", async () => {
  const pp = await import(pathToFileURL(path.join(ROOT, "lib/redteam/poc-import.js")).href);
  const store = { root: os.tmpdir(), pocCodeSet: () => new Set(), savePoc: () => {}, nucleiTemplatesDir: () => null };
  const r = pp.importPocs(store, { text: "\uFEFFid: t\ninfo:\n  name: T\n", dryRun: true });
  assert.equal(r.imported, 1);
});
