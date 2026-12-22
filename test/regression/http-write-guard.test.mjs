/**
 * H2（第 2 轮审计）：GET 不能代替 POST 执行写操作。
 *
 * 漏洞形态：rules/skills 的 op 从 URL 尾段或 ?op= 取，registerRoute 只按 method 判 write，
 * GET 既不强制回环也不算写 —— GET /purge-ultra/rules/delete?id=xxx 就能删规则，
 * GET /purge-ultra/skills/delete 就能删技能，远程/跨站一句话搞定。
 *
 * 跑法：node --test test/regression/http-write-guard.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const guard = await import(pathToFileURL(path.join(ROOT, "lib", "http-guard.js")).href);

const fakeRes = () => {
  /** @type {{code:number,headers:Record<string,string>|null,body:string}} */
  const state = { code: 0, headers: null, body: "" };
  return {
    state,
    writeHead(/** @type {number} */ code, /** @type {Record<string,string>|undefined} */ headers) {
      state.code = code;
      state.headers = headers || {};
    },
    end(/** @type {unknown} */ chunk) {
      if (chunk) state.body += String(chunk);
    },
  };
};

test("H2 GET + 写 op 被拒（405，且明确指向 POST）", () => {
  for (const op of guard.RULES_WRITE_OPS) {
    const res = fakeRes();
    const blocked = guard.rejectWriteOnGet({ method: "GET" }, res, op, guard.RULES_WRITE_OPS);
    assert.equal(blocked, true, `rules/${op} 必须拦`);
    assert.equal(res.state.code, 405, `rules/${op} 应回 405`);
    assert.match(res.state.body, /需要 POST/);
  }
  for (const op of guard.SKILLS_WRITE_OPS) {
    const res = fakeRes();
    assert.equal(guard.rejectWriteOnGet({ method: "GET" }, res, op, guard.SKILLS_WRITE_OPS), true, `skills/${op} 必须拦`);
    assert.equal(res.state.code, 405);
  }
});

test("H2 写 op 列表确实覆盖了实际会改盘的 op", () => {
  for (const must of ["save", "delete", "activate", "reset", "set-policy", "toggle-cwd"]) {
    assert.equal(guard.RULES_WRITE_OPS.has(must), true, `rules 写操作漏了 ${must}`);
  }
  for (const must of ["save", "delete", "import"]) {
    assert.equal(guard.SKILLS_WRITE_OPS.has(must), true, `skills 写操作漏了 ${must}`);
  }
});

test("H2 POST 正常放行（写操作走 POST 才合法）", () => {
  for (const op of guard.RULES_WRITE_OPS) {
    const res = fakeRes();
    assert.equal(guard.rejectWriteOnGet({ method: "POST" }, res, op, guard.RULES_WRITE_OPS), false);
    assert.equal(res.state.code, 0, "POST 不应写响应");
  }
});

test("H2 只读 op 不被误伤（GET status/read/scan 仍可用）", () => {
  for (const op of ["status", "read", "scan", "scan-cwd", ""]) {
    if (guard.RULES_WRITE_OPS.has(op)) continue;
    const res = fakeRes();
    assert.equal(guard.rejectWriteOnGet({ method: "GET" }, res, op, guard.RULES_WRITE_OPS), false, `只读 op ${op} 被误拦`);
  }
  const res = fakeRes();
  assert.equal(guard.rejectWriteOnGet({ method: "GET" }, res, "status", guard.SKILLS_WRITE_OPS), false);
});

test("H2 OPTIONS 预检不拦、空 op 不拦", () => {
  const res = fakeRes();
  assert.equal(guard.rejectWriteOnGet({ method: "OPTIONS" }, res, "delete", guard.RULES_WRITE_OPS), false);
  assert.equal(guard.rejectWriteOnGet({ method: "GET" }, res, "", guard.RULES_WRITE_OPS), false);
});
