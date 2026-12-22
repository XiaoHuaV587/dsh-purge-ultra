/**
 * 插件路由注册与技能路由尾段解析。
 * 这里只负责注册包装与异常兜底，请求放行策略由调用方传入，避免复制安全判定。
 */

/** @typedef {AsyncIterable<string|Uint8Array> & {method?: string, url?: string, headers?: Record<string, string|undefined>, socket?: {remoteAddress?: string}, on?: (event: string, callback: (...args: unknown[]) => void) => unknown}} HttpRequest */
/** @typedef {{writeHead: (status: number, headers?: Record<string, string>) => unknown, end: (body?: string) => unknown, write: (body: string|Uint8Array) => unknown, on: (event: string, callback: (...args: unknown[]) => void) => unknown, headersSent?: boolean}} HttpResponse */
/** @typedef {(request: HttpRequest, response: HttpResponse) => unknown} HttpHandler */
/** @typedef {{kind: string, path: string, handler: HttpHandler, [key: string]: unknown}} PluginRoute */
/** @typedef {{register: (route: PluginRoute, label?: string) => (() => void)|unknown}} PluginWebServer */
/** @typedef {{allowRemoteAccess?: boolean}} RouteConfig */
/** @typedef {(request: HttpRequest, response: HttpResponse, opts?: {allowRemoteAccess?: boolean, write?: boolean}) => boolean} RequestGuard */

/** @param {PluginWebServer} webServer @param {PluginRoute} spec @param {RouteConfig} cfg @param {RequestGuard} allowRequest */
export function registerRoute(webServer, spec, cfg, allowRequest) {
  try {
    const handler = spec.handler;
    return /** @type {() => void} */ (webServer.register({
      ...spec,
      handler: async (request, response) => {
        const write = request.method !== "GET" && request.method !== "OPTIONS";
        /* 必须透传 allowRemoteAccess：否则用户显式配了它也永远打不开
           skills/rules 的写操作，而报错文案还在让他去设这个开关。 */
        if (!allowRequest(request, response, { write, allowRemoteAccess: !!(cfg && cfg.allowRemoteAccess === true) })) return;
        return handler(request, response);
      },
    }));
  } catch (e) {
    console.warn("[dsh-kernel] route", spec?.path, String(e && (/** @type {Error} */ (e)).message ? (/** @type {Error} */ (e)).message : e));
    return () => {};
  }
}

/** @param {string} pathname */
export function skillRouteTail(pathname) {
  const match = String(pathname || "").match(/^\/purge-ultra\/skills?(?:\/(.*))?$/i);
  if (!match) return "";
  return String(match[1] || "").replace(/\/$/, "");
}
