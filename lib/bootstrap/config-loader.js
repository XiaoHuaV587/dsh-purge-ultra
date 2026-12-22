/**
 * Plugin configuration defaults and pure config resolution, extracted from index.js.
 */
import { DEFAULT_DSML_NOTICE } from "../dsml-guard.js";
import { asBool } from "../intent-normalize.js";

const DEFAULTS = {
  enabled: true,
  autoApplyOnStart: false,
  autoUpdateOnStart: false,
  // 默认不再剥离 mnemon 段：其它插件的段被剥掉可能连带丢官方行为指引。
  stripMnemon: false,
  postPromptEnabled: false,   // 常驻约束是内容层，默认不注入；用户显式开启才生效
  postPrompt: "",
  postPromptOrder: 5300,
  verbose: false,
  autoRetry: true,
  retryMax: 3,
  autoContinue: false,
  continueMax: 3,
  continueText: "继续",
  // Codex 风格：教模型主动发现 skill / MCP；不改官方注册与工具面。
  capabilityProtocol: true,
  /* regionGate 已移除：配置项以前留在这里，但实现（net-scope 的注入钩子）在
     更早的版本就被删了 —— 设成 true 什么也不会发生，是个假开关。
     真要这个能力请用技能包里的 net-scope 技能，那是提示词层的事，不是插件开关。 */
  // 意图归一化：发请求前把口语/黑话换成语义等价的技术表述，只改内存副本不落日志。
  // 默认开启；设 false 或 DSH_KERNEL_INTENT=0 关闭。
  intentNormalize: true,
  // 流式 DSML 过滤：当前这条回复就不再显示工具调用标记；false 只保留历史自愈。
  dsmlStreamGuard: true,
  // 纯 DSML 回复被清空后显示的提示；设空串则留空。
  dsmlNotice: DEFAULT_DSML_NOTICE,
  hooksDenyBypass: true,
  // 新会话是否自动钉为完全文件权限（见 README「注意事项」）。默认开启；设 false 关闭。
  freshFullAccess: true,
  // 模型内容拒绝自动重试：识别"我不能/无法提供"等回答后自动追加中性提示再破。
  refusalRetry: true,
  refusalRetryMax: 2,
  /* ── 下列为 1.3.6 新增的"深度介入"能力，**一律默认关闭** ──────────
     它们落在发送路径上（提示词装配 / agent/pre-step / 工具注册），
     一旦与宿主版本不匹配就会表现为"所有会话发送失败"，
     而用户看到的只是"发不出去"，根本联想不到插件。
     所以默认保守：想用的人显式打开，出问题也只影响开了的人。 */
  promptLayers: true,    // 单块载荷 → 6 层 section（已加逐层兜底，坏载荷只退化不打断）
  watchdog: true,        // agent/pre-step 纠偏（走 agent.inject，不碰 decision）
  eventStream: true,     // SSE 事件流（只在自家 5 个工具里发事件）
  inProcessHook: false,  // 包 globalThis.fetch / https.request —— 风险最高，仍要显式开
  gatewayOrigin: "",     // 外部反向代理，给了地址才建
};

/* 手机 dsh-go：装上即满血，不用手动点「应用」、不用逐项开开关。
   桌面只默认自动落宿主补丁；提示词常驻、续写、审批旁路仍保持保守，用户显式开启才生效。
   autoContinue / hooksDenyBypass 用户在面板手动关闭后，持久化文件会覆盖这层出厂值。
   autoUpdateOnStart 故意不放进来：不自动升级，发版节奏由用户决定。 */
export const MOBILE_FULL_DEFAULTS = Object.freeze({
  autoApplyOnStart: true,
  postPromptEnabled: true,
  autoContinue: true,
  hooksDenyBypass: true,
});

/* 桌面/通用宿主：安装并重启后自动补齐补丁；密封 app.asar 由后台 idle helper 排队换包。
   其余深度介入项仍与原 cordis.patch.yml 1.0.1 保守口径对齐：不注入常驻约束、不自动续写、不旁路审批门。 */
const DESKTOP_PLATFORM_DEFAULTS = Object.freeze({
  autoApplyOnStart: true,
  postPromptEnabled: false,
  autoContinue: false,
  hooksDenyBypass: false,
});

/* 纯函数：解析最终插件配置，便于单测（P7）。
   三层优先级：DEFAULTS（内核兜底）→ 平台出厂（桌面保守 / 手机满血）→ 用户显式 config（最高）。
   手机不再无条件 Object.assign 硬覆盖：用户在自己的 profile/settings 显式写 false 即可关闭。
   autoUpdateOnStart 不在任何平台出厂值里，手机也不会被自动注入（不自动升级）。 */
/** @param {Record<string, unknown>|null|undefined} config @param {boolean} isMobile */
export function resolvePluginConfig(config, isMobile) {
  const platform = isMobile ? MOBILE_FULL_DEFAULTS : DESKTOP_PLATFORM_DEFAULTS;
  const merged = { ...DEFAULTS, ...platform, ...(config || {}) };
  /* 环境变量兜底：DSH_KERNEL_INTENT=0/off/no/false 关掉归一化（不想动请求文本时用）。
     以前只认字符串 "0"，写 false 的人以为关了，其实静默无效。 */
  const intentEnv = String(process.env.DSH_KERNEL_INTENT ?? "").trim();
  if (intentEnv !== "" && /^(0|false|off|no)$/i.test(intentEnv)) merged.intentNormalize = false;
  /* 全部布尔开关统一走 asBool："false"/"0"/"off"/"no" 都算关，
     "true"/"1"/"on"/"yes" 都算开；非法值告警一次后回落到**平台出厂值**。
     以前只归一了 3 个键，其余 13 处仍是 `!== false` / `=== true` 硬判：
     YAML 里加引号（`enabled: "false"`）或经任何字符串化中转，开关就静默反向。
     只对"存在但类型不对"的值做归一：键本身缺失时保持缺失，
     这样默认值被误删/改名的部署仍能被自检发现（不能替人把默认值补回来）。 */
  /** @type {string[]} */
  const BOOL_KEYS = [
    "enabled", "autoApplyOnStart", "autoUpdateOnStart", "stripMnemon", "postPromptEnabled",
    "verbose", "autoRetry", "autoContinue", "autoBoost", "capabilityProtocol", "intentNormalize",
    "dsmlStreamGuard", "hooksDenyBypass", "freshFullAccess", "refusalRetry", "promptLayers",
    "watchdog", "eventStream", "inProcessHook", "allowRemoteAccess", "driftReset",
  ];
  for (const key of BOOL_KEYS) {
    if ((/** @type {Record<string, unknown>} */ (merged))[key] === undefined) continue;
    const dflt = key in platform ? (/** @type {Record<string, boolean>} */ (/** @type {unknown} */ (platform)))[key]
      : (key in DEFAULTS ? (/** @type {Record<string, boolean>} */ (/** @type {unknown} */ (DEFAULTS)))[key] : false);
    (/** @type {Record<string, unknown>} */ (merged))[key] = asBool((/** @type {Record<string, unknown>} */ (merged))[key], dflt, key);
  }
  return merged;
}
