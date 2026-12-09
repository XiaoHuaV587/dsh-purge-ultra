import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RedteamStore, migrateCredentialSecrets } from "../../lib/redteam/store-core.js";
import { encryptSecret, decryptSecret } from "../../lib/redteam/cred-crypto.js";

/* P0-B 回归：凭据落库必须是密文，读取必须透明还原明文。
   这组用例直接读 .db 文件字节——只看 API 返回是发现不了明文的。 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cred-enc-"));
process.env.DSH_HOME = tmp;
process.env.PURGE_CRED_KEY_FILE = path.join(tmp, "purge-ultra", "credential.key");
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const run = (root) => new RedteamStore(path.join(tmp, root));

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
    assert.ok(String(rows[0].secret_enc || "").startsWith("v1:"), "密文列应有 v1: 前缀");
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
    assert.ok(once.startsWith("v1:"));
    assert.equal(decryptSecret(once), "abc-123");
    assert.equal(encryptSecret(once), once, "已是密文不能再套一层");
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
