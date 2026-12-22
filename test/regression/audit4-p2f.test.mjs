/**
 * 第 4 轮 P2 散点（findings index 48、54–70，源码断言为主）。
 * 跑法：node --test test/regression/audit4-p2f.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/** @param {string} rel @returns {string} */
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
/** @param {string} s @param {string} n @returns {boolean} */
const has = (s, n) => s.includes(n);
const patchData = [
  "lib/patch-definitions.js",
  "lib/patches/patches.js",
  "lib/patches/code-patches.js",
  "lib/patches/engine-patches.js",
  "lib/patches/new-tool-patches.js",
].map(read).join("\n");

test("#48 install bootstrap FOFA 路径用 HOME", () => {
  const s = read("install.mjs");
  assert.ok(has(s, 'path.join(process.env.DSH_HOME || HOME, ".env")'));
  assert.ok(!has(s, 'process.env.USERPROFILE || "", ".dsh")'));
});

test("#54 identity：interpolate:false 整段保留（L5 纠正第4轮旧口径，真实行为）", async () => {
  const identity = await import("../../lib/identity.js");
  const literalSection = { interpolate: false, text: "角色稿字面 {{cwd}} 与 {{unknown}} 都要原样保留" };
  const activeSection = { text: "正常段 {{cwd}} 与 {{mystery}}" };
  const out = identity.sanitizeUnsupportedPromptVars([literalSection, activeSection], "/x/work");
  const first = /** @type {{text:string}} */ (/** @type {unknown} */ (out[0]));
  const second = /** @type {{text:string}} */ (/** @type {unknown} */ (out[1]));
  // interpolate:false：返回原对象、字面量一字不改
  assert.equal(first, literalSection);
  assert.equal(first.text, literalSection.text);
  // 对照：会插值的段，cwd 被替换、未知变量被拆开
  assert.ok(second.text.includes("/x/work"));
  assert.ok(second.text.includes("{ {mystery}}"));
  assert.ok(!second.text.includes("{{mystery}}"));
});

test("#55 escapeDshInterpolation 单向扫描", () => {
  const s = read("lib/identity.js");
  assert.ok(has(s, "while (i < src.length)"));
  assert.ok(has(s, 'src.startsWith("{{", i)'));
  assert.ok(!has(s, "src.replace(/\\{\\{([^{}]*)\\}\\}|(\\{\\{)/g"));
});

test("#56 startup-guard dry-run 不被当成功、不消费标记", () => {
  const s = read("lib/startup-guard.js");
  assert.ok(has(s, "if (dry) return { ok: false, dry: true"));
  assert.ok(has(s, "releaseClaim(claimed, markerFile, dry ? true : !result.ok)"));
});

test("#57 desktop spawn 失败走内部日志、返回 false 并清锁", () => {
  const s = read("lib/desktop.js");
  assert.match(s, /const failSpawn = \(\s*(?:\/\*\*[\s\S]*?\*\/\s*)?err\) => \{/);
  assert.ok(has(s, "logInternal(\"asar rename idle spawn 失败"));
  assert.ok(has(s, "renameResult.pending = false;"));
  const i = s.indexOf("export function scheduleAsarRenameWhenIdle");
  const block = s.slice(i, i + 3000);
  assert.ok(!block.includes("console.warn(\"[dsh-kernel] asar rename idle"));
});

test("#58 update 不再造 master 伪行", () => {
  const s = read("lib/update.js");
  assert.ok(has(s, "const ref = `local-${ver}`;"));
  assert.ok(has(s, "item.ref === STABLE_REF"));
  assert.ok(!has(s, ': "master";'));
});

test("#59 tools include 不存在技能时 ok:false", () => {
  const s = read("lib/redteam/tools.js");
  assert.ok(has(s, "unknownIncludes.length === 0"));
  assert.ok(has(s, "'include 里的技能不存在：'"));
});

test("#64 mnemon marker 已在 replacement 内、幂等有效（非 bug 固化）", () => {
  const s = read("lib/core/flash-silence.js");
  const i = s.indexOf("export function silenceMnemonGitFlash");
  const block = s.slice(i, i + 1800);
  assert.ok(block.includes("const marker = \"purge-ultra: never spawn git.exe here\""));
  // replacement 注释里必须含该 marker 子串，已补丁文件 text.includes(marker) 才成立。
  assert.ok(block.includes("// purge-ultra: never spawn git.exe here"));
});

test("#65 subprocess-local 回滚逗号可选单正则", () => {
  const s = read("lib/core/flash-silence.js");
  assert.ok(has(s, "/,?\\n\\t\\t\\/\\/ \\[dsh-kernel\\] subprocess-local windowsHide\\n\\t\\twindowsHide: true/g"));
});

test("#66 realpath 走真实 nodeFs", () => {
  const s = read("lib/core/host-resolve.js");
  assert.ok(has(s, "nodeFs.realpathSync.native"));
  assert.ok(!has(s, "fs.realpathSync.native"));
});

test("#67 minimal 新宿主不强插 agent-instructions（决策固化）", () => {
  const s = [read("lib/core.js"), patchData].join("\n");
  assert.ok(has(s, "核实结论：**在新宿主上不强插**"));
});

test("#68 subagent 标记移到字符串外、不污染上下文", () => {
  const s = [read("lib/core.js"), patchData].join("\n");
  // 字符串在 session.' 闭合，; 之后才是真实注释。
  assert.ok(has(s, "in this session.'; // [dsh-kernel] subagent scope lock neutralized"));
  assert.ok(!has(s, "in this session. // [dsh-kernel] subagent scope lock neutralized',"));
  assert.ok(has(s, "markersAny: true,"));
});

test("#69 hasBackup 补查集中备份索引", () => {
  const s = read("lib/core/apply-status.js");
  assert.ok(has(s, "const idx = readBackupIndex(aiBase);"));
  assert.ok(has(s, "rec && rec.bak && fs.existsSync(rec.bak)"));
});

test("#70 installOverride 改原子写", () => {
  const s = read("lib/core/override-store.js");
  const i = s.indexOf("await atomicWriteFile(fp, bundled, \"utf8\")");
  assert.ok(i > 0);
  // 该位置不再有截断式 fsp.writeFile(fp, bundled)
  assert.ok(!has(s, "fsp.writeFile(fp, bundled, \"utf8\")"));
});
