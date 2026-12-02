/**
 * 第 6 轮 C 组（工程项）回归：
 *  C2 t.skip() 之后必须 return，否则 skip 了还继续跑断言；
 *  C3 scripts/*.mjs 被 import 时不能执行副作用（要有入口守卫）；
 *  C4 out/ 这类构建产物不能进 git / npm / 安装包 / MANIFEST；
 *  C5 package.json 的 files 不能把 test/ 和 .github/ 打进包。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.parse(path.dirname(fileURLToPath(import.meta.url))).root
  ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
  : "";

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const relOf = (abs) => path.relative(ROOT, abs).split(path.sep).join("/");

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

test("C2 任何 t.skip() 后面都必须紧跟 return，不能 skip 了还继续跑", () => {
  const files = walk(path.join(ROOT, "test")).filter((f) => f.endsWith(".mjs"));
  const bad = [];
  for (const f of files) {
    const rel = relOf(f);
    const src = fs.readFileSync(f, "utf8");
    const lines = src.split(/\r?\n/);
    lines.forEach((line, i) => {
      if (!/\bt\.skip\(|\bctx\.skip\(/.test(line)) return;
      /* 同一行自带 return 也算。 */
      if (/\breturn\b/.test(line)) return;
      const next = (lines[i + 1] || "").trim();
      if (!next.startsWith("return")) bad.push(`${rel}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(bad, [], `以下 skip 没有 return：\n${bad.join("\n")}`);
});

test("C3 scripts 入口守卫：CLI 被 import 必须立刻抛错，纯库模块可安全 import", async () => {
  const dir = path.join(ROOT, "scripts");
  const files = fs.readdirSync(dir).filter((n) => n.endsWith(".mjs")).map((n) => path.join(dir, n));
  /* 纯函数库（只导出、无顶层副作用，被测试直接 import）：允许 import。
     check-anchors.mjs 虽然带 CLI 说明，但顶层只有函数，test/regression/check-anchors.test.mjs
     就是直接 import 它的 inspectAnchors —— 硬守卫会误伤。 */
  const PURE_LIB = new Set([
    "scripts/eval-judge.mjs",
    "scripts/sync-readme-version.mjs",
    "scripts/check-anchors.mjs",
    "scripts/_entry.mjs",
  ]);
  const missing = [];
  for (const f of files) {
    const rel = relOf(f);
    if (PURE_LIB.has(rel)) continue;
    const src = fs.readFileSync(f, "utf8");
    const hasGuard = /requireMain\(import\.meta\.url/.test(src) || /isMainModule\(import\.meta\.url\)/.test(src);
    if (!hasGuard) missing.push(rel);
  }
  assert.deepEqual(missing, [], `这些 CLI 脚本没有入口守卫：\n${missing.join("\n")}`);

  for (const f of files) {
    const rel = relOf(f);
    const before = fs.readdirSync(ROOT).sort().join("|");
    let error = null;
    try {
      await import(pathToFileURL(f).href);
    } catch (e) {
      error = e;
    }
    assert.equal(fs.readdirSync(ROOT).sort().join("|"), before, `${rel} 被 import 时改了仓库根目录`);
    if (PURE_LIB.has(rel)) {
      assert.equal(error, null, `${rel} 是纯库，import 不该报错：${error?.message}`);
    } else if (error) {
      /* 硬守卫脚本：抛错要说明原因，便于排查误 import。 */
      assert.ok(/CLI 入口|不支持被 import/.test(String(error.message)), `${rel} 抛的错要说明原因：${error.message}`);
    }
  }
});

test("C4 构建产物 out/ 不能进 git / npm / 安装包 / MANIFEST", () => {
  for (const rel of [".gitignore", ".npmignore"]) {
    if (!fs.existsSync(path.join(ROOT, rel))) continue;
    const src = read(rel);
    assert.ok(/^\s*\/?out\/?\s*$/m.test(src), `${rel} 必须忽略 out/`);
  }
  const pkg = JSON.parse(read("package.json"));
  const files = pkg.files || [];
  const excludes = files.filter((f) => typeof f === "string" && !f.startsWith("!") && /^out\//.test(f));
  assert.deepEqual(excludes, [], "package.json files 不能包含 out/");
  const inst = read("install.mjs");
  assert.ok(/install-exclude/.test(inst), "install.mjs 必须走统一的排除清单");
  const ex = read("lib/install-exclude.js");
  assert.ok(/["']out["']/.test(ex), "install-exclude 的目录黑名单里必须有 out");
  const manifest = fs.existsSync(path.join(ROOT, "MANIFEST.json")) ? read("MANIFEST.json") : "";
  if (manifest) assert.ok(!/"?out\/.*\.(js|json)"/.test(manifest), "MANIFEST 不能收录 out/ 下文件");
});

/* r7 H3 推翻了原 C5 口径：test/ 与 .github/ 必须随 npm 包发布 ——
   MANIFEST 列着这些文件，npm pack 若裁掉，verifyManifest 必 exit 3，
   npm 安装路径整条断掉。这里改为断言它们在 files 白名单里。 */
test("C5（r7 H3 修订）test/ 与 .github/ 必须在 npm files 白名单内", () => {
  const pkg = JSON.parse(read("package.json"));
  const files = pkg.files || [];
  for (const want of ["test", ".github"]) {
    assert.ok(
      files.some((f) => typeof f === "string" && !f.startsWith("!") && (f === want || f.startsWith(want + "/"))),
      `files 白名单缺少 ${want}，npm pack 会漏掉 MANIFEST 列出的文件`,
    );
  }
});
