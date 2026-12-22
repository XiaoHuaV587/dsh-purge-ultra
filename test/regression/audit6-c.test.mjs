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
import { isInstallExcluded } from "../../lib/install-exclude.js";

const ROOT = path.parse(path.dirname(fileURLToPath(import.meta.url))).root
  ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
  : "";

/** @param {string} rel @returns {string} */
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
/** @param {string} abs @returns {string} */
const relOf = (abs) => path.relative(ROOT, abs).split(path.sep).join("/");

/** @param {string} dir @param {string[]} [out] @returns {string[]} */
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
  /** @type {string[]} */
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
    "scripts/client-parts.mjs",
    "scripts/runtime-files.mjs",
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
    /** @type {Error | null} */
    let error = null;
    try {
      await import(pathToFileURL(f).href);
    } catch (e) {
      error = /** @type {Error} */ (e);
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
  const pkg = /** @type {{files?: unknown[]}} */ (JSON.parse(read("package.json")));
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
  const pkg = /** @type {{files?: unknown[]}} */ (JSON.parse(read("package.json")));
  const files = pkg.files || [];
  for (const want of ["test", ".github"]) {
    assert.ok(
      files.some((f) => typeof f === "string" && !f.startsWith("!") && (f === want || f.startsWith(want + "/"))),
      `files 白名单缺少 ${want}，npm pack 会漏掉 MANIFEST 列出的文件`,
    );
  }
});

test("Release ZIP 必须生成并上传 SHA-256 侧车文件", () => {
  const pack = read("scripts/pack-release.mjs");
  const releaseWorkflow = read(".github/workflows/release.yml");
  assert.match(pack, /\.sha256/, "打包脚本必须写出 .sha256 侧车文件");
  assert.match(pack, /createHash\("sha256"\)\.update\(zip\)/, "侧车摘要必须覆盖完整 ZIP 字节");
  assert.match(releaseWorkflow, /dist\/\*\.sha256/, "Release workflow 必须上传 .sha256 侧车文件");
});

test("package.files 单文件条目必须已登记进 MANIFEST", () => {
  const pkg = /** @type {{files?: unknown[]}} */ (JSON.parse(read("package.json")));
  const manifest = /** @type {{files?: Record<string, unknown>}} */ (JSON.parse(read("MANIFEST.json")));
  const listed = new Set(Object.keys(manifest.files || {}));
  const missing = (pkg.files || []).filter((f) => typeof f === "string"
    && !f.includes("/")
    && f !== "MANIFEST.json"
    && !fs.existsSync(path.join(ROOT, f))
    && !listed.has(f));
  assert.deepEqual(missing, [], "package.files 不能列出 MANIFEST 未登记的根目录单文件");
  const listedRoot = [...listed].filter((f) => !f.includes("/") && f !== "package.json");
  const omitted = listedRoot.filter((f) => !(pkg.files || []).includes(f));
  assert.deepEqual(omitted, [], "MANIFEST 根目录文件必须列入 npm files，避免 npm 包缺文件导致校验失败");
});

test("历史 alpha 升级报告不进入安装包、npm files 或 MANIFEST", () => {
  const pkg = /** @type {{files?: unknown[]}} */ (JSON.parse(read("package.json")));
  const manifest = /** @type {{files?: Record<string, unknown>}} */ (JSON.parse(read("MANIFEST.json")));
  const listed = new Set(Object.keys(manifest.files || {}));
  const reportPattern = /^UPGRADE-REPORT-1\.4\.0-alpha\.\d+\.md$/;
  const listedReports = [...listed].filter((rel) => reportPattern.test(path.basename(rel)));
  const fileReports = (pkg.files || []).filter((rel) => typeof rel === "string" && reportPattern.test(path.basename(rel)));
  assert.deepEqual(listedReports, [], "发布 MANIFEST 不应登记历史 alpha 升级报告");
  assert.deepEqual(fileReports, [], "npm files 白名单不应列出历史 alpha 升级报告");

  /* 发布包内不会保留历史报告样本；这里用合成路径验证纯排除口径。
     只有源码仓库（存在 .git）才要求报告样本仍保留在工作树，避免源码树误删历史记录。 */
  const syntheticReports = [
    "UPGRADE-REPORT-1.4.0-alpha.1.md",
    "UPGRADE-REPORT-1.4.0-alpha.5.md",
    "UPGRADE-REPORT-1.4.0-alpha.14.md",
  ];
  for (const rel of syntheticReports) {
    assert.ok(isInstallExcluded(rel, false), `${rel} 应被安装排除口径排除`);
  }

  if (fs.existsSync(path.join(ROOT, ".git"))) {
      /** @type {string[]} */
      const sourceReports = fs.readdirSync(ROOT).filter((n) => reportPattern.test(n));
    assert.ok(sourceReports.length > 0, "源码仓库应保留历史 alpha 报告样本，只是不打进安装包");
    for (const rel of sourceReports) {
      assert.ok(!listed.has(rel), `${rel} 不应登记进发布 MANIFEST`);
      assert.ok(!(pkg.files || []).includes(rel), `${rel} 不应进入 npm files 白名单`);
    }
  }
});

test("覆盖率门槛只统计 lib 服务端代码，并在 Linux CI 强制执行", () => {
  const pkg = JSON.parse(read("package.json"));
  const coverage = String(pkg.scripts?.["test:coverage"] || "");
  assert.match(coverage, /--experimental-test-coverage/, "覆盖率脚本必须启用 Node 覆盖率");
  assert.match(coverage, /--test-coverage-include=lib\/\*\*\/\*\.js/, "覆盖率只应纳入 lib 服务端代码");
  assert.match(coverage, /--test-coverage-exclude=lib\/redteam\/client\.js/, "浏览器客户端 bundle 不应计入服务端覆盖率");
  for (const flag of ["--test-coverage-lines=58", "--test-coverage-branches=58", "--test-coverage-functions=58"]) {
    assert.match(coverage, new RegExp(flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `覆盖率脚本必须包含 ${flag}`);
  }

  const ci = read(".github/workflows/ci.yml");
  const linuxJob = ci.split(/\n  windows:/)[0] || "";
  const windowsJob = ci.split(/\n  windows:/)[1] || "";
  assert.match(linuxJob, /Regression tests and coverage gate[\s\S]*?npm run test:coverage/, "Linux CI 必须跑覆盖率门槛");
  assert.match(windowsJob, /npm run test:serial/, "Windows 回归仍走串行测试，避免重复覆盖率开销");
});
