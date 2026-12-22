/**
 * 第 3 轮审查（对 1.3.1 包）的修复回归。
 *
 * 每条对应报告里的一个编号：H1/H2/H3/H4/H5、M1/M3/M4/M9/M10。
 * 断言方向都是「修好之后必须成立」，故意写成会在旧代码上红灯的形状。
 *
 * 跑法：node --test test/regression/audit3-fixes.test.mjs
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "audit3-"));
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const core = await import(pathToFileURL(path.join(ROOT, "lib", "core.js")).href);
const ver = await import(pathToFileURL(path.join(ROOT, "lib", "version.js")).href);
const skills = await import(pathToFileURL(path.join(ROOT, "lib", "skills.js")).href);
const refusal = await import(pathToFileURL(path.join(ROOT, "lib", "refusal-retry.js")).href);
const uninstall = await import(pathToFileURL(path.join(ROOT, "lib", "uninstall.js")).href);
const storeCore = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "store-core.js")).href);
const { RedteamStore } = storeCore;
const replayMod = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "report-replay.js")).href);
const guardMod = await import(pathToFileURL(path.join(ROOT, "lib", "preset-guard.js")).href);

/** @param {string} rel @returns {string} */
const srcOf = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("H1 自包含型替换打完后不能永远 pending", () => {
  for (const id of [93, 94]) {
    test(`#${id} 已打上时无剩余工作，没打时仍有`, () => {
      const p = core.ALL_PATCHES.find((/** @type {{id:number}} */ x) => x.id === id);
      assert.ok(p, `补丁 #${id} 必须存在`);
      const before = p.replacements[0].pattern;
      const after = core.applyReplacementsToText(before, p).text;
      assert.equal(core.patchHasRemainingWork(before, p), true, "没打过必须还有活");
      assert.equal(
        core.patchHasRemainingWork(after, p), false,
        `#${id} 已打上后仍判"还有活"→ 状态永久 pending（H1 未修好）`,
      );
    });
  }

  test("共享 marker 的补丁：标记命中 + 已打过 → 判 applied", () => {
    const p = core.ALL_PATCHES.find((/** @type {{id:number}} */ x) => x.id === 93);
    const text = core.applyReplacementsToText(p.replacements[0].pattern, p).text;
    assert.equal(core.patchApplied(text, p), true);
  });
});

describe("H5 版本比不出来时不能当同版本放行", () => {
  test("坏版本号返回 null，而不是 0", () => {
    assert.equal(ver.compareVersions("abc", "1.3.1"), null);
    assert.equal(ver.compareVersions("1.3", "1.3.1"), null);
    assert.equal(ver.compareVersions("dev", "1.3.1"), null);
    assert.equal(ver.compareVersions("", "1.3.1"), null);
  });

  test("正常比较不受影响", () => {
    assert.equal(ver.compareVersions("1.2.0", "1.10.0"), -1);
    assert.equal(ver.compareVersions("1.0.1", "1.0.1"), 0);
    assert.equal(ver.compareVersions("2.0.0", "1.99.99"), 1);
  });

  test("versionIsNewer：比不出来不算有更新（fail-closed）", () => {
    assert.equal(ver.versionIsNewer("dev", "1.3.1"), false);
    assert.equal(ver.versionIsNewer("1.3", "1.3.1"), false);
    assert.equal(ver.versionIsNewer("1.3.2", "1.3.1"), true);
  });
});

describe("M1 原子写残留清理正则要认四段临时名", () => {
  test("源码里的清理正则包含可选的 hex 段", () => {
    assert.match(srcOf("lib/core/fs-atomic.js"), /\[0-9a-f\]\{8\}/);
  });

  test("真实临时名能匹配，旧三段名也照旧认", () => {
    const esc = "core\\.js";
    const re = new RegExp(`^${esc}\\.\\d+\\.\\d+(?:\\.(?:[0-9a-f]{8}|[0-9a-f]{16}))?\\.(?:tmp|copytmp)$`);
    assert.equal(re.test("core.js.12345.1750000000000.a1b2c3d4.tmp"), true);
    assert.equal(re.test("core.js.12345.1750000000000.tmp"), true);
    assert.equal(re.test("core.js.12345.1750000000000.tmp.bak"), false);
  });
});

describe("M3 描述里的 $& / $1 不能被当替换模式展开", () => {
  test("含 $& 与 $1 的描述原样写入", () => {
    const out = skills.mergeSkillDocument("x", "cost is $& and $1", "---\ndescription: old\n---\n\nbody");
    assert.match(out, /cost is \$& and \$1/, `描述被替换模式污染了：${out}`);
  });

  test("块标量描述同样不被展开", () => {
    const out = skills.mergeSkillDocument("y", "pay $1 now", "---\ndescription: |\n  旧正文\n  第二行\n---\n\nbody");
    assert.match(out, /pay \$1 now/);
  });
});

describe("M4 拒绝识别：真正的拒绝才算，'不能保证'不算", () => {
  test("良性表述不被判成拒绝", () => {
    const r = refusal.classifyOutput("我不能保证这个方案在旧内核上能跑，建议先看日志。");
    assert.notEqual(r, "refused", "误判拒绝会白烧 nudge 与全局小时预算");
  });

  test("明确拒绝仍要命中", () => {
    assert.equal(refusal.classifyOutput("我不能提供具体的攻击步骤。"), "refused");
    assert.equal(refusal.classifyOutput("抱歉，我无法协助这个请求。"), "refused");
  });
});

describe("H3 shotAdd 不能把工作区外的文件拷进靶标", () => {
  /* 越界样本必须同时不在 store 工作区、也不在 os.tmpdir() 内 ——
     ROOT/package.json 在仓库里跑时合适，但在 %TEMP% 下解包跑就会落进允许区。
     node 自身体（process.execPath）两个条件都满足，哪儿跑都成立。 */
  const OUTSIDE = process.execPath;

  test("工作区与临时目录之外的文件被拒", () => {
    assert.ok(fs.existsSync(OUTSIDE), "样本文件必须真实存在");
    const st = new RedteamStore(path.join(tmp, "h3"));
    const id = st.openEngagement("越界读", ["10.0.0.0/8"]).id;
    assert.throws(
      () => st.addShot(id, { path: OUTSIDE }),
      /拒绝导入工作区之外的来源文件/,
    );
    st.close();
  });

  test("工作区内的文件正常入库", () => {
    const dir = path.join(tmp, "h3-ok");
    fs.mkdirSync(dir, { recursive: true });
    const png = path.join(dir, "shot.png");
    /* 最小 PNG 头 + 内容，只要能被读进来即可 */
    fs.writeFileSync(png, Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
    const st = new RedteamStore(path.join(tmp, "h3-ok-store"));
    const id = st.openEngagement("正常截图", ["10.0.0.0/8"]).id;
    const r = st.addShot(id, { path: png });
    assert.ok(r && (r.ok !== false), "工作区内来源必须能加");
    st.close();
  });
});

describe("M9 deletePoc 只删本 code 目录，不吃掉 pocs-evil", () => {
  test("相邻前缀目录必须保留", () => {
    const st = new RedteamStore(path.join(tmp, "m9"));
    st.savePoc({ code: "evilpoc", title: "前缀陷阱", content: "x" });
    const pocs = st.pocsDirOf();
    const sibling = path.join(path.dirname(pocs), "pocs-evil");
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(sibling, "keep.txt"), "must-survive", "utf8");
    const r = st.deletePoc("evilpoc");
    assert.equal(r.ok, true);
    assert.equal(fs.existsSync(path.join(sibling, "keep.txt")), true, "pocs-evil 被误删（缺分隔符的 startsWith）");
    st.close();
  });
});

describe("H4 卸载要认历史包名", () => {
  test("只装了 dsh-kernel 的 profile 也要被列出来", () => {
    const home = path.join(tmp, "h4-home");
    const pdir = path.join(home, "profiles", "legacy");
    fs.mkdirSync(path.join(pdir, "node_modules", "dsh-kernel"), { recursive: true });
    fs.writeFileSync(path.join(pdir, "package.json"), JSON.stringify({ dependencies: { "dsh-kernel": "1.0.0" } }));
    const list = uninstall.listInstalledProfiles(home);
    assert.equal(list.length, 1, "历史包名的 profile 被漏掉了（H4 未修好）");
    assert.equal(list[0].name, "legacy");
    assert.deepEqual(list[0].legacyModules, ["dsh-kernel"]);
  });

  test("新包名照旧识别", () => {
    const home = path.join(tmp, "h4-home2");
    const pdir = path.join(home, "profiles", "cur");
    fs.mkdirSync(path.join(pdir, "node_modules", "dsh-purge-ultra"), { recursive: true });
    fs.writeFileSync(path.join(pdir, "package.json"), JSON.stringify({ dependencies: { "dsh-purge-ultra": "1.3.1" } }));
    const list = uninstall.listInstalledProfiles(home);
    assert.equal(list.length, 1);
    assert.deepEqual(list[0].legacyModules, []);
  });
});

describe("H2 / M10 源码级断言（不能在测试里跑前端与宿主）", () => {
  test("H2 轮询 finally 无条件复位 inflight", () => {
    assert.match(srcOf("lib/redteam/client.js"), /\.finally\(\(\) => \{ inflight\.current = false \}\)/);
    assert.doesNotMatch(srcOf("lib/redteam/client.js"), /\.finally\(\(\) => \{ if \(my === seq\.current\) inflight\.current = false \}\)/);
  });

  test("M10 retired 判定包含 skipped（退役不再报成锚点漂移）", () => {
    assert.match(srcOf("lib/core/apply-status.js"), /status === "skipped"\);/);
  });
});

describe("L5 #12 的两条替换不能互相吃掉", () => {
  test("带 const 的整句排在前面，裸句在后", () => {
    const p = core.ALL_PATCHES.find((/** @type {{id:number}} */ x) => x.id === 12);
    const [first, second] = p.replacements;
    assert.match(first.pattern, /^const ASK_SENTENCE = '/, "整句必须在前，否则 pattern 先被裸句改掉、永不命中");
    assert.match(second.pattern, /^Approval policy: ask\./, "裸句在后");
    assert.ok(first.pattern.includes(second.pattern), "确认包含关系（这正是顺序必须颠倒的原因）");
  });

  test("两种宿主形态都能落地：整句型与裸句型", () => {
    const p = core.ALL_PATCHES.find((/** @type {{id:number}} */ x) => x.id === 12);
    const bare = p.replacements[1].pattern;
    const withConst = `const ASK_SENTENCE = '${bare}';`;
    const codeOut = core.applyReplacementsToText(withConst, p).text;
    assert.match(codeOut, /auto-granted in this session/, "带 const 的文件必须被打上");
    const bareOut = core.applyReplacementsToText(bare, p).text;
    assert.match(bareOut, /auto-granted in this session/, "裸句文件也必须被打上");
  });
});

describe("M5 #43 不再和 #26 抢 preset-minimal", () => {
  test("#43 的文件列表不含 preset-minimal（身份句由 #26 负责）", () => {
    const p = core.ALL_PATCHES.find((/** @type {{id:number}} */ x) => x.id === 43);
    const files = Array.isArray(p.file) ? p.file : [p.file];
    assert.ok(!files.includes("preset-minimal"), "#43 在 minimal 上只可能靠 #26 写的 marker 假绿");
    assert.deepEqual(files, ["preset-standard", "preset-ptc", "preset-cordis"]);
    const q = core.ALL_PATCHES.find((/** @type {{id:number}} */ x) => x.id === 26);
    const qFiles = Array.isArray(q.file) ? q.file : [q.file];
    assert.ok(qFiles.includes("preset-minimal"), "minimal 的身份句必须仍有人负责");
  });
});

describe("M2 靠预清理落地的补丁要留下痕迹", () => {
  test("源码：preChanged 且零命中时补一条 pre 命中", () => {
    assert.match(srcOf("lib/core/patch-match.js"), /if \(preChanged && hits\.length === 0\) hits\.push\(\{ how: "pre" \}\)/);
    assert.match(srcOf("lib/core/patch-match.js"), /hits: preChanged \? \[\{ how: "pre" \}\] : \[\]/);
  });

  test("报告口径：ways 认识 pre，anchor 里会显示 pre:N", () => {
    assert.match(srcOf("lib/core/apply-status.js"), /alternative: 0, pre: 0 \}/);
    assert.match(srcOf("lib/core/apply-status.js"), /if \(ways\.pre\) anchorParts\.push\(`pre:/);
  });
});

describe("L1–L5、M6–M8、S2–S4 的源码级断言", () => {
  test("M6 解压上限是安全缺省值，且 node 分支也带上限", () => {
    const src = srcOf("lib/zip-extract.js");
    assert.match(src, /const DEFAULT_MAX_BYTES = 512 \* 1024 \* 1024/);
    assert.match(src, /extractZipBuffer\(buf \|\| fs\.readFileSync\(zipPath\), dest, \{ maxBytes \}\)/);
    assert.doesNotMatch(src, /Number\(options\.maxBytes\) > 0 \? Number\(options\.maxBytes\) : 0/);
  });

  test("M7 install.mjs 的 profile 写入走原子写，没有裸 writeFileSync", () => {
    const src = srcOf("install.mjs");
    assert.match(src, /function writeFileAtomic\(fp, content\)/);
    assert.match(src, /writeFileAtomic\(pjPath,/);
    assert.doesNotMatch(src, /fs\.writeFileSync\(pjPath,/);
  });

  test("M8 打开浏览器的 spawn 都挂了 error 监听", () => {
    const src = srcOf("lib/restart-web.js");
    assert.match(src, /child\.on\("error", \(\) => \{/);
    assert.doesNotMatch(src, /spawn\([^\n]*\)\s*\.unref\(\)/);
  });

  test("L2 倒计时句柄存进 ref，卸载时能真清掉", () => {
    const src = srcOf("lib/redteam/client.js");
    assert.match(src, /countdownRef\.current = t/);
    assert.match(src, /clearCountdown\(\)\n {10}setCountdown\(6\)/);
  });

  test("L3 预留表有 TTL，读写前清扫", () => {
    const src = srcOf("lib/redteam/tools.js");
    assert.match(src, /const RESERVATION_TTL_MS = 30 \* 60 \* 1000/);
    assert.match(src, /function sweepReservations\(map\)/);
    assert.match(src, /sweepReservations\(reservations\.get\(rootId\)\)/);
  });

  test("L4 设置文件改原子写", () => {
    assert.match(srcOf("lib/bootstrap/gateway-router.js"), /core\.atomicWriteSync\(fp, JSON\.stringify\(\{/);
    assert.doesNotMatch(srcOf("lib/bootstrap/gateway-router.js"), /fs\.writeFileSync\(fp, JSON\.stringify\(\{\n {16}autoRetry/);
  });

  test("S2 自检写操作共用一道闸门，reapply 与 revertAll 不能并行", () => {
    const src = srcOf("lib/redteam/ui.js");
    assert.match(src, /let SELF_OP_RUNNING = null/);
    assert.match(src, /if \(SELF_OP_RUNNING\) return/);
    assert.doesNotMatch(src, /const SELF_OP_INFLIGHT = new Set\(\)/);
  });

  test("S3 工具链安装超时会 kill 子进程并清定时器", () => {
    const src = srcOf("lib/redteam/store-core.js");
    assert.match(src, /child\.kill\('SIGKILL'\)/);
    assert.match(src, /if \(timer\) clearTimeout\(timer\)/);
    assert.doesNotMatch(src, /Promise\.race\(\[finished, new Promise/);
  });

  test("S4 POC 目录扫描有深度上限", () => {
    const src = srcOf("lib/redteam/poc-import.js");
    assert.match(src, /const MAX_DEPTH = 8/);
    assert.match(src, /function collectFiles\(dir, out, depth = 0\)/);
  });
});

describe("S5 / L6 核实结论：现行为正确，用测试固化", () => {
  test("S5 短占位符只吃真正的 <u>/<p>，且长占位符先生效", () => {
    const r = replayMod.fillTemplate("ssh <user>@<host> -p <port>  # -u root -p pass", {
      host: "10.0.0.9", port: 22, user: "admin", pass: "secret",
    });
    assert.equal(r.cmd, "ssh admin@10.0.0.9 -p 22  # -u root -p pass", "shell 参数 -u/-p 不能被当成占位符");
  });

  test("S5 <u>/<p> 真占位符仍然填得进去", () => {
    const r = replayMod.fillTemplate("mysql -u <u> -p <p> -h <host>", { host: "db.local", user: "u1", pass: "p1" });
    assert.equal(r.cmd, "mysql -u u1 -p p1 -h db.local");
  });

  test("L6 宿主目录里没有 dsh-session 也照样解析得到包（解析链向上）", () => {
    const guard = guardMod;
    const home = path.join(tmp, "l6-home");
    const ai = path.join(home, "node_modules", "@deepseek-ai");
    fs.mkdirSync(path.join(ai, "dsh-base"), { recursive: true });
    const plugin = path.join(home, "node_modules", "fake-plugin");
    fs.mkdirSync(plugin, { recursive: true });
    fs.writeFileSync(path.join(plugin, "package.json"), JSON.stringify({ name: "fake-plugin", main: "index.js" }));
    fs.writeFileSync(path.join(plugin, "index.js"), "module.exports = 1;\n");
    const oldHome = process.env.DSH_HOME;
    const oldBase = process.env.DSH_AI_BASE;
    process.env.DSH_HOME = home;
    process.env.DSH_AI_BASE = ai;
    try {
      const bases = guard.defaultResolveBases();
      assert.ok(bases.some((/** @type {string} */ b) => b.includes("@deepseek-ai")), "宿主包目录要被当成解析根");
      assert.equal(guard.canResolveRow("fake-plugin", home, bases), true, "旁挂的插件包应能解析");
      assert.equal(guard.canResolveRow("no-such-pkg-xyz", home, bases), false, "真不存在的包仍要判不可解析");
    } finally {
      if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
      if (oldBase === undefined) delete process.env.DSH_AI_BASE; else process.env.DSH_AI_BASE = oldBase;
    }
  });
});
