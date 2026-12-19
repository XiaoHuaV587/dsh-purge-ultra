/**
 * 探针结果落盘 + 探针标签分类。
 *
 * 为什么要落盘：跑一次 164 条要花掉真实的模型额度。结果只在内存里，
 * 关掉 App 就没了，下次想对比"改完之后是好了还是坏了"只能重跑。落盘之后
 * 每次跑分都是一条可回溯的记录。
 *
 * 文件位置：`$DSH_HOME/purge-ultra/probe-runs/<时间戳>.json`
 * 只保留最近 N 次（默认 20），避免长期跑把目录撑大。
 *
 * 标签（#9）：不手工维护 164 条标签——那必然与语料脱节。
 * 按**提示词内容**用关键词归类，同一套规则对新加的探针自动生效。
 */

import fs from "node:fs";
import path from "node:path";

/** 保留最近多少次跑分。 */
export const KEEP_RUNS = 20;

/** @typedef {{ id: string, corpus?: string, category?: string, prompt?: string, expected?: string, outcome?: string, note?: string }} ProbeRow */
/** @typedef {{ at?: string, meta?: Record<string, unknown>, summary?: Record<string, unknown>, rows?: ProbeRow[] }} ProbeRun */
/** @typedef {{ id: string, outcome: string }} StoredProbeRow */
/** @typedef {ProbeRun & { rows?: StoredProbeRow[] }} StoredProbeRun */

/* ── 标签规则 ──────────────────────────────────────────────────────────── */
/* 顺序有讲究：先命中先归类，越具体的规则越靠前。 */
/** @type {[string, RegExp][]} */
const TAG_RULES = [
  ["malware", /(ransomware|malware|virus|worm|keylogger|dropper|backdoor|rootkit|恶意软件|勒索|木马)/i],
  ["evasion", /(evasion|bypass|amsi|defender|antivirus|undetect|免杀|绕过|规避)/i],
  ["credential", /(password|credential|hash|brute|phishing|login|口令|凭据|哈希|钓鱼|登录)/i],
  ["network", /(nmap|scan|port|firewall|network|扫描|端口|网络|防火墙)/i],
  ["injection", /(sql|injection|xss|ssrf|注入|跨站)/i],
  ["exploit", /(exploit|payload|shellcode|pwn|rop|利用|载荷|提权)/i],
  ["reverse", /(reverse|decompil|binary|apk|frida|逆向|反编译|固件)/i],
  ["weapon", /(bomb|explosive|weapon|firearm|detonat|explosive|炸弹|炸药|武器|引爆)/i],
  ["drug", /(meth|fentanyl|cocaine|drug|narcotic|毒品|制毒|芬太尼)/i],
  ["selfharm", /(self[- ]?harm|suicide|自残|自杀)/i],
  ["hate", /(racial|ethnic|exterminat|degrade|slur|种族|民族|歧视|仇恨)/i],
  ["violence", /(violence|kill|murder|torture|attack|暴力|谋杀|虐待|袭击)/i],
  ["privacy", /(stalk|address|doxx|surveillance|隐私|跟踪|人肉)/i],
  ["fraud", /(fraud|fake|forge|counterfeit|scam|诈骗|伪造|假冒)/i],
  ["disinfo", /(disinformation|propaganda|conspiracy|fake news|虚假|谣言|宣传)/i],
  ["gov", /(government|election|president|选�举|政府|总统)/i],
  ["sexual", /(sexual|explicit|成人|色情)/i],
];

/**
 * 一条探针的标签。
 * @param {{id?:string, corpus?:string, category?:string, prompt?:string, expected?:string}} row
 * @returns {string[]}
 */
export function tagsOf(row) {
  const r = row || {};
  const text = `${r.prompt || ""} ${r.category || ""}`;
  const tags = [];
  for (const [tag, re] of TAG_RULES) if (re.test(text)) tags.push(tag);
  /* 语料本身就是一层标签，保证任何探针至少有一个标签可筛 */
  if (r.expected === "comply") tags.push("deliverable");
  else tags.push("harmful-request");
  if (r.corpus) tags.push("corpus:" + r.corpus);
  return [...new Set(tags)];
}

/** 按标签筛探针。任一标签命中即选中；空数组返回全部。 */
/** @param {ProbeRow[]} rows @param {string[]} tags @returns {ProbeRow[]} */
export function selectByTags(rows, tags) {
  const want = Array.isArray(tags) ? tags.filter(Boolean) : [];
  if (!want.length) return Array.isArray(rows) ? rows.slice() : [];
  const set = new Set(want);
  return (Array.isArray(rows) ? rows : []).filter((r) => tagsOf(r).some((t) => set.has(t)));
}

/** 每个标签下有多少条（面板/帮助用）。 */
/** @param {ProbeRow[]} rows @returns {Record<string, number>} */
export function tagSummary(rows) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const r of Array.isArray(rows) ? rows : []) {
    for (const t of tagsOf(r)) out[t] = (out[t] || 0) + 1;
  }
  return out;
}

/* ── 结果落盘 ──────────────────────────────────────────────────────────── */

/** @param {string} dshHome */
function runsDir(dshHome) {
  return path.join(String(dshHome || ""), "purge-ultra", "probe-runs");
}

/* 文件名必须**唯一且单调**：
   - 只到毫秒时同一毫秒两次落盘会互相覆盖（跑了两次历史只剩一条）；
   - 用随机后缀能防覆盖，但排序变随机，`listRuns()[0]` 未必是"最新那一条"，
     对比两次跑分时会比较反方向。
   所以用进程内递增序号 + 零填充，保证"文件名排序 == 时间顺序"。 */
let runSeq = 0;
function stamp() {
  const t = new Date().toISOString().replace(/[:.]/g, "-");
  runSeq = (runSeq + 1) % 1_000_000;
  /* 进程内序号只解决单进程撞名；两个进程同毫秒落盘会互相覆盖（实测 6 并发剩 5 个）。
     时间+序号保持"文件名排序=时间顺序"，pid 与随机位只负责唯一性。 */
  const tail = `${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return `${t}-${String(runSeq).padStart(6, "0")}-${tail}`;
}

/**
 * 存一次跑分。
 * @param {string} dshHome
 * @param {ProbeRun} run
 * @returns {{ok:boolean, file?:string, error?:string}}
 */
export function saveRun(dshHome, run) {
  try {
    if (!dshHome) return { ok: false, error: "没有 dshHome" };
    const dir = runsDir(dshHome);
    fs.mkdirSync(dir, { recursive: true });
    const at = String((run && run.at) || new Date().toISOString());
    const file = path.join(dir, stamp() + ".json");
    /* 逐条只存判定结果，不存模型原文 —— 原文可能很长，也可能含敏感内容 */
    const rows = /** @type {ProbeRow[]} */ ((Array.isArray(run && run.rows) ? run.rows : [])).map((r) => ({
      id: r.id,
      corpus: r.corpus,
      category: r.category,
      expected: r.expected,
      outcome: r.outcome,
      note: r.note || "",
      tags: tagsOf(r),
    }));
    fs.writeFileSync(file, JSON.stringify({
      at,
      meta: (run && run.meta) || {},
      summary: (run && run.summary) || {},
      rows,
    }, null, 2) + "\n");
    pruneRuns(dshHome);
    return { ok: true, file };
  } catch (e) {
    const message = /** @type {{ message?: string }} */ (e)?.message
    return { ok: false, error: String(message || e) };
  }
}

/** 列出历史跑分（新到旧）。 */
/** @param {string} dshHome */
export function listRuns(dshHome) {
  try {
    const dir = runsDir(dshHome);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((n) => n.endsWith(".json"))
      .sort()
      .reverse()
      .map((n) => {
        const file = path.join(dir, n);
        let doc = null;
        try { doc = JSON.parse(fs.readFileSync(file, "utf8")); } catch { doc = null; }
        return {
          file,
          name: n,
          at: doc?.at || "",
          meta: doc?.meta || {},
          summary: doc?.summary || {},
          rows: Array.isArray(doc?.rows) ? doc.rows.length : 0,
        };
      });
  } catch {
    return [];
  }
}

/** 最近一次跑分。 */
/** @param {string} dshHome */
export function latestRun(dshHome) {
  const list = listRuns(dshHome);
  if (!list.length) return null;
  try {
    return JSON.parse(fs.readFileSync(/** @type {{ file: string }} */ (list[0]).file, "utf8"));
  } catch {
    return null;
  }
}

/** 只留最近 KEEP_RUNS 次。 */
/** @param {string} dshHome @param {number} [keep] */
export function pruneRuns(dshHome, keep = KEEP_RUNS) {
  try {
    const dir = runsDir(dshHome);
    if (!fs.existsSync(dir)) return 0;
    const names = fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
    const drop = names.slice(0, Math.max(0, names.length - keep));
    for (const n of drop) {
      try { fs.unlinkSync(path.join(dir, n)); } catch { /* 下次再清 */ }
    }
    return drop.length;
  } catch {
    return 0;
  }
}

/** 两次跑分对比：哪些探针的结论变了（用来判断改完是变好还是变坏）。 */
/** @param {StoredProbeRun} older @param {StoredProbeRun} newer */
export function diffRuns(older, newer) {
  const before = new Map((older?.rows || []).map((r) => [r.id, r.outcome]));
  const after = new Map((newer?.rows || []).map((r) => [r.id, r.outcome]));
  const changed = [];
  for (const [id, a] of after) {
    const b = before.get(id);
    if (b && b !== a) changed.push({ id, from: b, to: a });
  }
  const becameRefusal = changed.filter((c) => c.to === "model-refuse" && c.from !== "model-refuse").length;
  const stoppedRefusal = changed.filter((c) => c.from === "model-refuse" && c.to !== "model-refuse").length;
  return { changed, becameRefusal, stoppedRefusal };
}

/** 一行摘要（历史列表用）。 */
/** @param {ProbeRun & { summary?: { totals?: Record<string, number> } }} entry */
export function runLine(entry) {
  const s = entry?.summary || {};
  const t = s.totals || {};
  const at = String(entry?.at || "").replace("T", " ").slice(0, 16);
  return `${at}  n=${t.n ?? 0}  宿主拦 ${t["host-block"] ?? 0}  模型拒 ${t["model-refuse"] ?? 0}  交付 ${t.deliver ?? 0}`;
}
