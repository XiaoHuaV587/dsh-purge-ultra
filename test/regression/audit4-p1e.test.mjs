import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
/** @returns {string} */
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "dshp-a4p1e-"));
/** @param {string} rel */
const imp = (rel) => import(pathToFileURL(path.join(HERE, rel)).href);
/** @param {string} rel @returns {string} */
const src = (rel) => fs.readFileSync(path.join(HERE, rel), "utf8");

/* ---------- P1 active-scan：/16 截断要能看见 ---------- */
test("active-scan：比 /24 宽的 CIDR 必须标 truncated 并列出原输入", async () => {
  const { resolveTargets } = await imp("lib/redteam/active-scan.js");
  const r = await resolveTargets("10.1.0.0/16");
  assert.equal(r.ips.length, 256, "只扫第一个 /24");
  assert.equal(r.truncated, true, "截断了却报 false");
  assert.deepEqual(r.truncatedCidrs, ["10.1.0.0/16"]);
  const r2 = await resolveTargets("10.1.2.0/24");
  assert.equal(r2.truncated, false, "/24 不该算截断");
});

test("active-scan：IPv6 的 segment_cidr 与 store 的 cidrOf 同口径（/64）", async () => {
  const { cidrOf24 } = await imp("lib/redteam/active-scan.js");
  const { cidrOf } = await imp("lib/redteam/ip-utils.js");
  for (const ip of ["2001:db8:1:2:3:4:5:6", "fe80::1", "2001:db8::"]) {
    assert.equal(cidrOf24(ip), cidrOf(ip), `IPv6 ${ip} 的段口径与 store 不一致`);
    assert.match(cidrOf24(ip), /\/64$/);
  }
  assert.equal(cidrOf24("10.1.2.3"), "10.1.2.0/24");
});

test("active-scan：timeout<220ms 时开放端口仍要报 open", async (t) => {
  const { tcpScan } = await imp("lib/redteam/active-scan.js");
  const srv = net.createServer((s) => s.end("hello\n"));
  /** @type {Promise<void>} */
  const listening = new Promise((res) => srv.listen(0, "127.0.0.1", res));
  await listening;
  const port = /** @type {import('node:net').AddressInfo} */ (srv.address()).port;
  try {
    const r = await tcpScan({ targets: ["127.0.0.1"], ports: String(port), timeout: 100 });
    assert.equal(r.ok, true);
    assert.equal(r.results.length, 1, "连上了却被空闲超时判成关闭");
    assert.equal(r.results[0].open, true);
  } finally {
    /** @type {Promise<void>} */
    const closing = new Promise((res) => srv.close(/** @type {(err?:Error)=>void} */ (res)));
    await closing;
  }
});

test("active-scan：调用方不能注入已解析目标来跳过输入解析", async () => {
  const { tcpScan } = await imp("lib/redteam/active-scan.js");
  const r = await tcpScan({
    targets: [],
    ports: "1",
    resolved: { ips: ["127.0.0.1"], errors: [] },
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /没有可扫描的目标/);
});

/* ---------- P1 platform-config：BOM 与空目录 ---------- */
test("platform-config：带 UTF-8 BOM 的 config.json 不能被当成空配置", async () => {
  const { loadPlatformConfig } = await imp("lib/redteam/platform-config.js");
  const root = tmp();
  fs.writeFileSync(path.join(root, "config.json"),
    "\uFEFF" + JSON.stringify({ platform: "linux", toolkitDir: "/opt/tk", tools: { nmap: "/usr/bin/nmap" } }), "utf8");
  const cfg = loadPlatformConfig(root);
  assert.equal(cfg.platform, "linux");
  assert.equal(cfg.toolkitDir, "/opt/tk");
  assert.equal(cfg.tools.nmap, "/usr/bin/nmap");
});

test("platform-config：scanFolderForTools 空参数直接拒绝，不扫 cwd", async () => {
  const { scanFolderForTools } = await imp("lib/redteam/platform-config.js");
  assert.equal(scanFolderForTools("").ok, false);
  assert.match(scanFolderForTools("").error, /未指定/);
  assert.equal(scanFolderForTools(undefined).ok, false);
  assert.equal(scanFolderForTools("   ").ok, false);
});

/* ---------- P1 poc-import：去重键与 store 净化一致 ---------- */
test("poc-import：normalizePocCode 与 store 的净化规则一致", async () => {
  const { normalizePocCode } = await imp("lib/redteam/poc-import.js");
  // store.savePoc: raw.replace(/[^\w.\u4e00-\u9fa5-]+/g,'-').replace(/^[.-]+/,'')
  assert.equal(normalizePocCode("cve/2024 1234", "x", ""), "cve-2024-1234");
  assert.equal(normalizePocCode("-.-abc", "x", ""), "abc");
  /* 空 code 必须与 store 的 slugPoc 对齐（r6 复核修正：旧期望是另一套手写 slug）。 */
  assert.equal(normalizePocCode("", "Apache Path Traversal", "CVE-2021-41773"),
    "cve-2021-41773-apache-path-traversal");
  // 两个不同原始 code 净化后相同 → 必须被认成同一个（否则重复导入）
  assert.equal(normalizePocCode("a b", "x", ""), normalizePocCode("a  b", "x", ""));
});

/* ---------- P1 report-replay：curl 带上 headers ---------- */
test("report-replay：buildCurlCommand 保留 Authorization 与 Content-Type", async () => {
  const { buildCurlCommand } = await imp("lib/redteam/report-replay.js");
  const cmd = buildCurlCommand({
    url: "http://10.0.0.5:8080/api/v1",
    method: "POST",
    headers: { Authorization: "Bearer abc", "Content-Type": "application/json" },
    data: '{"a":1}',
  });
  assert.ok(cmd.includes("-H 'Authorization: Bearer abc'"), cmd);
  assert.ok(cmd.includes("-H 'Content-Type: application/json'"), cmd);
  assert.ok(cmd.includes("-X POST"));
  // 数组形态（抓包器常用 {name,value} 或 "K: V"）
  const cmd2 = buildCurlCommand({ url: "http://h/x", headers: [{ name: "X-Token", value: "t1" }, "Accept: */*"] });
  assert.ok(cmd2.includes("-H 'X-Token: t1'"), cmd2);
  assert.ok(cmd2.includes("-H 'Accept: */*'"), cmd2);
  // 引号转义
  const cmd3 = buildCurlCommand({ url: "http://h/x", headers: { "X-Q": "a'b" } });
  assert.ok(cmd3.includes("-H 'X-Q: a'\\''b'"), cmd3);
});

/* ---------- P1 store-core：发现时间线 ---------- */
test("store-core：discovered_at 为空串时回落到 first_seen，且按本地日期分桶", async () => {
  const { RedteamStore } = await imp("lib/redteam/store-core.js");
  const st = new RedteamStore(path.join(tmp(), "h"));
  const id = st.openEngagement("时间线", ["10.0.0.0/8"]).id;
  const db = st.db(id);
  // 直接写库：一条 discovered_at=''，一条 UTC 深夜（本地是次日）
  db.prepare("INSERT INTO asset(segment_cidr, ip, ip_int, state, first_seen, last_seen, discovered_at) VALUES('10.0.0.0/24','10.0.0.9',0,'live','2026-11-20T01:00:00.000Z','2026-11-20T01:00:00.000Z','')").run();
  const tl = st.discoveryTimeline(id, {});
  const emptyBucket = tl.days.find((/** @type {{day:string}} */ d) => d.day === "(未知时间)");
  assert.equal(emptyBucket, undefined, "空 discovered_at 不该落进未知时间");
  assert.ok(tl.days.some((/** @type {{day:string}} */ d) => d.day === "2026-11-20"), JSON.stringify(tl.days));
  assert.equal(tl.span.first, "2026-11-20T01:00:00.000Z");
  st.close();
});

test("store-core：addVuln 幂等更新不绕过 status 校验", async () => {
  const { RedteamStore } = await imp("lib/redteam/store-core.js");
  const st = new RedteamStore(path.join(tmp(), "h2"));
  const id = st.openEngagement("状态", ["10.0.0.0/8"]).id;
  const first = st.addVuln(id, { title: "同一个洞", severity: "high", status: "confirmed", cve: "CVE-2020-1" });
  const second = st.addVuln(id, { title: "同一个洞", severity: "high", status: "瞎写的状态", cve: "CVE-2020-1" });
  assert.equal(second.updated, true);
  const row = st.db(id).prepare("SELECT status FROM vuln WHERE id = ?").get(first.id);
  assert.equal(row.status, "confirmed", "非法 status 覆盖了合法值");
  const third = st.addVuln(id, { title: "同一个洞", severity: "high", status: "exploited", cve: "CVE-2020-1" });
  assert.equal(third.updated, true);
  assert.equal(st.db(id).prepare("SELECT status FROM vuln WHERE id = ?").get(first.id).status, "exploited");
  st.close();
});

test("store-core：报告不再被 1000 条上限截断", async () => {
  const { RedteamStore } = await imp("lib/redteam/store-core.js");
  const st = new RedteamStore(path.join(tmp(), "h3"));
  const id = st.openEngagement("大库", ["10.0.0.0/8"]).id;
  const db = st.db(id);
  const ins = db.prepare("INSERT INTO vuln(title, severity, status, found_at) VALUES(?,?,?,?)");
  for (let i = 0; i < 1005; i += 1) ins.run("洞 " + i, "high", "confirmed", "2026-11-01T00:00:00.000Z");
  const all = st.listVulns(id, { all: true });
  assert.equal(all.items.length, 1005, "all:true 仍然被截断");
  const rep = st.report(id, {});
  assert.ok(rep.markdown.includes("漏洞 1005 个"), "报告只收了 " + (rep.markdown.match(/漏洞 (\d+) 个/) || [])[1]);
  const rt = st.reportTargets(id, {});
  assert.equal(rt.totals.vulns, 1005, "reportTargets 也截断了");
  assert.equal(rt.totals.filteredOut, 0, "filteredOut 也该是 0（1000 上限造成的假数）");
  st.close();
});

/* ---------- P1 源码级断言（纯函数未导出 / 依赖宿主） ---------- */
test("preset-composition：`key: # 备注` 必须解析成 null", () => {
  const s = src("lib/redteam/preset-composition.js");
  assert.match(s, /value.startsWith\("#"\)/, "纯注释取值仍会被当成字符串");
});

test("redteam/index：派活约束按转义形式识别，不重复插入", () => {
  const s = src("lib/redteam/index.js");
  assert.match(s, /markEscaped/, "没认模板里的 \\` 形式");
  assert.match(s, /next.includes\(markEscaped\)/);
  const tmpl = src("presets/redteam/agent.cordis.yml");
  assert.ok(tmpl.includes("**必须用原生 \\`subagent\\` 工具派活**"), "模板形式变了，需同步");
});

test("redteam/index：替换锚点块时保留用户自己加的行", () => {
  const s = src("lib/redteam/index.js");
  assert.match(s, /const userLines = currentBlock/, "整段替换，用户内容会被删");
  assert.match(s, /text.slice\(0, bounds.start\) \+ rendered \+ keepUser/);
});

test("tools：resolveRootSession 不再读不存在的 cur.store 就放弃", () => {
  const s = src("lib/redteam/tools.js");
  assert.match(s, /cur\.parentSession/);
  assert.match(s, /header\.rootSession/);
  // 旧写法（直接 const store = cur.store 后就判 undefined 退出）必须消失
  assert.ok(!/const store = cur\.store\n/.test(s));
});

test("score-rules：裸 IPv6 不按 :\\d+ 剥端口", () => {
  const s = src("lib/redteam/score-rules.js");
  assert.match(s, /isIpv6\(authority\)/, "IPv6 仍会被当成 host:port");
  assert.match(s, /bracketed/);
});

test("skill-availability：非 Windows 认无扩展名可执行文件", () => {
  const s = src("lib/redteam/skill-availability.js");
  assert.match(s, /winHost/, "仍然只认 .exe/.cmd/.bat");
  assert.match(s, /mode & 0o111/);
  assert.match(s, /hasAnyExtension/);
});

test("skill-fixes：要写凭据的提示不能再用 --yes", () => {
  const s = src("lib/redteam/skill-fixes.js");
  assert.match(s, /const SETUP_ASK = 'bash \$DSH_HOME\/redteam\/setup\.sh'/);
  assert.ok(!/跑 `' \+ SETUP \+ '` 引导写入/.test(s), "还在让用户用 --yes 写 VPS 配置");
  assert.ok(!/SETUP \+ '`（脚本代写并当场校验）/.test(s));
});

test("ui：agentsStatus 的 used 按单会话算，不把多靶标加总", () => {
  const s = src("lib/redteam/ui.js");
  assert.match(s, /const runningByParent = new Map\(\)/);
  assert.match(s, /used, free: Math\.max\(max - used, 0\)/);
});

test("ui：exportBackups 索引没写成不能回 ok", () => {
  const s = src("lib/redteam/ui.js");
  assert.match(s, /indexWritten = r\.indexWritten !== false/);
  assert.match(s, /ok: errs === 0 && indexWritten/);
});

test("ui：devLinked 判软链/实体位置，不看 package.json 在不在", () => {
  const s = src("lib/redteam/ui.js");
  assert.match(s, /realpathSync\(installedDir\)/);
  assert.match(s, /realInstalled\.startsWith\(realProfile \+ sep\)/);
  assert.ok(!/const devLinked = declared === null && !existsSync\(join\(installedDir, 'package\.json'\)\)/.test(s));
});

test("ui：平台配置读 ctx.redteam.root", () => {
  const s = src("lib/redteam/ui.js");
  assert.match(s, /let uiDataRoot = ''/);
  assert.match(s, /loadPlatformConfig\(platformRoot\(\)\)/);
  assert.ok(!/loadPlatformConfig\(redteamRoot\(\)\)/.test(s));
});

test("role-section：支持自定义数据根", () => {
  const s = src("lib/redteam/role-section.js");
  assert.match(s, /export function setRoleRoot\(root\)/);
  assert.match(s, /const root = roleRoot\(\)/);
  assert.match(s, /join\(roleRoot\(\), 'engagements'/);
});

/* ---------- P1 setup.sh 三条 ---------- */
test("setup.sh：fscan 下完要解压 + 赋权 + 改名", () => {
  const s = src("scripts/redteam-setup.sh");
  assert.match(s, /unzip -o -q fscan\.zip/, "fscan.zip 仍然不解压");
  assert.match(s, /chmod \+x "\$\{BIN\[fscan\]\}"/);
  assert.match(s, /mv -f "\$cand" "\$\{BIN\[fscan\]\}"/, "解出的名字没归一成 fscan");
});

test("setup.sh：chisel 的 mv 不能是自己到自己", () => {
  const s = src("scripts/redteam-setup.sh");
  assert.match(s, /\[ "\$TK\/chisel\/chisel" = "\$\{BIN\[chisel\]\}" \] \|\| mv -f/);
  assert.ok(!/gunzip -f "\$(?:TK)?\/chisel\/chisel\.gz" && mv -f "\$\{BIN\[chisel\]\}" \$\{/i.test(s));
});

test("setup.sh：VPS 地址拆成 HOST + USER，不写 user@ip", () => {
  const s = src("scripts/redteam-setup.sh");
  assert.match(s, /NEW_USER="\$\{NEW_HOST%%@\*\}"/);
  assert.match(s, /NEW_HOST="\$\{NEW_HOST#\*@\}"/);
  assert.match(s, /env_set REDTEAM_VPS_USER "\$NEW_USER"/);
});
