import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ALL_PATCHES,
  applyPatches,
  revertAll,
  backupAll,
  withHostRollback,
  formatRollbackHint,
  computePatchedFiles,
  looksPatched,
} from "../../lib/core.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "integ-core-"));
/** @typedef {Error & {rollback:{rolled:string[],skipped:string[],partial:Array<[string,number]>,failed:Array<[string,string]>}}} RollbackError */
/* E-03：备份历史/索引/状态必须落在隔离临时 HOME，不得写入真实 ~/.dsh。 */
process.env.DSH_HOME = root;
after(() => fs.rmSync(root, { recursive: true, force: true }));
/** @param {string} tag */
const mkHome = (tag) => fs.mkdtempSync(path.join(root, tag + "-"));

describe("core 补丁往返（真实补丁 #1）", () => {
  test("apply→apply→revert 逐字节回到原版", async () => {
    const p1 = /** @type {(typeof ALL_PATCHES)[number] & {replacements:Array<{pattern:string,replace?:string}>}} */ (ALL_PATCHES.find((/** @type {(typeof ALL_PATCHES)[number]} */ x) => x.id === 1));
    const base = mkHome("p0");
    const dir = path.join(base, "@deepseek-ai", "dsh-agent-instructions", "lib");
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, "index.js");
    const original = "// header\n" + p1.replacements[0].pattern + ";\n// footer\n";
    fs.writeFileSync(f, original);
    const aiBase = path.join(base, "@deepseek-ai");

    const r1 = await applyPatches(aiBase, [p1]);
    assert.equal(r1[0].status, "applied");
    assert.equal(fs.readFileSync(f + ".dshpurge.bak", "utf8"), original);

    const r2 = await applyPatches(aiBase, [p1]);
    assert.equal(r2[0].status, "already");

    const rv = await revertAll(aiBase);
    assert.ok(rv.reverted.length >= 1);
    assert.equal(fs.readFileSync(f, "utf8"), original);
  });
});

describe("core 补丁态识别", () => {
  test("computePatchedFiles 命中标记文件，looksPatched 标记优先/集合判定", () => {
    const base = mkHome("cp");
    const dir = path.join(base, "dsh-agent-instructions", "lib");
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, "index.js");
    fs.writeFileSync(f, "patched // [dsh-kernel]\n");
    const set = computePatchedFiles(base);
    assert.ok([...set].some((/** @type {string} */ x) => x.endsWith("index.js")));
    assert.equal(looksPatched(f, base, new Set()), true);

    const plain = path.join(base, "plain.js");
    fs.writeFileSync(plain, "nothing special\n");
    /** @param {string} x */
    const norm = (x) => x.replace(/\\/g, "/").toLowerCase();
    assert.equal(looksPatched(plain, base, new Set([norm(plain)])), true);
    assert.equal(looksPatched(plain, base, new Set()), false);
  });
});

describe("core 多宿主事务回滚", () => {
  test("R-07：干净宿主失败后回滚，内容复原", async () => {
    const base = mkHome("r07");
    /** @param {string} n */
    const mk = (n) => {
      const d = path.join(base, n);
      fs.mkdirSync(d);
      const f = path.join(d, "index.js");
      fs.writeFileSync(f, "ORIGINAL\n");
      return { d, f };
    };
    const h1 = mk("h1");
    const h2 = mk("h2");
    /** @param {string} d */
    const apply = async (d) => {
      fs.writeFileSync(path.join(d, "index.js"), "PATCHED\n");
      if (d.endsWith("h2")) throw new Error("第二台失败");
      return true;
    };
    /** @param {string} d */
    const revert = async (d) => fs.writeFileSync(path.join(d, "index.js"), "ORIGINAL\n");
    let err = /** @type {RollbackError|null} */ (null);
    try {
      await withHostRollback([h1.d, h2.d], apply, /** @type {Parameters<typeof withHostRollback>[2]} */ (/** @type {unknown} */ (revert)), async () => true);
    } catch (e) {
      err = /** @type {RollbackError} */ (e);
    }
    assert.ok(err);
    assert.ok(err.rollback.rolled.map((p) => path.basename(p)).includes("h1"));
    assert.equal(fs.readFileSync(h1.f, "utf8"), "ORIGINAL\n");
    assert.match(err.message, /已回滚 \d+ 台/);
  });

  test("R-07R2：未改动宿主不被回滚", async () => {
    const base = mkHome("r07r2");
    const d = path.join(base, "h");
    fs.mkdirSync(d);
    const f = path.join(d, "x.js");
    fs.writeFileSync(f, "ORIGINAL\n");
    fs.writeFileSync(f + ".dshpurge.bak", "OLD-BACKUP\n");
    let err = /** @type {RollbackError|null} */ (null);
    try {
      await withHostRollback(
        [d],
        async () => {
          throw new Error("写文件前就失败");
        },
        async (p) => {
          fs.writeFileSync(path.join(p, "x.js"), "FROM-BAK\n");
          return { errors: [], skipped: [] };
        },
        async () => true,
        async () => false,
      );
    } catch (e) {
      err = /** @type {RollbackError} */ (e);
    }
    assert.equal(fs.readFileSync(f, "utf8"), "ORIGINAL\n");
    assert.equal(/** @type {RollbackError} */ (err).rollback.rolled.length, 0);
  });

  test("R-07R：回滚失败记 failed 并出现在提示里", async () => {
    let err = /** @type {RollbackError|null} */ (null);
    try {
      await withHostRollback(
        ["a"],
        async () => {
          throw new Error("apply fail");
        },
        async () => ({ errors: [["x", "revert failed"]], reverted: [], skipped: [] }),
        async () => true,
      );
    } catch (e) {
      err = /** @type {RollbackError} */ (e);
    }
    assert.equal((/** @type {RollbackError} */ (err).rollback.rolled || []).length, 0);
    assert.ok((/** @type {RollbackError} */ (err).rollback.failed).some(([p, e]) => p === "a" && /revert failed/.test(e)));
    assert.ok(formatRollbackHint(/** @type {RollbackError} */ (err)).some((l) => /回滚失败/.test(l)));
  });
});

describe("core 备份守卫", () => {
  test("R-01R：0 字节备份进 errors，不当作已备份", async () => {
    const base = mkHome("r01r");
    const pkgDir = path.join(base, "@deepseek-ai", "dsh-agent-instructions", "lib");
    fs.mkdirSync(pkgDir, { recursive: true });
    const f = path.join(pkgDir, "index.js");
    fs.writeFileSync(f, "ORIGINAL\n");
    fs.writeFileSync(f + ".dshpurge.bak", "");
    const r = await backupAll(path.join(base, "@deepseek-ai"));
    assert.ok((r.errors || []).some(([, e]) => /空文件/.test(e)));
  });
});
