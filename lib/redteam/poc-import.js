/**
 * 知识库批量导入。
 *
 * 支持三种来源：
 *  1. nuclei 模板目录 / 单个 .yaml（从模板里抽 id / name / severity / tags / description）
 *  2. 自定义 JSON：数组或 { pocs: [...] }，字段直接对应 poc 表
 *  3. 一条纯文本（当 content 存，code 自动生成）
 *
 * 落库统一走 store.savePoc（它负责 slug、去重、落盘 pocs/<code>/），不另写一套。
 */
import fs from "node:fs";
import path from "node:path";
import { slugPoc } from "./ip-utils.js";

const MAX_FILE_BYTES = 512 * 1024;
const MAX_BATCH = 2000;

/** @typedef {Record<string, unknown> & {code?: unknown, title?: unknown, cve?: unknown}} PocRecord */
/** @typedef {{text?: string, file?: string, kind?: 'nuclei'|'json'|'raw', poc?: PocRecord}} ImportCandidate */
/** @typedef {{root?: string, nucleiTemplatesDir?: () => unknown, pocCodeSet?: () => Set<string>, searchPocs: (filter: {limit: number}) => PocRecord[], savePoc: (poc: PocRecord) => unknown}} PocImportStore */
/** @typedef {{dir?: string, file?: string, text?: unknown, pocs?: unknown[], sourcePath?: string, limit?: number|string, dryRun?: boolean, allowOutside?: boolean}} PocImportRequest */
/** @typedef {{ok: boolean, imported: number, skipped: number, total: number, scanned: number, samples: unknown[], errors: string[], dryRun: boolean, error?: string, errorCount?: number, truncated?: boolean}} PocImportResult */

/** 极简 YAML 顶层字段取值：只认 nuclei 模板里我们需要的几个键，不引 yaml 依赖。 */
/** @param {string} text @param {string} key */
function yamlField(text, key) {
  const re = new RegExp(`^${key}\\s*:\\s*(.+)$`, "m");
  const m = text.match(re);
  if (!m) return "";
  return m[1].trim().replace(/^["']|["']$/g, "");
}

/** @param {string} text @param {string} section @param {string} key */
function yamlNestedField(text, section, key) {
  const sec = text.match(new RegExp(`^${section}\\s*:\\s*\\n((?:[ \\t]+.*\\n?)+)`, "m"));
  if (!sec) return "";
  const m = sec[1].match(new RegExp(`^[ \\t]+${key}\\s*:\\s*(.+)$`, "m"));
  if (!m) return "";
  return m[1].trim().replace(/^["']|["']$/g, "");
}

/** @param {unknown} s */
function slugOf(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
}

/**
 * 与 store.savePoc 一致的 code 净化规则（改 store 那边必须同步改这里）。
 * 空 code 直接走 ip-utils 的 slugPoc（savePoc 用的就是它），不能另写一套：
 * 两套 slug 对同一标题产出不同 key，判重会失效。
 */
/** @param {unknown} code @param {unknown} title @param {unknown} cve @returns {string} */
export function normalizePocCode(code, title, cve) {
  const raw = String(code || "").trim();
  if (raw === "") return slugPoc(title, cve);
  return raw.replace(/[^\w.\u4e00-\u9fa5-]+/g, "-").replace(/^[.-]+/, "");
}

/** 从一份 nuclei 模板抽成 poc 记录。 */
/** @param {unknown} text @param {unknown} filePath @returns {PocRecord|null} */
export function parseNucleiTemplate(text, filePath) {
  /* r7fix8：带 BOM 的模板首行 ^id 匹配不到，会被静默跳过。 */
  const source = String(text || "").replace(/^\uFEFF/, "");
  const id = yamlField(source, "id");
  const title = yamlNestedField(source, "info", "name") || id;
  if (!id && !title) return null;
  const severity = yamlNestedField(source, "info", "severity");
  const tags = yamlNestedField(source, "info", "tags");
  const description = yamlNestedField(source, "info", "description");
  const reference = yamlNestedField(source, "info", "reference");
  const code = "nuclei:" + (slugOf(id) || slugOf(title));
  return {
    code,
    title: title || id,
    kind: "template",
    category: "other",
    cve: ((tags + " " + id).match(/cve-\d{4}-\d+/i) || [""])[0].toUpperCase(),
    component: tags.split(/[,\s]+/)[0] || "",
    severity: severity || "unknown",
    language: "nuclei",
    source: "nuclei-template",
    source_url: reference || "",
    description: description || tags || "",
    content: source.length > 60000 ? source.slice(0, 60000) : source,
    path: filePath || "",
  };
}

/** 从 JSON 里归一化出 poc 数组。 */
/** @param {unknown} text @returns {PocRecord[]} */
export function parseJsonPocs(text) {
  let data;
  try { data = JSON.parse(String(text || "").replace(/^\uFEFF/, "")); } catch { return []; }
  /* 第 4 轮 P2：顶层是 null/数字/字符串时下面取 data.pocs 会抛 TypeError，整批导入中断。 */
  if (!data || typeof data !== "object") return [];
  const list = Array.isArray(data) ? data : (Array.isArray(data.pocs) ? data.pocs : (data.code || data.title ? [data] : []));
  const out = [];
  for (const item of list.slice(0, MAX_BATCH)) {
    if (!item || typeof item !== "object") continue;
    const title = item.title || item.name || item.id;
    if (!title) continue;
    out.push({
      code: item.code || slugOf(item.id || title),
      title,
      kind: item.kind || "poc",
      category: item.category || "other",
      cve: item.cve || "",
      component: item.component || "",
      versions: item.versions || "",
      tested_versions: item.tested_versions || "",
      lifecycle_status: item.lifecycle_status || "current",
      source_revision: item.source_revision || "",
      last_reviewed_at: item.last_reviewed_at || "",
      review_note: item.review_note || "",
      severity: item.severity || "",
      language: item.language || "",
      source: item.source || "kb",
      source_url: item.source_url || "",
      description: item.description || "",
      usage: item.usage || "",
      content: item.content || "",
      path: item.path || "",
    });
  }
  return out;
}

/** 收集目录下的候选文件。 */
/* S4（第 3 轮审查）：递归要有深度上限。没有它，一个指向上层的软链（或用户手滑选的
   家目录）就会把整棵盘扫一遍；文件数截断要等扫描走完才生效。 */
const MAX_DEPTH = 8

/** @param {string} dir @param {string[]} out @param {number} [depth] @returns {string[]} */
function collectFiles(dir, out, depth = 0) {
  if (depth > MAX_DEPTH) return out
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const fp = path.join(dir, e.name);
    if (e.isDirectory()) { collectFiles(fp, out, depth + 1); if (out.length >= MAX_BATCH) return out; continue; }
    if (!/\.(ya?ml|json)$/i.test(e.name)) continue;
    out.push(fp);
    if (out.length >= MAX_BATCH) return out;
  }
  return out;
}

/**
 * 导入。
 * @param {PocImportStore} store store-core 实例。
 * @param {PocImportRequest} [req] `{ dir?, file?, text?, pocs?, limit?, dryRun? }`。
 * @returns {PocImportResult} 导入计数与错误摘要。
 */
export function importPocs(store, req = {}) {
  const limit = Math.max(1, Math.min(MAX_BATCH, Number(req.limit) || 500));
  const dryRun = req.dryRun === true;
  /** @type {ImportCandidate[]} */
  const candidates = [];
  /** @type {string[]} */
  const errors = [];
  let truncated = false;

  /** @param {string} fp @param {'nuclei'|'json'} kind */
  const pushFile = (fp, kind) => {
    try {
      const st = fs.statSync(fp);
      if (st.size > MAX_FILE_BYTES) { errors.push(`${path.basename(fp)} 超过 ${MAX_FILE_BYTES}B，跳过`); return; }
      candidates.push({ text: fs.readFileSync(fp, "utf8"), file: fp, kind });
    } catch (e) { errors.push(`${path.basename(fp)}: ${/** @type {{message?: unknown}} */ (e).message}`); }
  };

  /* 边界：dir / file 以前想读哪个目录就读哪个（/etc/passwd、~/.ssh 都能进候选）。
     默认只允许知识库根、其上一级（$DSH_HOME）与 nuclei 模板目录；外部路径要显式 allowOutside。 */
  const ALLOWED = [store && store.root, store && path.dirname(String(store.root || "")),
    store && typeof store.nucleiTemplatesDir === 'function' ? store.nucleiTemplatesDir() : null]
    .filter((x) => typeof x === 'string' && x).map((x) => String(x));
  const allowedRoots = ALLOWED.map((root) => path.resolve(root));
  const realAllowedRoots = ALLOWED.map((root) => {
    try { return fs.realpathSync(root); } catch { return path.resolve(root); }
  });
  /** @param {string} abs @param {string[]} roots */
  const inside = (abs, roots) => roots.some((root) => abs === root || abs.startsWith(root + path.sep));
  /** @param {unknown} target */
  const within = (target) => {
    const abs = path.resolve(String(target || ""));
    let real = abs;
    try { real = fs.realpathSync(String(target)); } catch { real = abs; }
    return inside(abs, allowedRoots) || inside(real, realAllowedRoots);
  };
  /** @param {unknown} target */
  const outside = (target) => {
    if (req.allowOutside === true) return false;
    if (within(target)) {
      /* 词法前缀检查挡不住文件级软链：ALLOWED 根内放一个指向根外的软链，
         statSync/readFileSync 会跟随它把外部文件读进候选。对实际存在的路径
         再做一次 realpath 复核；路径不存在则后面读文件自然失败，安全放行。 */
      try {
        const real = fs.realpathSync(String(target));
        if (within(real)) return false;
      } catch {
        return false;
      }
    }
    errors.push(`${target}：不在允许的根内（${ALLOWED.join(", ")}）；要导入外部路径请显式传 allowOutside: true。`);
    return true;
  };

  if (req.dir && !outside(req.dir)) {
    const allFiles = collectFiles(String(req.dir), []);
    const files = allFiles.slice(0, limit);
    if (allFiles.length > files.length) truncated = true;   /* r7fix8：不再静默截断 */
    for (const fp of files) pushFile(fp, /\.ya?ml$/i.test(fp) ? "nuclei" : "json");
  }
  if (req.file && !outside(req.file)) pushFile(String(req.file), /\.ya?ml$/i.test(String(req.file)) ? "nuclei" : "json");
  if (Array.isArray(req.pocs)) {
    for (const p of parseJsonPocs(JSON.stringify({ pocs: req.pocs }))) candidates.push({ poc: p });
  }
  if (req.text) {
    /* r7fix9：BOM 会让 ^id 检测失败，把模板当 raw 文本导入。 */
    const t = String(req.text).replace(/^\uFEFF/, "");
    const kind = /^\s*id\s*:/m.test(t) ? "nuclei" : (/^\s*[[{]/.test(t) ? "json" : "raw");
    candidates.push({ text: t.slice(0, MAX_FILE_BYTES), file: req.sourcePath || "inline", kind });
  }

  if (!candidates.length) {
    return { ok: false, error: "没有可导入的内容（给 dir / file / text / pocs 之一）", imported: 0, skipped: 0, total: 0, scanned: 0, samples: [], errors, errorCount: errors.length, truncated, dryRun };
  }

  let imported = 0;
  let skipped = 0;
  /** @type {unknown[]} */
  const samples = [];
  /* 第 6 轮 A2：必须用全表 code 集合。以前走 searchPocs({limit:100000})，
     而它被 clampLimit 压到 1000 条并"按热度"排序取前 1000 —— 知识库过千后
     早期条目不在集合里，重复导入不判重还覆盖旧正文。 */
  const existing = typeof store.pocCodeSet === "function"
    ? store.pocCodeSet()
    : new Set(store.searchPocs({ limit: 100000 }).map((p) => String(p.code || "")));

  for (const c of candidates) {
    /** @type {PocRecord[]} */
    let list = [];
    if (c.poc) list = [c.poc];
    else if (c.kind === "nuclei") { const p = parseNucleiTemplate(c.text, c.file); if (p) list = [p]; }
    else if (c.kind === "json") list = parseJsonPocs(c.text);
    if (!list.length && (c.kind === "nuclei" || c.kind === "json")) {
      skipped += 1;                       /* 不是模板（workflow/配置）或字段不全：算跳过 */
      continue;
    }
    else if (c.kind === "raw") {
      list = [{
        code: slugOf(path.basename(String(c.file || "inline")).replace(/\.[^.]+$/, "")) || "inline-" + Date.now(),
        title: path.basename(String(c.file || "inline")), kind: "poc", category: "other",
        language: "text", source: "kb", content: c.text,
      }];
    }

    for (const poc of list) {
      /* 必须用与 store.savePoc 完全一致的净化规则算 key：
         store 落库时会把 code 里的非法字符换成 '-'、剥掉开头的 .-/，而 existing 集合
         读的正是净化后的 code。这里拿原始 code 比对，带空格/斜杠的 nuclei 模板
         永远判不到"已存在"，重复导入还会覆盖同名目录。 */
      const key = normalizePocCode(poc.code, poc.title, poc.cve);
      if (key && existing.has(key)) { skipped += 1; continue; }
      if (dryRun) { imported += 1; if (samples.length < 5) samples.push(poc.code || poc.title); existing.add(key); continue; }
      try {
        store.savePoc({ ...poc, code: key });
        imported += 1;
        if (samples.length < 5) samples.push(poc.code || poc.title);
        if (key) existing.add(key);
      } catch (e) {
      errors.push(`${poc.code || poc.title}: ${/** @type {{message?: unknown}} */ (e).message}`);
      }
    }
  }

  return { ok: true, imported, skipped, total: imported + skipped, scanned: candidates.length, samples, errors: errors.slice(0, 10), errorCount: errors.length, truncated, dryRun };
}
