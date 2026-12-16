import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertActiveProbeAuth } from "../../lib/redteam/engagement-auth.js";
import {
  buildSnapshot,
  writeSnapshot,
  uniqueSnapshotPath,
} from "../../lib/snapshot-pack.js";

const now = new Date("2026-12-15T12:00:00.000Z");
const validMeta = () => ({
  status: "active",
  scope_cidrs: ["10.0.0.0/8"],
  auth_valid_until: new Date(now.getTime() + 60_000).toISOString(),
  auth_authorized_by: "甲方安全负责人",
  auth_authorization_id: "AUTH-20261215-001",
});

describe("主动扫描授权校验", () => {
  test("授权有效且目标在范围内时放行", () => {
    const auth = assertActiveProbeAuth(validMeta(), ["10.1.2.3"], now);
    assert.equal(auth.ok, true);
    assert.equal(auth.authorizedBy, "甲方安全负责人");
  });

  test("缺少授权范围时拒绝", () => {
    const meta = validMeta();
    meta.scope_cidrs = [];
    assert.throws(() => assertActiveProbeAuth(meta, ["10.1.2.3"], now), /授权范围/);
  });

  test("缺少授权截止时间时拒绝", () => {
    const meta = validMeta();
    delete meta.auth_valid_until;
    assert.throws(() => assertActiveProbeAuth(meta, ["10.1.2.3"], now), /截止时间/);
  });

  test("授权过期时拒绝", () => {
    const meta = validMeta();
    meta.auth_valid_until = new Date(now.getTime() - 1000).toISOString();
    assert.throws(() => assertActiveProbeAuth(meta, ["10.1.2.3"], now), /已过期/);
  });

  test("目标超出授权范围时拒绝", () => {
    assert.throws(() => assertActiveProbeAuth(validMeta(), ["192.0.2.1"], now), /不在授权范围/);
  });

  test("授权范围格式非法时拒绝", () => {
    const meta = validMeta();
    meta.scope_cidrs = ["not-a-cidr"];
    assert.throws(() => assertActiveProbeAuth(meta, ["10.1.2.3"], now), /授权范围无效/);
  });

  test("缺少授权人记录时拒绝", () => {
    const meta = validMeta();
    delete meta.auth_authorized_by;
    assert.throws(() => assertActiveProbeAuth(meta, ["10.1.2.3"], now), /授权人/);
  });
});

describe("诊断快照脱敏与防覆盖", () => {
  test("metadata 按白名单过滤并统一脱敏", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "purge-snapshot-"));
    fs.writeFileSync(path.join(root, "a.txt"), "hello");
    const result = buildSnapshot({
      root,
      files: ["a.txt"],
      meta: {
        version: "1.4.5",
        surface: "owner@example.com",
        secret: "should-not-exist",
        token: "ghp_0123456789abcdefghijklmnopqrstuvwxyz",
      },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(Object.keys(result.snapshot.meta).sort(), ["surface", "version"]);
    assert.equal(result.snapshot.meta.secret, undefined);
    assert.match(String(result.snapshot.meta.surface), /\*\*\*@/);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("写入目标已存在时拒绝覆盖", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purge-write-"));
    const out = path.join(dir, "snap.json");
    assert.equal(writeSnapshot({ schema: 1 }, out).ok, true);
    const second = writeSnapshot({ schema: 1 }, out);
    assert.equal(second.ok, false);
    assert.match(second.error, /EEXIST|already exists/i);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("唯一快照路径带随机后缀且不会重复", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purge-unique-"));
    const a = uniqueSnapshotPath(dir);
    const b = uniqueSnapshotPath(dir);
    assert.match(a, /snap-.*\.json$/);
    assert.notEqual(a, b);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
