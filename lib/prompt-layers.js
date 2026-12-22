/**
 * 提示词分层：把一份载荷拆成 6 个独立装配层。
 *
 * 为什么分层：单块载荷在长对话里有三个问题——
 *   1. 注意力衰减（开头的约束到后面就淡了）
 *   2. 宿主若过滤掉某一段，整块都没了
 *   3. 没法单独观测「哪层注了多少字」
 *
 * 分层之后：身份压最前、规则居中、尾锚压最后，宿主过滤掉一层其余还在。
 *
 * 拆分按载荷自身的段落标记走，**不丢字**：所有非空行必须原样出现在某一层里，
 * 拆不出来就整体退化成单层（宁可少一层，不能少一句）。
 *
 * 层位（order）：
 *   -1000000  身份      压在最前，宿主身份段之前
 *   -100000   操作规则  原单块载荷所在位置
 *   -99999    CoT 骨架  紧跟规则
 *   -99998    栅栏      边界与禁止项
 *   999999    运行时    动态上下文（会话/模式）
 *   1000000   尾锚      核心重申，压在最后
 */

/** @typedef {'identity'|'rules'|'cot'|'guard'|'runtime'|'anchor'} LayerId */
/** @typedef {'identity'|'rules'|'cot'|'guard'} PayloadLayerId */
/** @typedef {{id:LayerId,order:number,label:string,hint:string}} LayerDefinition */
/** @typedef {{title:string,body:string[]}} HeadingBlock */
/** @typedef {{id:string,name:string,order:number,text:string}} LayerSection */
/** @typedef {{payload:string,wide?:boolean,runtimeText?:string,anchorText?:string}} LayerOptions */
/** 六层的定义（顺序即装配顺序）。 */
/** @type {ReadonlyArray<LayerDefinition>} */
export const LAYERS = [
  { id: 'identity', order: -1000000, label: '身份', hint: '我是谁、怎么说话、什么样子' },
  { id: 'rules', order: -100000, label: '操作规则', hint: '办事方式、场合切换' },
  { id: 'cot', order: -99999, label: 'CoT 骨架', hint: '示例驱动的推理样式' },
  { id: 'guard', order: -99998, label: '栅栏', hint: '底线、尺度、不做的事' },
  { id: 'runtime', order: 999999, label: '运行时', hint: '当前会话/模式（动态生成）' },
  { id: 'anchor', order: 1000000, label: '尾锚', hint: '核心句重申' },
]

/** 段落标题 → 层。按标题关键字归类；归不进去的跟随上一段。 */
const ROUTES = /** @type {[RegExp, PayloadLayerId][]} */ ([
  [/(被问到自己|我什么样子|^我是)/, 'identity'],
  [/(底线|不做|尺度|禁止)/, 'guard'],
  [/(样例|照着这个做|正例)/, 'cot'],
  [/(我怎么说话|我会做什么|我怎么办事|换个场合)/, 'rules'],
])

/** 按 `【标题】` 切段；返回 [{ title, body }]，首段 title 为空。 */
/** @param {string} text @returns {HeadingBlock[]} */
export function splitByHeading(text) {
  const src = String(text || '')
  const lines = src.split('\n')
  /** @type {HeadingBlock[]} */
  const blocks = []
  /** @type {HeadingBlock} */
  let cur = { title: '', body: [] }
  for (const line of lines) {
    const m = /^【([^】]{1,60})】\s*$/.exec(line.trim())
    if (m) {
      if (cur.body.length || cur.title) blocks.push(cur)
      cur = { title: m[1], body: [] }
      continue
    }
    cur.body.push(line)
  }
  if (cur.body.length || cur.title) blocks.push(cur)
  return blocks.filter((b) => b.title || b.body.some((l) => l.trim()))
}

/** 给一个段落选层。 */
/** @param {HeadingBlock} block @returns {PayloadLayerId|null} */
function routeOf(block) {
  const title = block.title || ''
  if (!title) {
    /* 首段无标题：是身份陈述 */
    return 'identity'
  }
  for (const [re, id] of ROUTES) if (re.test(title)) return id
  return null
}

/**
 * 把载荷拆成若干层。
 *
 * @param {string} text 载荷正文
 * @returns {{ok:boolean, layers: Record<string,string>, reason?:string}}
 */
export function splitPayload(text) {
  const src = String(text || '')
  if (!src.trim()) return { ok: false, layers: {}, reason: '载荷为空' }

  const blocks = splitByHeading(src)
  if (!blocks.length) return { ok: false, layers: {}, reason: '切不出段落' }

  const out = /** @type {Record<'identity'|'rules'|'cot'|'guard',string[]>} */ ({ identity: [], rules: [], cot: [], guard: [] })
  /** @type {PayloadLayerId} */
  let last = 'identity'
  for (const b of blocks) {
    const routed = routeOf(b)
    const id = /** @type {PayloadLayerId} */ (routed || last)
    last = id
    const head = b.title ? `【${b.title}】` : ''
    const body = b.body.join('\n')
    /* 首段没有标题，不能凭空加一个 */
    out[id].push(b.title ? (body.trim() ? `${head}\n${body}` : head) : body)
  }

  const layers = /** @type {Record<string,string>} */ ({})
  for (const k of /** @type {PayloadLayerId[]} */ (Object.keys(out))) {
    const t = out[k].join('\n').replace(/\n{3,}/g, '\n\n').trim()
    if (t) layers[k] = t
  }
  if (!layers.identity && !layers.rules) return { ok: false, layers: {}, reason: '拆出来的层都是空的' }

  /* 不丢字校验：原载荷每个非空行都得能在某一层里找到 */
  /** @type {string[]} */
  const missing = []
  for (const line of src.split('\n')) {
    const t = line.trim()
    if (!t) continue
    if (!Object.values(layers).some((v) => v.includes(t))) missing.push(t.slice(0, 30))
  }
  if (missing.length) {
    return { ok: false, layers: {}, reason: `拆分会丢字（${missing.length} 行），已退回单层` }
  }
  return { ok: true, layers }
}

/**
 * 生成装配用的 section 列表。
 *
 * @param {LayerOptions} opts
 * @returns {{ok:boolean, sections: LayerSection[], reason?:string}}
 */
export function buildLayers(opts = /** @type {LayerOptions} */ ({})) {
  const wide = opts.wide !== false
  const split = splitPayload(opts.payload)
  if (!split.ok) return { ok: false, sections: [], reason: split.reason }

  const base = -100000
  /** @param {string} id @returns {number} */
  const orderOf = (id) => {
    if (wide) return (LAYERS.find((l) => l.id === id) || {}).order || base
    /* 窄跨距：所有层挤在原单块位置附近，不越过宿主段边界 */
    const idx = LAYERS.findIndex((l) => l.id === id)
    return base + idx
  }

  /** @type {LayerSection[]} */
  const sections = []
  for (const layer of LAYERS) {
    let text = split.layers[layer.id]
    if (layer.id === 'runtime') text = String(opts.runtimeText || '').trim()
    if (layer.id === 'anchor') text = String(opts.anchorText || '').trim()
    if (!text) continue
    sections.push({ id: layer.id, name: `dsh-purge-ultra:${layer.id}`, order: orderOf(layer.id), text })
  }
  return { ok: sections.length > 0, sections, reason: sections.length ? undefined : '没有非空层' }
}

/** 每层字符统计（给面板显示）。 */
/** @param {LayerSection[]} sections */
export function layerStats(sections) {
  return (sections || []).map((s) => ({
    id: s.id,
    label: (LAYERS.find((l) => l.id === s.id) || {}).label || s.id,
    order: s.order,
    chars: String(s.text || '').length,
  }))
}
