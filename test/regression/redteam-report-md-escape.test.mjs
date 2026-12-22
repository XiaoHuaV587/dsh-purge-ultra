/* 回归：交付报告 report() 的 Markdown 注入。
   修复前标题与表格单元格直接拼用户数据：带换行的用户名 + `## 伪标题` 能伪造一节，
   `|` 会把表格列数撕坏。 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rt-md-escape-"));
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const { RedteamStore } = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "store-core.js")).href);

/* 按"未转义的竖线"切表格行：`\|` 是单元格里的字面竖线，不算分隔符 */
/** @param {string} row @returns {string[]} */
const cellsOf = (row) => row.split(/(?<!\\)\|/).slice(1, -1);

describe("report() 的 Markdown 转义", () => {
  test("用户名 / 标题里的换行与伪标题不再伪造章节", () => {
    const st = new RedteamStore(path.join(tmp, "md"));
    const id = st.openEngagement("md 注入", ["10.0.0.0/8"]).id;
    st.importBundle(id, { assets: [{ ip: "10.0.0.5" }] });
    const assetId = st.listAssets(id, {}).items[0].id;
    st.addVuln(id, {
      ip: "10.0.0.5", severity: "high", status: "confirmed",
      title: "正常标题\n## 伪造章节\n正文",
      evidence: "证据第一行\n## 另一个伪造节",
    });
    st.addAccess(id, { asset_id: assetId, host: "10.0.0.5", username: "admin|root\n## 伪标题", method: "ssh", privilege: "root" });
    st.addCredential(id, { host: "10.0.0.5", username: "u|x", secret_type: "password", privilege: "root" });

    const md = st.report(id).markdown;
    const fake = md.split("\n").filter((/** @type {string} */ l) => /^#{1,6}\s+(伪造章节|伪标题|另一个伪造节)/.test(l));
    assert.deepEqual(fake, [], "注入样例不应产生新的 Markdown 章节");

    const accessRow = md.split("\n").find((/** @type {string} */ l) => l.startsWith("| 10.0.0.5 |"));
    assert.ok(accessRow, "权限表里应有一行");
    assert.equal(cellsOf(accessRow).length, 5, "`|` 被转义，表格列数必须仍是 5");
    assert.ok(accessRow.includes("admin\\|root"), "单元格内的竖线要转义成 `\\|`");

    const credRow = md.split("\n").find((/** @type {string} */ l) => l.includes("u\\|x"));
    assert.ok(credRow, "凭据表单元格同样要转义竖线");
    assert.equal(cellsOf(credRow).length, 5);
    st.close();
  });

  test("scoreReport 的表格与得分点名称同样转义", () => {
    const st = new RedteamStore(path.join(tmp, "score-md"));
    const id = st.openEngagement("得分报告注入", ["10.0.0.0/8"]).id;
    const point = st.saveScorePoint(id, { name: "自建|点\n## 伪得分章节", points: 25 });
    st.addScoreHit(id, { point_id: point.id, evidence: "命中", target: "10.0.0.9" });
    const md = st.scoreReport(id, { limit: 50 }).markdown;
    const fake = md.split("\n").filter((/** @type {string} */ l) => /^#{1,6}\s+伪得分章节/.test(l));
    assert.deepEqual(fake, [], "得分点名称里的换行不应造出新章节");
    const row = md.split("\n").find((/** @type {string} */ l) => l.includes("自建\\|点"));
    assert.ok(row, "得分点名称里的竖线要转义");
    assert.equal(cellsOf(row).length, 4, "0.1 得分点占用表必须仍是 4 列");
    st.close();
  });
});
