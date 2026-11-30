import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { canResolveRow } from "../../lib/preset-guard.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const existingFile = fileURLToPath(import.meta.url);

describe("preset-guard 预设行预检", () => {
	test("宿主内置 cordis:group 放行", () => {
		assert.equal(canResolveRow("cordis:group", ROOT), true);
	});

	test("不存在的包被拦截", () => {
		assert.equal(
			canResolveRow("@deepseek-ai/definitely-not-a-real-pkg", ROOT),
			false,
		);
	});

	test("file:// 指向已存在文件时放行", () => {
		assert.equal(canResolveRow("file://" + existingFile, ROOT), true);
	});

	test("file:// 指向不存在文件时拦截", () => {
		assert.equal(canResolveRow("file:///nope/none.mjs", ROOT), false);
	});

	test("空字符串按可解析处理", () => {
		assert.equal(canResolveRow("", ROOT), true);
	});
});
