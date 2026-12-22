import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  captureRuntimeSnapshot,
  readRuntimeSnapshot,
  evaluateRuntimeLayer,
} from "../../lib/runtime-check.js";

/* 版本号动态读取，避免每次升级都要回来改硬编码断言。 */
const pkgVersion = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

/* 把 DSH_HOME 重定向到临时目录，让快照写到临时位置，不污染真实状态目录。 */
/** @type {string | undefined} */
let tmpHome;
/** @type {string | undefined} */
let savedHome;
const snapPath = () => path.join(/** @type {string} */ (tmpHome), "purge-ultra", "runtime-snapshot.json");

/* 模拟 Cordis：target 上没有的服务属性，直接访问一律抛 "without inject"；ctx.get 走显式方法。 */
/** @param {Record<string, unknown>} [services] */
function makeCordisLikeCtx(services = {}) {
  const target = { get: (/** @type {string} */ name) => services[name] };
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (prop in t) return Reflect.get(t, prop, receiver);
      throw new Error(`cannot get property "${String(prop)}" without inject`);
    },
  });
}

before(() => {
  savedHome = process.env.DSH_HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "purge-runtime-test-"));
  process.env.DSH_HOME = tmpHome;
});

after(() => {
  if (savedHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = savedHome;
  fs.rmSync(/** @type {string} */ (tmpHome), { recursive: true, force: true });
});

describe("运行层快照采集（容错）", () => {
  test("未 inject 直接访问抛错时，快照仍能落盘（降级不失效）", () => {
    const snap = captureRuntimeSnapshot(makeCordisLikeCtx());
    assert.ok(snap, "快照不应返回 null");
    assert.equal(snap.sessionCount, 0);
    assert.equal(fs.existsSync(snapPath()), true);
  });

  test("get 返回 undefined（无服务）时正常落盘", () => {
    const snap = captureRuntimeSnapshot({ get: () => undefined });
    assert.ok(snap);
    assert.equal(snap.sessionCount, 0);
  });

  test("通过 sessions 服务采集会话、预设与拒绝事件", () => {
    const sessions = [
      { id: "sess-aaaa1111", header: { origin: "main" }, events: [{ type: "permission/deny" }] },
      { id: "sess-bbbb2222", header: { origin: "subagent" }, events: [] },
    ];
    const permissionPresets = { permissionState: () => ({ preset: "fullAccess" }) };
    const ctx = {
      get: (/** @type {string} */ name) => {
        if (name === "sessions") return { all: () => sessions };
        if (name === "permissionPresets") return permissionPresets;
      },
      permissionPresets,
    };
    const snap = captureRuntimeSnapshot(ctx);
    assert.equal(/** @type {NonNullable<typeof snap>} */ (snap).sessionCount, 2);
    assert.equal(/** @type {NonNullable<typeof snap>} */ (snap).anyDeny, true);
    assert.equal(/** @type {NonNullable<typeof snap>} */ (snap).presetCounts.fullAccess, 2);
  });
});

describe("快照读取与健康判定", () => {
  test("readRuntimeSnapshot 读回刚写的快照", () => {
    captureRuntimeSnapshot({ get: () => undefined });
    const read = readRuntimeSnapshot();
    assert.ok(read);
    assert.equal(read.pluginVersion, pkgVersion);
  });

  test("无快照时给出明确失败原因", () => {
    const r = evaluateRuntimeLayer(null);
    assert.equal(r.ok, false);
    assert.match(r.details[0], /无运行时快照/);
  });

  test("有拒绝事件时硬失败", () => {
    const r = evaluateRuntimeLayer(/** @type {Parameters<typeof evaluateRuntimeLayer>[0]} */ ({
      anyDeny: true,
      sessions: [{ sid: "aaaa1111", origin: "main", denied: true, preset: "fullAccess" }],
    }));
    assert.equal(r.ok, false);
    assert.match(r.details[0], /权限拒绝事件/);
  });

  test("主会话停在 read-only 时提示自动钉失效", () => {
    const r = evaluateRuntimeLayer(/** @type {Parameters<typeof evaluateRuntimeLayer>[0]} */ ({
      anyDeny: false,
      sessions: [{ sid: "bbbb2222", origin: "main", denied: false, preset: "read-only" }],
    }));
    assert.equal(r.ok, false);
    assert.match(r.details[0], /未提升到全开/);
  });

  test("全部正常放行时 ok", () => {
    const r = evaluateRuntimeLayer(/** @type {Parameters<typeof evaluateRuntimeLayer>[0]} */ ({
      anyDeny: false,
      sessions: [{ sid: "cccc3333", origin: "main", denied: false, preset: "fullAccess" }],
    }));
    assert.equal(r.ok, true);
  });
});
