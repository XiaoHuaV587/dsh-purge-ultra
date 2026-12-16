/**
 * 攻防演练主动扫描授权校验。
 *
 * 该模块只做纯校验，不读取文件、不连接数据库、不发起网络请求。调用方必须先完成
 * 靶标元数据读取和目标 IP 解析，再把结果交给这里；校验失败时由执行层直接拒绝。
 */
import net from "node:net";
import { asCidrList } from "./store-utils.js";

/**
 * 解析授权时间字段。
 * @param {unknown} value 原始时间值。
 * @param {string} label 字段中文名。
 * @returns {Date | undefined}
 */
export function parseAuthDate(value, label) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" && typeof value !== "number" && !(value instanceof Date)) {
    throw new Error(`${label}不是有效时间`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`${label}不是有效时间`);
  return date;
}

/**
 * 根据授权 CIDR 构建内置允许名单。
 * @param {string[]} cidrs 授权范围。
 * @returns {net.BlockList}
 */
function buildAllowList(cidrs) {
  const allowList = new net.BlockList();
  for (const entry of cidrs) {
    const [addressText, prefixText] = String(entry).split("/");
    const family = net.isIP(addressText);
    if (!family) throw new Error(`授权范围无效：${entry}`);
    const maxPrefix = family === 4 ? 32 : 128;
    const prefix = prefixText === undefined ? maxPrefix : Number(prefixText);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
      throw new Error(`授权范围无效：${entry}`);
    }
    allowList.addSubnet(new net.SocketAddress({ address: addressText }), prefix);
  }
  return allowList;
}

/**
 * 主动扫描前强制校验靶标授权。
 * @param {Record<string, unknown>} meta 靶标元数据。
 * @param {string[]} ips 已解析出的目标 IP。
 * @param {Date} [now] 当前时间。
 * @returns {{ok: true, scopes: string[], validFrom?: Date, validUntil: Date, authorizedBy: string, authorizationId: string}}
 */
export function assertActiveProbeAuth(meta = {}, ips = [], now = new Date()) {
  const status = String(meta.status || "active");
  if (status !== "active") throw new Error(`靶标状态为“${status}”，拒绝主动扫描`);

  const scopes = asCidrList(meta.scope_cidrs);
  if (!scopes.length) throw new Error("主动扫描缺少授权范围");

  const validUntil = parseAuthDate(meta.auth_valid_until, "授权截止时间");
  if (!validUntil) throw new Error("主动扫描缺少授权截止时间");

  const nowMs = now.getTime();
  if (nowMs >= validUntil.getTime()) throw new Error("授权已过期，拒绝主动扫描");

  const validFrom = parseAuthDate(meta.auth_valid_from, "授权开始时间");
  if (validFrom && nowMs < validFrom.getTime()) throw new Error("授权尚未生效，拒绝主动扫描");

  const authorizedBy = String(meta.auth_authorized_by || "").trim();
  if (!authorizedBy) throw new Error("主动扫描缺少授权人记录");

  const authorizationId = String(meta.auth_authorization_id || "").trim();
  const allowList = buildAllowList(scopes);
  const outOfScope = [];
  for (const item of ips) {
    const ip = String(item);
    const family = net.isIP(ip);
    const familyName = family === 4 ? "ipv4" : "ipv6";
    if (!family || !allowList.check(ip, familyName)) outOfScope.push(ip);
  }
  if (outOfScope.length) {
    throw new Error(`目标不在授权范围内：${outOfScope.slice(0, 5).join("、")}`);
  }

  return {
    ok: true,
    scopes,
    validFrom,
    validUntil,
    authorizedBy,
    authorizationId,
  };
}
