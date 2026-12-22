/**
 * 第六轮（r6）高危 A1–A11 的真实行为用例。
 * 每条都调用真实实现（真实内存/临时库、真实临时目录），不做源码形状断言。
 * 跑法：node --test test/regression/audit6-a.test.mjs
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
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh6-${tag}-`));
}
/** @template T @param {string} key @param {string} value @param {()=>T} fn @returns {T} */
function withEnv(key, value, fn) {
  const prev = process.env[key];
  process.env[key] = value;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env[key]; else process.env[key] = prev;
  }
}

test("A1 合成 HTTP 报文必须带 Host 头（HTTP/1.1 缺 Host 是非法请求）", async () => {
  const rr = await imp("lib/redteam/report-replay.js");
  const text = rr.buildHttpRequest({ url: "https://10.0.0.5:8443/a?b=1", data: '{"x":1}' });
  const firstLine = text.split("\r\n")[0];
  assert.equal(firstLine, "POST /a?b=1 HTTP/1.1");
  const hostLine = text.split("\r\n").find((/** @type {string} */ l) => l.startsWith("Host:"));
  assert.ok(hostLine, "缺 Host 头");
  assert.equal(hostLine, "Host: 10.0.0.5:8443");
  // 默认端口不写：:443 https 应只写主机名
  const t2 = rr.buildHttpRequest({ url: "https://example.com/x" });
  assert.ok(t2.split("\r\n").includes("Host: example.com"));
  // IPv6 带方括号
  const t3 = rr.buildHttpRequest({ url: "http://[2001:db8::1]:8080/y" });
  assert.ok(t3.split("\r\n").includes("Host: [2001:db8::1]:8080"));
});

test("A2 POC 去重集合不受列表 1000 上限影响（第 1001 条起仍判重）", async () => {
  const { RedteamStore } = await imp("lib/redteam/store-core.js");
  const { importPocs } = await imp("lib/redteam/poc-import.js");
  const dir = tmpDir("poc");
  const st = new RedteamStore(path.join(dir, "store"));
  try {
    for (let i = 0; i < 1005; i += 1) {
      st.savePoc({ code: `poc-${i}`, title: `T${i}`, content: "v1" });
    }
    assert.equal(st.pocCodeSet().size, 1005, "去重集合必须是全表，不能被列表上限截断");
    assert.equal(st.pocCodeSet().has("poc-1"), true, "早期条目也要在集合里");

    const r = importPocs(st, { pocs: [{ code: "poc-1", title: "T1", content: "v2" }] });
    assert.equal(r.imported, 0, "已存在的 code 不能再导一次");
    assert.equal(r.skipped, 1);
    assert.equal(st.getPoc("poc-1").content, "v1", "旧正文不能被静默覆盖");
  } finally {
    st.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("A2 补：空 code 的去重 key 必须与 store 的 slugPoc 完全一致", async () => {
  const pi = await imp("lib/redteam/poc-import.js");
  const iu = await imp("lib/redteam/ip-utils.js");
  const cases = [
    ["Apache Log4j RCE", "CVE-2021-44228"],
    ["Redis 未授权访问", ""],
    ["", "CVE-2023-21839"],
  ];
  for (const [title, cve] of cases) {
    assert.equal(pi.normalizePocCode("", title, cve), iu.slugPoc(title, cve),
      `title=${title} cve=${cve}`);
  }
  /* 全是符号的标题：不能返回空 key（savePoc 会生成 poc-<ts>，空 key 会让判重失效）。 */
  assert.ok(pi.normalizePocCode("", "!!!", "").startsWith("poc-"));
});

test("A3 路径闸口拒绝指向根外的软链/junction（读/写都不能逃逸）", async (t) => {
  const { assertPathWithin } = await imp("lib/redteam/validate.js");
  const dir = tmpDir("path");
  const root = path.join(dir, "pocs");
  const inside = path.join(root, "ok");
  fs.mkdirSync(inside, { recursive: true });
  const outside = path.join(dir, "outside");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret", "utf8");
  // Windows 上文件软链需开发者模式，目录 junction 不需要 —— 用 junction 覆盖同一攻击面
  const link = path.join(inside, "evil");
  let linked = true;
  try { fs.symlinkSync(outside, link, "junction"); } catch { linked = false; }
  try {
    if (!linked) { t.skip("当前环境无法创建目录链接"); return; }
    // 读：根内 junction 指向根外，真实路径必须被识别
    assert.throws(
      () => assertPathWithin(path.join(link, "secret.txt"), [root]),
      /outside allowed roots/,
      "junction 下的文件必须按真实路径判定，否则等于任意文件读取",
    );
    // 写：叶子还不存在（mkdir 之前）也要挡住
    assert.throws(
      () => assertPathWithin(path.join(link, "new", "x.txt"), [root]),
      /outside allowed roots/,
      "叶子未创建时的写入同样不能逃逸",
    );
    // 根内正常文件仍放行
    const ok = path.join(inside, "fine.txt");
    fs.writeFileSync(ok, "x", "utf8");
    assert.equal(assertPathWithin(ok, [root]), path.resolve(ok));
    // 目标本身是软链也要拒绝
    let fileLink = true;
    try { fs.symlinkSync(path.join(outside, "secret.txt"), path.join(inside, "f.txt")); } catch { fileLink = false; }
    if (fileLink) {
      assert.throws(() => assertPathWithin(path.join(inside, "f.txt"), [root]), /符号链接|outside allowed roots/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("A4 带 BOM 的 profile 不能被静默漏掉（卸载/更新口径统一）", async () => {
  const uninstall = await imp("lib/uninstall.js");
  const dir = tmpDir("bom");
  const home = path.join(dir, "home");
  const prof = path.join(home, "profiles", "solo");
  fs.mkdirSync(prof, { recursive: true });
  fs.writeFileSync(
    path.join(prof, "package.json"),
    "\uFEFF" + JSON.stringify({ name: "solo", dependencies: { "dsh-purge-ultra": "1.3.1" } }, null, 2),
    "utf8",
  );
  try {
    const list = uninstall.listInstalledProfiles(home);
    assert.equal(list.length, 1, "BOM profile 被漏掉了（readJson 吞掉了 JSON.parse 异常）");
    assert.equal(list[0].name, "solo");
    assert.equal(list[0].spec, "1.3.1");
    const pkg = JSON.parse(fs.readFileSync(path.join(prof, "package.json"), "utf8").replace(/^\uFEFF/, ""));
    assert.equal(uninstall.stripPluginFromPackage(pkg), true, "应当从依赖里摘掉本插件");
    assert.equal(pkg.dependencies["dsh-purge-ultra"], undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("A5 二次 apply 后 .applied 要刷新，否则回滚永远 user-modified", async () => {
  const core = await imp("lib/core.js");
  const dir = tmpDir("undo");
  const home = path.join(dir, "home");
  const fp = path.join(dir, "target.txt");
  try {
    withEnv("DSH_HOME", home, () => {
      fs.writeFileSync(fp, "ORIGINAL", "utf8");
      core.saveUndoSnapshot(fp, "ORIGINAL", "PATCHED_V1");
      // 回滚 v1
      fs.writeFileSync(fp, "PATCHED_V1", "utf8");
      const r1 = core.revertFilesFromUndo([fp], "MARKER_V1");
      assert.equal(r1, "reverted");
      assert.equal(fs.readFileSync(fp, "utf8"), "ORIGINAL");
      // 第二次 apply：补丁文本变了
      core.saveUndoSnapshot(fp, "ORIGINAL", "PATCHED_V2");
      fs.writeFileSync(fp, "PATCHED_V2", "utf8");
      const r2 = core.revertFilesFromUndo([fp], "MARKER_V2");
      assert.equal(r2, "reverted", ".applied 没刷新 → 判成 user-modified，读不回原文");
      assert.equal(fs.readFileSync(fp, "utf8"), "ORIGINAL");
      // .orig 仍然只写一次：不能被"ORIGINAL"以外的东西污染
      // 用户手改后仍不回滚
      fs.writeFileSync(fp, "USER_EDIT", "utf8");
      assert.equal(core.revertFilesFromUndo([fp], "MARKER_V2"), "user-modified");
      assert.equal(fs.readFileSync(fp, "utf8"), "USER_EDIT");
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("A6 cmd-flash 的 ok 必须聚合 9 类子结果，phase1 失败不能报成功", async () => {
  const core = await import(pathToFileURL(path.join(ROOT, "lib/core.js")).href);
  const okAll = {
    entry: "injected", doctor: "stubbed", doctorSpawn: "patched", market: "patched",
    subprocess: "patched", customBash: "patched", phase1: "patched", officialPhase1: "already",
    liangshenPrompt: "already", mnemon: "skipped_not_win32",
  };
  assert.equal(core.cmdFlashOkParts(okAll), true);
  for (const key of ["phase1", "officialPhase1", "doctor", "doctorSpawn", "market", "subprocess", "customBash", "mnemon"]) {
    assert.equal(core.cmdFlashOkParts({ ...okAll, [key]: "error:boom" }), false, `${key}=error 必须让 ok=false`);
    assert.equal(core.cmdFlashOkParts({ ...okAll, [key]: "pattern_miss" }), false, `${key}=pattern_miss 必须让 ok=false`);
  }
  // 非 win32 跳过算成功；文件不存在也算成功（本版没有那个文件）
  assert.equal(core.cmdFlashOkParts({ ...okAll, mnemon: "skipped_not_win32", phase1: "missing", officialPhase1: "missing" }), true);
});

test("A7 同版本官方包不能静默覆盖本地修补版", async () => {
  const update = await imp("lib/update.js");
  assert.equal(update.isPatchedVersion("1.3.1-patched.2"), true);
  assert.equal(update.samePatchFamily("1.3.1", "1.3.1-patched.2"), false, "官方版 1.3.1 与 1.3.1-patched.2 不是同族");
  assert.equal(update.samePatchFamily("1.3.1-patched.2", "1.3.1-patched.3"), true);
  assert.equal(update.samePatchFamily("1.3.2-patched.1", "1.3.1-patched.2"), false);
});

test("A8 profile 目录是软链时拒绝安装（不能写到 profiles 之外）", async (t) => {
  const install = await imp("lib/install-exclude.js").catch(() => null);
  // install.mjs 是 CLI，直接跑一次真实进程：软链 profile 必须 exit 2 且不写外部目录。
  const { spawnSync } = await import("node:child_process");
  const dir = tmpDir("prof");
  const home = path.join(dir, "home");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(path.join(home, "profiles"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "package.json"), JSON.stringify({ name: "victim", dependencies: {} }), "utf8");
  const link = path.join(home, "profiles", "evil");
  let linked = true;
  try { fs.symlinkSync(outside, link, "dir"); } catch {
    /* Windows 无开发者模式时目录符号链接建不了，退到 junction（同样能被 realpath 看穿）。 */
    try { fs.symlinkSync(outside, link, "junction"); } catch { linked = false; }
  }
  try {
    if (!linked) { t.skip("当前环境无法创建目录符号链接/junction"); return; }
    const r = spawnSync(process.execPath, [
      path.join(ROOT, "install.mjs"), "--profile=evil", "--dry-run",
    ], { encoding: "utf8", timeout: 60000, env: { ...process.env, DSH_HOME: home } });
    assert.notEqual(r.status, 0, "软链 profile 必须被拒绝");
    const after = JSON.parse(fs.readFileSync(path.join(outside, "package.json"), "utf8"));
    assert.deepEqual(after.dependencies, {}, "外部 package.json 被改写了");
    assert.equal(fs.existsSync(path.join(outside, "node_modules")), false, "外部目录被塞了 node_modules");
    assert.match(String(r.stderr || r.stdout), /软链|symbolic|profile/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("A9 多个残留 claim 不会互相覆盖（只允许一代恢复，其余按残留清理）", async () => {
  const guard = await imp("lib/startup-guard.js");
  const dir = tmpDir("claim");
  const home = path.join(dir, "home");
  const gdir = guard.guardDir(home);
  fs.mkdirSync(gdir, { recursive: true });
  /** @param {string} suffix @param {string} token */
  const mk = (suffix, token) => {
    /* claim 文件就是被 rename 走的 marker 本体（不是外面再套一层 {state,value}）。 */
    fs.writeFileSync(path.join(gdir, `${guard.MARKER_NAME}.claimed-${suffix}`),
      JSON.stringify({ token, hostPid: 1, at: "2026-01-01T00:00:00Z" }), "utf8");
  };
  mk("aaa", "token-A");
  mk("bbb", "token-B");
  try {
    const r = guard.recoverOrphanClaims(home);
    const pending = guard.readPending(home);
    /* readPending 返回的就是 marker 本体（token 在顶层），不是 {value:{...}} 包装。 */
    assert.ok(pending && pending.token, "必须恢复出一代");
    assert.equal(pending.token, "token-A", "应按名字顺序只恢复第一代，后一代不能覆盖它");
    assert.equal(fs.readdirSync(gdir).filter((n) => n.includes(".claimed-")).length, 0, "剩余 claim 要清掉");
    assert.ok(r.recovered.length >= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("A9 补：rename 失败时 claim 必须保留（不能落到 unlink 分支把唯一真相删掉）", async () => {
  const guard = await imp("lib/startup-guard.js");
  const dir = tmpDir("claim-fail");
  const home = path.join(dir, "home");
  const gdir = guard.guardDir(home);
  fs.mkdirSync(gdir, { recursive: true });
  const claimName = `${guard.MARKER_NAME}.claimed-aaa`;
  fs.writeFileSync(path.join(gdir, claimName),
    JSON.stringify({ token: "token-A", hostPid: 1, at: "2026-01-01T00:00:00Z" }), "utf8");
  const realRename = fs.renameSync;
  fs.renameSync = () => { throw new Error("boom-rename"); };
  try {
    guard.recoverOrphanClaims(home);
    assert.ok(fs.existsSync(path.join(gdir, claimName)), "rename 失败时 claim 要留着下次重试");
    assert.ok(!fs.existsSync(guard.markerPath(home)), "marker 仍缺失，不能假装已恢复");
  } finally {
    fs.renameSync = realRename;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("A10 历史备份恢复必须接受宿主树内的非 aiBase 目标（profile/preset）", async () => {
  const core = await imp("lib/core.js");
  const dir = tmpDir("hist");
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, "profiles", "p1"), { recursive: true });
  try {
    return await withEnv("DSH_HOME", home, async () => {
      // 真实判定：宿主树内的 profile 路径、home 内的 preset 路径都算"已知宿主内"
      assert.equal(core.isUnderKnownHost(path.join(home, "profiles", "p1", "AGENTS.md"), ""), true,
        "profile 下的目标被判成宿主体外 → 历史备份永远恢复不了");
      assert.equal(core.isUnderKnownHost(path.join(home, "profiles", "p1", "AGENTS.md"), null), true);
      // 树外仍拒绝
      assert.equal(core.isUnderKnownHost(path.join(dir, "nope", "x.js"), ""), false);
      assert.equal(core.isUnderKnownHost(path.join(dir, "..", "..", "Windows", "x.js"), ""), false);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("A11 GET 不能落 last-cwd（选目录才允许持久化）", async () => {
  const { rulesCwdPersistAllowed } = await imp("lib/index.js");
  assert.equal(rulesCwdPersistAllowed("GET"), false, "GET 带 cwd 会变成目录探测预言机");
  assert.equal(rulesCwdPersistAllowed("POST"), true);
  assert.equal(rulesCwdPersistAllowed("get"), false);
});
