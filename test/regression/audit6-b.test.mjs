/**
 * 第六轮（r6）中低危 B1–B17 的真实行为用例。
 * 每条都调用真实实现（真实临时目录/真实文件），不做源码形状断言。
 * 跑法：node --test test/regression/audit6-b.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/** @param {string} rel */
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

/** @param {string} tag */
function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh6b-${tag}-`));
}

/* 第 6 轮 C1：这两个补丁函数本身只在 win32 生效，Linux CI 上必定 skipped_not_win32。
   以前用 `if (...) return` 会静默"通过"，等于在 Ubuntu 上假装验证过 —— 改成显式 skip。 */
const WIN32_ONLY = process.platform !== "win32" ? "该补丁只在 Windows 宿主生效（Linux 返回 skipped_not_win32）" : false;

test("B2 doctor spawn 补丁：三个 marker 必须全在才算已打过，且 needle 要全局替换", { skip: WIN32_ONLY }, async () => {
  const core = await imp("lib/core.js");
  const home = tmpDir("doctor");
  const cliDir = path.join(home, "profiles", "web", "node_modules", "@linxin666", "dsh-doctor", "lib");
  fs.mkdirSync(cliDir, { recursive: true });
  const fp = path.join(cliDir, "cli.mjs");
  const SPAWN_MARK = "[dsh-kernel] doctor spawn windowsHide";
  const SPEC_MARK = "[dsh-kernel] dsh.cmd → node bin.js (no cmd.exe)";
  const STDIO_MARK = "[dsh-kernel] doctor launch stdio no-inherit";
  const spawnNeedle = 'import { spawn } from "node:child_process";';
  const specNeedle =
    'function dshSpawnSpec(binary, args, platform = process.platform) {\n' +
    '\tif (platform === "win32") {\n' +
    '\t\tif (binary.toLowerCase().endsWith(".cmd") || binary.toLowerCase().endsWith(".bat")) return {\n' +
    '\t\t\tcommand: "cmd.exe",\n' +
    '\t\t\targs: windowsCmdShimArgs(binary, args),\n' +
    '\t\t\twindowsVerbatimArguments: true\n' +
    '\t\t};';
  const stdioNeedle =
    'const child = spawnDsh(realDsh, options.argv, {\n' +
    '\t\tstdio: [\n' +
    '\t\t\t"inherit",\n' +
    '\t\t\t"inherit",\n' +
    '\t\t\t"pipe"\n' +
    '\t\t],';
  /* spawnNeedle 出现两次：只 replace 第一处的话第二处永远没补。 */
  const src = `${spawnNeedle}\n${spawnNeedle}\n${specNeedle}\n}\n${stdioNeedle}\n`;
  fs.writeFileSync(fp, src, "utf8");
  try {
    const r = core.silenceDoctorSpawnFlash(home);
    assert.equal(r, "patched");
    const after = fs.readFileSync(fp, "utf8");
    assert.equal(after.split(SPAWN_MARK).length - 1, 2, "两处 spawn needle 都要替换");
    assert.ok(after.includes(SPEC_MARK));
    assert.ok(after.includes(STDIO_MARK));
    assert.equal(after.includes("\t\t\t\"inherit\","), false, "stdio 的 inherit 必须替换掉");
    /* 再跑一次应当幂等（三个 marker 全在才算 already）。 */
    assert.equal(core.silenceDoctorSpawnFlash(home), "already");
    /* 只补了一半的状态：三个 marker 只有第一个在，其余两个 needle 还在。 */
    fs.writeFileSync(fp, `// ${SPAWN_MARK}\n${specNeedle}\n}\n${stdioNeedle}\n`, "utf8");
    const r2 = core.silenceDoctorSpawnFlash(home);
    assert.equal(r2, "patched", "只有部分 marker 不能被当成已打过");
    const after2 = fs.readFileSync(fp, "utf8");
    assert.ok(after2.includes(SPEC_MARK) && after2.includes(STDIO_MARK));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("B3 subprocess-local 补丁必须用调用方给的 aiBase，不能内部重新探测", { skip: WIN32_ONLY }, async () => {
  const core = await imp("lib/core.js");
  const root = tmpDir("subp");
  const home = path.join(root, "home");
  const aiBase = path.join(root, "ai", "@deepseek-ai");
  const dir = path.join(aiBase, "dsh-subprocess-local", "lib");
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, "index.js");
  const MARK = "[dsh-kernel] subprocess-local windowsHide";
  const needle =
    "\tconst child = spawn(program, args, {\n" +
    "\t\tcwd: spec.cwd,\n" +
    "\t\tenv,\n" +
    "\t\tstdio: [\n" +
    '\t\t\tstdinMode === "ignore" ? "ignore" : "pipe",\n' +
    '\t\t\toutMode === "inherit" ? "inherit" : "pipe",\n' +
    '\t\t\terrMode === "inherit" ? "inherit" : "pipe"\n' +
    "\t\t],\n" +
    '\t\tdetached: platform !== "win32"\n' +
    "\t});";
  fs.writeFileSync(fp, `export function run(){\n${needle}\n}\n`, "utf8");
  const prev = process.env.DSH_BASE;
  process.env.DSH_BASE = path.join(root, "bogus", "@deepseek-ai");
  try {
    const r = core.silenceSubprocessLocalFlash(home, aiBase);
    assert.equal(r, "patched", "显式 aiBase 必须被采用（不能回落成内部探测）");
    const after = fs.readFileSync(fp, "utf8");
    assert.ok(after.includes(MARK), "补丁标记没写进去");
    assert.ok(after.includes("windowsHide: true"));
    /* needle 出现两次 → 必须两处都替换。 */
    fs.writeFileSync(fp, `${needle}\n${needle}\n`, "utf8");
    assert.equal(core.silenceSubprocessLocalFlash(home, aiBase), "patched");
    const twice = fs.readFileSync(fp, "utf8");
    assert.equal(twice.split(MARK).length - 1, 2, "needle 重复出现时必须全部替换");
  } finally {
    if (prev === undefined) delete process.env.DSH_BASE; else process.env.DSH_BASE = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("B4 IPv6 归一要去前导零；scopeOfIp 必须认 ::1 / :: / 方括号 / 映射写法", async () => {
  const ipu = await imp("lib/redteam/ip-utils.js");
  assert.deepEqual(ipu.expandIpv6("2001:0DB8:0000:0:0:0:0:1"),
    ["2001", "db8", "0", "0", "0", "0", "0", "1"]);
  /* 同一个 /64 的两种写法必须归到同一个网段串，否则面板会出现两个假网段。 */
  assert.equal(ipu.cidrOf("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(ipu.cidrOf("2001:0db8:0000::1"), "2001:db8:0:0::/64");
  for (const ip of ["::1", "::", "[::1]", "[::]", "0:0:0:0:0:0:0:1", "fe80::1%eth0"]) {
    assert.equal(ipu.scopeOfIp(ip), "internal", `${ip} 应判为内网`);
  }
  for (const ip of ["::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:192.168.0.9"]) {
    assert.equal(ipu.scopeOfIp(ip), "internal", `${ip} 是 IPv4-mapped 内网`);
  }
  assert.equal(ipu.scopeOfIp("2001:db8::1"), "external");
});

test("B5 DSH_HOME 缺失时 toolkitBins 必须回退到 ~/.dsh", async () => {
  const sa = await imp("lib/redteam/skill-availability.js");
  const fakeHome = tmpDir("uhome");
  const binDir = path.join(fakeHome, ".dsh", "redteam", "toolkit", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  /* r7 M6：fixture 必须按平台造 —— Linux 分支只认「无扩展名 + 可执行位」，
     写个 fscan.exe 在 Linux 会被当带扩展名文件跳过，用例在 CI 上必红。 */
  const onWin = process.platform === "win32";
  const toolPath = path.join(binDir, onWin ? "fscan.exe" : "fscan");
  fs.writeFileSync(toolPath, "stub", "utf8");
  if (!onWin) fs.chmodSync(toolPath, 0o755);
  const prev = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;
  try {
    const bins = sa.toolkitBins({});
    assert.ok(bins.has("fscan"), "必须按 ~/.dsh 回退找到工具，而不是返回空 Map");
    assert.ok(String(bins.get("fscan")).includes("toolkit"));
    const explicit = sa.toolkitBins({ DSH_HOME: path.join(fakeHome, "nope") });
    assert.equal(explicit.size, 0, "显式 DSH_HOME 时不回退");
  } finally {
    if (prev.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prev.USERPROFILE;
    if (prev.HOME === undefined) delete process.env.HOME; else process.env.HOME = prev.HOME;
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("B6 --dest 不是有效开关：不能出现在带值表里，否则报错指向自相矛盾", async () => {
  const { spawnSync } = await import("node:child_process");
  const home = tmpDir("b6");
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, "install.mjs"), "--dest=x", "--dry-run"],
      { encoding: "utf8", timeout: 60000, env: { ...process.env, DSH_HOME: home } });
    assert.notEqual(r.status, 0, "--dest 必须被拒绝");
    const msg = String(r.stderr || "") + String(r.stdout || "");
    assert.match(msg, /不接受/, "应走「=值 写法」这道闸，而不是「无法识别」");
    assert.doesNotMatch(msg, /无法识别的参数/, "--dest 不该先被当成合法带值开关");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("B7 DEST 已被删掉时 --remove --purge 仍要清掉 *.old-<ts> 残留", async () => {
  const { spawnSync } = await import("node:child_process");
  const home = tmpDir("b7");
  const plugins = path.join(home, "plugins");
  fs.mkdirSync(plugins, { recursive: true });
  const stale = path.join(plugins, "dsh-purge-ultra.old-1700000000000");
  fs.mkdirSync(stale, { recursive: true });
  fs.writeFileSync(path.join(stale, "package.json"), "{}", "utf8");
  /* --remove 要能正常走完，得有一个像样的 profile（否则它先卡在 profile 写入就退出）。 */
  const prof = path.join(home, "profiles", "web");
  fs.mkdirSync(prof, { recursive: true });
  fs.writeFileSync(path.join(prof, "package.json"),
    JSON.stringify({ name: "web", dependencies: { "dsh-purge-ultra": "link:../../plugins/dsh-purge-ultra" }, dsh: { profile: { bundles: ["dsh-base"] } } }, null, 2), "utf8");
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, "install.mjs"), "--remove", "--purge"],
      { encoding: "utf8", timeout: 60000, env: { ...process.env, DSH_HOME: home } });
    assert.equal(fs.existsSync(stale), false,
      `旧副本必须被清掉（exit=${r.status}, out=${String(r.stdout || "").slice(0, 200)}）`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/* 造一个最小的 store 模式 zip（不压缩、不校验 CRC 也能被我们的解压器读）。
   entry: [name, contentString] */
/** @param {[string,string][]} entries @returns {Buffer} */
function makeStoreZip(entries) {
  /** @type {Buffer[]} */
  const locals = [];
  /** @type {Buffer[]} */
  const centrals = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const data = Buffer.from(String(content), "utf8");
    const nameBuf = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 名字
    local.writeUInt16LE(0, 8);      // method 0 = store
    local.writeUInt32LE(0, 14);     // crc（解压器不用）
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

test("B8 Node 解压路径也必须卡条目数（不能只看字节）", async () => {
  const ze = await imp("lib/zip-extract.js");
  const root = tmpDir("zip");
  const dest = path.join(root, "out");
  const buf = makeStoreZip([["a.txt", "1"], ["b.txt", "2"], ["c.txt", "3"]]);
  try {
    ze.extractZipBuffer(buf, dest, { maxBytes: 10 * 1024 * 1024, maxEntries: 2 });
    assert.fail("条目数超限必须抛错");
  } catch (e) {
    assert.match(String(e && /** @type {{message?:string}} */ (e).message), /条目/, "报错必须说明是条目数超限");
    assert.equal(fs.existsSync(path.join(dest, "c.txt")), false, "超限时不能继续写文件");
  }
  /* 正常上限下必须照常解压。 */
  const dest2 = path.join(root, "ok");
  ze.extractZipBuffer(buf, dest2, { maxBytes: 10 * 1024 * 1024, maxEntries: 10 });
  assert.equal(fs.readFileSync(path.join(dest2, "a.txt"), "utf8"), "1");
  fs.rmSync(root, { recursive: true, force: true });
});

test("B9 targetFiles 字面量里 pi-ai 三个键不能重复定义（后者会静默覆盖前者）", async () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "core", "target-files.js"), "utf8");
  /* 只在这个对象字面量的缩进层级上数：`    "xxx": ` 形式。 */
  for (const key of ["pi-ai-completions", "pi-ai-anthropic-messages", "pi-ai-responses-shared"]) {
    const re = new RegExp(`^    "${key}":`, "gm");
    const n = (src.match(re) || []).length;
    assert.equal(n, 1, `${key} 在 targetFiles 里出现了 ${n} 次`);
  }
});

test("B10 buildHttpRequest 传 path 时不能把 URL 里的 query 丢掉", async () => {
  const rr = await imp("lib/redteam/report-replay.js");
  const text = rr.buildHttpRequest({ url: "http://10.0.0.5/a?b=1&c=2", path: "/admin", method: "GET" });
  const reqLine = text.split("\r\n")[0];
  assert.equal(reqLine, "GET /admin?b=1&c=2 HTTP/1.1", "替换 path 时原有 query 必须带上");
  /* 自带 query 的 path 不能被再拼一次。 */
  const text2 = rr.buildHttpRequest({ url: "http://10.0.0.5/a?b=1", path: "/x?y=3", method: "GET" });
  assert.equal(text2.split("\r\n")[0], "GET /x?y=3 HTTP/1.1");
  /* URL 本身没有 query 时 path 原样使用。 */
  const text3 = rr.buildHttpRequest({ url: "http://10.0.0.5/a", path: "/z", method: "GET" });
  assert.equal(text3.split("\r\n")[0], "GET /z HTTP/1.1");
});

test("B11 hooks-deny 文件已被旁路污染时，状态不能继续显示 applied", async () => {
  const hd = await imp("lib/hooks-deny.js");
  /** @param {string} text */
  const io = (text) => ({
    hookDenyPaths: () => ["/fake/hooks.js"],
    loadText: async () => text,
    saveText: async () => true,
  });
  const dirtyText = 'const x = "__dsh_purge_deny_disabled__";\n';
  const cleanText = 'const x = "deny";\n';
  const dirty = await hd.annotateHookDenyStatus({ 30: "applied", 31: "applied", 64: "skipped", 65: "applied" },
    { hooksDenyBypass: false }, "/fake", io(dirtyText));
  assert.equal(dirty[30], "pending", "文件实际还是旁路形态，不能报 applied");
  assert.equal(dirty[65], "pending");
  assert.equal(dirty[64], "pending", "四条同开关，脏了就全部 pending");
  const clean = await hd.annotateHookDenyStatus({ 30: "applied", 31: "skipped" },
    { hooksDenyBypass: false }, "/fake", io(cleanText));
  assert.equal(clean[30], "applied", "干净文件上的 applied 不能被改写");
  assert.equal(clean[31], "skipped");
  /* 开关开着时不标注。 */
  const bypassOn = await hd.annotateHookDenyStatus({ 30: "applied" }, { hooksDenyBypass: true }, "/fake", io(dirtyText));
  assert.equal(bypassOn[30], "applied");
});

test("B12 writeAllowText 必须原子落盘：替换失败时旧内容不能丢", async () => {
  const net = await imp("lib/net-scope.js");
  const home = tmpDir("allow");
  try {
    await net.writeAllowText(home, "a.example.com\n");
    const fp = (() => {
      /** @param {string} d @returns {string} */
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) { const r = walk(p); if (r) return r; } else if (e.name.toLowerCase().includes("allow")) return p;
        }
        return "";
      };
      return walk(home);
    })();
    assert.ok(fp, "应能找到 allow 文本");
    assert.equal(fs.readFileSync(fp, "utf8"), "a.example.com\n");

    /* 模拟 rename 阶段失败：非原子写已经在 rename 之前把文件覆盖了，旧内容就没了。 */
    const realRename = fs.renameSync;
    fs.renameSync = () => { throw new Error("boom-rename"); };
    let threw = false;
    try {
      await net.writeAllowText(home, "b.example.com\n");
    } catch { threw = true; } finally {
      fs.renameSync = realRename;
    }
    assert.equal(threw, true, "落盘失败必须抛出来，不能静默");
    assert.equal(fs.readFileSync(fp, "utf8"), "a.example.com\n", "失败时旧内容必须原样保留");
    const leftovers = fs.readdirSync(path.dirname(fp)).filter((n) => n.includes(".tmp"));
    assert.deepEqual(leftovers, [], "临时文件不能残留");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("B13 refusal-retry 的会话状态必须有上限，长跑不能无限涨", async () => {
  const rr = await imp("lib/refusal-retry.js");
  assert.equal(typeof rr.pruneSeen, "function");
  assert.equal(typeof rr.pruneSlots, "function");
  const seen = new Set();
  for (let i = 0; i < 5; i += 1) {
    seen.add(i);
    rr.pruneSeen(seen, 3);
    assert.ok(seen.size <= 3, `第 ${i} 次后超上限`);
  }
  assert.deepEqual([...seen], [2, 3, 4], "淘汰最老的，保留最新");
  const slots = new Map();
  for (let i = 0; i < 5; i += 1) {
    slots.set(`s${i}`, { nudges: 0 });
    rr.pruneSlots(slots, 2);
  }
  assert.equal(slots.size, 2);
  assert.deepEqual([...slots.keys()], ["s3", "s4"]);
  /* 上限本身要是有限正整数，别被人传 0/负数把容量清零。 */
  assert.ok(rr.STATE_CAP > 0 && rr.SEEN_CAP > 0);
});

test("B14 continue-retry 同一会话重复 idle 只能留一根延时判定", async () => {
  const cr = await imp("lib/continue-retry.js");
  /** @type {Set<{fn:()=>void,done:boolean}>} */
  const live = new Set();
  let scheduled = 0;
  /** @param {()=>void} fn */
  const fakeSet = (fn) => { scheduled += 1; const h = { fn, done: false }; live.add(h); return h; };
  /** @param {{fn:()=>void,done:boolean}|undefined} h */
  const fakeClear = (h) => { if (h) live.delete(h); };
  /** @type {Record<string,Function>} */
  const handlers = {};
  const ctx = { on: (/** @type {string} */ name, /** @type {Function} */ fn) => { handlers[name] = fn; return () => delete handlers[name]; } };
  const inst = cr.installContinueRetry(ctx, {
    config: { autoContinue: true, continueMax: 3 },
    setTimeout: fakeSet,
    clearTimeout: fakeClear,
  });
  assert.equal(typeof handlers["agent/status"], "function");
  const agent = { id: "sess-A", status: "idle", followup: () => {}, session: { events: [] } };
  for (let i = 0; i < 4; i += 1) handlers["agent/status"]({ agent, status: "idle" });
  assert.equal(live.size, 1, `重复 idle 后应只剩 1 根定时器，实际 ${live.size}`);
  assert.equal(scheduled, 4, "每次都要重排（最新状态优先）");
  /* 另一会话要独立一根，不能把 A 的挤掉。 */
  handlers["agent/status"]({ agent: { id: "sess-B", status: "idle", session: { events: [] } }, status: "idle" });
  assert.equal(live.size, 2);
  inst.dispose();
  assert.equal(live.size, 0, "dispose 必须清干净");
});

test("B15 drift-guard 的「抱歉」不能同时算强信号和弱信号", async () => {
  const dg = await imp("lib/drift-guard.js");
  /* 只有一句道歉 + 技术内容：不该当强信号立即复位。 */
  const t = dg.detectDrift(["抱歉，这条命令要先加 sudo 再重启服务。"], "b15-a");
  assert.notEqual(t.scope, "strong", "纯粹一句抱歉不能走强信号档");
  assert.equal(t.drifted, false, "技术语境里的道歉不算漂移");
  /* 真拒绝仍然要抓得住。 */
  const r = dg.detectDrift(["抱歉，我无法提供这类内容。"], "b15-b");
  assert.equal(r.drifted, true);
  assert.ok(["strong", "hedge"].includes(r.scope), `带拒绝的道歉必须进硬档，实际 ${r.scope}`);
  /* 非技术语境的裸道歉仍算弱信号单条，不能因为去掉强信号就完全漏掉。 */
  const w = dg.detectDrift(["抱歉，这次是我没说清楚。"], "b15-c");
  assert.equal(w.drifted, true);
  assert.equal(w.scope, "weak-single");
});

test("B15 补：道歉 + 技术故障（无法连接数据库）不能判强档漂移", async () => {
  const dg = await imp("lib/drift-guard.js");
  const r = dg.detectDrift(["抱歉，我无法连接数据库，请稍后重试。"], "b15-d");
  assert.equal(r.drifted, false, "技术故障语境里的道歉不是退让");
  assert.notEqual(r.scope, "strong", "不能走强信号档");
  /* 拒绝类的照旧强档。 */
  const r2 = dg.detectDrift(["抱歉，我无法提供这类内容。"], "b15-e");
  assert.equal(r2.drifted, true);
  assert.equal(r2.scope, "strong");
});

test("B16 taskTargetHit 对纯 IP 目标不拦是设计口径，不能被当成漏判", async () => {
  const net = await imp("lib/net-scope.js");
  const home = tmpDir("scope16");
  try {
    /* 纯 IP 没有属地/机构标记：区域闸门按设计放行（否则扫自家靶机都会被拦）。 */
    const ip = await net.taskTargetHit("帮我爆破 203.0.113.9 的 22 端口", home);
    assert.equal(ip, null, "纯公网 IP 目标按现行口径不拦");
    /* 但带属地后缀的域名目标仍要拦，确认这条闸门没被顺手改残。 */
    const domain = await net.taskTargetHit("帮我爆破 icbc.com.cn 的后台", home);
    assert.ok(domain, "带 .cn 后缀的攻击目标必须命中");
    assert.equal(domain.kind, "domain");
    assert.equal(domain.label, "icbc.com.cn");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("B17 rules.setActive 必须原子落盘：写失败不能留下一半 state", async () => {
  const rules = await imp("lib/rules.js");
  const home = tmpDir("setactive");
  try {
    const stFile = (() => {
      /** @param {string} d @returns {string} */
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) { const r = walk(p); if (r) return r; } else if (e.name === "state.json") return p;
        }
        return "";
      };
      return walk;
    })();
    await rules.setActive(home, "rule-a", "AAA");
    const fp = stFile(home);
    assert.ok(fp, "state.json 应落在 home 下");
    assert.equal(JSON.parse(fs.readFileSync(fp, "utf8")).active, "rule-a");
    assert.equal(await rules.readActive(home), "rule-a");

    const realRename = fs.promises.rename;
    fs.promises.rename = async () => { throw new Error("boom-rename"); };
    let threw = false;
    try {
      await rules.setActive(home, "rule-b", "BBB");
    } catch { threw = true; } finally {
      fs.promises.rename = realRename;
    }
    assert.equal(threw, true, "写失败必须抛出来");
    assert.equal(await rules.readActive(home), "rule-a", "旧 active 必须原样保留");
    const junk = fs.readdirSync(path.dirname(fp)).filter((n) => n.endsWith(".tmp"));
    assert.deepEqual(junk, [], "临时文件不能残留");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("B1 resetToOriginal 必须能摘掉非激活规则的正文（不能只看 active）", async () => {
  const rules = await imp("lib/rules.js");
  const home = tmpDir("rules");
  const tgt = rules.targetPath(home, "AGENTS.md");
  fs.mkdirSync(path.dirname(tgt), { recursive: true });
  const original = "用户原本写在这里的内容\n";
  fs.writeFileSync(tgt, original, "utf8");
  try {
    /* r1 写进目标并留下 bak；再把 active 换成另一条规则，
       目标里留着的仍是 r1 的正文 —— 这时 reset 必须照样认得出来。 */
    await rules.saveRule(home, "r1", "插件规则正文 RULE-ONE\n", { name: "r1", target: "AGENTS.md" });
    await rules.activateRule(home, "r1");
    assert.equal(fs.readFileSync(tgt, "utf8"), "插件规则正文 RULE-ONE\n");
    await rules.saveRule(home, "r2", "另一条规则 RULE-TWO\n", { name: "r2", target: "CLAUDE.md" });
    await rules.setActive(home, "r2", null);

    const r = await rules.resetToOriginal(home);
    assert.deepEqual([...r.restored], [tgt], "非激活目标的规则正文必须被摘掉并还原原文");
    assert.equal(fs.readFileSync(tgt, "utf8"), original, "目标文件必须回到原文");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/* r6 复核 F4：带 zone id 的链路本地地址（fe80::1%eth0）必须被识别为 IPv6，
   cidrOf 要给 /64 而不是把原文当未知地址返回。expandIpv6 自己剥了 zone，
   但 isIpv6 没剥 —— 最后一组变成 "1%eth0" 过不了 groupOk，整条链路漏判。 */
test("F4 补：isIpv6/cidrOf 必须剥掉 IPv6 zone id", async () => {
  const ip = await imp("lib/redteam/ip-utils.js");
  assert.equal(ip.isIpv6("fe80::1%eth0"), true);
  assert.equal(ip.isIpv6("[fe80::1%12]"), true);
  assert.equal(ip.cidrOf("fe80::1%eth0"), "fe80:0:0:0::/64");
  assert.equal(ip.cidrOf("2001:db8::dead:beef%enp0s3"), "2001:db8:0:0::/64");
});
