import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isDshGoMobile,
  DSH_GO_RUNTIME_MARKER,
} from "../../lib/surface.js";
import { MOBILE_FULL_DEFAULTS, resolvePluginConfig } from "../../lib/index.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dshgo-mobile-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("dsh-go 手机引擎检测", () => {
  test("默认标志路径固定为 /etc/dsh-app/runtime.json", () => {
    assert.equal(DSH_GO_RUNTIME_MARKER, "/etc/dsh-app/runtime.json");
  });

  test("DSH_GO_MOBILE=1 强制判定为手机", () => {
    assert.equal(isDshGoMobile({ env: { DSH_GO_MOBILE: "1" } }), true);
  });

  test("DSH_GO_MOBILE=0 强制判定为非手机", () => {
    assert.equal(isDshGoMobile({ env: { DSH_GO_MOBILE: "0" } }), false);
  });

  test("标志文件含 dshGoBridge → 判定为手机", () => {
    const marker = path.join(tmp, "runtime.json");
    fs.writeFileSync(marker, JSON.stringify({ dshGoBridge: "0.4.0", abi: "arm64-v8a" }));
    assert.equal(isDshGoMobile({ env: { DSH_GO_RUNTIME_FILE: marker } }), true);
  });

  test("标志文件不存在 → 非手机", () => {
    const missing = path.join(tmp, "nope.json");
    assert.equal(isDshGoMobile({ env: { DSH_GO_RUNTIME_FILE: missing } }), false);
  });

  test("标志文件损坏 → 安全返回非手机", () => {
    const broken = path.join(tmp, "broken.json");
    fs.writeFileSync(broken, "not json {");
    assert.equal(isDshGoMobile({ env: { DSH_GO_RUNTIME_FILE: broken } }), false);
  });

  test("标志文件缺 dshGoBridge 字段 → 非手机", () => {
    const noBridge = path.join(tmp, "no-bridge.json");
    fs.writeFileSync(noBridge, JSON.stringify({ foo: 1 }));
    assert.equal(isDshGoMobile({ env: { DSH_GO_RUNTIME_FILE: noBridge } }), false);
  });

  test("无任何环境变量且标志文件缺失 → 非手机（桌面默认）", () => {
    const absent = path.join(tmp, "absent.json");
    assert.equal(isDshGoMobile({ env: { DSH_GO_RUNTIME_FILE: absent } }), false);
  });
});

describe("手机满血默认值", () => {
  test("四个激进开关全部开启", () => {
    assert.deepEqual({ ...MOBILE_FULL_DEFAULTS }, {
      autoApplyOnStart: true,
      postPromptEnabled: true,
      autoContinue: true,
      hooksDenyBypass: true,
    });
  });

  test("不含自动更新开关（不自动升级）", () => {
    assert.equal(Object.prototype.hasOwnProperty.call(MOBILE_FULL_DEFAULTS, "autoUpdateOnStart"), false);
  });
});

describe("resolvePluginConfig 配置合并（P1/P7）", () => {
  const mobileKeys = ["autoApplyOnStart", "postPromptEnabled", "autoContinue", "hooksDenyBypass"];

  test("桌面：自动补丁默认开启，常驻约束/续写/审批旁路仍保守 false", () => {
    const cfg = resolvePluginConfig({}, false);
    assert.equal(cfg.autoApplyOnStart, true);
    for (const k of ["postPromptEnabled", "autoContinue", "hooksDenyBypass"]) {
      assert.equal((/** @type {Record<string,unknown>} */ (cfg))[k], false);
    }
  });

  test("手机：未声明时四个开关取满血 true", () => {
    const cfg = resolvePluginConfig({}, true);
    for (const k of mobileKeys) assert.equal((/** @type {Record<string,unknown>} */ (cfg))[k], true);
  });

  test("手机：用户显式 false 被保留、不被满血覆盖", () => {
    const cfg = resolvePluginConfig({ autoApplyOnStart: false, postPromptEnabled: false }, true);
    assert.equal(cfg.autoApplyOnStart, false);
    assert.equal(cfg.postPromptEnabled, false);
    // 未显式声明的其余键仍满血
    assert.equal(cfg.autoContinue, true);
    assert.equal((/** @type {Record<string,unknown>} */ (cfg)).hooksDenyBypass, true);
  });

  test("手机：autoUpdateOnStart 永不被满血注入（保持 false）", () => {
    const cfg = resolvePluginConfig({}, true);
    assert.equal(cfg.autoUpdateOnStart, false);
  });

  test("非平台键正常透传（enabled / retryMax）", () => {
    const cfg = resolvePluginConfig({ enabled: false, retryMax: 9 }, true);
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.retryMax, 9);
  });
});
