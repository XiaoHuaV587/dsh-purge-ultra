import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { RedteamStore, migrateCredentialSecrets } from "../../lib/redteam/store-core.js";
import { encryptSecret, decryptSecret, isEncrypted, loadKey, resetKeyCache, hardenKeyFile } from "../../lib/redteam/cred-crypto.js";

/* P0-B 回归：凭据落库必须是密文，读取必须透明还原明文。
   这组用例直接读 .db 文件字节——只看 API 返回是发现不了明文的。 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cred-enc-"));
process.env.DSH_HOME = tmp;
process.env.PURGE_CRED_KEY_FILE = path.join(tmp, "purge-ultra", "credential.key");
const stores = new Set();
after(() => {
  /* 即使某条断言提前失败，也先关闭所有 SQLite 句柄再清理临时目录。 */
  for (const store of stores) {
    try { store.close(); } catch { /* 保留测试原始失败 */ }
  }
  stores.clear();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** @param {string} root */
const run = (root) => {
  const store = new RedteamStore(path.join(tmp, root));
  stores.add(store);
  return store;
};

describe("凭据静态加密（P0-B）", () => {
  test("写入后库文件里不含明文，API 仍返回明文", () => {
    const st = run("t1");
    const id = st.openEngagement("t1", ["10.0.0.0/8"]).id;
    const secret = "P@ssw0rd-UNIQUE-9911";
    st.addCredential(id, { host: "10.1.2.3", username: "admin", secret_value: secret });
    const dbPath = st.dbPathOf(id);
    st.close();

    const bytes = fs.readFileSync(dbPath).toString("latin1");
    assert.equal(bytes.includes(secret), false, "数据库文件里不能出现明文口令");

    const st2 = run("t1");
    const rows = st2.listCredentials(id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].secret_value, secret, "面板/报告读到的仍是明文");
    assert.match(String(rows[0].secret_enc || ""), /^(v1:|pucred1:)/, "密文列应有旧或新密文标识");
    st2.close();
  });

  test("老库明文自动迁移：先备份、再加密、明文列清空", () => {
    const st = run("legacy");
    const id = st.openEngagement("legacy", ["10.0.0.0/8"]).id;
    const db = st.db(id);
    const secret = "LegacyPlain-5522";
    db.prepare("INSERT INTO credential(host, username, secret_type, secret_value) VALUES(?,?,?,?)")
      .run("10.9.9.9", "root", "password", secret);
    st.close();

    const dbPath = path.join(tmp, "legacy", "engagements", "legacy", "assets.db");
    /* 关闭后重开：db() 会跑迁移 */
    const st2 = run("legacy");
    const rows = st2.listCredentials(id);
    assert.equal(rows[0].secret_value, secret, "迁移后读取仍是明文");
    const raw = fs.readFileSync(dbPath).toString("latin1");
    assert.equal(raw.includes(secret), false, "迁移后库里不能再有明文");
    assert.ok(fs.existsSync(dbPath + ".pre-enc.bak"), "迁移前必须留整库备份");
    st2.close();
  });

  test("密文损坏时明确标记不可读，不返回乱码", () => {
    const st = run("broken");
    const id = st.openEngagement("broken", ["10.0.0.0/8"]).id;
    st.addCredential(id, { host: "10.7.7.7", username: "u", secret_value: "real-secret" });
    const db = st.db(id);
    db.prepare("UPDATE credential SET secret_enc = ?").run("v1:AAAA:BBBB:CCCC");
    const rows = st.listCredentials(id);
    assert.equal(rows[0].secret_value, "");
    assert.match(String(rows[0].secret_error || ""), /解密失败/);
    st.close();
  });

  test("withValue 过滤在密文存储下仍然有效", () => {
    const st = run("filter");
    const id = st.openEngagement("filter", ["10.0.0.0/8"]).id;
    st.addCredential(id, { host: "10.2.2.2", username: "a", secret_value: "with-pass" });
    st.addCredential(id, { host: "10.2.2.2", username: "b", secret_value: "" });
    const only = st.listCredentials(id, { withValue: true });
    assert.equal(only.length, 1);
    assert.equal(only[0].username, "a");
    st.close();
  });

  test("加密/解密往返稳定，空值与重复加密不破坏格式", () => {
    assert.equal(encryptSecret(""), null);
    const once = encryptSecret("abc-123");
    assert.ok(/** @type {string} */ (once).startsWith("pucred1:"));
    assert.equal(decryptSecret(once), "abc-123");
    assert.equal(encryptSecret(once), once, "已是密文不能再套一层");
  });

  test("v1: 开头明文不再被误判；旧 v1 密文仍可读", () => {
    const plain = "v1:plain-password";
    assert.equal(isEncrypted(plain), false);
    const enc = encryptSecret(plain);
    assert.ok(/** @type {string} */ (enc).startsWith("pucred1:"));
    assert.equal(decryptSecret(enc), plain);

    const key = loadKey();
    const legacy = "legacy-old-cipher";
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const ct = Buffer.concat([cipher.update(legacy, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    const oldBlob = "v1:" + [iv, tag, ct].map((b) => b.toString("base64")).join(":");
    assert.equal(isEncrypted(oldBlob), true);
    assert.equal(decryptSecret(oldBlob), legacy);
    assert.equal(encryptSecret(oldBlob), oldBlob, "旧密文不能再套一层");
  });

  test("迁移函数是幂等的，重复调用不再改动数据", () => {
    const st = run("idem");
    const id = st.openEngagement("idem", ["10.0.0.0/8"]).id;
    const db = st.db(id);
    const dbPath = st.dbPathOf(id);
    db.prepare("INSERT INTO credential(host, username, secret_type, secret_value) VALUES(?,?,?,?)")
      .run("10.3.3.3", "x", "password", "idem-secret");
    const first = migrateCredentialSecrets(db, dbPath);
    assert.equal(first.migrated, 1);
    const second = migrateCredentialSecrets(db, dbPath);
    assert.equal(second.migrated, 0, "第二次不应再有明文可迁移");
    st.close();
  });
});

describe("R9-2：迁移失败必须自报状态，不许冒充成功", () => {
  test("密钥不可用：返回 failed+原因，明文保持原样，原因里不含口令值", () => {
    const st = run("mfail");
    const id = st.openEngagement("mfail", ["10.0.0.0/8"]).id;
    const db = st.db(id);
    const dbPath = st.dbPathOf(id);
    const secret = "MustNotLeak-7731";
    db.prepare("INSERT INTO credential(host, username, secret_type, secret_value) VALUES(?,?,?,?)")
      .run("10.4.4.4", "u1", "password", secret);
    st.close();

    const keyDir = path.join(tmp, "key-is-a-dir");
    fs.mkdirSync(keyDir, { recursive: true });
    const savedKey = process.env.PURGE_CRED_KEY_FILE;
    process.env.PURGE_CRED_KEY_FILE = keyDir; /* 读密钥 = 读目录 → EISDIR */
    resetKeyCache();
    try {
      const st2 = run("mfail");
      const db2 = st2.db(id);
      const res = migrateCredentialSecrets(db2, dbPath);
      assert.equal(res.failed, true, "密钥不可用必须报 failed");
      assert.ok(res.reason && res.reason.length > 0, "必须带具体原因");
      assert.equal(String(res.reason).includes(secret), false, "原因里不能出现口令值");
      assert.equal(res.migrated, 0, "没有可靠备份/密钥时不许做破坏性迁移");
      const row = /** @type {{secret_value:string|null, secret_enc:string|null}} */ (db2.prepare("SELECT secret_value, secret_enc FROM credential WHERE host='10.4.4.4'").get());
      assert.equal(row.secret_value, secret, "迁移失败时明文保持原样，不能丢数据");
      assert.equal(row.secret_enc, null);
      st2.close();
    } finally {
      if (savedKey === undefined) delete process.env.PURGE_CRED_KEY_FILE;
      else process.env.PURGE_CRED_KEY_FILE = savedKey;
      resetKeyCache();
    }
  });

  test("VACUUM 失败必须区分逻辑迁移成功与旧明文物理清理未完成", () => {
    const st = run("vacuum-fail");
    const id = st.openEngagement("vacuum-fail", ["10.0.0.0/8"]).id;
    const db = st.db(id);
    const dbPath = st.dbPathOf(id);
    db.prepare("INSERT INTO credential(host, username, secret_type, secret_value) VALUES(?,?,?,?)")
      .run("10.6.6.6", "u", "password", "VacuumFailure-8821");
    const wrapped = {
      prepare(/** @type {string} */ sql) { return db.prepare(sql) },
      exec(/** @type {string} */ sql) { if (/^\s*VACUUM\s*$/i.test(sql)) throw new Error("forced vacuum failure"); return db.exec(sql) },
    };
    const res = migrateCredentialSecrets(/** @type {Parameters<typeof migrateCredentialSecrets>[0]} */ (wrapped), dbPath);
    assert.equal(res.migrated, 1);
    assert.equal(res.logicalComplete, true);
    assert.equal(res.cleanup.vacuum, false);
    assert.equal(res.residualCleanupComplete, false);
    assert.equal(res.failed, true);
    assert.match(res.reason, /VACUUM 清理失败/);
    assert.ok(fs.existsSync(dbPath + ".pre-enc.bak"), "迁移前备份必须保留");
    st.close();
  });

  test("WAL checkpoint 失败必须反馈，不能报物理清理完成", () => {
    const st = run("wal-fail");
    const id = st.openEngagement("wal-fail", ["10.0.0.0/8"]).id;
    const db = st.db(id);
    const dbPath = st.dbPathOf(id);
    db.prepare("INSERT INTO credential(host, username, secret_type, secret_value) VALUES(?,?,?,?)")
      .run("10.7.7.7", "u", "password", "WalFailure-9922");
    let checkpointCalls = 0;
    const wrapped = {
      prepare(/** @type {string} */ sql) {
        if (/PRAGMA\s+wal_checkpoint\(TRUNCATE\)/i.test(sql)) {
          checkpointCalls += 1;
          if (checkpointCalls > 1) return { all() { throw new Error("forced checkpoint failure") } };
        }
        return db.prepare(sql);
      },
      exec(/** @type {string} */ sql) { return db.exec(sql) },
    };
    const res = migrateCredentialSecrets(/** @type {Parameters<typeof migrateCredentialSecrets>[0]} */ (wrapped), dbPath);
    assert.equal(res.migrated, 1);
    assert.equal(res.logicalComplete, true);
    assert.equal(res.cleanup.vacuum, true);
    assert.equal(res.cleanup.walCheckpoint, false);
    assert.equal(res.residualCleanupComplete, false);
    assert.equal(res.failed, true);
    assert.match(res.reason, /WAL checkpoint 清理失败/);
    assert.ok(fs.existsSync(dbPath + ".pre-enc.bak"), "迁移前备份必须保留");
    st.close();
  });

  test("WAL checkpoint 未返回状态行时必须中止备份且保留明文", () => {
    const st = run("wal-no-row");
    const id = st.openEngagement("wal-no-row", ["10.0.0.0/8"]).id;
    const db = st.db(id);
    const dbPath = st.dbPathOf(id);
    db.prepare("INSERT INTO credential(host, username, secret_type, secret_value) VALUES(?,?,?,?)")
      .run("10.8.8.8", "u", "password", "NoCheckpointRow-1133");
    const wrapped = {
      prepare(/** @type {string} */ sql) {
        if (/PRAGMA\s+wal_checkpoint\(TRUNCATE\)/i.test(sql)) return { all() { return []; } };
        return db.prepare(sql);
      },
    };
    const res = migrateCredentialSecrets(/** @type {Parameters<typeof migrateCredentialSecrets>[0]} */ (wrapped), dbPath);
    assert.equal(res.failed, true);
    assert.equal(res.migrated, 0);
    assert.match(res.reason, /未返回状态行/);
    assert.equal(fs.existsSync(dbPath + ".pre-enc.bak"), false, "checkpoint 未确认前不能创建备份");
    const row = /** @type {{secret_value:string|null, secret_enc:string|null}} */ (db.prepare("SELECT secret_value, secret_enc FROM credential WHERE host='10.8.8.8'").get());
    assert.equal(row.secret_value, "NoCheckpointRow-1133");
    assert.equal(row.secret_enc, null);
  });

  test("状态能被界面读到：migration.failed 与行级 secret_plain", () => {
    const st = run("mview");
    const id = st.openEngagement("mview", ["10.0.0.0/8"]).id;
    const db = st.db(id);
    db.prepare("INSERT INTO credential(host, username, secret_type, secret_value) VALUES(?,?,?,?)")
      .run("10.5.5.5", "u2", "password", "ViewMe-1122");
    st.close();

    const keyDir = path.join(tmp, "key-is-a-dir2");
    fs.mkdirSync(keyDir, { recursive: true });
    const savedKey = process.env.PURGE_CRED_KEY_FILE;
    process.env.PURGE_CRED_KEY_FILE = keyDir;
    resetKeyCache();
    try {
      const st2 = run("mview");
      const rows = st2.listCredentials(id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].secret_plain, true, "明文行必须被打标，界面才能标成「未加密」");
      const mig = st2.credentialMigrationOf(id);
      assert.equal(mig.failed, true);
      assert.ok(String(mig.reason || "").length > 0);
      st2.close();
    } finally {
      if (savedKey === undefined) delete process.env.PURGE_CRED_KEY_FILE;
      else process.env.PURGE_CRED_KEY_FILE = savedKey;
      resetKeyCache();
    }
  });

  test("Windows 上密钥文件的 ACL 不能留下继承来的宽泛 ACE", (t) => {
    if (process.platform !== "win32") {
      t.skip("非 Windows：POSIX 下 0600 本身有效，这条不适用");
      return;
    }
    const fp = path.join(tmp, "acl-key", "credential.key");
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, "0".repeat(64) + "\n");
    /* 人为加入显式 Everyone ACE，确认实现不是只移除继承权限。 */
    execFileSync("icacls", [fp, "/grant", "*S-1-1-0:(R)"], { stdio: "ignore", windowsHide: true });
    const r = hardenKeyFile(fp);
    assert.equal(r.ok, true, "原生 ACL 收紧失败：" + (r.reason || ""));
    assert.equal(r.verified, true, "必须完成 ACL 回读验证");
    const who = execFileSync("whoami", ["/user", "/fo", "csv"], { encoding: "utf8", windowsHide: true });
    const currentSid = /S-1-5-[0-9-]+/.exec(who)?.[0];
    assert.ok(currentSid, "必须能取得当前 Windows 用户 SID");
    assert.equal(r.owner, currentSid, "密钥文件所有者必须是当前账户");
    assert.deepEqual(r.principals.slice().sort(), [currentSid, "S-1-5-18", "S-1-5-32-544"].sort(), "只允许当前用户、SYSTEM、Administrators");
    assert.equal(r.principals.length, 3, "DACL 必须恰好包含三个允许主体");
  });

  test("POSIX 已有密钥权限放宽后会被复查并纠正为 600", (t) => {
    if (process.platform === "win32") {
      t.skip("Windows 使用 ACL，这条 POSIX 权限用例不适用");
      return;
    }
    const fp = process.env.PURGE_CRED_KEY_FILE;
    fs.chmodSync(/** @type {string} */ (fp), 0o644);
    resetKeyCache();
    loadKey();
    assert.equal(fs.statSync(/** @type {string} */ (fp)).mode & 0o777, 0o600, "已有密钥权限必须被收紧到 600");
  });

  test("损坏密钥 fail-closed，不静默生成替代密钥", () => {
    const fp = process.env.PURGE_CRED_KEY_FILE;
    fs.writeFileSync(/** @type {string} */ (fp), "not-a-64-hex-key");
    resetKeyCache();
    assert.throws(() => loadKey(), /密钥不可用|格式不正确/);
    resetKeyCache();
  });

  test("F01：密钥完整写入后才发布最终文件；陈旧临时文件清理，损坏最终密钥不被覆盖", () => {
    const fp = process.env.PURGE_CRED_KEY_FILE;
    const dir = path.dirname(/** @type {string} */ (fp));
    fs.rmSync(/** @type {string} */ (fp), { force: true });
    fs.mkdirSync(dir, { recursive: true });

    const stale = path.join(dir, ".credential.key.tmp-stale");
    fs.writeFileSync(stale, "stale");
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(stale, old, old);

    resetKeyCache();
    const key = loadKey();
    assert.ok(Buffer.isBuffer(key) && key.length === 32);
    assert.equal((/** @type {string} */ (fs.readFileSync(/** @type {string} */ (fp), "utf8"))).trim().length, 64);
    assert.ok(!fs.existsSync(stale));
    assert.equal(fs.readdirSync(dir).some((name) => name.startsWith(".credential.key.tmp-")), false);

    const garbage = "not-a-64-hex-key";
    fs.writeFileSync(/** @type {string} */ (fp), garbage);
    resetKeyCache();
    assert.throws(() => loadKey(), /格式不正确|密钥不可用/);
    assert.equal(fs.readFileSync(/** @type {string} */ (fp), "utf8"), garbage, "损坏最终密钥不能被静默替换成新密钥");

    /* 恢复有效密钥，避免影响后续同进程用例。 */
    fs.rmSync(/** @type {string} */ (fp), { force: true });
    resetKeyCache();
    loadKey();
  });

  test("F02：密钥缓存命中时仍复查并纠正 POSIX 权限", (t) => {
    if (process.platform === "win32") {
      t.skip("Windows 使用 ACL，POSIX 权限复查用例不适用");
      return;
    }
    const fp = process.env.PURGE_CRED_KEY_FILE;
    resetKeyCache();
    loadKey();
    fs.chmodSync(/** @type {string} */ (fp), 0o644);
    loadKey(); /* 命中进程缓存，不应绕过权限复查。 */
    assert.equal(fs.statSync(/** @type {string} */ (fp)).mode & 0o777, 0o600);
  });

  test("F03：新密文 envelope 严格校验字段类型、Base64 规范和 AES-GCM 长度", () => {
    const good = encryptSecret("strict-check");
    const env = JSON.parse(/** @type {string} */ (good).slice("pucred1:".length));
    /** @param {Record<string, unknown>} patch */
    const make = (patch) => {
      const next = { ...env };
      Object.assign(next, patch);
      return "pucred1:" + JSON.stringify(next);
    };

    assert.equal(isEncrypted(good), true);
    const badEnvelopes = [
      make({ iv: 123 }),
      make({ tag: null }),
      make({ ct: "" }),
      make({ iv: Buffer.alloc(16).toString("base64") }),
      make({ tag: Buffer.alloc(12).toString("base64") }),
      make({ iv: "@@@" }),
      make({ v: 2 }),
      "pucred1:[1,2,3]",
      "pucred1:null",
    ];
    for (const bad of badEnvelopes) {
      assert.equal(isEncrypted(bad), false, `畸形 envelope 不应被识别为密文：${bad}`);
    }
    assert.equal(decryptSecret(make({ tag: Buffer.alloc(16).toString("base64") })), null);
  });
});
