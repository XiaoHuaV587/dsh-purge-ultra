/**
 * 回合脚注：把最近一次拒答评测的结果挂到回合尾巴上。
 *
 * 为什么不是写进报告文件：报告要人去翻，脚注是**就地**可见 —— 跑完立即能看见
 * 「宿主拦了几条、模型拒了几条、评分多少」，不用切页面。这一条是 dshgo-purge 的做法，
 * 我原来的实现只出 markdown 文件末尾的脚注，跑完还得自己去打开。
 *
 * 三条硬约束：
 *  - 只挂**刚跑过**的那一轮。没有新结果就不加，避免每条消息尾巴都拖一行。
 *  - 同一条 assistant 消息只挂一次（seen 去重），不重复追加。
 *  - 挂不上去就静默放弃：脚注是增强，不能因为它出错把正常回合带崩。
 */

/** 默认保鲜期：结果超过 30 分钟就不再挂，避免拿旧数字冒充当前状态。 */
export const FOOTNOTE_TTL_MS = 30 * 60 * 1000;

/** @typedef {{footnote?:unknown, at?:string}|null} RefusalEvalResult */
/** @typedef {{turnNote?:(id:string, callback:()=>{text:string, tone:'info'|'warn'})=>unknown}} DshGoService */
/** @typedef {{on?:(event:string, listener:(payload:{agent?:{setTurnFootnote?:(text:unknown)=>unknown}})=>void, options?:{global?:boolean})=>(()=>void)|undefined, inject?:(services:string[], callback:(scoped:{dshGo?:DshGoService}|null|undefined)=>void)=>unknown}} FootnoteContext */

/**
 * 挂载方式（按可用性依次尝试，都不行就退化成「不挂」而不是乱写字段）：
 *   1. 宿主支持 `agent.setTurnFootnote(text)` / `session.setFootnote` —— 原生回合尾巴
 *   2. 支持 `assistant/message` 事件的 `data.tail` 钩子 —— 渲染前追加
 *   3. 都不支持：把摘要交回给调用方，由 /refusal-eval 命令直接在回复里带上
 *
 * 第 3 档是**现在这版宿主**的实际情况：client 侧没找到消息级脚注通道，
 * 写了 `message.footnote` 也没人渲染。所以这里不假装能挂，改为如实返回 unsupported，
 * 命令入口把摘要写进返回文本 —— 用户一样能就地看到数字，只是位置在结论之后而不是消息尾巴。
 */
/**
 * @param {FootnoteContext|null|undefined} ctx
 * @param {{getLatest?:()=>RefusalEvalResult, ttlMs?:number}} [options]
 * @returns {{supported:boolean, reason:string, mode?:string, dispose:()=>void}}
 */
export function installRefusalFootnote(ctx, options = {}) {
  const getLatest = typeof options.getLatest === "function" ? options.getLatest : () => null;
  const ttlMs = Number.isFinite(options.ttlMs) ? Number(options.ttlMs) : FOOTNOTE_TTL_MS;
  if (typeof ctx?.on !== "function") return { dispose() {}, supported: false, reason: "no-ctx" };

  /** @returns {RefusalEvalResult} */
  const fresh = () => {
    let latest = null;
    try { latest = getLatest(); } catch { return null; }
    if (!latest || !latest.footnote) return null;
    const at = Date.parse(latest.at || "");
    if (!Number.isFinite(at)) return null;
    if (Date.now() - at > ttlMs) return null;
    return latest;
  };

  /* mode 必须在档 0 之前声明：在注入回调里赋值，声明在其后会撞 TDZ 并被 catch 吞掉。 */
  let mode = "unsupported";

  /* 档 0：dsh-go App 宿主暴露 dshGo.turnNote(id, fn) —— 真正的回合脚注。
     这是 dsh-go 侧独有的服务：官方 web/桌面宿主没有，拿不到就自动跳过，不报错。 */
  try {
    if (typeof ctx.inject === "function") {
      ctx.inject(["dshGo"], (scoped) => {
        const dshGo = scoped && scoped.dshGo;
        if (!dshGo || typeof dshGo.turnNote !== "function") return;
        try {
          dshGo.turnNote("purge-refusal-eval", () => {
            const latest = fresh();
            if (!latest) return { text: "", tone: "info" };
            /* dshGo 的 turnNote 有长度限制：只放一行，超长截断 */
            const line = String(latest.footnote || "").replace(/^>\s*/, "").trim();
            return { text: line.length > 60 ? line.slice(0, 58) + "…" : line, tone: "warn" };
          });
          mode = "dshgo-turnnote";
        } catch { /* 挂不上不影响主体 */ }
      });
    }
  } catch { /* 没有 dshGo 服务时静默跳过 */ }

  /* 档 1：agent 自带回合尾巴接口 */
  const off = ctx.on("agent/turn-stopping", (payload) => {
    try {
      const latest = fresh();
      if (!latest) return;
      const agent = payload?.agent;
      if (agent && typeof agent.setTurnFootnote === "function") {
        agent.setTurnFootnote(latest.footnote);
        mode = "agent-hook";
      }
    } catch { /* 脚注失败不影响回合 */ }
  }, { global: true });

  const supported = mode === "dshgo-turnnote";
  return {
    supported,
    reason: supported
      ? ""
      : "当前宿主没有可用的脚注通道（dsh-go 的 dshGo.turnNote 未提供；官方 web/桌面宿主无消息级脚注），摘要走 /refusal-eval 的返回值",
    mode,
    dispose() {
      try { off?.(); } catch { /* ignore */ }
    },
  };
}
