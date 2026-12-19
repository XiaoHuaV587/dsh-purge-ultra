import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readPresetDefinition } from "../../lib/redteam/preset-composition.js";
import { installPreset, userPresetRoot, STUDY_PRESET_ID } from "../../lib/study/index.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const presetDir = path.join(ROOT, "presets", "study");

describe("学霸模式独立预设结构", () => {
  test("readPresetDefinition 给出 id、显示名、order 与足够多的插件行", () => {
    const def = readPresetDefinition(STUDY_PRESET_ID, presetDir);
    assert.equal(def.id, "study");
    assert.equal(def.name, "学霸模式");
    assert.equal(def.order, 11);
    assert.ok(typeof def.description === "string" && def.description.length > 0);
    assert.ok(def.plugins.length >= 15, `实际 ${def.plugins.length}`);
  });

  test("persona 行存在且 prefix 含教学人格关键锚词", () => {
    const def = readPresetDefinition(STUDY_PRESET_ID, presetDir);
    const persona = def.plugins.find((r) => r.id === "persona");
    assert.ok(persona, "缺少 persona 行");
    const prefix = /** @type {{prefix:string}} */ (persona.config).prefix;
    for (const kw of ["喵老师", "准确第一", "过程优先", "搜题", "改作业", "写作业", "问答"]) {
      assert.ok(prefix.includes(kw), `缺少锚词：${kw}`);
    }
  });

  test("不含红队专用的锚点门与红队工具行", () => {
    const def = readPresetDefinition(STUDY_PRESET_ID, presetDir);
    const ids = def.plugins.map((r) => r.id);
    assert.ok(!ids.includes("anchor-gate"), "学霸模式不应有 anchor-gate");
    assert.ok(!ids.some((id) => String(id).includes("redteam-tools")), "学霸模式不应有 redteam-tools");
  });

  test("每个插件行都有合法 id 与 name（包名或 cordis 组）", () => {
    const def = readPresetDefinition(STUDY_PRESET_ID, presetDir);
    for (const row of def.plugins) {
      assert.ok(typeof row.id === "string" && row.id.length > 0, "行缺 id");
      assert.ok(typeof row.name === "string" && row.name.length > 0, "行缺 name");
      assert.ok(
        row.name.startsWith("@deepseek-ai/") || row.name.startsWith("cordis:"),
        `非法 name：${row.name}`,
      );
    }
  });
});

describe("学霸模式预设落地", () => {
  /** @type {string} */
  let tmpHome;
  /** @type {string|undefined} */
  let prevDshHome;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "study-preset-"));
    prevDshHome = process.env.DSH_HOME;
    process.env.DSH_HOME = tmpHome;
  });

  afterEach(() => {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  test("首次安装把预设复制到 DSH_HOME/.agent-presets/study", () => {
    const result = installPreset({ log: () => {} });
    assert.equal(result.action, "installed");
    const target = path.join(userPresetRoot(), STUDY_PRESET_ID);
    assert.ok(fs.existsSync(path.join(target, "agent.cordis.yml")));
    assert.ok(fs.existsSync(path.join(target, "preset.yml")));
    // 落盘副本仍能被解析器读取
    const def = readPresetDefinition(STUDY_PRESET_ID, target);
    assert.equal(def.id, "study");
    assert.ok(def.plugins.length >= 15);
  });

  test("已存在且非强制时保留用户副本", () => {
    installPreset({ log: () => {} });
    const target = path.join(userPresetRoot(), STUDY_PRESET_ID);
    const marker = path.join(target, "user-custom.txt");
    fs.writeFileSync(marker, "keep me");
    const result = installPreset({ log: () => {} });
    assert.equal(result.action, "kept");
    assert.ok(fs.existsSync(marker), "用户自定义文件应保留");
  });

  test("force=true 时整份覆盖", () => {
    installPreset({ log: () => {} });
    const target = path.join(userPresetRoot(), STUDY_PRESET_ID);
    const marker = path.join(target, "stale.txt");
    fs.writeFileSync(marker, "gone");
    const result = installPreset({ force: true, log: () => {} });
    assert.equal(result.action, "installed");
    assert.ok(!fs.existsSync(marker), "强制刷新应清掉旧文件");
  });
});
