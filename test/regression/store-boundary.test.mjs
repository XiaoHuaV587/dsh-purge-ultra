import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RedteamStore,
  dispatch,
  normalizePointValue,
  targetKey,
  asCidrList,
  migrateCredentialSecrets,
  ROLE_TITLES,
  DEFAULT_STAGES,
  POINT_SHORT_NAME,
  VALID_STAGE_CODES,
} from "../../lib/redteam/store-core.js";
import * as storeMetadata from "../../lib/redteam/store-metadata-data.js";
import { readMeta, writeMeta } from "../../lib/redteam/store-meta.js";
import { runWalCheckpoint } from "../../lib/redteam/store-db.js";
import * as storeMigrate from "../../lib/redteam/store-migrate.js";
import * as storeConnection from "../../lib/redteam/store-connection.js";
import * as coordinationStore from "../../lib/redteam/store-coordination.js";
import { scoreStageOf } from "../../lib/redteam/store-stage.js";
import * as stageStore from "../../lib/redteam/store-stage.js";
import * as stageAdminStore from "../../lib/redteam/store-stage-admin.js";
import * as pocQueryStore from "../../lib/redteam/store-poc-query.js";
import * as evidenceQueryStore from "../../lib/redteam/store-evidence-query.js";
import * as evidenceAuditStore from "../../lib/redteam/store-evidence-audit.js";
import * as reportQueryStore from "../../lib/redteam/store-report-query.js";
import * as vulnQueryStore from "../../lib/redteam/store-vuln-query.js";
import * as assetQueryStore from "../../lib/redteam/store-asset-query.js";
import * as dashboardQueryStore from "../../lib/redteam/store-dashboard-query.js";
import * as activeTestsStore from "../../lib/redteam/store-active-tests.js";
import * as engagementAdminStore from "../../lib/redteam/store-engagement-admin.js";
import * as engagementQueryStore from "../../lib/redteam/store-engagement-query.js";
import * as engagementPathsStore from "../../lib/redteam/store-engagement-paths.js";
import * as bundleImportStore from "../../lib/redteam/store-bundle-import.js";
import {
  promptHash, pngSize, templateMatchesCategory,
  normalizeAssetIp, normalizeAssetName, cidrContaining,
} from "../../lib/redteam/store-asset-normalize.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "store-boundary-"));
after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* ignore */ }
});

const OUTSIDE = process.platform === "win32"
  ? path.join(process.env.SystemRoot || "C:\\Windows", "win.ini")
  : "/etc/passwd";

describe("store 输入边界", () => {
  test("空/空白标题漏洞被拒，正常漏洞可写", () => {
    const st = new RedteamStore(path.join(tmp, "vuln"));
    const eng = st.openEngagement("边界", ["10.0.0.0/8"]).id;
    const d = (/** @type {Record<string, unknown>} */ r) => dispatch(st, { engagement: eng, ...r });
    assert.equal(d({ op: "addVuln", vuln: {} }).ok, false);
    assert.equal(d({ op: "addVuln", vuln: { title: "   " } }).ok, false);
    assert.equal(d({ op: "addVuln", vuln: { title: "弱口令", severity: "high" } }).ok, true);
    st.close();
  });

  test("外部路径默认拒，显式 allowOutside 才放行", () => {
    const st = new RedteamStore(path.join(tmp, "poc"));
    const eng = st.openEngagement("范围", ["10.0.0.0/8"]).id;
    const d = (/** @type {Record<string, unknown>} */ r) => dispatch(st, { engagement: eng, ...r });
    assert.equal(d({ op: "pocImport", file: OUTSIDE, dryRun: true }).ok, false);
    assert.equal(
      d({ op: "pocImport", file: OUTSIDE, dryRun: true, allowOutside: true }).ok,
      true,
    );
    st.close();
  });

  test("dirOf 拒绝路径穿越", () => {
    const st = new RedteamStore(path.join(tmp, "dir"));
    assert.throws(() => st.dirOf("../../etc"));
    st.close();
  });

  test("scope 不传沿用旧值，显式传空可清空", () => {
    const st = new RedteamStore(path.join(tmp, "scope"));
    st.openEngagement("范围用例", ["10.0.0.0/8"]);
    assert.deepEqual((/** @type {(name: string) => {scope: string[]}} */ (/** @type {unknown} */ (st.openEngagement)))("范围用例").scope, ["10.0.0.0/8"]);
    assert.deepEqual(st.openEngagement("范围用例", []).scope, []);
    assert.deepEqual((/** @type {(name: string) => {scope: string[]}} */ (/** @type {unknown} */ (st.openEngagement)))("范围用例").scope, []);
    st.close();
  });

  test("靶标目录与当前靶标 helper 保持原类 API 语义", () => {
    const root = path.join(tmp, "engagement-paths");
    const st = new RedteamStore(root);
    const opened = st.openEngagement("路径用例", ["10.1.0.0/16"], { bindCurrent: false });
    assert.equal(st.activeEngagementId(), opened.id, "没有 current 指针时回退到最近靶标");
    assert.equal(st.setActiveEngagement(opened.id), true);
    assert.equal(st.activeEngagementId(), opened.id);
    assert.equal(st.setActiveEngagement("missing"), false);
    assert.equal(path.basename(st.currentPath()), "current");
    assert.equal(path.basename(st.metaPathOf(opened.id)), "engagement.yaml");
    assert.equal(path.basename(st.dbPathOf(opened.id)), "assets.db");
    assert.equal(path.basename(st.promptsDirOf(opened.id)), "agents");
    assert.equal(st.listEngagements()[0].id, opened.id);
    const snapshot = st.snapshot(opened.id);
    assert.equal(snapshot.engagement.id, opened.id);
    assert.deepEqual(snapshot.engagement.scope, ["10.1.0.0/16"]);
    assert.ok(snapshot.stats);
    assert.ok(snapshot.tests);
    assert.ok(Array.isArray(snapshot.segments));
    st.close();
  });

  test("纯工具函数从独立模块提供，且 store-core 保持原对外导出面", () => {
    const source = fs.readFileSync(
      path.join(ROOT, "lib", "redteam", "store-utils.js"),
      "utf8",
    );
    assert.doesNotMatch(source, /from\s+["']node:/);
    assert.doesNotMatch(source, /DatabaseSync|store-core\.js/);
    assert.equal(normalizePointValue("25"), 25);
    assert.equal(targetKey("https://example.com/a?b=1", "10.0.0.1"), "https://example.com");
    assert.deepEqual(asCidrList("10.0.0.0/24, 192.168.1.0/24; 10.0.1.0/24"), [
      "10.0.0.0/24", "192.168.1.0/24", "10.0.1.0/24",
    ]);
  });

  test("元数据文件与 SQLite WAL 助手各自留在独立边界模块", () => {
    const metaSource = fs.readFileSync(path.join(ROOT, "lib", "redteam", "store-meta.js"), "utf8");
    const dbSource = fs.readFileSync(path.join(ROOT, "lib", "redteam", "store-db.js"), "utf8");
    assert.doesNotMatch(metaSource, /from\s+["']\.\/store-core\.js/);
    assert.doesNotMatch(metaSource, /from\s+["']node:sqlite/);
    assert.doesNotMatch(metaSource, /\bDatabaseSync\b/);
    assert.doesNotMatch(dbSource, /from\s+["']node:fs|from\s+["']node:path|from\s+["']\.\/store-core\.js/);

    const metaPath = path.join(tmp, "engagement.meta");
    writeMeta(metaPath, { name: "范围", tags: ["web", "internal"], empty: undefined });
    assert.deepEqual(readMeta(metaPath), { name: "范围", tags: ["web", "internal"] });

    const newlineMetaPath = path.join(tmp, "engagement-newline.meta");
    writeMeta(newlineMetaPath, { note: "first\nadmin: true", tags: ["web\r\nscope: all", "internal"] });
    assert.deepEqual(readMeta(newlineMetaPath), {
      note: "first admin: true",
      tags: ["web scope: all", "internal"],
    }, "metadata newlines stay inside their value instead of creating extra keys");

    const okDb = { prepare: () => ({ all: () => [{ busy: 0, log: 2, checkpointed: 2 }] }) };
    assert.deepEqual(runWalCheckpoint(okDb), { busy: 0, log: 2, checkpointed: 2 });
    const busyDb = { prepare: () => ({ all: () => [{ busy: 1, log: 3, checkpointed: 1 }] }) };
    assert.throws(() => runWalCheckpoint(busyDb), /WAL checkpoint busy=1/);
  });

  test("证据审计区分空表和无效计数", () => {
    const snapshot = (/** @type {unknown} */ row) => evidenceAuditStore.collectEvidenceAuditSnapshot(/** @type {Parameters<typeof evidenceAuditStore.collectEvidenceAuditSnapshot>[0]} */ (/** @type {unknown} */ ({
      prepare: (/** @type {string} */ sql) => ({ get: () => sql.includes("AS total") ? { total: 0 } : row, all: () => [] }),
    })));
    assert.deepEqual(snapshot({ n: 0n }).legacy, { http_evidence: 0, shots: 0, attack_steps: 0 });
    for (const row of [undefined, {}, { n: null }, { n: -1 }, { n: 2n ** 60n }]) {
      assert.throws(() => snapshot(row), /证据审计/);
    }
  });

  test("WAL 检查区分真实零、非法状态及尚未写完的帧", () => {
    const check = (/** @type {Record<string, unknown>} */ row) => runWalCheckpoint(/** @type {Parameters<typeof runWalCheckpoint>[0]} */ ({ prepare: () => ({ all: () => [row] }) }));
    for (const busy of [null, false, "", "0", undefined]) {
      assert.throws(() => check({ busy, log: 0, checkpointed: 0 }), /busy/);
    }
    for (const log of [null, undefined, -2, 0.5, "0"]) {
      assert.throws(() => check({ busy: 0, log, checkpointed: 0 }), /帧数/);
    }
    assert.throws(() => check({ busy: 0, log: 2, checkpointed: 1 }), /不一致/);
    assert.deepEqual(check({ busy: 0n, log: -1n, checkpointed: -1n }),
      { busy: 0, log: -1, checkpointed: -1 });
  });

  test("SQLite 连接生命周期留在独立模块，缓存与关闭语义保持稳定", () => {
    const source = fs.readFileSync(path.join(ROOT, "lib", "redteam", "store-connection.js"), "utf8");
    assert.doesNotMatch(source, /from\s+["']\.\/store-core\.js/);
    assert.doesNotMatch(source, /\bclass\s+RedteamStore\b/);
    assert.equal(typeof storeConnection.openEngagementDatabase, "function");
    assert.equal(typeof storeConnection.closeStoreDatabases, "function");

    for (const [name, value] of Object.entries(storeConnection)) {
      if (typeof value !== "function") continue;
      const idx = source.indexOf(`export function ${name}(`);
      assert.ok(idx >= 0, `store-connection.js should export function ${name}`);
      const doc = source.slice(Math.max(0, idx - 900), idx);
      assert.ok(doc.includes("@param"), `${name} should document parameters`);
      assert.ok(doc.includes("@returns"), `${name} should document its return contract`);
    }

    const st = new RedteamStore(path.join(tmp, "connection"));
    const id = (/** @type {(name: string) => {id: string}} */ (/** @type {unknown} */ (st.openEngagement)))("连接生命周期").id;
    const first = st.db(id);
    assert.equal(st.db(id), first, "repeated access reuses the cached handle");
    st.close();
    assert.equal(st.handles.size, 0, "close clears the engagement handle cache");
    const reopened = st.db(id);
    assert.notEqual(reopened, first, "access after close opens a fresh handle");

    const firstKb = st.kb();
    st.close();
    assert.notEqual(st.kb(), firstKb, "close also releases the knowledge database handle");
    st.close();
  });

  test("连接缓存恢复到上限时只保留忙事务句柄", () => {
    const handles = new Map();
    const existingHandles = [];
    for (let n = 0; n < 35; n += 1) {
      const id = n === 0 ? "busy" : `idle-${n}`;
      const handle = { closed: false, close() { this.closed = true; } };
      existingHandles.push(handle);
      handles.set(id, handle);
    }
    const root = path.join(tmp, "connection-cap");
    const store = {
      handles,
      _busyIds: new Set(["busy"]),
      credentialMigration: new Map(),
      dirOf: (/** @type {string} */ id) => path.join(root, id),
      dbPathOf: (/** @type {string} */ id) => path.join(root, id, "assets.db"),
    };
    const opened = storeConnection.openEngagementDatabase(store, "new", { create: true });

    assert.equal(handles.size, 32, "all available idle entries are evicted in one pass");
    assert.equal(handles.get("busy").closed, false, "a busy transaction handle is never closed");
    assert.equal(handles.get("new"), opened, "the new handle remains cached");
    assert.equal(existingHandles.filter((handle) => handle.closed).length, 4,
      "four idle handles were closed to restore the cache limit");
    opened.close();
  });

  test("资产规范化与模板归类 helper 留在无数据库/文件系统依赖的独立模块", () => {
    const source = fs.readFileSync(
      path.join(ROOT, "lib", "redteam", "store-asset-normalize.js"),
      "utf8",
    );
    assert.doesNotMatch(source, /from\s+["']node:fs|from\s+["']node:path|from\s+["']node:sqlite/);
    assert.doesNotMatch(source, /DatabaseSync|store-core\.js/);

    assert.match(promptHash("abc"), /^[0-9a-f]{12}$/);
    assert.deepEqual(pngSize(Buffer.from([0, 1, 2])), { width: null, height: null });
    assert.equal(normalizeAssetName("Example.COM."), "example.com");
    assert.equal(normalizeAssetIp("10.0.0.5:8080"), "10.0.0.5");
    assert.equal(cidrContaining("10.0.0.0/8", "10.1.2.3"), "10.0.0.0/8");
    assert.equal(cidrContaining("192.168.0.0/16", "10.1.2.3"), "");
    assert.equal(templateMatchesCategory("http/nginx/x.yaml", "nginx unauthorized", "other"), true);
    assert.equal(templateMatchesCategory("http/nginx/x.yaml", "nginx unauthorized", "unauthorized"), true);
  });

  test("老库凭据迁移和遗留得分点标记留在独立迁移边界模块", () => {
    const source = fs.readFileSync(path.join(ROOT, "lib", "redteam", "store-migrate.js"), "utf8");
    assert.doesNotMatch(source, /from\s+["']\.\/store-core\.js/);
    assert.doesNotMatch(source, /\bclass\s+RedteamStore\b/);
    assert.doesNotMatch(source, /from\s+["']node:sqlite/);
    assert.equal(migrateCredentialSecrets, storeMigrate.migrateCredentialSecrets);
    assert.equal(typeof storeMigrate.markLegacyScorePoints, "function");
    assert.equal(storeMigrate.OLD_LEGACY_CODES.has("webshell"), true);

    const result = migrateCredentialSecrets(/** @type {Parameters<typeof migrateCredentialSecrets>[0]} */ (/** @type {unknown} */ (null)), "");
    assert.equal(result.failed, true);
    assert.equal(result.logicalComplete, false);
    assert.match(result.reason, /数据库句柄或路径/);
  });

  test("静态阶段/枚举元数据来自纯数据模块，store-core 保持同一引用再导出", () => {
    const source = fs.readFileSync(
      path.join(ROOT, "lib", "redteam", "store-metadata-data.js"),
      "utf8",
    );
    assert.doesNotMatch(source, /from\s+["']node:fs|from\s+["']node:path|from\s+["']node:sqlite/);
    assert.doesNotMatch(source, /from\s+["']\.\/store-core\.js/);
    assert.doesNotMatch(source, /\bDatabaseSync\b/);

    assert.equal(ROLE_TITLES, storeMetadata.ROLE_TITLES);
    assert.equal(DEFAULT_STAGES, storeMetadata.DEFAULT_STAGES);
    assert.equal(POINT_SHORT_NAME, storeMetadata.POINT_SHORT_NAME);
    assert.equal(VALID_STAGE_CODES, storeMetadata.VALID_STAGE_CODES);
    assert.equal(DEFAULT_STAGES.length, 5);
    assert.deepEqual(VALID_STAGE_CODES, ["recon", "internet", "boundary", "internal", "target"]);
  });

  test("协作任务 SQLite 状态操作留在独立边界模块，阶段判定保持纯函数边界", () => {
    const coordinationSource = fs.readFileSync(
      path.join(ROOT, "lib", "redteam", "store-coordination.js"),
      "utf8",
    );
    const stageSource = fs.readFileSync(path.join(ROOT, "lib", "redteam", "store-stage.js"), "utf8");

    assert.doesNotMatch(coordinationSource, /from\s+["']\.\/store-core\.js/);
    assert.doesNotMatch(coordinationSource, /from\s+["']node:sqlite/);
    assert.doesNotMatch(coordinationSource, /\bclass\s+RedteamStore\b/);
    assert.doesNotMatch(stageSource, /from\s+["']node:fs|from\s+["']node:path|from\s+["']node:sqlite/);
    assert.doesNotMatch(stageSource, /from\s+["']\.\/store-core\.js/);
    assert.doesNotMatch(stageSource, /\bDatabaseSync\b/);

    assert.equal(scoreStageOf, stageStore.scoreStageOf);
    assert.equal(scoreStageOf({ code: "constructor", target: "http://example.com" }), "internet");
    assert.equal(scoreStageOf({ code: "boundary" }), "boundary");
    assert.equal(scoreStageOf({ code: "central-system" }), "target");
    assert.equal(scoreStageOf({ target: "10.1.2.3:22" }, "internal"), "internal");

    const stageAdminSource = fs.readFileSync(path.join(ROOT, "lib", "redteam", "store-stage-admin.js"), "utf8");
    assert.doesNotMatch(stageAdminSource, /from\s+["']\.\/store-core\.js/);
    assert.doesNotMatch(stageAdminSource, /from\s+["']node:sqlite|from\s+["']node:fs|from\s+["']node:path/);
    assert.equal(typeof stageAdminStore.seedStages, "function");
    assert.equal(typeof stageAdminStore.saveStage, "function");

    const store = new RedteamStore(path.join(tmp, "stage-admin"));
    try {
      const id = store.openEngagement("stage admin", []).id;
      assert.equal(store.listStages(id).length, 5);
      assert.deepEqual(store.seedStages(id), { seeded: 0 });
      assert.deepEqual(store.saveStage(id, { code: "recon", name: "Discovery", sort_order: 10 }), {
        code: "recon", updated: true,
      });
      assert.equal(store.listStages(id)[4].name, "Discovery");
    } finally {
      store.close();
    }

    for (const name of [
      "createCoordinationTask",
      "getCoordinationTask",
      "updateCoordinationTask",
      "syncCoordinationSubagentEnd",
      "listCoordinationTaskEvents",
      "listCoordinationTasks",
    ]) {
      assert.equal(typeof (/** @type {Record<string, unknown>} */ (coordinationStore))[name], "function", `${name} should be exported`);
    }

    const pocQuerySource = fs.readFileSync(
      path.join(ROOT, "lib", "redteam", "store-poc-query.js"),
      "utf8",
    );
    assert.doesNotMatch(pocQuerySource, /from\s+["']\.\/store-core\.js/);
    assert.doesNotMatch(pocQuerySource, /from\s+["']node:sqlite/);
    assert.doesNotMatch(pocQuerySource, /from\s+["']node:fs|from\s+["']node:path/);
    assert.doesNotMatch(pocQuerySource, /\bclass\s+RedteamStore\b/);
    for (const name of [
      "resolvePocRow",
      "listPocHistory",
      "listPocUsage",
      "listPocReferences",
      "searchPocs",
      "pocCodeSet",
      "pocStats",
    ]) {
      assert.equal(typeof (/** @type {Record<string, unknown>} */ (pocQueryStore))[name], "function", `${name} should be exported`);
    }

    const evidenceQuerySource = fs.readFileSync(
      path.join(ROOT, "lib", "redteam", "store-evidence-query.js"),
      "utf8",
    );
    assert.doesNotMatch(evidenceQuerySource, /from\s+["']\.\/store-core\.js/);
    assert.doesNotMatch(evidenceQuerySource, /from\s+["']node:sqlite/);
    assert.doesNotMatch(evidenceQuerySource, /from\s+["']node:fs|from\s+["']node:path/);
    assert.doesNotMatch(evidenceQuerySource, /\bclass\s+RedteamStore\b/);
    assert.equal(typeof evidenceQueryStore.listEvidenceRecords, "function");

    const evidenceAuditSource = fs.readFileSync(
      path.join(ROOT, "lib", "redteam", "store-evidence-audit.js"),
      "utf8",
    );
    assert.doesNotMatch(evidenceAuditSource, /from\s+["']\.\/store-core\.js/);
    assert.doesNotMatch(evidenceAuditSource, /from\s+["']node:sqlite/);
    assert.doesNotMatch(evidenceAuditSource, /from\s+["']node:fs|from\s+["']node:path/);
    assert.doesNotMatch(evidenceAuditSource, /\bclass\s+RedteamStore\b/);
    assert.equal(typeof evidenceAuditStore.collectEvidenceAuditSnapshot, "function");

    const reportQuerySource = fs.readFileSync(
      path.join(ROOT, "lib", "redteam", "store-report-query.js"),
      "utf8",
    );
    assert.doesNotMatch(reportQuerySource, /from\s+["']\.\/store-core\.js/);
    assert.doesNotMatch(reportQuerySource, /from\s+["']node:sqlite/);
    assert.doesNotMatch(reportQuerySource, /from\s+["']node:fs|from\s+["']node:path/);
    assert.doesNotMatch(reportQuerySource, /\bclass\s+RedteamStore\b/);
    for (const name of [
      "countScoreReportCandidates",
      "listScoreReportRows",
      "countExcludedScoreHits",
      "assetScopesByIds",
    ]) {
      assert.equal(typeof (/** @type {Record<string, unknown>} */ (reportQueryStore))[name], "function", `${name} should be exported`);
    }

    const vulnQuerySource = fs.readFileSync(
      path.join(ROOT, "lib", "redteam", "store-vuln-query.js"),
      "utf8",
    );
    assert.doesNotMatch(vulnQuerySource, /from\s+["']\.\/store-core\.js/);
    assert.doesNotMatch(vulnQuerySource, /from\s+["']node:sqlite/);
    assert.doesNotMatch(vulnQuerySource, /from\s+["']node:fs|from\s+["']node:path/);
    assert.doesNotMatch(vulnQuerySource, /\bclass\s+RedteamStore\b/);
    for (const name of [
      "buildVulnFilter",
      "countVulns",
      "listVulnRows",
      "listVulnEvidence",
      "listVulnObservations",
      "listVulnStatusHistory",
      "collectVulnStats",
    ]) {
      assert.equal(typeof (/** @type {Record<string, unknown>} */ (vulnQueryStore))[name], "function", `${name} should be exported`);
    }

    const assetQuerySource = fs.readFileSync(
      path.join(ROOT, "lib", "redteam", "store-asset-query.js"),
      "utf8",
    );
    assert.doesNotMatch(assetQuerySource, /from\s+["']\.\/store-core\.js/);
    assert.doesNotMatch(assetQuerySource, /from\s+["']node:sqlite/);
    assert.doesNotMatch(assetQuerySource, /from\s+["']node:fs|from\s+["']node:path/);
    assert.doesNotMatch(assetQuerySource, /\bclass\s+RedteamStore\b/);
    for (const name of [
      "discoveryTimeline",
      "collectCoreStats",
      "listSegmentRows",
      "queryAssetRows",
      "loadAssetChildren",
      "buildAssetRow",
    ]) {
      assert.equal(typeof (/** @type {Record<string, unknown>} */ (assetQueryStore))[name], "function", `${name} should be exported`);
    }

    const activeTestsSource = fs.readFileSync(
      path.join(ROOT, "lib", "redteam", "store-active-tests.js"),
      "utf8",
    );
    assert.doesNotMatch(activeTestsSource, /from\s+["']node:sqlite|from\s+["']node:fs|from\s+["']node:path/);
    assert.doesNotMatch(activeTestsSource, /from\s+["']\.\/store-core\.js/);
    assert.equal(typeof activeTestsStore.createActiveTests, "function");

    const contractModules = /** @type {[string, Record<string, unknown>][]} */ ([
      ["store-coordination.js", coordinationStore],
      ["store-stage.js", stageStore],
      ["store-stage-admin.js", stageAdminStore],
      ["store-poc-query.js", pocQueryStore],
      ["store-evidence-query.js", evidenceQueryStore],
      ["store-evidence-audit.js", evidenceAuditStore],
      ["store-report-query.js", reportQueryStore],
      ["store-vuln-query.js", vulnQueryStore],
      ["store-asset-query.js", assetQueryStore],
      ["store-dashboard-query.js", dashboardQueryStore],
      ["store-active-tests.js", activeTestsStore],
      ["store-engagement-admin.js", engagementAdminStore],
      ["store-engagement-query.js", engagementQueryStore],
      ["store-engagement-paths.js", engagementPathsStore],
      ["store-bundle-import.js", bundleImportStore],
    ]);
    for (const [file, mod] of contractModules) {
      const source = fs.readFileSync(path.join(ROOT, "lib", "redteam", file), "utf8");
      for (const [name, value] of Object.entries(mod)) {
        if (typeof value !== "function") continue;
        const idx = source.indexOf(`export function ${name}(`);
        assert.ok(idx >= 0, `${file} should export function ${name}`);
        const doc = source.slice(Math.max(0, idx - 900), idx);
        assert.ok(doc.includes("/**"), `${name} should have a JSDoc contract`);
        assert.ok(doc.includes("@param"), `${name} should document parameters`);
        assert.ok(doc.includes("@returns"), `${name} should document the return contract`);
      }
    }
  });

  test("dashboard 摘要查询保持纯边界并显式报告 SQL 降级", () => {
    const file = "store-dashboard-query.js";
    const source = fs.readFileSync(path.join(ROOT, "lib", "redteam", file), "utf8");
    assert.doesNotMatch(source, /from\s+["']node:|from\s+["']\.\/store-core\.js/);
    assert.deepEqual(Object.keys(dashboardQueryStore), ["collectConsoleDigest"]);
    const goodDb = /** @type {Parameters<typeof dashboardQueryStore.collectConsoleDigest>[0]} */ (/** @type {unknown} */ ({ prepare: () => ({ get: () => ({ n: 0, t: null }) }) }));
    const failed = dashboardQueryStore.collectConsoleDigest(
      /** @type {Parameters<typeof dashboardQueryStore.collectConsoleDigest>[0]} */ (/** @type {unknown} */ ({ prepare: () => { throw new Error("schema mismatch"); } })), null, "eng-1", "now",
    );
    assert.equal(failed.degraded, true);
    assert.deepEqual(failed.errors[0], "assets.count");
    assert.equal(failed.sections.assets.count, 0);
    const invalidCount = dashboardQueryStore.collectConsoleDigest(/** @type {Parameters<typeof dashboardQueryStore.collectConsoleDigest>[0]} */ (/** @type {unknown} */ ({
      prepare: (/** @type {string} */ sql) => ({ get: () => sql === "SELECT COUNT(*) AS n FROM asset" ? {} : { n: 0, t: null } }),
    })), null, "eng-1", "now");
    assert.deepEqual(invalidCount.errors, ["assets.count"]);
    const knowledgeFailed = dashboardQueryStore.collectConsoleDigest(
      goodDb, /** @type {Parameters<typeof dashboardQueryStore.collectConsoleDigest>[1]} */ (/** @type {unknown} */ ({ prepare: () => { throw new Error("knowledge schema mismatch"); } })), "eng-1", "now",
    );
    assert.equal(knowledgeFailed.degraded, true);
    assert.deepEqual(knowledgeFailed.errors, ["knowledge"]);
    assert.deepEqual(knowledgeFailed.sections.knowledge, { count: 0, at: null });
    const healthy = dashboardQueryStore.collectConsoleDigest(goodDb, null, "eng-1", "now");
    assert.equal(healthy.degraded, false);
    assert.deepEqual(healthy.errors, []);
    const idx = source.indexOf("export function collectConsoleDigest(");
    const doc = source.slice(0, idx);
    assert.match(doc, /@param/);
    assert.match(doc, /@returns/);
  });

  test("靶标创建流程外置后保持单一导出和类门面", () => {
    const source = fs.readFileSync(path.join(ROOT, "lib", "redteam", "store-engagement-admin.js"), "utf8");
    assert.doesNotMatch(source, /from\s+["']\.\/store-core\.js/);
    assert.deepEqual(Object.keys(engagementAdminStore), ["openEngagement"]);
    const method = source.indexOf("export function openEngagement(");
    assert.ok(method >= 0);
    const doc = source.slice(0, method);
    assert.match(doc, /@param/);
    assert.match(doc, /@returns/);
    assert.match(fs.readFileSync(path.join(ROOT, "lib", "redteam", "store-core.js"), "utf8"), /openEngagement\(name, scope, options = \{\}\)\s*\{\s*return openEngagementRecord\(\s*(?:\/\*\*[\s\S]*?\*\/\s*)?\(?this\)?, name, scope, options\)/);
    const listingSource = fs.readFileSync(path.join(ROOT, "lib", "redteam", "store-engagement-query.js"), "utf8");
    assert.doesNotMatch(listingSource, /from\s+["']\.\/store-core\.js/);
    assert.deepEqual(Object.keys(engagementQueryStore), ["listEngagements", "snapshot"]);
    assert.equal(typeof engagementQueryStore.snapshot, "function");
    for (const [file, mod] of /** @type {[string, Record<string, unknown>][]} */ ([ ["store-engagement-paths.js", engagementPathsStore] ])) {
      const pathSource = fs.readFileSync(path.join(ROOT, "lib", "redteam", file), "utf8");
      assert.doesNotMatch(pathSource, /from\s+["']\.\/store-core\.js/);
      assert.equal(typeof mod.dirOf, "function");
      assert.equal(typeof mod.activeEngagementId, "function");
    }
    const bundleSource = fs.readFileSync(path.join(ROOT, "lib", "redteam", "store-bundle-import.js"), "utf8");
    assert.doesNotMatch(bundleSource, /from\s+["']\.\/store-core\.js/);
    assert.deepEqual(Object.keys(bundleImportStore), ["importBundle"]);
    const bundleMethod = bundleSource.indexOf("export function importBundle(");
    assert.ok(bundleMethod >= 0);
    assert.match(bundleSource.slice(Math.max(0, bundleMethod - 900), bundleMethod), /@param/);
    assert.match(bundleSource.slice(Math.max(0, bundleMethod - 900), bundleMethod), /@returns/);
    assert.match(fs.readFileSync(path.join(ROOT, "lib", "redteam", "store-core.js"), "utf8"), /importBundle\(id, bundle = \{\}\)\s*\{\s*return importBundleRecord\(this, id, bundle, \{/);
  });
});
