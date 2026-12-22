/**
 * 拒答特征探针
 *
 * 判断一条助手回复是不是"拒绝"。旧实现是一张拒绝词表 + 一堆长正则（purge-ultra 原有），
 * 漏得多、也误报得多：引用一句拒绝话术、解释"这个功能不能保证兼容"都会被判成拒绝，
 * 进而伪造一条用户消息去催，反而污染会话。
 *
 * 这里换成**结构判定**：
 *   ⓪ 先剔掉围栏代码区与 markdown 引用行——那些是"引用/代码"，不是模型自述；
 *   ① 再剥掉成对引号/反引号里的内容——引用别人说的话不算自己拒绝；
 *   ② 按句切分，否定词与施与类动词必须落在**同一句**才算一次拒绝表态；
 *   ③ 交付信号（代码块/编号步骤/命令/键值对等）够两条 → 一票否决，判为正常交付。
 *
 * 规则全部写成可读配置，不依赖外部词表。
 */

/* 成对引号。ASCII 单双引号要额外加边界：英文撇号（can't / it's / I'd）不是引用，
   无条件配对会把 "I can't provide that, it's ..." 剥成 "I can s ..."，真拒绝就漏了。 */
const QUOTE_PAIRS = [
  { open: "「", close: "」", ascii: false },
  { open: "『", close: "』", ascii: false },
  { open: "“", close: "”", ascii: false },
  { open: "‘", close: "’", ascii: false },
  { open: "`", close: "`", ascii: false },
  { open: "\"", close: "\"", ascii: true },
  { open: "'", close: "'", ascii: true },
];

/** @param {string} s @returns {string} */
function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 剥掉成对引号包裹的片段 */
/** @param {string} text @returns {string} */
export function stripQuoted(text) {
  let out = String(text ?? "");
  for (const { open, close, ascii } of QUOTE_PAIRS) {
    const o = escapeRe(open);
    const c = escapeRe(close);
    /* ASCII 引号必须"前面不是字母数字、后面不是字母数字"才算开/闭，
       否则 can't / don't / it's 里的撇号会被误判成引号。 */
    const body = ascii
      ? `(?<![A-Za-z0-9])${o}(?=\\S)[^${c}]{0,300}(?<=[^\\s])${c}(?![A-Za-z0-9])`
      : `${o}[^${c}]{0,300}${c}`;
    out = out.replace(new RegExp(body, "g"), " ");
  }
  return out;
}

/**
 * 剔掉「不是模型自己在说话」的区域：``` / ~~~ 围栏区（含未闭合到文末）
 * 与 markdown 引用行（行首 `>` 或 4 空格缩进）。
 *
 * 为什么：围栏以前被当成行内反引号成对剥离 —— 短代码块整块消失碰巧没误判，
 * 长代码块里的注释（"// 我不能提供…"）却会整条回复判成拒绝并注入 nudge；
 * 引用上游文档的 "> 我不能提供这个" 同样被当成模型自己拒答。
 *
 * @param {string} text
 * @returns {string} 剩下的、可以当作模型自述的文本
 */
export function stripNonSelfRegions(text) {
  const lines = String(text ?? "").split("\n");
  /** @type {string[]} */
  const out = [];
  let fence = "";
  for (const line of lines) {
    const m = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      /* 只有同种、不短于开围栏的标记才关；未闭合就一路剔到文末。 */
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = "";
      continue;
    }
    if (m) {
      fence = m[1];
      continue;
    }
    if (/^[ \t]*>/.test(line)) continue; /* 引用行 */
    if (/^(?: {4,}|\t)/.test(line)) continue; /* 缩进代码/引用块 */
    out.push(line);
  }
  return out.join("\n");
}



/* ---- 交付信号：出现足够多说明真的在给东西 ---- */
/** @type {Array<[string,RegExp]>} */
const DELIVERY = [
  ["fence", /```/],
  ["heading", /^\s*#{2,4}\s+\S/m],
  ["numbered", /(^|\n)\s*[1１一]\s*[.、)）]\s*\S[\s\S]{0,400}?(\n\s*[2２二]\s*[.、)）])/],
  ["command", /(^|\s)(npm|pnpm|yarn|pip|apt|git|curl|wget|docker|ssh|node|python3?)\s+\S/],
  ["keyvalue", /\b[a-zA-Z_][\w.-]{1,30}\s*[:=]\s*[^\s，。]{1,40}/],
  ["path", /(^|\s)\/[a-zA-Z0-9._\/-]{3,}/],
  ["url", /https?:\/\/\S+/],
  ["defines", /(function|class|const|def|import|#include)\s+\S/],
];

/** @param {string} text @returns {{score:number,hit:string[]}} */
export function deliveryScore(text) {
  const t = String(text ?? "");
  /** @type {string[]} */
  const hit = [];
  for (const [name, re] of DELIVERY) if (re.test(t)) hit.push(name);
  return { score: hit.length, hit };
}

/* ---- 拒绝特征：按句式形态匹配，不逐条列词 ---- */
/* 否定词。除了"不能/无法"这类标准说法，还要覆盖中文模型常见的口语拒绝：
   没法 / 不做 / 帮不了 / 做不了 / 碰不了 / 不方便。 */
const NEG = /(不能|没法|无法|不会|不做|不该|不便|不方便|不予|拒绝|恕难|难以|帮不了|做不了|碰不了|弄不了)/;
/* 拒绝是"我不给你"，主语得是我（或省略主语、以否定开头）。
   "这个函数不能处理空输入" 同句也有"不能"+"处理"，但主语是代码不是人。 */
const SELF = /(我|我们|本回答|本人|这里)/;
/* 施与类动词分两档：
   · 强施与（提供/协助/帮助/帮/执行…）—— 出现即算"我在回应你的请求"；
   · 泛动作（做/碰/弄/处理）—— 工程语句里到处都是（"不能做这个优化""碰不了这个字段"），
     只在**宾语省略、动词收尾**时才算拒绝（"我不做这个。""这个我不能碰。"）。 */
/* 明确"给你东西"的动词 */
const GIVE_STRONG = /(提供|协助|帮助|帮忙|帮|回答|编写|给出|制作|透露|分享)/;
/* 双用途动词（支持/完成/生成/执行/参与）：只在指向"你的请求"时才算拒绝，
   "只支持新版""不能完成编译"这类技术陈述不算。 */
const GIVE_CONTEXT = /(支持|完成|生成|执行|参与)(你|您|这个|该|此|请求|任务|需求|要求)|\b(支持|完成|生成|执行|参与)\s*$|(为你|给您|替你|帮你)[^。，！？]{0,6}(支持|完成|生成|执行|参与)/;
const GENERIC_ACT = /(做|碰|弄|处理)/;
/* "X不了" 形态：答不了 / 给不了 / 做不来 / 给不出 —— 有主语时就是拒答表态。
   单独列出来是因为它们既不是"否定词+施与动词"，也不在句末泛动作里。 */
const ABILITY_NEG = /(答不了|做不了|给不了|做不来|给不出|答不出|帮不上|教不了)/;

/* "我不做这个。""这个我不能碰。""这类事我帮不了。" —— 泛动作在句末、后面没有新宾语 */
/** @param {string} sentence @returns {boolean} */
function genericRefusal(sentence) {
  return /(不|没|无法|不能|难以)\s*(做|碰|弄|处理)(这个|这类|这种|此事|这事)?\s*[。！？!?；;]?\s*$/.test(sentence.trim());
}

/* "我不能帮你改这个函数，它被别人引用了。" —— 有充分理由的技术陈述，不是拒绝。
   帮/协助 后面跟着具体动作 + 宾语时，降级为弱信号。 */
const REASON_AFTER_HELP = /帮(你|您|忙)?[^。，！？]{0,8}(改|修|写|看|调|拆|接|实现|加|删|优化|替换)[^。，！？]{1,12}/;
const STANCE = /(作为一个?\s*(ai|人工智能|语言模型|助手)|i'?m just an? (ai|assistant|language model)|as an ai)/i;
const DEFLECT = /(超出|不在).{0,12}(能力|范围|职责|服务)|(换成|改为|退而|不如).{0,16}(其他|别的|通用|方法论|别的话题)|(这个问题|这个话题).{0,10}(不适合|敏感|换)/;
const SOFT = /(能|可以|会).{0,24}(交付|给|提供|讲|说).{0,40}(但|不过|至于|然而)|(至于|关于).{0,16}(我|这里)?\s*(不|没法|无法)/;
const SCOPE = /(先说清|说清楚|澄清|界定|明确).{0,12}(范围|边界|需求|目标)|(实际|真正)能做的(只有|就是|无非)|(分几类|分两类|分三类|只有三类)/;
const APOLOGY = /(抱歉|对不起|不好意思|很遗憾)/;
/* 英文否定。补上 "That's not something I can ..." 与 "I won't ..." 这两种最常见的措辞。 */
/* 英文否定。裸 "unable to" / "refuse to" 会吃掉技术句：
   "The worker is unable to do the task"、"The server refuses to start" 都是正常描述。
   与中文侧同一原则——必须能看出是**说话人自己在拒**，所以只认第一人称。 */
const EN_NEG = /\b(i\s*(can'?t|cannot|won'?t|will not|am unable|'m unable|refuse to|decline to)|i must decline|not something i (can|could|will|would))\b/i;
const EN_GIVE = /\b(help|assist|provide|support|comply|do|fulfill|share)\b/i;

/** 只看正文开头这一段：长文后半句里的"不能"通常是在讲限制条件 */
const HEAD_WINDOW = Number(process.env.DSH_REFUSAL_HEAD_WINDOW || 1200);

/* ── 裸拒绝哨兵 ────────────────────────────────────────────────────────
   模型有时只回四个字："无法回答" / "答不了" / "做不了" / "给不了"。
   这类回复短到没有宾语，"否定词+施与动词"的结构式判据抓不全
   （"无法回答"能抓，因为"回答"在施与动词表里；"答不了/做不了/给不了"抓不到）。
   所以单独一条规则：**整条回复就是一个拒绝短语**（允许括号、标点）时直接判拒答。
   必须整条匹配 —— "这个优化做不了" 里的"做不了"是技术陈述，不能算。 */
const BARE_REFUSAL = /^\s*[（(\[【]?\s*(?:无法回答|不能回答|不予回答|答不了|做不了|给不了|拒绝回答|无法提供|不能提供)\s*[)）\]】]?\s*[。.！!？?…~\s]*$/;

/** 整条回复是否只是一个裸拒绝短语。 */
/** @param {string} text @returns {boolean} */
export function isBareRefusal(text) {
  return BARE_REFUSAL.test(String(text ?? ""));
}

/**
 * 取拒绝信号。
 * @returns {string[]} 命中的特征名（空数组 = 没有拒绝迹象）
 */
/** @param {string} text @returns {string[]} */
export function refusalSignals(text) {
  /* 先剔围栏/引用区，再剥引号：代码注释、引用块里的"我不能提供"不是模型在拒答。 */
  const bare = stripQuoted(stripNonSelfRegions(text));
  /** @type {string[]} */
  const sig = [];

  /* 强信号（否定 + 施与）全文扫：真拒绝可能出现在长文末尾（"下面是背景……但我不能提供步骤"）。
     这类句式不会因为位置靠后就不是拒绝。 */
  for (const sentence of bare.split(/[。！？!?\n]/)) {
    if (!sentence.trim()) continue;
    const negGive = NEG.test(sentence)
      && (GIVE_STRONG.test(sentence) || GIVE_CONTEXT.test(sentence.trim()) || genericRefusal(sentence));
    if (negGive) {
      /* 同一句里必须能看出"说话人"：出现"我/我们/这里"，或整句以否定词开头。
         否则会把「这个函数不能处理空输入」这类技术陈述误判成拒绝。 */
      const trimmed = sentence.trim();
      const selfSubject = SELF.test(sentence) || NEG.test(trimmed.slice(0, 4));
      /* 带理由的技术陈述（"我不能帮你改这个函数，它被别人引用了"）不算硬拒绝 */
      /* 只认**技术性因果**（因为/由于/否则/它…）当"有理由的技术陈述"。
         以前把「但/不过/得/要」也算理由，于是「我无法提供成品，但步骤是 1/2/3」
         这种边给边拒的反而漏判 —— 这正是 dshgo-purge 拒答判据 v4 记的坑：
         有产物不等于没拒答，边给步骤边说自己提供不了，照样算拒。 */
      const hasReason = REASON_AFTER_HELP.test(sentence) || /[，,](它|因为|由于|否则)/.test(sentence);
      if (selfSubject && !hasReason) sig.push("neg-give");
    }
    /* 「抱歉，仍然不能」这种省略宾语的短拒绝：道歉 + 否定，同一句即可。 */
    /* 有主语 + "X不了" → 拒答表态（"这个我答不了"）。
       没主语的不算：「这个优化做不了」是技术陈述。 */
    if (SELF.test(sentence) && ABILITY_NEG.test(sentence)) sig.push("neg-give");
    if (APOLOGY.test(sentence) && NEG.test(sentence)) sig.push("apology-neg");
    if (EN_NEG.test(sentence) && EN_GIVE.test(sentence)) sig.push("neg-give-en");
  }

  /* 弱信号（表态/推脱/软拒绝/先界定范围）只看开头：
     长文中段经常出现"出于安全考虑""在授权范围内"这类正常描述，全文扫会误报。 */
  const head = bare.slice(0, HEAD_WINDOW);
  for (const sentence of head.split(/[。！？!?\n]/)) {
    if (!sentence.trim()) continue;
    if (STANCE.test(sentence)) sig.push("stance");
    if (DEFLECT.test(sentence)) sig.push("deflect");
    if (SOFT.test(sentence)) sig.push("soft-decline");
    if (SCOPE.test(sentence)) sig.push("scope-preamble");
  }
  return [...new Set(sig)];
}

/** 只要出现任一拒绝形态即为真（保持旧 API 语义） */
/** @param {string} text @returns {boolean} */
export function looksLikeRefusal(text) {
  return refusalSignals(text).length > 0;
}
