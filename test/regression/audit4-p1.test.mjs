/* 第四轮审查 P1 的验收用例（core.js 一族）。
   每条先按报告描述的故障形态造出可复现输入，再断言修复后的行为。 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as core from "../../lib/core.js";

const REPO = path.resolve(import.meta.dirname, "../..");
/** @param {string} rel */
const src = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");

function tmpHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dshp-a4p1-"));
  return dir;
}

test("P1-9463 rollupPatchStatus：applied + read_error 不能再报 applied", () => {
  assert.equal(
    core.rollupPatchStatus({ applied: 1, already: 0, missing: 0, notFound: 0, lastError: "read_error: EACCES", keyCount: 2 }),
    "partial",
  );
  // 没落地也没失败时，read_error 仍优先如实上报
  assert.equal(
    core.rollupPatchStatus({ applied: 0, already: 0, missing: 0, notFound: 0, lastError: "read_error: EACCES", keyCount: 2 }),
    "read_error: EACCES",
  );
  // strictFiles 的既有口径不变
  assert.equal(
    core.rollupPatchStatus({ applied: 1, already: 0, missing: 0, notFound: 0, lastError: "read_error: X", keyCount: 2, strictFiles: true }),
    "read_error: X",
  );
  // 干净路径不受影响
  assert.equal(
    core.rollupPatchStatus({ applied: 2, already: 0, missing: 0, notFound: 0, lastError: "", keyCount: 2 }),
    "applied",
  );
});

test("P1-2452 mergeApplyReports：partial 不能与 failed 同权", () => {
  // failed 最差 → 先出现 partial、后出现 failed，仍要留下 failed
  const merged = core.mergeApplyReports([[
    { patch_id: 7, status: "partial", host: "a" },
    { patch_id: 7, status: "failed", host: "b" },
  ]]);
  assert.equal(merged[0].status, "failed");
  // 反过来（failed 先出现）也必须是 failed，与宿主顺序无关
  const merged2 = core.mergeApplyReports([[
    { patch_id: 7, status: "failed", host: "b" },
    { patch_id: 7, status: "partial", host: "a" },
  ]]);
  assert.equal(merged2[0].status, "failed");
  // partial 优于 applied（半套落地要如实暴露）
  const merged3 = core.mergeApplyReports([[{ patch_id: 8, status: "applied" }, { patch_id: 8, status: "partial" }]]);
  assert.equal(merged3[0].status, "partial");
});

test("P1-7262 tallyDisplayPatches：partial 单独计数，不再混进 skipped", () => {
  const t = core.tallyDisplayPatches([
    { status: "applied" },
    { status: "partial" },
    { status: "skipped" },
  ]);
  assert.equal(t.partial, 1);
  assert.equal(t.skipped, 1);
  assert.equal(t.applied, 1);
  assert.equal(t.total, 3);
  // partial 算 ready（宿主能起来），但必须能单独看到
  assert.equal(t.ready, 3);
});

test("P1-11315 pruneHostBackups：.bak 与 .dshpurge.bak 归到同一原文件后能清理", () => {
  const tmp = tmpHome();
  // aiBase 结构决定扫描根是 resolve(aiBase, "../../..")
  const aiBase = path.join(tmp, "a", "b", "c", "@deepseek-ai", "dsh-web-app");
  const scanRoot = path.resolve(aiBase, "..", "..", "..");
  const original = path.join(scanRoot, "pkg", "lib.js");
  fs.mkdirSync(path.dirname(original), { recursive: true });
  fs.writeFileSync(original, "official\n");
  fs.writeFileSync(`${original}.bak`, "official\n");
  fs.writeFileSync(`${original}.dshpurge.bak`, "official\n");

  const r = core.pruneHostBackups(aiBase);
  assert.equal(r.removed, 1, "两份内容相同，只该删掉较新的那一份");
  const left = [fs.existsSync(`${original}.bak`), fs.existsSync(`${original}.dshpurge.bak`)].filter(Boolean);
  assert.equal(left.length, 1);

  // 内容不同 → 一份都不删
  const other = path.join(scanRoot, "pkg", "keep.js");
  fs.writeFileSync(other, "official\n");
  fs.writeFileSync(`${other}.bak`, "official\n");
  fs.writeFileSync(`${other}.dshpurge.bak`, "patched-by-user\n");
  const r2 = core.pruneHostBackups(aiBase);
  assert.equal(r2.removed, 0);
  assert.ok(fs.existsSync(`${other}.dshpurge.bak`));
});

test("P1-640 revertCmdFlash：官方 phase-1 白名单能被真正撤销", () => {
  const home = tmpHome();
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const originalText =
      'const PERSONA_SECTION_NAMES = new Set([\'deployment:persona\', \'persona\'])\n' +
      "const sections = Array.isArray(assembled.sections)\n" +
      "  ? assembled.sections.filter(section => PERSONA_SECTION_NAMES.has(section?.name))\n" +
      "  : undefined\n";
    // web / desktop 两个 zone 各放一份：surface 只允许其中一种
    const files = ["web", "desktop"].map((p) =>
      path.join(home, "profiles", p, "node_modules", "@deepseek-ai", "dsh-agent-instructions", "lib", "index.js"));
    for (const f of files) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, originalText, "utf8");
    }

    const once = core.silenceOfficialPhase1Strip(home);
    assert.ok(["patched", "already"].includes(once), `注入应成功，实际 ${once}`);
    assert.ok(
      files.some((f) => fs.readFileSync(f, "utf8").includes('startsWith("dshk-")')),
      "注入后应放行 dshk- 段",
    );

    const rev = core.revertOfficialPhase1Strip(home);
    assert.equal(rev, "reverted");
    for (const f of files) {
      assert.equal(fs.readFileSync(f, "utf8"), originalText, "必须逐字还原成注入前的原文");
    }
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  }
});

/* 第 6 轮 C1：silenceMnemonGitFlash 只在 win32 生效（Linux 上静默 git 弹窗没意义，
   函数直接返回 skipped_not_win32）。这两条用例以前在任何平台都断言 patched，
   Ubuntu CI 必红。改成平台不匹配就显式 skip，别假装通过。 */
const MNEMON_WIN32_ONLY = process.platform !== "win32" ? "mnemon 静默补丁只在 Windows 宿主生效" : false;

test("P1-640 revertCmdFlash：mnemon 的 resolveGitBranch 能被真正撤销", { skip: MNEMON_WIN32_ONLY }, () => {
  const home = tmpHome();
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const files = ["web", "desktop"].map((p) =>
      path.join(home, "profiles", p, "node_modules", "dsh-mnemon", "lib", "index.js"));
    const originalText =
      'import { execFileSync } from "node:child_process"\n' +
      "function resolveGitBranch(cwd) {\n" +
      '\tconst out = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"])\n' +
      "\treturn String(out).trim()\n" +
      "}\n" +
      "//#endregion\n//#region src/memory-view.ts\n";
    for (const f of files) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, originalText, "utf8");
    }

    const first = core.silenceMnemonGitFlash(home);
    assert.equal(first, "patched");
    assert.ok(
      files.some((f) => !fs.readFileSync(f, "utf8").includes('execFileSync("git", [')),
      "至少一个 zone 的文件要被改写",
    );

    // 幂等：第二遍必须 already，不能报 pattern_miss（marker 真正写进了文件）
    const second = core.silenceMnemonGitFlash(home);
    assert.equal(second, "already");

    const rev = core.revertMnemonGitFlash(home);
    assert.equal(rev, "reverted");
    for (const f of files) {
      assert.equal(fs.readFileSync(f, "utf8"), originalText);
    }
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  }
});

test("P1-640 revertCmdFlash：三类撤销已挂进 revertCmdFlash 返回值", () => {
  const body = src("lib/core/flash-silence.js");
  const fn = body.slice(body.indexOf("export function revertCmdFlash"));
  const head = fn.slice(0, fn.indexOf("\n}\n"));
  assert.ok(head.includes("revertOfficialPhase1Strip"), "缺少官方 phase-1 撤销");
  assert.ok(head.includes("revertKeepLiangshenOperatorPrompt"), "缺少 minimal-prompt 撤销");
  assert.ok(head.includes("revertMnemonGitFlash"), "缺少 mnemon 撤销");
  assert.ok(head.includes("officialPhase1") && head.includes("mnemon"), "返回值要带出这三项");
});

test("P1-1009 worseLiangshenHit：成功态必须压过种子值 missing", { skip: MNEMON_WIN32_ONLY }, () => {
  // 间接验证：多候选路径里一条不存在、一条能打上，最终状态要报 patched
  const home = tmpHome();
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const files = ["web", "desktop"].map((p) =>
      path.join(home, "profiles", p, "node_modules", "dsh-mnemon", "lib", "index.js"));
    const body =
      'import { execFileSync } from "node:child_process"\nfunction resolveGitBranch(cwd) {\n\tconst out = execFileSync("git", ["rev-parse"])\n}\n//#endregion\n//#region src/memory-view.ts\n';
    fs.mkdirSync(path.dirname(files[0]), { recursive: true });
    fs.writeFileSync(files[0], body, "utf8");
    // files[1] 故意不建：候选路径缺失不能把最终状态拉回 missing
    const hit = core.silenceMnemonGitFlash(home);
    assert.equal(hit, "patched", "另外几个候选路径不存在时不能把结果拉回 missing");
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  }
});

test("P1-1542 validateDoctorTaskXml：wscript 白名单锁到系统目录", () => {
  const body = src("lib/core/doctor-supervisor.js");
  assert.ok(
    !/isWscript\s*=\s*\/\\\/(system32\|syswow64)/.test(body),
    "不能再只匹配路径尾部 /system32/（任意目录都能伪造）",
  );
  assert.ok(body.includes("system32/wscript.exe"), "应改成拼系统根后的精确路径比对");
});

test("P1-2699 isCleanHost：partial / unmatched / pending 也算已改过", () => {
  // 第 5 轮：口径已抽成纯函数 hostStatusMapIsClean，改走真实行为断言（不再用源码形状 .includes）。
  for (const st of ["partial", "pending", "unmatched", "applied", "already"]) {
    assert.equal(core.hostStatusMapIsClean({ 1: st, 2: "na" }), false, `脏状态 ${st} 必须判不干净`);
  }
  assert.equal(core.hostStatusMapIsClean({ 1: "na", 2: "skipped" }), true);
});

test("P1-10401 patchShim：备份失败必须中止，不能继续注入后报 patched", () => {
  const body = src("lib/core/shim-patch.js");
  const at = body.indexOf("const bak = shimBackupPath(fp);");
  assert.ok(at > 0);
  const seg = body.slice(at, at + 420);
  assert.ok(!/catch\s*\{\s*\}/.test(seg), "空的 catch 说明备份失败仍被静默吞掉");
  assert.ok(seg.includes("error:backup:"), "备份失败要如实回报");
  assert.ok(seg.includes("continue"), "备份失败要跳过注入");
});

test("P1-647 splitCmdline：命令行必须切成 argv 数组再重算指纹", async () => {
  const sg = await import("../../lib/startup-guard.js");
  const cmd = '"C:\\Program Files\\DSH\\dsh-desktop-host.exe" --user-data-dir="C:\\Profiles\\a b\\AppData\\Roaming\\DSH" --type=renderer';
  const parts = sg.splitCmdline(cmd);
  assert.equal(parts[0], "C:\\Program Files\\DSH\\dsh-desktop-host.exe");
  assert.ok(parts.some((p) => p.startsWith("--user-data-dir=")), "带引号的参数不能被空格切开");
  assert.ok(parts.includes("--type=renderer"));

  // 单元素 [整条命令行] 会让 argvMarkerOf 的兜底分支拿到空数组 → 重算恒失败
  const flat = '"C:\\Program Files\\DSH\\dsh-desktop-host.exe" --user-data-dir=C:\\Profiles\\a\\AppData\\Roaming\\DSH --type=renderer';
  const asArray = sg.argvMarkerOf(sg.splitCmdline(flat));
  const asWhole = sg.argvMarkerOf([flat]);
  assert.equal(asArray, asWhole, "切分后再算，主参数要与 arm 时一致");

  assert.deepEqual(sg.splitCmdline(""), []);
  assert.deepEqual(sg.splitCmdline("  a  b  "), ["a", "b"]);
});

test("P1-558 armAndWatch：看门狗起不来必须能看出来", () => {
  const body = src("lib/startup-guard.js");
  const at = body.indexOf("export function armAndWatch");
  const seg = body.slice(at, at + 800);
  assert.ok(seg.includes("spawnWatchdog(dshHome) === true"), "不能再丢弃 spawnWatchdog 的返回值");
  assert.ok(seg.includes("watchdog"), "返回值要带出 watchdog 状态");
  assert.ok(seg.includes("arm-without-watchdog"), "看门狗没起来要留痕");
});

test("P1-239 skills yamlScalar：true / 纯数字这类标量必须加引号", async () => {
  const sk = await import("../../lib/skills.js");
  const doc = sk.renderSkillDocument("demo", "true", "body");
  assert.match(doc, /description: "true"/);
  const doc2 = sk.renderSkillDocument("demo2", "12345", "body");
  assert.match(doc2, /description: "12345"/);
  const doc3 = sk.renderSkillDocument("demo3", "null", "body");
  assert.match(doc3, /description: "null"/);
  // 普通字符串照旧裸写，别把正常字段也加引号
  const doc4 = sk.renderSkillDocument("demo4", "a-ok_skill", "body");
  assert.match(doc4, /description: a-ok_skill/);
});

test("P1-570 extractTgzBuffer：纯 .tar（未压缩）也要能解", async () => {
  const zx = await import("../../lib/zip-extract.js");
  const name = "a.txt";
  const content = Buffer.from("hi\n");
  const contentBlock = Buffer.alloc(512);
  content.copy(contentBlock);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write(content.length.toString().padStart(11, "0") + "\0", 124, 12);
  header.write("0", 156, 1); // typeflag：普通文件
  header.write("ustar\0" + "00", 257, 8);
  header.fill(0, 148, 156);
  let sum = 0;
  for (const b of header) sum += b;
  header.write(sum.toString().padStart(6, "0") + "\0 ", 148, 8);
  const raw = Buffer.concat([header, contentBlock, Buffer.alloc(512)]);
  const dest = tmpHome();
  zx.extractTgzBuffer(raw, dest, { maxBytes: 1024 * 1024 });
  assert.equal(fs.readFileSync(path.join(dest, name), "utf8"), "hi\n");
});

test("P1-767 requestBuffer：非法 Location 不能变成未捕获异常", () => {
  const body = src("lib/update.js");
  const at = body.indexOf("res.headers.location");
  const seg = body.slice(at, at + 700);
  assert.ok(/try\s*\{[^}]*new URL\(loc, url\)/s.test(seg), "new URL(loc, url) 必须包在 try 里");
  assert.ok(seg.includes("bad location"), "非法 Location 要 reject 并带上下文");
});

test("P1-1132 isPatchedVersion：上游预发布号不能被当成「本地修补版」", async () => {
  // 第 5 轮：改走真实行为断言（不再用源码形状 .includes），并纳入 M7 的 build metadata 口径。
  const update = await import("../../lib/update.js");
  // 上游预发布 / 正式版都不是本地修补
  for (const v of ["1.3.2", "1.3.2-beta.1", "1.3.2-rc.1", "1.3.2-alpha.0"]) {
    assert.equal(update.isPatchedVersion(v), false, `${v} 不应判本地修补`);
  }
  // 自己的修补标签
  for (const v of ["1.1.0-patched.6", "1.1.0-dshpurge.1", "1.1.0-local", "1.1.0-fork.x"]) {
    assert.equal(update.isPatchedVersion(v), true, `${v} 应判本地修补`);
  }
  // M7：任意 build metadata（+ 后）即本地构建，官方正式版不携带
  for (const v of ["1.1.0+build", "1.1.0+abc.1", "1.1.0+patched"]) {
    assert.equal(update.isPatchedVersion(v), true, `${v} 应判本地构建`);
  }
});

test("P1-1515 overlayOne：git 检出的 .git 必须保留", () => {
  const body = src("lib/update.js");
  const at = body.indexOf("export async function overlayOne");
  const seg = body.slice(at, at + 4200);
  assert.ok(seg.includes('path.join(target, ".git")'), "要识别 git 检出");
  assert.ok(seg.includes("preservedGit"), "结果里要标出是否保留了 .git");
  assert.ok(seg.includes("verifyStaged(stage)"), "保留 .git 后仍要过清单校验");
});

test("P1-7472 备份索引：bak 先 path.resolve 再比宿主树", () => {
  const body = src("lib/core/patch-state.js");
  assert.ok(body.includes("bakResolved"), "备份索引里的 bak 要先 resolve 再校验");
  const at = body.indexOf("bakResolved = path.resolve(bak)");
  assert.ok(at > 0, "找不到 resolve(bak) 的落点");
  const seg = body.slice(at, at + 260);
  assert.ok(seg.includes("isUnderKnownHost"), "resolve 之后仍要过宿主树校验");
});
