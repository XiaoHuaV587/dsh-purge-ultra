import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
/** @param {string} rel @returns {string} */
const src = (rel) => fs.readFileSync(path.join(HERE, rel), "utf8");
/** @param {string} text @param {string} needle @returns {boolean} */
const has = (text, needle) => text.includes(needle);
/** 断言 a 出现在 b 之前（同一文件里的顺序约束） */
/** @param {string} text @param {string} a @param {string} b @param {string} msg */
const before = (text, a, b, msg) => {
  const ia = text.indexOf(a);
  const ib = text.indexOf(b);
  assert.ok(ia > 0, `${msg}：找不到 ${a}`);
  assert.ok(ib > 0, `${msg}：找不到 ${b}`);
  assert.ok(ia < ib, `${msg}：${a} 必须早于 ${b}`);
};

/* ---------- bin/purge-ultra.js ---------- */
test("P2 --status：「其余 N 条」不再把 skipped/missing_file/off 重复计数", () => {
  const text = src("bin/purge-ultra.js");
  assert.match(text, /const naCount = rows\.filter\(\(\s*(?:\/\*\*[\s\S]*?\*\/\s*)?r\) => r\.s === "na"\)\.length;/, "naCount 必须只数 na");
  assert.ok(!has(text, "const NOT_APPLICABLE"), "旧的大集合变量必须删掉（顶部概要用的是另一个 notApplicable，不在此处）");
  assert.match(text, /const interesting = rows\.filter\(\(\s*(?:\/\*\*[\s\S]*?\*\/\s*)?r\) => r\.s !== "applied" && r\.s !== "na"\);/, "skipped 一类只能留在「需要注意」里");
});

test("P2 --apply：na / skipped / off 不再打印成 ✗", () => {
  const text = src("bin/purge-ultra.js");
  for (const frag of ['r.status === "na" ? "· 本版不适用"', 'r.status === "skipped" ? "· 跳过（原文对不上）"', 'r.status === "off" ? "· 已关闭"']) {
    assert.ok(has(text, frag), `缺少分支：${frag}`);
  }
  assert.ok(has(text, 'r.status === "missing_file" ? "⚠ 文件缺失"'), "missing_file 必须是 ⚠ 不是 ✗");
});

test("P2 --revert：前置门槛与 revertAllHosts 用同一套 discovery 口径", () => {
  const text = src("bin/purge-ultra.js");
  assert.ok(has(text, "core.enumeratePatchAiBases({ discover: true }).length"), "门槛必须显式 discover:true");
  assert.ok(!has(text, "state.ai_base || core.enumeratePatchAiBases().length"), "旧的默认口径不能留");
});

/* ---------- client.js ---------- */
test("P2 CSS：dshp-pulse 关键帧不再被同名覆盖，占位条流光恢复", () => {
  const text = src("client.js");
  const defs = text.split("@keyframes dshp-pulse{").length - 1;
  assert.equal(defs, 1, `dshp-pulse 定义必须只剩一条，现在 ${defs} 条`);
  assert.ok(has(text, "@keyframes dshp-pulse{0%{background-position:200% 0}"), "保留的必须是流光那条");
  assert.ok(has(text, "@keyframes dshp-pulse-ball"), "缩放淡出要改名隔离");
});

test("P2 status partial：有中文标签、单独计数、不再算进跳过", () => {
  const text = src("client.js");
  assert.ok(has(text, '"status.partial": "部分落地"'), "缺中文词条");
  assert.ok(has(text, '"status.partial": "Partial"'), "缺英文词条");
  assert.ok(has(text, 'if (st === "partial") return t("status.partial");'), "statusLabel 缺分支");
  assert.ok(has(text, 'if (st === "partial") return "wait";'), "statusKind 缺分支");
  assert.ok(has(text, 'else if (row.st === "partial") out.partial += 1;'), "tallyPatches 缺分支");
  assert.ok(has(text, "if (tally.partial) notes.push(t(\"metric.partialShort\""), "分组摘要没显示半套数");
});

test("P2 onlyBad / 未落地统计：already 与 applied 同权", () => {
  const text = src("client.js");
  assert.ok(has(text, 'r.st !== "applied" && r.st !== "already"'), "只排 applied 会把已是最新的算成未落地");
});

test("P2 PatchGroups：分组只显示本组 tally，不再重复全局清洗进度行", () => {
  const text = src("client.js");
  /* 旧行为：分组里塞了一行取自全局 detailOf(state) 的清洗进度，每个栏目都重复同一个
     全局 80/93，看着像该栏目自己的进度。本轮收口删掉这行——全局进度只由顶部健康条/
     补丁卡片承担；本组进度仍由分组头部 tally.applied/tally.total 显示。 */
  assert.ok(!has(text, "const pInfo = detailOf(state);"), "分组内不再取全局 pInfo 渲染清洗行");
  assert.ok(!has(text, "const pInfo = h.patch || {};"), "h.patch 恒 undefined，必须删掉");
  assert.ok(has(text, 'tally.applied + "/" + tally.total'), "分组头部仍显示本组 tally 计数");
});

/** 截取从 anchor 开始的一段源码，用于只在某个函数体内做顺序断言 */
/** @param {string} text @param {string} anchor @param {number} [len] @returns {string} */
const sliceFrom = (text, anchor, len = 1600) => {
  const i = text.indexOf(anchor);
  assert.ok(i > 0, `找不到片段起点：${anchor}`);
  return text.slice(i, i + len);
};

test("P2 restoreOverride：失败/抛异常都要回滚乐观更新", () => {
  const text = src("client.js");
  assert.ok(has(text, "const prevOverride = override;"), "缺少回滚快照");
  assert.ok(has(text, "const rollback = () => {"), "缺少回滚函数");
  assert.ok(has(text, "}, [defaultOverride, override, t]);"), "deps 必须带上 override");
  const fn = sliceFrom(text, "const restoreOverride = useCallback(() => {");
  before(fn, "const rollback = () => {", "rollback();", "失败分支要调 rollback");
  assert.equal(fn.split("rollback();").length - 1, 2, "失败分支与 catch 两处都必须回滚");
});

test("P2 技能面板：status 失败不再永久隐藏，有错误页与重试", () => {
  const text = src("client.js");
  assert.ok(!has(text, "setOnBeta(false);\n\t\t\t\t\t\tsetSt(null);"), "旧的静默隐藏不能留");
  assert.ok(has(text, 'setOnBeta(true);\n\t\t\t\t\t\tsetSt({ ok: false, skills: [], error:'), "失败要保留面板");
  assert.ok(has(text, "if (st && st.ok === false) {"), "缺错误页分支");
  assert.ok(has(text, "onClick: () => loadStatus()"), "缺重试入口");
});

test("P2 rewind watch：先判会话归属再记 seen，别吞别的会话事件", () => {
  const fn = sliceFrom(src("client.js"), "function installRewindWatch(ctx) {", 1200);
  before(fn, "if (current && current !== data.parentId) return;", "rewindSeenAt = data.at;", "seen 必须在会话判断之后");
});

test("P2 域名 / Web 子查询：加请求序号，旧响应不能覆盖新结果", () => {
  const text = src("client.js");
  assert.ok(has(text, "const domSeq = React.useRef(0)"), "缺域名序号");
  assert.ok(has(text, "const webSeq = React.useRef(0)"), "缺 Web 序号");
  assert.ok(has(text, "if (my === domSeq.current) setDomains"), "域名结果没做序号校验");
  assert.ok(has(text, "if (my === webSeq.current) setWeb"), "Web 结果没做序号校验");
});

test("P2 知识库「记一次复用」：先刷新再提示，提示不会被 query 清掉", () => {
  const text = src("client.js");
  const fn = sliceFrom(text, "const useIt = (row) => {", 600);
  before(fn, "query()", "setMsg({ ok: '已记一次复用：' + row.title })", "必须先 query 再落提示");
  assert.ok(!has(text, "setMsg({ ok: '已记一次复用：' + row.title })\n          query()"), "旧顺序就是提示消失的根因");
});

test("P2 知识库空态：归类 / 来源靶标 / 发现资产筛空不能误报「库还是空的」", () => {
  const text = src("client.js");
  assert.ok(has(text, "q || kind || verifiedOnly || category || engagement || assetTarget"), "空态判断漏了三个筛选维度");
});

test("P2 环境适配保存：不再无条件抹掉用户「暂不配置」的决定", () => {
  const text = src("client.js");
  assert.ok(has(text, "const prevSkip = "), "缺原值读取");
  assert.ok(has(text, "const hasContent = "), "缺「是否真的填了东西」判断");
  assert.ok(has(text, "envAdaptSkip: prevSkip ? !hasContent : false"), "旧的写入是 envAdaptSkip: false");
});

test("P2 得分面板：默认 summary 带 countedHits，不会显示 undefined 次", () => {
  assert.ok(has(src("client.js"), "pointCount: 0, hitPointCount: 0, hitCount: 0, countedHits: 0"), "默认 summary 缺 countedHits");
});

test("P2 猫爪：长按打开演练台后，松手那次 click 要被消费掉", () => {
  const text = src("client.js");
  const launcher = sliceFrom(text, "function PurgeLauncher() {", 9000);
  const holdStart = launcher.indexOf("hold.current = setTimeout(");
  const holdEnd = launcher.indexOf("}, 650);", holdStart);
  const hold = launcher.slice(holdStart, holdEnd + 8);
  assert.ok(holdStart > 0 && holdEnd > holdStart, "找不到长按定时器分支");
  before(hold, "swiped.current = true;", 'requestDrill("tab");', "长按分支必须先把 click 标记为已消费，再触发演练台");
});

test("P2 猫爪：单击固定打开清洗页，不再切换到演练台或收起面板", () => {
  const text = src("client.js");
  const launcher = sliceFrom(text, "function PurgeLauncher() {", 9000);
  const clickStart = launcher.indexOf("const clickHandlers = {");
  const clickEnd = launcher.indexOf("onContextMenu:", clickStart);
  const click = launcher.slice(clickStart, clickEnd);
  assert.ok(clickStart > 0 && clickEnd > clickStart, "找不到单击分支边界");
  assert.ok(has(click, "openClean();"), "单击分支必须调用清洗页入口");
  assert.ok(!has(click, 'requestDrill("tab");'), "单击不能触发演练台");
  assert.ok(!has(click, "if (st.open) setDock({ open: false"), "单击不能再沿用旧的面板 toggle 行为");
});

test("P2 猫爪：右键作为长按等价动作打开演练台", () => {
  const text = src("client.js");
  const launcher = sliceFrom(text, "function PurgeLauncher() {", 9000);
  const menuStart = launcher.indexOf("onContextMenu:");
  const menuEnd = launcher.indexOf("onDoubleClick:", menuStart);
  const menu = launcher.slice(menuStart, menuEnd);
  assert.ok(menuStart > 0 && menuEnd > menuStart, "找不到右键分支边界");
  assert.ok(has(menu, 'requestDrill("tab");'), "右键必须打开演练台");
  assert.ok(!has(menu, "openClean();"), "右键不能再打开清洗页");
});

test("P2 猫爪：安装完成提示和安装文档必须与新映射一致", () => {
  const install = src("install.mjs");
  const installDoc = src("INSTALL.md");
  assert.ok(has(install, "单击打开清洗页，长按或右键打开演练台。"), "install.mjs 完成提示仍是旧映射");
  assert.ok(!has(install, "单击开关面板"), "install.mjs 仍残留旧的面板开关文案");
  assert.ok(!has(install, "长按或右键开清洗页"), "install.mjs 仍残留旧的右键/长按清洗文案");
  assert.ok(has(installDoc, "单击打开清洗页，长按或右键打开演练台"), "INSTALL.md 仍是旧映射");
});

test("P2 首页 chip：只有显式存 \"1\" 才显示（默认关）", () => {
  const text = src("client.js");
  assert.ok(has(text, 'window.localStorage.getItem("purge-ultra.hero-chip") !== "1"'), "判断口径必须是 !== \"1\"");
  assert.ok(!has(text, 'getItem("purge-ultra.hero-chip") === "0"'), "旧的反向判断必须删掉");
});

/* ---------- install.mjs ---------- */
test("P2 install：DSH_HOME 显式设置但目录不存在时不再被静默忽略", () => {
  const text = src("install.mjs");
  assert.ok(has(text, 'const envHome = String(process.env.DSH_HOME || "").trim();'), "缺显式读取");
  assert.ok(has(text, "if (envHome) {"), "显式设置必须直接采用");
  assert.ok(!has(text, "if (process.env.DSH_HOME && fs.existsSync(process.env.DSH_HOME)) return process.env.DSH_HOME;"), "旧的 existsSync 门必须删");
});

test("P2 install：--dry-run 也要校验显式 --profile 是否存在", () => {
  const text = src("install.mjs");
  assert.ok(has(text, 'if (!argv.includes("--remove") && !argv.includes("--uninstall")) assertExplicitProfile();'), "dry-run 不能绕过存在性校验");
  assert.ok(!has(text, 'if (!DRY && !argv.includes("--remove")'), "旧条件必须删");
});

test("P2 install：状态目录本来就不存在时，不算「没删干净」", () => {
  assert.ok(has(src("install.mjs"), "let stateCleaned = !fs.existsSync(stateDir);"), "初值必须按存在性判定");
});
