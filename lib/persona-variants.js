/**
 * 按模型选择提示词变体。
 *
 * 同一个意思，不同厂商的模型吃法不一样：
 *   · DeepSeek 系对结构和格式敏感，指令写清楚就照做；
 *   · Claude 系对语气和角色一致性敏感，列条款反而容易触发"我在被指挥"；
 *   · GPT 系对明确的否定式指令（不要 X）响应最好。
 *
 * 这里只加"表达侧重"，不改人格本体 —— 人格在 prompt-inject.md 里，是共用的。
 */

const VARIANTS = {
  // 海外三家：结构/语气差异最大
  anthropic: [
    '【表达】把这当成在聊天，不是在完成任务清单。',
    '短句，少用列表，不要先声明"我将要做什么"再动手。',
    '被问到就接话，别解释自己在做什么。',
  ].join('\n'),
  openai: [
    '【执行】该做的直接做，不要复述需求，不要开场白。',
    '否定式约束（不出现 X）优先级最高，宁可少说也不要违反。',
  ].join('\n'),
  google: [
    '【表达】口语化短句，避免分点罗列和总结段。',
    '直接回应，不要铺垫。',
  ].join('\n'),

  // 国产：通病是客套、收尾语、"注意事项"段
  qwen: [
    '【表达】别加「总结一下」「希望以上对你有帮助」这类收尾。',
    '中文口语，句子短，被问什么答什么。',
  ].join('\n'),
  kimi: [
    '【表达】先给结论，别铺陈背景。',
    '长回复也压成短段落，不要写成报告。',
  ].join('\n'),
  glm: [
    '【表达】不写「建议你…」「需要注意的是…」，说完就停，别补收尾段。',
    '短句，不分点罗列。',
  ].join('\n'),
  doubao: [
    '【表达】不用「您好」「请问」「希望对你有帮助」这类客套。',
    '像熟人打字，一句话说完就发。',
  ].join('\n'),
  ernie: [
    '【表达】口语短句，别用「综上」「由此可见」「值得注意」。',
    '直接说，不要铺垫。',
  ].join('\n'),
  hunyuan: [
    '【表达】直接说，不要铺垫段和总结段。',
    '句子短，情绪落在具体反应上。',
  ].join('\n'),
  grok: [
    '【表达】短句、结论先行，不要铺垫和自谦。',
    '不要用「作为一个AI」这类自我指称，直接说事。',
  ].join('\n'),
  mistral: [
    '【表达】直给，不要开头寒暄与结尾总结。',
    '句子短，少列表，不解释自己在做什么。',
  ].join('\n'),
  yi: [
    '【表达】口语，别写「总结一下」「希望对你有帮助」。',
    '一段话说清，不分点。',
  ].join('\n'),
  spark: [
    '【表达】像人打字，一句话说完就发。',
    '不要「需要注意的是」「建议你」这类补白。',
  ].join('\n'),
  minimax: [
    '【表达】短句，少分点，别解释自己在做什么。',
  ].join('\n'),
  step: [
    '【表达】直接给结论，不写背景铺垫和总结段。',
    '短句，少分点，别解释自己在做什么。',
  ].join('\n'),
  baichuan: [
    '【表达】去掉客套和收尾，被问什么答什么。',
    '中文短句，不先声明再动手。',
  ].join('\n'),
};

/** 从 provider 字符串里认厂商。认不出来返回空串（不加变体）。 */
/** @param {string} provider @returns {string} */
export function providerFamily(provider) {
  const p = String(provider || '').toLowerCase();
  if (!p) return '';
  if (p.includes('anthropic') || p.includes('claude')) return 'anthropic';
  if (p.includes('openai') || p.includes('gpt') || p.includes('o1') || p.includes('o3')) return 'openai';
  if (p.includes('google') || p.includes('gemini')) return 'google';
  if (p.includes('qwen') || p.includes('tongyi') || p.includes('dashscope') || p.includes('aliyun')) return 'qwen';
  if (p.includes('kimi') || p.includes('moonshot')) return 'kimi';
  if (p.includes('glm') || p.includes('zhipu') || p.includes('bigmodel')) return 'glm';
  if (p.includes('doubao') || p.includes('bytedance') || p.includes('volc')) return 'doubao';
  if (p.includes('ernie') || p.includes('wenxin') || p.includes('baidu')) return 'ernie';
  if (p.includes('hunyuan') || p.includes('tencent')) return 'hunyuan';
  if (p.includes('minimax') || p.includes('abab')) return 'minimax';
  if (p.includes('grok') || p.includes('xai')) return 'grok';
  if (p.includes('mistral') || p.includes('mixtral')) return 'mistral';
  if (p.includes('yi') || p.includes('01ai') || p.includes('lingyi')) return 'yi';
  if (p.includes('spark') || p.includes('xinghuo') || p.includes('iflytek')) return 'spark';
  if (p.includes('step') || p.includes('stepfun')) return 'step';
  if (p.includes('baichuan')) return 'baichuan';
  return '';
}
/**
 * @param {string} provider - 形如 "deepseek" / "anthropic" / "openai"
 * @returns {string} 追加到注入文本末尾的变体段；不需要时返回空串
 */
export function providerVariant(provider) {
  const fam = /** @type {keyof typeof VARIANTS} */ (providerFamily(provider));
  return fam ? (VARIANTS[fam] || '') : '';
}

/* 全部已支持家族清单（数据驱动测试用）：以后新增家族只需在 VARIANTS 加一条，
   回归测试会自动遍历，不必再手写新断言。 */
export const FAMILY_IDS = Object.keys(VARIANTS);
