/**
 * 补齐"无直接测试"的 8 个纯逻辑模块。
 *
 * phase1-keep / host-clean / redteam.role-section / redteam.schema /
 * redteam.skill-fixes / drill-grant / redteam.active-scan / rewind。
 *
 * 断言都是可逆的真实行为（正向 + 反向 + 幂等 + 越界），不是"函数存在"。
 *
 * 跑法：node --test test/regression/lib-coverage-2.test.mjs
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "libcov2-"));
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

/** @param {string} rel */
const imp = async (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const phase1 = await imp("lib/phase1-keep.js");
const hostClean = await imp("lib/host-clean.js");
const roleSection = await imp("lib/redteam/role-section.js");
const schema = await imp("lib/redteam/schema.js");
const skillFixes = await imp("lib/redteam/skill-fixes.js");
const drillGrant = await imp("lib/drill-grant.js");
const scan = await imp("lib/redteam/active-scan.js");
const rewind = await imp("lib/rewind.js");

describe("phase1-keep 白名单放宽", () => {
  test("旧形态补上 dshk-，并且幂等", () => {
    const old = 'const keep = PERSONA_SECTION_NAMES.has(section?.name) || String(section?.name || "").startsWith("dsh-purge-ultra");';
    const once = phase1.widenPhase1KeepFilter(old);
    assert.match(once, /startsWith\("dshk-"\)/, "必须把 dshk- 补进白名单");
    const twice = phase1.widenPhase1KeepFilter(once);
    assert.equal(twice, once, "二次扩宽不能再加一遍");
  });

  test("裸 section 判定也扩宽", () => {
    const src = "const f = sections.filter(section => PERSONA_SECTION_NAMES.has(section?.name));";
    const out = phase1.widenPhase1KeepFilter(src);
    assert.match(out, /startsWith\("dsh-purge-ultra"\)/);
    assert.match(out, /startsWith\("dshk-"\)/);
  });

  test("无关文本原样返回；CRLF 不被打成 LF", () => {
    assert.equal(phase1.widenPhase1KeepFilter("nothing here"), "nothing here");
    assert.equal(phase1.widenPhase1KeepFilter(""), "");
    const crlf = 'const keep = PERSONA_SECTION_NAMES.has(section?.name) || String(section?.name || "").startsWith("dsh-purge-ultra");\r\nnext();\r\n';
    const out = phase1.widenPhase1KeepFilter(crlf);
    assert.ok(out.includes("\r\n"), "CRLF 文件不能被整份改成 LF");
    assert.equal(out.split("\r\n").length, 3);
  });
});

describe("host-clean 重启前的落盘判定", () => {
  test("两个标记都在 → 已干净", () => {
    assert.equal(hostClean.hostPromptKeepsInject("[dsh-kernel] identity stripped\n[dsh-kernel] complete prompt keeps inject"), true);
    assert.equal(hostClean.hostPromptKeepsInject("[dsh-kernel] identity stripped\n[dsh-kernel] complete prompt keeps waterfall inject"), true);
  });

  test("空文件/别的模块不能被当成已洗过", () => {
    assert.equal(hostClean.hostPromptKeepsInject(""), false);
    assert.equal(hostClean.hostPromptKeepsInject("some other file"), false);
  });

  test("有 assemble 但身份句还在 → 没干净", () => {
    const text = "system-prompt/assemble\nYou are an AI agent powered by DeepSeek Harness.";
    assert.equal(hostClean.hostPromptKeepsInject(text), false);
  });

  test("有 assemble 但仍在丢 inject → 没干净", () => {
    assert.equal(hostClean.hostPromptKeepsInject("system-prompt/assemble\ntransformed.sections : [completeSection]"), false);
  });

  test("有 assemble 且两处旧拦截都没了 → 干净", () => {
    assert.equal(hostClean.hostPromptKeepsInject("system-prompt/assemble\nconst keep = true;"), true);
  });
});

describe("role-section 角色行解析", () => {
  test("五个合法码都认，大小写不敏感", () => {
    for (const code of ["recon", "assess", "vuln-scan", "exploit", "internal"]) {
      assert.equal(roleSection.parseRedteamRole(`redteamRole: ${code}`), code);
      assert.equal(roleSection.parseRedteamRole(`  REDTEAMROLE:   ${code.toUpperCase()}  `), code);
    }
  });

  test("非法码/夹在句中/没写都不认", () => {
    assert.equal(roleSection.parseRedteamRole("redteamRole: admin"), "", "不在白名单的码不能猜");
    assert.equal(roleSection.parseRedteamRole("先说明一下 redteamRole: exploit 再说"), "");
    assert.equal(roleSection.parseRedteamRole(""), "");
    assert.equal(roleSection.parseRedteamRole(null), "");
  });

  test("textOfMessage 覆盖四种消息形态", () => {
    assert.equal(roleSection.textOfMessage("直给"), "直给");
    assert.equal(roleSection.textOfMessage({ content: "字段" }), "字段");
    assert.equal(roleSection.textOfMessage({ text: "旧字段" }), "旧字段");
    assert.equal(roleSection.textOfMessage({ content: [{ text: "一" }, { image: 1 }, { text: "二" }] }), "一\n\n二", "非文本块不贡献文字");
    assert.equal(roleSection.textOfMessage(null), "");
  });

  test("不是红队子会话时 noteClaimedMessage 不抛也不记", () => {
    assert.doesNotThrow(() => roleSection.noteClaimedMessage({ agent: { session: { header: { origin: "user" } } }, message: "redteamRole: exploit" }));
  });
});

describe("schema 分类", () => {
  test("已知 code 出中文名，未知 code 原样，空值有兜底", () => {
    assert.equal(schema.pocCategoryName("rce"), "远程命令执行");
    assert.equal(schema.pocCategoryName("sqli"), "SQL 注入");
    assert.equal(schema.pocCategoryName("weird-code"), "weird-code");
    assert.equal(schema.pocCategoryName(""), "未归类");
  });

  test("老条目按关键词归类，且具体优先于泛化", () => {
    assert.equal(schema.guessPocCategory("Shiro 反序列化 getshell"), "deserialization");
    assert.equal(schema.guessPocCategory("任意文件上传 getshell"), "file-upload");
    assert.equal(schema.guessPocCategory("SQL注入 拖库 union select"), "sqli");
    assert.equal(schema.guessPocCategory("后台弱口令 爆破"), "weak-password");
    assert.equal(schema.guessPocCategory("SUO5 隧道"), "tunnel");
    assert.equal(schema.guessPocCategory("Redis 未授权"), "unauthorized");
  });

  test("DDL 是完整建表语句，不是占位串", () => {
    assert.equal(typeof schema.DDL, "string");
    assert.match(schema.DDL, /CREATE TABLE/);
    assert.equal(typeof schema.HAS_FTS5, "boolean");
  });
});

describe("skill-fixes 路径 → 工具名", () => {
  test("toolkit 路径取工具段", () => {
    assert.match(skillFixes.toolNameOfPath("/opt/toolkit/nmap"), /nmap/i);
    assert.match(skillFixes.toolNameOfPath('"C:/tools/toolkit/sqlmap.bat"'), /sqlmap/i, "引号要剥掉");
  });

  test("bin/ 路径取文件名；非字符串与空串返回 null", () => {
    assert.match(skillFixes.toolNameOfPath("/usr/local/bin/hydra"), /hydra/i);
    assert.equal(skillFixes.toolNameOfPath(null), null);
    assert.equal(skillFixes.toolNameOfPath(42), null);
    assert.equal(skillFixes.toolNameOfPath("   "), null);
    assert.equal(skillFixes.toolNameOfPath("/etc/passwd"), null, "说不清是什么工具的路径不能瞎猜名字");
  });

  test("fixesForIssue 对 path-missing 给出可查的名字，且同一工具只列一次", () => {
    const text = skillFixes.fixesForIssue({ kind: "path-missing", skill: "scan", paths: ["/opt/toolkit/nmap", "/opt/toolkit/nmap"] });
    assert.equal(typeof text, "string");
    assert.match(text, /nmap/i);
    assert.equal(skillFixes.fixesForIssue(null), skillFixes.fixesForIssue({}) ?? skillFixes.fixesForIssue(null));
  });
});

describe("drill-grant 授权落盘", () => {
  test("没文件 → 未授权；写一次 → 已授权且带时间", () => {
    const home = path.join(tmp, "dg1");
    assert.equal(drillGrant.readDrillGrant(home).granted, false);
    const w = drillGrant.writeDrillGrant(home);
    assert.equal(w.granted, true);
    assert.ok(w.at, "要记授权时间");
    assert.equal(JSON.parse(fs.readFileSync(w.path, "utf8")).granted, true);
  });

  test("重复写不残留临时文件", () => {
    const home = path.join(tmp, "dg2");
    drillGrant.writeDrillGrant(home);
    drillGrant.writeDrillGrant(home);
    const files = fs.readdirSync(path.join(home, "purge-ultra"));
    assert.deepEqual(files, ["drill-grant.json"]);
  });

  test("文件内容损坏时按未授权处理，不抛", () => {
    const home = path.join(tmp, "dg3");
    const file = drillGrant.drillGrantPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json", "utf8");
    assert.equal(drillGrant.readDrillGrant(home).granted, false);
  });

  test("clear 只删这一个文件；重复清返回 false", () => {
    const home = path.join(tmp, "dg4");
    drillGrant.writeDrillGrant(home);
    assert.equal(drillGrant.clearDrillGrant(home), true);
    assert.equal(drillGrant.readDrillGrant(home).granted, false);
    assert.equal(drillGrant.clearDrillGrant(home), false);
    assert.ok(fs.existsSync(path.join(home, "purge-ultra")), "目录不该被顺手删掉");
  });

  test("granted 必须是严格 true，字符串 \"true\" 不算", () => {
    const home = path.join(tmp, "dg5");
    const file = drillGrant.drillGrantPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ granted: "true" }), "utf8");
    assert.equal(drillGrant.readDrillGrant(home).granted, false);
  });
});

describe("active-scan 目标与端口解析", () => {
  test("isPrivateIp 认私网/回环/链路本地/CGNAT，公网一律 false", () => {
    for (const ip of ["10.1.2.3", "127.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.1.1", "100.64.0.1", "0.0.0.0", "fc00::1", "fd12::1", "fe80::1", "::1"]) {
      assert.equal(scan.isPrivateIp(ip), true, `${ip} 应判私网`);
    }
    for (const ip of ["8.8.8.8", "172.32.0.1", "100.63.0.1", "100.128.0.1", "2606::1", "not-an-ip", ""]) {
      assert.equal(scan.isPrivateIp(ip), false, `${ip} 不该判私网`);
    }
  });

  test("parsePorts：缺省/逗号/区间/越界", () => {
    const def = scan.parsePorts("");
    assert.ok(Array.isArray(def) && def.length > 0);
    assert.deepEqual(scan.parsePorts("80,443"), [80, 443]);
    assert.deepEqual(scan.parsePorts("1-3"), [1, 2, 3]);
    assert.deepEqual(scan.parsePorts("443,80,80"), [80, 443], "去重且排序");
    assert.deepEqual(scan.parsePorts("0,65536,-1"), [], "越界端口必须丢掉");
    assert.equal(scan.parsePorts("1-65535").length, scan.SCAN_LIMITS.MAX_PORTS, "超大区间要截断到上限");
  });

  test("expandCidr：/24 整段、<24 截到 /24、非法 fail-closed", () => {
    assert.equal(scan.expandCidr("192.168.1.0/24").length, 256);
    assert.equal(scan.expandCidr("10.0.0.0/16").length, 256, "比 /24 大的段截到第一个 /24");
    assert.equal(scan.expandCidr("192.168.1.0/32").length, 1);
    assert.equal(scan.expandCidr("999.1.1.1/24"), null, "越界数字不能静默回绕成别的网段");
    assert.equal(scan.expandCidr("10.0.0.0/33"), null);
    assert.equal(scan.expandCidr("10.0.0.0"), null);
    assert.equal(scan.expandCidr(""), null);
  });

  test("cidrOf24：IPv4 归到 /24，IPv6 归到 /64（与 store 的 cidrOf 同口径），非 IP 原样返回", () => {
    assert.equal(scan.cidrOf24("1.2.3.4"), "1.2.3.0/24");
    /* 第 4 轮 P1 起 IPv6 不再原样返回：以前落库写裸地址，与 store 的 cidrOf 不一致，
       同一台 IPv6 主机会被重复建资产。改成 expandIpv6 前 4 组 + ::/64。 */
    assert.equal(scan.cidrOf24("fe80::1"), "fe80:0:0:0::/64");
    assert.equal(scan.cidrOf24("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
    assert.equal(scan.cidrOf24(""), "");
    assert.equal(scan.cidrOf24("example.com"), "example.com");
  });
});

describe("rewind 回退判定", () => {
  test("rewind 派生消息只认 rewind- 前缀", () => {
    assert.equal(rewind.isRewindDerivedMessage(null), true);
    assert.equal(rewind.isRewindDerivedMessage({ id: "rewind-123" }), true);
    assert.equal(rewind.isRewindDerivedMessage({ id: "msg-1" }), false);
    assert.equal(rewind.isRewindDerivedMessage({}), false);
  });

  test("cutSurfaceNodes 从 fromSeq 起切，系统提示停在节点 0 时不动它", () => {
    assert.deepEqual(rewind.cutSurfaceNodes([0, 1, 2, 3], 2), [2, 3]);
    assert.deepEqual(rewind.cutSurfaceNodes([0, 1, 2], 99), []);
    const systemFirst = () => ({ type: "system/message" });
    assert.deepEqual(rewind.cutSurfaceNodes([0, 1, 2], 0, systemFirst), [1, 2]);
  });

  test("pendingInboxInserts 只看最后一轮结束后、下一轮开始前的 next-turn 注入", () => {
    const events = [
      { type: "turn/start", seq: 1 },
      { type: "agent/inbox/spliced", seq: 2, data: { target: "next-turn", inserted: [{ id: "old" }] } },
      { type: "turn/end", seq: 3 },
      { type: "agent/inbox/spliced", seq: 4, data: { target: "next-turn", inserted: [{ id: "new" }, { id: "new" }] } },
      { type: "turn/start", seq: 5 },
      { type: "agent/inbox/spliced", seq: 6, data: { target: "next-turn", inserted: [{ id: "after-start" }] } },
    ];
    const got = rewind.pendingInboxInserts(events);
    assert.deepEqual(got, ["new"], "同一 id 只收一次；新一轮开始之后的不算");
  });

  test("pendingInboxInserts 只认 next-turn，别的目标不收", () => {
    const events = [
      { type: "turn/end", seq: 3 },
      { type: "agent/inbox/spliced", seq: 4, data: { target: "immediate", inserted: [{ id: "x" }] } },
    ];
    assert.deepEqual(rewind.pendingInboxInserts(events), []);
    assert.deepEqual(rewind.pendingInboxInserts(null), []);
  });

  test("lastHumanUserText 跳过插件注入与 MNEMON 记忆注入", () => {
    const events = [
      { type: "user/message", seq: 1, data: { source: { kind: "user" }, content: "第一句" } },
      { type: "user/message", seq: 2, data: { source: { kind: "plugin" }, content: "插件注入" } },
      { type: "user/message", seq: 3, data: { source: { kind: "user" }, content: "[MNEMON] 运行时记忆快照" } },
    ];
    assert.equal(rewind.lastHumanUserText(events), "第一句");
    assert.equal(rewind.lastHumanUserText([]), "");
    assert.equal(rewind.lastHumanUserText(null), "");
  });
});
