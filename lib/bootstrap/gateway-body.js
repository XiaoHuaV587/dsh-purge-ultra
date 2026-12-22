/**
 * 读取有大小上限的 JSON 请求体；超限时立即拒绝，不把超量数据留到最后才判断。
 */

/** @typedef {AsyncIterable<string|Uint8Array>} BodyStream */

/** @param {BodyStream} request @param {number} [maxBytes] @returns {Promise<Record<string, unknown>>} */
export async function readJsonBody(request, maxBytes = 512 * 1024) {
  const chunks = [];
  let size = 0;
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 512 * 1024;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return /** @type {Record<string, unknown>} */ (JSON.parse(raw));
}
