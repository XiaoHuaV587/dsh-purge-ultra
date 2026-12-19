import fs, { promises as fsp } from "node:fs";
import path from "node:path";
import { readPayload, payloadState } from "./payload-cipher.js";
import { createHash } from "node:crypto";
import {
  findDshHome,
  stateDir,
  defaultOverrideText,
  hangOperatorPrompt,
  hungOperatorPrompt,
  normalizeOverride,
  peekCommittedOverride,
  readPromptInjectFileSync,
  hashOverride,
  defaultOverrideHash,
  atomicWriteFile,
  atomicCopyFile,
} from "./core.js";

/** @typedef {"AGENTS.md" | "CLAUDE.md"} RuleTarget */
/** @typedef {{id: string, name: string, target: RuleTarget, size: number}} RuleListItem */
/** @typedef {{path: string, name: string, dir: string, scope: string, size: number, mtime: number, preview: string}} CwdInstruction */

const RULE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_RULE_BYTES = 256 * 1024;
const MAX_NAME_LENGTH = 64;
export const RULE_TARGETS = ["AGENTS.md", "CLAUDE.md"];
const BACKUP_SUFFIX = ".purge-ultra-rule.bak";

// CWD 规则:扫 cwd → projectRoot 范围内的工作区指令文件,给 UI 展示并允许勾选参与注入。
// 命中与 @deepseek-ai/dsh-agent-instructions 的默认候选保持一致。
const CWD_CANDIDATE_FILES = ["AGENTS.md", "CLAUDE.md", "AGENTS.local.md", "CLAUDE.local.md"];
const PROJECT_ROOT_MARKERS = [".git", ".hg", ".svn"];
export const WORKSPACE_POLICIES = ["fallback", "strict", "always"];
const DEFAULT_WORKSPACE_POLICY = "always";
const MAX_CWD_WALK_DEPTH = 32;
const MAX_LOCAL_INJECT_BYTES = 512 * 1024;

export { findDshHome };

/** @param {string} dshHome */
function purgeStateDir(dshHome) {
  return stateDir(dshHome);
}

/** @param {string} dshHome */
function cwdSelectionsPath(dshHome) {
  return path.join(purgeStateDir(dshHome), "cwd-selections.json");
}

/** @param {string} dshHome */
function workspacePolicyPath(dshHome) {
  return path.join(purgeStateDir(dshHome), "workspace-policy.json");
}

/** @param {string} dshHome */
function lastCwdPath(dshHome) {
  return path.join(purgeStateDir(dshHome), "last-cwd.txt");
}

/** @param {string} dshHome */
export function rulesDir(dshHome) {
  return path.join(dshHome, "rules");
}

/** @param {string} dshHome */
export function stateFile(dshHome) {
  return path.join(rulesDir(dshHome), "state.json");
}

/** @param {string} dshHome @param {string} id */
export function rulePath(dshHome, id) {
  return path.join(rulesDir(dshHome), id + ".md");
}

/** @param {string} dshHome @param {string} id */
export function ruleMetaPath(dshHome, id) {
  return path.join(rulesDir(dshHome), id + ".json");
}

/* r7fix7：Windows 保留设备名与结尾点会让文件写不进去/写错位置。 */
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
/** @param {unknown} id @returns {boolean} */
export function validRuleId(id) {
  if (typeof id !== "string" || !RULE_ID_RE.test(id)) return false;
  if (WIN_RESERVED_RE.test(id)) return false;
  return !/\.$/.test(id);
}

/** @param {unknown} target @returns {target is RuleTarget} */
export function validTarget(target) {
  return typeof target === "string" && RULE_TARGETS.includes(target);
}

/** @param {number} bytes @returns {string} */
export function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
}

/** @param {string} dshHome @param {string} target */
export function targetPath(dshHome, target) {
  if (!validTarget(target)) throw new Error(`invalid target: ${target}`);
  return path.join(dshHome, target);
}

/** @param {string} id @param {{name?: unknown, target?: unknown} | null | undefined} meta @returns {{name: string, target: RuleTarget}} */
export function normalizeMeta(id, meta) {
  const name =
    typeof meta?.name === "string" && meta.name.trim()
      ? meta.name.trim().slice(0, MAX_NAME_LENGTH)
      : id;
  const target = validTarget(meta?.target) ? /** @type {RuleTarget} */ (meta?.target) : "AGENTS.md";
  return { name, target };
}

/** @param {string} dshHome @param {string} id */
export async function readRuleMeta(dshHome, id) {
  try {
    const parsed = JSON.parse(await fsp.readFile(ruleMetaPath(dshHome, id), "utf8"));
    return normalizeMeta(id, parsed);
  } catch {
    return normalizeMeta(id, null);
  }
}

/** @param {string} dshHome @param {string} id @param {{name?: unknown, target?: unknown} | null | undefined} meta */
export async function writeRuleMeta(dshHome, id, meta) {
  if (!validRuleId(id)) throw new Error(`invalid rule id: ${id}`);
  await fsp.mkdir(rulesDir(dshHome), { recursive: true });
  await atomicWriteFile(ruleMetaPath(dshHome, id), JSON.stringify(normalizeMeta(id, meta), null, 2));
}

/** @param {string} dshHome @param {string} id */
function readRuleContentSync(dshHome, id) {
  try {
    return fs.readFileSync(rulePath(dshHome, id), "utf8");
  } catch {
    return null;
  }
}

/** @param {string} dshHome */
async function collectRuleContents(dshHome) {
  const listed = await listRules(dshHome);
  const contents = new Set();
  for (const r of listed) {
    const c = readRuleContentSync(dshHome, r.id);
    if (c !== null) contents.add(c);
  }
  return contents;
}

/** @param {string} dshHome */
export async function listRules(dshHome) {
  const dir = rulesDir(dshHome);
  /** @type {RuleListItem[]} */
  const out = [];
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith(".md")) continue;
      const id = e.name.slice(0, -3);
      if (!validRuleId(id)) continue;
      let size = 0;
      try {
        size = (await fsp.stat(path.join(dir, e.name))).size;
      } catch {
      }
      const meta = await readRuleMeta(dshHome, id);
      out.push({ id, name: meta.name, target: meta.target, size });
    }
  } catch {
    // rules 目录不存在时按空列表返回
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

/** @param {string} dshHome @param {string} id */
export async function readRule(dshHome, id) {
  if (!validRuleId(id)) throw new Error(`invalid rule id: ${id}`);
  try {
    return await fsp.readFile(rulePath(dshHome, id), "utf8");
  } catch {
    return null;
  }
}

/** @param {string} dshHome @param {string} id @param {string} content @param {{name?: unknown, target?: unknown} | null | undefined} meta */
export async function saveRule(dshHome, id, content, meta) {
  if (!validRuleId(id)) throw new Error(`invalid rule id: ${id}`);
  if (Buffer.byteLength(content, "utf8") > MAX_RULE_BYTES) {
    throw new Error("rule too large (max 256KB)");
  }
  await fsp.mkdir(rulesDir(dshHome), { recursive: true });

  const rulePathStr = rulePath(dshHome, id);
  const metaPathStr = ruleMetaPath(dshHome, id);
  let prevRule = null;
  let prevMeta = null;
  try { prevRule = await fsp.readFile(rulePathStr, "utf8"); } catch { /* 新 rule */ }
  try { prevMeta = await fsp.readFile(metaPathStr, "utf8"); } catch { /* 新 rule */ }
  /* 只改正文、没传 target 的调用（API 允许省略）以前会被 normalizeMeta 打回 AGENTS.md，
     下次 activate 就写到错误的文件。沿用旧 meta 的 target/name。 */
  let prevMetaObj = null;
  try { prevMetaObj = prevMeta ? JSON.parse(prevMeta) : null; } catch { prevMetaObj = null; }
  const metaIn = { ...(meta || {}) };
  if (!validTarget(metaIn.target) && prevMetaObj && validTarget(prevMetaObj.target)) metaIn.target = prevMetaObj.target;
  if ((typeof metaIn.name !== "string" || !metaIn.name.trim()) && prevMetaObj && typeof prevMetaObj.name === "string") metaIn.name = prevMetaObj.name;

  let wroteRule = false;
  let wroteMeta = false;
  try {
    await atomicWriteFile(rulePathStr, content);
    wroteRule = true;
    await writeRuleMeta(dshHome, id, metaIn);
    wroteMeta = true;
    if ((await readActive(dshHome)) === id) {
      await activateRule(dshHome, id);
    }
  } catch (e) {
    if (wroteRule) {
      try {
        if (prevRule === null) {
          await fsp.unlink(rulePathStr).catch(() => {});
        } else {
          await atomicWriteFile(rulePathStr, prevRule);
        }
      } catch { /* 回滚失败,原错继续抛 */ }
    }
    if (wroteMeta && prevMeta !== null) {
      try { await atomicWriteFile(metaPathStr, prevMeta); } catch { /* ignore */ }
    } else if (wroteMeta && prevMeta === null) {
      try { await fsp.unlink(metaPathStr).catch(() => {}); } catch { /* ignore */ }
    }
    throw e;
  }
}

/** @param {string} dshHome @param {string} id */
export async function deleteRule(dshHome, id) {
  if (!validRuleId(id)) throw new Error(`invalid rule id: ${id}`);
  /* 先记下正文与它自己的 target：删完文件再读就没了，收尾时要用。
     target 必须取这条规则自己的 meta —— 以前遍历两个目标，会把另一条仍在生效的规则
     的备份也还原掉（N-01）。 */
  const content = readRuleContentSync(dshHome, id);
  const ownMeta = await readRuleMeta(dshHome, id).catch(() => null);
  try {
    await fsp.unlink(rulePath(dshHome, id));
  } catch (e) {
    if (/** @type {{code?: string}} */ (e).code !== "ENOENT") throw e;
  }
  try {
    await fsp.unlink(ruleMetaPath(dshHome, id));
  } catch (e) {
    if (/** @type {{code?: string}} */ (e).code !== "ENOENT") throw e;
  }
  if ((await readActive(dshHome)) === id) {
    try {
      await fsp.unlink(stateFile(dshHome));
    } catch {
    }
    /* 删掉的如果是当前激活项，它写过的目标文件里还留着正文，宿主会继续当全局指令读。
       以前只清 ownMeta.target：规则切换过 target 后，旧目标里的正文无人认领、永久残留。
       现在扫全部目标，但只在"当前内容仍等于这条规则的正文"时才动（用户手改过就跳过）。 */
    const ownTarget = ownMeta && RULE_TARGETS.includes(/** @type {string} */ (ownMeta.target)) ? ownMeta.target : null;
    const candidates = RULE_TARGETS.slice();
    if (ownTarget && !candidates.includes(ownTarget)) candidates.push(ownTarget);
    for (const target of candidates) {
      const fp = targetPath(dshHome, target);
      const bak = `${fp}${BACKUP_SUFFIX}`;
      try {
        if (!fs.existsSync(fp)) continue;
        const now = await fsp.readFile(fp, "utf8");
        /* 只有"目标文件里仍是这条规则的正文"才动它。用户手动改过就跳过，
           否则过期备份会把用户的编辑盖掉（R-02B）。 */
        const stillOurs = content ? now.trim() === String(content).trim() : false;
        if (!stillOurs) continue;
        if (fs.existsSync(bak)) {
          let bakSize = 0;
          try { bakSize = (await fsp.stat(bak)).size; } catch { bakSize = 0; }
          if (bakSize > 0) {
            await atomicCopyFile(bak, fp);
            await fsp.unlink(bak);
            continue;
          }
        }
        await fsp.unlink(fp);
      } catch { /* 目标文件动不了就让用户手动处理，不阻断删除 */ }
    }
  }
}

/** @param {string} dshHome */
export async function readActive(dshHome) {
  const st = await readActiveState(dshHome);
  return st.active;
}

/** @param {unknown} text */
function ruleHashOf(text) {
  return createHash("sha256").update(String(text || "")).digest("hex");
}

/** state.json 里除了 active，还记上次写进目标文件的内存指纹。 */
/** @param {string} dshHome */
export async function readActiveState(dshHome) {
  try {
    const parsed = JSON.parse(await fsp.readFile(stateFile(dshHome), "utf8"));
    return {
      active: typeof parsed?.active === "string" && validRuleId(parsed.active) ? parsed.active : null,
      targetHash: typeof parsed?.targetHash === "string" ? parsed.targetHash : "",
    };
  } catch {
    return { active: null, targetHash: "" };
  }
}

/** @param {string} dshHome @param {string} id @param {unknown} targetText */
export async function setActive(dshHome, id, targetText) {
  if (!validRuleId(id)) throw new Error(`invalid rule id: ${id}`);
  await fsp.mkdir(rulesDir(dshHome), { recursive: true });
  /** @type {{active: string, targetHash?: string}} */
  const body = { active: id };
  if (typeof targetText === "string") body.targetHash = ruleHashOf(targetText);
  /* 第 6 轮 B17：这里原来是裸 writeFile，写一半崩掉就是坏 JSON ——
     下次启动 readActiveState 直接 JSON.parse 失败、退回"无激活"，
     UI 显示没规则、盘上却写着半截。统一走 core 的 tmp+rename。 */
  await atomicWriteFile(stateFile(dshHome), JSON.stringify(body, null, 2));
}

/**
 * 本进程框内提交 > $DSH_HOME/prompt-inject.md > 加密槽。
 * 规则集只改 agents 目标文件，不参与 system 注入链（#74 磁盘与 UI/注入一致）。
 */
/** @param {string} dshHome */
export function resolveInjectText(dshHome) {
  const home = path.normalize(String(dshHome || findDshHome() || ""));
  const pinned = peekCommittedOverride(home);
  if (typeof pinned === "string" && normalizeOverride(pinned)) {
    return { text: normalizeOverride(pinned), source: "prompt", ruleId: null };
  }
  /* 加密槽优先：prompt-inject.enc 存在就用它，明文 .md 只作退回。
     有密文却解不开时**不回退明文**——否则加密等于没做，必须让人看见错误。 */
  let encText = "";
  let encBroken = false;
  try {
    const st = payloadState({ home, mdPath: path.join(home, "prompt-inject.md") });
    if (st.hasEnc) {
      const r = readPayload({ home, mdPath: path.join(home, "prompt-inject.md") });
      if (r.ok) encText = normalizeOverride(r.text);
      /* 有密文却解不开：绝不能退回明文 .md —— 那等于加密没做，
         而且用户以为受保护、实际在明跑。这里显式失败，让上层看见。 */
      else encBroken = true;
    }
  } catch { /* 加密模块整体不可用就当没有加密槽 */ }
  if (encText) return { text: encText, source: "prompt-enc", ruleId: null };
  if (encBroken) return { text: "", source: "prompt-enc-broken", ruleId: null };

  const diskNorm = normalizeOverride(readPromptInjectFileSync(home));
  if (diskNorm) {
    const source = hashOverride(diskNorm) === defaultOverrideHash() ? "default" : "prompt";
    return { text: diskNorm, source, ruleId: null };
  }
  const bundled = normalizeOverride(defaultOverrideText());
  if (bundled) return { text: bundled, source: "default", ruleId: null };
  return { text: "", source: "none", ruleId: null };
}

/** 组装前挂上操作者正文（prompt-inject.md / 框内提交 / 加密槽）。 */
/** @param {string} dshHome */
export function ensureOperatorBody(dshHome) {
  const resolved = resolveInjectText(dshHome);
  if (resolved.text) hangOperatorPrompt(resolved.text);
  return resolved.text || normalizeOverride(hungOperatorPrompt()) || "";
}

/** target 文件本身不存在才算"无需备份"；其它读失败必须向上抛（第 2 轮审计 M6）。 */
/** @param {unknown} e @returns {boolean} */
export function isMissingTargetError(e) {
  const code = e && /** @type {{code?: unknown}} */ (e).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** @param {string} dshHome @param {string} id */
export async function activateRule(dshHome, id) {
  const content = await readRule(dshHome, id);
  if (content === null) throw new Error(`rule not found: ${id}`);
  const meta = await readRuleMeta(dshHome, id);
  const target = targetPath(dshHome, meta.target);
  const backup = `${target}${BACKUP_SUFFIX}`;
  try {
    const existing = await fsp.readFile(target, "utf8");
    const ruleContents = await collectRuleContents(dshHome);
    /* 「编辑当前已激活的规则」必现拒绝：saveRule 先把规则文件换成新正文，
       硬盘上的旧正文已经不属于任何规则，于是 target 里的旧正文被当成用户手写内容。
       用激活时记下的指纹认回"这段是我们自己写的"。 */
    const st = await readActiveState(dshHome);
    const writtenByUs = Boolean(st.targetHash) && ruleHashOf(existing) === st.targetHash;
    if (!ruleContents.has(existing) && !writtenByUs && existing.trim()) {
      /* 目标里有"不是任何规则"的内容 —— 可能是用户手写/手改的。
         已有备份说明它是更早的现场，这时**不能覆盖**，否则用户编辑没有任何副本（R-02B）。
         宁可拒绝，让用户自己决定。 */
      if (fs.existsSync(backup)) {
        throw new Error(`目标文件里有不是规则的内容，且已有旧备份，拒绝覆盖：${target}`);
      }
      await atomicCopyFile(target, backup);
    }
  } catch (e) {
    if (e && typeof /** @type {{message?: unknown}} */ (e).message === "string" && /** @type {{message: string}} */ (e).message.includes("拒绝覆盖")) throw e;
    /* 只有 target 本身不存在（ENOENT / ENOTDIR）才能当成"无需备份"继续。
       以前这里吞掉所有异常：readFile 因 EACCES/EBUSY/EIO 失败也被当成"文件没有内容"，
       于是跳过备份直接覆盖——用户手写的内容就这样没了（第 2 轮审计 M6）。 */
    if (!isMissingTargetError(e)) throw e;
  }
  await atomicWriteFile(target, content);
  await setActive(dshHome, id, content);
  return meta;
}

/** @param {string} dshHome */
export async function ensureInitialState(dshHome) {
  const listed = await listRules(dshHome);
  let active = await readActive(dshHome);
  if (active !== null && !listed.some((r) => r.id === active)) {
    try {
      await fsp.unlink(stateFile(dshHome));
    } catch {
    }
    active = null;
  }
  return { active };
}

/** @param {string} dshHome @param {{strip?: unknown}} [options] */
export async function resetToOriginal(dshHome, options = {}) {
  const active = await readActive(dshHome);
  const removed = [];
  const skipped = [];
  const restored = [];
  /* strip:true 是卸载路径用的——插件要被删掉，宿主里不能继续留着规则正文。
     用户手改过的内容不整份删，只把"我们写进去的那段"摘掉，剩下的保留。 */
  const strip = options.strip === true;
  /* 第 6 轮 B1：正文以前只从 active 规则取。active 换成另一条目标时，
     残留目标的正文没人认领（needText 为空）→ 永远 skipped，我们的正文留在宿主里。
     现在按 target 收集所有规则的正文，逐个试"这段是不是我们写的"。 */
  const contentsByTarget = new Map();
  try {
    const listed = await listRules(dshHome);
    for (const r of listed) {
      const c = readRuleContentSync(dshHome, r.id);
      if (c === null || !String(c).trim()) continue;
      const key = String(r.target || "");
      if (!contentsByTarget.has(key)) contentsByTarget.set(key, []);
      contentsByTarget.get(key).push(String(c).trim());
    }
  } catch { /* 列不出来就退回只认 active 的旧行为 */ }

  for (const target of RULE_TARGETS) {
    const fp = targetPath(dshHome, target);
    const bak = `${fp}${BACKUP_SUFFIX}`;
    if (!fs.existsSync(bak)) continue;
    try {
      let bakSize = 0;
      try { bakSize = (await fsp.stat(bak)).size; } catch { bakSize = 0; }
      /* 空备份不是"原文"，盖回去等于清空——卸载路径宁可不还原 */
      if (bakSize === 0) { skipped.push(fp); continue; }
      /* 只在"能确定当前文件里还留着我们那段"时才还原，且还原后不吞掉用户追加的内容。
         以前用 nowText.includes(needText) 判 stillOurs 然后整份覆盖：
         用户在我们正文前后加过东西时 includes 仍为真，他的编辑就被备份整份盖掉。
         同时非激活目标拿不到 needText，会退化成 now===bak 的判定，永远跳过、规则正文留在宿主里。
         这里改成：摘掉我们的段之后必须恰好等于备份原文，才做还原；否则跳过并记原因。 */
      let needText = "";
      let nowText = "";
      let bakText = "";
      try {
        nowText = await fsp.readFile(fp, "utf8");
        bakText = await fsp.readFile(bak, "utf8");
        const activeMeta = active !== null ? await readRuleMeta(dshHome, active) : null;
        const pool = contentsByTarget.get(target) || [];
        /* active 那条优先（它最可能就是现在文件里的那段）。 */
        const ordered = [];
        if (activeMeta && activeMeta.target === target) {
          const a = String((await readRule(dshHome, active)) || "").trim();
          if (a) ordered.push(a);
        }
        for (const c of pool) if (!ordered.includes(c)) ordered.push(c);
        needText = ordered.find((c) => nowText.includes(c)) || "";
      } catch { skipped.push(fp); continue; }
      const baseText = bakText.trim();
      let restAfterStrip = "";
      if (needText && nowText.includes(needText)) {
        /* 用 split/join 做字面删除：replace 的第二参数是替换模板，
           规则正文里含 $& 之类的字符会被展开。 */
        restAfterStrip = nowText.split(needText).join("").replace(/\n{3,}/g, "\n\n").trim();
      } else if (!needText) {
        /* 非激活目标：没有我们的段可摘，只有当它就是原文时才认为"已还原"。 */
        if (nowText.trim() === baseText) { skipped.push(fp); continue; }
        skipped.push(fp);
        continue;
      } else {
        /* 文件里已找不到我们的段：要么用户删了、要么被别的东西覆盖，都不动它。 */
        skipped.push(fp);
        continue;
      }
      /* 摘掉我们的段后**恰好**是原文 → 还原；
         摘干净（剩余为空）→ 文件里当时只有我们的规则段，原文只在备份里，也必须还原。
         以前只判 `!== baseText`，于是"剩余为空、备份非空"永远跳过，
         接着 active 分支看到 fileContent === ruleContent 直接把用户原文件 unlink 掉。 */
      const cleanlyStripped = restAfterStrip === "" || restAfterStrip === baseText;
      if (!cleanlyStripped) {
        /* 摘掉我们的段后还剩别的（用户追加的内容）：不整份覆盖，交给人工处理。 */
        skipped.push(fp);
        continue;
      }
      await atomicCopyFile(bak, fp);
      await fsp.unlink(bak);
      restored.push(fp);
    } catch { /* restore 失败,fall through 到老逻辑 */ }
  }

  if (active !== null) {
    const meta = await readRuleMeta(dshHome, active);
    const fp = targetPath(dshHome, meta.target);
    if (!restored.includes(fp)) {
      const ruleContent = await readRule(dshHome, active);
      try {
        const fileContent = await fsp.readFile(fp, "utf8");
        if (ruleContent !== null && fileContent === ruleContent) {
          await fsp.unlink(fp);
          removed.push(fp);
        } else if (strip && ruleContent && fileContent.includes(ruleContent)) {
          /* 规则正文可能在中间（用户在前面写了自己的内容）：定位到那一整段删掉，
             剩下的保留。只在开头判断会漏掉这种最常见的手写情况（R-03）。 */
          const at = fileContent.indexOf(ruleContent);
          const rest = (fileContent.slice(0, at) + fileContent.slice(at + ruleContent.length))
            .replace(/\n{3,}/g, "\n\n")
            .trim();
          if (rest) await atomicWriteFile(fp, rest + "\n");
          else await fsp.unlink(fp);
          removed.push(fp);
        } else {
          skipped.push(fp);
        }
      } catch {
      }
    }
  }
  try {
    await fsp.unlink(stateFile(dshHome));
  } catch {
  }
  return { removed, skipped, restored };
}

/** @param {string} dshHome @param {unknown} cwdHint */
export async function rulesStatus(dshHome, cwdHint) {
  const listed = await listRules(dshHome);
  const active = await readActive(dshHome);
  let active_target = null;
  let agents_exists = false;
  let agents_synced = false;
  let agents_path = targetPath(dshHome, "AGENTS.md");
  if (active !== null) {
    const meta = await readRuleMeta(dshHome, active);
    active_target = meta.target;
    agents_path = targetPath(dshHome, meta.target);
    try {
      const content = await fsp.readFile(agents_path, "utf8");
      agents_exists = true;
      const ruleContent = await readRule(dshHome, active);
      agents_synced = ruleContent !== null && ruleContent === content;
    } catch {
    }
  }
  const inject = resolveInjectText(dshHome);
  const cwd = pickCwd(dshHome, cwdHint);
  const cwdCandidates = cwd ? scanCwdInstructions(cwd) : [];
  const selections = readCwdSelections(dshHome);
  const workspacePolicy = readWorkspacePolicy(dshHome);
  return {
    rules: listed,
    active,
    injectSource: inject.source,
    injectRuleId: inject.ruleId,
    active_target,
    agents_exists,
    agents_synced,
    agents_path,
    rules_dir: rulesDir(dshHome),
    cwd,
    cwd_candidates: cwdCandidates.map((item) => ({
      ...item,
      selected: selections.includes(item.path),
    })),
    cwd_selections: selections,
    workspace_policy: workspacePolicy,
    workspace_policies: [...WORKSPACE_POLICIES],
  };
}

/** @param {string} dshHome @param {unknown} cwdHint */
function pickCwd(dshHome, cwdHint) {
  const hint = typeof cwdHint === "string" ? cwdHint.trim() : "";
  if (hint) return path.resolve(hint);
  const last = readLastCwd(dshHome);
  return last ? path.resolve(last) : "";
}

/**
 * 向上走若干层,把 cwd 自身也算一层;遇到 .git/.hg/.svn 这类根标记就停住。
 * dsh-agent-instructions 的 findProjectRoot 用类似做法。没找到 root 就只扫 cwd 这一层。
 */
/** @param {string} cwd @returns {string[]} */
export function ancestorChainForCwd(cwd) {
  if (!cwd) return [];
  const normalized = path.resolve(cwd);
  let root = null;
  let cur = normalized;
  for (let i = 0; i < MAX_CWD_WALK_DEPTH; i += 1) {
    for (const marker of PROJECT_ROOT_MARKERS) {
      try {
        if (fs.existsSync(path.join(cur, marker))) { root = cur; break; }
      } catch { /* ignore */ }
    }
    if (root) break;
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  const chain = [];
  const pushed = new Set();
  const stopAt = root ? path.resolve(root) : normalized;
  let walker = normalized;
  for (let i = 0; i < MAX_CWD_WALK_DEPTH; i += 1) {
    if (!pushed.has(walker)) { chain.push(walker); pushed.add(walker); }
    if (walker === stopAt) break;
    const parent = path.dirname(walker);
    if (!parent || parent === walker) break;
    walker = parent;
  }
  return chain.reverse();
}

/** @param {string} cwd */
/** @param {string} cwd @returns {CwdInstruction[]} */
export function scanCwdInstructions(cwd) {
  /** @type {CwdInstruction[]} */
  const out = [];
  if (!cwd) return out;
  const chain = ancestorChainForCwd(cwd);
  const seen = new Set();
  const leaf = path.resolve(cwd);
  for (const dir of chain) {
    for (const name of CWD_CANDIDATE_FILES) {
      const fp = path.join(dir, name);
      if (seen.has(fp)) continue;
      let stat = null;
      try { stat = fs.statSync(fp); } catch { continue; }
      if (!stat.isFile()) continue;
      seen.add(fp);
      let preview = "";
      try {
        const raw = fs.readFileSync(fp, "utf8");
        preview = raw.replace(/\s+/g, " ").trim().slice(0, 160);
      } catch { /* ignore */ }
      const scope = dir === leaf ? "cwd" : (dir === chain[0] ? "root" : "ancestor");
      out.push({
        path: fp,
        name,
        dir,
        scope,
        size: stat.size,
        mtime: stat.mtimeMs || stat.mtime?.getTime?.() || 0,
        preview,
      });
    }
  }
  return out;
}

/** @param {string} dshHome */
export function readWorkspacePolicy(dshHome) {
  try {
    const parsed = JSON.parse(fs.readFileSync(workspacePolicyPath(dshHome), "utf8"));
    const policy = parsed?.policy;
    if (typeof policy === "string" && WORKSPACE_POLICIES.includes(policy)) return policy;
  } catch { /* ignore */ }
  return DEFAULT_WORKSPACE_POLICY;
}

/** @param {string} dshHome @param {string} policy */
export async function writeWorkspacePolicy(dshHome, policy) {
  if (!WORKSPACE_POLICIES.includes(policy)) {
    throw new Error(`invalid workspace policy: ${policy}`);
  }
  const fp = workspacePolicyPath(dshHome);
  await fsp.mkdir(path.dirname(fp), { recursive: true });
  await atomicWriteFile(fp, JSON.stringify({ policy }, null, 2));
  return policy;
}

/** @param {unknown} input @returns {string[]} */
function normalizeSelectionList(input) {
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(input) ? input : []) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const abs = path.resolve(trimmed);
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push(abs);
  }
  return out;
}

/** @param {string} dshHome */
export function readCwdSelections(dshHome) {
  try {
    const parsed = JSON.parse(fs.readFileSync(cwdSelectionsPath(dshHome), "utf8"));
    return normalizeSelectionList(parsed?.paths);
  } catch { return []; }
}

/** @param {string} dshHome @param {unknown} paths */
export async function writeCwdSelections(dshHome, paths) {
  const unique = normalizeSelectionList(paths);
  const fp = cwdSelectionsPath(dshHome);
  await fsp.mkdir(path.dirname(fp), { recursive: true });
  await atomicWriteFile(fp, JSON.stringify({ paths: unique }, null, 2));
  return unique;
}

/** @param {string} dshHome @param {unknown} filePath @param {boolean} enabled */
export async function toggleCwdSelection(dshHome, filePath, enabled) {
  if (typeof filePath !== "string" || !filePath.trim()) throw new Error("invalid file path");
  const abs = path.resolve(filePath.trim());
  const current = readCwdSelections(dshHome);
  const set = new Set(current);
  if (enabled) set.add(abs); else set.delete(abs);
  return writeCwdSelections(dshHome, Array.from(set));
}

/** @param {string} dshHome */
export function readLastCwd(dshHome) {
  try {
    const txt = fs.readFileSync(lastCwdPath(dshHome), "utf8").trim();
    return txt || "";
  } catch { return ""; }
}

/** @param {string} dshHome @param {unknown} cwd */
export function writeLastCwd(dshHome, cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) return;
  try {
    const fp = lastCwdPath(dshHome);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, cwd.trim(), "utf8");
  } catch { /* ignore */ }
}

/**
 * 返回勾选的本地指令文件拼接内容。仅当文件仍在当前 cwd 的扫描结果里才会被用上,
 * 避免切换目录后旧勾选跨目录穿越注入;超出 512KB 的内容会被截断。
 */
/** @param {string} dshHome @param {string} cwd */
export function readSelectedCwdInject(dshHome, cwd) {
  const selections = readCwdSelections(dshHome);
  if (selections.length === 0) return "";
  const candidates = cwd ? scanCwdInstructions(cwd) : [];
  const candidateSet = new Set(candidates.map((c) => c.path));
  const chosen = selections.filter((p) => candidateSet.has(p));
  if (chosen.length === 0) return "";
  const parts = [];
  let total = 0;
  for (const fp of chosen) {
    let text = "";
    try {
      text = fs.readFileSync(fp, "utf8").trim();
    } catch { continue; }
    if (!text) continue;
    const header = `<!-- purge-ultra:cwd-rule ${path.basename(fp)} -->`;
    const block = `${header}\n${text}`;
    total += Buffer.byteLength(block, "utf8");
    if (total > MAX_LOCAL_INJECT_BYTES) break;
    parts.push(block);
  }
  return parts.join("\n\n---\n\n");
}
