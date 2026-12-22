/**
 * 第四轮外部审查 12 条 P0 的回归：能真跑的真跑，跑不起来的做源码断言。
 *
 * 跑法：node --test test/regression/audit4-p0.test.mjs
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/** @param {string} rel */
const imp = async (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
/** @param {string} rel */
const srcOf = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
/** @param {string} tag */
const mkTmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `a4-${tag}-`));

const core = await imp("lib/core.js");
const dsml = await imp("lib/dsml-guard.js");
const retry = await imp("lib/continue-retry.js");
const scoreRules = await imp("lib/redteam/score-rules.js");
const guard = await imp("lib/startup-guard.js");
const skills = await imp("lib/skills.js");
const schema = await imp("lib/redteam/schema.js");

/* tools.js 顶层要解析宿主的 @deepseek-ai/dsh-tools，脱离真实宿主（CI）会抛错。
   这里惰性加载，拿不到就显式跳过那一组，而不是让整份测试文件挂掉。 */
let toolsMod = null;
let toolsErr = null;
try { toolsMod = await imp("lib/redteam/tools.js"); } catch (e) { toolsErr = String(e && /** @type {{message?:string}} */ (e).message ? /** @type {{message?:string}} */ (e).message : e); }

describe("P0-1 doctor 回滚正则不能提前收尾", () => {
  test("收尾锚点按行首对齐，不会停在 `\\t\\t\\t} catch {}`", () => {
    const src = srcOf("lib/core/flash-silence.js");
    const line = src.split("\n").find((ln) => ln.includes(".bat") && ln.includes("[\\s\\S]*?"));
    assert.ok(line, "找不到 revertCmdFlash 的 spec 正则");
    assert.ok(line.includes("\\n\\t\\t\\}"), "收尾必须是 \\n\\t\\t} （行首对齐），否则会截在 catch {} 的缩进里");
    assert.ok(!line.includes("[\\s\\S]*?\\t\\t\\}"), "不能再出现裸 \\t\\t} 收尾");
  });
});

describe("P0-2 shim 剥离必须连 begin 占位一起删", () => {
  const inject = "# purge-ultra shim begin\nexport DSH_HOME=/x\n# purge-ultra shim end\n";
  const orig = "#!/bin/sh\necho hi\n";
  const patched = "#!/bin/sh\n" + inject + "echo hi\n";

  test("剥离后与原文完全一致，不再残留 begin 行", () => {
    const out = core.stripShimInject(patched);
    assert.equal(out, orig);
    assert.ok(!out.includes("purge-ultra shim"), "回滚后不能还留着 shim 标记");
  });

  test("剥离结果是幂等的，不会第二次空转", () => {
    assert.equal(core.stripShimInject(core.stripShimInject(patched)), orig);
  });

  test("begin 没闭合时宁可原样返回，也不吞用户尾部", () => {
    const broken = "#!/bin/sh\n# purge-ultra shim begin\nexport X=1\necho tail\n";
    assert.equal(core.stripShimInject(broken), broken);
  });
});

describe("P0-3 补丁态只认真的改过", () => {
  test("软补丁：干净官方文本 patchApplied=false（filePatchSettled 才可能 true）", () => {
    const soft = core.ALL_PATCHES.find((/** @type {{id?:string|number}} */ p) => [4, 25, 26, 5, 11, 12].includes(Number(p.id)));
    assert.ok(soft, "找不到软补丁");
    const cleanText = "（一段与任何锚点都不匹配的官方文本）\n";
    assert.equal(core.patchApplied(cleanText, soft), false);
  });

  test("computePatchedFiles 只用 patchApplied，不用 filePatchOutcome", () => {
    const src = srcOf("lib/core/patch-state.js");
    const at = src.indexOf("export function computePatchedFiles");
    const body = src.slice(at, at + 2000);
    assert.ok(body.includes("patchApplied(text, patch)"));
    assert.ok(!body.includes('filePatchOutcome(text, patch, fp) === "applied"'), "别再用 filePatchOutcome 判补丁态");
  });
});

describe("P0-4 DSML 单行块不许吞正文", () => {
  test("整行闭合的块只删自己，后面的正文要留下", () => {
    assert.equal(dsml.stripDsmlBlocks("前\n<|DSML|tool_calls>x</|DSML|tool_calls>\n后"), "前\n后");
  });

  test("块内带正文的整行也只剩正文外的部分", () => {
    const out = dsml.stripDsmlBlocks("答\n<|DSML|tool_calls>{\"a\":1}</|DSML|tool_calls>\n继续");
    assert.equal(out, "答\n继续");
  });

  test("真多行块仍然整段丢掉", () => {
    assert.equal(dsml.stripDsmlBlocks("<|DSML|tool_calls>\nfoo\n</|DSML|tool_calls>\nx"), "x");
  });

  test("正文里普通提及不动", () => {
    assert.equal(dsml.stripDsmlBlocks("这里说的是 DSML 这个词"), "这里说的是 DSML 这个词");
  });
});

describe("P0-5 inboxBusy 认宿主 getter", () => {
  test("hasPending 是布尔 getter 时要判忙", () => {
    assert.equal(retry.inboxBusy({ inbox: { hasPending: true } }), true);
    assert.equal(retry.inboxBusy({ inbox: { hasPending: false } }), false);
  });

  test("方法形态仍然兼容", () => {
    assert.equal(retry.inboxBusy({ inbox: { hasPending: () => true } }), true);
    assert.equal(retry.inboxBusy({ inbox: { hasPending: () => false } }), false);
  });

  test("没有 hasPending 时看 nextTurn / nextStep 队列", () => {
    assert.equal(retry.inboxBusy({ inbox: { nextTurn: [{ id: 1 }] } }), true);
    assert.equal(retry.inboxBusy({ inbox: { nextStep: [{ id: 1 }] } }), true);
    assert.equal(retry.inboxBusy({ inbox: { nextTurn: [], nextStep: [] } }), false);
    assert.equal(retry.inboxBusy({}), false);
    assert.equal(retry.inboxBusy(null), false);
  });
});

describe("P0-6 倍率只许乘一次", () => {
  const meta = new Map([["G6", { rule: null, cap: 0, dedup_scope: "service", points: 100 }]]);
  const opts = { meta, names: new Map() };
  /** @param {Record<string,unknown>} extra */
  const mkRow = (extra) => Object.assign({ id: 7, code: "G6", asset_id: null, port: null, target: "1.2.3.4:80", self_created: 0 }, extra);

  test("points_final=true 时不再乘 multiplier", () => {
    const r = scoreRules.evaluateScoreBoard(null, [mkRow({ points: 300, multiplier: 3, points_final: true })], opts);
    assert.equal(r.byId.get(7).points, 300, "300 已经是乘过倍率的最终分，不能再 ×3");
  });

  test("没标记时保留旧行为（内部自己乘）", () => {
    const r = scoreRules.evaluateScoreBoard(null, [mkRow({ points: 100, multiplier: 3 })], opts);
    assert.equal(r.byId.get(7).points, 300);
  });

  test("两处调用方都带了 points_final", () => {
    const boardSrc = srcOf("lib/redteam/store-score-board-query.js");
    const chainSrc = srcOf("lib/redteam/store-score-chain.js");
    assert.ok(boardSrc.includes("points: effPointsOf(h), points_final: true"));
    assert.ok(chainSrc.includes("points: chainPointsOf(it), points_final: true"));
  });
});

describe("P0-7 规则还原：摘干净也必须还原", () => {
  test("条件包含「剩余为空」这一支，且不再用裸 !== baseText", () => {
    const src = srcOf("lib/rules.js");
    assert.ok(src.includes('restAfterStrip === "" || restAfterStrip === baseText'), "摘干净（空串）必须走还原");
    assert.ok(src.includes("if (!cleanlyStripped)"));
  });
});

describe("P0-8 保存技能不能删附属文件", () => {
  test("bundle 里的 scripts 在保存正文后仍在", async () => {
    const home = mkTmp("skill");
    const dir = path.join(home, "skills", "demo-skill");
    fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: demo-skill\ndescription: 旧\n---\n旧正文\n");
    fs.writeFileSync(path.join(dir, "scripts", "run.sh"), "echo run\n");

    await skills.saveSkill(home, "demo-skill", "---\nname: demo-skill\ndescription: 新\n---\n新正文\n", "新");

    assert.ok(fs.existsSync(path.join(dir, "scripts", "run.sh")), "附属脚本被 rm -rf 掉了");
    assert.match(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8"), /新正文/);
  });

  test("旧扁平 md 仍然会被清掉，避免同一技能两份", async () => {
    const home = mkTmp("flat");
    fs.mkdirSync(path.join(home, "skills"), { recursive: true });
    fs.writeFileSync(path.join(home, "skills", "dup-skill.md"), "旧\n");
    await skills.saveSkill(home, "dup-skill", "---\nname: dup-skill\ndescription: x\n---\n正文\n", "x");
    assert.equal(fs.existsSync(path.join(home, "skills", "dup-skill.md")), false);
    assert.ok(fs.existsSync(path.join(home, "skills", "dup-skill", "SKILL.md")));
  });
});

describe("P0-9 老库能升级：依赖后补列的索引不能挡在 DDL 里", () => {
  test("老版 score_hit（没有 vuln_id / step_id）跑 DDL + migrate 不报错，索引最后补齐", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const dir = mkTmp("db");
    const db = new DatabaseSync(path.join(dir, "legacy.db"));
    db.exec(`CREATE TABLE IF NOT EXISTS score_hit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      point_id INTEGER NOT NULL,
      asset_id INTEGER,
      target TEXT,
      evidence TEXT,
      note TEXT,
      self_created INTEGER DEFAULT 0,
      port INTEGER,
      recorded_by TEXT,
      recorded_at TEXT,
      points INTEGER,
      multiplier REAL DEFAULT 1
    )`);
    db.exec(schema.DDL); // 以前这里就 no such column: vuln_id
    schema.migrate(db);
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('ix_score_hit_vuln','ix_score_hit_step')").all();
    assert.equal(idx.length, 2, "索引应该在 migrate 之后建起来");
    db.close();
  });

  test("DDL 里不许再建这两条索引（注释里提名字没关系）", () => {
    assert.ok(!schema.DDL.includes("CREATE INDEX IF NOT EXISTS ix_score_hit_vuln"));
    assert.ok(!schema.DDL.includes("CREATE INDEX IF NOT EXISTS ix_score_hit_step"));
  });
});

describe("P0-10 命令行首 token 要认引号", () => {
  test("带空格的引号路径整段取出", () => {
    assert.equal(guard.firstCmdToken('"C:\\Program Files\\DSH\\dsh.exe" --x'), "C:\\Program Files\\DSH\\dsh.exe");
    assert.equal(guard.firstCmdToken('"C:\\Program Files\\DSH\\dsh.exe"'), "C:\\Program Files\\DSH\\dsh.exe");
  });

  test("没引号但以 .exe 结尾时截到 .exe", () => {
    assert.equal(guard.firstCmdToken("C:\\Program Files\\DSH\\dsh.exe --remote"), "C:\\Program Files\\DSH\\dsh.exe");
  });

  test("普通命令仍取首 token", () => {
    assert.equal(guard.firstCmdToken("/usr/bin/node app.js"), "/usr/bin/node");
    assert.equal(guard.firstCmdToken(""), "");
    assert.equal(guard.firstCmdToken(null), "");
  });
});

describe("P0-11 并发闸门要能数到人", () => {
  const now = Date.now();
  /** @param {unknown} svc */
  const ctxWith = (svc) => ({ get: () => svc });
  /** @param {import('node:test').TestContext} t */
  const needTools = (t) => {
    if (toolsMod) return true;
    t.skip(`tools.js 在当前环境解析不了宿主工具（${toolsErr}）`);
    return false;
  };

  test("投影行（只有 mode/createdAt，没有 kind/activity）也要计数", async (t) => {
    if (!needTools(t)) return;
    const svc = { listChildren: async () => [{ id: "a", createdAt: now, mode: "one-shot" }, { id: "b", createdAt: now - 3600_000, mode: "continuable" }] };
    const got = await toolsMod.liveRunningChildren(ctxWith(svc), "root");
    assert.equal(got.available, true);
    assert.equal(got.running, 1, "只把 30 分钟内登记的算在跑");
    assert.equal(got.running_unknown, true);
    assert.equal(got.total_children, 2);
  });

  test("有 activity 时按真实状态算", async (t) => {
    if (!needTools(t)) return;
    const svc = { listDescendants: async () => [
      { id: "a", kind: "child", activity: "running" },
      { id: "b", kind: "child", activity: "inactive" },
    ] };
    const got = await toolsMod.liveRunningChildren(ctxWith(svc), "root");
    assert.equal(got.running, 1);
    assert.equal(got.running_unknown, undefined);
  });

  test("注册表不可用 / 抛错时明说不可用", async (t) => {
    if (!needTools(t)) return;
    assert.equal((await toolsMod.liveRunningChildren(ctxWith(null), "root")).available, false);
    const boom = { get: () => ({ listChildren: async () => { throw new Error("x"); } }) };
    const got = await toolsMod.liveRunningChildren(boom, "root");
    assert.equal(got.available, false);
    assert.match(got.error, /列子会话失败/);
  });
});

describe("P0-12 卸载：回滚抛错不许报成功", () => {
  test("catch 里直接判失败并中止", () => {
    const src = srcOf("lib/uninstall.js");
    const at = src.indexOf("report.patches = await core.revertAll");
    const body = src.slice(at, at + 900);
    const catchBody = body.slice(body.indexOf("} catch (e) {"));
    assert.ok(catchBody.includes("report.ok = false"));
    assert.ok(catchBody.includes("report.reverted = false"));
    assert.ok(catchBody.includes("return report"), "必须中止，别继续删插件树");
  });
});
