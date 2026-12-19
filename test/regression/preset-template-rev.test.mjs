import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
	mkdtempSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
	readdirSync,
	rmSync,
	existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { installPreset } from "../../lib/redteam/index.js";

const TPL = fileURLToPath(new URL("../../presets/redteam/agent.cordis.yml", import.meta.url));

/** @param {string} text @returns {number|null} */
function tplRev(text) {
	const m = String(text).match(/^#\s*[a-z0-9][a-z0-9._-]*-template-rev:\s*(\d+)\s*$/im);
	return m ? Number(m[1]) : null;
}

describe("预设模板换代（rev 戳 + 残留旧品牌戳）", () => {
	test("旧戳/旧品牌戳 → 整体重建并留备份；再跑一次幂等保留", () => {
		const tplText = readFileSync(TPL, "utf8");
		const rev = tplRev(tplText);
		assert.equal(typeof rev, "number", "模板首行应带 rev 戳");

		const home = mkdtempSync(join(tmpdir(), "pu-preset-rev-"));
		const prevHome = process.env.DSH_HOME;
		const prevProfile = process.env.USERPROFILE;
		/* homedir() 在 Windows 读 USERPROFILE：一起指到临时目录，避免把随包技能同步到真实 ~/.dsh。 */
		process.env.DSH_HOME = home;
		process.env.USERPROFILE = home;
		try {
			const dir = join(home, ".agent-presets", "redteam");
			mkdirSync(dir, { recursive: true });
			const file = join(dir, "agent.cordis.yml");
			/* 模拟旧机器：首行戳低一版，且正文里残留旧品牌戳（历史合并只把新戳塞进首行、正文没换）。 */
			const stale = tplText
				.replace(
					/^#\s*purge-ultra-template-rev:\s*\d+/im,
					`# purge-ultra-template-rev: ${Math.max(/** @type {number} */ (rev) - 1, 0)}`,
				)
				.replace(/^#.*$/m, (first) => `${first}\n# unarmored-template-rev: 1`);
			writeFileSync(file, stale, "utf8");

			/** @type {string[]} */
			const logs = [];
			const first = installPreset({ force: false, log: (m) => logs.push(m) });
			assert.equal(
				first.action,
				"reinstalled",
				`应整体重建，实际 ${first.action}；日志：${logs.join(" / ")}`,
			);
			assert.equal(first.templateRev, `# purge-ultra-template-rev: ${rev}`);

			const landed = readFileSync(file, "utf8");
			assert.ok(
				!landed.includes("unarmored-template-rev"),
				"落地文件不应残留旧品牌戳",
			);
			assert.ok(
				landed.startsWith(`# purge-ultra-template-rev: ${rev}`),
				"落地文件应是当前模板 rev",
			);

			const baks = readdirSync(dir).filter(
				(f) => f.startsWith("agent.cordis.yml.pre-rev-") && f.endsWith(".bak"),
			);
			assert.equal(baks.length, 1, "换代前应留一份 .pre-rev-*.bak");
			assert.ok(existsSync(join(dir, baks[0])));
			assert.equal(readFileSync(join(dir, baks[0]), "utf8"), stale, "备份内容应是旧文件原样");

			const second = installPreset({ force: false, log: () => {} });
			assert.equal(second.action, "kept", "已是当前 rev 时不应重建（幂等）");
			assert.equal(readFileSync(file, "utf8"), landed, "幂等调用不应改动内容");
			assert.equal(
				readdirSync(dir).filter((f) => f.includes(".pre-rev-")).length,
				1,
				"幂等调用不应再产生备份",
			);
		} finally {
			if (prevHome === undefined) delete process.env.DSH_HOME;
			else process.env.DSH_HOME = prevHome;
			if (prevProfile === undefined) delete process.env.USERPROFILE;
			else process.env.USERPROFILE = prevProfile;
			rmSync(home, { recursive: true, force: true });
		}
	});
});
