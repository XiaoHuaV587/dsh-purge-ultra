/**
 * 审计日志 / 写库校验 / 计分规则（这三个模块原来都没有测试）。
 *
 * 覆盖：审计清洗与滚动、路径穿越拒绝、马类型/状态枚举、端口解析、
 * 服务去重键与封顶（capped 的判定方向不能反）、数据量解析。
 *
 * 跑法：node --test test/regression/audit-validate-score.test.mjs
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const audit = await import(pathToFileURL(path.join(ROOT, "lib", "audit-log.js")).href);
const v = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "validate.js")).href);
const sr = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "score-rules.js")).href);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "audit-score-"));
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

describe("审计日志：只记白名单动作、超长字段截断", () => {
  test("未知 action 落成 other，字段折叠空白并截断", () => {
    const home = path.join(tmp, "h1");
    const r = audit.appendAudit(home, { action: "hack", actor: "  a   b ", target: "x".repeat(200) });
    assert.equal(r.action, "other");
    assert.equal(r.actor, "a b");
    assert.equal(r.target.length, 120);
    assert.match(r.ts, /^\d{4}-\d{2}-\d{2}T/);
  });

  test("已知动作原样保留；没给 dshHome 不写", () => {
    const home = path.join(tmp, "h2");
    assert.equal(audit.appendAudit(home, { action: "refusal" }).action, "refusal");
    assert.equal(audit.appendAudit("", { action: "apply" }), null);
  });

  test("readAudit 跳过坏行、limit 取最后 N 条", () => {
    const home = path.join(tmp, "h3");
    audit.appendAudit(home, { action: "apply", target: "a" });
    fs.appendFileSync(audit.auditPath(home), "{ 坏行\n", "utf8");
    audit.appendAudit(home, { action: "revert", target: "b" });
    const rows = audit.readAudit(home, 1);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].target, "b");
    assert.equal(audit.readAudit(path.join(tmp, "nope")).length, 0);
  });

  test("轮转后 readAudit 仍按顺序读取 .1 历史和当前记录", () => {
    const home = path.join(tmp, "h4");
    const fp = audit.auditPath(home);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, JSON.stringify({ ts: "old", action: "apply", target: "before-rotation" }) + "\n" + " ".repeat((1 << 20) + 1));
    const appended = audit.appendAudit(home, { action: "revert", target: "after-rotation" });
    assert.equal(appended.action, "revert");
    assert.deepEqual(audit.readAudit(home, 2).map(/** @param {{target?:string}} row */ (row) => row.target), ["before-rotation", "after-rotation"]);
  });

  test("formatAudit 空表给占位行", () => {
    assert.deepEqual(audit.formatAudit([]), ["（暂无审计记录）"]);
    const lines = audit.formatAudit([{ ts: "T", action: "apply", actor: "u", target: "", result: "", code: "" }]);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /\[apply\] u · - · -/);
  });
});

describe("写库校验：枚举与路径穿越", () => {
  test("马类型中文别名与大小写都认，认不出就抛错而不是静默存原文", () => {
    assert.equal(v.normalizeShellType("冰蝎"), "behinder");
    assert.equal(v.normalizeShellType(" GODZILLA "), "godzilla");
    assert.equal(v.normalizeShellType("蚁剑"), "antSword");
    assert.equal(v.normalizeShellType("自定义"), "custom");
    assert.equal(v.normalizeShellType(""), null);
    assert.throws(() => v.normalizeShellType("unknown-shell"), /非法/);
  });

  test("马状态别名归一，空值默认 online", () => {
    assert.equal(v.normalizeShellStatus("UP"), "online");
    assert.equal(v.normalizeShellStatus("removed"), "dead");
    assert.equal(v.normalizeShellStatus(undefined), "online");
    assert.throws(() => v.normalizeShellStatus("broken"), /非法/);
  });

  test("路径必须在允许根内；前缀相似的目录不算在内", () => {
    const root = path.join(tmp, "kb");
    fs.mkdirSync(path.join(root, "john"), { recursive: true });
    const inside = path.join(root, "john", "evidence.txt");
    assert.equal(v.assertPathWithin(inside, [root]), path.resolve(inside));
    /* 关键：kb-evil 与 kb 只差后缀，不能被 startsWith 误放行 */
    assert.throws(() => v.assertPathWithin(path.join(tmp, "kb-evil", "x"), [root]), /outside allowed roots/);
    assert.throws(() => v.assertPathWithin(path.join(root, "..", "..", "etc", "passwd"), [root]), /outside allowed roots/);
  });
});

describe("端口解析：不编造默认端口", () => {
  test("显式端口取得到", () => {
    assert.equal(sr.parseTargetPort("http://h:8080/x"), 8080);
    assert.equal(sr.parseTargetPort("10.0.0.5:6379"), 6379);
    assert.equal(sr.parseTargetPort("[::1]:22"), 22);
  });

  test("没写端口/裸 IPv6/越界端口都返回 null", () => {
    assert.equal(sr.parseTargetPort("http://h/x"), null);
    assert.equal(sr.parseTargetPort("2001:db8::1"), null);
    assert.equal(sr.parseTargetPort("10.0.0.5:0"), null);
    assert.equal(sr.parseTargetPort("10.0.0.5:70000"), null);
    assert.equal(sr.parseTargetPort(""), null);
  });
});

describe("服务键与标签：同一服务必须归到一个键", () => {
  test("http 默认 80 / https 默认 443，路径参数丢掉", () => {
    assert.equal(sr.scoreServiceKey({ target: "http://H/a?b=1" }), "th:80");
    assert.equal(sr.scoreServiceKey({ target: "https://h/x" }), "th:443");
    assert.equal(sr.scoreServiceKey({ target: "10.0.0.5:6379" }), "t10.0.0.5:6379");
  });

  test("target 认不出时退到资产:端口，端口缺失记 0", () => {
    assert.equal(sr.scoreServiceKey({ asset_id: 7, port: 22 }), "a7:22");
    assert.equal(sr.scoreServiceKey({ asset_id: 7 }), "a7:0");
    assert.equal(sr.scoreServiceKey({}), null);
  });

  test("服务标签优先用资产 IP", () => {
    assert.equal(sr.serviceLabel({ asset_ip: "10.1.2.3", port: 8080 }), "10.1.2.3:8080");
    assert.equal(sr.serviceLabel({ asset_ip: "10.1.2.3" }), "10.1.2.3");
    assert.equal(sr.serviceLabel({ target: "http://h:8080/a?b=1" }), "h:8080");
    assert.equal(sr.serviceLabel({}), "(未标注服务)");
  });
});

describe("得分封顶：只封低分那条，方向不能反", () => {
  const pts = { "web-account-user": { rule: 3, cap: 0, dedup_scope: "service" }, "web-account-admin": { rule: 3, cap: 0, dedup_scope: "service" } };

  test("同服务两条账号命中：保留高分，低分标 capped", () => {
    const rows = [
      { id: 1, code: "web-account-user", points: 10, target: "http://h/x" },
      { id: 2, code: "web-account-admin", points: 20, target: "http://h:80/y" },
    ];
    const r = sr.applyScoreCaps(rows, pts);
    assert.equal(r.capped, 1);
    assert.equal(r.items[1].capped, false);
    assert.equal(r.items[0].capped, true);
    assert.equal(r.items[0].capped_by_id, 2);
  });

  test("self_created 不占位也不被去重", () => {
    const rows = [
      { id: 1, code: "web-account-user", points: 10, target: "http://h/x", self_created: 1 },
      { id: 2, code: "web-account-admin", points: 20, target: "http://h/x" },
    ];
    const r = sr.applyScoreCaps(rows, pts);
    assert.equal(r.capped, 0);
  });

  test("dedup_scope=none 不参与去重", () => {
    const r = sr.applyScoreCaps(
      [{ id: 1, code: "x", points: 5, target: "http://h" }, { id: 2, code: "x", points: 5, target: "http://h" }],
      { x: { rule: 9, cap: 0, dedup_scope: "none" } },
    );
    assert.equal(r.capped, 0);
    assert.equal(r.items.length, 2);
  });

  test("规则上限：按分数从高到低累计，超出 cap 的标 capped", () => {
    const rows = [
      { id: 1, code: "a", points: 20, target: "http://h1" },
      { id: 2, code: "a", points: 10, target: "http://h2" },
      { id: 3, code: "a", points: 5, target: "http://h3" },
    ];
    const r = sr.applyScoreCaps(rows, { a: { rule: 5, cap: 25, dedup_scope: "none" } });
    assert.equal(r.items[0].capped, false);
    assert.equal(r.items[1].capped, true, "20+10 超过 25，这条应被上限吃掉");
    assert.equal(r.items[2].capped, false);
    const caps = r.caps.get("rule:5");
    assert.equal(caps.used, 25);
    assert.equal(caps.capped, 1);
  });
});

describe("数据量解析：裸数字不认", () => {
  test("带量词的写法", () => {
    assert.equal(sr.parseRowCount("导出 120 万条"), 1200000);
    assert.equal(sr.parseRowCount("共 1,200,000 条记录"), 1200000);
    assert.equal(sr.parseRowCount("about 2.5万行"), 25000);
    assert.equal(sr.parseRowCount("5000 records"), 5000);
  });

  test("裸数字 / 口令里的数字不算数据量", () => {
    assert.equal(sr.parseRowCount("口令是 123456"), null);
    assert.equal(sr.parseRowCount("端口 8080"), null);
    assert.equal(sr.parseRowCount(""), null);
  });

  test("多处写法取最大值", () => {
    assert.equal(sr.parseRowCount("先导 3 万行，后导 800 万条"), 8000000);
  });

  test("千分位展示", () => {
    assert.equal(sr.formatRows(1200000), "1,200,000");
  });

  test("隧道入口口径：只在自己机器上不算突破，未声明待确认", () => {
    assert.equal(sr.tunnelIsLegit("self-only"), false);
    assert.equal(sr.tunnelIsLegit("target-outbound"), true);
    assert.equal(sr.tunnelIsLegit(""), null);
  });
});
