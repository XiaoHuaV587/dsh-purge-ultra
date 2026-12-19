import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const HERE = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
/** @param {string} rel @returns {string} */
const read = (rel) => fs.readFileSync(path.join(HERE, rel), "utf8");

/* ---------- P1-249 release.mjs：可执行位写成了 0o100754 ---------- */
test("release：EXEC_MODE 必须是 0o100755（0x81ED0000）", () => {
  const src = read("scripts/release.mjs");
  const m = /\$EXEC_MODE = (-?\d+)/.exec(src);
  assert.ok(m, "找不到 $EXEC_MODE 常量");
  const val = Number(m[1]);
  // Zip 的 ExternalAttributes 高 16 位就是 unix mode，0o100755 = 0x81ED
  assert.equal(val + 0x100000000, 0x81ed0000, `EXEC_MODE=${val} 不是 0o100755`);
  const fm = /** @type {RegExpExecArray} */ (/\$FILE_MODE = (-?\d+)/.exec(src));
  assert.equal(Number(fm[1]) + 0x100000000, 0x81a40000);
});

test("release：bin/* 与 *.sh 走 EXEC_MODE，其余走 FILE_MODE", () => {
  const src = read("scripts/release.mjs");
  assert.match(src, /\$rel -like '\*\/bin\/\*'[^\n]*\$EXEC_MODE/);
  assert.match(src, /ExternalAttributes = \$FILE_MODE/);
});

/* ---------- P1-21 audit.mjs：--ai-base=X 被静默丢弃 ---------- */
test("audit：--ai-base=X 与 --ai-base X 都能取到值", () => {
  const src = read("scripts/audit.mjs");
  assert.match(src, /startsWith\("--ai-base="\)/, "不支持等号写法");
  assert.match(src, /\.slice\("--ai-base="\.length\)/);
  assert.match(src, /process\.exit\(2\)/, "缺值时必须硬失败，不能静默扫全盘");
});

test("audit：--ai-base 后面缺值 / 跟了别的开关，直接 exit 2", () => {
  const script = path.join(HERE, "scripts/audit.mjs");
  const out = runNode([script, "--ai-base"]);
  assert.equal(out.status, 2, "缺值仍然继续执行了：" + out.stderr.slice(0, 200));
});

test("audit：--ai-base= 空值同样 exit 2", () => {
  const script = path.join(HERE, "scripts/audit.mjs");
  const out = runNode([script, "--ai-base="]);
  assert.equal(out.status, 2);
});

/* ---------- P1-110 check-anchors：半套落地被报成 applied ---------- */
test("check-anchors：多文件补丁必须区分 partial", () => {
  const src = read("scripts/check-anchors.mjs");
  assert.match(src, /sawApplied && sawNotFound\) status = "partial"/);
  assert.match(src, /else if \(sawApplied\) status = "applied"/);
  assert.match(src, /else if \(sawNotFound\) status = "not-found"/);
  // 旧写法（三目一条链）必须不再存在
  assert.ok(!/status = sawApplied \? "applied"/.test(src), "旧的单链判定还在");
});

/* ---------- P1-38 export：--out 指到靶标目录会先删证据 ---------- */
test("export：输出目录与截图源重叠时拒绝执行", () => {
  const src = read("scripts/export-engagement-report.mjs");
  assert.match(src, /srcReal === dstReal/);
  assert.match(src, /dstReal\.startsWith\(srcReal \+ sep\)/);
  assert.match(src, /srcReal\.startsWith\(dstReal \+ sep\)/);
  assert.match(src, /import \{ join, resolve, sep \}/, "少了 sep 导入");
  // 重叠判断必须排在 rmSync 之前
  assert.ok(src.indexOf("overlap") < src.indexOf("rmSync(shotsDst"),
    "重叠检查在删除之后，脚本第一次跑就把证据删了");
});

test("export：重叠判断本身行为正确（同目录 / 互为父子都算重叠）", () => {
  const sep = path.sep;
  /** @param {string} srcReal @param {string} dstReal @returns {boolean} */
  const overlap = (srcReal, dstReal) =>
    srcReal === dstReal || dstReal.startsWith(srcReal + sep) || srcReal.startsWith(dstReal + sep);
  const srcDir = path.join(os.tmpdir(), "eng", "id", "shots");
  assert.equal(overlap(srcDir, srcDir), true);
  assert.equal(overlap(srcDir, path.join(os.tmpdir(), "eng", "id")), true);
  assert.equal(overlap(srcDir, path.join(os.tmpdir(), "eng", "id", "shots", "sub")), true);
  assert.equal(overlap(srcDir, path.join(os.tmpdir(), "out", "shots")), false);
});

/* ---------- P1-50 probe-host：mismatch 恒空 ---------- */
test("probe-host：pattern_not_found / missing_file / partial 都要映射出来", () => {
  const src = read("scripts/probe-host.mjs");
  assert.match(src, /raw === "pattern_not_found"/);
  assert.match(src, /raw === "missing_file"\) verdict = "missing"/);
  assert.match(src, /raw === "partial"\) verdict = exists \? "partial" : "missing"/);
  assert.match(src, /read_error/);
});

/* ---------- P1-132 patch-client-dock：PURGE_CSS 结束位置反推 ---------- */
test("patch-client-dock：从 PURGE_CSS 声明处正向找行首 `;", () => {
  const src = read("scripts/patch-client-dock.mjs");
  assert.ok(!/lastIndexOf\("`;", purgeCssEnd\)/.test(src), "还在向前反推结束位置");
  assert.match(src, /indexOf\("const PURGE_CSS"\)/);
  const m = /const endRe = (\/.*?\/[a-z]*);/.exec(src);
  assert.ok(m, "找不到行首 `; 的正则");
  const re = eval(m[1]);
  const sample = "const PURGE_CSS = `\n.a{}\n`;\n\t\tconst REWIND_CSS = `\n.b{}\n`;\n";
  const start = sample.indexOf("const PURGE_CSS");
  re.lastIndex = start;
  const hit = re.exec(sample);
  assert.ok(hit, "正则没匹配到");
  assert.equal(sample.slice(hit.index + 1, hit.index + 3), "`;", "定位到的不是 PURGE_CSS 的收尾");
});

/** @param {string[]} args @returns {{status:number,stdout:string,stderr:string}} */
function runNode(args) {
  try {
    execFileSync(process.execPath, args, { stdio: "pipe", timeout: 60000 });
    return { status: 0, stdout: "", stderr: "" };
  } catch (e) {
    const error = /** @type {{status?:unknown,stdout?:unknown,stderr?:unknown,message?:unknown}} */ (e);
    return {
      status: typeof error.status === "number" ? error.status : -1,
      stdout: String(error.stdout || ""),
      stderr: String(error.stderr || (error.message || "")),
    };
  }
}
