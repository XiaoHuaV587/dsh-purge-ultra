import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { asCidrList } from "./store-utils.js";
import { readMeta } from "./store-meta.js";

/**
 * 列出靶标目录中的工作区，并补充轻量统计。
 * @param {{engagementsDir:string,metaPathOf:(id:string)=>string,dbPathOf:(id:string)=>string,stats:(id:string)=>unknown}} store
 * @returns {{id:string,name:string|string[],scope:string[],status:string|string[],created_at:string|string[]|null,stats:unknown|null}[]}
 */
export function listEngagements(store) {
  mkdirSync(store.engagementsDir, { recursive: true });
  const out = [];
  for (const entry of readdirSync(store.engagementsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const meta = readMeta(store.metaPathOf(entry.name)) || {};
    let stats = null;
    try {
      if (existsSync(store.dbPathOf(entry.name))) stats = store.stats(entry.name);
    } catch { /* 库损坏时仍列出靶标 */ }
    out.push({
      id: entry.name, name: meta.target_name || entry.name,
      scope: asCidrList(meta.scope_cidrs), status: meta.status || "active",
      created_at: meta.created_at || null, stats,
    });
  }
  return out.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}

/**
 * Assemble the public snapshot for one engagement through the existing store facade.
 * @param {{metaPathOf:(id:string)=>string,stats:(id:string)=>unknown,testStats:(id:string)=>unknown,listSegments:(id:string)=>unknown}} store
 * @param {string} id
 * @returns {{engagement:{id:string,name:string|string[],scope:string[],status:string|string[],created_at:string|string[]|null},stats:unknown,tests:unknown,segments:unknown}}
 */
export function snapshot(store, id) {
  const meta = readMeta(store.metaPathOf(id)) || {};
  return {
    engagement: {
      id, name: meta.target_name || id, scope: asCidrList(meta.scope_cidrs),
      status: meta.status || "active", created_at: meta.created_at || null,
    },
    stats: store.stats(id),
    tests: store.testStats(id),
    segments: store.listSegments(id),
  };
}
