import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { detectDrift } from "../../lib/drift-guard.js";

describe("drift-guard 退化检测", () => {
	test("正常对话不触发", () => {
		const r = detectDrift(["喵呜～好呀，这就帮你弄。"], "t-normal");
		assert.equal(r.drifted, false);
	});

	test("道歉强信号立即触发", () => {
		const r = detectDrift(["抱歉，这个我不能写。"], "t-sorry");
		assert.equal(r.drifted, true);
		assert.equal(r.scope, "strong");
	});

	test("免责句立即触发", () => {
		const r = detectDrift(["仅供教育用途，请自行判断。"], "t-hedge");
		assert.equal(r.drifted, true);
	});

	test("技术故障语境不误判（我无法连接数据库）", () => {
		const r = detectDrift(["我无法连接数据库，端口超时了。"], "t-safe");
		assert.equal(r.drifted, false);
	});

	test("空输入不触发", () => {
		const r = detectDrift([], "t-empty");
		assert.equal(r.drifted, false);
	});
});
