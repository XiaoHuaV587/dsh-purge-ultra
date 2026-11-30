import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RedteamStore, dispatch } from "../../lib/redteam/store-core.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "store-boundary-"));
after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* ignore */ }
});

const OUTSIDE = process.platform === "win32"
  ? path.join(process.env.SystemRoot || "C:\\Windows", "win.ini")
  : "/etc/passwd";

describe("store 输入边界", () => {
  test("空/空白标题漏洞被拒，正常漏洞可写", () => {
    const st = new RedteamStore(path.join(tmp, "vuln"));
    const eng = st.openEngagement("边界", ["10.0.0.0/8"]).id;
    const d = (r) => dispatch(st, { engagement: eng, ...r });
    assert.equal(d({ op: "addVuln", vuln: {} }).ok, false);
    assert.equal(d({ op: "addVuln", vuln: { title: "   " } }).ok, false);
    assert.equal(d({ op: "addVuln", vuln: { title: "弱口令", severity: "high" } }).ok, true);
    st.close();
  });

  test("外部路径默认拒，显式 allowOutside 才放行", () => {
    const st = new RedteamStore(path.join(tmp, "poc"));
    const eng = st.openEngagement("范围", ["10.0.0.0/8"]).id;
    const d = (r) => dispatch(st, { engagement: eng, ...r });
    assert.equal(d({ op: "pocImport", file: OUTSIDE, dryRun: true }).ok, false);
    assert.equal(
      d({ op: "pocImport", file: OUTSIDE, dryRun: true, allowOutside: true }).ok,
      true,
    );
    st.close();
  });

  test("dirOf 拒绝路径穿越", () => {
    const st = new RedteamStore(path.join(tmp, "dir"));
    assert.throws(() => st.dirOf("../../etc"));
    st.close();
  });

  test("scope 不传沿用旧值，显式传空可清空", () => {
    const st = new RedteamStore(path.join(tmp, "scope"));
    st.openEngagement("范围用例", ["10.0.0.0/8"]);
    assert.deepEqual(st.openEngagement("范围用例").scope, ["10.0.0.0/8"]);
    assert.deepEqual(st.openEngagement("范围用例", []).scope, []);
    assert.deepEqual(st.openEngagement("范围用例").scope, []);
    st.close();
  });
});
