/**
 * 预设模板三方合并（按行 id）。
 *
 * 问题：预设只在首次落盘，之后为了保住用户自定义就不整份覆盖。代价是
 * 模板里删掉的行、改错的行会永远留在用户那边 —— 红队那个
 * `tool-subagent-list-agents` 坏行就是这么一直传染下去的。
 *
 * 做法：以「顶层 - id:」为块单位做合并
 *   · 模板有的 id       → 保留用户那一块（用户的修改不丢）
 *   · 模板新增的 id     → 按模板顺序插进去
 *   · 模板已删的 id     → 只有在 dropIds 名单里才删，其余当用户自定义保留
 *   · 两边都没有的正文  → 文件头注释等，保留用户的
 *
 * 只处理 Level-1 的插件行；组（delegation 等）整块当一个单位。
 */

const ROW_RE = /^- id:\s*(.+?)\s*$/;

/** @typedef {{id:string,lines:string[]}} TopBlock */
/** @typedef {{head:string,blocks:TopBlock[]}} SplitBlocks */
/** @typedef {{id:string,indent:number,start:number,end:number,lines:string[]}} NestedRow */
/** @typedef {{lines:string[],added:number,removedIds:string[],skippedDepth:string[]}} NestedMergeResult */

/**
 * 按顶层 `- id:` 切块。返回头部（第一个块之前的内容）+ 块数组。
 * @param {string} text
 * @returns {SplitBlocks}
 */
export function splitTopBlocks(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  /** @type {string[]} */
  const head = [];
  /** @type {TopBlock[]} */
  const blocks = [];
  /** @type {TopBlock|null} */
  let cur = null;
  for (const line of lines) {
    const m = ROW_RE.exec(line);
    if (m) {
      if (cur) blocks.push(cur);
      cur = { id: m[1].replace(/^['"]|['"]$/g, ''), lines: [line] };
      continue;
    }
    if (cur) cur.lines.push(line);
    else head.push(line);
  }
  if (cur) blocks.push(cur);
  return { head: head.join('\n'), blocks };
}

/** @param {TopBlock} b @returns {string} */
function blockText(b) {
  return b.lines.join('\n').replace(/\s+$/, '');
}

/**
 * 块内嵌套行合并（R-10）：模板在一个已有分组里新增的工具行，之前永远不会落到用户预设里
 * （顶层块 id 相同 → 直接沿用用户那一块）。这里按嵌套行 id 补齐缺失行、删 dropIds，
 * 用户自己加的行原样保留，缩进跟随用户文件里已有的嵌套行。
 * @param {string[]} userLines
 * @param {string[]} tplLines
 * @param {Set<string>} [dropIds]
 * @returns {NestedMergeResult}
 */
export function mergeNestedRows(userLines, tplLines, dropIds = new Set()) {
  /** @param {string[]} lines @returns {NestedRow[]} */
  const rowsOf = (lines) => {
    /** @type {NestedRow[]} */
    const rows = [];
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^(\s+)-\s*id:\s*(.+?)\s*$/.exec(lines[i]);
      if (!m) continue;
      const indent = m[1].length;
      let end = i + 1;
      while (end < lines.length) {
        const l = lines[end];
        if (!l.trim()) { end += 1; continue; }
        const ind = (/** @type {RegExpExecArray} */ (/^\s*/.exec(l)))[0].length;
        if (ind <= indent) break;
        if (/^\s+-\s*id:/.test(l)) break;
        end += 1;
      }
      rows.push({ id: m[2].replace(/^['"]|['"]$/g, ''), indent, start: i, end, lines: lines.slice(i, end) });
      i = end - 1;
    }
    return rows;
  };
  const userRows = rowsOf(userLines);
  const tplRows = rowsOf(tplLines);
  const userIds = new Set(userRows.map((r) => r.id));
  const out = userLines.slice();
  let added = 0;
  /** @type {string[]} */
  const removedIds = [];
  /* 删：dropIds 命中的嵌套行 —— 但只删"这一块确实还带已知坏标记"的。
     以前只要 id 命中就整块删，用户把那一行改成合法入口后照样被抹掉
     （和 stripKnownBrokenRows 的语义不一致，那条路径是会先检查 bad 的）。 */
  const badOf = new Map(KNOWN_BROKEN_ROWS.map((x) => [x.id, x.bad]));
  for (let i = out.length - 1; i >= 0; i -= 1) {
    const m = /^(\s+)-\s*id:\s*(.+?)\s*$/.exec(out[i]);
    if (!m) continue;
    const id = m[2].replace(/^['"]|['"]$/g, '');
    if (!dropIds.has(id)) continue;
    const indent = m[1].length;
    let end = i + 1;
    while (end < out.length) {
      if (!out[end].trim()) { end += 1; continue; }
      const ind = (/** @type {RegExpExecArray} */ (/^\s*/.exec(out[end])))[0].length;
      if (ind <= indent) break;
      end += 1;
    }
    /* 已知坏 id：块里必须还含 bad 才删；未知 id（模板要求删、但不在坏名单里）按原样删。 */
    const bad = badOf.get(id);
    if (bad) {
      /* 和 stripKnownBrokenRows 统一用「name 值精确相等」，不用 includes：
         用户把名字改成本身的变体（.../list-agents-fixed）时仍含原串，
         includes 会把用户已经修好的行一起删掉。这里逐行取值比较，避免正则转义。 */
      const blockText = out.slice(i, end).join('\n');
      const nameLine = blockText.split('\n').find((l) => /^\s*name:/.test(l)) || '';
      const nameVal = nameLine.replace(/^\s*name:\s*/, '').replace(/^['\"]|['\"]$/g, '').trim();
      if (nameVal !== bad) continue;
    }
    out.splice(i, end - i);
    removedIds.push(id);
  }
  if (!tplRows.length) return { lines: out, added, removedIds, skippedDepth: [] };
  const indent = userRows.length ? userRows[0].indent : tplRows[0].indent;
  /* 只补"和用户已有嵌套行同层级"的行：多级分组时用首行缩进硬套会插错父级，
     宁可不合并（记 skippedDepth）也不写坏结构。 */
  /** @param {NestedRow} r @returns {boolean} */
  const depthOk = (r) => (userRows.length ? r.indent === tplRows[0].indent && userRows[0].indent === indent : true);
  /** @type {string[]} */
  const skippedDepth = tplRows
    .filter((r) => !userIds.has(r.id) && !dropIds.has(r.id) && !depthOk(r))
    .map((r) => r.id);
  const missing = tplRows.filter((r) => !userIds.has(r.id) && !dropIds.has(r.id) && depthOk(r));
  if (!missing.length) return { lines: out, added, removedIds, skippedDepth };
  /* 插到块末尾（最后一个非空行之后），保持用户文件其余部分不动 */
  let insertAt = out.length;
  while (insertAt > 0 && !out[insertAt - 1].trim()) insertAt -= 1;
  /* r7fix2 L6：块尾如果已经退回父级/标量键，再往后插同层列表项会产出非法 YAML。
     找不到同层锚点、或锚点之后还有更浅的行，就整批记 skippedDepth，不写坏文件。 */
  let anchor = -1;
  for (let i = insertAt - 1; i >= 0; i -= 1) {
    const l = out[i];
    if (!l.trim()) continue;
    if (/^\s*#/.test(l)) continue; // 注释行不构成结构，跳过继续找锚点
    const ind = (/** @type {RegExpExecArray} */ (/^\s*/.exec(l)))[0].length;
    if (ind === indent && /^\s*-\s*/.test(l)) { anchor = i; break; }
    if (ind < indent) break;
  }
  const unsafeTail = anchor < 0 || out.slice(anchor + 1).some((l) => {
    if (!l.trim() || /^\s*#/.test(l)) return false;
    return (/** @type {RegExpExecArray} */ (/^\s*/.exec(l)))[0].length < indent;
  });
  if (unsafeTail) {
    return { lines: out, added, removedIds, skippedDepth: [...skippedDepth, ...missing.map((r) => r.id)] };
  }
  /** @type {string[]} */
  const block = [];
  for (const r of missing) {
    /* 整体平移，不能逐行压平：`- id:` 的缩进和它下面 name/config 的缩进差是结构本身，
       统一 replace 会把子行拉到父级，YAML 还"合法"但语义已经错位（R-10 复现 B）。 */
    const delta = indent - r.indent;
    for (const line of r.lines) {
      if (!line.trim()) { block.push(''); continue; }
      const cur = (/** @type {RegExpExecArray} */ (/^\s*/.exec(line)))[0].length;
      const next = Math.max(0, cur + delta);
      block.push(' '.repeat(next) + line.slice(cur));
    }
    added += 1;
  }
  out.splice(insertAt, 0, '', ...block);
  return { lines: out, added, removedIds, skippedDepth };
}

/**
 * @param {string} userText - 用户磁盘上的预设
 * @param {string} templateText - 包内模板
 * @param {{dropIds?:string[]}} [opts]
 * @returns {{text:string,added:string[],removed:string[],nestedAdded:number,skippedDepth:string[],kept:number}}
 */
export function mergePresetByBlocks(userText, templateText, opts = {}) {
  const dropIds = new Set(opts.dropIds || []);
  const user = splitTopBlocks(userText);
  const tpl = splitTopBlocks(templateText);

  /** @type {Map<string,TopBlock>} */
  const userById = new Map();
  for (const b of user.blocks) userById.set(b.id, b);

  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const added = [];
  /** @type {string[]} */
  const removed = [];
  let nestedAdded = 0;
  /** @type {string[]} */
  const nestedSkipped = [];
  const used = new Set();

  for (const tb of tpl.blocks) {
    const ub = userById.get(tb.id);
    if (ub) {
      const nested = mergeNestedRows(ub.lines, tb.lines, dropIds);
      nestedAdded += nested.added;
      for (const id of nested.skippedDepth || []) if (!nestedSkipped.includes(id)) nestedSkipped.push(id);
      for (const id of nested.removedIds) if (!removed.includes(id)) removed.push(id);
      out.push(nested.lines.join('\n').replace(/\s+$/, ''));
      used.add(tb.id);
    } else if (!dropIds.has(tb.id)) {
      out.push(blockText(tb));
      added.push(tb.id);
    }
  }

  for (const ub of user.blocks) {
    if (used.has(ub.id)) continue;
    if (dropIds.has(ub.id)) { removed.push(ub.id); continue; }
    // 模板里没有、也不在黑名单：当用户自己加的，保留在最后
    out.push(blockText(ub));
  }

  // 模板里声明要删、且确实存在于用户的
  for (const id of dropIds) {
    if (userById.has(id) && !removed.includes(id)) removed.push(id);
  }

  const body = out.filter((s) => s.trim() !== '').join('\n\n');
  // 模板 revision 写回用户那份：原来只读不写，用户文件永远停在 #0，
  // `# purge-ultra-template-rev: N` 这套标记等于空转。
  let head = (user.head || '').trim();
  const tplRev = readTemplateRev(templateText);
  if (tplRev > 0) {
    const revLine = `# purge-ultra-template-rev: ${tplRev}`;
    if (/^#\s*purge-ultra-template-rev:\s*\d+.*$/m.test(head)) {
      head = head.replace(/^#\s*purge-ultra-template-rev:\s*\d+.*$/m, revLine);
    } else {
      head = head ? revLine + '\n' + head : revLine;
    }
  }
  const joined = (head ? head + '\n\n' : '') + body + '\n';
  // 嵌套在组里的坏行顶层切块切不掉，这里统一再清一遍
  const cleaned = stripKnownBrokenRows(joined);
  /* r7fix2 L7：用户文件是 CRLF 就还原回去，别整份改成 LF。 */
  const text = String(userText || '').includes('\r\n')
    ? cleaned.text.replace(/\r?\n/g, '\r\n')
    : cleaned.text;
  return {
    text,
    added,
    removed,
    nestedAdded,
    skippedDepth: nestedSkipped,
    kept: out.length,
  };
}

/** 从模板里读 revision 标记（`# purge-ultra-template-rev: N`）。 */
/** @param {string} text @returns {number} */
export function readTemplateRev(text) {
  const m = /^#\s*purge-ultra-template-rev:\s*(\d+)/m.exec(String(text || ''));
  return m ? Number(m[1]) : 0;
}

/** 已知坏行：这些 id 引用的入口在宿主里不存在，留着会让整个预设判 broken。 */
/** @type {Array<{id:string,bad:string}>} */
export const KNOWN_BROKEN_ROWS = [
  { id: 'tool-subagent-list-agents', bad: '@deepseek-ai/dsh-tool-subagent-control/list-agents' },
];

/**
 * 按 id 删除块（不限缩进层级），整块连同子行一起删。
 * 只删 name/config 里确实命中 bad 标记的那一块，名字相同的别的行不动。
 * @param {string} text
 * @returns {{text:string,changed:boolean}}
 */
export function stripKnownBrokenRows(text) {
  let next = String(text || '');
  let changed = false;
  for (const { id, bad } of KNOWN_BROKEN_ROWS) {
    const lines = next.split('\n');
    /** @type {string[]} */
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes('- id: ' + id)) {
        const indent = (/** @type {RegExpExecArray} */ (/^\s*/.exec(line)))[0];
        /** @type {string[]} */
        const block = [line];
        let j = i + 1;
        while (j < lines.length) {
          const l = lines[j];
          const ind = (/** @type {RegExpExecArray} */ (/^\s*/.exec(l)))[0];
          if (l.trim() === '' || ind.length > indent.length) { block.push(l); j++; continue; }
          break;
        }
        /* 精确匹配 name 值，不用 includes：
           用户把名字改成本身的变体（如 .../list-agents-fixed）时仍含原串，
           用 includes 会把用户已经修好的行一起删掉。 */
        const blockText = block.join('\n');
        /* 逐行取 name 值做精确比较，不用 includes 也不用正则转义：
           用户把名字改成本身的变体（.../list-agents-fixed）时仍含原串。 */
        const nameLine = blockText.split(/\r?\n/).find((l) => /^\s*name:/.test(l)) || '';
        const nameVal = nameLine.replace(/^\s*name:\s*/, '').replace(/^['\"]|['\"]$/g, '').trim();
        if (nameVal === bad) {
          changed = true;
          i = j - 1;
          continue;
        }
      }
      out.push(line);
    }
    if (changed) next = out.join('\n');
  }
  return { text: next, changed };
}
