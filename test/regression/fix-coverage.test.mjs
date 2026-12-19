/* 1.3.0 修复项的回归护栏：这些点以前没有测试，改回去不会被任何检查发现。 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fix-coverage-"));
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ } });

/** @param {string[]} args @param {string} home */
function runInstaller(args, home) {
  const env = { ...process.env, DSH_HOME: home };
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, "install.mjs"), ...args], {
      cwd: ROOT, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60000,
    });
    return { code: 0, out };
  } catch (e) {
    const failure = /** @type {{status?:number,stdout?:unknown,stderr?:unknown}} */ (e);
    return { code: failure.status ?? 1, out: String(failure.stdout || "") + String(failure.stderr || "") };
  }
}

/** @param {string} name @returns {string} */
function fakeHome(name) {
  const home = path.join(tmp, name);
  fs.mkdirSync(path.join(home, "profiles", "web"), { recursive: true });
  fs.writeFileSync(path.join(home, "profiles", "web", "package.json"),
    JSON.stringify({ name: "dsh-profile-web", private: true, dsh: { profile: { bundles: ["@deepseek-ai/dsh-base"] } } }), "utf8");
  return home;
}

describe("安装器参数安全", () => {
  test("--help 打印帮助且不安装", () => {
    const home = fakeHome("help");
    const r = runInstaller(["--help"], home);
    assert.equal(r.code, 0);
    assert.match(r.out, /用法/);
    assert.equal(fs.existsSync(path.join(home, "plugins", "dsh-purge-ultra")), false);
  });

  test("未知参数 exit 2，且不写任何东西", () => {
    const home = fakeHome("unknown");
    const r = runInstaller(["--pruge", "--profile", "web"], home);
    assert.equal(r.code, 2);
    assert.equal(fs.existsSync(path.join(home, "plugins", "dsh-purge-ultra")), false);
  });

  test("--profile= 空值报错，不静默回退自动探测", () => {
    const home = fakeHome("emptyprofile");
    const r = runInstaller(["--profile=", "--dry-run"], home);
    assert.notEqual(r.code, 0);
  });
});

describe("--purge 保留宿主回滚源", () => {
  test("状态目录里 backups/ 与 backup-index.json 不被删，配置类被清", () => {
    const home = fakeHome("purge");
    const dest = path.join(home, "plugins", "dsh-purge-ultra");
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, "package.json"), JSON.stringify({ name: "dsh-purge-ultra", version: "1.3.0" }), "utf8");
    const state = path.join(home, "purge-ultra");
    fs.mkdirSync(path.join(state, "backups", "0.2.2"), { recursive: true });
    fs.writeFileSync(path.join(state, "backups", "0.2.2", "x.bak"), "orig", "utf8");
    fs.writeFileSync(path.join(state, "backup-index.json"), "{}", "utf8");
    fs.writeFileSync(path.join(state, "applied.json"), "{}", "utf8");

    const r = runInstaller(["--remove", "--purge", "--profile", "web"], home);
    assert.equal(r.code, 0, r.out);
    assert.equal(fs.existsSync(path.join(state, "backups", "0.2.2", "x.bak")), true, "回滚源必须保留");
    assert.equal(fs.existsSync(path.join(state, "backup-index.json")), true);
    assert.equal(fs.existsSync(path.join(state, "applied.json")), false, "配置类应被清掉");
  });

  test("--purge-backups 才连回滚源一起删", () => {
    const home = fakeHome("purge2");
    const dest = path.join(home, "plugins", "dsh-purge-ultra");
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, "package.json"), JSON.stringify({ name: "dsh-purge-ultra", version: "1.3.0" }), "utf8");
    const state = path.join(home, "purge-ultra");
    fs.mkdirSync(path.join(state, "backups"), { recursive: true });
    fs.writeFileSync(path.join(state, "backups", "x.bak"), "orig", "utf8");
    const r = runInstaller(["--remove", "--purge", "--purge-backups", "--profile", "web"], home);
    assert.equal(r.code, 0, r.out);
    assert.equal(fs.existsSync(path.join(state, "backups")), false);
  });
});

describe("配置与存储修复项", () => {
  test("只保存排除列表不会把 layers 重置成全 true", async () => {
    const ic = await import("../../lib/inject-config.js");
    const home = path.join(tmp, "ic-home");
    fs.mkdirSync(home, { recursive: true });
    ic.saveInjectConfig(home, { layers: { main: false, tool: true, constraint: false } });
    ic.saveInjectConfig(home, { excludePresets: ["a"] });
    assert.deepEqual(ic.loadInjectConfig(home).layers, { main: false, tool: true, constraint: false });
  });

  test("重复登记漏洞不把 critical 降成 info", async () => {
    const { RedteamStore } = await import("../../lib/redteam/store-core.js");
    const st = new RedteamStore(path.join(tmp, "sev"));
    const id = st.openEngagement("严重级", ["10.0.0.0/8"]).id;
    st.addVuln(id, { title: "SQLi", severity: "critical", cve: "CVE-2024-9" });
    st.addVuln(id, { title: "SQLi", cve: "CVE-2024-9", evidence: "补证据" });
    assert.equal(st.listVulns(id, {}).items[0].severity, "critical");
    st.close();
  });

  test("同名证据截图：库内元数据与磁盘字节一致", async () => {
    const { RedteamStore } = await import("../../lib/redteam/store-core.js");
    const st = new RedteamStore(path.join(tmp, "shots"));
    const id = st.openEngagement("截图", ["10.0.0.0/8"]).id;
    const a = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]);
    const b = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9]);
    st.addShot(id, { data_base64: a.toString("base64"), file: "s.png", label: "A" });
    const rec = st.addShot(id, { data_base64: b.toString("base64"), file: "s.png", label: "B" });
    const disk = fs.statSync(path.join(st.shotsDirOf(id), rec.file)).size;
    assert.equal(disk, b.length);
    assert.equal(st.listShots(id, {}).items[0].bytes, b.length);
    st.close();
  });

  test("导入来源拒绝工作区内指向外部的软链", async () => {
    const { RedteamStore } = await import("../../lib/redteam/store-core.js");
    const root = path.join(tmp, "imp");
    const st = new RedteamStore(root);
    const id = st.openEngagement("导入", ["10.0.0.0/8"]).id;
    fs.mkdirSync(root, { recursive: true });
    const link = path.join(root, "sneak.txt");
    try { fs.symlinkSync("/etc/hostname", link); } catch { return; /* 平台不支持软链就跳过 */ }
    assert.throws(() => st.addAttackFile(id, { target: "10.0.0.1", name: "s.sh", path: link, evidence: "x" }));
    st.close();
  });

  test("宿主版本比较按预发布号分段", async () => {
    const core = await import("../../lib/core.js");
    assert.equal(core.compareHostVersion("0.2.2-rc.9", "0.2.2-rc.10"), -1);
    assert.equal(core.compareHostVersion("0.2.2-rc.5", "0.2.2"), -1);
    assert.equal(core.compareHostVersion("", "0.2.2"), null);
  });
});
