/**
 * M5–M8（第 2 轮审计）：零散但真实的四个坑。
 *
 * M5 atomicWrite 的临时名只有 pid + Date.now()，同毫秒并发写同一文件会互踩；
 * M6 activateRule 把「读失败」当成「文件不存在」，跳过备份直接覆盖；
 * M7 看门狗 spawn 失败只记异步日志，调用方永远拿到 true；
 * M8 ZIP 条目名一律按 UTF-8 解，GBK 文件名（未置 bit 11）解成乱码。
 *
 * 跑法：node --test test/regression/lib-hardening.test.mjs
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lib-hardening-"));
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const core = await import(pathToFileURL(path.join(ROOT, "lib", "core.js")).href);
const rules = await import(pathToFileURL(path.join(ROOT, "lib", "rules.js")).href);
const zip = await import(pathToFileURL(path.join(ROOT, "lib", "zip-extract.js")).href);

describe("M5 原子写临时名必须带随机量", () => {
  test("同一毫秒内连续写同一文件不冲突，且不留 .tmp 残渣", () => {
    const fp = path.join(tmp, "m5", "same.txt");
    for (let i = 0; i < 300; i += 1) core.atomicWriteSync(fp, "v" + i);
    assert.equal(fs.readFileSync(fp, "utf8"), "v299");
    const leftovers = fs.readdirSync(path.join(tmp, "m5")).filter((n) => n.endsWith(".tmp"));
    assert.deepEqual(leftovers, [], "不应残留临时文件");
  });
});

describe("M6 只有「目标不存在」能当成无需备份", () => {
  test("ENOENT / ENOTDIR 视为缺失，EACCES / EIO 一律不算", () => {
    assert.equal(rules.isMissingTargetError({ code: "ENOENT" }), true);
    assert.equal(rules.isMissingTargetError({ code: "ENOTDIR" }), true);
    assert.equal(rules.isMissingTargetError({ code: "EACCES" }), false, "读权限失败不能当成文件不存在");
    assert.equal(rules.isMissingTargetError({ code: "EIO" }), false);
    assert.equal(rules.isMissingTargetError({ code: "EBUSY" }), false);
    assert.equal(rules.isMissingTargetError(new Error("boom")), false);
    assert.equal(rules.isMissingTargetError(null), false);
  });
});

describe("M8 ZIP 条目名：bit 11 与 GB18030 回退", () => {
  test("置位 0x800 → 按 UTF-8 解", () => {
    const buf = Buffer.from("中文名", "utf8");
    assert.equal(zip.decodeEntryName(buf, 0, buf.length, 0x800), "中文名");
  });

  test("未置位但字节是 UTF-8 → 仍能正确解（不能只认 GB18030）", () => {
    const buf = Buffer.from("payload.txt", "utf8");
    assert.equal(zip.decodeEntryName(buf, 0, buf.length, 0), "payload.txt");
    const cn = Buffer.from("中文名", "utf8");
    assert.equal(zip.decodeEntryName(cn, 0, cn.length, 0), "中文名");
  });

  test("未置位且是 GBK 字节 → 回退 GB18030 解出中文", () => {
    /* "测试" 的 GBK 编码：B2 E2 CA D4 */
    const gbk = Buffer.from([0xb2, 0xe2, 0xca, 0xd4]);
    assert.equal(zip.decodeEntryName(gbk, 0, gbk.length, 0), "测试");
  });
});

describe("M7 看门狗启动结果必须同步可判", () => {
  test("源码里 spawn 后必须检查 child.pid 并 return false", () => {
    const src = fs.readFileSync(path.join(ROOT, "lib", "startup-guard.js"), "utf8");
    assert.match(src, /if \(!child\.pid\)/, "spawn 后必须同步判 pid，否则失败永远无人知晓");
  });
});
