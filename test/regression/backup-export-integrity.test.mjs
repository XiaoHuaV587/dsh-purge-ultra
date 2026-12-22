import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const sandbox = fs.mkdtempSync(path.join(ROOT, ".backup-export-test-"));
const home = path.join(sandbox, "home");
process.env.DSH_HOME = home;
const core = await import("../../lib/core.js");
const indexPath = core.hostBackupIndexFile();

after(() => {
  try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* best effort */ }
});

/** @param {string} name @param {string} [content] */
function seedHost(name, content = "original host bytes\n") {
  const aiBase = path.join(sandbox, name, "resources", "app", "dsh", "node_modules", "@deepseek-ai");
  fs.mkdirSync(aiBase, { recursive: true });
  const target = path.join(aiBase, "dsh-base", "lib", "index.js");
  const bak = `${target}.dshpurge.bak`;
  fs.mkdirSync(path.dirname(bak), { recursive: true });
  fs.writeFileSync(bak, content);
  const hostKey = path.resolve(aiBase).replace(/\\/g, "/").toLowerCase();
  fs.mkdirSync(path.dirname(indexPath), { recursive: true });
  fs.writeFileSync(indexPath, JSON.stringify({
    version: 1,
    hosts: {
      [hostKey]: {
        updatedAt: new Date().toISOString(),
        hostVersion: "0.2.2",
        entries: { [target]: { bak, at: new Date().toISOString() } },
      },
    },
  }, null, 2) + "\n");
  return { aiBase, target, bak, content, hostKey };
}

test("集中备份导出先提交索引，再删除原 .bak", async () => {
  const fixture = seedHost("commit");
  const result = await core.exportHostBackups(fixture.aiBase, { tag: "test-commit" });

  assert.equal(result.ok, true);
  assert.equal(result.indexWritten, true);
  assert.equal(result.moved, 1);
  assert.equal(fs.existsSync(fixture.bak), false);
  const indexed = core.readHostBackupIndex(fixture.aiBase).entries[fixture.target];
  assert.ok(indexed?.bak);
  assert.notEqual(indexed.bak, fixture.bak);
  assert.equal(fs.readFileSync(indexed.bak, "utf8"), fixture.content);
});

test("同版本不同宿主导出同相对路径时各自保留独立备份", async () => {
  const contentA = "host A backup bytes\n";
  const contentB = "host B backup bytes\n";
  const hostA = seedHost("collision-a", contentA);
  const hostsAfterA = JSON.parse(fs.readFileSync(indexPath, "utf8")).hosts;
  const hostARecord = hostsAfterA[hostA.hostKey];
  const hostB = seedHost("collision-b", contentB);
  const hosts = JSON.parse(fs.readFileSync(indexPath, "utf8")).hosts;
  hosts[hostA.hostKey] = hostARecord;
  fs.writeFileSync(indexPath, JSON.stringify({ version: 1, hosts }, null, 2) + "\n");

  const resultA = await core.exportHostBackups(hostA.aiBase, { tag: "same-version" });
  const resultB = await core.exportHostBackups(hostB.aiBase, { tag: "same-version" });
  assert.equal(resultA.ok, true);
  assert.equal(resultB.ok, true);
  assert.equal(fs.existsSync(hostA.bak), false);
  assert.equal(fs.existsSync(hostB.bak), false);

  const backupA = core.readHostBackupIndex(hostA.aiBase).entries[hostA.target].bak;
  const backupB = core.readHostBackupIndex(hostB.aiBase).entries[hostB.target].bak;
  assert.notEqual(backupA, backupB);
  assert.equal(fs.readFileSync(/** @type {string} */ (backupA), "utf8"), contentA);
  assert.equal(fs.readFileSync(/** @type {string} */ (backupB), "utf8"), contentB);
});

test("集中备份索引提交失败时保留原备份并清理未登记副本", async () => {
  const fixture = seedHost("index-failure");
  const originalRename = /** @type {(...args: unknown[])=>void} */ (fs.renameSync);
  fs.renameSync = /** @type {typeof fs.renameSync} */ (function (from, to, ...args) {
    if (path.resolve(String(to)) === path.resolve(indexPath)) {
      const err = /** @type {NodeJS.ErrnoException} */ (new Error("injected backup-index rename failure"));
      err.code = "EIO";
      throw err;
    }
    return originalRename.call(this, from, to, ...args);
  });

  let result;
  try {
    result = await core.exportHostBackups(fixture.aiBase, { tag: "test-index-failure" });
  } finally {
    fs.renameSync = originalRename;
  }

  assert.equal(result.ok, false);
  assert.equal(result.indexWritten, false);
  assert.equal(result.moved, 0);
  assert.ok(result.errors.length > 0);
  assert.equal(fs.readFileSync(fixture.bak, "utf8"), fixture.content);
  assert.equal(core.readHostBackupIndex(fixture.aiBase).entries[fixture.target].bak, fixture.bak);
  const destRoot = path.join(core.stateDir(home), "backups", "test-index-failure");
  assert.deepEqual(fs.readdirSync(destRoot), []);
});
