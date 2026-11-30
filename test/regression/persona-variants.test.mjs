import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
	providerVariant,
	providerFamily,
	FAMILY_IDS,
} from "../../lib/persona-variants.js";

describe("persona-variants 模型变体", () => {
	test("deepseek 作为基准不加变体", () => {
		assert.equal(providerVariant("deepseek"), "");
	});

	test("未知 provider 不加变体", () => {
		assert.equal(providerVariant("some-random"), "");
	});

	/* 数据驱动：自动遍历全部已支持家族，新增家族无需改本测试。 */
	test("每个已支持家族都有非空变体", () => {
		assert.ok(FAMILY_IDS.length >= 14);
		for (const fam of FAMILY_IDS) {
			assert.ok(providerVariant(fam).length > 8, fam + " 缺少变体");
		}
	});

	test("常见厂商别名正确识别", () => {
		const aliases = {
			claude: "anthropic",
			gpt: "openai",
			gemini: "google",
			tongyi: "qwen",
			moonshot: "kimi",
			zhipu: "glm",
			volcengine: "doubao",
			wenxin: "ernie",
			stepfun: "step",
			baichuan: "baichuan",
		};
		for (const [alias, fam] of Object.entries(aliases)) {
			assert.equal(providerFamily(alias), fam, alias);
		}
	});
});
