import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { routeTokenFallbackAllowed, requireRouteToken } from "../../lib/index.js";
import { createGateway } from "../../lib/gateway.js";
import { extractZipArchive } from "../../lib/zip-extract.js";
import { acquireApplyLock } from "../../lib/core.js";

/* R9-4：以前这两条 ZIP 用例用 `if (!fs.existsSync(zip)) return;` 兜底，
   素材（dist/purge-ultra-1.3.0.zip）在 CI 和发布包里根本不存在 —— 于是它们
   **一条断言行都没执行，却被 node:test 计成 pass**。实测：把素材改名后重跑，
   结果仍是 10 tests / 10 pass / 0 fail。
   现在改成现场造包（STORE 方式，不依赖任何外部素材），关键断言永远真跑；
   真实包那一条改用 t.skip 显式跳过，绝不冒充通过。 */

/** 造一个 STORE（不压缩）的 zip。crc 写 0 —— 本仓库的解压只校验大小与条目名，不校验 crc。 */
/** @typedef {{name:string,data:string|Buffer}} ZipEntry */
/** @param {ZipEntry[]} entries @returns {Buffer} */
function makeStoredZip(entries) {
  /** @param {number} n @returns {Buffer} */
  const u16 = (n) => Buffer.from([n & 0xff, (n >>> 8) & 0xff]);
  /** @param {number} n @returns {Buffer} */
  const u32 = (n) => Buffer.from([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]);
  /** @type {Buffer[]} */
  const locals = [];
  /** @type {Buffer[]} */
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), "utf8");
    const local = Buffer.concat([
      u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(0), u16(0x21),
      u32(0), u32(data.length), u32(data.length), u16(name.length), u16(0), name, data,
    ]);
    locals.push(local);
    centrals.push(Buffer.concat([
      u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(0), u16(0x21),
      u32(0), u32(data.length), u32(data.length),
      u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), name,
    ]));
    offset += local.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length),
    u32(cd.length), u32(offset), u16(0),
  ]);
  return Buffer.concat([...locals, cd, eocd]);
}

/* R8 独立复核（A/C/D/E）的回归：
   A 管理路由令牌 fail-open、C 网关无来源认证、D ZIP 解压前无预检、E revert 不取应用锁。 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "r8-sec-"));
process.env.DSH_HOME = tmp;
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const mockRes = () => {
  /** @type {{code:number,body:string,writeHead:(code:number)=>void,end:(body?:unknown)=>void}} */
  const r = { code: 0, body: "", writeHead(c) { this.code = c; }, end(b) { this.body = String(b || ""); } };
  return r;
};

describe("A：令牌不可得时不能默认放行", () => {
  test("本机直连（回环 socket + 无代理头 + 回环 Host）仍然放行", () => {
    assert.equal(routeTokenFallbackAllowed(/** @type {Parameters<typeof routeTokenFallbackAllowed>[0]} */ (/** @type {unknown} */ ({
      socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "127.0.0.1:43120" },
    }))), true);
    assert.equal(routeTokenFallbackAllowed(/** @type {Parameters<typeof routeTokenFallbackAllowed>[0]} */ (/** @type {unknown} */ ({
      socket: { remoteAddress: "::ffff:127.0.0.1" },
      headers: { host: "[::1]:43120" },
    }))), true);
  });

  test("代理头 / 跨站 Host / 非回环地址任一成立就拒绝", () => {
    assert.equal(routeTokenFallbackAllowed(/** @type {Parameters<typeof routeTokenFallbackAllowed>[0]} */ (/** @type {unknown} */ ({
      socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "127.0.0.1:43120", "x-forwarded-for": "203.0.113.9" },
    }))), false, "带代理头必须拒绝（隧道场景）");
    assert.equal(routeTokenFallbackAllowed(/** @type {Parameters<typeof routeTokenFallbackAllowed>[0]} */ (/** @type {unknown} */ ({
      socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "evil.example.com" },
    }))), false, "伪造 Host 必须拒绝");
    assert.equal(routeTokenFallbackAllowed(/** @type {Parameters<typeof routeTokenFallbackAllowed>[0]} */ (/** @type {unknown} */ ({
      socket: { remoteAddress: "203.0.113.9" },
      headers: { host: "127.0.0.1:43120" },
    }))), false, "非回环来源必须拒绝");
    assert.equal(routeTokenFallbackAllowed(/** @type {Parameters<typeof routeTokenFallbackAllowed>[0]} */ (/** @type {unknown} */ ({}))), false, "空请求一律拒绝（fail-closed）");
  });

  test("令牌不可得时 fail-closed：模拟 ssh -R 隧道（回环 socket + 回环 Host + 无代理头）也 403", () => {
    /* 「令牌不可得」的真实成因是目录不可写/磁盘满。这里把 DSH_HOME 指到一个普通文件上，
       mkdir 必然失败，于是和线上那种故障态一致 —— 而不是伪造一个代理头来"模拟隧道"。 */
    const fileAsHome = path.join(tmp, "home-is-a-file");
    fs.writeFileSync(fileAsHome, "x");
    const saved = process.env.DSH_HOME;
    process.env.DSH_HOME = fileAsHome;
    try {
      const req = { socket: { remoteAddress: "127.0.0.1" }, headers: { host: "127.0.0.1:43120" } };
      const res = mockRes();
      assert.equal(requireRouteToken(/** @type {Parameters<typeof requireRouteToken>[0]} */ (/** @type {unknown} */ (req)), /** @type {Parameters<typeof requireRouteToken>[1]} */ (/** @type {unknown} */ (res))), false, "令牌不可得时不许按来源放行");
      assert.equal(res.code, 403);
      assert.match(res.body, /令牌文件不可用/);
    } finally {
      if (saved === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = saved;
    }
  });

  test("源码里不存在「令牌不可得就按来源放行」的路径", () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, "../../lib/index.js"), "utf8");
    assert.equal(/if \(!want\) return true/.test(src), false);
    assert.equal(/if \(routeTokenFallbackAllowed\(request\)\)\s*\{\s*return true/.test(src), false);
  });
});

/** @param {number} port @param {import('node:http').OutgoingHttpHeaders} headers */
const request = (port, headers) => new Promise((resolve) => {
  const req = http.request({ host: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST", headers }, (res) => {
    let body = "";
    res.on("data", (c) => { body += c; });
    res.on("end", () => resolve({ status: res.statusCode, body }));
  });
  req.on("error", (e) => resolve({ status: 0, body: String(e.message) }));
  req.end("{}");
});

describe("C：网关不是只靠 127.0.0.1 就认安全", () => {
  test("代理头 / 浏览器跨站 / 非本机 Origin 一律 403，正常请求不被拦", async () => {
    const gw = createGateway({ origin: "http://127.0.0.1:9" });
    const started = await gw.start();
    const base = started.port;

    const proxied = await request(base, { "x-forwarded-for": "203.0.113.9" });
    assert.equal(proxied.status, 403);
    assert.match(proxied.body, /代理/);

    const crossSite = await request(base, { "sec-fetch-site": "cross-site" });
    assert.equal(crossSite.status, 403);

    const badOrigin = await request(base, { origin: "http://evil.example.com" });
    assert.equal(badOrigin.status, 403);

    const normal = await request(base, {});
    assert.notEqual(normal.status, 403, "普通 OpenAI 客户端不带这些头，必须放行到上游");
    await gw.stop();
  });

  test("配置令牌后：缺令牌 403，带对令牌放行", async () => {
    const gw = createGateway({ origin: "http://127.0.0.1:9", token: "tkn-abc-123" });
    const started = await gw.start();
    const noToken = await request(started.port, {});
    assert.equal(noToken.status, 403);
    assert.match(noToken.body, /令牌/);
    const withToken = await request(started.port, { "x-purge-token": "tkn-abc-123" });
    assert.notEqual(withToken.status, 403);
    const withBearer = await request(started.port, { authorization: "Bearer tkn-abc-123" });
    assert.notEqual(withBearer.status, 403);
    assert.equal(gw.status().auth, "token");
    await gw.stop();
  });
});

describe("D：ZIP 在解压前就判超限", () => {
  test("声明大小超过 maxBytes 的包直接拒绝，不落盘（现场造包，不依赖 dist）", () => {
    const zip = path.join(tmp, "big.zip");
    fs.writeFileSync(zip, makeStoredZip([{ name: "big.txt", data: Buffer.alloc(4096, 0x41) }]));
    const dest = path.join(tmp, "unz");
    assert.throws(() => extractZipArchive(zip, dest, ["node"], { maxBytes: 1024 }), /zip 超限/);
    const left = fs.existsSync(dest) ? fs.readdirSync(dest) : [];
    assert.deepEqual(left, [], "拒绝后不能留下解压产物");
  });

  test("正常小包在同样的预检下能通过（预检不误杀）", () => {
    const zip = path.join(tmp, "ok.zip");
    fs.writeFileSync(zip, makeStoredZip([{ name: "a.txt", data: "hello" }]));
    const dest = path.join(tmp, "unz-ok");
    const used = extractZipArchive(zip, dest, ["node"], { maxBytes: 512 * 1024 * 1024 });
    assert.ok(used);
    assert.equal(fs.readFileSync(path.join(dest, "a.txt"), "utf8"), "hello");
  });

  test("真实发布包（dist 存在时）：同样预检能拦住超限", (t) => {
    const real = path.join(import.meta.dirname, "../../dist/purge-ultra-1.3.0.zip");
    if (!fs.existsSync(real)) {
      /* 显式跳过：CI 与发布包里本来就没有 dist/，这一条宁可标"未执行"，也不冒充通过。 */
      t.skip("dist/purge-ultra-1.3.0.zip 不在（CI / 发布包内的正常情况），未执行");
      return;
    }
    const dest = path.join(tmp, "unz-real");
    assert.throws(() => extractZipArchive(real, dest, ["node"], { maxBytes: 1024 }), /zip 超限/);
    const left = fs.existsSync(dest) ? fs.readdirSync(dest) : [];
    assert.deepEqual(left, []);
  });
});

describe("E：apply / revert 共用一把跨进程锁", () => {
  test("同进程重入被拒，释放后可再次获取", () => {
    const home = path.join(tmp, "lockhome");
    fs.mkdirSync(path.join(home, "purge-ultra"), { recursive: true });
    const release = acquireApplyLock(home);
    assert.throws(() => acquireApplyLock(home), /已有应用任务在跑/);
    release();
    const again = acquireApplyLock(home);
    again();
    assert.equal(fs.existsSync(path.join(home, "purge-ultra", "apply.lock")), false, "释放后锁文件必须清掉");
  });

  test("孤儿锁（持有者已死）能被识别并清掉", () => {
    const home = path.join(tmp, "lockhome2");
    const dir = path.join(home, "purge-ultra");
    fs.mkdirSync(dir, { recursive: true });
    const lock = path.join(dir, "apply.lock");
    fs.writeFileSync(lock, JSON.stringify({ pid: 999999, at: Date.now() - 60000 }));
    const release = acquireApplyLock(home);
    release();
    assert.equal(fs.existsSync(lock), false);
  });

  test("revertAll / revertAllHosts 源码必须取锁", () => {
    const src = [
      fs.readFileSync(path.join(import.meta.dirname, "../../lib/core.js"), "utf8"),
      fs.readFileSync(path.join(import.meta.dirname, "../../lib/core/apply-runtime.js"), "utf8"),
      fs.readFileSync(path.join(import.meta.dirname, "../../lib/core/revert-runtime.js"), "utf8"),
    ].join("\n");
    assert.match(src, /export async function revertAllHosts\(options = \{\}\) \{[\s\S]{0,400}acquireApplyLock\(\)/);
    assert.match(src, /export async function revertAll\(aiBase, options = \{\}\) \{[\s\S]{0,400}acquireApplyLock\(\)/);
  });
});
