/* P2-4 回归护栏：scoreReport 的 truncated 只按「实际候选计分命中」判断，
   自建（self_created）与停用得分点的命中不再造成误报。 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "score-trunc-"));
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "store-core.js")).href);

describe("scoreReport 截断口径", () => {
  test("自建命中不导致 truncated 误报，页脚仍统计自建数", () => {
    const st = new RedteamStore(path.join(tmp, "self"));
    const id = st.openEngagement("自建为主", ["10.0.0.0/8"]).id;
    const code = st.listScorePoints(id).items[0].code;
    for (let k = 0; k < 400; k++) st.addScoreHit(id, { code, evidence: "正常 " + k, target: "10.0.0.1" });
    for (let k = 0; k < 100; k++) {
      st.addScoreHit(id, { code, evidence: "自建 " + k, target: "10.0.0.1", self_created: true });
    }
    const rep = st.scoreReport(id, { limit: 500 });
    assert.equal(rep.truncated, false);
    assert.equal(rep.totalHits, 400);
    assert.equal(rep.summary.selfCreatedExcluded, 100);
    st.close();
  });

  test("停用得分点的命中不占候选，页脚仍统计停用数", () => {
    const st = new RedteamStore(path.join(tmp, "disabled"));
    const id = st.openEngagement("含停用", ["10.0.0.0/8"]).id;
    const points = st.listScorePoints(id).items;
    st.saveScorePoint(id, { id: points[1].id, enabled: false });
    for (let k = 0; k < 400; k++) {
      st.addScoreHit(id, { code: points[0].code, evidence: "启用 " + k, target: "10.0.0.1" });
    }
    for (let k = 0; k < 100; k++) {
      st.addScoreHit(id, { code: points[1].code, evidence: "停用 " + k, target: "10.0.0.2" });
    }
    const rep = st.scoreReport(id, { limit: 500 });
    assert.equal(rep.truncated, false);
    assert.equal(rep.totalHits, 400);
    assert.equal(rep.summary.disabledExcluded, 100);
    st.close();
  });

  test("候选计分命中真实超量时仍正确标记 truncated", () => {
    const st = new RedteamStore(path.join(tmp, "real"));
    const id = st.openEngagement("真截断", ["10.0.0.0/8"]).id;
    const points = st.listScorePoints(id).items;
    for (let k = 0; k < 505; k++) {
      const p = points[k % points.length];
      st.addScoreHit(id, { code: p.code, evidence: "命中 " + k + " 目标" + (k % 50), target: "10.0.0." + (k % 50) });
    }
    const rep = st.scoreReport(id, { limit: 500 });
    assert.equal(rep.truncated, true);
    assert.equal(rep.totalHits, 505);
    st.close();
  });
});
