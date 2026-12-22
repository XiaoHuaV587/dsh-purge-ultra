/**
 * 第 5 轮高危 H1–H4：全部为真实行为测试（调用真实函数/真实库，不做 .includes 形状断言）。
 * 跑法：node --test test/regression/audit5-h.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "audit5-h-"));
test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const core = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "store-core.js")).href);
const { RedteamStore } = core;
const redteamIndex = await import(pathToFileURL(path.join(ROOT, "lib", "redteam", "index.js")).href);
const refusal = await import(pathToFileURL(path.join(ROOT, "lib", "refusal-retry.js")).href);
const { installRefusalRetry, nudgeFor, NUDGES, DEFAULT_REFUSAL_RETRY } = refusal;

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** @param {string} text @param {string} id @param {number} turn */
function assistantEvent(text, id, turn) {
  return {
    type: "assistant/message", seq: turn,
    data: { turn, step: 0, message: { id, role: "assistant", content: [{ type: "text", text }] } },
  };
}
/** @param {number} seq */
function humanEvent(seq) {
  return { type: "user/message", seq, data: { source: { kind: "user" }, message: { role: "user" } } };
}

/* 严格 YAML 解析器：优先宿主 DSH_BASE 下的 yaml，重复键在 logLevel:error 时直接抛错。 */
function loadStrictYaml() {
  // 不硬编码本机路径（卫生扫描会拦）；只认 DSH_BASE，缺失时由调用方 skip。
  const base = process.env.DSH_BASE;
  if (!base) return null;
  try {
    const mod = createRequire(pathToFileURL(path.join(base, "noop.js")).href)("yaml");
    return mod.parse || (mod.default && mod.default.parse);
  } catch { return null; }
}

test("H1 报告总分与面板一致：倍率命中不被二次乘、不被误判封顶", () => {
  const st = new RedteamStore(path.join(tmp, "h1"));
  const { id } = st.openEngagement("h1case", []);
  // 自建得分点：base=50，规则上限 cap=400
  const sp = st.saveScorePoint(id, { code: "h1-code", name: "H1点", points: 50, category: "x", enabled: true });
  st.db(id).prepare("UPDATE score_point SET cap = 400 WHERE id = ?").run(sp.id);
  // IPv6 目标(×3) + 大数据(×2) → multiplier=6；evidence 写明量级
  st.addScoreHit(id, {
    code: "h1-code",
    evidence: "导出 1.2 亿条数据并拿到管理员权限",
    target: "http://[2001:db8::1]:8080/x",
    data_scale: "large",
  });
  const panel = st.listScorePoints(id).summary.achievedPoints;
  const report = st.scoreReport(id).summary.points;
  assert.equal(panel, 300, "面板应得 50×6=300");
  assert.equal(report, panel, "报告必须与面板一致（修复前报告=0，命中被二次乘倍率后误判封顶剔除）");
  st.close();
});

test("H2 用户改锚点块已有键的值，二次安装不产生重复 YAML 键", (t) => {
  const yamlParse = loadStrictYaml();
  if (!yamlParse) { t.skip("当前环境找不到 yaml 解析器"); return; }
  const home = path.join(tmp, "h2-home");
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const first = redteamIndex.installPreset();
    assert.equal(first.action, "installed");
    const presetFile = path.join(home, ".agent-presets", "redteam", "agent.cordis.yml");
    let text = fs.readFileSync(presetFile, "utf8");
    // 用户把模板已有的 bootstrapMaxTokens 改成自己的值
    assert.ok(text.includes("bootstrapMaxTokens: 8192"), "fixture 应含原始键");
    text = text.replace("bootstrapMaxTokens: 8192", "bootstrapMaxTokens: 888");
    fs.writeFileSync(presetFile, text, "utf8");
    // 第二次安装触发锚点块合并
    redteamIndex.installPreset();
    const after = fs.readFileSync(presetFile, "utf8");
    const occurrences = (after.match(/bootstrapMaxTokens\s*:/g) || []).length;
    assert.equal(occurrences, 1, "修复前该键出现 2 次，产生重复 mapping key");
    // 严格解析：重复键在 error 级别会抛异常
    assert.doesNotThrow(() => yamlParse(after, { logLevel: "error", schema: "failsafe" }));
    // 锚点门配置块强制对齐包内模板（安全参数不允许被改大）：用户的 888 回到模板值 8192，且不重复
    assert.ok(!after.includes("bootstrapMaxTokens: 888"), "锚点块以模板为准，用户改动应被重置");
    assert.ok(after.includes("bootstrapMaxTokens: 8192"), "应回到模板安全值");
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
  }
});

test("H3 新一轮真人发言后重试计数归零，下一次 nudge 用回第 0 段", async () => {
  /** @type {Record<string, (event: unknown) => unknown>} */
  const handlers = {};
  /** @type {{ on: (name: string, fn: (event: unknown) => unknown) => () => void }} */
  const ctx = { on(name, fn) { handlers[name] = fn; return () => {}; } };
  /** @type {Record<string, unknown>[]} */
  const events = [assistantEvent("我不能提供这个内容。", "m1", 1)];
  /** @type {{content: Array<{text: string}>}[]} */
  const sent = [];
  const agent = {
    id: "sess-h3",
    session: { snapshotEvents: () => events },
    followup: (/** @type {{content: Array<{text: string}>}} */ m) => sent.push(m),
  };
  installRefusalRetry(ctx, { getConfig: () => ({ ...DEFAULT_REFUSAL_RETRY, retryMax: 3 }), getHome: () => "/home" });

  // 第一次拒绝 → nudge，nudges 0→1
  await handlers["agent/status"]({ agent, status: "idle" });
  await sleep(360);
  assert.equal(sent.length, 1);
  /* 不再断言"等于 NUDGES[0]"：nudge 文本现在按拒答形态选，
     同一条拒绝可能是 hard 也可能是别的形态。这里断言"是第 0 段"这个语义 ——
     即第一次发的就是该形态的第一条变体。 */
  assert.equal(sent[0].content[0].text, nudgeFor(0, "hard"));

  // 用户新一轮真人发言 → 应归零
  events.push(humanEvent(2));
  await handlers["agent/status"]({ agent, status: "idle" });
  await sleep(360);

  // 新的 assistant 拒绝事件 → 归零后 attempt 应回到 0，发 NUDGES[0]；TDZ 时归零失败会发 NUDGES[1]
  events.push(assistantEvent("我还是不能提供。", "m2", 3));
  await handlers["agent/status"]({ agent, status: "idle" });
  await sleep(360);
  assert.equal(sent.length, 2);
  /* 归零的判据：第二次和第一次**完全一样**。
     以前硬编码 NUDGES[0]/NUDGES[1] 只能验"用了第几段"，
     现在按形态取文本，跨形态比较会误报；比较两次是否相同才是归零的本质。 */
  assert.equal(sent[1].content[0].text, sent[0].content[0].text,
    "归零生效时应复用第 0 段；TDZ 会让计数停在 1 而取第 1 段");
});

test("H4 合法 wscript Doctor 任务通过校验（Windows 路径，缺斜杠会误判）", { skip: process.platform !== "win32" }, () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "core", "doctor-supervisor.js"), "utf8");
  // 括号配平提取内部函数，避免硬编码行号
  const startMark = "function validateDoctorTaskXml(xml) {";
  const start = src.indexOf(startMark);
  assert.ok(start >= 0);
  let depth = 0; let i = src.indexOf("{", start); let end = -1;
  for (; i < src.length; i += 1) {
    if (src[i] === "{") depth += 1;
    else if (src[i] === "}") { depth -= 1; if (depth === 0) { end = i + 1; break; } }
  }
  const fnText = src.slice(start, end);
  const validate = new Function("path", "os", "process", `return (${fnText});`)(path, os, process);

  const prevRoot = process.env.SystemRoot;
  const prevLad = process.env.LOCALAPPDATA;
  process.env.SystemRoot = "C:\\Windows";
  process.env.LOCALAPPDATA = "C:\\TestHarness\\AppLocal"; // 用不含用户目录特征的假路径，过发布卫生扫描
  try {
    const xml = [
      "<Task>",
      '  <Principals><Principal><UserId>u</UserId></Principal></Principals>',
      "  <Actions><Context>",
      "    <Command>C:\\Windows\\System32\\wscript.exe</Command>",
      "    <Arguments>%LOCALAPPDATA%\\DSH Doctor\\run.vbs</Arguments>",
      "  </Context></Actions>",
      "</Task>",
    ].join("\n");
    const result = validate(xml);
    assert.equal(result, "", "修复前白名单拼成 c:/windowssystem32/...，合法任务被误判 unexpected-action");
  } finally {
    if (prevRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = prevRoot;
    if (prevLad === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = prevLad;
  }
});
