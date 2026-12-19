/**
 * 知识库导入（lib/redteam/poc-import.js）与两个重启脚本的退出码。
 *
 * 导入部分原来完全没有测试，而它的边界（能读哪些目录、超限文件、重复 code）
 * 正是安全与可用性交汇处；重启脚本不能真跑（会拉起宿主），用源码断言钉住退出码。
 *
 * 跑法：node --test test/regression/poc-import-exit.test.mjs
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const imp = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "poc-import.js")).href);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "poc-import-"));
const kbRoot = path.join(tmp, "kb");
const outsideDir = path.join(tmp, "outside");
fs.mkdirSync(kbRoot, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const TEMPLATE = `id: CVE-2023-21839

info:
  name: WebLogic RCE
  severity: critical
  tags: weblogic,cve,cve2023,rce
  description: 反序列化导致远程命令执行

http:
  - method: GET
    path:
      - "{{BaseURL}}/console"
`;

/** @param {unknown[]} [saveLog] */
function makeStore(saveLog = []) {
  return {
    root: kbRoot,
    nucleiTemplatesDir: () => path.join(kbRoot, "nuclei"),
    searchPocs: () => [],
    savePoc: (/** @type {{code?:unknown}} */ p) => { saveLog.push(p.code); },
  };
}

describe("nuclei 模板解析", () => {
  test("抽出 id / 名称 / 严重级 / tags / CVE", () => {
    const p = imp.parseNucleiTemplate(TEMPLATE, "x.yaml");
    assert.equal(p.code, "nuclei:cve-2023-21839");
    assert.equal(p.title, "WebLogic RCE");
    assert.equal(p.severity, "critical");
    assert.equal(p.cve, "CVE-2023-21839");
    assert.equal(p.component, "weblogic");
    assert.equal(p.kind, "template");
    assert.equal(p.path, "x.yaml");
  });

  test("既没 id 也没 name → null（别造空条目）", () => {
    assert.equal(imp.parseNucleiTemplate("http:\n  - method: GET\n", "y.yaml"), null);
  });

  test("超大正文截到 60000 字符", () => {
    const big = "id: big\ninfo:\n  name: big\n# " + "a".repeat(70000);
    assert.equal(imp.parseNucleiTemplate(big, "b.yaml").content.length, 60000);
  });
});

describe("JSON 归一化", () => {
  test("数组 / {pocs} / 单对象都认", () => {
    assert.equal(imp.parseJsonPocs(JSON.stringify([{ title: "A" }])).length, 1);
    assert.equal(imp.parseJsonPocs(JSON.stringify({ pocs: [{ title: "A" }, { title: "B" }] })).length, 2);
    assert.equal(imp.parseJsonPocs(JSON.stringify({ title: "Solo" }))[0].code, "solo");
  });

  test("坏 JSON / 非对象 / 无标题一律丢掉", () => {
    assert.deepEqual(imp.parseJsonPocs("{ 坏"), []);
    assert.deepEqual(imp.parseJsonPocs(JSON.stringify([1, 2, "x"])), []);
    assert.deepEqual(imp.parseJsonPocs(JSON.stringify([{ foo: 1 }])), []);
  });
});

describe("importPocs：边界与计数", () => {
  test("什么源都不给 → ok:false", () => {
    const r = imp.importPocs(makeStore(), {});
    assert.equal(r.ok, false);
    assert.match(r.error, /没有可导入的内容/);
  });

  test("知识库根外的路径默认拒绝（安全边界）", () => {
    /* 允许的根是知识库根 + 它的上一级（$DSH_HOME），所以 tmp 子孙都算根内；
       这里必须用真正的外部路径。 */
    const r = imp.importPocs(makeStore(), { file: path.join(ROOT, "package.json") });
    assert.equal(r.ok, false);
    assert.match(r.errors.join(""), /不在允许的根内/);
  });

  test("显式 allowOutside 才放行", () => {
    /** @type {unknown[]} */
    const log = [];
    fs.writeFileSync(path.join(outsideDir, "x.json"), JSON.stringify([{ title: "Evil" }]));
    const r = imp.importPocs(makeStore(log), { file: path.join(outsideDir, "x.json"), allowOutside: true });
    assert.equal(r.ok, true);
    assert.equal(r.imported, 1);
    assert.deepEqual(log, ["evil"]);
  });

  test("根内文件正常导入，重复 code 记 skipped", () => {
    /** @type {unknown[]} */
    const log = [];
    const f = path.join(kbRoot, "batch.json");
    fs.writeFileSync(f, JSON.stringify([{ code: "dup", title: "Dup" }, { code: "dup", title: "Dup2" }]));
    const r = imp.importPocs(makeStore(log), { file: f });
    assert.equal(r.imported, 1);
    assert.equal(r.skipped, 1);
    assert.deepEqual(log, ["dup"]);
  });

  test("dryRun 只统计不落库", () => {
    /** @type {unknown[]} */
    const log = [];
    const r = imp.importPocs(makeStore(log), { text: JSON.stringify([{ title: "Dry" }]), dryRun: true });
    assert.equal(r.dryRun, true);
    assert.equal(r.imported, 1);
    assert.deepEqual(log, [], "dryRun 不能真的写库");
  });

  test("纯文本当 raw 落库，标题取文件名", () => {
    /** @type {unknown[]} */
    const log = [];
    const r = imp.importPocs(makeStore(log), { text: "一段 PoC 说明", sourcePath: "readme.md" });
    assert.equal(r.imported, 1);
    assert.deepEqual(log, ["readme"]);
  });

  test("超过 512KB 的文件跳过并报错，不抛异常", () => {
    const big = path.join(kbRoot, "big.json");
    fs.writeFileSync(big, "x".repeat(512 * 1024 + 1));
    const r = imp.importPocs(makeStore(), { file: big });
    /* 唯一候选被跳过 → 没有可导入内容；关键是"报错而不是抛异常、也不是硬啃大文件" */
    assert.equal(r.ok, false);
    assert.match(r.errors.join(""), /超过/);
  });
});

describe("重启脚本退出码（源码断言，不能真跑）", () => {
  /** @param {string} f */
  const read = (f) => fs.readFileSync(path.join(ROOT, "lib", f), "utf8");

  test("uninstall-restart：有残留 → exit 1，没残留 → exit 0", () => {
    assert.match(read("uninstall-restart.js"), /process\.exit\(residual\.length \? 1 : 0\)/);
  });

  test("restart-web：要开浏览器却没拿到 URL → exit 1", () => {
    assert.match(read("restart-web.js"), /process\.exit\(wantBrowser && !opened \? 1 : 0\)/);
  });
});
