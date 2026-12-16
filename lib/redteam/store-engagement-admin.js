import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { legacySlugify, nowIso, slugify } from "./ip-utils.js";
import { asCidrList } from "./store-utils.js";
import { readMeta, writeMeta } from "./store-meta.js";
import { DEFAULT_PROMPTS } from "./store-prompts.js";

/**
 * 打开或创建一个靶标工作区，并按原流程初始化数据库和默认提示词。
 * @param {{dirOf:(id:string)=>string,metaPathOf:(id:string)=>string,db:(id:string,options:{create:boolean})=>unknown,seedScorePoints:(id:string)=>unknown,listPrompts:(id:string)=>{content?:unknown,role:keyof typeof DEFAULT_PROMPTS}[],savePrompt:(id:string,role:keyof typeof DEFAULT_PROMPTS,content:string)=>unknown,setActiveEngagement:(id:string)=>unknown}} store
 * @param {string} name 靶标单位名称。
 * @param {unknown} scope 授权范围 CIDR 列表；未传时沿用已有值。
 * @param {{bindCurrent?:boolean}} [options] 是否同时切换全局当前靶标，默认 true。
 * @returns {{id:string,name:string,scope:string[]}}
 */
export function openEngagement(store, name, scope, options = {}) {
  /* id 连续性：1.3.0 改了 slug 规则（字面 '-' → '_'），若沿用旧目录已存在、
     新规则目录还不存在，就继续用旧 id —— 否则升级后「同名再开」会另建一个空靶标，
     资产/成果分裂成两条。
     冲突：不同名字撞到同一个 id（a/b 与 a.b 都 → a-b）时加 -2/-3 后缀，
     不能像以前那样直接把 target_name 与 scope 覆盖掉。 */
  let id = slugify(name);
  const legacyId = legacySlugify(name);
  if (legacyId !== id && !existsSync(store.dirOf(id)) && existsSync(store.dirOf(legacyId))) id = legacyId;
  let probe = /** @type {ReturnType<typeof readMeta> | null} */ (readMeta(store.metaPathOf(id)));
  if (probe && probe.target_name !== undefined && probe.target_name !== name) {
    let settled = false;
    for (let n = 2; n < 100; n += 1) {
      const candidate = `${id}-${n}`;
      const meta = readMeta(store.metaPathOf(candidate));
      if (!meta) { id = candidate; probe = null; settled = true; break; }
      if (meta.target_name === name) { id = candidate; probe = meta; settled = true; break; }
    }
    /* -2..-99 全被占满时必须另起一个，不能掉回原 id——
       那会把已有同名靶标的 meta（目标名/范围）直接覆盖。 */
    if (!settled) { id = `${id}-${Date.now().toString(36)}`; probe = null; }
  }
  mkdirSync(store.dirOf(id), { recursive: true });
  for (const sub of ["agents", "runs", "reports"]) mkdirSync(join(store.dirOf(id), sub), { recursive: true });
  const existing = readMeta(store.metaPathOf(id));
  /* undefined 与显式传空必须分开：只有 undefined 才沿用旧值。 */
  const nextScope = scope === undefined ? asCidrList(existing && existing.scope_cidrs) : asCidrList(scope);
  writeMeta(store.metaPathOf(id), {
    target_name: name,
    scope_cidrs: nextScope,
    status: "active",
    created_at: (existing && existing.created_at) || nowIso(),
    updated_at: nowIso(),
  });
  store.db(id, { create: true });
  store.seedScorePoints(id);
  for (const prompt of store.listPrompts(id)) {
    if (!prompt.content) store.savePrompt(id, prompt.role, DEFAULT_PROMPTS[prompt.role] || "");
  }
  if (options.bindCurrent !== false) store.setActiveEngagement(id);
  return { id, name, scope: nextScope };
}
