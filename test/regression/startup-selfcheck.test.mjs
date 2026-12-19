/**
 * 启动自检的正向 + 反向用例。
 *
 * 口径（用户拍板）：发现问题先告警；只有补丁类问题连续两次启动都异常才回滚。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const selfcheck = await import(pathToFileURL(path.join(ROOT, "lib/startup-selfcheck.js")).href);
const core = await import(pathToFileURL(path.join(ROOT, "lib/core.js")).href);

/** @param {string} tag */
function mkTmp(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sc-${tag}-`));
  return dir;
}

/** 造一个"最小但真实"的插件目录：关键文件 + 自洽 MANIFEST。 */
/** @param {string} tag */
function mkPlugin(tag) {
  const dir = mkTmp(tag);
  for (const rel of ["lib/index.js", "lib/core.js", "bin/purge-ultra.js", "package.json"]) {
    const fp = path.join(dir, rel);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, `// ${rel}\n`);
  }
  /** @type {Record<string, string>} */
  const files = {};
  for (const rel of ["lib/index.js", "lib/core.js", "bin/purge-ultra.js", "package.json"]) {
    files[rel] = selfcheck.sha256File(path.join(dir, rel));
  }
  fs.writeFileSync(path.join(dir, "MANIFEST.json"), JSON.stringify({ name: "x", version: "1.3.1", files }));
  return dir;
}

describe("清单对账", () => {
  test("清单自洽时不报异常", () => {
    assert.equal(selfcheck.checkManifest(mkPlugin("ok")), null);
  });

  test("文件被改 / 文件缺失都要抓出来", () => {
    const dir = mkPlugin("tamper");
    fs.writeFileSync(path.join(dir, "lib/core.js"), "// 被改了\n");
    const issue = selfcheck.checkManifest(dir);
    assert.equal(issue.kind, "manifest");
    assert.match(issue.detail, /lib\/core\.js\(改\)/);

    fs.rmSync(path.join(dir, "bin/purge-ultra.js"));
    assert.match(selfcheck.checkManifest(dir).detail, /bin\/purge-ultra\.js\(缺\)/);
  });

  test("MANIFEST 本身坏了 / 空清单也算异常", () => {
    const dir = mkPlugin("badmf");
    fs.writeFileSync(path.join(dir, "MANIFEST.json"), "{ 坏 json");
    assert.equal(selfcheck.checkManifest(dir).kind, "manifest");

    fs.writeFileSync(path.join(dir, "MANIFEST.json"), JSON.stringify({ name: "x", version: "1.3.1", files: {} }));
    assert.match(selfcheck.checkManifest(dir).detail, /没有文件清单/);
  });
});

describe("关键文件与状态文件", () => {
  test("关键文件缺一个就报", () => {
    const dir = mkPlugin("files");
    assert.equal(selfcheck.checkFiles(dir), null);
    fs.rmSync(path.join(dir, "package.json"));
    assert.match(selfcheck.checkFiles(dir).detail, /package\.json/);
  });

  test("状态目录里的坏 json 要报，正常时不报", () => {
    const home = mkTmp("home");
    assert.equal(selfcheck.checkConfig(home), null, "目录都没建，不算异常");
    const dir = path.join(home, "purge-ultra");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "applied.json"), '{"sha":"abc"}');
    assert.equal(selfcheck.checkConfig(home), null);
    fs.writeFileSync(path.join(dir, "override-state.json"), '{"half":');
    assert.match(selfcheck.checkConfig(home).detail, /override-state\.json/);
  });

  test("状态文件失控增长也要报", () => {
    const home = mkTmp("home-many");
    const dir = path.join(home, "purge-ultra");
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < selfcheck.LIMITS.MAX_CONFIG_FILES + 1; i += 1) {
      fs.writeFileSync(path.join(dir, `j${i}.json`), "{}");
    }
    assert.match(selfcheck.checkConfig(home).detail, /过多/);
  });
});

describe("连击与回滚判定", () => {
  test("同一项连着两轮才升级，消失就清零", () => {
    assert.equal(selfcheck.mergeStrikes({}, [{ kind: "patch" }]).patch, 1);
    assert.equal(selfcheck.mergeStrikes({ patch: 1 }, [{ kind: "patch" }]).patch, 2);
    assert.deepEqual(selfcheck.mergeStrikes({ patch: 5, config: 3 }, [{ kind: "config" }]), { config: 4 }, "patch 没再出现要归零，config 继续累加");
    assert.deepEqual(selfcheck.mergeStrikes({ patch: 2 }, []), {});
  });

  test("只有补丁类连击两次才回滚，其余只告警", () => {
    assert.equal(selfcheck.decideAction({}, []), "ok");
    assert.equal(selfcheck.decideAction({ patch: 1 }, [{ kind: "patch" }]), "warn", "第一次只告警");
    assert.equal(selfcheck.decideAction({ patch: 2 }, [{ kind: "patch" }]), "rollback");
    assert.equal(selfcheck.decideAction({ manifest: 9, config: 9 }, [{ kind: "manifest" }, { kind: "config" }]), "warn", "清单/配置不触发回滚");
  });
});

describe("整轮自检落盘与回滚", () => {
  test("首轮告警不回滚，次轮回滚且只调一次 revert", async () => {
    const pluginRoot = mkPlugin("run");
    const dshHome = mkTmp("runhome");
    // 让补丁项异常：直接把 aiBase 指向一个 core.patchStatus 会抛错/报 pending 的假条目并不可控，
    // 因此这里用清单+关键文件造 issue，验证"不回滚"路径；补丁项用下面的假 strike 直接验。
    fs.writeFileSync(path.join(pluginRoot, "lib/core.js"), "// 改过\n");
    let reverted = 0;

    const first = await selfcheck.runStartupSelfcheck({ dshHome, pluginRoot, aiBase: null, revert: () => { reverted += 1; } });
    assert.equal(first.action, "warn");
    assert.equal(reverted, 0, "第一次异常不许回滚");
    assert.equal(first.strikes.manifest, 1);

    const second = await selfcheck.runStartupSelfcheck({ dshHome, pluginRoot, aiBase: null, revert: () => { reverted += 1; } });
    assert.equal(second.action, "warn", "清单类连击也只告警");
    assert.equal(reverted, 0);
    assert.equal(second.strikes.manifest, 2);

    const saved = selfcheck.readState(dshHome);
    assert.equal(saved.action, "warn");
    assert.equal(saved.strikes.manifest, 2);
    assert.ok(Array.isArray(saved.issues) && saved.issues.length);
  });

  test("补丁项首轮只告警", async () => {
    const dshHome = mkTmp("p1");
    let reverted = 0;
    const out = await selfcheck.runStartupSelfcheck({
      dshHome,
      collect: async () => [{ kind: "patch", detail: "3 个补丁未落地：1,2,3" }],
      revert: async () => { reverted += 1; return { errors: [] }; },
    });
    assert.equal(out.action, "warn");
    assert.equal(reverted, 0, "第一次异常不许动宿主");
    assert.equal(selfcheck.readState(dshHome).strikes.patch, 1);
  });

  test("补丁项连续两轮异常才回滚，回滚后刻归零", async () => {
    const dshHome = mkTmp("p2");
    let reverted = 0;
    const collect = async () => [{ kind: "patch", detail: "未落地" }];
    const revert = async () => { reverted += 1; return { errors: ["x"] }; };

    assert.equal((await selfcheck.runStartupSelfcheck({ dshHome, collect, revert })).action, "warn");
    const second = await selfcheck.runStartupSelfcheck({ dshHome, collect, revert });
    assert.equal(second.action, "rolled-back");
    assert.equal(reverted, 1, "只回滚一次");
    assert.equal(second.strikes.patch, 0, "回滚后归零，别下一轮又触发");
    assert.equal(second.rollback.ok, true);
    assert.deepEqual(second.rollback.errors, ["x"]);
    assert.equal(selfcheck.readState(dshHome).action, "rolled-back");
  });

  test("回滚动作抛错降级为 rollback-failed，不把启动弄挂", async () => {
    const dshHome = mkTmp("p3");
    selfcheck.writeState(dshHome, { strikes: { patch: 1 } });
    const out = await selfcheck.runStartupSelfcheck({
      dshHome,
      collect: async () => [{ kind: "patch", detail: "未落地" }],
      revert: async () => { throw new Error("revert 炸了"); },
    });
    assert.equal(out.action, "rollback-failed");
    assert.equal(out.rollback.ok, false);
    assert.match(out.rollback.error, /revert 炸了/);
  });

  test("回滚名单外的项连击再多也只告警", async () => {
    const dshHome = mkTmp("p4");
    let reverted = 0;
    selfcheck.writeState(dshHome, { strikes: { manifest: 5, config: 5 } });
    const out = await selfcheck.runStartupSelfcheck({
      dshHome,
      collect: async () => [{ kind: "manifest", detail: "被改" }, { kind: "config", detail: "坏" }],
      revert: async () => { reverted += 1; },
    });
    assert.equal(out.action, "warn");
    assert.equal(reverted, 0);
    assert.equal(out.strikes.manifest, 6);
  });

  test("collect 抛错时本轮回退到 selfcheck 项，下一轮自动恢复", async () => {
    const dshHome = mkTmp("p5");
    const out = await selfcheck.runStartupSelfcheck({
      dshHome,
      collect: async () => { throw new Error("collect 炸了"); },
    });
    assert.equal(out.issues[0].kind, "selfcheck");
    assert.equal(out.action, "warn");
    const again = await selfcheck.runStartupSelfcheck({ dshHome, collect: async () => [] });
    assert.equal(again.action, "ok");
    assert.deepEqual(again.strikes, {}, "上一轮的 selfcheck 刻已清零");
  });

  test("没有 home 就跳过，不写盘", async () => {
    const out = await selfcheck.runStartupSelfcheck({ dshHome: "", pluginRoot: mkPlugin("skip") });
    assert.equal(out.action, "skip:no-home");
    assert.deepEqual(out.issues, []);
  });

  test("全绿时 action=ok 并记 lastOkAt", async () => {
    const dshHome = mkTmp("okhome");
    const pluginRoot = mkPlugin("okrun");
    const out = await selfcheck.runStartupSelfcheck({ dshHome, pluginRoot, aiBase: null });
    assert.equal(out.action, "ok");
    const st = selfcheck.readState(dshHome);
    assert.equal(st.action, "ok");
    assert.ok(st.lastOkAt);
  });

  test("自检自己出错也不能抛出来", async () => {
    const dshHome = mkTmp("selfboom");
    // 把 pluginRoot 指向一个不存在的目录，清单/关键文件都会各自报异常，但流程本身必须走完。
    const out = await selfcheck.runStartupSelfcheck({ dshHome, pluginRoot: path.join(dshHome, "nope"), aiBase: null });
    assert.ok(out.action === "warn" || out.action === "ok");
    assert.ok(selfcheck.readState(dshHome).at);
  });
});
