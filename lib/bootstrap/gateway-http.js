/**
 * 网关请求头与回环地址的纯判断，供路由守卫和带外令牌诊断共用。
 */

/** @typedef {{headers?: Record<string, string|undefined>, socket?: {remoteAddress?: string}}} HttpRequest */

/** @param {HttpRequest} request @param {string} name @returns {string} */
export function headerOf(request, name) {
  const headers = request?.headers;
  if (!headers) return "";
  const value = headers[name] ?? headers[String(name).toLowerCase()];
  if (Array.isArray(value)) return String(value[0] || "");
  return String(value || "");
}

/** Host 头是不是回环名（反代场景下会是公网域名）。 */
/** @param {HttpRequest} request */
export function isLoopbackHostHeader(request) {
  const raw = headerOf(request, "host").trim().toLowerCase();
  if (!raw) return false;
  /* 先按方括号解析 IPv6，再剥端口。
     以前是依次 replace，`[::1]:43120` → `::1]:43120` → `::1` → 再被 `:\d+$` 削成 `":"`，
     于是 IPv6 回环被判成非回环，所有写操作 403。 */
  const m = /^\[([^\]]+)\](?::\d+)?$/.exec(raw);
  const host = m ? m[1] : raw.replace(/:\d+$/, "");
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "::" || host === "0.0.0.0";
}

/** @param {unknown} addr */
export function isLoopbackAddress(addr) {
  if (!addr) return false;
  const a = String(addr).toLowerCase();
  return a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1" || a === "localhost";
}
