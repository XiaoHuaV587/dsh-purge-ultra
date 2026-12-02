/**
 * M1–M4（第 2 轮审计）：RedTeam 事实库的四个真 bug。
 *
 * M1 每次 open 靶标都 DELETE 掉“不在内置五阶段里”的 stage → 自建阶段永远存不住；
 * M2 saveScorePoint 只判 isFinite，负分能存进 points、再被 addScoreHit 用成扣分；
 * M3 没选靶标时 shotAdd/shotDelete 这类写 op 不匹配写前缀，返回 {ok:true} 假成功；
 * M4 纯数字 code（"001"）只查 id，查不到就返回 undefined。
 *
 * 跑法：node --test test/regression/redteam-store-fixes.test.mjs
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "redteam-fixes-"));
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const core = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "store-core.js")).href);
const { RedteamStore, dispatch } = core;

describe("M1 自建阶段不会被每次打开清掉", () => {
  test("插入自建 stage 后重开库，行还在；老 code 仍会被清", () => {
    const dir = path.join(tmp, "m1");
    const st1 = new RedteamStore(dir);
    const id = st1.openEngagement("自建阶段", ["10.0.0.0/8"]).id;
    const db1 = st1.db(id);
    db1.prepare("INSERT INTO stage (code, name, sort_order) VALUES ('custom-x', '自建阶段X', 999)").run();
    assert.ok(db1.prepare("SELECT code FROM stage WHERE code = 'custom-x'").get(), "先确认插入成功");
    st1.close();

    const st2 = new RedteamStore(dir);
    const db2 = st2.db(id, { create: true });
    assert.ok(
      db2.prepare("SELECT code FROM stage WHERE code = 'custom-x'").get(),
      "重开靶标后自建阶段必须还在（M1 回归失败：被 NOT IN 清掉了）",
    );
    const legacy = db2.prepare("SELECT code FROM stage WHERE code = 'foothold'").get();
    assert.equal(legacy, undefined, "已知老 code 仍应被清掉");
    st2.close();
  });
});

describe("M2 得分点分值不接受负数/超大值", () => {
  test("正常分值可保存，负分与超 1e6 被拒", () => {
    const st = new RedteamStore(path.join(tmp, "m2"));
    const id = st.openEngagement("负分校验", ["10.0.0.0/8"]).id;
    const ok5 = st.saveScorePoint(id, { name: "自建五分", points: 5 });
    assert.equal(ok5.points, 5);
    assert.throws(() => st.saveScorePoint(id, { name: "负分点", points: -1 }), /不能为负/, "新建负分必须被拒");
    assert.throws(() => st.saveScorePoint(id, { id: ok5.id, name: "自建五分", points: -5 }), /不能为负/, "改成负分必须被拒");
    assert.throws(() => st.saveScorePoint(id, { name: "超大点", points: 2e6 }), /不能超过/, "超大分值必须被拒");
    st.close();
  });

  test("normalizePointValue 边界：0 与 1e6 放行，NaN 拒", () => {
    assert.equal(core.normalizePointValue(0), 0);
    assert.equal(core.normalizePointValue(1e6), 1e6);
    assert.equal(core.normalizePointValue(undefined), 0);
    assert.throws(() => core.normalizePointValue("abc"), /有限数字/);
    assert.throws(() => core.normalizePointValue(-1), /不能为负/);
  });
});

describe("M3 没选靶标时写 op 不能假装成功", () => {
  test("shotAdd / shotDelete / scoreAdd / stageAdd 都返回 ok:false", () => {
    const st = new RedteamStore(path.join(tmp, "m3"));
    for (const op of ["shotAdd", "shotDelete", "scoreAdd", "stageAdd", "assetAdd"]) {
      const r = dispatch(st, { op });
      assert.equal(r.ok, false, `${op} 没选靶标时必须报错，不能返回 ok:true（否则数据静默丢失）`);
      assert.match(String(r.error || ""), /靶标/);
    }
    st.close();
  });

  test("只读 op 仍然返回空结构（status/list 不被误伤）", () => {
    const st = new RedteamStore(path.join(tmp, "m3-read"));
    for (const op of ["status", "list", "assets", "vulns"]) {
      const r = dispatch(st, { op });
      assert.equal(r.ok, true, `${op} 是只读，应该回空结构`);
    }
    st.close();
  });
});

describe("M4 纯数字 code 能按 code 取到 POC", () => {
  test("savePoc 用数字编号，getPoc 用编号能读到正文", () => {
    const st = new RedteamStore(path.join(tmp, "m4"));
    const saved = st.savePoc({ code: "001", title: "数字编号 POC", content: "payload-001" });
    assert.equal(st.getPoc("001").content, "payload-001", "纯数字 code 不能只查 id 就空手");
    const rowId = st.kb().prepare("SELECT id FROM poc WHERE code = '001'").get().id;
    const byId = st.getPoc(String(rowId));
    assert.equal(byId.content, "payload-001", "按 id 取也必须还能用");
    st.close();
  });
});
