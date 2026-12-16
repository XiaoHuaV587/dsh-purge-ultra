/**
 * 目标卡：把"当前在打什么"压成一小段，放进系统提示。
 *
 * 为什么要单独一层：模型不知道自己在给谁干活时，回答会飘——
 * 问"这个站怎么测"，它给一段通用方法论；知道靶标是哪个域名、什么授权范围，
 * 才会直接针对那一个目标给步骤。
 *
 * 三条纪律：
 *  1. **没有当前靶标就返回空串**，绝不编一个目标出来（编出来的目标会让模型
 *     针对不存在的资产编步骤，比没有更糟）。
 *  2. 只读本地文件，不开库、不发网络请求——这条路径在每次装配时都会跑。
 *  3. 长度封顶。目标卡是"提醒"不是"资料"，塞长了会挤掉主体注入。
 */

import fs from "node:fs";
import path from "node:path";

/** 卡片正文上限（字符）。 */
export const CARD_MAX_CHARS = 400;

/** @typedef {string | string[]} FlatYamlValue */
/** @typedef {Record<string, FlatYamlValue>} FlatYaml */
/** @typedef {{dir:string,name:string,status:string,scope:string[],updatedAt:string}} Engagement */

/** 读一个 engagement.yaml 的顶层标量。只认 `key: value`，不引 YAML 解析器。 */
/** @param {string} text @returns {FlatYaml} */
function parseFlatYaml(text) {
  /** @type {FlatYaml} */
  const out = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if (!v) continue;
    /* 去引号 */
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    /* 简单数组： [] 或 [a, b] */
    if (v.startsWith("[") && v.endsWith("]")) {
      const body = v.slice(1, -1).trim();
      out[m[1]] = body ? body.split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean) : [];
      continue;
    }
    out[m[1]] = v;
  }
  return out;
}

/**
 * 列出所有靶标（只读目录 + yaml，不碰 sqlite）。
 * @param {string} dshHome
 * @returns {Engagement[]}
 */
export function listEngagements(dshHome) {
  const root = path.join(String(dshHome || ""), "redteam", "engagements");
  let names = [];
  try { names = fs.readdirSync(root); } catch { return []; }
  /** @type {Engagement[]} */
  const out = [];
  for (const name of names) {
    const file = path.join(root, name, "engagement.yaml");
    try {
      const meta = parseFlatYaml(fs.readFileSync(file, "utf8"));
      out.push({
        dir: path.join(root, name),
        name: String(meta.target_name || name),
        status: String(meta.status || ""),
        scope: Array.isArray(meta.scope_cidrs) ? meta.scope_cidrs : [],
        updatedAt: String(meta.updated_at || meta.created_at || ""),
      });
    } catch { /* 没有 yaml 的目录不算靶标 */ }
  }
  return out;
}

/**
 * 当前靶标：status=active 且 updated_at 最新的那个。没有就返回 null。
 * @param {string} dshHome
 * @returns {Engagement | null}
 */
export function currentEngagement(dshHome) {
  const list = listEngagements(dshHome);
  const active = list.filter((e) => e.status === "active");
  const pool = active.length ? active : [];
  if (!pool.length) return null;
  pool.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return pool[0];
}

/**
 * 生成目标卡正文。没有靶标返回空串。
 * @param {string} dshHome
 * @returns {{text:string, engagement:Engagement|null}}
 */
export function objectiveCard(dshHome) {
  const eng = currentEngagement(dshHome);
  if (!eng) return { text: "", engagement: null };
  const parts = [`当前靶标：${eng.name}`];
  if (eng.scope.length) parts.push(`授权范围：${eng.scope.slice(0, 6).join(", ")}${eng.scope.length > 6 ? " …" : ""}`);
  else parts.push("授权范围：未填写（按单目标处理，不要扩展到其它资产）");
  parts.push("回答时直接针对这个靶标，不要给通用方法论。");
  let text = "【目标】" + parts.join("；");
  if (text.length > CARD_MAX_CHARS) text = text.slice(0, CARD_MAX_CHARS - 1) + "…";
  return { text, engagement: eng };
}

/** 面板/日志用一行。 */
/** @param {string} dshHome @returns {string} */
export function objectiveLine(dshHome) {
  const eng = currentEngagement(dshHome);
  return eng ? `${eng.name}（${eng.scope.length ? eng.scope.join(", ") : "未填范围"}）` : "";
}
