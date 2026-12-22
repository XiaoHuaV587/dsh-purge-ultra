import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { revertAll } from "../../lib/core.js";

/* 本用例锁死 2026-12-09 全量检验发现的真实态：
   宿主的 .dshpurge.bak 与当前文件逐字节相同，且 bak 里带补丁标记
   → 这份"备份"是打补丁之后才建的，回滚它等于把补丁再写一遍。
   revertAll 必须报 error + 保留 bak，不能按 skipped 假装无事、更不能报 reverted。 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "bak-poison-"));
process.env.DSH_HOME = root;
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** @param {string} tag @param {string} content */
const mkAi = (tag, content) => {
	const base = fs.mkdtempSync(path.join(root, tag + "-"));
	const dir = path.join(base, "@deepseek-ai", "dsh-agent-instructions", "lib");
	fs.mkdirSync(dir, { recursive: true });
	const f = path.join(dir, "index.js");
	fs.writeFileSync(f, content);
	fs.writeFileSync(f + ".dshpurge.bak", content);
	return { aiBase: path.join(base, "@deepseek-ai"), f };
};

describe("污染备份的回滚闸门", () => {
	test("bak 与当前文件相同且含补丁标记：报 error、不写回、保留 bak", async () => {
		const patched = "const x = 1; // [dsh-kernel] hang-inject\n";
		const { aiBase, f } = mkAi("poison", patched);
		const rv = await revertAll(aiBase);

		const err = rv.errors.find(([p]) => p === f);
		assert.ok(err, "应记录 error，实际 errors=" + JSON.stringify(rv.errors));
		assert.match(String(err[1]), /备份已被补丁内容覆盖/);
		assert.ok((/** @type {string[]} */ (rv.reverted)).indexOf(f) === -1, "不能计入 reverted");
		assert.equal(fs.readFileSync(f, "utf8"), patched, "目标文件必须原样不动");
		assert.ok(fs.existsSync(f + ".dshpurge.bak"), "污染备份不能被删（那是唯一痕迹）");
	});

	test("bak 与当前文件相同但无补丁标记：按未改动处理，清掉孤儿 bak", async () => {
		const clean = "const y = 2;\n";
		const { aiBase, f } = mkAi("clean", clean);
		const rv = await revertAll(aiBase);

		assert.equal(rv.errors.filter(([p]) => p === f).length, 0, "干净文件不应报 error");
		assert.equal(fs.readFileSync(f, "utf8"), clean);
		assert.equal(fs.existsSync(f + ".dshpurge.bak"), false, "孤儿 bak 应被清理");
	});
});
