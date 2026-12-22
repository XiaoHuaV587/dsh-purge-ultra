import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** @typedef {{writeHead:(...args:unknown[])=>void,end:(body?:unknown)=>void,setHeader:(...args:unknown[])=>void,write:(body?:unknown)=>void}} MockResponse */
/** @typedef {{method:string,url:string,socket:{remoteAddress:string},headers:Record<string,string>,on:(...args:unknown[])=>void,[Symbol.asyncIterator]?:()=>AsyncGenerator<unknown>}} MockRequest */
/** @typedef {(req:MockRequest,res:MockResponse)=>Promise<unknown>|unknown} RouteHandler */
/** @typedef {{path:string,handler:RouteHandler}} RouteSpec */
/** @typedef {{llm:{stream:()=>AsyncGenerator<{type:string,text?:string,reason?:{kind:string}}>} ,agentDefaultModel:{currentSelection:()=>{provider:string,model:string}},commands:{register:()=>void},tools:{register:()=>void},systemPrompt:{section:()=>()=>void},settings:{section:{get:()=>object,set:()=>void,update:()=>void,onUpdate:()=>()=>void}},webServer:{register:(spec:RouteSpec)=>()=>void},[key:string]:unknown}} MockServices */
/** @typedef {{get:(name:string)=>unknown,on:(...args:unknown[])=>()=>void,effect:(fn:()=>unknown)=>()=>void,inject:(deps:string|string[],fn:(ctx:MockContext)=>void)=>()=>void,tools:MockServices['tools'],commands:MockServices['commands'],systemPrompt:MockServices['systemPrompt'],settings:MockServices['settings'],[key:string]:unknown}} MockContext */

/** @returns {{routes:Record<string,RouteHandler>,pctx:MockContext}} */
function makeRoutes() {
  const routes = /** @type {Record<string,RouteHandler>} */ ({});
  /** @param {{type:string,text?:string,reason?:{kind:string}}[]} c */
  async function* gen(c) { for (const x of c) yield x; }
  const services = /** @type {MockServices} */ ({
    llm: { stream: () => gen([{ type: 'text-delta', text: 'ok' }, { type: 'finish', reason: { kind: 'stop' } }]) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'd', model: 'm' }) },
    commands: { register() {} },
    tools: { register() {} },
    systemPrompt: { section: () => () => {} },
    settings: { section: { get: () => ({}), set() {}, update() {}, onUpdate: () => () => {} } },
    webServer: { register(sp) { routes[sp.path] = sp.handler; return () => {}; } },
  });
  const pctx = /** @type {MockContext} */ ({
    get: (n) => services[n],
    on() { return () => {}; },
    effect(f) { try { f(); } catch { /* ignore */ } return () => {}; },
    inject(d, f) {
      const s = { ...pctx };
      for (const x of (Array.isArray(d) ? d : [d])) s[x] = services[x];
      try { f(s); } catch { /* ignore */ }
      return () => {};
    },
    tools: services.tools,
    commands: services.commands,
    systemPrompt: services.systemPrompt,
    settings: services.settings,
  });
  return { routes, pctx };
}

/** @param {Record<string,RouteHandler>} routes @param {string} p */
async function callRoute(routes, p) {
  const h = routes[p];
  assert.ok(h, `未注册路由 ${p}`);
  let body = '';
  /** @type {MockResponse} */
  const res = { writeHead() {}, end(b) { body = String(b || ''); }, setHeader() {}, write(b) { body += String(b || ''); } };
  /** @type {MockRequest} */
  const req = {
    method: 'GET',
    url: 'http://127.0.0.1' + p,
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1', origin: 'http://127.0.0.1' },
    on() {},
    async* [Symbol.asyncIterator]() {},
  };
  await h(req, res);
  return JSON.parse(body);
}

test('insight：无效显式 DSH_BASE 只降级为空状态，不能让只读诊断页 500', async () => {
  const core = await import(pathToFileURL(path.join(ROOT, 'lib', 'core.js')).href);
  const index = await import(pathToFileURL(path.join(ROOT, 'lib', 'index.js')).href);
  const { routes, pctx } = makeRoutes();
  await index.apply(pctx, {});

  const prevBase = process.env.DSH_BASE;
  const bogus = path.join(os.tmpdir(), 'purge-ultra-bogus-dsh-base-' + Date.now());
  assert.ok(!fs.existsSync(bogus), '测试前 bogus 目录不应存在');
  process.env.DSH_BASE = bogus;
  core.resetPathMemo();
  try {
    const insight = await callRoute(routes, '/purge-ultra/insight');
    assert.equal(insight.ok, true, '只读 insight 不应返回 500：' + JSON.stringify(insight).slice(0, 500));
    assert.ok(insight.objective && typeof insight.objective === 'object', 'objective 段必须保留');
    assert.ok(insight.permission && Array.isArray(insight.permission.layers), 'permission 段必须保留');
    assert.ok(insight.patches && Array.isArray(insight.patches.groups), 'patches 段必须保留');
    assert.ok(Array.isArray(insight.tags), 'tags 段必须保留');
    assert.ok(insight.state_error, '宿主定位失败原因必须进 state_error');
  } finally {
    if (prevBase === undefined) delete process.env.DSH_BASE; else process.env.DSH_BASE = prevBase;
    core.resetPathMemo();
  }
});

test("insight 宿主定位降级错误必须在体检页可见", () => {
  const client = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");
  assert.match(client, /data && data\.state_error/, "客户端没有读取 state_error");
  assert.match(client, /宿主状态降级/, "客户端没有展示降级原因");
});
