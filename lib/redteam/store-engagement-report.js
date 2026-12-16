/**
 * 靶标成果报告构建器。
 *
 * 只负责按 RedteamStore 已有数据组装 Markdown 与按目标分组结构，不持有数据库句柄、
 * 不直接访问 SQLite，也不修改业务数据。
 */
import { nowIso, slugTarget } from './ip-utils.js'
import { asCidrList, mdCell, mdText } from './store-utils.js'
import { readMeta } from './store-meta.js'

/**
 * @typedef {any} ReportStore
 */
export function createEngagementReportBuilder() {
  return {
    /**
     * 按目标/网段分组的成果报告，供界面展开收起。
     * @param {ReportStore} store
     * @param {any} id
     * @param {{ all?: boolean }} options
     */
    targets(store, id, options = {}) {
      const meta = readMeta(store.metaPathOf(id)) || {}
      const includeAll = options.all === true
      const allVulns = store.listVulns(id, { all: true }).items
      const severityOrder = /** @type {any} */ ({ critical: 0, high: 1, medium: 2, low: 3, info: 4 })
      /** @type {(v: any) => boolean} */
      const isResult = (v) => v.status === 'confirmed' || v.status === 'exploited'
      /** @type {(v: any) => boolean} */
      const isReal = (v) => v.severity === 'critical' || v.severity === 'high' || v.severity === 'medium'
      const vulns = (includeAll ? allVulns : allVulns.filter((/** @type {any} */ v) => isResult(v) && isReal(v)))
        .slice().sort((/** @type {any} */ a, /** @type {any} */ b) => (severityOrder[a.severity] ?? 9) - (severityOrder[b.severity] ?? 9))
      const chain = store.listChain(id)
      const creds = store.listCredentials(id, {})
      const access = store.listAccess(id, {})
      const files = store.listAttackFiles(id, {})

      const targets = new Map()
      const ensure = (/** @type {any} */ key) => {
        if (!targets.has(key)) {
          targets.set(key, { key, label: key, kind: /^\d{1,3}(\.\d{1,3}){3}$/.test(key) ? 'ip' : 'host', segment: '', vulns: [], chain: [], access: [], creds: [], files: [] })
        }
        return targets.get(key)
      }
      /** @param {any} assetId */
      const assetIpOf = (assetId) => {
        if (assetId === null || assetId === undefined) return undefined
        const asset = store.getAsset(id, assetId)
        return asset === undefined ? undefined : asset.ip
      }
      for (const v of vulns) {
        const key = v.asset_ip || (v.target ? slugTarget(v.target) : '未归属目标')
        const group = ensure(key)
        group.vulns.push(v)
        if (group.segment === '' && v.segment_cidr) group.segment = v.segment_cidr
      }
      for (const accessRecord of access) {
        const key = assetIpOf(accessRecord.asset_id) || slugTarget(accessRecord.host)
        const group = ensure(key)
        group.access.push(accessRecord)
        if (group.segment === '') {
          const asset = accessRecord.asset_id === null || accessRecord.asset_id === undefined
            ? undefined
            : store.getAsset(id, accessRecord.asset_id)
          if (asset && asset.segment_cidr) group.segment = asset.segment_cidr
        }
      }
      for (const credential of creds) {
        ensure(assetIpOf(credential.asset_id) || slugTarget(credential.host)).creds.push(credential)
      }
      for (const file of files) {
        ensure(assetIpOf(file.asset_id) || slugTarget(file.target)).files.push(file)
      }
      for (const step of chain) {
        if (step.asset_ip) ensure(step.asset_ip).chain.push(step)
      }

      /** @param {any} v */
      const renderVuln = (v) => {
        const out = []
        out.push(`#### [${(v.severity || 'info').toUpperCase()}] ${v.cve ? v.cve + ' — ' : ''}${v.title || ''}`, '')
        out.push(`- 目标：${v.target || '—'}`)
        out.push(`- 状态：${v.status === 'exploited' ? '已成功利用' : '已验证'} · 置信度：${v.confidence === null || v.confidence === undefined ? '—' : v.confidence} · 发现方式：${v.source || '—'}`)
        out.push(`- 危害与证据：${v.evidence || '—'}`)
        const evidence = store.listHttpEvidence(id, { vuln_id: v.id })
        if (evidence.length) {
          out.push('', '**复现请求（可直接粘贴进 Burp Suite / Yakit）**：', '')
          for (const evidenceRecord of evidence) {
            out.push(`*${evidenceRecord.label || evidenceRecord.method + ' ' + (evidenceRecord.url || '')}*`, '')
            if (evidenceRecord.request) {
              out.push('```http', evidenceRecord.request.replace(/\r/g, '').trim(), '```', '')
            }
            if (evidenceRecord.response) {
              out.push('响应摘要：', '```http', String(evidenceRecord.response).replace(/\r/g, '').trim().slice(0, 2000), '```', '')
            }
          }
        }
        out.push('')
        return out
      }

      const groups = new Map()
      const list = []
      for (const targetGroup of targets.values()) {
        const lines = []
        lines.push(`## ${targetGroup.label}${targetGroup.segment ? '（' + targetGroup.segment + '）' : ''}`, '')
        const bySeverity = /** @type {any} */ ({ critical: 0, high: 0, medium: 0 })
        for (const v of targetGroup.vulns) {
          bySeverity[v.severity] = (bySeverity[v.severity] || 0) + 1
        }
        lines.push(`- 成果：漏洞 ${targetGroup.vulns.length} 个（严重 ${bySeverity.critical} · 高危 ${bySeverity.high} · 中危 ${bySeverity.medium}）· 已控 ${targetGroup.access.length} · 凭据 ${targetGroup.creds.length} · 攻击文件 ${targetGroup.files.length}`, '')
        if (targetGroup.vulns.length) {
          lines.push('### 成果漏洞', '')
          for (const v of targetGroup.vulns) lines.push(...renderVuln(v))
        }
        if (targetGroup.access.length) {
          lines.push('### 已获得权限', '')
          for (const accessRecord of targetGroup.access) {
            lines.push(`- ${accessRecord.host} · ${accessRecord.username || '—'} · ${accessRecord.method || '—'} · ${accessRecord.privilege || '—'} · ${accessRecord.session_ref || ''}`)
          }
          lines.push('')
        }
        if (targetGroup.creds.length) {
          lines.push('### 凭据', '')
          for (const credential of targetGroup.creds) {
            lines.push(`- ${credential.host} · ${credential.username || '—'} · ${credential.secret_type || '—'} · ${credential.privilege || '—'} · ${credential.secret_ref || ''}`)
          }
          lines.push('')
        }
        if (targetGroup.files.length) {
          lines.push('### 攻击文件', '')
          for (const file of targetGroup.files) {
            lines.push(`- \`${file.name}\`（${file.kind}）：${file.description || '—'}｜效果：${file.evidence}｜路径：${file.path}`)
          }
          lines.push('')
        }
        if (targetGroup.chain.length) {
          lines.push('### 攻击链', '')
          for (const step of targetGroup.chain) {
            lines.push(`${step.seq}. [${step.stage}] ${step.title}${step.detail ? ' — ' + step.detail : ''}`)
          }
          lines.push('')
        }
        const entry = {
          key: targetGroup.key,
          label: targetGroup.label,
          kind: targetGroup.kind,
          segment: targetGroup.segment || '未归属',
          stats: {
            vulns: targetGroup.vulns.length,
            bySeverity,
            accesses: targetGroup.access.length,
            credentials: targetGroup.creds.length,
            files: targetGroup.files.length,
            chainSteps: targetGroup.chain.length,
          },
          markdown: lines.join('\n'),
        }
        list.push(entry)
        if (!groups.has(entry.segment)) groups.set(entry.segment, { cidr: entry.segment, targets: [] })
        groups.get(entry.segment).targets.push(entry)
      }
      const grouped = Array.from(groups.values())
        .map((/** @type {any} */ group) => ({
          cidr: group.cidr,
          targets: group.targets.slice().sort((/** @type {any} */ a, /** @type {any} */ b) => b.stats.vulns - a.stats.vulns || a.label.localeCompare(b.label)),
        }))
        .sort((/** @type {any} */ a, /** @type {any} */ b) => a.cidr.localeCompare(b.cidr))
      return {
        generated_at: nowIso(),
        engagement: { id, name: meta.target_name || id, scope: asCidrList(meta.scope_cidrs) },
        groups: grouped,
        targets: list,
        totals: {
          targets: list.length,
          vulns: vulns.length,
          accesses: access.length,
          credentials: creds.length,
          files: files.length,
          filteredOut: allVulns.length - vulns.length,
        },
      }
    },

    /**
     * 生成 Markdown 成果报告。
     * @param {ReportStore} store
     * @param {any} id
     * @param {{ all?: boolean }} options
     */
    report(store, id, options = {}) {
      const meta = readMeta(store.metaPathOf(id)) || {}
      const includeAll = options.all === true
      const chain = store.listChain(id)
      const creds = store.listCredentials(id, {})
      const access = store.listAccess(id, {})
      const allVulns = store.listVulns(id, { all: true }).items
      const severityOrder = /** @type {any} */ ({ critical: 0, high: 1, medium: 2, low: 3, info: 4 })
      /** @type {(v: any) => boolean} */
      const isResult = (v) => v.status === 'confirmed' || v.status === 'exploited'
      /** @type {(v: any) => boolean} */
      const isReal = (v) => v.severity === 'critical' || v.severity === 'high' || v.severity === 'medium'
      const vulns = (includeAll ? allVulns : allVulns.filter((/** @type {any} */ v) => isResult(v) && isReal(v)))
        .slice()
        .sort((/** @type {any} */ a, /** @type {any} */ b) => (severityOrder[a.severity] ?? 9) - (severityOrder[b.severity] ?? 9))
      const filteredOut = allVulns.length - vulns.length

      const lines = /** @type {string[]} */ ([])
      const push = (/** @type {any[]} */ ...xs) => lines.push(...xs)
      const bySeverity = /** @type {any} */ ({ critical: 0, high: 0, medium: 0, low: 0, info: 0 })
      for (const v of vulns) bySeverity[v.severity] = (bySeverity[v.severity] || 0) + 1
      const exploited = vulns.filter((/** @type {any} */ v) => v.status === 'exploited').length

      push(`# 攻防演练成果报告 — ${mdText(meta.target_name) || mdText(id)}`, '')
      push(`- 生成时间：${nowIso()}`)
      push(`- 授权范围：${asCidrList(meta.scope_cidrs).join(', ') || '（未记录）'}`)
      push(`- 成果概览：成果漏洞 ${vulns.length} 个（严重 ${bySeverity.critical} · 高危 ${bySeverity.high} · 中危 ${bySeverity.medium}）· 已成功利用 ${exploited} 个 · 已控制资产 ${access.length} 台 · 已获取凭据 ${creds.length} 条`)
      push('')

      push('## 一、成果漏洞', '')
      if (!vulns.length) {
        push('本次演练暂无可交付的成果漏洞（只收录已验证/已利用且中危及以上的漏洞）。', '')
      } else {
        for (const v of vulns) {
          push(`### [${(v.severity || 'info').toUpperCase()}] ${v.cve ? mdCell(v.cve) + ' — ' : ''}${mdCell(v.title)}`, '')
          push(`- 目标：${mdText(v.target) || '—'}`)
          push(`- 资产：${v.asset_ip || '—'}（${v.segment_cidr || '—'}）`)
          push(`- 状态：${v.status === 'exploited' ? '已成功利用' : '已验证'} · 置信度：${v.confidence === null || v.confidence === undefined ? '—' : v.confidence} · 发现方式：${v.source || '—'}`)
          push(`- 危害与证据：${mdText(v.evidence) || '—'}`)
          const evidence = store.listHttpEvidence(id, { vuln_id: v.id })
          if (evidence.length) {
            push('', '**复现请求（可直接粘贴进 Burp Suite / Yakit）**：', '')
            for (const evidenceRecord of evidence) {
              push(`*${evidenceRecord.label || evidenceRecord.method + ' ' + (evidenceRecord.url || '')}*`, '')
              if (evidenceRecord.request) push('```http', evidenceRecord.request.replace(/\r/g, '').trim(), '```', '')
              if (evidenceRecord.response) {
                push('响应摘要：', '```http', String(evidenceRecord.response).replace(/\r/g, '').trim().slice(0, 2000), '```', '')
              }
            }
          }
          push('')
        }
      }

      push('## 二、攻击链', '')
      if (chain.length) {
        for (const step of chain) {
          push(`${step.seq}. **[${mdText(step.stage)}] ${mdText(step.title)}**`)
          if (step.asset_ip) push(`   - 资产：${step.asset_ip}`)
          if (step.vuln_title || step.vuln_cve) {
            push(`   - 漏洞：${step.vuln_cve ? mdText(step.vuln_cve) + ' ' : ''}${mdText(step.vuln_title)}`)
          }
          if (step.detail) push(`   - 说明：${mdText(step.detail)}`)
          if (step.evidence_ref) push(`   - 证据：${mdText(step.evidence_ref)}`)
        }
      } else {
        push('（未记录攻击链步骤）')
      }
      push('')

      push('## 三、已获得权限与凭据', '')
      if (access.length) {
        push('| 主机 | 账号 | 方式 | 权限 | 证据 |', '| --- | --- | --- | --- | --- |')
        for (const accessRecord of access) {
          push(`| ${mdCell(accessRecord.host)} | ${mdCell(accessRecord.username) || '—'} | ${mdCell(accessRecord.method) || '—'} | ${mdCell(accessRecord.privilege) || '—'} | ${mdCell(accessRecord.session_ref) || '—'} |`)
        }
      } else {
        push('（未获得可用访问）')
      }
      push('')
      if (creds.length) {
        push('| 主机 | 账号 | 类型 | 权限 | 引用 |', '| --- | --- | --- | --- | --- |')
        for (const credential of creds) {
          push(`| ${mdCell(credential.host)} | ${mdCell(credential.username) || '—'} | ${mdCell(credential.secret_type) || '—'} | ${mdCell(credential.privilege) || '—'} | ${mdCell(credential.secret_ref) || '—'} |`)
        }
      } else {
        push('（未获取凭据）')
      }
      push('')

      push('## 四、修复建议', '')
      const adviceTexts = []
      if (vulns.some((/** @type {any} */ v) => v.cve)) {
        adviceTexts.push('按上方 CVE 编号优先修补受影响组件，建立组件版本基线并纳入补丁管理。')
      }
      if (access.some((/** @type {any} */ a) => a.method === 'webshell' || a.method === 'rce' || a.method === 'upload')) {
        adviceTexts.push('收紧文件上传与命令执行面：上传目录禁止执行、白名单校验、最小权限运行 Web 进程。')
      }
      if (access.some((/** @type {any} */ a) => a.method === 'vnc' || a.method === 'rdp' || a.method === 'ssh')) {
        adviceTexts.push('收敛远程管理暴露面（VNC/RDP/SSH 不暴露公网），强制强口令与多因子认证。')
      }
      if (creds.some((/** @type {any} */ c) => c.secret_type === 'connection-string')) {
        adviceTexts.push('禁止通过接口/配置泄露数据库连接串，密钥统一纳入密钥管理并对接口做鉴权。')
      }
      adviceTexts.push('对本次涉及的接口做统一鉴权与越权校验，建立接口资产台账与自动化回归测试。')
      push(...adviceTexts.map((text, index) => `${index + 1}. ${text}`), '')

      if (filteredOut > 0 && !includeAll) {
        push(`> 本报告只收录已验证/已利用且中危以上的成果漏洞；另有 ${filteredOut} 条待验证、误报或低危/信息级记录未纳入（可在「漏洞战果」页面查看）。`)
        push('')
      }

      return {
        markdown: lines.join('\n'),
        generated_at: nowIso(),
        stats: {
          results: vulns.length,
          bySeverity,
          exploited,
          filteredOut,
          accesses: access.length,
          credentials: creds.length,
          chainSteps: chain.length,
        },
      }
    },
  }
}
