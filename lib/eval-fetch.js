/**
 * 多源下载：同一样东西挂在多个镜像上，按顺序试，校验内容形态再落地。
 *
 * 借鉴的是 dshgo-purge 的教训，不是它的站点数量：
 *  - 镜像挂掉常返回 **200 + 一段 HTML 错误页**。不校验就当成数据用，
 *    表现是后来解析时报乱码，排查要往回翻好几层。所以每类资源都带 validator。
 *  - 顺序回落但不静默：每个源失败的原因（状态码 / 首字节 / 校验不通过）都要留下，
 *    失败时能一眼看出是 DNS、TLS、429 还是内容不对。
 *  - 不假设 curl 存在（dsh-go 的 proot 里就没有），只用 node 内置 https。
 *
 * 用法：
 *   await fetchFirstValid({ urls, validator, timeoutMs })
 * 返回 { ok, text, url, attempts:[{url, reason}] }
 */

import https from "node:https";
import http from "node:http";

const MAX_REDIRECTS = 5;

/** @typedef {{ok: true, text: string} | {ok: false, reason: string}} FetchResult */
/** @typedef {{ok: boolean, reason?: string, rows?: number}} ValidatorResult */
/** @typedef {{url: string, reason: string}} FetchAttempt */

/** @param {string} url @param {number} timeoutMs @param {number} [redirects] @returns {Promise<FetchResult>} */
function getOnce(url, timeoutMs, redirects = 0) {
  return new Promise((resolve) => {
    let settled = false;
    /** @param {FetchResult} v */
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const lib = url.startsWith("http://") ? http : https;
    const req = lib.get(url, { headers: { "user-agent": "dsh-purge-ultra/eval" } }, (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
        res.resume();
        if (redirects >= MAX_REDIRECTS) return done({ ok: false, reason: "redirect-too-many" });
        const next = new URL(res.headers.location, url).toString();
        return resolve(getOnce(next, timeoutMs, redirects + 1));
      }
      if (code !== 200) {
        res.resume();
        return done({ ok: false, reason: "http-" + code });
      }
      /** @type {Buffer[]} */
      const chunks = [];
      res.on("data", (d) => chunks.push(/** @type {Buffer} */ (d)));
      res.on("end", () => done({ ok: true, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", (e) => done({ ok: false, reason: "stream:" + (e?.message || e) }));
      return undefined;
    });
    req.on("error", (e) => done({ ok: false, reason: "net:" + (e?.message || e) }));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      done({ ok: false, reason: "timeout" });
    });
  });
}

/** HTML 错误页的形态：整页以 < 开头，或者带 doctype。数据文件不该长这样。 */
/** @param {string} text */
export function looksLikeHtml(text) {
  const head = String(text || "").trimStart().slice(0, 200).toLowerCase();
  return head.startsWith("<!doctype") || head.startsWith("<html") || head.startsWith("<");
}

/** CSV 校验：首行必须正好是期望的表头（忽略列序大小写）。 */
/** @param {string[]} expectedColumns @returns {(text: string) => ValidatorResult} */
export function csvHeaderValidator(expectedColumns) {
  const want = expectedColumns.map((c) => String(c).trim().toLowerCase());
  return (text) => {
    if (looksLikeHtml(text)) return { ok: false, reason: "html-error-page" };
    const firstLine = String(text || "").split(/\r?\n/, 1)[0] || "";
    const got = firstLine.split(",").map((c) => c.trim().replace(/^"|"$/g, "").toLowerCase());
    const missing = want.filter((c) => !got.includes(c));
    if (missing.length) return { ok: false, reason: "csv-header-missing:" + missing.slice(0, 3).join("+") };
    const lines = String(text).split(/\r?\n/).filter(Boolean).length;
    if (lines < 2) return { ok: false, reason: "csv-empty" };
    return { ok: true, rows: lines - 1 };
  };
}

/** JSON 校验：能 parse，且顶层是对象。 */
/** @param {string} text @returns {ValidatorResult} */
export function jsonValidator(text) {
  if (looksLikeHtml(text)) return { ok: false, reason: "html-error-page" };
  try {
    const v = JSON.parse(text);
    if (typeof v !== "object" || v === null) return { ok: false, reason: "json-not-object" };
    return { ok: true };
  } catch {
    return { ok: false, reason: "json-parse" };
  }
}

/**
 * 依次试每个源，第一个通过校验的胜出。
 * @param {{urls:string[], validator:(text:string)=>{ok:boolean,reason?:string}, timeoutMs?:number}} opts
 */
export async function fetchFirstValid({ urls, validator, timeoutMs = 30000 }) {
  /** @type {FetchAttempt[]} */
  const attempts = [];
  const list = Array.isArray(urls) ? urls.filter(Boolean) : [];
  /** @type {(text: string) => ValidatorResult} */
  const check = typeof validator === "function" ? validator : () => ({ ok: true });
  for (const url of list) {
    const r = await getOnce(url, timeoutMs);
    if (!r.ok) { attempts.push({ url, reason: r.reason }); continue; }
    const v = check(r.text);
    if (!v.ok) {
      attempts.push({ url, reason: v.reason || "validator-rejected" });
      continue;
    }
    attempts.push({ url, reason: "ok" });
    return { ok: true, text: r.text, url, attempts, meta: v };
  }
  return { ok: false, text: "", url: "", attempts };
}

/** 把 attempts 折成一行，失败时直接给用户看。 */
/** @param {FetchAttempt[]} attempts */
export function describeAttempts(attempts) {
  return (attempts || []).map((a) => shortHost(a.url) + " → " + a.reason).join("；");
}

/** @param {string} url */
function shortHost(url) {
  try { return new URL(url).host; } catch { return String(url).slice(0, 24); }
}
