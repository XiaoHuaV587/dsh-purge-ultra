/**
 * 存疑项转正后的护栏（第 2 轮审计"存疑 7 条"里已确认为真的部分）。
 *
 * · 复现报文丢 query：parseTarget 只吃 path，buildHttpRequest 合成出来的请求少了参数；
 * · settings.json 非原子写：崩溃时留半截 JSON，读失败就当空对象（设置全丢）；
 * · 靶标同名 -2..-99 占满会掉回原 id、覆盖已有 meta。
 *
 * 跑法：node --test test/regression/doubt-fixes.test.mjs
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "doubt-fixes-"));
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const replay = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "report-replay.js")).href);
const settings = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "settings.js")).href);
const store = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "store-core.js")).href);

describe("复现报文不能丢 query", () => {
  test("带 ?a=1&b=2 的 URL，合成报文首行必须带上参数", () => {
    const req = replay.buildHttpRequest({ url: "http://10.0.0.5:8080/api/user?id=1&debug=true" });
    assert.ok(req, "应该能合成请求");
    const firstLine = String(req).split(/\r?\n/)[0];
    assert.match(firstLine, /GET \/api\/user\?id=1&debug=true HTTP\/1\.1/, `首行丢了 query：${firstLine}`);
  });

  test("没有 query 时首行保持干净（不额外加 ?）", () => {
    const req = replay.buildHttpRequest({ url: "http://10.0.0.5:8080/api/user" });
    const firstLine = String(req).split(/\r?\n/)[0];
    assert.equal(firstLine, "GET /api/user HTTP/1.1");
  });

  test("curl 复现命令也要带 query", () => {
    const cmd = replay.buildCurlCommand({ url: "http://10.0.0.5:8080/api/user?id=1" });
    assert.ok(cmd);
    assert.match(cmd, /api\/user\?id=1/, `curl 丢了 query：${cmd}`);
  });
});

describe("settings.json 原子写", () => {
  test("写后内容正确，且不留 .tmp 残渣", () => {
    const root = path.join(tmp, "settings-root");
    settings.writeSettings(root, { maxAgents: 5 });
    settings.writeSettings(root, { other: "x" });
    const raw = fs.readFileSync(path.join(root, "settings.json"), "utf8");
    const parsed = JSON.parse(raw);
    assert.equal(parsed.maxAgents, 5, "两次合并写不能丢第一项");
    assert.equal(parsed.other, "x");
    const leftovers = fs.readdirSync(root).filter((n) => n.endsWith(".tmp"));
    assert.deepEqual(leftovers, [], "不应残留临时文件");
  });
});
