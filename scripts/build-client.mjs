import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/build-client.mjs");
/**
 * 把 lib/redteam/client.js 抽成可嵌入的工厂片段，
 * 写进 client.js 里的 DSH_KERNEL_DRILL 标记之间。
 *
 * 用法：node scripts/build-client.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
/* --check：只比对不写盘，给 CI 用。生成物没跟着源码更新时，发布出去的界面就是旧的。 */
const CHECK = process.argv.includes("--check");
const drillSrc = join(root, "lib", "redteam", "client.js");
const clientPath = join(root, "client.js");

const BEGIN = "/* __DSH_KERNEL_DRILL_BEGIN__ */";
const END = "/* __DSH_KERNEL_DRILL_END__ */";

let raw = readFileSync(drillSrc, "utf8").replace(/\r\n/g, "\n");
const startMark = "factory: (require) => {";
const start = raw.indexOf(startMark);
if (start < 0) throw new Error("cannot find ModuleLoader factory in drill client");
/* JSDoc typedefs live in the source header, outside the factory body. Keep them
   with the embedded fragment so the generated bundle can participate in checkJs. */
const typedefs = raw.split("\n").filter((line) => /^\/\*\*.*@typedef\b/.test(line));
const endMark = "\n    return module.exports\n  },\n})";
const end = raw.lastIndexOf(endMark);
if (end < 0) throw new Error("cannot find factory end in drill client");
let body = raw.slice(start + startMark.length, end);

/* The outer client fragment already owns this tiny CJS wrapper. Its duplicate
   `module` / `exports` declarations become conflicting JSDoc symbols once the
   source's local type annotations are embedded. Keep only the actual factory body. */
body = body.replace(
  /\n\s*var module = \{ exports: \{\} \}\n\s*\/\*\* @type \{\{apply\?: \(ctx:RtHostContext\)=>void, inject\?:string\[\]\}\} \*\/\n\s*var exports = module\.exports\n\s*Object\.defineProperty\(exports, Symbol\.toStringTag, \{ value: 'Module' \}\)\n/,
  "\n",
);

// 去掉末尾 exports（return 已在 endMark 外）
body = body
	.replace(/\n\s*exports\.apply\s*=\s*apply\s*\n/, "\n")
	.replace(/\n\s*exports\.inject\s*=\s*inject\s*\n/, "\n")
	.replace(/^[ \t]*exports\.inject\s*=\s*inject\b/m, "");

// 替换 apply(ctx)：不再自己注册槽位，只导出 Panel / CSS / 状态
let applyAt = body.lastIndexOf("function apply(ctx) {");
if (applyAt < 0) throw new Error("apply(ctx) not found in drill client");
const typedParamDoc = "/** @param {RtHostContext} ctx */";
const typedParamAt = body.lastIndexOf(typedParamDoc, applyAt);
if (typedParamAt >= 0 && body.slice(typedParamAt, applyAt).trim() === typedParamDoc) {
  const descriptionDocAt = body.lastIndexOf("/**", typedParamAt - 1);
  const descriptionDocEnd = body.indexOf("*/", descriptionDocAt) + 2;
  if (descriptionDocAt >= 0 && body.slice(descriptionDocEnd, typedParamAt).trim() === "") {
    body = body.slice(0, descriptionDocAt) + body.slice(applyAt);
  }
}
applyAt = body.lastIndexOf("function apply(ctx) {");
if (applyAt < 0) throw new Error("apply(ctx) not found after removing its source-only JSDoc");
// apply() 本体没有嵌套函数花括号冲突到 CSS（CSS 在前面），用括号深度即可
let d = 0;
let j = body.indexOf("{", applyAt);
for (; j < body.length; j += 1) {
	const ch = body[j];
	if (ch === "{") d += 1;
	else if (ch === "}") {
		d -= 1;
		if (d === 0) {
			j += 1;
			break;
		}
	}
}
const applyParts = `function applyDrillParts() {
      return { CSS: CSS, Panel: Panel, setUI: setUI, useUI: useUI, isFullWindow: isFullWindow, setDockWidth: setDockWidth };
    }
`;
body = body.slice(0, applyAt) + applyParts + body.slice(j);

const fragment = `${BEGIN}
		${typedefs.join("\n\t\t")}
		// 内嵌演练台（源码在 lib/redteam，已并进本插件）
		const __dshPurgeDrill = (() => {
			var module = { exports: {} };
			var exports = module.exports;
${body}
			return applyDrillParts();
		})();
${END}`;

let client = readFileSync(clientPath, "utf8");
if (!client.includes(BEGIN) || !client.includes(END)) {
	throw new Error("client.js missing drill markers; run patch-client-dock.mjs first");
}
const beginAt = client.indexOf(BEGIN);
const endAt = client.indexOf(END);
if (beginAt < 0 || endAt < 0 || endAt < beginAt) throw new Error("drill markers out of order");
client = client.slice(0, beginAt) + fragment + client.slice(endAt + END.length);
if (CHECK) {
  const current = readFileSync(clientPath, "utf8");
  if (current !== client) {
    console.error("✗ client.js 与 lib/redteam/client.js 不同步 —— 先跑 node scripts/build-client.mjs");
    process.exit(1);
  }
  console.log("✓ client.js 与源码同步（" + Buffer.byteLength(fragment) + " bytes fragment）");
} else {
  writeFileSync(clientPath, client);
  console.log("embedded drill client into client.js (" + Buffer.byteLength(fragment) + " bytes fragment)");
}
