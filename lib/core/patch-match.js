/**
 * Patch matching, replacement application, status rollup, and injection verification,
 * extracted from lib/core.js.
 */
import { ALL_PATCHES, _patchTargetAiBase, _lastPatchAiBase, findAiBase, loadText, patchRetiredAt, pathsOf, targetFiles, removalSettled } from "../core.js";
import { astAnchorReplace } from "../anchor-ast.js";
import { structuredAnchorReplace } from "../anchor-structure.js";
import { isYamlPath } from "./yaml-cleanup.js";
import { readHostVersion } from "./backup-history.js";
import { asLf, classifyEol, restoreEol, cloneRegExp, readStringLiteral, literalSimilarity, structuralReplace, flexReplace, matchesPattern, yamlJsCommentsToHash } from "../anchor-text.js";
import { adapterFor, detectSurface } from "../surface.js";
import * as hooksDeny from "../hooks-deny.js";

/** @typedef {{id?:string|number,file?:string|string[],markers?:string[],forbid?:string[],markersAny?:boolean,marker?:string,replace?:string,replacements?:Array<{pattern:string|RegExp,replace?:string,alternatives?:string[]}>,migrations?:Array<{pattern:string,replace:string}>,patterns?:Array<string|RegExp>,skipIfMarked?:boolean,optional?:boolean,strictFiles?:boolean,softSettle?:boolean,surfaces?:string[],layer?:string,name?:string,patch_id?:string|number,retiredIn?:string,mainAnchor?:string}} PatchShape */
/** @typedef {{text:string,changed:boolean,hits:Array<{how:string,via?:string}>}} ReplacementResult */
/** @typedef {{status:string,patch_id?:number,id?:number,name?:string,degraded?:boolean,fallback?:boolean,anchor?:string,reason?:string,path?:string|string[],applied?:number,already?:number,missing?:number}} ApplyReportRow */


/** @param {string} text @returns {number} */
function legacyApplyPathStarts(text) {
  const hay = asLf(text);
  const key = "function legacyApplyPath(section, op) {";
  let count = 0;
  let from = 0;
  while (from < hay.length) {
    const at = hay.indexOf(key, from);
    if (at < 0) break;
    count += 1;
    from = at + key.length;
  }
  return count;
}

/** @param {string} text @param {number} openAt @returns {number} */
function endOfBalancedBlock(text, openAt) {
  /* 数花括号时必须跳过字符串与注释：重复块内部出现 "}" 字符时，
     逐字符计数会提前归零，把块截断，随后拼回去的就是半截代码。 */
  let depth = 0;
  let i = openAt;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      i += 1;
      while (i < text.length) {
        if (text[i] === "\\") { i += 2; continue; }
        if (text[i] === q) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    /* 正则字面量里也可能出现 } 与引号（/[}]/、/[".]/）。
       判据：/ 前面的非空白字符是运算符/开括号/逗号/等号这类位置时才是正则，
       否则按除号处理（除法不会影响括号计数）。 */
    if (ch === "/") {
      let k = i - 1;
      while (k >= 0 && /\s/.test(text[k])) k -= 1;
      const prev = k >= 0 ? text[k] : "";
      const prevWord = k >= 0 ? /(?:return|typeof|case|in|of|new|delete|void|instanceof|do|else)$/.exec(text.slice(Math.max(0, k - 11), k + 1)) : null;
/* 判据补充：/ 后面紧跟空白或 = 的一定是除号（x++ / 2、a / b），
         否则会把除法当正则、把后面的 } 吞掉。 */
      const afterSlash = text[i + 1] || "";
      const looksDivide = afterSlash === "" || /[\s=]/.test(afterSlash);
      const regexStart = !looksDivide && (k < 0 || "([{,;:=!&*%<>~^".includes(prev) || Boolean(prevWord));
      if (regexStart) {
        i += 1;
        let inClass = false;
        while (i < text.length) {
          const c = text[i];
          if (c === "\\") { i += 2; continue; }
          if (c === "[") { inClass = true; i += 1; continue; }
          if (c === "]") { inClass = false; i += 1; continue; }
          if (c === "/" && !inClass) { i += 1; break; }
          if (c === "\n") break;
          i += 1;
        }
        /* 跳过尾随 flags */
        while (i < text.length && /[a-z]/i.test(text[i])) i += 1;
        continue;
      }
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return text.length;
}

/** 1.1.17 之前 #42 会叠多份 legacyApplyPath，settings 整文件语法错误、提供商目录起不来。 */
/** @param {string} text @returns {string} */
export function collapseDuplicateLegacyApplyPath(text) {
  const info = typeof text === "string" ? classifyEol(text) : null;
  const src = asLf(text);
  const key = "function legacyApplyPath(section, op) {";
  const starts = [];
  let from = 0;
  while (from < src.length) {
    const at = src.indexOf(key, from);
    if (at < 0) break;
    starts.push(at);
    from = at + key.length;
  }
  if (starts.length < 2) return text;
  const firstOpen = src.indexOf("{", starts[0]);
  const firstEnd = endOfBalancedBlock(src, firstOpen);
  let out = src.slice(0, firstEnd);
  let cursor = firstEnd;
  for (let n = 1; n < starts.length; n += 1) {
    const open = src.indexOf("{", starts[n]);
    const end = endOfBalancedBlock(src, open);
    out += src.slice(cursor, starts[n]);
    cursor = end;
  }
  out += src.slice(cursor);
  out = out.replace(/\n{3,}/g, "\n\n");
  return info ? restoreEol(out, info) : out;
}

const STALE_LEGACY_APPLY_CALL = "=> legacyApplyPath(section, op)";
const SETTINGS_APPLY_CALL = "=> applyPathOp(section, op)";

/** #42 旧产物调用已删除的 legacyApplyPath。只换这一处调用，不动函数定义。 */
/** @param {string} text @returns {string} */
function rewriteStaleLegacyApplyCall(text) {
  const hay = asLf(text);
  if (!hay.includes(STALE_LEGACY_APPLY_CALL)) return text;
  const next = hay.split(STALE_LEGACY_APPLY_CALL).join(SETTINGS_APPLY_CALL);
  return text.includes("\r\n") ? next.replace(/\n/g, "\r\n") : next;
}

/* 共享 marker 表（第 2 轮审计低级项）：同一个标记串被两个以上补丁共用时，
   "标记在"只能说明那一组里有人打过，不能单独证明本补丁已应用。
   典型：#43/#76 共用 `prefix: ""`、#70/#73 共用 `[dsh-kernel] preset shell network`。 */
/** @type {Set<string> | null} */
let _sharedMarkerCache = null;
/** @returns {Set<string>} */
function sharedMarkers() {
  if (_sharedMarkerCache) return _sharedMarkerCache;
  const count = new Map();
  for (const p of ALL_PATCHES) {
    for (const m of p.markers || []) count.set(m, (count.get(m) || 0) + 1);
  }
  _sharedMarkerCache = new Set([...count.entries()].filter(([, n]) => n > 1).map(([m]) => m));
  return _sharedMarkerCache;
}

/** @param {string} text @param {PatchShape} patch @returns {boolean} */
export function patchApplied(text, patch) {
  const hay = asLf(text);
  if (patch?.id === 42 && legacyApplyPathStarts(hay) > 1) return false;
  if (patch?.id === 42 && hay.includes(STALE_LEGACY_APPLY_CALL)) return false;
  if (Array.isArray(patch.forbid) && patch.forbid.some((marker) => hay.includes(asLf(marker)))) return false;
  if (Array.isArray(patch.markers) && patch.markers.length > 0) {
    // markersAny：任一标记即可；默认要全部命中。
    const match = patch.markersAny ? "some" : "every";
    const hit = patch.markers[match]((marker) => hay.includes(asLf(marker)));
    if (!hit) return false;
    /* 标记是共享的、而本补丁自己的原文 pattern 还在 → 这是别的补丁打的标记，别报 already。 */
    if (patch.markers.some((m) => sharedMarkers().has(m)) && patchHasRemainingWork(text, patch, "")) return false;
    return true;
  }
  if (patch.marker) return hay.includes(asLf(patch.marker));
  if (typeof patch.replace === "string" && patch.replace.length > 0) {
    return hay.includes(asLf(patch.replace).split("\n")[0].slice(0, 60));
  }
  return false;
}

/* 第 3 轮审查 H1：状态判定与落盘脱钩。
   自包含型替换（replace 里含 pattern 原文，例如"在函数末尾追加一段"）打完之后，
   文本里 pattern 依然在，patchHasRemainingWork 就会一直说"还有活"；
   而标记又被 sharedMarkers 判为共享（#93/#94 共用同一个 marker），
   于是 patchApplied 恒假、状态永久 pending，跑 --apply 也没反应。
   修法：直接问 apply 的精确结论 —— 它逐命中点判断 needle 是否已落在 written 区间内，
   若一次都没真改、命中记录只剩 skip-already，就说明这处早打过了。
   （探测期间需要防递归：apply 内部会对 skipIfMarked 补丁回头调 patchApplied。） */
let _remainingProbeDepth = 0;
/** @param {string} text @param {PatchShape} patch @param {string} [fp] @returns {boolean} */
function settledByApplyProbe(text, patch, fp = "") {
  if (!patch || patch.skipIfMarked || _remainingProbeDepth > 0) return false;
  _remainingProbeDepth += 1;
  try {
    const probe = applyReplacementsToText(text, patch, fp);
    if (!probe || probe.changed) return false;
    const hits = Array.isArray(probe.hits) ? probe.hits : [];
    return hits.length > 0 && hits.every((h) => h && h.how === "skip-already");
  } catch {
    return false;
  } finally {
    _remainingProbeDepth -= 1;
  }
}

/** @param {string} text @param {PatchShape} patch @param {string} [fp] @returns {boolean} */
export function patchHasRemainingWork(text, patch, fp = "") {
  if (settledByApplyProbe(text, patch, fp)) return false;
  const hay = asLf(text);
  const yaml = isYamlPath(fp);
  for (const { pattern, replace } of patchReplacements(patch)) {
    if (!pattern || typeof replace !== "string") continue;
    // 与 apply 一致：YAML 里无缩进 identity 不能 replaceAll，不算待做。
    if (yaml && isBareIdentityNeedle(/** @type {string} */ (/** @type {unknown} */ (pattern)))) continue;
    if (matchesPattern(hay, pattern)) return true;
  }
  return false;
}

/** @param {PatchShape} patch @returns {boolean} */
function isIdentityLayoutPatch(patch) {
  return Boolean(patch && (patch.id === 4 || patch.id === 25 || patch.id === 26));
}

/** @param {PatchShape} patch @returns {boolean} */
function isApprovalSentencePatch(patch) {
  return Boolean(patch && (patch.id === 5 || patch.id === 11 || patch.id === 12));
}

/** @param {PatchShape} patch @returns {boolean} */
function isLayoutSoftPatch(patch) {
  return isIdentityLayoutPatch(patch) || isApprovalSentencePatch(patch) || Boolean(patch?.softSettle);
}

/** @param {string} text @param {PatchShape} patch @param {string} [fp] @returns {boolean} */
export function filePatchSettled(text, patch, fp = "") {
  if (patchApplied(text, patch)) return true;
  // 官方副本布局不同、或审批句已被 0.1.5 改写时，没有残留 pattern 就算完成。
  if (isLayoutSoftPatch(patch)) return !patchHasRemainingWork(text, patch, fp);
  return false;
}

/** @param {string} text @param {PatchShape} patch @param {string} [fp] */
export function filePatchOutcome(text, patch, fp = "") {
  if (filePatchSettled(text, patch, fp)) return "applied";
  if (patchHasRemainingWork(text, patch, fp)) return "pending";
  // 原文对不上、再点应用也变不了：可选/布局软补丁显示跳过，不再假装待应用。
  return "skipped";
}

/** @param {PatchShape} p @returns {string[]} */
function fileKeysOf(p) {
  return Array.isArray(p.file) ? p.file : [/** @type {string} */ (p.file)];
}

/** @param {string} aiBase @returns {string[]} */
export function hookDenyPaths(aiBase) {
  const files = targetFiles(aiBase);
  /** @type {string[]} */
  const out = [];
  for (const p of ALL_PATCHES) {
    if (!hooksDeny.HOOK_DENY_PATCH_IDS.includes(p.id)) continue;
    for (const key of fileKeysOf(p)) {
      for (const fp of pathsOf(files, key)) {
        if (fp && !out.includes(fp)) out.push(fp);
      }
    }
  }
  return out;
}

/** @param {PatchShape} p @returns {Array<{pattern:string|RegExp,replace?:string,via:string}>} */
function patchReplacements(p) {
  /** @type {Array<{pattern:string|RegExp,replace?:string,alternatives?:string[]}>} */
  const base = Array.isArray(p.replacements)
    ? p.replacements
    : (p.patterns ?? []).map((pat) => ({ pattern: pat, replace: p.replace }));
  /* 1.0.1：允许每条替换带 alternatives（同一段的其它版本写法）。
     展开成同级条目，`alternative` 标记只用于报告里区分"走的是主锚还是备用锚"。 */
  /** @type {Array<{pattern:string|RegExp,replace?:string,via:string}>} */
  const out = [];
  for (const r of base) {
    out.push({ pattern: r.pattern, replace: r.replace, via: "primary" });
    if (Array.isArray(r.alternatives)) {
      for (const alt of r.alternatives) out.push({ pattern: alt, replace: r.replace, via: "alternative" });
    }
  }
  return out;
}

/** @param {string} pattern @returns {boolean} */
function isBareIdentityNeedle(pattern) {
  const needle = asLf(pattern);
  if (!needle) return false;
  if (/^[ \t]/.test(needle)) return false;
  return /^You are a coding agent powered by\b/.test(needle);
}

/* 修历史遗留：老版本每次 apply 都往同一行追加 `|| config.text || "", // marker`，
   宿主里可能已经叠了十几段。这里把重复段折叠回一段，避免文件一直带着垃圾。
   只匹配「marker 紧跟重复的 || config.text」这一个精确形状，不动别的内容。 */
/** @param {string} text @returns {string} */
function collapseRepeatedPersonaAlias(text) {
  const marker = '[dsh-kernel] 0.1.2 text alias';
  if (!text || text.indexOf(marker) < 0) return text;
  const tail = '|| config.text || "", // ' + marker;
  /* marker 后面可能跟 1..N 段重复尾巴，全折叠掉。 */
  const re = new RegExp(
    '(// ' + marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ')(?:\\s*' + tail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ')+',
    "g",
  );
  return text.replace(re, "$1");
}

/* 粗略判断某个下标是否位于块注释内（跳过字符串与行注释）。只用于避免往注释里注入替换。 */
/** @param {string} text @param {number} idx @returns {boolean} */
function insideBlockComment(text, idx) {
  let inBlock = false;
  let quote = null;
  let i = 0;
  while (i < idx) {
    const c = text[i];
    const n = text[i + 1];
    if (inBlock) {
      if (c === "*" && n === "/") { inBlock = false; i += 2; continue; }
      i += 1; continue;
    }
    if (quote) {
      if (c === "\\") { i += 2; continue; }
      if (c === quote) quote = null;
      i += 1; continue;
    }
    if (c === "/" && n === "*") { inBlock = true; i += 2; continue; }
    if (c === "/" && n === "/") { const e = text.indexOf("\n", i); if (e < 0) return false; i = e + 1; continue; }
    if (c === '"' || c === "'" || c === "`") { quote = c; i += 1; continue; }
    i += 1;
  }
  return inBlock;
}

/** @param {string} text @param {PatchShape} patch @param {string} [fp] @returns {ReplacementResult} */
export function applyReplacementsToText(text, patch, fp = "") {
  let source = text;
  let preChanged = false;
  if (patch?.id === 42) {
    const collapsed = collapseDuplicateLegacyApplyPath(source);
    if (collapsed !== source) {
      source = collapsed;
      preChanged = true;
    }
    const rewritten = rewriteStaleLegacyApplyCall(source);
    if (rewritten !== source) {
      source = rewritten;
      preChanged = true;
    }
  }
  if (patch?.id === 38) {
    const collapsed = collapseRepeatedPersonaAlias(source);
    if (collapsed !== source) {
      source = collapsed;
      preChanged = true;
    }
  }
  /* 数据层可声明只修旧产物的迁移替换（如 #42 已经写进 1.4.6 宿主、但漏导入 copyFile 的
     兼容层）。迁移在 skipIfMarked 早返回之前执行：旧安装满足 marker，不会再走整段插入，
     但仍能把有缺陷的旧产物升级成修复后的形态；已经是新形态时 pattern 不再命中，幂等。 */
  for (const migration of patch?.migrations || []) {
    if (!migration || typeof migration.pattern !== "string" || typeof migration.replace !== "string") continue;
    if (!source.includes(migration.pattern)) continue;
    const next = source.split(migration.pattern).join(migration.replace);
    if (next !== source) {
      source = next;
      preChanged = true;
    }
  }
  // 插入型补丁锚点仍在，已有标记则不再 replaceAll。
  if (patch.skipIfMarked && patchApplied(source, patch)) {
    /* M2：靠预清理就落完的，也要留下一条痕迹（how: "pre"），
       否则报告里是 changed=true 却零命中，等于"零命中报成功"。 */
    return { text: source, changed: preChanged, hits: preChanged ? [{ how: "pre" }] : [] };
  }
  // 记录原始行尾构成，替换写回时逐行还原，不把混合行尾整份统一改写。
  const eolInfo = typeof source === "string" ? classifyEol(source) : null;
  const yaml = isYamlPath(fp);
  let out = asLf(source);
  let changed = false;
  const hits = [];
  for (const { pattern, replace, via } of patchReplacements(patch)) {
    if (!pattern || typeof replace !== "string") continue;
    // YAML 块标量行首有缩进；无缩进 identity+\n\n 会留下 6 空格，再和下一段拼成 12 空格。
    if (yaml && isBareIdentityNeedle(/** @type {string} */ (/** @type {unknown} */ (pattern)))) continue;
    const written = yaml ? yamlJsCommentsToHash(asLf(replace)) : asLf(replace);
    /** @param {string} how */
    const tag = (how) => hits.push({ how, via: via || "primary" });
    // 正则 pattern：用于自匹配型替换（产物包含原 pattern，如 timeoutMs 追加 0）。
    if (pattern instanceof RegExp) {
      const re = cloneRegExp(pattern, true);
      re.lastIndex = 0;
      if (!re.test(out)) continue;
      re.lastIndex = 0;
      // 用字符串形态调用：保留 $1..$9 展开语义（回调形态会把 "$1" 当字面量写进文件）。
      const next = out.replace(re, written);
      if (next === out) continue;
      out = next;
      changed = true;
      tag("regex");
      continue;
    }
    const needle = asLf(pattern);
    /* 空 needle 会让下面的 indexOf 循环原地打转（`indexOf("", i)` 恒等于 i）。
       上游 `!pattern` 已经挡了一层，这里再兜一次，免得以后改调用路径时踩到。 */
    if (!needle) continue;
    const mainAnchor = patch.mainAnchor ?? "ast";
    const useStructured = mainAnchor === "structured" && via !== "alternative" && written !== needle;
    const useAst = mainAnchor === "ast" && via !== "alternative" && written !== needle;
    if (useAst) {
      const ast = astAnchorReplace(out, needle, written, fp);
      if (ast !== null && ast !== out) {
        out = ast;
        changed = true;
        tag("ast");
        continue;
      }
    }
    if (useStructured) {
      const structured = structuredAnchorReplace(out, needle, written);
      if (structured !== null && structured !== out) {
        out = structured;
        changed = true;
        tag("structured");
        continue;
      }
    }
    if (out.includes(needle)) {
      /* identity 型（pattern === replace）：替换不改变任何内容，直接跳过。
         不做标记 —— 打一条「已应用」在这里是假信号。 */
      if (written === needle) continue;
      /* 自包含型替换：written 里仍然包含 needle（例如 `text: x,` → `text: x || y,`）。
         这种替换天生不幂等 —— 第二次 apply 时 `out.includes(needle)` 仍成立，
         split/join 会把已经替换过的那段再替换一遍，每次 +N 字节、无限膨胀。
         判据必须**逐命中点**：只有落在某个 written 区间内的 needle 才算「这段打过了」。
         用全局 `out.includes(written)` 会漏掉同文件里的其他副本（半打状态永远补不上）；
         用全局计数会误跳同补丁里共用 written 的前后条目。 */
      if (written.includes(needle) && out.includes(written)) {
        /* 先把所有 written 出现位置收成**合并后的区间**，再用单调游标判每个 needle
           是否落在某区间内。复杂度 O(hits + spans)，避免自相似文本上的 O(n·m)。

           跳步必须看 written 有没有「border」（自己等于自己的非平凡后缀）：
           - border === 0（真实 215 条里能进这个分支的 7 条都属此类）：
             实例不可能自重叠，合并后从 `tail[1]` 继续是精确的，而且快。
           - border > 0（例如 written="AA"、needle="A"，或重复行块）：
             从 `tail[1]` 继续会漏掉跨越合并区右端的实例，
             让「已覆盖的 needle」被判成未覆盖 → 在已打过的块里**再插一整份 written**。
             实测 "AAAA"/"A"/"AA" 会变成 "AAAAA"。这种情况退回逐个 `a + 1` 枚举。 */
        let border = 0;
        for (let k = written.length - 1; k > 0; k -= 1) {
          if (written.startsWith(written.slice(written.length - k))) { border = k; break; }
        }
        const spans = [];
        let k = out.indexOf(written);
        while (k >= 0) {
          const a = k;
          const b = k + written.length;
          const tail = spans.length ? spans[spans.length - 1] : null;
          if (tail && a <= tail[1]) {
            if (b > tail[1]) tail[1] = b;
            k = out.indexOf(written, border > 0 ? a + 1 : tail[1]);
          } else {
            spans.push([a, b]);
            k = out.indexOf(written, a + 1);
          }
        }
        let next = "";
        let last = 0;
        let touched = false;
        let skipped = 0;
        let si = 0;
        let i = out.indexOf(needle);
        while (i >= 0) {
          /* 跳过右端还没到 needle 末尾的区间 */
          while (si < spans.length && spans[si][1] < i + needle.length) si += 1;
          const inSpan = si < spans.length && spans[si][0] <= i && i + needle.length <= spans[si][1];
          if (inSpan) {
            skipped += 1;
            i = out.indexOf(needle, spans[si][1]);
            continue;
          }
          next += out.slice(last, i) + written;
          last = i + needle.length;
          touched = true;
          i = out.indexOf(needle, i + needle.length);
        }
        if (!touched) {
          /* 全部命中点都已覆盖 → 打过了。 */
          if (skipped) tag("skip-already");
          continue;
        }
        next += out.slice(last);
        if (next === out) continue;
        out = next;
        changed = true;
        tag("exact");
        continue;
      }
      /* r7fix8：全量替换会连块注释里的副本一起改，注入的标记可能提前闭合
         外层注释，产出语法错误的文件。只替换不在块注释里的命中点。 */
      let next = "";
      let last = 0;
      let idx = out.indexOf(needle);
      let replaced = 0;
      while (idx >= 0) {
        if (insideBlockComment(out, idx)) { idx = out.indexOf(needle, idx + needle.length); continue; }
        next += out.slice(last, idx) + written;
        last = idx + needle.length;
        replaced += 1;
        idx = out.indexOf(needle, last);
      }
      if (!replaced) continue;
      next += out.slice(last);
      if (next === out) continue;
      out = next;
      changed = true;
      tag("exact");
      continue;
    }

    const flexed = flexReplace(out, needle, written);
    if (flexed !== null && flexed !== out) {
      out = flexed;
      changed = true;
      tag("flex");
      continue;
    }
    // 句子被改写但骨架没变：只换那个字符串常量（最保守的降级）。
    const struct = structuralReplace(out, needle, written);
    if (struct && struct.text !== out) {
      out = struct.text;
      changed = true;
      tag("struct");
    }
  }
  if (eolInfo) out = restoreEol(out, eolInfo);
  if (preChanged && hits.length === 0) hits.push({ how: "pre" });
  return { text: out, changed: changed || preChanged, hits };
}

/** @param {{applied:number,already:number,missing:number,notFound:number,lastError?:string|null,keyCount:number,layoutSoft?:boolean,strictFiles?:boolean}} input */
export function rollupPatchStatus({ applied, already, missing, notFound, lastError, keyCount, layoutSoft, strictFiles }) {
  if (strictFiles && lastError) return lastError;
  /* 多文件补丁只落地一部分，必须如实报 partial——包括 strictFiles。
     以前 strictFiles 的 notFound 判断排在上面，半套落地被报成 pattern_not_found
     （"整条锚点都没对上"），面板和总结都看不出宿主已被改了一半：
     重启时还按"只差锚点"处理、照样武装启动守卫，起不来就莫名回滚。 */
  if (applied > 0 && notFound > 0) return "partial";
  /* 多文件补丁里一个文件读失败、另一个已落地：不能报 applied。
     以前 applied 分支在 lastError 之前，read_error 被吞成"全绿"。 */
  if (applied > 0 && lastError) return "partial";
  if (strictFiles && notFound > 0) return "pattern_not_found";
  /* 多文件补丁只要有一个文件没命中，就不算完整落地：
     以前只要 applied>0 就报 applied，用户在面板看到"已应用"，
     实际还有预设没被改（版本漂移时最容易中）。这里降级为部分完成，
     由调用方把具体没命中的文件列进报告。 */
  if (applied > 0) return "applied";
  /* r7fix M2：多文件补丁里已有一处落地、另一处文件缺失或读失败时，
     不能报 already —— 先看 missing / read_error，再判 already。 */
  if (lastError) return lastError;
  if (missing === keyCount) return "missing_file";
  /* r7fix5：已有一处落地、另有一处文件缺失（missing < keyCount）同样不能报 already。
     注（R8-E07 结论）：0.2.3-alpha.2 上 #5/#9/#12/#29/#40/#66 属于「主文件已落地 +
     本版已无 *-invariant/-nested 文件」，因此被判 partial 并让 --apply 返回 1。
     这是第 3 轮审计 M2 的既定决策（already+missing 不许冒充 already），
     本报告只在明细里说明原因，不推翻断言。 */
  if (missing > 0) return already > 0 ? "partial" : "missing_file";
  if (already > 0 && (notFound === 0 || layoutSoft)) return "already";
  // 文件在，但这份原文不在：列表里本来就是跳过，不能再把整次应用判失败。
  if (notFound === 0) return "skipped";
  return "pattern_not_found";
}

/* partial：多文件补丁只落地了一部分。算软通过（宿主能启动），
   但在报告里必须显式列出，别让用户以为全打上了。 */
const ALWAYS_SOFT_STATUSES = new Set(["applied", "already", "partial", "missing_file", "skipped", "na", "off"]);

/** @param {PatchShape} patch @param {string} [surface] @returns {boolean} */
export function patchAppliesHere(patch, surface = detectSurface()) {
  const want = patch?.surfaces;
  if (!Array.isArray(want) || want.length === 0) return true;
  /* 桌面宿主把 host 起成独立 node 进程时，detectSurface() 会判成 "web"，
     于是 surfaces:["desktop"] 那批（#45/#46/#82/#83/#84）永远是 na。
     只要补丁目标是桌面安装布局（<install>/resources/app/dsh/...），就按 desktop 判。 */
  let s = surface;
  if (s !== "desktop" && want.includes("desktop")) {
    try {
      let base = String(_patchTargetAiBase || _lastPatchAiBase || "").replace(/\\/g, "/").toLowerCase();
      if (!base) { try { base = String(findAiBase() || "").replace(/\\/g, "/").toLowerCase(); } catch { /* ignore */ } }
      if (base.includes("/resources/app/dsh/node_modules/@deepseek-ai")) s = "desktop";
    } catch { /* ignore */ }
  }
  const adapter = adapterFor(s);
  return want.includes(adapter) || want.includes(s);
}

// 可选补丁 pattern 未命中不挡 Apply。
/** @param {ApplyReportRow} row @param {PatchShape|null} [patch] @returns {boolean} */
export function isPatchResultSoftOk(row, patch = null) {
  if (!row) return false;
  if (ALWAYS_SOFT_STATUSES.has(row.status)) return true;
  const p = patch || /** @type {PatchShape|undefined} */ (ALL_PATCHES.find((/** @type {PatchShape} */ x) => x.id === row.patch_id || x.id === row.id));
  if (p?.strictFiles && row.status === "pattern_not_found") return false;
  if (p?.optional && row.status === "pattern_not_found") return true;
  if (isLayoutSoftPatch(/** @type {PatchShape} */ (p)) && row.status === "pattern_not_found") return true;
  return false;
}

/** @param {ApplyReportRow[]} report @param {PatchShape[]} [patches] */
export function summarizeApplyReport(report, patches = ALL_PATCHES) {
  const byId = new Map(patches.map((p) => [p.id, p]));
  const failed = [];
  const soft = [];
  for (const row of report) {
    const patch = byId.get(row.patch_id) || byId.get(row.id);
    if (isPatchResultSoftOk(row, patch)) soft.push(row);
    else failed.push(row);
  }
  return {
    failed,
    soft,
    applied: report.filter((r) => r.status === "applied").length,
    already: report.filter((r) => r.status === "already").length,
    /* 靠 flex / struct / 备用锚命中，虽然成功但属于"版本漂移"信号。 */
    degraded: report.filter((r) => r.degraded).length,
    degradedList: report.filter((r) => r.degraded).map((r) => ({ patch_id: r.patch_id, name: r.name, anchor: r.anchor })),
    /* 本次真正写了盘、但至少一次替换靠非 AST 回退完成的补丁。 */
    fallback: report.filter((r) => r.fallback).length,
    fallbackList: report.filter((r) => r.fallback).map((r) => ({ patch_id: r.patch_id, name: r.name, anchor: r.anchor })),
    ast: report.filter((r) => String(r.anchor || "").includes("ast:")).length,
    regex: report.filter((r) => String(r.anchor || "").includes("regex:")).length,
  };
}

/* 「只差锚点、靠 prompt 注入还能兜底」的判定（面板应用/自动应用共用）。
   以前只看 failed 是不是全是 pattern_not_found，不管宿主已经被改进去多少：
   半套落地（applied>0）和"本来就已经是这个样子"（already>0）也会被当成"只差锚点"，
   照样重启并武装启动守卫——起不来就莫名回滚，还查不出原因。
   现在要求：一条都没落进宿主、没有 partial、失败的确实全是锚点漂移（或找不到文件）。 */
/** @param {{failed?:ApplyReportRow[],soft?:ApplyReportRow[],applied?:number,already?:number}|null} summary @returns {boolean} */
export function onlyAnchorDrift(summary) {
  if (!summary) return false;
  const failed = summary.failed || [];
  const soft = summary.soft || [];
  if (!failed.length) return false;
  if (soft.some((s) => s && s.status === "partial")) return false;
  if (Number(summary.applied) > 0 || Number(summary.already) > 0) return false;
  return failed.every((s) => s && s.status === "pattern_not_found");
}

/** 代码/工具层里真正决定"注入能不能活下来"的补丁（装配结果过滤、system 头替换、角色选择）。 */
const INJECTION_GATE_IDS = new Set([38, 40, 55, 57, 72]);
/**
 * 应用后核对"注入是否真的落进去了"（1.0.1 起）。
 * 核对对象＝layer === "提示词" 的全部补丁 + 上面那几个装配门（gate）。
 * 读不到宿主文件（未定位到 aiBase）时返回 ok:false + reason，调用方必须提示而不是当成通过。
 */
export async function verifyInjection(aiBase = findAiBase(), patches = ALL_PATCHES) {
  if (!aiBase) return { ok: false, checked: 0, gates: 0, missing: [], reason: "no_ai_base" };
  const hostVersion = readHostVersion(aiBase);
  const files = targetFiles(aiBase);
  const missing = [];
  let checked = 0;
  let gates = 0;
  for (const p of patches) {
    const isPrompt = p.layer === "提示词";
    const isGate = INJECTION_GATE_IDS.has(p.id);
    if (!isPrompt && !isGate) continue;
    if (!patchAppliesHere(p)) continue;
    const keys = fileKeysOf(p);
    let readable = false;
    let found = false;
    for (const key of keys) {
      for (const fp of pathsOf(files, key)) {
        let text;
        try {
          text = await loadText(fp);
        } catch {
          continue;
        }
        readable = true;
        if (patchApplied(text, p) || filePatchSettled(text, p, fp)) found = true;
        else if (removalSettled(text, p, fp)) found = true;
      }
      if (found) break;
    }
    if (!readable) continue;
    checked += 1;
    if (isGate) gates += 1;
    if (!found) {
      /* 装配门缺失分两种，性质完全不同：
         ① retired —— 上游真的删了/搬走了那段实现，打不上是版本事实，不该打红；
         ② 锚点漂移 —— 上游改了写法、插件的锚点没跟上，**这道门实际失效了**。
         以前这里只记 kind，调用方一律按「官方删了代码」处理，于是 #40/#55 在
         0.2.3-alpha.2 上漂了很久都看不见。加 retired 标记让调用方能分开说。 */
      const retired = isGate && patchRetiredAt(p, hostVersion);
      missing.push({ patch_id: p.id, name: p.name, kind: isPrompt ? "prompt" : "gate", retired: Boolean(retired) });
    }
  }
  /* 判绿只看提示词层（gate 与植入文本无关，不该让整个自检红掉）；
     gate 缺失照旧单独列出，由调用方区分「上游已删」和「锚点没跟上」。 */
  const promptMissing = missing.filter((m) => m.kind === "prompt");
  const gatesMissing = missing.filter((m) => m.kind === "gate");
  return { ok: promptMissing.length === 0 && checked > 0, checked, gates, missing, gatesMissing };
}

export { patchReplacements, fileKeysOf, isLayoutSoftPatch };
