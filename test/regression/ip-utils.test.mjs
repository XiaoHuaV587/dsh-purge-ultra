/**
 * IP / 命名工具（原 lib/redteam/ip-utils.js 完全没有测试）。
 *
 * 这些函数直接决定资产归属、网段分组、目录名与知识库 code，
 * 一个"静默返回 0 / 拼出四不像 CIDR"就能让整张面板分组错位，所以边界必须钉住。
 *
 * 跑法：node --test test/regression/ip-utils.test.mjs
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ip = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "ip-utils.js")).href);

describe("ipToInt：非法地址返回 null，不许回绕", () => {
  test("正常 IPv4 转整数", () => {
    assert.equal(ip.ipToInt("1.2.3.4"), 16909060);
    assert.equal(ip.ipToInt(" 10.0.0.1 "), 167772161);
  });

  test("越界/缺段/垃圾输入一律 null（以前 256 会被静默算错）", () => {
    assert.equal(ip.ipToInt("256.1.1.1"), null);
    assert.equal(ip.ipToInt("999.999.999.999"), null);
    assert.equal(ip.ipToInt("1.2.3"), null);
    assert.equal(ip.ipToInt("abc"), null);
    assert.equal(ip.ipToInt(""), null);
    assert.equal(ip.ipToInt(null), null);
  });
});

describe("isIpv6：严格校验", () => {
  test("合法写法", () => {
    for (const v of ["::1", "2001:db8::1", "1:2:3:4:5:6:7:8", "[::1]", "::ffff:192.168.1.1"]) {
      assert.equal(ip.isIpv6(v), true, v);
    }
  });

  test("非法写法：多 :: / 超长组 / 方括号不配对 / 纯 IPv4", () => {
    for (const v of ["a::b::c", "12345::", "[::1", "::1]", "192.168.1.1", "", "1:2:3:4:5:6:7:8:9"]) {
      assert.equal(ip.isIpv6(v), false, v);
    }
  });

  test("IPv4-mapped 里 IPv4 段越界也拒绝", () => {
    assert.equal(ip.isIpv6("::ffff:300.1.1.1"), false);
  });
});

describe("expandIpv6 / cidrOf", () => {
  test("缩写展开成 8 组", () => {
    assert.deepEqual(ip.expandIpv6("2001:db8::1"), ["2001", "db8", "0", "0", "0", "0", "0", "1"]);
    assert.equal(ip.expandIpv6("::").length, 8);
  });

  test("IPv4 → /24，IPv6 → /64，认不出返回原文", () => {
    assert.equal(ip.cidrOf("10.0.0.5"), "10.0.0.0/24");
    assert.equal(ip.cidrOf("2001:db8::1"), "2001:db8:0:0::/64");
    assert.equal(ip.cidrOf("not-an-ip"), "not-an-ip");
  });
});

describe("scopeOfIp：内外网判定", () => {
  test("内网段", () => {
    for (const v of ["10.1.2.3", "192.168.1.1", "127.0.0.1", "169.254.1.1", "172.16.0.1", "172.31.255.254", "100.64.0.1"]) {
      assert.equal(ip.scopeOfIp(v), "internal", v);
    }
  });

  test("外网段（含 172.32 与 100.128 这两个易错边界）", () => {
    for (const v of ["8.8.8.8", "172.32.0.1", "172.15.0.1", "100.128.0.1"]) {
      assert.equal(ip.scopeOfIp(v), "external", v);
    }
  });

  test("IPv6 ULA/链路本地算内网，公网 IPv6 算外网", () => {
    assert.equal(ip.scopeOfIp("fd00::1"), "internal");
    assert.equal(ip.scopeOfIp("fc00::1"), "internal");
    assert.equal(ip.scopeOfIp("fe80::1"), "internal");
    assert.equal(ip.scopeOfIp("fe8f::1"), "internal");
    assert.equal(ip.scopeOfIp("2001:db8::1"), "external");
  });

  test("IPv4-mapped 剥壳后按 IPv4 判", () => {
    assert.equal(ip.scopeOfIp("::ffff:192.168.1.1"), "internal");
    assert.equal(ip.scopeOfIp("::FFFF:8.8.8.8"), "external");
  });
});

describe("slugify：字面连字符与分隔符不能撞成同一个 id", () => {
  test("'ACME 集团' 与 'acme-集团' 得到不同 slug（历史碰撞 bug）", () => {
    assert.equal(ip.slugify("ACME 集团"), "acme-集团");
    assert.equal(ip.slugify("acme-集团"), "acme_集团");
    assert.notEqual(ip.slugify("ACME 集团"), ip.slugify("acme-集团"));
  });

  test("legacySlugify 保持旧口径（升级回退用）", () => {
    assert.equal(ip.legacySlugify("ACME 集团"), "acme-集团");
    assert.equal(ip.legacySlugify("  Test__Name  "), "test-name");
  });

  test("空名给时间戳兜底，不产出空目录名", () => {
    assert.match(ip.slugify(""), /^engagement-\d+$/);
    assert.match(ip.slugify("!!!", ""), /^engagement-\d+$/);
  });
});

describe("slugTarget / slugPoc / defaultPocFilename", () => {
  test("IP/URL/空值归一", () => {
    assert.equal(ip.slugTarget("10.0.0.5:8080"), "10.0.0.5");
    assert.equal(ip.slugTarget("http://Example.com:8080/a?b=1"), "Example.com");
    assert.equal(ip.slugTarget("10.0.0.0/24"), "10.0.0.0_24");
    assert.equal(ip.slugTarget(""), "unknown");
    assert.equal(ip.slugTarget("***"), "unknown");
  });

  test("标题里已含 CVE 时不再重复拼", () => {
    const code = ip.slugPoc("CVE-2023-21839 反序列化", "CVE-2023-21839");
    assert.equal((code.match(/cve-2023-21839/g) || []).length, 1, code);
  });

  test("中文标题保留、空标题兜底", () => {
    assert.match(ip.slugPoc("某系统 命令执行", ""), /某系统/);
    assert.match(ip.slugPoc("", ""), /^poc-\d+$/);
  });

  test("语言 → 扩展名映射", () => {
    assert.equal(ip.defaultPocFilename("x", "script", "python"), "poc.py");
    assert.equal(ip.defaultPocFilename("x", "script", "Bash"), "poc.sh");
    assert.equal(ip.defaultPocFilename("x", "template", "unknown"), "poc.yaml");
    assert.equal(ip.defaultPocFilename("x", "script", "unknown"), "poc.txt");
  });
});
