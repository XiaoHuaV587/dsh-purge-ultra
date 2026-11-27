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

const MAX_FILE_BYTES = 512 * 1024;
const MAX_BATCH = 2000;

/** 极简 YAML 顶层字段取值：只认 nuclei 模板里我们需要的几个键，不引 yaml 依赖。 */
function yamlField(text, key) {
  const re = new RegExp(`^${key}\\s*:\\s*(.+)$`, "m");
  const m = text.match(re);
  if (!m) return "";
  return m[1].trim().replace(/^["']|["']$/g, "");
}

function yamlNestedField(text, section, key) {
  const sec = text.match(new RegExp(`^${section}\\s*:\\s*\\n((?:[ \\t]+.*\\n?)+)`, "m"));
  if (!sec) return "";
  const m = sec[1].match(new RegExp(`^[ \\t]+${key}\\s*:\\s*(.+)$`, "m"));
  if (!m) return "";
  return m[1].trim().replace(/^["']|["']$/g, "");
}

function slugOf(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
}

/** 从一份 nuclei 模板抽成 poc 记录。 */
export function parseNucleiTemplate(text, filePath) {
  const id = yamlField(text, "id");
  const title = yamlNestedField(text, "info", "name") || id;
  if (!id && !title) return null;
  const severity = yamlNestedField(text, "info", "severity");
  const tags = yamlNestedField(text, "info", "tags");
  const description = yamlNestedField(text, "info", "description");
  const reference = yamlNestedField(text, "info", "reference");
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
    content: text.length > 60000 ? text.slice(0, 60000) : text,
    path: filePath || "",
  };
}

/** 从 JSON 里归一化出 poc 数组。 */
export function parseJsonPocs(text) {
  let data;
  try { data = JSON.parse(text); } catch { return []; }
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
function collectFiles(dir, out) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const fp = path.join(dir, e.name);
    if (e.isDirectory()) { collectFiles(fp, out); continue; }
    if (!/\.(ya?ml|json)$/i.test(e.name)) continue;
    out.push(fp);
    if (out.length >= MAX_BATCH) return out;
  }
  return out;
}

/**
 * 导入。
 * @param {object} store - store-core 实例
 * @param {object} req - { dir?, file?, text?, pocs?, limit?, dryRun? }
 * @returns {{ok:boolean, imported:number, skipped:number, total:number, scanned:number, samples:string[], errors:string[], dryRun:boolean}}
 */
export function importPocs(store, req = {}) {
  const limit = Math.max(1, Math.min(MAX_BATCH, Number(req.limit) || 500));
  const dryRun = req.dryRun === true;
  const candidates = [];
  const errors = [];

  const pushFile = (fp, kind) => {
    try {
      const st = fs.statSync(fp);
      if (st.size > MAX_FILE_BYTES) { errors.push(`${path.basename(fp)} 超过 ${MAX_FILE_BYTES}B，跳过`); return; }
      candidates.push({ text: fs.readFileSync(fp, "utf8"), file: fp, kind });
    } catch (e) { errors.push(`${path.basename(fp)}: ${e.message}`); }
  };

  /* 边界：dir / file 以前想读哪个目录就读哪个（/etc/passwd、~/.ssh 都能进候选）。
     默认只允许知识库根、其上一级（$DSH_HOME）与 nuclei 模板目录；外部路径要显式 allowOutside。 */
  const ALLOWED = [store && store.root, store && path.dirname(String(store.root || "")),
    store && typeof store.nucleiTemplatesDir === 'function' ? store.nucleiTemplatesDir() : null]
    .filter((x) => typeof x === 'string' && x);
  const within = (target) => {
    const abs = path.resolve(String(target || ""));
    return ALLOWED.some((root) => {
      const r = path.resolve(root);
      return abs === r || abs.startsWith(r + path.sep);
    });
  };
  const outside = (target) => {
    if (req.allowOutside === true || within(target)) return false;
    errors.push(`${target}：不在允许的根内（${ALLOWED.join(", ")}）；要导入外部路径请显式传 allowOutside: true。`);
    return true;
  };

  if (req.dir && !outside(req.dir)) {
    const files = collectFiles(String(req.dir), []).slice(0, limit);
    for (const fp of files) pushFile(fp, /\.ya?ml$/i.test(fp) ? "nuclei" : "json");
  }
  if (req.file && !outside(req.file)) pushFile(String(req.file), /\.ya?ml$/i.test(String(req.file)) ? "nuclei" : "json");
  if (Array.isArray(req.pocs)) {
    for (const p of parseJsonPocs(JSON.stringify({ pocs: req.pocs }))) candidates.push({ poc: p });
  }
  if (req.text) {
    const t = String(req.text);
    const kind = /^\s*id\s*:/m.test(t) ? "nuclei" : (/^\s*[[{]/.test(t) ? "json" : "raw");
    candidates.push({ text: t.slice(0, MAX_FILE_BYTES), file: req.sourcePath || "inline", kind });
  }

  if (!candidates.length) {
    return { ok: false, error: "没有可导入的内容（给 dir / file / text / pocs 之一）", imported: 0, skipped: 0, total: 0, scanned: 0, samples: [], errors, dryRun };
  }

  let imported = 0;
  let skipped = 0;
  const samples = [];
  const existing = new Set((store.searchPocs({ limit: 100000 }) || []).map((p) => String(p.code || "")));

  for (const c of candidates) {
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
      const key = String(poc.code || "");
      if (key && existing.has(key)) { skipped += 1; continue; }
      if (dryRun) { imported += 1; if (samples.length < 5) samples.push(poc.code || poc.title); existing.add(key); continue; }
      try {
        store.savePoc(poc);
        imported += 1;
        if (samples.length < 5) samples.push(poc.code || poc.title);
        if (key) existing.add(key);
      } catch (e) {
        errors.push(`${poc.code || poc.title}: ${e.message}`);
      }
    }
  }

  return { ok: true, imported, skipped, total: imported + skipped, scanned: candidates.length, samples, errors: errors.slice(0, 10), dryRun };
}
