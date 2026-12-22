/* 回归：scoreReport / scoreChain 的 LIMIT 与 truncated 必须用同一个行集。
   修复前计数排除了自建/停用命中，取行却没有 → 自建命中先占满 LIMIT，
   真实命中被整批丢弃，truncated 还报 false。 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rt-trunc-"));
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "store-core.js")).href);

/** @param {string} dir */
function seed(dir) {
  const st = new RedteamStore(dir);
  const id = st.openEngagement("截断口径", ["10.0.0.0/8"]).id;
  const points = st.listScorePoints(id).items;
  /* 选一个不按服务去重的点，5 条真实命中才能各自计分 */
  const real = points.find((/** @type {{dedup_scope:string,enabled:boolean,code:string}} */ p) => p.dedup_scope === "none" && p.enabled) || points[0];
  const self = st.saveScorePoint(id, { name: "自建点", points: 25 });
  for (let k = 0; k < 5; k++) {
    st.addScoreHit(id, { point_id: self.id, evidence: "自建 " + k, target: "10.0.0." + (10 + k), self_created: true });
  }
  for (let k = 0; k < 5; k++) {
    st.addScoreHit(id, { code: real.code, points: 200, evidence: "真实 " + k, target: "10.1.0." + (10 + k) });
  }
  return { st, id };
}

describe("scoreReport 截断与实际丢弃一致", () => {
  test("自建命中不占真实命中的 LIMIT 名额", () => {
    const { st, id } = seed(path.join(tmp, "report"));
    const rep5 = st.scoreReport(id, { limit: 5 });
    assert.equal(rep5.totalHits, 5, "候选总数只数真实命中");
    assert.equal(rep5.summary.includedHits, 5);
    assert.equal(rep5.items.length, 5);
    assert.equal(rep5.truncated, false);
    assert.equal(rep5.summary.selfCreatedExcluded, 5, "页脚仍要如实报被排除的自建条数");

    const rep3 = st.scoreReport(id, { limit: 3 });
    assert.equal(rep3.summary.includedHits, 3);
    assert.equal(rep3.items.length, 3);
    assert.equal(rep3.truncated, true, "候选 5 条只取了 3 条，必须报截断");
    assert.equal(rep3.summary.rawHits, 3, "rawHits 保留 SQL 实际取回行数");
    st.close();
  });

  test("scoreChain 与报告同一行集，且给出 truncated", () => {
    const { st, id } = seed(path.join(tmp, "chain"));
    const ch5 = st.scoreChain(id, { limit: 5 });
    assert.equal(ch5.totalHits, 5);
    assert.equal(ch5.summary.includedHits, 5);
    assert.equal(ch5.truncated, false);

    const ch3 = st.scoreChain(id, { limit: 3 });
    assert.equal(ch3.summary.includedHits, 3);
    assert.equal(ch3.truncated, true);
    /* 自建命中仍留在链路上（marked self_created），只是不占名额 */
    assert.ok(ch3.items.some((/** @type {{self_created?:boolean}} */ x) => x.self_created === true));
    st.close();
  });
});
