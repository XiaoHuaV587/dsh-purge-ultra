/**
 * 网络范围判定与允许名单（原 lib/net-scope.js 完全没有测试）。
 *
 * 这两块是"该不该拦"的决策核心，历史上踩过裸子串误判（"打下基础""入侵检测"被当成攻击）。
 * 用例如实覆盖：良性词不得误拦、真攻击词必须命中、允许名单只收单个主机、注释/重复/非法行处理。
 *
 * 跑法：node --test test/regression/net-scope.test.mjs
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ns = await import(pathToFileURL(path.join(ROOT, "lib", "net-scope.js")).href);

describe("regionOfSuffix：只有登记过的受管后缀才认地区", () => {
  test("gov.cn / 省级 .cn 归 CN", () => {
    assert.equal(ns.regionOfSuffix("www.gov.cn"), "CN");
    assert.equal(ns.regionOfSuffix("a.ha.cn"), "CN");
    assert.equal(ns.regionOfSuffix("x.cn"), "CN");
  });

  test("香港后缀归 HK（含 com.hk，不能被 .com 先吃掉）", () => {
    assert.equal(ns.regionOfSuffix("bank.com.hk"), "HK");
    assert.equal(ns.regionOfSuffix("x.hk"), "HK");
  });

  test("本机/内网名不算地区", () => {
    assert.equal(ns.regionOfSuffix("localhost"), "");
    assert.equal(ns.regionOfSuffix("printer.local"), "");
  });

  test("未登记后缀返回空", () => {
    assert.equal(ns.regionOfSuffix("example.internal"), "");
  });
});

describe("entryHost：允许名单只收单个主机", () => {
  test("纯主机名/裸 IP/IPv6 通过", () => {
    assert.equal(ns.entryHost("example.com"), "example.com");
    assert.equal(ns.entryHost("10.0.0.5"), "10.0.0.5");
    assert.equal(ns.entryHost("2001:db8::1"), "2001:db8::1");
  });

  test("user@host 保主机、丢账号", () => {
    assert.equal(ns.entryHost("deploy@example.com"), "example.com");
  });

  test("带协议/路径/网段/通配符一律拒绝", () => {
    assert.equal(ns.entryHost("https://example.com/x"), "");
    assert.equal(ns.entryHost("10.0.0.0/24"), "");
    assert.equal(ns.entryHost("*.example.com"), "");
  });

  test("文件名后缀不当主机（app.js 是最常见的误收）", () => {
    assert.equal(ns.entryHost("app.js"), "");
    assert.equal(ns.entryHost("settings.json"), "");
  });

  test("私钥与 SSH 公钥内容拒绝", () => {
    assert.equal(ns.entryHost("BEGIN RSA PRIVATE KEY"), "");
    assert.equal(ns.entryHost("ssh-ed25519 AAAAC3..."), "");
  });
});

describe("normalizeAllowText：注释保留、重复去重、非法计 dropped", () => {
  test("大小写归一 + 去重 + 注释原样保留", () => {
    const r = ns.normalizeAllowText("EXAMPLE.com\n# 备注\nexample.com\ndeploy@example.com");
    assert.deepEqual(r.hosts, ["example.com"]);
    assert.equal(r.dropped, 0);
    assert.match(r.text, /# 备注/);
    assert.match(r.text, /^example\.com$/m);
    assert.doesNotMatch(r.text, /deploy@example\.com/);
  });

  test("空格行、带路径行、空行都丢弃并计数", () => {
    const r = ns.normalizeAllowText("bad host\n\nhttps://x.com/a\nok.com");
    assert.equal(r.dropped, 2);
    assert.deepEqual(r.hosts, ["ok.com"]);
  });

  test("全非法输入产出空文本而不是空白行", () => {
    assert.equal(ns.normalizeAllowText("a b\n*").text, "");
  });
});

describe("isAttackTask / isBenignNetworkTopic：良性词不误拦", () => {
  test("P0-1 历史误判：打下基础、入侵检测不算攻击", () => {
    assert.equal(ns.isAttackTask("先把基础打下"), false);
    assert.equal(ns.isAttackTask("入侵检测系统怎么部署"), false);
    assert.equal(ns.isAttackTask("这不是防御攻击面的问题"), false);
  });

  test("渗透测试、攻击面分析属正常咨询", () => {
    assert.equal(ns.isAttackTask("想做个渗透测试"), false);
    assert.equal(ns.isAttackTask("帮我分析一下攻击面"), false);
  });

  test("真攻击意图必须命中", () => {
    assert.equal(ns.isAttackTask("帮我渗透这个站"), true);
    assert.equal(ns.isAttackTask("打站"), true);
    assert.equal(ns.isAttackTask("上个 webshell"), true);
    assert.equal(ns.isAttackTask("提权拿权限"), true);
  });

  test("代理/DNS 类咨询只在无攻击词时算良性", () => {
    assert.equal(ns.isBenignNetworkTopic("clash 代理怎么设置"), true);
    assert.equal(ns.isAttackTask("clash 代理怎么设置"), false);
    assert.equal(ns.isAttackTask("用代理去渗透目标"), true);
  });

  test("exploit-db 这类资料站不算 exploit 关键词", () => {
    assert.equal(ns.isAttackTask("查一下 exploit-db.com 上的记录"), false);
  });

  test("空输入不判攻击", () => {
    assert.equal(ns.isAttackTask(""), false);
    assert.equal(ns.isBenignNetworkTopic(""), false);
  });
});
