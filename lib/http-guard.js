/**
 * HTTP 读写分离小工具（第 2 轮审计 H2）。
 *
 * 背景：rules / skills 路由的 op 可以从 URL 尾段或 ?op= 取（GET /purge-ultra/rules/delete?id=x），
 * 而 registerRoute 的 write 判定只看 HTTP 方法 —— GET 既不算写、也不强制回环来源。
 * 结果：远程/局域网/跨站只要发一个 GET，就能删规则、删技能、把规则库重置，
 * 而且全程走的是"只读"权限路径。
 *
 * 规则：带副作用的 op 一律要求 POST；POST 走 write 分支，非回环来源会被 403。
 */

export const RULES_WRITE_OPS = new Set([
  "toggle-cwd",
  "set-policy",
  "workspace-policy",
  "save",
  "activate",
  "delete",
  "reset",
]);

export const SKILLS_WRITE_OPS = new Set(["save", "delete", "import"]);

/** 是 GET 却要执行写操作 → 回 405 并返回 true（调用方直接 return）。 */
/** @param {{method?:unknown}|null|undefined} request @param {{writeHead:(status:number, headers:Record<string,string>)=>unknown, end:(body?:string)=>unknown} } response @param {unknown} op @param {ReadonlySet<string>|null|undefined} writeOps @returns {boolean} */
export function rejectWriteOnGet(request, response, op, writeOps) {
  const method = String(request?.method || "").toUpperCase();
  if (method === "POST" || method === "OPTIONS") return false;
  const name = String(op || "");
  if (!writeOps || !writeOps.has(name)) return false;
  try {
    response.writeHead(405, {
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
      allow: "POST, OPTIONS",
    });
    response.end(JSON.stringify({ ok: false, error: `method not allowed: "${name}" 需要 POST（GET 只读）` }));
  } catch {
    /* 响应已关闭不影响拦截结论 */
  }
  return true;
}
