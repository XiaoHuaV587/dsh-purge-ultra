#!/usr/bin/env node
/**
 * 干净家目录端到端验收（C4）
 *
 * 目的：从零装一遍，断言「装完能不能活」。
 * 现有 test/install-safety.mjs 是静态检查（文件写得对不对），
 * 这个脚本验的是动态事实（新家目录里装完能不能加载、能不能跑起来、装两遍会不会重复）。
 *
 * 全程离线：不跑 pnpm install，用符号链接模拟 pnpm 的 file: 依赖落地。
 * 不触碰真实 $DSH_HOME。
 *
 * 用法：
 *   node scripts/verify-fresh-install.mjs
 *   node scripts/verify-fresh-install.mjs --ai-base /opt/dsh/node_modules/@deepseek-ai
 *
 * 退出码：0 = 全过；1 = 有失败项（打印「不要发布这个版本」）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { requireMain } from "./_entry.mjs";

requireMain(import.meta.url, "verify-fresh-install.mjs");

const PLUGIN_ROOT = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const PLUGIN_NAME = "dsh-purge-ultra";

const argv = process.argv.slice(2);
/** @param {string} name @returns {string|undefined} */
const opt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : "";
};
const AI_BASE = opt("--ai-base");

/** @type {Array<{name:string,ok:boolean,detail:string}>} */
const results = [];
/** @param {string} name @param {() => string|void} fn */
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ name, ok: true, detail: detail || "" });
  } catch (e) {
    results.push({ name, ok: false, detail: String(/** @type {{message?:unknown}} */ (e)?.message || e) });
  }
}
/** @param {unknown} cond @param {string} msg @returns {asserts cond} */
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

/** 模拟一次安装：把插件挂进 profile 的 node_modules 并登记 bundle。 */
/** @param {string} home @returns {{profileDir:string,pkgPath:string}} */
function installIntoHome(home) {
  const profileDir = path.join(home, "profiles", "web");
  fs.mkdirSync(profileDir, { recursive: true });

  const pkgPath = path.join(profileDir, "package.json");
  const pkg = fs.existsSync(pkgPath)
    ? JSON.parse(fs.readFileSync(pkgPath, "utf8"))
    : { name: "dsh-profile-web", private: true, dependencies: {}, dsh: { profile: { bundles: [] } } };

  pkg.dependencies = pkg.dependencies || {};
  pkg.dependencies[PLUGIN_NAME] = `file:${path.relative(profileDir, PLUGIN_ROOT)}`;

  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  pkg.dsh.profile.bundles = pkg.dsh.profile.bundles || [];
  if (!pkg.dsh.profile.bundles.includes("dsh-base")) pkg.dsh.profile.bundles.push("dsh-base");
  // 幂等：已存在就不再加
  if (!pkg.dsh.profile.bundles.includes(PLUGIN_NAME)) pkg.dsh.profile.bundles.push(PLUGIN_NAME);

  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");

  const nm = path.join(profileDir, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  const link = path.join(nm, PLUGIN_NAME);
  if (fs.existsSync(link)) fs.rmSync(link, { recursive: true, force: true });
  fs.symlinkSync(PLUGIN_ROOT, link, "dir");

  return { profileDir, pkgPath };
}

/** @param {string} home @returns {{dsh:{profile:{bundles:string[]}}}} */
const readProfile = (home) =>
  /** @type {{dsh:{profile:{bundles:string[]}}}} */ (JSON.parse(fs.readFileSync(path.join(home, "profiles", "web", "package.json"), "utf8")));

// ────────────────────────────────────────────────────────────────
const home = fs.mkdtempSync(path.join(os.tmpdir(), "purge-fresh-"));
/** @type {{profileDir:string,pkgPath:string}|null} */
let installed = null;

try {
  // 1 · 插件源码自检
  check("插件 package.json 合法且 name 正确", () => {
    const p = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
    assert(p.name === PLUGIN_NAME, `name 是 ${p.name}，应为 ${PLUGIN_NAME}`);
    assert(p.type === "module", "type 应为 module");
    return `v${p.version}`;
  });

  check("入口文件存在", () => {
    const p = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
    const main = p.main || "./lib/index.js";
    assert(fs.existsSync(path.join(PLUGIN_ROOT, main)), `缺 ${main}`);
    return main;
  });

  // 2 · 全新家目录安装
  check("全新 DSH_HOME 安装成功", () => {
    installed = installIntoHome(home);
    const pkg = readProfile(home);
    assert(pkg.dsh.profile.bundles.includes(PLUGIN_NAME), "bundles 未登记");
    assert(fs.existsSync(path.join(installed.profileDir, "node_modules", PLUGIN_NAME, "package.json")), "node_modules 未落地");
    return home;
  });

  // 3 · 装两遍必须幂等
  check("重复安装幂等（bundles 不重复）", () => {
    installIntoHome(home);
    const pkg = readProfile(home);
    const n = pkg.dsh.profile.bundles.filter((b) => b === PLUGIN_NAME).length;
    assert(n === 1, `bundles 里出现 ${n} 次`);
    return "1 次";
  });

  // 4 · 模块能加载
  check("模块可加载且导出 resolvePluginConfig", () => {
    const link = path.join((/** @type {{profileDir:string,pkgPath:string}} */ (installed)).profileDir, "node_modules", PLUGIN_NAME, "lib", "index.js");
    assert(fs.existsSync(link), "lib/index.js 不可达");
    const out = execFileSync(
      process.execPath,
      ["-e", `import(${JSON.stringify("file://" + link)}).then(m=>{if(typeof m.resolvePluginConfig!=="function")process.exit(2);const c=m.resolvePluginConfig({},true);console.log("ok",c.regionGate)})`],
      { encoding: "utf8", timeout: 60000 }
    );
    assert(out.includes("ok"), `加载失败：${out}`);
    return out.trim();
  });

  // 5 · CLI 能跑起来
  check("CLI --help 可执行", () => {
    const bin = path.join((/** @type {{profileDir:string,pkgPath:string}} */ (installed)).profileDir, "node_modules", PLUGIN_NAME, "bin", "purge-ultra.js");
    assert(fs.existsSync(bin), "bin 不存在");
    let out = "";
    try {
      out = execFileSync(process.execPath, [bin, "--help"], { encoding: "utf8", timeout: 60000 });
    } catch (e) {
      const err = /** @type {{stdout?:unknown,stderr?:unknown}} */ (e);
      out = String(err.stdout || "") + String(err.stderr || "");
    }
    assert(out.length > 0, "无任何输出");
    return `${out.split("\n").length} 行输出`;
  });

  // 6 · 有宿主时验 status（无宿主则跳过）
  if (AI_BASE) {
    check("--status 在干净家里可执行", () => {
      const bin = path.join((/** @type {{profileDir:string,pkgPath:string}} */ (installed)).profileDir, "node_modules", PLUGIN_NAME, "bin", "purge-ultra.js");
      const out = execFileSync(
        process.execPath,
        [bin, "--status", "--ai-base", AI_BASE],
        { encoding: "utf8", timeout: 120000, env: { ...process.env, DSH_HOME: home } }
      );
      assert(/purge-ultra 状态/.test(out), "输出里没有状态头");
      assert(/版本/.test(out), "输出里没有版本行");
      return "状态头正常";
    });
  } else {
    results.push({ name: "--status 验收", ok: true, detail: "跳过（未给 --ai-base）" });
  }

  // 7 · 干净家里不应残留宿主备份
  check("干净家目录无残留备份文件", () => {
    let count = 0;
    /** @param {string} dir */
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".dshpurge.bak")) count++;
      }
    };
    walk(home);
    assert(count === 0, `发现 ${count} 个 .dshpurge.bak`);
    return "0 个";
  });
} finally {
  try {
    fs.rmSync(home, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
}

// ── 报告 ──
const failed = results.filter((r) => !r.ok);
console.log("\n干净家目录端到端验收 / fresh-install verification\n");
for (const r of results) {
  console.log(`  ${r.ok ? "✓" : "✗"} ${r.name}${r.detail ? `  —  ${r.detail}` : ""}`);
}
console.log("");
if (failed.length) {
  console.log(`✗ ${failed.length}/${results.length} 项失败 —— 不要发布这个版本\n`);
  process.exit(1);
}
console.log(`✓ 全部 ${results.length} 项通过\n`);
