import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";

const MIX = Object.freeze([
  "cordis.slot.v2",
  [100, 115, 104, 45, 112, 117, 114, 103, 101].map((n) => String.fromCharCode(n)).join(""),
  "surface:web|desktop",
  "ov.table.1",
]);

/** @param {unknown} extra @returns {Buffer} */
export function mixKey(extra) {
  return createHash("sha256").update(`${MIX.join("\x1e")}\x1e${String(extra || "")}`).digest();
}

/**
 * 确定性密封：MASK/IV 由内容哈希派生，同样的明文永远得到同样的密文。
 * 用于构建可复现——原来用 randomBytes，每次 --write 都产生不同字节，
 * 导致"重建逐字节相同"这条验证覆盖不了 asset-table。
 * 保密性不变：密钥材料（MIX）本来就写在源码里，这层只是混淆，不是加密。
 */
/** @param {unknown} text @returns {{SLOT: string, MASK: string, TAG: string, IV: string}} */
export function sealSlotDeterministic(text) {
  const body = Buffer.from(String(text ?? ""), "utf8");
  const digest = createHash("sha256").update(body).digest();
  const mask = digest.subarray(0, 16).toString("base64");
  const iv = digest.subarray(16, 28);
  const cipher = createCipheriv("aes-256-gcm", mixKey(mask), iv);
  const packed = deflateSync(body, { level: 9 });
  const sealed = Buffer.concat([cipher.update(packed), cipher.final()]);
  return {
    SLOT: sealed.toString("base64"),
    MASK: mask,
    TAG: cipher.getAuthTag().toString("base64"),
    IV: iv.toString("base64"),
  };
}

/** @param {unknown} text @returns {{SLOT: string, MASK: string, TAG: string, IV: string}} */
export function sealSlot(text) {
  const mask = randomBytes(16).toString("base64");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", mixKey(mask), iv);
  const packed = deflateSync(Buffer.from(String(text ?? ""), "utf8"), { level: 9 });
  const body = Buffer.concat([cipher.update(packed), cipher.final()]);
  return {
    SLOT: body.toString("base64"),
    MASK: mask,
    TAG: cipher.getAuthTag().toString("base64"),
    IV: iv.toString("base64"),
  };
}
