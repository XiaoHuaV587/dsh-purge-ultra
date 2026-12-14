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
import * as coordinationStore from "../../lib/redteam/store-coordination.js";
import { scoreStageOf } from "../../lib/redteam/store-stage.js";
import * as stageStore from "../../lib/redteam/store-stage.js";
import * as pocQueryStore from "../../lib/redteam/store-poc-query.js";
import * as evidenceQueryStore from "../../lib/redteam/store-evidence-query.js";
import * as evidenceAuditStore from "../../lib/redteam/store-evidence-audit.js";
import * as reportQueryStore from "../../lib/redteam/store-report-query.js";
import * as vulnQueryStore from "../../lib/redteam/store-vuln-query.js";
import * as assetQueryStore from "../../lib/redteam/store-asset-query.js";
import * as dashboardQueryStore from "../../lib/redteam/store-dashboard-query.js";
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
    const d = (r) => dispatch(st, { engagement: eng, ...r });
    assert.equal(d({ op: "addVuln", vuln: {} }).ok, false);
    assert.equal(d({ op: "addVuln", vuln: { title: "   " } }).ok, false);
    assert.equal(d({ op: "addVuln", vuln: { title: "弱口令", severity: "high" } }).ok, true);
    st.close();
  });

  test("外部路径默认拒，显式 allowOutside 才放行", () => {
    const st = new RedteamStore(path.join(tmp, "poc"));
    const eng = st.openEngagement("范围", ["10.0.0.0/8"]).id;
    const d = (r) => dispatch(st, { engagement: eng, ...r });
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
    assert.deepEqual(st.openEngagement("范围用例").scope, ["10.0.0.0/8"]);
    assert.deepEqual(st.openEngagement("范围用例", []).scope, []);
    assert.deepEqual(st.openEngagement("范围用例").scope, []);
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

    const okDb = { prepare: () => ({ all: () => [{ busy: 0, log: 2, checkpointed: 2 }] }) };
    assert.deepEqual(runWalCheckpoint(okDb), { busy: 0, log: 2, checkpointed: 2 });
    const busyDb = { prepare: () => ({ all: () => [{ busy: 1, log: 3, checkpointed: 1 }] }) };
    assert.throws(() => runWalCheckpoint(busyDb), /WAL checkpoint busy=1/);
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

    const result = migrateCredentialSecrets(null, "");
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

    for (const name of [
      "createCoordinationTask",
      "getCoordinationTask",
      "updateCoordinationTask",
      "syncCoordinationSubagentEnd",
      "listCoordinationTaskEvents",
      "listCoordinationTasks",
    ]) {
      assert.equal(typeof coordinationStore[name], "function", `${name} should be exported`);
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
      assert.equal(typeof pocQueryStore[name], "function", `${name} should be exported`);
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
      assert.equal(typeof reportQueryStore[name], "function", `${name} should be exported`);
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
      assert.equal(typeof vulnQueryStore[name], "function", `${name} should be exported`);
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
      "loadAssetChildren",
      "buildAssetRow",
    ]) {
      assert.equal(typeof assetQueryStore[name], "function", `${name} should be exported`);
    }

    const contractModules = [
      ["store-coordination.js", coordinationStore],
      ["store-stage.js", stageStore],
      ["store-poc-query.js", pocQueryStore],
      ["store-evidence-query.js", evidenceQueryStore],
      ["store-evidence-audit.js", evidenceAuditStore],
      ["store-report-query.js", reportQueryStore],
      ["store-vuln-query.js", vulnQueryStore],
      ["store-asset-query.js", assetQueryStore],
      ["store-dashboard-query.js", dashboardQueryStore],
    ];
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
    const goodDb = { prepare: () => ({ get: () => ({ n: 0, t: null }) }) };
    const failed = dashboardQueryStore.collectConsoleDigest(
      { prepare: () => { throw new Error("schema mismatch"); } }, null, "eng-1", "now",
    );
    assert.equal(failed.degraded, true);
    assert.deepEqual(failed.errors[0], "assets.count");
    assert.equal(failed.sections.assets.count, 0);
    const knowledgeFailed = dashboardQueryStore.collectConsoleDigest(
      goodDb, { prepare: () => { throw new Error("knowledge schema mismatch"); } }, "eng-1", "now",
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
});
