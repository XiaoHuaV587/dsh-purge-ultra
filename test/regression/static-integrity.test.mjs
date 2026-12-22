import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
/** @param {string} rel @returns {string} */
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
/** @param {string} dir @returns {string[]} */
const listCode = (dir) =>
  fs
    .readdirSync(path.join(ROOT, dir))
    .filter((n) => /\.(mjs|js)$/.test(n))
    .map((n) => path.join(dir, n));

describe("静态完整性守卫", () => {
  test("用了 node 内置符号就必须导入", () => {
    const NODE_SYMS = [
      "fileURLToPath", "pathToFileURL", "createHash", "randomBytes",
      "createCipheriv", "createDecipheriv", "execFileSync", "spawnSync",
      "mkdtempSync", "createRequire", "inflateSync", "deflateSync",
    ];
    const files = [
      ...listCode("lib"),
      ...listCode("lib/redteam"),
      ...listCode("bin"),
      ...listCode("scripts"),
      "install.mjs",
    ];
    const bad = [];
    for (const rel of files) {
      const src = read(rel);
      const head = src.slice(0, 4000);
      for (const sym of NODE_SYMS) {
        const used = new RegExp(`(^|[^.\\w])${sym}\\s*\\(`, "m").test(src);
        if (!used) continue;
        const imported =
          new RegExp(`import[^;]*\\b${sym}\\b[^;]*from`, "m").test(src) ||
          new RegExp(`(const|let|var)\\s+\\{[^}]*\\b${sym}\\b[^}]*\\}\\s*=`).test(head) ||
          new RegExp(`(const|let|var)\\s+\\{[^}]*\\b${sym}\\b[^}]*\\}\\s*=\\s*await\\s+import`).test(src) ||
          new RegExp(`function\\s+${sym}\\b`).test(src) ||
          new RegExp(`(const|let|var)\\s+${sym}\\s*=`).test(src);
        if (!imported) bad.push(`${rel}:${sym}`);
      }
    }
    assert.deepEqual(bad, []);
  });

  test("没有脚本用 new URL(import.meta.url).pathname 解析自身路径", () => {
    const bad = [];
    const badImport = [];
    for (const d of ["scripts", "lib", "bin"]) {
      for (const f of listCode(d)) {
        const t = read(f);
        /* v1.4.0-r9：两参数写法 new URL("./x.mjs", import.meta.url).pathname 同样要拦 */
        if (/new URL\([^)]*import\.meta\.url\)\.pathname/.test(t)) bad.push(f);
        /* v1.4.0-r9：动态 import 传裸路径在 Windows 上被当成 scheme 'd:'，必须 pathToFileURL */
        if (/import\((?!pathToFileURL)(path\.join\(|ROOT\b|HERE\b|\w+Path\b)/.test(t)) badImport.push(f);
      }
    }
    assert.deepEqual(bad, []);
    assert.deepEqual(badImport, []);
  });

  test("client 指向 /redteam/api 的 POST 全部带 CSRF 头", () => {
    const cj = read("client.js");
    const bad = [];
    for (const m of cj.matchAll(/fetch\(\s*["']\/redteam\/api["']/g)) {
      const seg = cj.slice(m.index, m.index + 400);
      if (/method:\s*["']POST["']/.test(seg) && !/x-purge-ultra-client/.test(seg)) {
        bad.push(seg.slice(0, 60).replace(/\s+/g, " "));
      }
    }
    assert.deepEqual(bad, []);
  });

  test("core 宿主写入不使用裸 fs.writeFileSync(fp,", () => {
    assert.equal(/fs\.writeFileSync\(fp,/.test(read(path.join("lib", "core.js"))), false);
  });

  test("入口文件没有裸调用未导入的 lib 导出", () => {
    const exports = new Map();
    for (const f of fs.readdirSync(path.join(ROOT, "lib")).filter((n) => n.endsWith(".js"))) {
      const t = read(path.join("lib", f));
      for (const m of t.matchAll(/export (?:async )?function (\w+)|export const (\w+)/g)) {
        const name = m[1] || m[2];
        if (!exports.has(name)) exports.set(name, new Set());
        exports.get(name).add(f);
      }
    }
    const bad = [];
    for (const rel of ["lib/index.js", "bin/purge-ultra.js", "lib/redteam/ui.js"]) {
      const src = read(rel)
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/(^|[^:])\/\/.*$/gm, "$1");
      const imported = new Set();
      for (const m of src.matchAll(/const\s*\{([^}]+)\}\s*=\s*await\s+import\(/g)) {
        for (const part of /** @type {string} */ (m[1]).split(",")) {
          const alias = /** @type {string} */ (part.split(" as ").pop());
          const name = /** @type {string} */ (alias.split(":").pop());
          imported.add(name.trim());
        }
      }
      for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from/g)) {
        for (const part of /** @type {string} */ (m[1]).split(",")) {
          imported.add(/** @type {string} */ (part.split(" as ").pop()).trim());
        }
      }
      for (const m of src.matchAll(/import \* as (\w+)/g)) imported.add(m[1]);
      const local = new Set([...src.matchAll(/(?:function|const|let|class)\s+(\w+)/g)].map((m) => m[1]));
      for (const m of src.matchAll(/(?<![\w.])([a-zA-Z_$][\w$]*)\s*\(/g)) {
        const name = m[1];
        if (imported.has(name) || local.has(name)) continue;
        if (exports.has(name)) bad.push(`${rel}: ${name}`);
      }
    }
    assert.deepEqual(bad, []);
  });

  test("启动自检在 settleInstalledPatches 入口调度，早返回路径也不漏", () => {
    const src = read(path.join("lib", "bootstrap", "startup.js"));
    const fnStart = src.indexOf("async function settleInstalledPatches");
    assert.notEqual(fnStart, -1);
    const bodyOpen = src.indexOf("{", fnStart);
    const callIdx = src.indexOf("scheduleStartupSelfcheck(", bodyOpen);
    assert.notEqual(callIdx, -1, "settleInstalledPatches 内必须调度启动自检");
    // 入口调度：第一次调用之前不允许出现 return / await（否则又会被某条早返回跳过）。
    const head = src.slice(bodyOpen, callIdx);
    assert.equal(/\breturn\b/.test(head), false, "自检调度之前不能有 return");
    assert.equal(/\bawait\b/.test(head), false, "自检调度之前不能有 await");
    // 全文件只保留一个调用点（函数定义那处不算），避免入口、末尾各调一次的重复。
    const callSites = src.match(/(?<!function )scheduleStartupSelfcheck\(/g) || [];
    assert.equal(callSites.length, 1, `期望 1 个调度点，实际 ${callSites.length}`);
  });

  test("回归用例不许用「素材不存在就 return」冒充通过", () => {
    /* R9-4 的教训：`if (!fs.existsSync(zip)) return;` 会让一条 test 一个断言都不执行，
       而 node:test 照样把它计成 pass。发布包里没有 dist/，于是那两条 ZIP 用例
       从来没真跑过，报告里却是绿的。素材缺失要么 t.skip 显式跳过，要么直接 fail。 */
    const bad = [];
    for (const rel of listCode("test/regression")) {
      if (!rel.endsWith(".test.mjs")) continue;
      const src = read(rel);
      const code = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
      const re = /if\s*\(\s*!?\s*(?:fs\.)?existsSync\b[\s\S]{0,120}?\)\s*(?:\{\s*)?return\s*[;}]/g;
      if (re.test(code)) bad.push(rel);
    }
    assert.deepEqual(bad, [], "改用 skip 显式跳过，或让素材缺失直接失败，不要假通过");
  });
});
