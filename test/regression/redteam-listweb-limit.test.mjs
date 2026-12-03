/* 回归：listWeb 的 limit 必须走 clampLimit。
   修复前 `f.limit ? slice(0, Number(f.limit)) : filtered`：
   "abc" → slice(0, NaN) 恒空、-1 少一条、0 被当成"未传"返回全量。 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rt-listweb-limit-"));
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "store-core.js")).href);

describe("listWeb limit 归一化", () => {
  test("非法/缺省回落默认 500，超大值被上限 2000 截断", () => {
    const st = new RedteamStore(path.join(tmp, "limit"));
    const id = st.openEngagement("limit", ["10.0.0.0/8"]).id;
    const ports = [];
    for (let k = 0; k < 2100; k++) ports.push({ port: 10000 + k, url: "http://10.0.2.1:" + (10000 + k) + "/" });
    st.importBundle(id, { assets: [{ ip: "10.0.2.1", ports }] });
    assert.equal(st.listWeb(id, {}).total, 2100);

    for (const bad of ["abc", -1, 0, undefined, null]) {
      assert.equal(st.listWeb(id, { limit: bad }).items.length, 500, "limit=" + JSON.stringify(bad) + " 应回落默认值");
    }
    assert.equal(st.listWeb(id, { limit: 3 }).items.length, 3);
    assert.equal(st.listWeb(id, { limit: 99999 }).items.length, 2000, "超大值应被上限截断");
    st.close();
  });
});
