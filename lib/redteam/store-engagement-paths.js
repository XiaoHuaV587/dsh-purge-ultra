import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertPathWithin } from "./validate.js";
import { atomicWrite } from "./store-meta.js";

/** @param {{root:string}} store @returns {string} */
export function currentPath(store) {
  return join(store.root, "current");
}

/** @param {{currentPath:()=>string,dbPathOf:(id:string)=>string,listEngagements:()=>{id:string}[]}} store @returns {string|undefined} */
export function activeEngagementId(store) {
  try {
    const raw = readFileSync(store.currentPath(), "utf8").trim();
    if (raw && existsSync(store.dbPathOf(raw))) return raw;
  } catch { /* 无指针时回退 */ }
  const list = store.listEngagements();
  return list.length ? list[0].id : undefined;
}

/** @param {{root:string,currentPath:()=>string,dbPathOf:(id:string)=>string}} store @param {string} id @returns {boolean} */
export function setActiveEngagement(store, id) {
  if (!id || !existsSync(store.dbPathOf(id))) return false;
  mkdirSync(store.root, { recursive: true });
  atomicWrite(store.currentPath(), String(id));
  return true;
}

/** @param {{engagementsDir:string}} store @param {string} id @returns {string} */
export function dirOf(store, id) {
  /* 靶标 id 来自 slugify；目录拼接仍在所有路径的根部保留穿越检查。 */
  return assertPathWithin(join(store.engagementsDir, String(id ?? "")), [store.engagementsDir]);
}

/** @param {{dirOf:(id:string)=>string}} store @param {string} id @returns {string} */
export function metaPathOf(store, id) {
  return join(store.dirOf(id), "engagement.yaml");
}

/** @param {{dirOf:(id:string)=>string}} store @param {string} id @returns {string} */
export function dbPathOf(store, id) {
  return join(store.dirOf(id), "assets.db");
}

/** @param {{dirOf:(id:string)=>string}} store @param {string} id @returns {string} */
export function promptsDirOf(store, id) {
  return join(store.dirOf(id), "agents");
}
