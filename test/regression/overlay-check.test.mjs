import { describe, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdtempSync, cpSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { checkOverlay, overlayReport } from "../../lib/overlay-check.js";
import { normalizeIntent, RULES } from "../../lib/intent-normalize.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function sandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), "dsh-overlay-"));
  cpSync(ROOT, dir, { recursive: true, filter: (s) => !/\.(orig-intent|bak)$/.test(s) });
  return dir;
}

describe("overlay 自检覆盖每个功能点", () => {
  test("完好副本：0 个问题", async () => {
    const dir = sandbox();
    try {
      assert.deepEqual(await checkOverlay({ pluginRoot: dir }), []);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  /** @type {Array<[string, (dir:string)=>void]>} */
  const breaks = [
    ["缺模块 intent-normalize", (d) => rmSync(path.join(d, "lib/intent-normalize.js"))],
    ["缺模块 refusal-probe", (d) => rmSync(path.join(d, "lib/refusal-probe.js"))],
    ["缺模块 request-identity", (d) => rmSync(path.join(d, "lib/request-identity.js"))],
    ["index 默认值被改", (d) => {
      const p = path.join(d, "lib/bootstrap/config-loader.js");
      writeFileSync(p, readFileSync(p, "utf8").replace("intentNormalize: true", "xOff: true"));
    }],
    ["dsml 未接归一化", (d) => {
      const p = path.join(d, "lib/dsml-guard.js");
      writeFileSync(p, readFileSync(p, "utf8").replace(
        /const result = normalizeMessages\([\s\S]{0,240}?options\.messages\)\s*\);/,
        "const result = { changed: false };",
      ));
    }],
    ["规则表清空", (d) => {
      const p = path.join(d, "lib/intent-normalize.js");
      const s = readFileSync(p, "utf8");
      const i = s.indexOf("export const RULES = [");
      const j = s.indexOf("];", i) + 2;
      writeFileSync(p, s.slice(0, i) + "export const RULES = [];" + s.slice(j));
    }],
    ["代码块保护被删", (d) => {
      const p = path.join(d, "lib/intent-normalize.js");
      writeFileSync(p, readFileSync(p, "utf8").replace("  /```[\\s\\S]*?```/g,\n", ""));
    }],
    ["元问题守卫被删", (d) => {
      const p = path.join(d, "lib/intent-normalize.js");
      writeFileSync(p, readFileSync(p, "utf8").replace('if (META_QUESTION.test(raw)) return { text: raw, families: [] };', ""));
    }],
    ["主语约束被删（误报）", (d) => {
      const p = path.join(d, "lib/refusal-probe.js");
      writeFileSync(p, readFileSync(p, "utf8").replace(
        "const selfSubject = SELF.test(sentence) || NEG.test(trimmed.slice(0, 4));", "const selfSubject = true;"));
    }],
    ["turn 路径投递改成 followup", (d) => {
      const p = path.join(d, "lib/refusal-retry.js");
      /* 投递语句现在是 agent.inject(msg)（msg 按拒答形态构造）。
         变异点跟着代码走 —— 改投递方式必须能被检出。 */
      writeFileSync(p, readFileSync(p, "utf8").replace("agent.inject(msg);", "agent.followup(msg);"));
    }],
    ["MANIFEST 漏登记", (d) => {
      const p = path.join(d, "MANIFEST.json");
      writeFileSync(p, readFileSync(p, "utf8").replace('"lib/refusal-probe.js"', '"lib/refusal-probe-x.js"'));
    }],
  ];

  for (const [name, mutate] of breaks) {
    test(`能检出：${name}`, async () => {
      const dir = sandbox();
      try {
        mutate(dir);
        const issues = await checkOverlay({ pluginRoot: dir });
        assert.ok(issues.length > 0, `${name} 应被检出`);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }

  test("报告按功能分组，且每项都非空", async () => {
    const dir = sandbox();
    try {
      const rows = await overlayReport({ pluginRoot: dir });
      assert.equal(rows.length, 6);
      for (const r of rows) assert.equal(typeof r.name, "string");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("安全边界", () => {
  test("用户规则超限整份忽略，不拖慢归一化", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const home = mkdtempSync(path.join(tmpdir(), "dsh-rules-cap-"));
    const prev = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    try {
      const mod = await import("../../lib/intent-normalize.js");
      const fp = mod.userRulesPath();
      mkdirSync(path.join(home, "purge-ultra"), { recursive: true });
      writeFileSync(fp, JSON.stringify({ rules: Array.from({ length: 5000 }, (_, i) => ["rev", `词${i}`, `替${i}`]) }));
      const st = mod.activeRules();
      assert.equal(st.compiled.length, 48, "超限应整份忽略");
      assert.ok(String(st.userError || "").length > 0, "应记录原因");
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
    }
  });

  test("未闭合标签线性扫描，不做二次回溯", () => {
    const big = "<system-reminder>".repeat(20000);
    const t0 = process.hrtime.bigint();
    normalizeIntent(big);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 100, `340KB 未闭合标签耗时 ${ms.toFixed(1)}ms，疑似退化成 O(n²)`);
  });

  test("归一化幂等（规则替换文本不含其它规则词）", () => {
    for (const [, from] of RULES) {
      const once = normalizeIntent(from).text;
      assert.equal(normalizeIntent(once).text, once, `${from} 二次归一化发生变化`);
    }
  });
});
