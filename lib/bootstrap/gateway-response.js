/**
 * 网关统一响应工具：JSON 与预检响应禁止缓存，方法不允许时返回 Allow。
 */

/** @typedef {{writeHead: (status: number, headers?: Record<string, string>) => unknown, end: (body?: string) => unknown}} HttpResponse */

/** @param {HttpResponse} response */
export function denyCrossOrigin(response) {
  response.writeHead(403, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify({ ok: false, error: "cross-origin blocked" }));
}

/** @param {{method?: string}} request @param {HttpResponse} response @param {string[]} allow */
export function methodNotAllowed(request, response, allow) {
  if (allow.includes(/** @type {string} */ (request.method))) return false;
  response.writeHead(405, { allow: allow.join(", ") });
  response.end();
  return true;
}

/** @param {HttpResponse} response @param {number} status @param {unknown} payload */
export function sendJson(response, status, payload) {
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(payload));
}

/** @param {HttpResponse} response */
export function sendOptions(response) {
  response.writeHead(204, { "cache-control": "no-store" });
  response.end();
}
