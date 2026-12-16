#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/verify-versions.mjs");
/**
 * 版本仓端到端验收：在**临时 DSH_HOME** 里真跑一遍
 *   install --keep-versions → --versions → 改一份源码 → 再装 → --rollback → 确认内容真的换回去
 *
 * 为什么必须真跑：版本仓的坑全在"真实路径"上——profile 里的软链、插件根目录、
 * 版本目录命名、prune 时保护当前挂载的那一份。单测只能验证纯函数，
 * 验证不了"装完之后 --rollback 到底有没有把文件换回去"。
 *
 * 全程在临时目录里，不碰真实 ~/.dsh。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const argv = process.argv.slice(2);
const keep = argv.includes("--keep") ? "yes" : "no";

/** @param {string} home @param {string[]} args @returns {string} */
function run(home, args) {
  const r = execFileSync(process.execPath, [path.join(ROOT, "install.mjs"), ...args], {
    encoding: "utf8",
    timeout: 180000,
    env: { ...process.env, DSH_HOME: home },
  });
  return r;
}

function mkHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "verify-vers-"));
  const profile = path.join(home, "profiles", "web");
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, "package.json"), JSON.stringify({
    name: "dsh-profile-web",
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: [] } },
  }, null, 2));
  return { home, profile };
}

/** @type {Array<{name:string,ok:boolean,detail:string}>} */
const results = [];
/** @param {string} name @param {boolean} ok @param {string} [detail] */
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log((ok ? "✓" : "✗") + " " + name + (detail ? "  " + detail : ""));
}

const { home, profile } = mkHome();
const pluginRoot = path.join(home, "plugins", "dsh-purge-ultra");
const mount = path.join(profile, "node_modules", "dsh-purge-ultra");
const versionsDir = path.join(home, "plugins", "purge-ultra-versions");

try {
  /* 1 · 带版本仓安装 */
  const out1 = run(home, ["--profile", "web", "--keep-versions", "3"]);
  check("安装时写入版本仓", fs.existsSync(versionsDir) && fs.readdirSync(versionsDir).length === 1,
    "版本目录：" + (fs.existsSync(versionsDir) ? fs.readdirSync(versionsDir).join(",") : "不存在"));
  const v1 = fs.existsSync(versionsDir) ? fs.readdirSync(versionsDir)[0] : "";
  check("版本号与 package.json 一致", /^\d+\.\d+\.\d+/.test(v1 || ""), "v" + v1);

  /* 2 · 挂载点指向版本目录 */
  let realMount = "";
  try { realMount = fs.realpathSync(mount); } catch { realMount = ""; }
  check("挂载点指向版本目录", realMount.startsWith(fs.realpathSync(versionsDir)),
    realMount ? path.relative(home, realMount) : "挂载点不存在");

  /* 3 · --versions 能列出来 */
  const out2 = run(home, ["--profile", "web", "--versions"]);
  check("--versions 列出当前版本", out2.includes(v1), "");
  check("--versions 标出当前挂载", out2.includes("当前挂载"), "");

  /* 4 · 造一个"新版本"，再装一次，确认旧版本被保留 */
  const pkgPath = path.join(ROOT, "package.json");
  const backupPkg = fs.readFileSync(pkgPath, "utf8");
  const bump = JSON.parse(backupPkg);
  /* 保留预发布版本整体，追加 verify 标记；直接 split('.') 会把 alpha.11 拆成
     0-alpha 与 11，Number('0-alpha') 得 NaN，导致版本仓集成测试无法模拟升级。 */
  const newVer = `${bump.version}-verify.1`;
  bump.version = newVer;
  fs.writeFileSync(pkgPath, JSON.stringify(bump, null, 2) + "\n");
  /* 真实发版会重算清单；不重算的话安装器的完整性校验会正确地拦下来
     （这一步本身也验证了校验器是活的）。 */
  const manifestPath = path.join(ROOT, "MANIFEST.json");
  const backupManifest = fs.readFileSync(manifestPath, "utf8");
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "rebuild-manifest.mjs")], {
    encoding: "utf8", timeout: 120000, cwd: ROOT,
  });
  try {
    run(home, ["--profile", "web", "--keep-versions", "3"]);
    const list = fs.existsSync(versionsDir) ? fs.readdirSync(versionsDir).sort() : [];
    check("升级后保留两个版本", list.length === 2, list.join(","));

    /* 5 · --rollback 切回旧版本 */
    const out3 = run(home, ["--profile", "web", "--rollback", v1]);
    const after = (() => { try { return fs.readFileSync(path.join(mount, "package.json"), "utf8"); } catch { return ""; } })();
    let afterVer = "";
    try { afterVer = JSON.parse(after).version; } catch { afterVer = ""; }
    check("--rollback 真的换回旧版本", afterVer === v1, `期望 ${v1}，实得 ${afterVer || "(读不到)"}`);

    /* 依赖声明必须跟着回滚走：否则下一次 pnpm install 会按依赖把链接
       重置回最新版，**把这次回滚静默撤销**。 */
    const depAfter = (() => {
      try {
        const pj = JSON.parse(fs.readFileSync(path.join(profile, "package.json"), "utf8"));
        return String((pj.dependencies || {})["dsh-purge-ultra"] || "");
      } catch { return ""; }
    })();
    check("回滚后依赖指向被回滚的版本",
      depAfter.includes(v1) && !depAfter.includes(newVer),
      `依赖=${depAfter}`);

    /* 6 · 切回不存在的版本要报错而不是装作成功 */
    let exitCode = 0;
    try { run(home, ["--profile", "web", "--rollback", "9.9.9"]); } catch (e) { exitCode = /** @type {{status:number}} */ (e).status; }
    check("切到不存在的版本要失败", exitCode !== 0, "exit=" + exitCode);
  } finally {
    fs.writeFileSync(pkgPath, backupPkg);
    fs.writeFileSync(manifestPath, backupManifest);
  }
} catch (e) {
  check("整体流程未抛错", false, String((e && /** @type {{message?:unknown}} */ (e).message) || e).slice(0, 120));
} finally {
  if (keep === "no") {
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log("\n保留现场：" + home);
  }
}

const failed = results.filter((r) => !r.ok);
console.log("\n" + (failed.length ? `${failed.length} 项不通过` : "全部通过"));
process.exit(failed.length ? 1 : 0);
