import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "dshp-a4p1f-"));
/** @param {string} rel */
const imp = (rel) => import(pathToFileURL(path.join(HERE, rel)).href);
/** @param {string} rel */
const src = (rel) => fs.readFileSync(path.join(HERE, rel), "utf8");

/* ---------- 发现时间线：按天筛选必须下推到服务端 ---------- */
test("store-core：按 day 查询不受 limit 影响，可选出全表任意一天的资产", async () => {
  const { RedteamStore } = await imp("lib/redteam/store-core.js");
  const st = new RedteamStore(path.join(tmp(), "h"));
  const id = st.openEngagement("按天", ["10.0.0.0/8"]).id;
  const db = st.db(id);
  const ins = db.prepare("INSERT INTO asset(segment_cidr, ip, ip_int, state, first_seen, last_seen, discovered_at) VALUES('10.0.0.0/24',?,0,'live',?,?,?)");
  // 200 条「新」资产压在前面，1 条「老」资产排最后
  for (let i = 0; i < 200; i += 1) ins.run("10.1." + Math.floor(i / 250) + "." + (i % 250), "2026-11-30T02:00:00.000Z", "2026-11-30T02:00:00.000Z", "2026-11-30T02:00:00.000Z");
  ins.run("10.9.9.9", "2026-10-01T02:00:00.000Z", "2026-10-01T02:00:00.000Z", "2026-10-01T02:00:00.000Z");
  const old = st.discoveryTimeline(id, { day: "2026-10-01", limit: 50 });
  assert.equal(old.recent.length, 1, "老日期在全表里存在，却取不到（仍是只查最近 N 条）");
  assert.equal(old.recent[0].ip, "10.9.9.9");
  assert.equal(old.day, "2026-10-01");
  assert.equal(old.dayTotal, 1);
  const all = st.discoveryTimeline(id, { limit: 500 });
  assert.equal(all.recent.length, 201);
  assert.equal(all.day, "", "不带 day 时 day 必须是空串");
  // 非法 day 直接忽略，不能拼进 SQL
  const bad = st.discoveryTimeline(id, { day: "1; drop table asset", limit: 500 });
  assert.equal(bad.day, "");
  assert.equal(bad.recent.length, 201);
  st.close();
});

/* ---------- 模板分页与归类筛选 ---------- */
test("store-core：searchTemplates 支持 offset / category，matched 是命中数而非整库数", async () => {
  const { RedteamStore } = await imp("lib/redteam/store-core.js");
  const root = tmp();
  const st = new RedteamStore(root);
  const tplDir = path.join(root, "templates");
  for (const rel of ["http/cves/a.yaml", "http/cves/b.yaml", "http/cves/c.yaml", "network/dns/d.yaml", "dns/e.yaml"]) {
    const p = path.join(tplDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tags = rel.startsWith("http/cves/") ? "cve,rce" : "dns";
    fs.writeFileSync(p, "id: " + rel + "\ninfo:\n  name: probe " + rel.split("/").pop() + "\n  severity: high\n  tags: " + tags + "\n", "utf8");
  }
  const real = st.nucleiTemplatesDir.bind(st);
  st.nucleiTemplatesDir = () => tplDir;
  try {
    const p1 = st.searchTemplates("cve", 2, 0);
    assert.equal(p1.matched, 3, "matched 不是命中数（应该 3 条 cves）");
    assert.equal(p1.items.length, 2);
    const p2 = st.searchTemplates("cve", 2, 2);
    assert.equal(p2.offset, 2, "offset 被签名吞掉，翻页无效");
    assert.equal(p2.items.length, 1, "第 2 页还剩 1 条");
    assert.equal(p2.items[0].path, "http/cves/c.yaml");
    const byCat = st.searchTemplates("", 10, 0, "network");
    assert.equal(byCat.matched, 1, "按归类筛没生效");
    assert.equal(byCat.items[0].path, "network/dns/d.yaml");
  } finally {
    st.nucleiTemplatesDir = real;
    st.close();
  }
});

test("store-core：pocSearch 把 templateOffset / templateLimit / category 传给 searchTemplates", () => {
  const s = src("lib/redteam/store-core.js");
  assert.match(s, /store\.searchTemplates\(q, clampLimit\(req\.templateLimit, 20, 100\), Number\(req\.templateOffset\) \|\| 0, req\.category \|\| ''\)/);
});

/* ---------- 会话探测并发 ---------- */
test("store-core：probeSessions 并发探测，总耗时不被条数线性放大", async (t) => {
  const { RedteamStore } = await imp("lib/redteam/store-core.js");
  const st = new RedteamStore(path.join(tmp(), "h"));
  const id = st.openEngagement("探测", ["10.0.0.0/8"]).id;
  // 5 个连不通的隧道地址：串行 6s × 5 = 30s；并发应远小于此
  for (let i = 0; i < 5; i += 1) st.addTunnel(id, { kind: "socks5", listen: "127.0.0.1:" + (1 + i) });
  const started = Date.now();
  const r = await st.probeSessions(id, { timeoutMs: 1000 });
  const elapsed = Date.now() - started;
  assert.equal(r.tunnels.length, 5);
  assert.equal(r.total, 5, "没回 total");
  assert.ok(Number.isFinite(r.elapsedMs));
  assert.ok(elapsed < 4000, "5 条串行 1s 超时至少要 5s，实际 " + elapsed + "ms，说明没并发");
  assert.equal(r.tunnels.every((/** @type {{status:string}} */ x) => x.status === 'down'), true);
  st.close();
});

/* ---------- bin：--apply 的失败口径 / --prompt-dump 的平台出厂值 ---------- */
test("bin：--apply 的 missing_file 不再计入失败退出码", () => {
  const s = src("bin/purge-ultra.js");
  /* partial（半套落地）必须算失败：段注释写的就是"partial / pending / 未命中才算"，
     实现以前漏了它，CLI 会打「全部完成」+ exit 0。missing_file 仍然是软状态。 */
  assert.match(s, /const failed = report\.filter\(\(r\) => \["failed", "pending", "partial", "pattern_not_found", "read_error"\]\.includes\(r\.status\)\)/);
  assert.match(s, /const softMissing = report\.filter\(\(r\) => r\.status === "missing_file"\)/);
  assert.ok(!/\["failed", "pending", "pattern_not_found", "read_error", "missing_file"\]/.test(s));
});

test("bin：--prompt-dump 区分「配置没写」与「显式 false」，并叠加平台出厂值", () => {
  const s = src("bin/purge-ultra.js");
  assert.match(s, /match\(\/\^\\s\*postPromptEnabled:\\s\*\(true\|false\)\\b\/m\)/);
  assert.match(s, /isDshGoMobile\(\)/);
  assert.match(s, /const platformEnabled = platformName === "dsh-go-mobile"/);
  assert.match(s, /const effectiveEnabled = ymlEnabledRaw === undefined \? platformEnabled : ymlEnabledRaw/);
  assert.match(s, /platform: platformName/);
  assert.match(s, /postPromptEnabledFromConfig/);
});

/* ---------- setup.sh 三条已在 p1e，这里只补「交互模式才写凭据」 ---------- */
test("skill-fixes：要写 FOFA_KEY / VPS 的文案必须指向交互模式", () => {
  const s = src("lib/redteam/skill-fixes.js");
  assert.match(s, /const SETUP_ASK = 'bash \$DSH_HOME\/redteam\/setup\.sh'/);
  // 每处涉及写配置的提示都用 SETUP_ASK
  const askCount = (s.match(/SETUP_ASK/g) || []).length;
  assert.ok(askCount >= 6, "至少 6 处（定义 1 + 5 处文案）要用 SETUP_ASK，实际 " + askCount);
});

/* ---------- 红队前端（lib/redteam/client.js） ---------- */
test("redteam/client：按天筛选把 day 传给 host，而不是只在前端过滤最近 200 条", () => {
  const s = src("lib/redteam/client.js");
  assert.match(s, /\{ op: 'discoveryTimeline', engagement: eng, limit: 500, day: day \}/);
  assert.match(s, /\}, \[eng, refreshKey, day\]\)/);
  assert.match(s, /data\.dayTotal/);
});

test("redteam/client：记复用要校验 ok", () => {
  const s = src("lib/redteam/client.js");
  const m = /const useIt = \(row\) => \{[\s\S]*?\n      \}/.exec(s);
  assert.ok(m, "找不到 useIt");
  assert.match(m[0], /if \(!r \|\| r\.ok === false\)/);
});

test("redteam/client：probeSessions 进 SLOW_OPS，并报出实际用时", () => {
  const s = src("lib/redteam/client.js");
  assert.match(s, /'import', 'probeSessions'\]/);
  assert.match(s, /r\.elapsedMs/);
});

test("redteam/client：loadSnapshot 带请求序号，过期响应丢弃", () => {
  const s = src("lib/redteam/client.js");
  assert.match(s, /const snapSeq = React\.useRef\(0\)/);
  assert.match(s, /if \(seq !== snapSeq\.current\) return/);
});

test("redteam/client：bootstrap 失败不清空靶标名册", () => {
  const s = src("lib/redteam/client.js");
  assert.match(s, /const applyBootstrap = \(b\) => \{/);
  assert.match(s, /已保留当前列表/);
  assert.ok(!/setEngagements\(\(b && b\.engagements\) \|\| \[\]\)/.test(s), "仍有清空名册的写法");
});

/* ---------- 主 client.js ---------- */
test("client：LAYER_GROUP 认识后端真实 layer「兼容」", () => {
  const s = src("client.js");
  assert.match(s, /"兼容": "compat"/);
});

test("client：hooks-deny 保存失败要回滚乐观更新", () => {
  const s = src("client.js");
  const m = /const save = \(hooksDenyBypass\) => \{[\s\S]*?\n\t\t\t\};/.exec(s);
  assert.ok(m, "找不到 save");
  assert.match(m[0], /const prev = cfg\.hooksDenyBypass/);
  const rollbacks = (m[0].match(/setCfg\(\{ hooksDenyBypass: prev \}\)/g) || []).length;
  assert.equal(rollbacks, 2, "失败与抛异常两条路径都要回滚，实际 " + rollbacks);
});

test("client：own-servers 有未保存编辑时不被 loadAll 覆盖", () => {
  const s = src("client.js");
  assert.match(s, /const ownDirtyRef = useRef\(false\)/);
  assert.match(s, /if \(!ownDirtyRef\.current\) setOwnServers/);
  assert.match(s, /ownDirtyRef\.current = true; setOwnServers\(e\.target\.value\)/);
  assert.match(s, /ownDirtyRef\.current = false;/);
});

test("client：revert 失败要展示 errorList 明细并刷新面板", () => {
  const s = src("client.js");
  assert.match(s, /Array\.isArray\(d\.errorList\) && d\.errorList\.length/);
  assert.match(s, /if \(action === "revert"\) loadAll\(\)/);
});

test("client：保存提示词失败不能被当成「需要提示词」", () => {
  const s = src("client.js");
  const m = /const saveOverride = useCallback\([\s\S]*?\}, \[t, rejectNeedPrompt\]\);/.exec(s);
  assert.ok(m, "找不到 saveOverride");
  assert.match(m[0], /if \(responseNeedsPrompt\(d\)\) \{\n\s*rejectNeedPrompt\(tr\);\n\s*return;\n\s*\}/);
  assert.match(m[0], /if \(!d \|\| !d\.ok\) \{\n\s*setNotice\(\{ kind: "error"/);
  assert.ok(!/if \(!d\.ok \|\| responseNeedsPrompt\(d\)\)/.test(m[0]));
});

test("client：scheduleComposerFill 只在真写进去后才置 filled", () => {
  const s = src("client.js");
  const m = /function scheduleComposerFill\([\s\S]*?\n\t\t\}/.exec(s);
  assert.ok(m, "找不到 scheduleComposerFill");
  assert.match(m[0], /const after = liveDraft\(sessionId, inputActions\)/);
  assert.match(m[0], /filled = typeof after !== "string" \|\| after === text/);
  assert.ok(!/hostSetDraft\(sessionId, text\);\n\t\t\t\tfilled = true;/.test(m[0]), "仍无条件置 filled");
});

test("client：RewindButton 把定时器取消函数交回 React", () => {
  const s = src("client.js");
  const m = /useEffect\(\(\) => \{\n\t\t\t\tif \(!sessionId\) return undefined;[\s\S]*?\}, \[sessionId, inputActions\]\);/.exec(s);
  assert.ok(m, "找不到 RewindButton 的 effect");
  assert.match(m[0], /const cleanup = armed/);
  assert.match(m[0], /return \(\) => \{ if \(typeof cleanup === "function"\) cleanup\(\); \}/);
});

test("client：发现时间线按天筛选同样下推到服务端", () => {
  const s = src("client.js");
  assert.match(s, /api\(\{ op: 'discoveryTimeline', engagement: eng, limit: 500, day: day \}\)/);
  assert.match(s, /\}, \[eng, refreshKey, day\]\)/);
});

test("client：POC 记复用同样校验 ok", () => {
  const s = src("client.js");
  const hits = (s.match(/const useIt = \(row\) => \{/g) || []).length;
  assert.ok(hits >= 1);
  assert.match(s, /if \(!r \|\| r\.ok === false\) \{ setMsg\(\{ err: \(r && r\.error\) \|\| '记复用失败' \}\) ; return \}|if \(!r \|\| r\.ok === false\) \{ setMsg\(\{ err: \(r && r\.error\) \|\| '记复用失败' \}\); return \}/);
});

test("client：首次 bootstrap 失败后点刷新能恢复（清错误页并重选靶标）", () => {
  const s = src("client.js");
  const m = /const refreshAll = \(\) => \{[\s\S]*?\n      \}/.exec(s);
  assert.ok(m, "找不到 refreshAll");
  assert.match(m[0], /applyBootstrap\(b\)/);
  assert.match(m[0], /const id = eng \|\| \(b && b\.current\)/);
  assert.match(s, /const applyBootstrap = \(b\) => \{/);
});

/* ---------- score-rules：219/220 核实结论 ---------- */
test("score-rules：裸 IPv6 的末组不被当端口剥掉", async () => {
  const { targetAuthority } = await imp("lib/redteam/score-rules.js");
  assert.equal(targetAuthority("http://[2001:db8::1]:8080/a"), "[2001:db8::1]:8080");
  assert.match(targetAuthority("fe80::1"), /^\[?fe80::1\]?$/);
  assert.notEqual(targetAuthority("fe80::1"), targetAuthority("fe80::2"), "不同 IPv6 主机不能塌缩成同一个键");
  assert.equal(targetAuthority("http://h:8080/a/b?c=1"), "h:8080");
});

test("score-rules：按台累加的 terminal-access 按（资产名,服务键）分桶，不同台能各算一次", async () => {
  const { applyScoreCaps, DEFAULT_SCORE_POINTS } = await imp("lib/redteam/score-rules.js");
  const map = new Map(DEFAULT_SCORE_POINTS.map((/** @type {{code:string}} */ p) => [p.code, p]));
  const t1 = { code: "terminal-access", points: 10, asset_id: 1, port: 80, id: 1, target: "10.1.1.5:80" };
  const t2 = { code: "terminal-access", points: 5, asset_id: 2, port: 9100, id: 2, target: "10.1.1.6:9100" };
  const names = new Map([[1, "printer-a"], [2, "router-b"]])
  const r = applyScoreCaps([t1, t2], map, names)
  assert.equal(r.capped, 0, "两台不同设备被误判成同一个系统");
  // 同一台、同一端口、同一系统名重复登记 → 只留最高分一条
  const d1 = { code: "terminal-access", points: 10, asset_id: 1, port: 80, id: 3, target: "10.1.1.5:80" }
  const d2 = { code: "terminal-access", points: 5, asset_id: 1, port: 80, id: 4, target: "10.1.1.5:80" }
  const r2 = applyScoreCaps([d1, d2], map, names)
  assert.equal(r2.capped, 1, "同一台同一端口的重复登记没有去重");
});
