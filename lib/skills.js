import fs from "node:fs";
import { promises as fsp } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { findDshHome, atomicWriteFile } from "./core.js";
import { extractTgzFile, extractZipBuffer, listZipFile } from "./zip-extract.js";

export { findDshHome };

/** @typedef {{head: string, body: string}} SkillFrontmatter */
/** @typedef {{ok: true, name: string, description: string, whenToUse: string, modelInvocable: boolean, userInvocable: boolean, body: string, head: string}} ParsedSkill */
/** @typedef {{ok: false, error: string}} InvalidSkill */
/** @typedef {ParsedSkill|InvalidSkill} SkillParseResult */
/** @typedef {{present: false, value?: undefined, invalid?: undefined}|{present: true, value: boolean, invalid?: undefined}|{present: true, value?: undefined, invalid: true}} ParsedYamlBoolean */
/** @typedef {{id: string, kind: 'bundle'|'flat', path: string, content: string, description: string, whenToUse: string, modelInvocable: boolean, userInvocable: boolean, valid: boolean, error: string|null, size: number, backup?: string|null, dirName?: string}} SkillRecord */
/** @typedef {{path?: string, name?: string, content?: string, encoding?: string}} ImportedSkillFile */
/** @typedef {{id: string, fp: string, kind: 'bundle'|'flat', dirName: string}} SkillCandidate */

/** 与官方 @deepseek-ai/dsh-skill 一致：kebab-case。 */
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SKILL_BYTES = 256 * 1024;
const MAX_ARCHIVE_BYTES = 12 * 1024 * 1024;
const MAX_IMPORT_FILES = 200;
const MAX_DESCRIPTION = 500;
const SKIP_COPY_NAMES = new Set([".", "..", ".system", ".git", "node_modules", "__MACOSX", ".DS_Store"]);
const MAX_UNPACKED_BYTES = 50 * 1024 * 1024;

/* r7fix7：Windows 保留设备名（con/nul/aux/...）在 Windows 上无法作为目录名。 */
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
/** @param {unknown} id */
export function validSkillName(id) {
  return typeof id === "string" && SKILL_NAME_RE.test(id) && !WIN_RESERVED_RE.test(id);
}

/** @param {string} dshHome */
export function skillsDir(dshHome) {
  return path.join(dshHome, "skills");
}

/** @param {string} dshHome */
export function skillBackupDir(dshHome) {
  return path.join(dshHome, "purge-ultra-backups", "skills");
}

/** @param {string} dshHome @param {string} id */
export function skillBundleDir(dshHome, id) {
  return path.join(skillsDir(dshHome), id);
}

/** @param {string} dshHome @param {string} id */
export function skillBundleFile(dshHome, id) {
  return path.join(skillBundleDir(dshHome, id), "SKILL.md");
}

/** @param {string} dshHome @param {string} id */
export function skillFlatFile(dshHome, id) {
  return path.join(skillsDir(dshHome), `${id}.md`);
}

/** 对外只报 $DSH_HOME/...，不暴露本机盘符或安装目录。 */
/** @param {string} dshHome @param {string} absPath */
export function displayUnderHome(dshHome, absPath) {
  if (!absPath) return "";
  const home = path.resolve(dshHome);
  const abs = path.resolve(absPath);
  if (abs === home) return "$DSH_HOME";
  const rel = path.relative(home, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "$DSH_HOME";
  return `$DSH_HOME/${rel.split(/[/\\]/).join("/")}`;
}

/** @param {string} dshHome @param {unknown} item */
export function toPublicSkill(dshHome, item) {
  if (!item || typeof item !== "object") return item;
  const next = /** @type {Record<string, unknown>} */ ({ ...item });
  if (typeof next.path === "string") next.path = displayUnderHome(dshHome, next.path);
  if (typeof next.backup === "string") next.backup = displayUnderHome(dshHome, next.backup);
  return next;
}

/** @param {string} root @param {string} target */
function assertInside(root, target) {
  const a = path.resolve(root);
  const b = path.resolve(target);
  const prefix = a.endsWith(path.sep) ? a : a + path.sep;
  if (b !== a && !b.startsWith(prefix)) {
    throw new Error("skill path escaped official skills directory");
  }
}

/** 源与 $DSH_HOME/skills 重叠时先删后拷会把自己删空（#54）。 */
/** @param {string} a @param {string} b */
function pathsOverlap(a, b) {
  // 必须 realpath — 只 resolve 不解 symlink,软链到 skills 下的路径 resolve 后不匹配,
  // 删除时顺着 symlink 把 skills 删穿。realpath 对不存在路径会 throw,fallback 到 resolve。
  /** @param {string} p */
  const toReal = (p) => {
    const abs = path.resolve(String(p || ""));
    if (!abs) return "";
    try { return fs.realpathSync.native ? fs.realpathSync.native(abs) : fs.realpathSync(abs); }
    catch { return abs; }
  };
  const left = toReal(a);
  const right = toReal(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const leftPrefix = left.endsWith(path.sep) ? left : left + path.sep;
  const rightPrefix = right.endsWith(path.sep) ? right : right + path.sep;
  return left.startsWith(rightPrefix) || right.startsWith(leftPrefix);
}

/** @param {string} dshHome @param {string} srcPath */
function assertImportSourceOutsideSkills(dshHome, srcPath) {
  const root = skillsDir(dshHome);
  if (!pathsOverlap(srcPath, root)) return;
  throw new Error("不能从 $DSH_HOME/skills 自身（或其子目录）导入，请换一个源目录");
}

/** @param {unknown} value */
function yamlScalar(value) {
  const text = String(value ?? "").trim();
  if (!text) return '""';
  /* 裸写 true / null / 纯数字会被 YAML 解析成布尔、null、整数，
     宿主拿到非字符串字段会直接忽略整个技能（读出来 name 不是 string）。 */
  const plain = /^[A-Za-z0-9._+/-]+$/.test(text);
  const reserved = /^(?:true|false|null|yes|no|on|off|nan|inf)$/i.test(text);
  const numeric = /^[-+]?(?:\d|\.\d)/.test(text);
  if (plain && !reserved && !numeric) return text;
  return JSON.stringify(text);
}

/** @param {string} raw @returns {SkillFrontmatter|null} */
export function splitFrontmatter(raw) {
  const text = String(raw || "").replace(/^\uFEFF/, "");
  if (!text.startsWith("---")) return null;
  const afterOpen = text.slice(3);
  if (!/^\r?\n/.test(afterOpen)) return null;
  const rest = afterOpen.replace(/^\r?\n/, "");
  const close = rest.match(/\r?\n---(?:\r?\n|$)/);
  if (!close || close.index == null) return null;
  return {
    head: rest.slice(0, close.index),
    body: rest.slice(close.index + close[0].length),
  };
}

/**
 * YAML 块标量解析：覆盖 `|`, `>`, `|-`, `|+`, `>-`, `>+`, `|2` 等 chomp/indent 指示。
 * 只扫 frontmatter，返回**压成单行**的字符串（换行→空格），因为上游面板按单行描述渲染。
 * 不支持 anchor / alias / tag / 多行 flow —— SKILL.md 不该出现。
 */
/** @param {string} s */
function escapeYamlKey(s) {
  // frontmatter key 走到 RegExp 构造前必须 escape:当前调用点都是硬编码字面量,
  // 但万一未来有数据驱动场景,点 / 美元符 / 括号在正则里是元字符,会错配或 ReDoS。
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** @param {string} head @param {string} key */
function blockScalarValue(head, key) {
  const lines = String(head || "").split(/\r?\n/);
  const headerRe = new RegExp(`^(\\s*)${escapeYamlKey(key)}:\\s*([|>])([+-]?)(\\d*)\\s*(?:#.*)?$`);
  let headerIdx = -1;
  let keyIndent = 0;
  let style = "|";
  let chomp = "";
  let indentHint = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(headerRe);
    if (!m) continue;
    headerIdx = i;
    keyIndent = m[1].length;
    style = m[2];
    chomp = m[3] || "";
    indentHint = m[4] ? parseInt(m[4], 10) : 0;
    break;
  }
  if (headerIdx < 0) return "";
  const body = [];
  let blockIndent = indentHint > 0 ? keyIndent + indentHint : 0;
  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "") { body.push(""); continue; }
    const indent = /** @type {RegExpMatchArray} */ (line.match(/^(\s*)/))[1].length;
    if (indent <= keyIndent) break;
    if (!blockIndent) blockIndent = indent;
    if (indent < blockIndent) break;
    body.push(line.slice(blockIndent));
  }
  while (body.length && body[body.length - 1] === "") body.pop();
  let text;
  if (style === "|") {
    text = body.join("\n");
  } else {
    text = "";
    for (let i = 0; i < body.length; i += 1) {
      const cur = body[i];
      if (i === 0) { text += cur; continue; }
      if (cur === "") { text += "\n"; continue; }
      if (body[i - 1] === "") { text += cur; continue; }
      text += " " + cur;
    }
  }
  if (chomp === "+") text += "\n";
  else if (chomp !== "-" && text.length > 0) text += "\n";
  return text.replace(/\s+/g, " ").trim();
}

/** @param {string} head @param {string} key */
function yamlLineField(head, key) {
  const re = new RegExp(`^${escapeYamlKey(key)}:\\s*(.*)$`, "m");
  const match = String(head || "").match(re);
  if (!match) return "";
  let value = match[1].trim();
  if (!value) return "";
  // 块标量：`|`, `>`, 加 chomp (`-`/`+`) 或 indent 指示（`|2`）—— 调用 blockScalarValue 解析正文。
  if (/^[|>][+-]?\d*\s*(?:#.*)?$/.test(value)) return blockScalarValue(head, key);
  if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
    try {
      return value.startsWith("\"") ? JSON.parse(value) : value.slice(1, -1);
    } catch {
      return value.slice(1, -1);
    }
  }
  const comment = value.indexOf(" #");
  if (comment >= 0) value = value.slice(0, comment).trim();
  return value;
}

/** @param {string} head @param {string} key @returns {ParsedYamlBoolean} */
function yamlBoolField(head, key) {
  const re = new RegExp(`^${key}:\\s*(.*)$`, "m");
  const match = String(head || "").match(re);
  if (!match) return { present: false };
  let value = match[1].trim();
  if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1).trim();
  }
  const comment = value.indexOf(" #");
  if (comment >= 0) value = value.slice(0, comment).trim();
  const norm = value.toLowerCase();
  if (["true", "yes", "on", "1"].includes(norm)) return { present: true, value: true };
  if (["false", "no", "off", "0"].includes(norm)) return { present: true, value: false };
  return { present: true, invalid: true };
}

/** @param {string} raw @returns {SkillParseResult} */
export function parseSkillDocument(raw) {
  const parts = splitFrontmatter(raw);
  if (!parts) return { ok: false, error: "缺少 YAML frontmatter（须以 --- 包围）" };
  const name = yamlLineField(parts.head, "name");
  const description = yamlLineField(parts.head, "description");
  if (!validSkillName(name)) return { ok: false, error: "frontmatter.name 必须是 kebab-case，例如 code-review" };
  if (!description) return { ok: false, error: "frontmatter.description 必填（单行）" };
  const disableModel = yamlBoolField(parts.head, "disable-model-invocation");
  const userInvocable = yamlBoolField(parts.head, "user-invocable");
  if (disableModel.invalid) return { ok: false, error: "disable-model-invocation 必须是布尔值（true/false）" };
  if (userInvocable.invalid) return { ok: false, error: "user-invocable 必须是布尔值（true/false）" };
  return {
    ok: true,
    name,
    description,
    whenToUse: yamlLineField(parts.head, "whenToUse"),
    modelInvocable: disableModel.value !== true,
    userInvocable: userInvocable.value !== false,
    body: parts.body,
    head: parts.head,
  };
}

/** @param {string} id @param {string} description @param {string} [body] */
export function renderSkillDocument(id, description, body = "") {
  if (!validSkillName(id)) throw new Error("invalid skill name");
  const desc = String(description || "").trim() || id;
  const text = String(body || "").replace(/^\uFEFF/, "");
  const parts = splitFrontmatter(text);
  const inner = parts ? parts.body : text;
  return `---\nname: ${id}\ndescription: ${yamlScalar(desc.slice(0, MAX_DESCRIPTION))}\n---\n\n${inner.replace(/^\r?\n/, "")}`;
}

/** @param {string} head @param {string} key @param {string} value */
function upsertYamlLine(head, key, value) {
  const line = `${key}: ${yamlScalar(value)}`;
  const src = String(head || "");
  /* 块标量（description: | 或 >）的值写在后面的缩进行里。
     只替换首行会把正文留在原地，拼出非法 YAML：
        description: 单行值
          |原本正文          ← 缩进行悬空
     真解析器会报 "All mapping items must start at the same column"。
     所以先连正文一起吃掉，再写单行值。 */
  /* 行尾要同时容忍 \r：CRLF 文件里 . 不匹配 \r，只写 \n 会只吃掉第一行正文，剩下的缩进行留在原地拼出非法 YAML。 */
  const blockSrc = "^" + key + ":\\s*[|>][-+0-9]*\\s*\\r?$\\r?\\n(?:[ \\t]+[^\\n]*\\r?\\n?)*";
  const blockRe = new RegExp(blockSrc, "m");
  /* M3（第 3 轮审查）：替换串必须用函数形态。直接传字符串时，description 里的 `$&`、`$1`
     会被 String.replace 当成替换模式展开，把原文片段串进描述里。 */
  if (blockRe.test(src)) return src.replace(blockRe, () => line + "\n");
  /* 普通标量的折行续行（`description: line one` + 缩进续行）也属于这个键：
     只替换首行会把续行留成悬空缩进，写出非法 YAML（真解析器报 bad indentation）。 */
  const plainCont = new RegExp("^" + key + ":\\s*[^\\n]*(?:\\r?\\n(?:[ \\t]+[^\\n]*))*", "m");
  if (plainCont.test(src)) return src.replace(plainCont, () => line);
  const re = new RegExp("^" + key + ":\\s*.*$", "m");
  if (re.test(src)) return src.replace(re, () => line);
  return line + "\n" + src.replace(/^\r?\n/, "");
}

/** 保留官方 whenToUse / invocation / metadata，只改 name 与 description。 */
/** @param {string} id @param {string} description @param {string} [raw] */
export function mergeSkillDocument(id, description, raw = "") {
  const parsed = parseSkillDocument(raw);
  const desc = String(description || "").trim() || (parsed.ok ? parsed.description : "") || id;
  if (!parsed.ok) return renderSkillDocument(id, desc, raw);
  const head = upsertYamlLine(upsertYamlLine(parsed.head, "name", id), "description", desc.slice(0, MAX_DESCRIPTION));
  return `---\n${head.replace(/^\r?\n/, "").replace(/\r?\n$/, "")}\n---\n\n${parsed.body.replace(/^\r?\n/, "")}`;
}

/** @param {number} bytes */
export function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
}

/** @param {string} fp */
async function pathExists(fp) {
  try {
    await fsp.access(fp);
    return true;
  } catch {
    return false;
  }
}

/** @param {string} id @param {string} fp @param {'bundle'|'flat'} kind @returns {Promise<SkillRecord>} */
async function skillFromFile(id, fp, kind) {
  const content = await fsp.readFile(fp, "utf8");
  const parsed = parseSkillDocument(content);
  return {
    id,
    kind,
    path: fp,
    content,
    description: parsed.ok ? parsed.description : "",
    whenToUse: parsed.ok ? parsed.whenToUse : "",
    modelInvocable: parsed.ok ? parsed.modelInvocable : false,
    userInvocable: parsed.ok ? parsed.userInvocable : false,
    valid: parsed.ok,
    error: parsed.ok ? null : parsed.error,
    size: Buffer.byteLength(content, "utf8"),
  };
}

/** @param {string} dshHome @param {string} id */
export async function readSkill(dshHome, id) {
  if (!validSkillName(id)) throw new Error(`invalid skill name: ${id}`);
  const bundle = skillBundleFile(dshHome, id);
  if (await pathExists(bundle)) return skillFromFile(id, bundle, "bundle");
  const flat = skillFlatFile(dshHome, id);
  if (await pathExists(flat)) return skillFromFile(id, flat, "flat");
  const dir = skillsDir(dshHome);
  /** @type {import('node:fs').Dirent[]} */
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === ".system") continue;
    const fp = path.join(dir, entry.name, "SKILL.md");
    if (!(await pathExists(fp))) continue;
    const parsed = parseSkillDocument(await fsp.readFile(fp, "utf8"));
    if (parsed.ok && parsed.name === id) return skillFromFile(id, fp, "bundle");
  }
  return null;
}

/** @param {string} dshHome @returns {Promise<SkillRecord[]>} */
export async function listSkills(dshHome) {
  const dir = skillsDir(dshHome);
  /** @type {SkillRecord[]} */
  const out = [];
  /** @type {import('node:fs').Dirent[]} */
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  /* 同一 id 可能有多个副本（目录名≠frontmatter name 的历史遗留、同名 flat 文件）。
     按字母序先到先得会让 `skills/legacy-dir` 压过 `skills/<id>`，面板显示旧内容、
     删了规范目录后旧副本又冒出来。两遍：先收集全部候选，再优先选规范目录。 */
  /** @type {Map<string, SkillCandidate[]>} */
  const byId = new Map();
  const order = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === ".system") continue;
    let fp = "";
    let kind = "";
    let id = "";
    if (entry.isDirectory()) {
      fp = path.join(dir, entry.name, "SKILL.md");
      if (!(await pathExists(fp))) continue;
      kind = "bundle";
      const parsed = parseSkillDocument(await fsp.readFile(fp, "utf8"));
      id = parsed.ok ? parsed.name : (validSkillName(entry.name) ? entry.name : "");
    } else {
      if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name === "SKILL.md") continue;
      fp = path.join(dir, entry.name);
      kind = "flat";
      const fallback = entry.name.slice(0, -3);
      const parsed = parseSkillDocument(await fsp.readFile(fp, "utf8"));
      id = parsed.ok ? parsed.name : (validSkillName(fallback) ? fallback : "");
    }
    if (!id) continue;
    /** @type {SkillCandidate} */
    const rec = { id, fp, kind: /** @type {'bundle'|'flat'} */ (kind), dirName: entry.isDirectory() ? entry.name : "" };
    if (!byId.has(id)) { byId.set(id, []); order.push(id); }
    /** @type {SkillCandidate[]} */ (byId.get(id)).push(rec);
  }
  for (const id of order) {
    const list = /** @type {SkillCandidate[]} */ (byId.get(id));
    const canonical = list.find((r) => r.kind === "bundle" && r.dirName === id)
      || list.find((r) => r.kind === "bundle")
      || list[0];
    out.push(await skillFromFile(id, canonical.fp, canonical.kind));
  }
  return out;
}

/** @param {string} src @param {string} dest */
async function copyDir(src, dest) {
  await fsp.mkdir(dest, { recursive: true });
  for (const entry of await fsp.readdir(src, { withFileTypes: true })) {
    if (SKIP_COPY_NAMES.has(entry.name) || entry.name.startsWith("._")) continue;
    if (entry.isSymbolicLink()) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    assertInside(dest, to);
    if (entry.isDirectory()) await copyDir(from, to);
    else if (entry.isFile()) await fsp.copyFile(from, to);
  }
}

/** @param {string} dshHome @param {string} id @returns {Promise<string|null>} */
async function backupExisting(dshHome, id) {
  const existing = await readSkill(dshHome, id).catch(() => null);
  const root = skillsDir(dshHome);
  const bundleDir = existing?.kind === "bundle" ? path.dirname(existing.path) : skillBundleDir(dshHome, id);
  const flat = existing?.kind === "flat" ? existing.path : skillFlatFile(dshHome, id);
  const hasBundle = await pathExists(bundleDir);
  const hasFlat = await pathExists(flat);
  if (!hasBundle && !hasFlat) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const uniq = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const dest = path.join(skillBackupDir(dshHome), `${id}_${stamp}_${uniq}`);
  assertInside(path.join(dshHome, "purge-ultra-backups"), dest);
  await fsp.mkdir(dest, { recursive: true });
  if (hasBundle) {
    assertInside(root, bundleDir);
    await copyDir(bundleDir, path.join(dest, id));
  }
  if (hasFlat) {
    assertInside(root, flat);
    await fsp.copyFile(flat, path.join(dest, `${id}.md`));
  }
  return dest;
}

/** @param {string} dshHome @param {string} id */
async function removeOfficialSkill(dshHome, id) {
  const existing = await readSkill(dshHome, id).catch(() => null);
  const root = skillsDir(dshHome);
  const bundleDir = existing?.kind === "bundle" ? path.dirname(existing.path) : skillBundleDir(dshHome, id);
  const flat = existing?.kind === "flat" ? existing.path : skillFlatFile(dshHome, id);
  if (await pathExists(bundleDir)) {
    assertInside(root, bundleDir);
    await fsp.rm(bundleDir, { recursive: true, force: true });
  }
  if (await pathExists(flat)) {
    assertInside(root, flat);
    await fsp.rm(flat, { force: true });
  }
  const canonical = skillBundleDir(dshHome, id);
  if (canonical !== bundleDir && await pathExists(canonical)) {
    assertInside(root, canonical);
    await fsp.rm(canonical, { recursive: true, force: true });
  }
}

/** @param {string} dshHome @param {string} id @param {string} content @param {string} description @returns {Promise<{id: string, path: string, description: string, backup: string|null, size: number, content: string}>} */
export async function saveSkill(dshHome, id, content, description) {
  if (!validSkillName(id)) throw new Error(`invalid skill name: ${id}`);
  const parsed = parseSkillDocument(content);
  const desc = String(description || "").trim() || (parsed.ok ? parsed.description : "");
  const document = mergeSkillDocument(id, desc, String(content || ""));
  if (Buffer.byteLength(document, "utf8") > MAX_SKILL_BYTES) {
    throw new Error("skill too large (max 256KB)");
  }
  const check = parseSkillDocument(document);
  if (!check.ok) throw new Error(check.error);
  const root = skillsDir(dshHome);
  const dest = skillBundleFile(dshHome, id);
  assertInside(root, dest);
  const backup = await backupExisting(dshHome, id);
  try {
    /* 只清掉旧的扁平 md，**不能** removeOfficialSkill 整个 rm -rf bundle 目录：
       带 scripts/ references/ assets/ 的 bundle 技能，用户在面板里编辑一次正文，
       那些附属文件就全没了，恢复备份也只恢复文档。 */
    const flat = skillFlatFile(dshHome, id);
    if (await pathExists(flat)) {
      assertInside(root, flat);
      await fsp.rm(flat, { force: true });
    }
    await fsp.mkdir(skillBundleDir(dshHome, id), { recursive: true });
    await atomicWriteFile(dest, document);
  } catch (err) {
    try { await restoreSkillFromBackup(dshHome, id, backup); }
    catch (restoreErr) {
      console.warn(
        "[dsh-kernel] saveSkill restore failed:",
        restoreErr && (/** @type {{message?: unknown}} */ (restoreErr)).message ? (/** @type {{message?: unknown}} */ (restoreErr)).message : restoreErr,
      );
    }
    throw err;
  }
  return {
    id,
    path: dest,
    description: check.description,
    backup,
    size: Buffer.byteLength(document, "utf8"),
    content: document,
  };
}

/** @param {string} dshHome @param {string} id */
export async function deleteSkill(dshHome, id) {
  if (!validSkillName(id)) throw new Error(`invalid skill name: ${id}`);
  const existing = await readSkill(dshHome, id);
  if (!existing) throw new Error(`skill not found: ${id}`);
  const backup = await backupExisting(dshHome, id);
  await removeOfficialSkill(dshHome, id);
  /* 目录名≠frontmatter name 的历史副本不会随规范目录一起删：删完 list 还在。
     扫一遍 skillsDir，把 frontmatter name === id 的目录/文件一并清掉。 */
  const root = skillsDir(dshHome);
  try {
    for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
      if (entry.name === ".system") continue;
      const fp = entry.isDirectory() ? path.join(root, entry.name, "SKILL.md") : path.join(root, entry.name);
      if (!entry.isDirectory() && (!entry.name.endsWith(".md") || entry.name === "SKILL.md")) continue;
      if (!(await pathExists(fp))) continue;
      let parsed = null;
      try { parsed = parseSkillDocument(await fsp.readFile(fp, "utf8")); } catch { parsed = null; }
      if (!parsed || !parsed.ok || parsed.name !== id) continue;
      if (entry.isDirectory()) await fsp.rm(path.join(root, entry.name), { recursive: true, force: true });
      else await fsp.unlink(fp);
    }
  } catch { /* 清不掉就让下次再试，不影响主删除 */ }
  return { id, backup, path: existing.path };
}

/** @param {string} name */
function kebabFromLabel(name) {
  const base = String(name || "")
    .replace(/\.(zip|tgz|tar\.gz|tar|skill)$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return validSkillName(base) ? base : "";
}

/** @param {string} name */
function isUnsafeArchiveEntry(name) {
  const rel = String(name || "").replace(/\\/g, "/").replace(/^\.?\//, "").replace(/\/+$/, "");
  if (!rel) return false;
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return true;
  return rel.split("/").some((part) => part === ".." || part === "");
}

/** @param {string} text */
function splitLines(text) {
  return String(text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/** @param {string} archivePath @returns {string[]|null} */
function listArchiveEntries(archivePath) {
  const result = spawnSync("tar", ["-tf", archivePath], {
    windowsHide: true,
    encoding: "utf8",
    timeout: 15000,
  });
  if (result.status === 0) return splitLines(result.stdout);
  if (/\.zip$/i.test(archivePath)) {
    const unzip = spawnSync("unzip", ["-Z1", archivePath], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 15000,
    });
    if (unzip.status === 0) return splitLines(unzip.stdout);
    try {
      return listZipFile(archivePath);
    } catch {
      return null;
    }
  }
  return null;
}

/** 解析一行 tar `-tvf` 输出。GNU tar 把 owner/group 合成一列，bsdtar/BSD tar 会拆成两列；
 *  大小前面的元数据列数不能写死，否则 macOS runner 上软链行会整行丢失、安全闸门被绕过。 */
/** @param {string} line @returns {{type: string, size: number, name: string}|null} */
export function parseTarDetailLine(line) {
  const text = String(line || "").trim();
  const m = /^([-dlhcbps])\S{9}(?:\s+\S+){1,3}\s+(\d+)\s+(.+)$/.exec(text);
  if (!m) return null;
  const rest = m[3]
    .replace(/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+/, '')          // GNU tar 默认
    .replace(/^\S{3}\s+\d+\s+(?:\d{2}:\d{2}|\d{4})\s+/, '');       // BSD tar
  return { type: m[1], size: Number(m[2]) || 0, name: rest };
}

/** tar 的详细列表：拿到条目类型与大小。
 *  `-tf` 只给名字，拿不到"这是不是软链"，也拿不到解压后总大小——tar 路径因此绕过了限流（R-09）。 */
/** @param {string} archivePath @returns {Array<{type: string, size: number, name: string}>|null} */
function listTarDetail(archivePath) {
  const result = spawnSync("tar", ["-tvf", archivePath], {
    windowsHide: true,
    encoding: "utf8",
    timeout: 15000,
  });
  if (result.status !== 0) return null;
  const rows = [];
  for (const line of splitLines(result.stdout)) {
    const row = parseTarDetailLine(line);
    if (row) rows.push(row);
  }
  return rows;
}

/** @param {string} archivePath @param {string} dest */
function extractArchive(archivePath, dest) {
  /* tar：解压前先看条目类型与总大小。软链/硬链一律拒绝（能顺着写到目录外），
     总解压量超过上限也直接拒——以前只在解压完 walkFiles 时才累计。 */
  if (!/\.zip$/i.test(archivePath)) {
    const detail = listTarDetail(archivePath);
    if (detail && detail.length) {
      const link = detail.find((row) => row.type === 'l' || row.type === 'h');
      if (link) throw new Error(`压缩包包含符号链接/硬链接条目（${link.name.slice(0, 60)}），已拒绝`);
      if (detail.length > MAX_IMPORT_FILES) throw new Error("压缩包里文件太多");
      const total = detail.reduce((n, row) => n + row.size, 0);
      if (total > MAX_UNPACKED_BYTES) {
        throw new Error(`压缩包解压后约 ${Math.ceil(total / 1024 / 1024)}MB，超过上限 ${Math.floor(MAX_UNPACKED_BYTES / 1024 / 1024)}MB`);
      }
    }
  }
  const entries = listArchiveEntries(archivePath);
  if (entries && entries.some(isUnsafeArchiveEntry)) {
    throw new Error("压缩包路径不合法");
  }
  if (entries && entries.length > MAX_IMPORT_FILES) {
    throw new Error("压缩包里文件太多");
  }
  /* 按内容魔数分派，扩展名只作佐证：importArchive 先按魔数走了 zip 分支，
     这里再按扩展名分派会口径分裂——内容 tar.gz 但命名为 *.zip 的包会走到
     extractZipBuffer 抛"不是 zip"；反之 .tar 名的 zip 却又正常。 */
  let isZipMagic = false;
  try {
    const fd = fs.openSync(archivePath, "r");
    try {
      const head = Buffer.alloc(4);
      const n = fs.readSync(fd, head, 0, 4, 0);
      isZipMagic = n >= 2 && head[0] === 0x50 && head[1] === 0x4b;
    } finally {
      fs.closeSync(fd);
    }
  } catch { /* 读不了按扩展名兜底 */ }
  if (isZipMagic || /\.zip$/i.test(archivePath)) {
    if (!isZipMagic) throw new Error("文件按扩展名是 zip，但内容不是 zip");
    // 纯 Node 安全解压：路径校验 + 总量上限，不依赖外部工具（外部 unzip 会落符号链接）。
    try {
      extractZipBuffer(fs.readFileSync(archivePath), dest, { maxBytes: MAX_UNPACKED_BYTES });
      return;
    } catch (error) {
      throw new Error(String(error && (/** @type {{message?: unknown}} */ (error)).message ? (/** @type {{message?: unknown}} */ (error)).message : error));
    }
  }
  // tar.gz：同样走纯 Node 解析器，软链/硬链/越界路径直接拒绝。
  try {
    extractTgzFile(archivePath, dest, { maxBytes: MAX_UNPACKED_BYTES });
    return;
  } catch (error) {
    throw new Error(String(error && (/** @type {{message?: unknown}} */ (error)).message ? (/** @type {{message?: unknown}} */ (error)).message : error));
  }
}

/** @param {string} root @param {(file: string) => Promise<void>} onFile @param {number} [depth] */
async function walkFiles(root, onFile, depth = 0) {
  if (depth > 6) return;
  let entries = [];
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === "." || entry.name === ".." || entry.name === ".system" || entry.name === "__MACOSX" || entry.name === ".DS_Store") continue;
    if (entry.name.startsWith("._")) continue;
    const full = path.join(root, entry.name);
    assertInside(root, full);
    if (entry.isDirectory()) await walkFiles(full, onFile, depth + 1);
    else if (entry.isFile()) await onFile(full);
  }
}

/** @param {string} root @returns {Promise<{dirs: string[], flats: string[]}>} */
export async function findSkillRoots(root) {
  /** @type {string[]} */
  const dirs = [];
  /** @type {string[]} */
  const flats = [];
  /** @param {string} dir @param {number} depth */
  async function visit(dir, depth) {
    if (depth > 4) return;
    /** @type {import('node:fs').Dirent[]} */
    let entries = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((entry) => entry.isFile() && entry.name === "SKILL.md")) {
      dirs.push(dir);
      return;
    }
    for (const entry of entries) {
      if (entry.name === "." || entry.name === "..") continue;
      if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== "SKILL.md") {
        const raw = await fsp.readFile(path.join(dir, entry.name), "utf8");
        if (parseSkillDocument(raw).ok) flats.push(path.join(dir, entry.name));
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "." || entry.name === ".." || entry.name === ".system" || entry.name === "__MACOSX") continue;
      const next = path.join(dir, entry.name);
      assertInside(root, next);
      await visit(next, depth + 1);
    }
  }
  await visit(root, 0);
  return { dirs, flats };
}

/** @param {string} dshHome @param {string} id @param {string|null} backup */
async function restoreSkillFromBackup(dshHome, id, backup) {
  if (!backup) return;
  const root = skillsDir(dshHome);
  const bundleSrc = path.join(backup, id);
  const flatSrc = path.join(backup, `${id}.md`);
  try {
    if (await pathExists(bundleSrc)) {
      const dest = skillBundleDir(dshHome, id);
      assertInside(root, dest);
      await fsp.rm(dest, { recursive: true, force: true }).catch(() => {});
      await copyDir(bundleSrc, dest);
    }
    if (await pathExists(flatSrc)) {
      const dest = skillFlatFile(dshHome, id);
      assertInside(root, dest);
      await fsp.copyFile(flatSrc, dest);
    }
  } catch {
    // 回滚失败时保留 backup 路径给调用方。
  }
}

/** @param {string} dshHome @param {string} srcDir @param {string} fallbackId @returns {Promise<Pick<SkillRecord, 'id'|'path'|'backup'|'description'>>} */
async function installBundleDir(dshHome, srcDir, fallbackId) {
  assertImportSourceOutsideSkills(dshHome, srcDir);
  const mdPath = path.join(srcDir, "SKILL.md");
  const raw = await fsp.readFile(mdPath, "utf8");
  const parsed = parseSkillDocument(raw);
  const id = parsed.ok ? parsed.name : kebabFromLabel(fallbackId || path.basename(srcDir));
  if (!validSkillName(id)) throw new Error("压缩包/文件夹里没有合法的 Skill 名称");
  const dest = skillBundleDir(dshHome, id);
  assertInside(skillsDir(dshHome), dest);
  if (pathsOverlap(srcDir, dest)) {
    throw new Error("不能从目标技能目录自身导入，请换一个源目录");
  }
  const backup = await backupExisting(dshHome, id);
  /* 第 4 轮 P2：removeOfficialSkill 以前在 try 外，删除阶段失败/后续 copy 失败时回滚不完整、
     备份路径也不返回。把删除纳入事务，失败统一回滚并把 backup 挂到错误上。 */
  try {
    await removeOfficialSkill(dshHome, id);
    await copyDir(srcDir, dest);
    const destMd = path.join(dest, "SKILL.md");
    if (!(await pathExists(destMd))) throw new Error("导入后缺少 SKILL.md");
    if (parsed.ok && parsed.name !== id) {
      await fsp.writeFile(destMd, mergeSkillDocument(id, parsed.description, raw), "utf8");
    } else if (!parsed.ok && !String(raw).replace(/^\uFEFF/, "").startsWith("---")) {
      await fsp.writeFile(destMd, renderSkillDocument(id, id, raw), "utf8");
    }
    return { id, path: destMd, backup, description: parsed.ok ? parsed.description : id };
  } catch (err) {
    await fsp.rm(dest, { recursive: true, force: true }).catch(() => {});
    try {
      await restoreSkillFromBackup(dshHome, id, backup);
    } catch (restoreErr) {
      console.warn("[dsh-kernel] install restore failed:", restoreErr && (/** @type {{message?: unknown}} */ (restoreErr)).message, "backup:", backup);
    }
    (/** @type {{backup?: string|null}} */ (err)).backup = backup;
    throw err;
  }
}

/** @param {string} dshHome @param {string} srcFile @param {string} fallbackId */
async function installFlatFile(dshHome, srcFile, fallbackId) {
  assertImportSourceOutsideSkills(dshHome, srcFile);
  const raw = await fsp.readFile(srcFile, "utf8");
  const parsed = parseSkillDocument(raw);
  const id = parsed.ok ? parsed.name : kebabFromLabel(fallbackId || path.basename(srcFile, ".md"));
  if (!parsed.ok) throw new Error(parsed.error);
  return saveSkill(dshHome, id, raw, parsed.description);
}

/** @param {string} dshHome @param {string} root @param {string} fallbackId @returns {Promise<Array<Pick<SkillRecord, 'id'|'path'|'backup'|'description'>>>} */
async function installFoundSkills(dshHome, root, fallbackId) {
  assertImportSourceOutsideSkills(dshHome, root);
  const found = await findSkillRoots(root);
  const imported = [];
  for (const dir of found.dirs) {
    imported.push(await installBundleDir(dshHome, dir, fallbackId || path.basename(dir)));
  }
  if (!imported.length) {
    for (const file of found.flats) {
      imported.push(await installFlatFile(dshHome, file, fallbackId));
    }
  }
  if (!imported.length) throw new Error("未找到 SKILL.md 或合法的 Skill 文件");
  return imported;
}

/** @param {string} dshHome @param {Buffer|string|Uint8Array} buffer @param {string} [filename] */
export async function importArchive(dshHome, buffer, filename = "skill.zip") {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (!bytes.length) throw new Error("压缩包是空的");
  if (bytes.length > MAX_ARCHIVE_BYTES) throw new Error("压缩包太大（最大 12MB）");
  /* 解压前先看中央目录：12MB 的压缩包解压后可以写出几十 GB，等写完再判就晚了。
     这里提前拒绝，也不依赖外部 tar 的路径/软链行为。 */
  try {
    const { zipStats } = await import("./zip-extract.js");
    const stats = zipStats(bytes);
    if (stats.uncompressed > MAX_UNPACKED_BYTES) {
      throw new Error(`压缩包解压后约 ${Math.ceil(stats.uncompressed / 1024 / 1024)}MB，超过上限 ${Math.floor(MAX_UNPACKED_BYTES / 1024 / 1024)}MB`);
    }
  } catch (e) {
    if (/超过上限/.test(String(e && (/** @type {{message?: unknown}} */ (e)).message))) throw e;
    /* 不是 zip 或读不到目录就交给后面的解压逻辑报错 */
  }
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), "dshp-skill-"));
  const archive = path.join(temp, path.basename(filename) || "skill.zip");
  const unpacked = path.join(temp, "unpacked");
  try {
    await fsp.mkdir(unpacked, { recursive: true });
    await fsp.writeFile(archive, bytes);
    /* zip 走 Node 解压器（带 maxBytes 限流）；tar 之类仍交给外部工具。
       外部 tar 的路径/软链行为和版本相关，安全闸门统一放在 Node 这条路上。 */
    if (bytes.length > 3 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
      extractZipBuffer(bytes, unpacked, { maxBytes: MAX_UNPACKED_BYTES });
    } else {
      extractArchive(archive, unpacked);
    }
    let total = 0;
    await walkFiles(unpacked, async (fp) => {
      /* 压缩包里的软链不跟随：跟出去就能把任意目录当技能内容搬进来。 */
      try {
        const lst = await fsp.lstat(fp);
        if (lst.isSymbolicLink()) return;
      } catch { return; }
      // 非 ENOENT 的 fs 错误要 rethrow,否则磁盘损坏 / EACCES / EMFILE 都被吞,
      // size 累计漏算,导入看似成功但产物坏。ENOENT 可能是枚举后被外部删了,安全跳过。
      let st;
      try { st = await fsp.stat(fp); }
      catch (err) {
        if (err && (/** @type {{code?: unknown}} */ (err)).code === "ENOENT") return;
        throw err;
      }
      total += st.size;
      if (total > MAX_UNPACKED_BYTES) {
        throw new Error(`压缩包解压后超过 ${Math.floor(MAX_UNPACKED_BYTES / 1024 / 1024)}MB`);
      }
    });
    const imported = await installFoundSkills(dshHome, unpacked, kebabFromLabel(filename));
    return { imported: imported.map((item) => toPublicSkill(dshHome, item)) };
  } finally {
    await fsp.rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}

/** @param {string} dshHome @param {ImportedSkillFile[]} files @param {string} [fallbackId] */
export async function importFileTree(dshHome, files, fallbackId = "") {
  if (!Array.isArray(files) || !files.length) throw new Error("文件夹是空的");
  if (files.length > MAX_IMPORT_FILES) throw new Error("文件夹里文件太多");
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), "dshp-skill-"));
  try {
    let total = 0;
    for (const file of files) {
      const rel = String(file?.path || file?.name || "").replace(/\\/g, "/").replace(/^\/+/, "");
      if (!rel || rel.includes("..") || path.isAbsolute(rel) || isUnsafeArchiveEntry(rel)) {
        throw new Error("文件夹路径不合法");
      }
      const dest = path.join(temp, rel);
      assertInside(temp, dest);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      const text = typeof file.content === "string" ? file.content : "";
      const raw = file.encoding === "base64" ? Buffer.from(text, "base64") : Buffer.from(text, "utf8");
      total += raw.length;
      if (raw.length > MAX_ARCHIVE_BYTES || total > MAX_ARCHIVE_BYTES) throw new Error("文件太大");
      await fsp.writeFile(dest, raw);
    }
    const imported = await installFoundSkills(dshHome, temp, fallbackId);
    return { imported: imported.map((item) => toPublicSkill(dshHome, item)) };
  } finally {
    await fsp.rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}

/** @param {string} dshHome @param {string} sourcePath */
export async function importFromPath(dshHome, sourcePath) {
  const src = path.resolve(String(sourcePath || ""));
  const stat = await fsp.stat(src);
  if (stat.isDirectory()) {
    const imported = await installFoundSkills(dshHome, src, kebabFromLabel(path.basename(src)));
    return { imported: imported.map((item) => toPublicSkill(dshHome, item)) };
  }
  if (stat.isFile()) {
    const name = path.basename(src);
    if (/\.(zip|tgz|tar\.gz|tar|skill)$/i.test(name)) {
      return importArchive(dshHome, await fsp.readFile(src), name);
    }
    return { imported: [toPublicSkill(dshHome, await installFlatFile(dshHome, src, kebabFromLabel(name)))] };
  }
  throw new Error("只能导入压缩包或文件夹");
}

/** @param {string} dshHome */
export async function skillsStatus(dshHome) {
  const listed = await listSkills(dshHome);
  return {
    skills_dir: "$DSH_HOME/skills",
    skills: listed.map((item) => ({
      id: item.id,
      description: item.description,
      kind: item.kind,
      valid: item.valid,
      error: item.error,
      size: item.size,
      /* 调用方式要带给状态页：以前只带 id/desc/valid，renderSkillsStatus 读的
         userInvocable/modelInvocable 永远是 undefined，全部显示成"不可 /名称 · 模型不可调"。 */
      userInvocable: item.userInvocable,
      modelInvocable: item.modelInvocable,
      whenToUse: item.whenToUse || "",
      path: displayUnderHome(dshHome, item.path),
    })),
  };
}
