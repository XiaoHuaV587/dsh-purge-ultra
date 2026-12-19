/* 回归：资产 / 端口 URL 的 scheme 校验。
   修复前 import 原样入库、listWeb 原样返回，`javascript:` 一路进前端 href
   （client.js 用 href:url 渲染），同源 XSS 可借用户会话打 /redteam/api。 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rt-url-scheme-"));
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "store-core.js")).href);

const XSS = "javascript:fetch('/redteam/api',{method:'POST',body:document.cookie})";

describe("URL scheme 校验", () => {
  test("导入时 javascript: URL 直接被拒（字段级错误）", () => {
    const st = new RedteamStore(path.join(tmp, "import"));
    const id = st.openEngagement("导入拒绝", ["10.0.0.0/8"]).id;
    assert.throws(
      () => st.importBundle(id, { assets: [{ ip: "10.0.0.5", ports: [{ port: 8080, url: XSS }] }] }),
      /端口 url 非法/,
    );
    st.close();
  });

  test("存量数据出口净化：javascript:/data:/vbscript: 置空，https 与 /path 保留", () => {
    const st = new RedteamStore(path.join(tmp, "legacy"));
    const id = st.openEngagement("存量净化", ["10.0.0.0/8"]).id;
    st.importBundle(id, {
      assets: [{ ip: "10.0.0.6", ports: [{ port: 80, url: "https://ok.example/a", title: "正常" }] }],
    });
    /* 直接写库模拟修复前的存量脏数据：出口必须净化，字段名保持不变 */
    const db = st.db(id);
    const assetId = db.prepare("SELECT id FROM asset WHERE ip = ?").get("10.0.0.6").id;
    db.prepare("UPDATE port SET url = ? WHERE asset_id = ? AND port = 80").run(XSS, assetId);
    for (const [port, bad] of [[443, "data:text/html,<script>alert(1)</script>"], [8080, "vbscript:msgbox(1)"], [8443, "/relative/path"]]) {
      db.prepare("INSERT INTO port(asset_id, proto, port, state, url) VALUES(?,?,?,?,?)")
        .run(assetId, "tcp", port, "open", bad);
    }

    const web = st.listWeb(id, {});
    const byPort = new Map(web.items.map((/** @type {{port:number|string,url?:string}} */ x) => [Number(x.port), x.url]));
    assert.equal(byPort.get(80), "");
    assert.equal(byPort.get(443), "");
    assert.equal(byPort.get(8080), "");
    assert.equal(byPort.get(8443), "/relative/path");
    assert.ok(!web.items.some((/** @type {{url?:string}} */ x) => /^javascript:/i.test(String(x.url || ""))), "listWeb 不得返回可执行 scheme");

    /* 资产详情的端口列表同样是 href 来源，一并净化 */
    const asset = st.getAsset(id, assetId);
    const urls = asset.ports.map((/** @type {{url?:string}} */ p) => p.url || "");
    assert.ok(!urls.some((/** @type {string} */ u) => /^(javascript|data|vbscript):/i.test(u)), "端口列表不得返回可执行 scheme");
    st.close();
  });

  test("合法 URL（https / 相对路径）入库不受影响", () => {
    const st = new RedteamStore(path.join(tmp, "ok"));
    const id = st.openEngagement("合法", ["10.0.0.0/8"]).id;
    st.importBundle(id, { assets: [{ ip: "10.0.0.9", ports: [{ port: 443, url: "HTTPS://Example.com/x" }, { port: 80, url: "/a/b" }] }] });
    const urls = new Set(st.listWeb(id, {}).items.map((/** @type {{url?:string}} */ x) => x.url));
    assert.ok(urls.has("HTTPS://Example.com/x"));
    assert.ok(urls.has("/a/b"));
    st.close();
  });
});
