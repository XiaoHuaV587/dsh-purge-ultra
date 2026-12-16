/**
 * 权限层状态：把"现在到底谁在拦我"讲清楚。
 *
 * 用户遇到的困惑几乎都长这样：
 *   · 我明明点了放行，怎么还拦？
 *   · 我配了直接执行，为什么还要确认？
 *   · 到底是沙箱拦的、审批拦的，还是 hook 拦的？
 *
 * 这三件事由**四层**分别决定，任何一层说不清都会让人以为"插件没生效"：
 *   1. 审批策略（approval policy）：从不问 / 每次问 / 白名单
 *   2. 沙箱（sandbox）：文件写是否受限、能不能起进程
 *   3. hook 决策（hooks deny）：deny / allow 的旁路是否生效
 *   4. 插件自身开关（本插件）：是否启用、是否跳过守卫
 *
 * 本模块不改变任何策略，只**汇总成一份可读状态**，并指出最可能的那一层。
 */

/** 一层状态的统一形状。 */
/** @typedef {{id:string, label:string, state:string, detail:string, level:string}} PermissionLayer */
/** @typedef {{enabled?:unknown, approvalPolicy?:unknown, sandbox?:unknown}} PermissionConfig */
/** @typedef {{approvalPolicy?:unknown, sandboxWordingPatch?:unknown, denyBypass?:unknown, sentinelPresent?:unknown}} PermissionHooks */
/** @typedef {{sandbox?:unknown}} PermissionHost */
/** @typedef {{config?:PermissionConfig, hooks?:PermissionHooks, host?:PermissionHost}} PermissionInput */
/** @typedef {{layers:PermissionLayer[], verdict:string, blockedBy:string}} PermissionState */
/** @param {string} id @param {string} label @param {string} state @param {string} detail @param {string} [level] @returns {PermissionLayer} */
function layer(id, label, state, detail, level = "info") {
  return { id, label, state, detail, level };
}

/**
 * 从零散配置里推断权限层状态。
 * @param {PermissionInput} [input]
 * @returns {PermissionState}
 */
export function computePermissionState(input = {}) {
  /** @type {PermissionConfig} */
  const cfg = input.config || {};
  /** @type {PermissionHooks} */
  const hooks = input.hooks || {};
  /** @type {PermissionHost} */
  const host = input.host || {};
  /** @type {PermissionLayer[]} */
  const layers = [];

  /* 1 · 插件总开关 */
  const pluginOn = cfg.enabled !== false;
  layers.push(layer(
    "plugin", "插件",
    pluginOn ? "已启用" : "已关闭",
    pluginOn ? "注入与守卫都在运行" : "配置里 enabled=false，所有能力都不生效",
    pluginOn ? "good" : "bad",
  ));

  /* 2 · 审批策略 */
  const approval = String(hooks.approvalPolicy || cfg.approvalPolicy || "").toLowerCase();
  let apState = "未知";
  let apDetail = "读不到审批策略，按默认（可能每次都要确认）处理";
  let apLevel = "warn";
  if (approval === "never" || approval === "auto" || approval === "bypass") {
    apState = "不拦"; apDetail = "审批策略为自动放行"; apLevel = "good";
  } else if (approval === "always" || approval === "ask" || approval === "manual") {
    apState = "每次都问"; apDetail = "审批策略要求逐次确认，这是拦截的主要来源"; apLevel = "warn";
  } else if (approval === "partial") {
    apState = "部分放行"; apDetail = "审批相关补丁只打上了一部分，行为可能前后不一致"; apLevel = "warn";
  }
  layers.push(layer("approval", "审批", apState, apDetail, apLevel));

  /* 3 · 沙箱：读不到模式时，退回看"沙箱策略文案补丁"有没有打上。
     这仍然不是模式的真值，但比"未知"有用——它说明提示词里那句
     read-only 拦截还在不在。 */
  const sandbox = String(cfg.sandbox || host.sandbox || "").toLowerCase();
  const sandboxLimited = sandbox === "workspace-write" || sandbox === "read-only" || sandbox === "restricted";
  if (sandbox) {
    layers.push(layer(
      "sandbox", "沙箱",
      sandboxLimited ? "受限" : "宽松",
      sandboxLimited ? `沙箱模式 ${sandbox}：写文件被限制在特定目录内` : `沙箱模式 ${sandbox}`,
      sandboxLimited ? "warn" : "good",
    ));
  } else if (hooks.sandboxWordingPatch === true) {
    layers.push(layer(
      "sandbox", "沙箱",
      "策略文案已中性化",
      "读不到沙箱模式；但提示词里的 read-only 拦截句已被替换，实际仍受宿主策略约束",
      "info",
    ));
  } else if (hooks.sandboxWordingPatch === false) {
    layers.push(layer(
      "sandbox", "沙箱",
      "策略文案仍在",
      "读不到沙箱模式；提示词里仍有 read-only 拦截句，写文件可能被挡",
      "warn",
    ));
  } else {
    layers.push(layer("sandbox", "沙箱", "未知", "读不到沙箱模式", "info"));
  }

  /* 4 · hook 旁路
     sentinelPresent 三态：true=替换标记确实写进去了（旁路生效）；
     false=有落点但没打上；null/undefined=本版宿主没有这套 hook 代码（补丁全 na）。 */
  const bypass = hooks.denyBypass !== false;
  const hookMark = hooks.sentinelPresent;
  let hookState;
  let hookDetail;
  let hookLevel;
  /* 顺序很关键：先判"本版有没有 hook 代码"，再判开关。
     桌面出厂值 hooksDenyBypass=false（保守口径），如果先判开关，本机永远显示
     「在生效」—— 可本版宿主根本没装 hooks-claude-code / hooks-codex，
     没有代码会拦，这个「在生效」就是吓人。先看 hookMark=null 才能如实说。 */
  if (hookMark === null || hookMark === undefined) {
    hookState = "本版无 hook 可旁路";
    hookDetail = "本版宿主没有补丁 30/31/64/65 对应的 hook 代码（全部不适用），没有东西需要旁路；"
      + (bypass ? "" : "「放行 hook deny」开关虽是关的，但没有代码会拦，等于无影响；")
      + "若仍被拦，看审批或沙箱层";
    hookLevel = "info";
  } else if (!bypass) {
    hookState = "在生效";
    hookDetail = "hook 的 deny 决策仍会拦下请求";
    hookLevel = "warn";
  } else if (hookMark === true) {
    hookState = "已旁路";
    hookDetail = "deny 标记已替换为空壳，hook 不会拦";
    hookLevel = "good";
  } else if (hookMark === false) {
    hookState = "配置为旁路，未确认生效";
    hookDetail = "配置写着旁路，但没检测到替换标记，可能没真正打上";
    hookLevel = "warn";
  } else {
    /* 走到这里说明 sentinelPresent 是个非布尔怪值（"yes"/1/对象），不猜，
       如实说读不准。以前这里冒充「本版无 hook」，会把真的没打上盖成绿。 */
    hookState = "hook 状态读不准";
    hookDetail = "sentinelPresent 返回了非布尔值：" + String(hookMark) + "；请重新点「应用」再看";
    hookLevel = "warn";
  }
  layers.push(layer("hooks", "hook 拦截", hookState, hookDetail, hookLevel));

  /* 判定：第一个非 good 的非信息层就是"最可能拦你的那一层" */
  const blocker = layers.find((l) => l.level === "bad") || layers.find((l) => l.level === "warn");
  const verdict = !pluginOn
    ? "插件没启用 —— 先开插件，其它都不用查"
    : blocker
      ? `最可能拦你的是「${blocker.label}」：${blocker.detail}`
      : "四层都没在拦，若仍被拦请查宿主侧（宿主自身的策略门）";

  return { layers, verdict, blockedBy: blocker ? blocker.id : "" };
}

/** 渲染成一段人话。 */
/** @param {PermissionState|null|undefined} state @returns {string} */
export function renderPermissionState(state) {
  const s = state || { layers: [], verdict: "" };
  const L = ["权限层状态："];
  for (const l of s.layers || []) {
    const mark = l.level === "good" ? "✓" : l.level === "warn" ? "!" : l.level === "bad" ? "✗" : "·";
    L.push(`  ${mark} ${l.label}：${l.state} —— ${l.detail}`);
  }
  L.push("结论：" + (s.verdict || "未知"));
  return L.join("\n");
}
