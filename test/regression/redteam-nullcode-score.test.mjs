/* 回归：面板新增的得分点 code=NULL 时，面板 / 攻击链 / 报告三处计分必须同一个数。
   修复前 hitPointsOf 在 code===null 时直接跳过查表：
   25 分的自建点 + 1 条命中 → 面板 earned 0、攻击链 [25]、报告 points 0。 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rt-nullcode-"));
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "store-core.js")).href);

describe("自建得分点（code=NULL）的计分口径", () => {
  test("面板 earned / 攻击链 points / 报告 points 三处相等且 > 0", () => {
    const st = new RedteamStore(path.join(tmp, "nullcode"));
    const id = st.openEngagement("空 code 计分", ["10.0.0.0/8"]).id;
    const point = st.saveScorePoint(id, { name: "自建 25 分点", points: 25 });
    assert.equal(point.code, null, "面板新增的得分点不应带 code");
    st.addScoreHit(id, { point_id: point.id, evidence: "手动记录的命中", target: "10.0.0.7" });

    const board = st.listScorePoints(id).items.find((/** @type {{id:string|number,earned:number}} */ x) => x.id === point.id);
    const chain = st.scoreChain(id, { limit: 50 }).items;
    const rep = st.scoreReport(id, { limit: 50 });

    assert.equal(board.earned, 25, "面板 earned 必须回落到得分点默认分值");
    assert.deepEqual(chain.map((/** @type {{points:number}} */ x) => x.points), [25], "攻击链分值必须一致");
    assert.equal(rep.summary.points, 25, "报告总分必须一致");
    assert.deepEqual(rep.items.map((/** @type {{points:number}} */ x) => x.points), [25], "报告条目分值必须一致");
    assert.equal(board.earned, rep.summary.points);
    assert.equal(board.earned, chain[0].points);
    st.close();
  });

  test("命中自带档位分值时不回落到默认值", () => {
    const st = new RedteamStore(path.join(tmp, "override"));
    const id = st.openEngagement("档位优先", ["10.0.0.0/8"]).id;
    const point = st.saveScorePoint(id, { name: "自建 10 分点", points: 10 });
    st.addScoreHit(id, { point_id: point.id, points: 30, evidence: "高权限档位", target: "10.0.0.8" });
    const board = st.listScorePoints(id).items.find((/** @type {{id:string|number,earned:number}} */ x) => x.id === point.id);
    const rep = st.scoreReport(id, { limit: 50 });
    assert.equal(board.earned, 30);
    assert.equal(rep.summary.points, 30);
    st.close();
  });
});
