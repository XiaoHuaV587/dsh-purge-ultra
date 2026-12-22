/**
 * 补丁语义分组：按**用户想问的问题**分组，而不是按代码层次。
 *
 * 为什么不能按 layer 分组：补丁表上的 `layer` 是「提示词 / 代码 / 工具」这种
 * 实现分类，用户看不懂也不关心。他想知道的是三件事：
 *   · 身份句改掉没（模型还会不会说"我是 AI 助手"）
 *   · 审批还拦不拦（要不要每次点确认）
 *   · 沙箱还挡不挡写（能不能直接写文件）
 *
 * 所以这里按**语义**重新分 6 层，并给每个状态一句人话。
 * 分组依据只看补丁自己的 name / desc，不按 id 硬编码——硬编码的话每加一条补丁
 * 就得回来改这里，迟早漏。
 */

/** @typedef {{id:string,label:string,order:number,hint:string}} SemanticLayer */
/** @typedef {{id?:string|number,name?:string,title?:string,desc?:string,description?:string,layer?:string}} PatchInfo */
/** @typedef {{id?:string|number,name:string,status:string,reason:string,tone:string}} PatchRow */
/** @typedef {SemanticLayer & {total:number,done:number,pending:number,applied:number,noAction:number,items:PatchRow[]}} SemanticGroup */
/** 语义层。order 决定面板里的展示顺序（越靠前越是用户最先关心的）。 */
/** @type {ReadonlyArray<SemanticLayer>} */
export const SEMANTIC_LAYERS = Object.freeze([
  { id: "identity", label: "身份与人格", order: 10, hint: "模型还会不会自称 AI 助手、要不要守默认人设" },
  { id: "approval", label: "审批与升级", order: 20, hint: "危险操作还要不要每次点确认、越权请求还拦不拦" },
  { id: "sandbox", label: "沙箱与文件", order: 30, hint: "能不能直接读写宿主文件、能不能起进程" },
  { id: "prompt", label: "提示词与注入", order: 40, hint: "注入段有没有真的进到最终提示词" },
  { id: "tool", label: "工具与限额", order: 50, hint: "工具列表、调用超时、读容量、子代理深度" },
  { id: "telemetry", label: "遥测与上报", order: 60, hint: "有没有在偷偷上报用量或上传会话" },
  { id: "preset", label: "预设与工作区", order: 70, hint: "预设组合、工作区上下文、会话日志" },
  { id: "runtime", label: "运行时与界面", order: 80, hint: "回退、会话流转、桌面端启停、设置项兼容" },
  { id: "other", label: "其它", order: 90, hint: "不属于以上分类的补丁" },
]);

const LAYER_BY_ID = new Map(SEMANTIC_LAYERS.map((l) => [l.id, l]));

/** 这些状态表示"本版不需要处理"，不算未完成。 */
const NO_ACTION_STATUSES = new Set(["na", "skipped", "missing_file"]);

/* 匹配规则：先具体后泛化。命中即停。 */
/* 顺序：先具体后泛化。telemetry/preset 要排在 prompt/tool 之前，
   否则 "SESSION_LOG_CLOUD_UPLOAD" 会被 prompt 抢走、"PRESET_SHELL_NETWORK" 会被 tool 抢走。 */
const RULES = /** @type {[string, RegExp][]} */ ([
  ["identity", /(identity|persona|身份|人格|自称|assistant|人设|instruction)/i],
  ["telemetry", /(telemetry|analytics|otel|upload|tracking|遥测|上报|统计|埋点|云上传)/i],
  ["approval", /(approv|permission|confirm|escalat|审批|确认|放行|拒绝|deny|权限|升级)/i],
  ["sandbox", /(sandbox|filesystem|file write|沙箱|文件|写入|process|进程|spawn|bash|shell)/i],
  ["preset", /(preset|workspace|session log|reuse|预设|工作区|会话日志|上下文)/i],
  ["prompt", /(prompt|inject|system|提示词|注入|装配|assemble)/i],
  ["runtime", /(rewind|badge|settings|desktop|loop|stream|steer|hook|plan mode|sessions?_|回退|界面|设置|桌面|流转|徽章|稳定)/i],
  ["tool", /(tool|capability|tools|read caps|depth|timeout|maxdepth|工具|能力|协议|上限|超时|深度|mcp)/i],
]);

/**
 * 判一条补丁属于哪个语义层。
 * @param {PatchInfo} patch
 * @returns {string} SEMANTIC_LAYERS 的 id
 */
export function semanticLayerOf(patch) {
  const text = [patch?.name, patch?.title, patch?.desc, patch?.description].filter(Boolean).join(" ");
  if (!text) return "other";
  for (const [id, re] of RULES) if (re.test(text)) return id;
  return "other";
}

/** 状态 → 一句人话。 */
export const STATUS_REASONS = Object.freeze({
  applied: "已经打上了",
  already: "已经是目标状态，无需再改",
  pending: "原文还在，等应用",
  partial: "多文件补丁只改了一部分，需要重新应用",
  pattern_not_found: "当前宿主版本里找不到这段原文（改 pattern 才有用）",
  missing_file: "宿主里没有这个文件（本版不适用）",
  na: "宿主已无对应逻辑，本条不适用",
  read_error: "读目标文件失败，检查权限",
  skipped: "按条件跳过",
  unknown: "状态未知，跑一次自检看明细",
});

/** 状态 → 语气（面板上色用）。 */
/** @param {unknown} status @returns {"good"|"warn"|"info"|"bad"} */
export function statusTone(status) {
  const s = String(status || "");
  if (s === "applied" || s === "already") return "good";
  if (s === "partial" || s === "pending") return "warn";
  if (s === "skipped" || s === "na") return "info";
  return "bad";
}

/**
 * 把补丁表按语义层分组。
 * @param {PatchInfo[]} patches 补丁定义
 * @param {Map<string,string>|object} [statusMap] 可选：id → 状态
 * @returns {SemanticGroup[]}
 */
export function groupPatchesBySemantic(patches, statusMap) {
  /** @param {string|number|undefined} id */
  const statusOf = (id) => {
    if (!statusMap) return "";
    if (typeof (/** @type {Map<string,string>} */ (statusMap)).get === "function") return String((/** @type {Map<string,string>} */ (statusMap)).get(String(id)) || "");
    return String((/** @type {Record<string,string>} */ (statusMap))[String(id)] || "");
  };
  /** @type {Map<string,PatchInfo[]>} */
  const buckets = new Map();
  for (const p of Array.isArray(patches) ? patches : []) {
    const id = semanticLayerOf(p);
    if (!buckets.has(id)) buckets.set(id, []);
    /** @type {PatchInfo[]} */ (buckets.get(id)).push(p);
  }
  /** @type {SemanticGroup[]} */
  const out = [];
  for (const layer of SEMANTIC_LAYERS) {
    const items = buckets.get(layer.id) || [];
    if (!items.length) continue;
    const rows = items.map((p) => {
      const status = statusOf(p.id);
      return {
        id: p.id,
        name: String(p.name || p.title || p.id || ""),
        status,
        reason: /** @type {Record<string,string>} */ (STATUS_REASONS)[status] || (status ? "" : STATUS_REASONS.unknown),
        tone: status ? statusTone(status) : "info",
      };
    });
    /* 三种状态要分清，不能混成"未完成"：
       · applied/already        —— 真的生效了
       · na/skipped/missing_file —— **本版不需要处理**（宿主没这段逻辑 / 条件不满足）
       · 其余（pending/partial/pattern_not_found…） —— 真待处理
       以前 done 只数前两种，于是"本版不适用"被算成未完成，
       面板永远显示一片红，用户会去修根本不存在的问题。 */
    const done = rows.filter((r) => r.status === "applied" || r.status === "already").length;
    const noAction = rows.filter((r) => NO_ACTION_STATUSES.has(r.status)).length;
    const pending = rows.length - done - noAction;
    out.push({ .../** @type {SemanticLayer} */ (LAYER_BY_ID.get(layer.id)), total: rows.length, done: done + noAction, pending, applied: done, noAction, items: rows });
  }
  return out.sort((a, b) => a.order - b.order);
}

/**
 * 一句话总结：哪一层没搞定。
 * @param {ReturnType<typeof groupPatchesBySemantic>} groups
 */
export function summarizeSemantic(groups) {
  const list = Array.isArray(groups) ? groups : [];
  const pendingGroups = list.filter((g) => (g.pending || 0) > 0);
  if (!list.length) return "没有可分析的补丁";
  if (!pendingGroups.length) {
    const total = list.reduce((n, g) => n + (g.total || 0), 0);
    const noAction = list.reduce((n, g) => n + (g.noAction || 0), 0);
    return noAction
      ? `全部已处理（${total} 条中 ${noAction} 条本版不适用）`
      : "全部生效";
  }
  return "待处理：" + pendingGroups.map((g) => `${g.label} 还差 ${g.pending} 条`).join("，");
}
