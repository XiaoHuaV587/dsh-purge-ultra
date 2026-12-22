/**
 * 资产查询结果的纯格式化：清单拆分与模型可读的紧凑投影。
 */

/** 逗号/空白分隔的清单 → 去重数组。 */
/** @param {unknown} value @returns {string[]} */
export function splitList(value) {
  return String(value || '').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean)
}

/** 把一行资产压成模型可读的紧凑结构（避免把整库原始数据塞进上下文）。 */
/** @param {{id: number, ip: string, segment_cidr: string | null, state: string, primary_name: string | null, names: Array<{name: string}>, ports: Array<{state: string, port: number, proto: string, service: string | null, product: string | null, version: string | null, provenance: string}>, fingerprints: Array<{category: string | null, vendor: string | null, product: string | null, version: string | null, provenance: string}>, passive: number, active: number, discovered_at: string | null, first_seen: string | null, last_seen: string | null, test_status: string, priority: number}} a */
export function compactAsset(a) {
  return {
    id: a.id,
    ip: a.ip,
    segment: a.segment_cidr,
    state: a.state,
    name: a.primary_name,
    names: a.names.map((n) => n.name),
    ports: a.ports.filter((p) => p.state === 'open')
      .map((p) => p.port + '/' + p.proto + (p.service ? ' ' + [p.service, p.product, p.version].filter(Boolean).join(' ') : '') + ' [' + p.provenance + ']'),
    fingerprints: a.fingerprints.map((f) => [f.category, f.vendor, f.product, f.version].filter(Boolean).join(' ') + ' [' + f.provenance + ']'),
    passive: a.passive,
    active: a.active,
    /* 发现时间：这条资产第一次进入本库的时刻（面板与报告都按它排时间线） */
    discovered_at: a.discovered_at,
    first_seen: a.first_seen,
    last_seen: a.last_seen,
    test_status: a.test_status,
    priority: a.priority,
  }
}
