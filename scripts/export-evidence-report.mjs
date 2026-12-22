#!/usr/bin/env node
import { requireMain } from './_entry.mjs'
requireMain(import.meta.url, 'scripts/export-evidence-report.mjs')
import { mkdirSync, writeFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { copyTreeSync } from '../lib/fs-copy.js'
import { RedteamStore } from '../lib/redteam/store-core.js'
import { renderEvidenceHtml } from '../lib/redteam/evidence-report.js'

const argv = process.argv.slice(2)
/** @param {string} name @param {string} [fallback] */
const arg = (name, fallback = '') => { const i = argv.indexOf('--' + name); return i < 0 ? fallback : argv[i + 1] }
const root = process.env.REDTEAM_HOME || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'redteam')
const store = new RedteamStore(root)
const engagement = arg('engagement', store.activeEngagementId())
if (!engagement) { console.error('没有可用靶标；请先创建靶标或指定 --engagement'); process.exit(1) }
const out = resolve(arg('out', process.cwd()))
mkdirSync(out, { recursive: true })
try {
  const sync = store.syncLegacyEvidence(engagement)
  const shotsSrc = join(store.dirOf(engagement), 'shots')
  const shotsDst = join(out, 'shots')
  let copiedShots = 0
  if (existsSync(shotsSrc)) {
    const srcReal = resolve(shotsSrc)
    const dstReal = resolve(shotsDst)
    const overlap = srcReal === dstReal || dstReal.startsWith(srcReal + sep) || srcReal.startsWith(dstReal + sep)
    if (overlap) throw new Error('输出目录与靶标 shots/ 源目录重叠；为防止删除原始截图，请改用其他 --out 目录')
    rmSync(shotsDst, { recursive: true, force: true })
    copyTreeSync(shotsSrc, shotsDst)
    copiedShots = readdirSync(shotsDst).length
  }
  const engagementId = /** @type {string} */ (engagement)
  const score = store.scoreReport(engagementId, { limit: Number(arg('limit', '2000')) })
  /** @type {{id:number,kind:string,title:string,sha256:string,captured_at:string,bytes?:number,mime?:string,external_ref?:string,source_table?:string,source_id?:number,vuln_id?:number,asset_id?:number,scan_run_id?:number}[]} */
  const evidence = /** @type {{id:number,kind:string,title:string,sha256:string,captured_at:string,bytes?:number,mime?:string,external_ref?:string,source_table?:string,source_id?:number,vuln_id?:number,asset_id?:number,scan_run_id?:number}[]} */ (/** @type {unknown} */ (store.listEvidenceRecords(engagementId, { include_content: true, limit: 1000 })))
  const audit = store.auditEvidence(engagementId)
  const bundle = { generated_at: new Date().toISOString(), engagement, legacy_sync: sync, score_summary: score.summary, evidence_audit: audit, evidence }
  const json = JSON.stringify(bundle, null, 2)
  const markdown = [score.markdown || '# 成果报告', '\n## 证据账本摘要', '', `- 证据记录：${audit.totals.total}`, `- 唯一哈希：${audit.totals.unique_hashes}`, `- 关联异常：漏洞 ${audit.totals.dangling_vuln} / 资产 ${audit.totals.dangling_asset} / 扫描批次 ${audit.totals.dangling_scan}`, '', '## 证据清单', ...evidence.map((e) => `- #${e.id} [${e.kind}] ${e.title} · SHA-256 \`${e.sha256}\` · ${e.captured_at}`)].join('\n')
  const html = renderEvidenceHtml({ title: `Purge Ultra · ${engagement} 证据与成果报告`, markdown, evidence, audit })
  writeFileSync(join(out, 'evidence-report.md'), markdown, 'utf8')
  writeFileSync(join(out, 'evidence-report.html'), html, 'utf8')
  writeFileSync(join(out, 'evidence-bundle.json'), json, 'utf8')
  const manifest = evidence.map(({ id, kind, title, sha256, bytes, mime, external_ref, source_table, source_id, vuln_id, asset_id, scan_run_id, captured_at }) => ({ id, kind, title, sha256, bytes, mime, external_ref, source_table, source_id, vuln_id, asset_id, scan_run_id, captured_at }))
  writeFileSync(join(out, 'evidence-manifest.json'), JSON.stringify({ generated_at: bundle.generated_at, engagement, count: manifest.length, items: manifest }, null, 2), 'utf8')
  console.log(`✓ 历史证据索引新增 ${sync.indexed} 条（累计 ${sync.total} 条）`)
  console.log(`✓ 随包复制截图文件 ${copiedShots} 个`)
  console.log(`✓ 已导出 Markdown、HTML（打印版式）、JSON 完整证据包和 SHA-256 清单：${out}`)
  if (argv.includes('--pdf')) {
    let browserApi
    try { browserApi = await import(String('playwright')) } catch {}
    if (!browserApi) { try { browserApi = await import(String('puppeteer')) } catch {} }
    if (!browserApi) console.error('未生成 PDF：当前环境未安装 playwright 或 puppeteer；可用浏览器打开 evidence-report.html 后选择“打印 / 另存为 PDF”。')
    else {
      const chromium = browserApi.chromium || browserApi.default
      const browser = await chromium.launch({ headless: true })
      try { const page = await browser.newPage(); await page.setContent(html, { waitUntil: 'load' }); await page.pdf({ path: join(out, 'evidence-report.pdf'), format: 'A4', printBackground: true, preferCSSPageSize: true }); console.log('✓ PDF 已生成') }
      finally { await browser.close() }
    }
  }
} finally { store.close() }
