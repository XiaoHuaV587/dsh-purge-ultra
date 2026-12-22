/** Evidence report rendering helpers. Raw evidence is preserved; HTML escaping is presentation-only. */
/** @param {unknown} value @returns {string} */
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (/** @type {string} */ ch) => (
    /** @type {Record<string, string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }))[ch])
}

/** @param {{title?: string, markdown?: string, evidence?: Array<Record<string, any>>, audit?: {totals?: Record<string, number>}}} [options]
 * @returns {string} */
export function renderEvidenceHtml({ title = '红队证据与成果报告', markdown = '', evidence = [], audit = {} } = {}) {
  const rows = evidence.map((item) => `<article class="evidence">
    <h3>#${item.id} · ${escapeHtml(item.title)}</h3>
    <dl><dt>类型</dt><dd>${escapeHtml(item.kind)}</dd><dt>采集时间</dt><dd>${escapeHtml(item.captured_at)}</dd>
    <dt>SHA-256</dt><dd><code>${escapeHtml(item.sha256)}</code></dd><dt>关联</dt><dd>${escapeHtml([item.vuln_id && `vuln:${item.vuln_id}`, item.asset_id && `asset:${item.asset_id}`, item.scan_run_id && `scan:${item.scan_run_id}`, item.source_table && `${item.source_table}:${item.source_id ?? ''}`].filter(Boolean).join(' · ') || '无')}</dd></dl>
    ${item.external_ref ? `<p>引用：<code>${escapeHtml(item.external_ref)}</code></p>` : ''}
    ${item.kind === 'screenshot' && typeof item.external_ref === 'string' && item.external_ref.startsWith('shots/') && !item.external_ref.split('/').includes('..') && !item.external_ref.includes('\\') ? `<img class="shot" src="${escapeHtml(item.external_ref)}" alt="${escapeHtml(item.title)}">` : ''}
    ${item.content != null ? `<pre>${escapeHtml(item.content)}</pre>` : '<p>未内嵌正文，见外部引用。</p>'}
  </article>`).join('\n')
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light}body{font:14px/1.65 system-ui,-apple-system,"Microsoft YaHei",sans-serif;color:#18212f;margin:32px auto;padding:0 24px;max-width:1100px}h1,h2,h3{line-height:1.3}h1{border-bottom:2px solid #263445;padding-bottom:12px}.summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}.metric,.evidence{border:1px solid #ccd3dc;border-radius:8px;padding:14px;margin:14px 0}.metric b{font-size:22px;display:block}dl{display:grid;grid-template-columns:120px 1fr;gap:4px 10px}dt{font-weight:700}dd{margin:0;overflow-wrap:anywhere}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f4f6f8;padding:12px;border-radius:6px;max-height:none}.shot{display:block;max-width:100%;height:auto;margin:12px 0;border:1px solid #ccd3dc;border-radius:6px}code{overflow-wrap:anywhere}.markdown{white-space:pre-wrap;border-top:1px solid #ccd3dc;margin-top:28px;padding-top:18px}.muted{color:#586579}@media print{body{margin:0;max-width:none}.evidence{break-inside:avoid}pre{max-height:none}}
</style></head><body><h1>${escapeHtml(title)}</h1><p class="muted">报告生成时间：${escapeHtml(new Date().toISOString())}</p>
<section class="summary"><div class="metric"><b>${Number(audit?.totals?.total || 0)}</b>证据记录</div><div class="metric"><b>${Number(audit?.totals?.unique_hashes || 0)}</b>唯一哈希</div><div class="metric"><b>${Number(audit?.totals?.dangling_vuln || 0)}</b>失效漏洞关联</div><div class="metric"><b>${Number(audit?.totals?.dangling_asset || 0)}</b>失效资产关联</div></section>
<h2>统一证据账本</h2>${rows || '<p>暂无统一证据记录。</p>'}<h2>成果报告</h2><div class="markdown">${escapeHtml(markdown)}</div></body></html>`
}
