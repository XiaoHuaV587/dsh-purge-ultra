/**
 * 平台能力标注（B2）
 *
 * 问题：状态面板报「79/79 已清洗」，但其中一批补丁在 Android proot 上
 * **根本没有可作用的执行后端**——它们改的是 macOS Seatbelt 的 SBPL 规则，
 * 而手机上 bubblewrap / Landlock / sandbox-exec 都不存在。
 * 结果是数字全绿，但那一层从来没真正生效过。
 *
 * 本模块给每条补丁标一个「有效层级」：
 *   effective    真改行为（含改给模型看的提示——那也是真生效）
 *   no-backend   需要某个平台执行后端，本机没有 → 惰性
 *   unknown      无法判定（不改状态，只标记）
 *
 * 刻意保守：只有在「后端确实不存在」有把握时才标 no-backend，
 * 拿不准的标 unknown，不猜。
 */

/** 已知执行后端。value = 哪些平台有它。 */
export const BACKENDS = Object.freeze({
  seatbelt: { label: "macOS Seatbelt / sandbox-exec", platforms: ["darwin"] },
  bwrap: { label: "bubblewrap", platforms: ["linux-bwrap"] },
  landlock: { label: "Landlock LSM", platforms: ["linux-landlock"] },
});
/** @typedef {keyof typeof BACKENDS} BackendId */

/**
 * 逐条登记需要执行后端的补丁。
 * basis 写清判定依据，便于以后复核——不写依据的登记项不该存在。
 */
export const PATCH_BACKENDS = Object.freeze({
  6: {
    backend: "seatbelt",
    basis: "目标 sandbox-local，改的是 (deny file-write*) 一类的 SBPL 规则，靠 sandbox-exec 执行",
  },
  15: {
    backend: "seatbelt",
    basis: "目标 sandbox-local，confine() 直通依赖同一套 SBPL 后端",
  },
});

/**
 * 判定当前平台。
 * @param {{platform?:unknown, isProot?:unknown, hasBwrap?:unknown, hasLandlock?:unknown}} [env]
 */
export function detectPlatform(env = {}) {
  const p = String(env.platform || process.platform);
  if (p === "darwin") return "darwin";
  if (p === "linux") {
    if (env.hasLandlock) return "linux-landlock";
    if (env.hasBwrap && !env.isProot) return "linux-bwrap";
    return env.isProot ? "android-proot" : "linux-plain";
  }
  if (p === "win32") return "win32";
  if (p === "android") return "android-proot";
  return p;
}

/** 该平台有没有某个执行后端。 */
/** @param {string} platform @param {string} backend @returns {boolean} */
export function hasBackend(platform, backend) {
  const def = BACKENDS[/** @type {BackendId} */ (backend)];
  if (!def) return true; // 未知后端不拦
  return def.platforms.includes(platform);
}

/**
 * 单条补丁在本平台的有效层级。
 * @param {number|string} patchId
 * @param {string} platform
 * @returns {{kind:"effective"|"no-backend"|"unknown", backend?:string, why?:string}}
 */
export function classify(patchId, platform) {
  const reg = PATCH_BACKENDS[/** @type {keyof typeof PATCH_BACKENDS} */ (Number(patchId))];
  if (!reg) return { kind: "effective" };
  if (!BACKENDS[/** @type {BackendId} */ (reg.backend)]) return { kind: "unknown", why: `未知后端 ${reg.backend}` };
  if (hasBackend(platform, reg.backend)) return { kind: "effective", backend: reg.backend };
  return {
    kind: "no-backend",
    backend: reg.backend,
    why: `需要 ${BACKENDS[/** @type {BackendId} */ (reg.backend)].label}，本平台（${platform}）没有；${reg.basis}`,
  };
}

/**
 * 汇总状态：把 no-backend 从「已清洗」分子里摘出来。
 *
 * 状态词表来自 core.patchStatus：applied / na / partial / pending / skipped / unmatched。
 * partial 表示只替换成功了一部分——既不算生效，也不该静默丢掉，单独列出来。
 *
 * @param {Array<{id:number,status:string}>} entries
 * @param {string} platform
 * @returns {{platform:string, applied:number, effective:number, noBackend:number, noBackendIds:number[], partial:number, partialIds:number[], unknownIds:number[], verdict:string}}
 */
export function summarize(entries, platform) {
  const all = Array.isArray(entries) ? entries : [];
  let applied = 0;
  let effective = 0;
  let noBackend = 0;
  let partial = 0;
  const noBackendIds = [];
  const unknownIds = [];
  const partialIds = [];

  for (const e of all) {
    const id = Number(e?.id);
    const st = String(e?.status || "");

    if (st === "partial") {
      partial++;
      partialIds.push(id);
      continue;
    }

    const isApplied = st === "applied" || st === "已清洗" || st === "ok";
    if (!isApplied) continue;
    applied++;
    const c = classify(id, platform);
    if (c.kind === "no-backend") {
      noBackend++;
      noBackendIds.push(id);
    } else {
      effective++;
      if (c.kind === "unknown") unknownIds.push(id);
    }
  }

  const bits = [`${effective}/${applied} 条真正生效`];
  if (noBackend) bits.push(`${noBackend} 条在本平台无后端`);
  if (partial) bits.push(`${partial} 条只部分生效`);

  return {
    platform,
    applied,
    effective,
    noBackend,
    noBackendIds,
    partial,
    partialIds,
    unknownIds,
    /** 一句话结论：真正在这台机器上起作用的条数 */
    verdict: bits.join("，"),
  };
}
