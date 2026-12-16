/**
 * RedTeam 资产库核心（无 Cordis 依赖）
 *
 * 这里只做三件事：靶标工作区（目录 + 元数据）、SQLite 事实库（schema/写入/查询）、
 * 提示词与技能库的文件读写。Cordis 插件壳在 ./index.js，命令行壳在 ../bin/cli.mjs；
 * 两者共用本模块，保证「界面看到的」「智能体查到的」「命令行验的」是同一份实现。
 */
import { DatabaseSync } from 'node:sqlite'

import { connect as tcpConnect } from 'node:net'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import {
  mkdirSync, readFileSync, writeFileSync, appendFileSync, readdirSync, existsSync, rmSync, statSync,
  copyFileSync, renameSync, unlinkSync, realpathSync,
} from 'node:fs'
import { join, basename, dirname, isAbsolute, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
/* 主动扫描 / 知识库批量导入：都是新能力，独立模块，主文件只做 op 转发 */
import { tcpScan, persistScan, resolveTargets, SCAN_LIMITS } from './active-scan.js'
import { assertActiveProbeAuth } from './engagement-auth.js'
import { importPocs } from './poc-import.js'
import { encryptSecret, decryptRow } from './cred-crypto.js'
import { normalizeCveId, normalizeConfidence, assessVulnerability, parseNucleiJsonl, parseSarif } from './vuln-analysis.js'

/* ── 拆分出去的模块（对外 API 不变：下面把它们原样再导出一次）──────────────
   动机是"一个文件 5600 行、改表结构要翻过 500 行计分逻辑"：
   · ip-utils.js    IP / 网段 / slug / 时间戳等纯函数；
   · schema.js      两张表的 DDL 与两处增量迁移；
   · validate.js    写库前的校验与规范化（路径穿越、非法枚举）；
   · score-rules.js 计分口径与默认得分点（面板/报告/攻击链共用的唯一实现）。 */
import {
  ipToInt, cidrOf, isIpv6, expandIpv6, scopeOfIp, slugify, legacySlugify, slugTarget, slugPoc,
  defaultPocFilename, nowIso,
} from './ip-utils.js'
import {
  buildHttpRequest, buildCurlCommand, parseCurl, commandKind, parseTarget, fillTemplate,
} from './report-replay.js'
import {
  DDL, KNOWLEDGE_DDL, ASSET_FTS_DDL, POC_FTS_DDL, HAS_FTS5,
  POC_CATEGORIES, pocCategoryName, guessPocCategory,
  migrate, migrateKnowledge,
  SCOPE_SQL,
  LEGACY_STAGE_MAP,
} from './schema.js'
import {
  WEBSHELL_TYPES, WEBSHELL_STATUSES, normalizeShellType, normalizeShellStatus, assertPathWithin,
} from './validate.js'
import {
  TUNNEL_ENTRY_KINDS, tunnelIsLegit, ACCOUNT_POINT_CODES, SERVICE_CAPPED_POINT_CODES,
  parseTargetPort, scoreServiceKey, serviceLabel, applyScoreCaps, scoreCapReasonText,
  serviceCapReason, evaluateScoreBoard, loadScoreMeta, loadAssetNames, hitPointsOf,
  scorePointKey,
  scoreMultiplierOf, SENSITIVE_DATA_MIN_ROWS, parseRowCount, formatRows,
  DEDUP_SCOPES, SCORE_GENERAL_RULES, SCORE_GROUPS, DEFAULT_SCORE_POINTS, scoreConfirmOf, SCORE_CONFIRM,
  /* 内部辅助：原本就是 core.js 里的模块级函数，拆分后由 score-rules.js 提供 */
  normalizePort, targetAuthority, systemKeyOf, pickBestHit, legacyCapGroup, targetHasIpv6Host,
} from './score-rules.js'
import {
  platformSummary, savePlatformConfig, assignToolkitFolder, loadPlatformConfig, nucleiTemplatesDirOf,
} from './platform-config.js'
import {
  normalizePointValue, targetKey, parseJson, normGained, clampLimit,
  isSafeUrl, safeUrl, mdCell, mdText, asCidrList,
} from './store-utils.js'
import { readMeta, atomicWrite, writeMeta } from './store-meta.js'
import {
  OLD_LEGACY_CODES, migrateCredentialSecrets,
} from './store-migrate.js'
import { openEngagementDatabase, closeStoreDatabases } from './store-connection.js'
import {
  normalizeAssetIp, normalizeAssetName, cidrContaining,
} from './store-asset-normalize.js'
import {
  ROLE_TITLES, SEVERITIES, VULN_STATUSES, POC_KINDS, POC_SOURCES,
  DEFAULT_STAGES, POINT_STAGE_OVERRIDE, POINT_SHORT_NAME, VALID_STAGE_CODES,
} from './store-metadata-data.js'
import {
  createCoordinationTask as createCoordinationTaskRecord,
  getCoordinationTask as getCoordinationTaskRecord,
  updateCoordinationTask as updateCoordinationTaskRecord,
  syncCoordinationSubagentEnd as syncCoordinationSubagentEndRecord,
  listCoordinationTaskEvents as listCoordinationTaskEventsRecord,
  listCoordinationTasks as listCoordinationTasksRecord,
} from './store-coordination.js'
import { scoreStageOf } from './store-stage.js'
export { scoreStageOf }
import {
  listPocHistory as listPocHistoryRecord,
  listPocUsage as listPocUsageRecord,
  listPocReferences as listPocReferencesRecord,
  searchPocs as searchPocsRecord,
  pocCodeSet as pocCodeSetRecord,
  pocStats as pocStatsRecord,
} from './store-poc-query.js'
import { listEvidenceRecords as listEvidenceRecordsRecord } from './store-evidence-query.js'
import { verifyEvidenceSnapshot } from './store-evidence-integrity.js'
import { collectEvidenceAuditSnapshot as collectEvidenceAuditSnapshotRecord } from './store-evidence-audit.js'
import { collectConsoleDigest } from './store-dashboard-query.js'
import {
  countScoreReportCandidates,
  listScoreReportRows,
  countExcludedScoreHits,
  assetScopesByIds,
} from './store-report-query.js'
import {
  buildVulnFilter,
  countVulns,
  listVulnRows,
  listVulnEvidence,
  listVulnObservations,
  listVulnStatusHistory,
  collectVulnStats,
} from './store-vuln-query.js'
import {
  discoveryTimeline as queryDiscoveryTimeline,
  collectCoreStats,
  listSegmentRows,
  buildAssetFilter,
  loadAssetChildren,
  loadAssetObservations,
  loadAssetEdges,
  projectAssetGraph,
  buildAssetRow,
} from './store-asset-query.js'
import {
  DEFAULT_PROMPTS,
  LEGACY_PROMPT_HASHES,
  ROLE_ORDER,
  PLANNER_ROLE,
  promptManifestPathOf as promptManifestPath,
  readPromptManifest as readPromptManifestRecord,
  writePromptManifest as writePromptManifestRecord,
  refreshDefaultPrompts as refreshDefaultPromptRecord,
  listPrompts as listPromptRecords,
  resetPrompts as resetPromptRecords,
  savePrompt as savePromptRecord,
} from './store-prompts.js'
import { assertImportSource } from './store-import-source.js'
import { createAccessAssetOperations } from './store-access-assets.js'
import { createWebEvidenceOperations } from './store-web-evidence.js'
import { createHitTraceCollector } from './store-hit-trace.js'
import { createScoreChainReader } from './store-score-chain.js'
import { createScoreReportBuilder } from './store-score-report.js'
import { createSessionProbe } from './store-session-probe.js'
import { createActiveTests } from './store-active-tests.js'
import { buildAttackGraph } from './store-attack-graph.js'
import { createVulnerabilityOperations } from './store-vulnerabilities.js'
import { createPocWriteOperations } from './store-poc-write.js'
import { createEngagementReportBuilder } from './store-engagement-report.js'
import { createTemplateIndex } from './store-template-index.js'
import { createScorePointSeeder } from './store-score-point-seed.js'
import { createScoreBoardQuery } from './store-score-board-query.js'
import { createScoreHitWriter } from './store-score-hit-write.js'
import { createScorePointAdmin } from './store-score-point-admin.js'
import {
  shotsDirOf as shotsDir,
  addShot as addShotRecord,
  listShots as listShotRecords,
  shotUrlOf as shotUrl,
  deleteShot as deleteShotRecord,
  readShot as readShotRecord,
  representativeShots as representativeShotRecords,
  attackFilesDirOf as attackFilesDir,
  addAttackFile as addAttackFileRecord,
  listAttackFiles as listAttackFileRecords,
  attackFileTree as attackFileTreeRecords,
  readAttackFile as readAttackFileRecord,
} from './store-evidence-files.js'

const accessAssets = createAccessAssetOperations({
  encryptSecret,
  decryptRow,
  tunnelEntryKinds: TUNNEL_ENTRY_KINDS,
  tunnelIsLegit,
})
const webEvidence = createWebEvidenceOperations()
const hitTraceCollector = createHitTraceCollector({
  decryptRow,
  tunnelIsLegit,
  accountPointCodes: ACCOUNT_POINT_CODES,
})
const scoreChainReader = createScoreChainReader({
  clampLimit,
  loadScoreMeta,
  loadAssetNames,
  hitPointsOf,
  evaluateScoreBoard,
  normalizePort,
  parseTargetPort,
  serviceLabel,
  scoreCapReasonText,
  scoreStageOf,
  tunnelIsLegit,
  TUNNEL_ENTRY_KINDS,
  SCOPE_SQL,
  LEGACY_STAGE_MAP,
})
const scoreReportBuilder = createScoreReportBuilder({
  readMeta,
  clampLimit,
  countScoreReportCandidates,
  listScoreReportRows,
  assetScopesByIds,
  countExcludedScoreHits,
  loadScoreMeta,
  loadAssetNames,
  hitPointsOf,
  scorePointKey,
  evaluateScoreBoard,
  hitTraceCollector,
  parseCurl,
  parseTarget,
  scoreConfirmOf,
  commandKind,
  buildCurlCommand,
  fillTemplate,
  buildHttpRequest,
  scoreStageOf,
  serviceLabel,
  representativeShotRecords,
  SCOPE_SQL,
})
const sessionProbe = createSessionProbe({
  tcpConnect,
  tunnelEntryKinds: TUNNEL_ENTRY_KINDS,
  tunnelIsLegit,
  safeUrl,
  nowIso,
})
const activeTestsReader = createActiveTests({
  clampLimit,
  scopeSql: SCOPE_SQL,
  nowIso,
})
const vulnerabilityOperations = createVulnerabilityOperations({
  createHash,
  nowIso,
  normGained,
  normalizeCveId,
  normalizeConfidence,
  assessVulnerability,
  parseNucleiJsonl,
  parseSarif,
  buildVulnFilter,
  countVulns,
  listVulnRows,
  listVulnEvidence,
  listVulnObservations,
  listVulnStatusHistory,
  collectVulnStats,
})
const pocWriteOperations = createPocWriteOperations({
  hasFts5: HAS_FTS5,
  pocCategories: POC_CATEGORIES,
  slugPoc,
  defaultPocFilename,
  nowIso,
  listPocHistory: listPocHistoryRecord,
  listPocUsage: listPocUsageRecord,
  listPocReferences: listPocReferencesRecord,
})
const engagementReportBuilder = createEngagementReportBuilder()
const templateIndex = createTemplateIndex()
const scorePointSeeder = createScorePointSeeder({
  defaultScorePoints: DEFAULT_SCORE_POINTS,
  legacyCodes: OLD_LEGACY_CODES,
  nowIso,
})
const scoreBoardQuery = createScoreBoardQuery({
  normalizePort, parseTargetPort, serviceLabel, scoreCapReasonText,
  serviceCapReason, evaluateScoreBoard, loadAssetNames, hitPointsOf, scorePointKey,
  SCORE_GROUPS, representativeShots: representativeShotRecords,
})
const scoreHitWriter = createScoreHitWriter({
  normalizePort, parseTargetPort, nowIso, scoreMultiplierOf, parseRowCount,
  SENSITIVE_DATA_MIN_ROWS, formatRows, serviceCapReason,
})
const scorePointAdmin = createScorePointAdmin({ nowIso, normalizePointValue })

/* 再导出：core.js 的对外导出面与拆分前完全一致（调用方零改动） */
export {
  ipToInt, cidrOf, isIpv6, expandIpv6, scopeOfIp, slugify, slugTarget, slugPoc,
  defaultPocFilename, nowIso,
  DDL, KNOWLEDGE_DDL, ASSET_FTS_DDL, POC_FTS_DDL, HAS_FTS5,
  POC_CATEGORIES, pocCategoryName, guessPocCategory,
  migrate, migrateKnowledge,
  WEBSHELL_TYPES, WEBSHELL_STATUSES, normalizeShellType, normalizeShellStatus, assertPathWithin,
  TUNNEL_ENTRY_KINDS, tunnelIsLegit, ACCOUNT_POINT_CODES, SERVICE_CAPPED_POINT_CODES,
  parseTargetPort, scoreServiceKey, serviceLabel, applyScoreCaps, scoreCapReasonText,
  serviceCapReason, evaluateScoreBoard, loadScoreMeta, loadAssetNames, hitPointsOf,
  scorePointKey,
  scoreMultiplierOf, SENSITIVE_DATA_MIN_ROWS, parseRowCount, formatRows,
  DEDUP_SCOPES, SCORE_GENERAL_RULES, SCORE_GROUPS, DEFAULT_SCORE_POINTS, scoreConfirmOf, SCORE_CONFIRM,
  normalizePort, targetAuthority, systemKeyOf, pickBestHit, legacyCapGroup, targetHasIpv6Host,
  normalizePointValue, targetKey, asCidrList, migrateCredentialSecrets,
  ROLE_TITLES, SEVERITIES, VULN_STATUSES, POC_KINDS, POC_SOURCES,
  DEFAULT_STAGES, POINT_STAGE_OVERRIDE, POINT_SHORT_NAME, VALID_STAGE_CODES,
  DEFAULT_PROMPTS, LEGACY_PROMPT_HASHES, ROLE_ORDER, PLANNER_ROLE,
}

/* ------------------------------------------------------------------ 角色与枚举：静态元数据见 ./store-metadata-data.js */
/* ------------------------------------------------------------------ schema */


/* ------------------------------------------------------------------ 知识库（POC/EXP，全局共享） */


/* ------------------------------------------------------------------ 知识库常量：POC 类型与来源见 ./store-metadata-data.js */


/* ------------------------------------------------------------------ 迁移 */

/** 允许的马类型（与技能 webshell-toolkit 交付要求一致：冰蝎 / 哥斯拉是"用户能连上"的加密马）。 */

/* ------------------------------------------------------------------ 默认得分点 */

/* ────────────────────────────────────────────────────────────────────────────
   默认得分点 —— 严格按《突破入侵类得分规则》的 25 条规则设计。

   每条得分点自带四个判定字段（面板/报告/智能体都靠它们，不再靠代码里的硬编码名单）：
     · rule        规则号（RULE 1…25）。**同 rule 的得分点共用该规则的得分上限**；
     · dedup_scope 计分口径：`service`（同一资产同一端口只算分值最高的一条；用于"按端口即一个服务"的项，
                   如网络设备、安全设备、文件存储）/
                   `system`（同一系统只算最高权限一次）/ `target`（整个目标只算一次）/
                   `none`（每次命中都算，如按台/卡/节点计数的项）；
     · cap         该 rule 的累计得分上限（0 = 不设上限）；面板与报告按 rule 累计后执行封顶；
     · tier        同一 rule 内的档位标签（如「管理员权限」「普通权限」「加成分」）。

   口径要点（来自规则原文，已写进对应 description，智能体与用户都能看到）：
     · 权限取高：同一系统/主机/数据库取得多种权限只按最高权限计一次分；
     · 上限（一）针对**单个防守单位及其所有下属机构**；（二）针对**整个目标单位**；
     · 加成项：大数据/超大系统翻倍、知识库翻倍、物联网打入核心网 +5000、
       网络设备重定向/劫持 +200、植入远控并成功后续攻击 +1000；
     · IPv6 相关成果 ×3（上限仍按原系统类型）；
     · 计台/卡/节点数的项（终端、节点、算力卡）按数量累加，与"权限取高"不冲突。
   ──────────────────────────────────────────────────────────────────────────── */


/** 旧版（v0.10.0 之前）的默认得分点 code → 新规则 code 的对照，用于老靶标迁移与提示。 */


/* ------------------------------------------------------------------ 默认内容 */

/* ------------------------------------------------------------------ 攻击链（五阶段） */

/** 旧攻击链 stage → 新阶段 code 的兜底映射。 */


/* ------------------------------------------------------------------ 统一操作分发 */

/**
 * 统一操作分发：CLI、HTTP 桥接、（后续）智能体工具共用同一套 op 词汇，
 * 保证界面看到的、命令行验的、智能体写的是同一条路径。
 * @param store - RedteamStore 实例。
 * @param req - `{ op, engagement, ... }`。
 * @returns 可 JSON 序列化的结果（失败时 `{ ok: false, error }`）。
 */
export function dispatch(store, req = {}) {
  const op = typeof req.op === 'string' ? req.op.trim() : ''
  try {
    if (!op) return { ok: false, error: 'missing op' }
    if (op === 'bootstrap') {
      const engagements = store.listEngagements()
      /* 优先沿用「当前靶标」指针，其次才是最近创建的靶标 */
      const active = typeof store.activeEngagementId === 'function' ? store.activeEngagementId() : undefined
      return {
        ok: true, root: store.root, engagements,
        current: req.engagement || active || (engagements[0] && engagements[0].id) || null,
      }
    }
    if (op === 'openEngagement') {
      return {
        ok: true,
        engagement: store.openEngagement(req.name, req.scope, {
          authorization: req.authorization || {
            validFrom: req.validFrom,
            validUntil: req.validUntil,
            authorizedBy: req.authorizedBy,
            authorizationId: req.authorizationId,
          },
        }),
      }
    }
    if (op === 'activateEngagement') {
      const activated = store.setActiveEngagement(req.engagement)
      return { ok: activated, current: store.activeEngagementId() }
    }
    /* 知识库是全局的（跨靶标共享），所以这几个 op 不需要 engagement */
    if (op === 'pocSearch') {
      const items = store.searchPocs(req)
      /* "现成的"有两层：本机沉淀的 POC/EXP + 本机 nuclei 模板库。一次返回，省一轮往返。 */
      const q = req.q || req.query || req.cve || req.component || ''
      const templates = (q || req.category)
        ? store.searchTemplates(q, clampLimit(req.templateLimit, 20, 100), Number(req.templateOffset) || 0, req.category || '')
        : Object.assign({ matched: 0, offset: 0 }, { dir: store.nucleiTemplatesDir() || null, total: store.templateStats().total, items: [] })
      return { ok: true, items, stats: store.pocStats(), templates, dbPath: store.knowledgePath(), root: store.root }
    }
    if (op === 'pocList') return { ok: true, items: store.searchPocs(req), stats: store.pocStats(), dbPath: store.knowledgePath(), root: store.root }
    if (op === 'templateSearch') return Object.assign({ ok: true }, store.searchTemplates(req.q, clampLimit(req.limit, 40, 200)))
    if (op === 'templateStats') return { ok: true, stats: store.templateStats() }
    if (op === 'pocGet') return Object.assign({ ok: true }, store.getPoc(req.id !== undefined ? req.id : req.code))
    if (op === 'pocSave') return Object.assign({ ok: true }, store.savePoc(req.poc || req))
    if (op === 'pocUpdate') return { ok: true, poc: store.updatePoc(req.id !== undefined ? req.id : req.code, req.patch || req) }
    if (op === 'pocDelete') return Object.assign({ ok: true }, store.deletePoc(req.id !== undefined ? req.id : req.code))
    if (op === 'pocUse') return Object.assign({ ok: true }, store.markPocUsed(req.id !== undefined ? req.id : req.code, req.used_on, req))
    if (op === 'pocHistory') return { ok: true, history: store.listPocHistory(req.id !== undefined ? req.id : req.code, { limit: req.limit }), usage: store.listPocUsage(req.id !== undefined ? req.id : req.code, { limit: req.limit }) }
    if (op === 'pocReferenceAdd') return { ok: true, references: store.addPocReference(req.id !== undefined ? req.id : req.code, req) }
    if (op === 'pocReferenceList') return { ok: true, references: store.listPocReferences(req.id !== undefined ? req.id : req.code) }
    if (op === 'pocStats') return { ok: true, stats: store.pocStats() }
    /* 批量导入：nuclei 模板目录 / JSON 列表 / 单条文本。dryRun 只统计不落库。 */
    if (op === 'pocImport') {
      const r = importPocs(store, {
        dir: req.dir, file: req.file, text: req.text, pocs: req.pocs,
        limit: req.limit, dryRun: req.dryRun === true, sourcePath: req.sourcePath,
        /* 外部路径必须显式放行：默认只读知识库根 / $DSH_HOME / 模板目录。 */
        allowOutside: req.allowOutside === true,
      })
      return Object.assign({ stats: store.pocStats() }, r)
    }
    if (op === 'pocImportHint') {
      const dir = typeof store.nucleiTemplatesDir === 'function' ? store.nucleiTemplatesDir() : null
      return { ok: true, templateDir: dir || null, exists: !!(dir && existsSync(dir)) }
    }
    /* 环境适配：全局，不依赖靶标；面板 / CLI / 工具共用 */
    if (op === 'platformConfigGet') return platformSummary(store.root)
    if (op === 'platformConfigSave') {
      savePlatformConfig(req.config || {}, store.root)
      return platformSummary(store.root)
    }
    /* 工具链：状态 + 一键部署（调用随包的 setup 脚本，不在这里另写下载逻辑） */
    if (op === 'toolkitStatus') {
      const tools = [
        { name: 'fscan', kind: 'zip', auto: true, desc: '内网综合扫描' },
        { name: 'nuclei', kind: 'zip', auto: true, desc: '模板化漏洞扫描（含 templates）' },
        { name: 'ffuf', kind: 'zip', auto: true, desc: '目录/参数 fuzz' },
        { name: 'chisel', kind: 'zip', auto: true, desc: 'HTTP 隧道' },
        { name: 'frpc', kind: 'zip', auto: true, desc: '反向代理' },
        { name: 'masscan', kind: 'zip', auto: false, desc: '高速端口扫描（需 Npcap 驱动）' },
        { name: 'nmap', kind: 'installer', auto: false, desc: '端口/服务识别（需系统安装包）' },
        { name: 'gogo', kind: 'manual', auto: false, desc: '资产测绘（资产名不固定）' },
        { name: 'sqlmap', kind: 'pip', auto: true, desc: 'SQL 注入' },
        { name: 'dirsearch', kind: 'pip', auto: true, desc: '目录爆破' },
      ]
      const toolkit = join(store.root, 'toolkit')
      const found = new Set()
      const walk = (dir, depth) => {
        if (depth > 2) return
        let ents = []
        try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const e of ents) {
          const fp = join(dir, e.name)
          if (e.isDirectory()) { walk(fp, depth + 1); continue }
          /* 第 4 轮 P2：以前只认 Windows 的 exe/cmd/bat，Linux 上工具是无扩展名可执行文件，
             永远报 installed=false。按平台区分：Windows 认可执行扩展名，
             其它平台排除明显的非可执行文档/压缩包，其余按可执行体算。 */
          const isWinHost = process.platform === 'win32'
          const okName = isWinHost
            ? /\.(exe|cmd|bat)$/i.test(e.name)
            : !/\.(txt|md|json|yaml|yml|log|zip|gz|tgz|tar|7z|rar)$/i.test(e.name)
          if (okName) found.add(e.name.replace(/\.[^.]+$/, '').toLowerCase())
        }
      }
      walk(toolkit, 0)
      const withState = tools.map((t) => Object.assign({}, t, { installed: found.has(t.name.toLowerCase()) }))
      return {
        ok: true,
        toolkitDir: toolkit,
        exists: existsSync(toolkit),
        total: withState.length,
        installed: withState.filter((t) => t.installed).length,
        autoCount: withState.filter((t) => t.auto).length,
        tools: withState,
        setupScript: process.platform === 'win32' ? 'scripts/setup.ps1' : 'scripts/redteam-setup.sh',
      }
    }
    if (op === 'platformAssignToolkit') return assignToolkitFolder(req.dir, store.root)
    /* 没选靶标时：提示词回内置默认；只读查询回空结果。不要抛英文 engagement required。 */
    let id = typeof req.engagement === 'string' ? req.engagement.trim() : ''
    if (!id && typeof store.activeEngagementId === 'function') id = store.activeEngagementId() || ''
    if (!id) {
      if (op === 'prompts') {
        return {
          ok: true,
          builtin: true,
          roles: Object.entries(ROLE_TITLES).map(([role, title]) => ({
            role, title,
            planner: role === PLANNER_ROLE,
            dispatcher: role !== PLANNER_ROLE,
            content: DEFAULT_PROMPTS[role] || '',
            updated_at: null,
          })),
        }
      }
      /* 没选靶标时的只读回退：只允许明确只读的 op 返回空结构；
         其余一律报错。以前用 `/^(add|save|update|delete|...)/` 判写操作，
         shotAdd / shotDelete / scoreAdd / stageAdd 这些不在这几个前缀里，
         于是返回 { ok:true } 假装成功，数据其实没落盘（第 2 轮审计 M3）。 */
      const READ_ONLY_NO_TARGET = new Set([
        'status', 'list', 'query', 'snapshot', 'assets', 'asset', 'graph', 'attackGraph',
        'stats', 'vulns', 'vulnStats', 'segments', 'stages', 'roles', 'board', 'scoreBoard',
        'timeline', 'report', 'search', 'toolkit', 'tools', 'evidenceList', 'evidenceAudit', 'coordinationTasks', 'coordinationTaskEvents',
      ])
      if (!READ_ONLY_NO_TARGET.has(String(op || ''))) {
        return { ok: false, error: '请先在顶部选择或创建一个靶标' }
      }
      return { ok: true, items: [], total: 0, stats: null, segments: [], stages: [], roles: [] }
    }

    if (op === 'snapshot') return Object.assign({ ok: true }, store.snapshot(id))
    if (op === 'assets') return Object.assign({ ok: true }, store.listAssets(id, req))
    if (op === 'asset') return { ok: true, asset: store.getAsset(id, req.id) }
    if (op === 'graph') return Object.assign({ ok: true }, store.graph(id, req))
    if (op === 'attackGraph') return Object.assign({ ok: true }, store.attackGraph(id, req))
    if (op === 'stats') return { ok: true, stats: store.stats(id) }
    if (op === 'vulns') return Object.assign({ ok: true, stats: store.vulnStats(id) }, store.listVulns(id, req))
    if (op === 'addVuln') return Object.assign({ ok: true }, store.addVuln(id, req.vuln || req))
    if (op === 'updateVuln') return Object.assign({ ok: true }, store.updateVuln(id, req.id, req.patch || req))
    if (op === 'vulnStats') return { ok: true, stats: store.vulnStats(id) }
    if (op === 'credentials') return { ok: true, items: store.listCredentials(id, req), migration: store.credentialMigrationOf(id) }
    if (op === 'addCredential') return Object.assign({ ok: true }, store.addCredential(id, req.credential || req))
    if (op === 'access') return { ok: true, items: store.listAccess(id, req) }
    if (op === 'addAccess') return Object.assign({ ok: true }, store.addAccess(id, req.access || req))
    if (op === 'sessions') return Object.assign({ ok: true }, store.sessionSummary(id))
    if (op === 'webshells') return { ok: true, items: store.listWebshells(id, req) }
    if (op === 'addWebshell') return Object.assign({ ok: true }, store.addWebshell(id, req.webshell || req))
    if (op === 'updateWebshell') return Object.assign({ ok: true }, store.updateWebshell(id, req.id, req.patch || req))
    if (op === 'tunnels') return { ok: true, items: store.listTunnels(id, req) }
    if (op === 'shots') return Object.assign({ ok: true }, store.listShots(id, req))
    if (op === 'shotAdd') return Object.assign({ ok: true }, store.addShot(id, req.shot || req))
    if (op === 'shotDelete') return Object.assign({ ok: true }, store.deleteShot(id, req.id !== undefined ? req.id : req.shot_id))
    if (op === 'shotData') return Object.assign({ ok: true }, store.readShot(id, req.id !== undefined ? req.id : req.shot_id))
    if (op === 'addTunnel') return Object.assign({ ok: true }, store.addTunnel(id, req.tunnel || req))
    if (op === 'updateTunnel') return Object.assign({ ok: true }, store.updateTunnel(id, req.id, req.patch || req))
    if (op === 'domains') return { ok: true, items: store.domainIndex(id, req) }
    if (op === 'web') return Object.assign({ ok: true }, store.listWeb(id, req))
    if (op === 'httpEvidence') return { ok: true, items: store.listHttpEvidence(id, req) }
    if (op === 'addHttpEvidence') return Object.assign({ ok: true }, store.addHttpEvidence(id, req.evidence || req))
    if (op === 'evidenceAdd') return Object.assign({ ok: true }, store.addEvidenceRecord(id, req.evidence || req))
    if (op === 'evidenceList') return { ok: true, items: store.listEvidenceRecords(id, req) }
    if (op === 'evidenceAudit') return { ok: true, audit: store.auditEvidence(id) }
    if (op === 'evidenceSync') return { ok: true, ...store.syncLegacyEvidence(id) }
    if (op === 'coordinationTasks') return { ok: true, ...store.listCoordinationTasks(id, req) }
    if (op === 'coordinationTaskEvents') return { ok: true, events: store.listCoordinationTaskEvents(id, req.id, req.limit) }
    if (op === 'chain') return { ok: true, items: store.listChain(id) }
    if (op === 'addChainStep') return Object.assign({ ok: true }, store.addChainStep(id, req.step || req))
    if (op === 'report') return Object.assign({ ok: true }, store.report(id))
    if (op === 'assetTest') return Object.assign({ ok: true }, store.updateAssetTest(id, req.test || req))
    if (op === 'assessAsset') return Object.assign({ ok: true }, store.assessAsset(id, req.assess || req))
    if (op === 'scores') return Object.assign({ ok: true }, store.listScorePoints(id, req))
    if (op === 'saveScorePoint') return Object.assign({ ok: true }, store.saveScorePoint(id, req.point || req))
    if (op === 'deleteScorePoint') return Object.assign({ ok: true }, store.deleteScorePoint(id, req.id))
    if (op === 'addScoreHit') return Object.assign({ ok: true }, store.addScoreHit(id, req.hit || req))
    if (op === 'scoreChain') return Object.assign({ ok: true }, store.scoreChain(id, req))
    if (op === 'scoreReport') return Object.assign({ ok: true }, store.scoreReport(id, req))
    if (op === 'activeTests') return Object.assign({ ok: true }, store.activeTests(id, req))
    if (op === 'testStats') return { ok: true, stats: store.testStats(id) }
    /* 控制台页签的未读指针（每个页签的条数 + 最近更新时间）：面板据此点红点 */
    if (op === 'consoleDigest') return Object.assign({ ok: true }, store.consoleDigest(id))
    if (op === 'stages') return { ok: true, items: store.listStages(id) }
    if (op === 'saveStage') return Object.assign({ ok: true }, store.saveStage(id, req.stage || req))
    if (op === 'reportTargets') return Object.assign({ ok: true }, store.reportTargets(id, req))
    /* 资产发现时间线：资产测绘页的「发现时间」视图 + 报告附录共用 */
    if (op === 'discoveryTimeline') return Object.assign({ ok: true }, store.discoveryTimeline(id, req))
    if (op === 'attackFiles') return { ok: true, items: store.attackFileTree(id) }
    if (op === 'addAttackFile') return Object.assign({ ok: true }, store.addAttackFile(id, req.file || req))
    if (op === 'readAttackFile') return Object.assign({ ok: true }, store.readAttackFile(id, req.id))
    if (op === 'import') return Object.assign({ ok: true }, store.importBundle(id, req))
    if (op === 'prompts') return { ok: true, roles: store.listPrompts(id) }
    if (op === 'savePrompt') return Object.assign({ ok: true }, store.savePrompt(id, req.role, req.content))
    if (op === 'resetPrompts') return Object.assign({ ok: true }, store.resetPrompts(id, req.role))
    throw new Error(`unknown op: ${op}`)
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : String(error) }
  }
}

/**
 * 异步分发：只多一条 `probeSessions`（需要真实发起网络连接），其余转发给同步 dispatch。
 * 智能体的沙箱里连不出去，所以在 host 侧做连通性实测。
 */
export async function dispatchAsync(store, req = {}) {
  if (req.op === 'probeSessions') {
    try {
      const id = (typeof req.engagement === 'string' && req.engagement.trim())
        || (typeof store.activeEngagementId === 'function' ? store.activeEngagementId() : '')
      if (!id) return { ok: true, items: [], note: '还没有靶标' }
      const wantsScan = Array.isArray(req.targets) && req.targets.length > 0
      const probeNote = wantsScan
        ? { note: "只检查已建立的会话/隧道，不扫描 targets；主动扫描用 probeTargets（内置 TCP connect），或 bash 跑 fscan/nuclei/nmap" }
        : {}
      const result = await store.probeSessions(id, req)
      return Object.assign({ ok: true }, result, probeNote)
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) }
    }
  }
  if (req.op === 'probeTargets') {
    try {
      const id = (typeof req.engagement === 'string' && req.engagement.trim())
        || (typeof store.activeEngagementId === 'function' ? store.activeEngagementId() : '')
      if (!id) return { ok: false, error: '先选择或创建一个靶标' }
      const meta = readMeta(store.metaPathOf(id)) || {}
      const resolved = await resolveTargets(req.targets || req.target || req.cidr)
      if (resolved.errors.length) {
        return { ok: false, error: resolved.errors[0], limits: SCAN_LIMITS }
      }
      if (!resolved.ips.length) {
        return { ok: false, error: '没有可扫描的目标', limits: SCAN_LIMITS }
      }
      const authorization = assertActiveProbeAuth(meta, resolved.ips)
      const r = await tcpScan({
        resolved,
        ports: req.ports,
        timeout: req.timeout,
        concurrency: req.concurrency,
      })
      if (r.ok !== true) return { ok: false, error: r.error, limits: SCAN_LIMITS }
      const persisted = req.dryRun === true ? null : persistScan(store, id, r.results, { tool: 'purge-ultra-scan' })
      return {
        ok: true,
        engagement: id,
        authorization,
        stats: r.stats,
        persisted,
        results: r.results.slice(0, 200),
        truncatedResults: Math.max(0, r.results.length - 200),
        limits: SCAN_LIMITS,
      }
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) }
    }
  }
  if (req.op === 'toolkitInstall') {
    try {
        /* 只允许装"自动可装"的；manual/installer 类给出手动路径，不假装能一键 */
        const status = dispatch(store, { op: 'toolkitStatus' })
        const dir = join(store.root, 'toolkit')
        const logPath = join(store.root, 'toolkit-install.log')
        try {
          mkdirSync(dir, { recursive: true })
          /* 第 4 轮 P2：以前用 dirname(store.root)/plugins/dsh-purge-ultra 猜插件根，
             REDTEAM_HOME / config.root 被改到别处就永远找不到脚本。直接从本模块位置推导，
             store-core.js 在 lib/redteam/，上两级即包根。 */
          const pluginRoot = fileURLToPath(new URL('../..', import.meta.url))
          const script = process.platform === 'win32'
            ? join(pluginRoot, 'scripts', 'setup.ps1')
            : join(pluginRoot, 'scripts', 'redteam-setup.sh')
          if (!existsSync(script)) {
            return { ok: false, error: '找不到安装脚本：' + script, hint: '可在插件目录手动跑 ' + status.setupScript, status }
          }
          const { spawn } = await import('node:child_process')
          const out = []
          /* 第 4 轮 P2：POSIX 下让子进程自成进程组（detached），超时时杀整组 -pid，
             否则只 SIGKILL 外层 bash，setup 派生的 curl/wget/tar 等会成孤儿继续下载解压。
             Windows 没有进程组概念，保持默认，靠 child.kill 收 powershell 本身。 */
          const isWin = process.platform === 'win32'
          const child = isWin
            ? spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Yes'], { windowsHide: true })
            : spawn('bash', [script, '--yes'], { windowsHide: true, detached: true })
          child.stdout?.on('data', (d) => out.push(String(d)))
          child.stderr?.on('data', (d) => out.push(String(d)))
          child.on('error', () => {})
          const finished = new Promise((res) => child.on('close', res))
          /* S3（第 3 轮审查）：超时不能只返回 'timeout' 而把子进程留在后台跑 10 分钟，
             成功路径也不能把 10 分钟定时器留着（Node 会因此挂住退出）。 */
          let timer = null
          const timedOut = new Promise((res) => {
            timer = setTimeout(() => {
              /* 杀整组（POSIX）；失败再退化为只杀外壳。kill 只是发信号，不保证已回收。 */
              try { if (!isWin && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL') }
              catch { try { child.kill('SIGKILL') } catch { /* ignore */ } }
              res('timeout')
            }, 10 * 60 * 1000)
            if (typeof timer.unref === 'function') timer.unref()
          })
          const code = await Promise.race([finished, timedOut])
          if (timer) clearTimeout(timer)
          try { writeFileSync(logPath, out.join(''), 'utf8') } catch { /* ignore */ }
          return { ok: code === 0, exitCode: code, logPath, tail: out.join('').slice(-800), status }
        } catch (error) {
          return { ok: false, error: error && error.message ? error.message : String(error) }
        }

    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) }
    }
  }
  return dispatch(store, req)
}

/* ------------------------------------------------------------------ 服务 */

export class RedteamStore {
  /** @param root 数据根目录（默认 $DSH_HOME/redteam） */
  constructor(root) {
    this.root = root
    this.engagementsDir = join(root, 'engagements')
    this.handles = new Map()
    mkdirSync(this.engagementsDir, { recursive: true })
  }

  /* ---------- 当前靶标 ---------- */
  currentPath() { return join(this.root, 'current') }

  /** 当前生效的靶标 id：显式指针优先，否则最近创建的靶标。 */
  activeEngagementId() {
    try {
      const raw = readFileSync(this.currentPath(), 'utf8').trim()
      if (raw && existsSync(this.dbPathOf(raw))) return raw
    } catch { /* 无指针时回退 */ }
    const list = this.listEngagements()
    return list.length ? list[0].id : undefined
  }

  /** 切换当前靶标（界面切换或智能体绑定时调用）。 */
  setActiveEngagement(id) {
    if (!id || !existsSync(this.dbPathOf(id))) return false
    mkdirSync(this.root, { recursive: true })
    atomicWrite(this.currentPath(), String(id))
    return true
  }

  /* ---------- 路径 ---------- */
  dirOf(id) {
    /* 防御纵深：id 正常都来自 slugify 之后的靶标名，但这里是所有路径的根，
       留一道闸，避免将来某个新 op 直接把外部字符串喂进来。 */
    return assertPathWithin(join(this.engagementsDir, String(id ?? '')), [this.engagementsDir])
  }
  metaPathOf(id) { return join(this.dirOf(id), 'engagement.yaml') }
  dbPathOf(id) { return join(this.dirOf(id), 'assets.db') }
  promptsDirOf(id) { return join(this.dirOf(id), 'agents') }

  /* ---------- 数据库句柄（按靶标缓存，dispose 时统一关闭） ---------- */
  /**
   * 打开（或按需创建）某个靶标的数据库句柄。
   * @param id - 靶标 id。
   * @param options - `{ create: true }` 时允许新建库文件（openEngagement 用）。
   */
  db(id, options = {}) {
    return openEngagementDatabase(this, id, options)
  }

  close() {
    closeStoreDatabases(this)
  }

  /* ---------- 靶标生命周期 ---------- */
  listEngagements() {
    mkdirSync(this.engagementsDir, { recursive: true })
    const out = []
    for (const entry of readdirSync(this.engagementsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const meta = readMeta(this.metaPathOf(entry.name)) || {}
      let stats = null
      try {
        if (existsSync(this.dbPathOf(entry.name))) stats = this.stats(entry.name)
      } catch { /* 库损坏时仍列出靶标 */ }
      out.push({
        id: entry.name, name: meta.target_name || entry.name,
        scope: asCidrList(meta.scope_cidrs), status: meta.status || 'active',
        created_at: meta.created_at || null, stats,
      })
    }
    return out.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
  }

  /* ---------- 多智能体协作任务账本（状态 CRUD 见 ./store-coordination.js） ---------- */
  createCoordinationTask(id, input = {}) {
    return createCoordinationTaskRecord(this, id, input)
  }

  getCoordinationTask(id, taskId) {
    return getCoordinationTaskRecord(this.db(id), taskId)
  }

  updateCoordinationTask(id, taskId, input = {}) {
    return updateCoordinationTaskRecord(this, id, taskId, input)
  }

  /** 子会话结束事件只将关联任务转为 blocked，等待父会话检查结果；绝不臆断成功/失败。 */
  syncCoordinationSubagentEnd(sessionId, details = {}) {
    return syncCoordinationSubagentEndRecord(this, sessionId, details)
  }

  listCoordinationTaskEvents(id, taskId, limit = 100) {
    return listCoordinationTaskEventsRecord(this.db(id), taskId, limit)
  }

  listCoordinationTasks(id, filters = {}) {
    return listCoordinationTasksRecord(this.db(id), filters)
  }

  /**
   * 打开/创建一个靶标工作区。
   * @param name - 靶标单位名称（slugify 后作为目录名与靶标 id）。
   * @param scope - 授权范围 CIDR 列表（可空）。
   * @param options - `{ bindCurrent?: boolean }`：是否同时把全局「当前靶标」指针指过来。
   *   默认 true（界面/命令行语义）；**智能体工具传 false** —— 多会话并行时，
   *   让某个会话 open 一个靶标就改掉全局指针，是"报告被写串"的直接原因。
   */
  openEngagement(name, scope, options = {}) {
    /* id 连续性：1.3.0 改了 slug 规则（字面 '-' → '_'），若沿用旧目录已存在、
       新规则目录还不存在，就继续用旧 id —— 否则升级后「同名再开」会另建一个空靶标，
       资产/成果分裂成两条。
       冲突：不同名字撞到同一个 id（a/b 与 a.b 都 → a-b）时加 -2/-3 后缀，
       不能像以前那样直接把 target_name 与 scope 覆盖掉。 */
    let id = slugify(name)
    const legacyId = legacySlugify(name)
    if (legacyId !== id && !existsSync(this.dirOf(id)) && existsSync(this.dirOf(legacyId))) id = legacyId
    let probe = readMeta(this.metaPathOf(id))
    if (probe && probe.target_name !== undefined && probe.target_name !== name) {
      let settled = false
      for (let n = 2; n < 100; n += 1) {
        const candidate = `${id}-${n}`
        const meta = readMeta(this.metaPathOf(candidate))
        if (!meta) { id = candidate; probe = null; settled = true; break }
        if (meta.target_name === name) { id = candidate; probe = meta; settled = true; break }
      }
      /* -2..-99 全被占满时必须另起一个，不能掉回原 id——
         那会把已有同名靶标的 meta（目标名/范围）直接覆盖（第 2 轮审计存疑项）。 */
      if (!settled) { id = `${id}-${Date.now().toString(36)}`; probe = null }
    }
    mkdirSync(this.dirOf(id), { recursive: true })
    for (const sub of ['agents', 'runs', 'reports']) mkdirSync(join(this.dirOf(id), sub), { recursive: true })
    const existing = readMeta(this.metaPathOf(id))
    /* "没传" 与 "显式传空" 必须分开：以前用 length 判定，导致传 [] 想清空范围时
       反而回落到旧值（范围永远清不掉）。只有 undefined 才沿用旧值。 */
    const nextScope = scope === undefined ? asCidrList(existing && existing.scope_cidrs) : asCidrList(scope);
    const authorization = options.authorization || {}
    writeMeta(this.metaPathOf(id), {
      target_name: name,
      scope_cidrs: nextScope,
      status: 'active',
      auth_valid_from: authorization.validFrom ?? existing?.auth_valid_from,
      auth_valid_until: authorization.validUntil ?? existing?.auth_valid_until,
      auth_authorized_by: authorization.authorizedBy ?? existing?.auth_authorized_by,
      auth_authorization_id: authorization.authorizationId ?? existing?.auth_authorization_id,
      created_at: (existing && existing.created_at) || nowIso(),
      updated_at: nowIso(),
    })
    this.db(id, { create: true }) // 建库 + 建表
    this.seedScorePoints(id)
    for (const p of this.listPrompts(id)) {
      if (!p.content) this.savePrompt(id, p.role, DEFAULT_PROMPTS[p.role] || '')
    }
    if (options.bindCurrent !== false) this.setActiveEngagement(id)
    /* 返回归一化后的数组：以前直接回传入参（可能是字符串），
       导致同一个字段 snapshot 是数组、openEngagement 是字符串，两处类型不一致。 */
    return { id, name, scope: nextScope }
  }

  /**
   * 资产发现时间线：按"哪一天发现了多少、最近发现了哪些"聚合。
   * 资产测绘页用它回答"这条是什么时候发现的"，报告附录用它做收口时间线。
   * @param id - 靶标 id。
   * @param f - `{ limit?: number }` 最近资产条数（默认 50）。
   */
  discoveryTimeline(id, f = {}) {
    return queryDiscoveryTimeline(this.db(id), f)
  }

  /* ---------- 统计 / 查询 ---------- */
  stats(id) {
    return collectCoreStats(this.db(id))
  }

  /**
   * 控制台「未读」摘要：每个页签给一个「条数 + 最近一条时间」的轻量指针。
   *
   * 面板拿它跟本地记住的上次查看状态比：有新条数、或最新时间晚于上次查看，就在页签上点一个红点；
   * 用户点开该页签后把当前值记为已读，红点消失。**只读、只数数**，不做任何重活。
   */
  consoleDigest(id) {
    const db = this.db(id)
    let knowledgeDb = null
    let knowledgeDbError = false
    /* 未创建知识库时摘要只显示空状态，不为只读轮询触发建库；已存在但打不开则标记降级。 */
    if (existsSync(this.knowledgePath())) {
      try { knowledgeDb = this.kb() } catch { knowledgeDbError = true }
    }
    return collectConsoleDigest(db, knowledgeDb, id, nowIso(), knowledgeDbError)
  }

  snapshot(id) {
    const meta = readMeta(this.metaPathOf(id)) || {}
    return {
      engagement: {
        id, name: meta.target_name || id, scope: asCidrList(meta.scope_cidrs),
        status: meta.status || 'active', created_at: meta.created_at || null,
      },
      stats: this.stats(id),
      tests: this.testStats(id),
      segments: this.listSegments(id),
    }
  }

  listSegments(id) {
    return listSegmentRows(this.db(id))
  }

  /**
   * 把一组资产的 ports / fingerprints / names **一次查完**，按 asset_id 分组返回。
   *
   * 为什么需要：assetRow 原本对每个资产各跑 3 条查询，而资产列表默认 limit=400 ——
   * 一次列表请求就是 1200 条 SQL，而面板每次改筛选条件都会重查。
   * 这里改成 3 条 `IN (...)` 查询，成本与**资产数无关**。
   *
   * @param db - 靶标库句柄。
   * @param ids - 资产 id 数组（空数组直接返回空 Map）。
   * @returns `{ ports, fingerprints, names }`：三张 `Map<assetId, rows[]>`
   */
  assetChildren(db, ids = []) {
    return loadAssetChildren(db, ids)
  }

  /**
   * 单个资产 → 行结构。
   * @param db - 靶标库句柄。
   * @param a - asset 表的行。
   * @param children - 可选：assetChildren() 的预取结果。**传了就零额外查询**；
   *                   不传则退回单资产查询（详情页只用一次，N+1 无影响）。
   */
  assetRow(db, a, children = null) {
    return buildAssetRow(db, a, children)
  }


  listAssets(id, f = {}) {
    const db = this.db(id)
    const { clause, args } = buildAssetFilter(f)
    const total = db.prepare(`SELECT COUNT(*) AS n FROM asset a ${clause}`).get(...args).n
    const limit = clampLimit(f.limit, 200, 2000)
    const offset = Number(f.offset) || 0
    const openPorts = "COALESCE((SELECT COUNT(*) FROM port p WHERE p.asset_id = a.id AND p.state = 'open'), 0)"
    /* 排序：默认「最该打的排前面」——易打性高 → 未测 → 端口多；sort=ip / sort=ports 可切换 */
    const sort = f.sort || 'priority'
    let orderBy = 'a.ip_int'
    if (sort === 'ports') orderBy = `${openPorts} DESC, a.ip_int`
    /* 按发现时间倒序：新收集到的资产排前面（"刚发现了什么"最直观） */
    else if (sort === 'discovered') orderBy = `COALESCE(a.discovered_at, a.first_seen, '') DESC, a.id DESC`
    else if (sort === 'todo') {
      /* 待测优先：把这轮还能打的先顶上来，已测/放弃的沉底 */
      orderBy = `CASE COALESCE(a.test_status, 'untested')
          WHEN 'untested' THEN 0 WHEN 'testing' THEN 1 WHEN 'tested' THEN 2
          WHEN 'blocked' THEN 3 WHEN 'abandoned' THEN 4 WHEN 'no_surface' THEN 5 ELSE 6 END,
        CASE COALESCE(a.priority, '') WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END,
        ${openPorts} DESC, a.ip_int`
    } else if (sort === 'priority') {
      orderBy = `CASE COALESCE(a.priority, '') WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END,
        CASE COALESCE(a.test_status, 'untested')
          WHEN 'untested' THEN 0 WHEN 'testing' THEN 1 WHEN 'tested' THEN 2
          WHEN 'blocked' THEN 3 WHEN 'abandoned' THEN 4 WHEN 'no_surface' THEN 5 ELSE 6 END,
        ${openPorts} DESC, a.ip_int`
    }
    const rows = db.prepare(`SELECT a.* FROM asset a ${clause} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
      .all(...args, limit, offset)
    /* 一次预取、逐行组装：把 3N 条查询压成 3 条（默认 N 最多 400） */
    const children = this.assetChildren(db, rows.map((r) => r.id))
    return { total, sort, items: rows.map((r) => this.assetRow(db, r, children)) }
  }

  getAsset(id, assetId) {
    const db = this.db(id)
    const a = db.prepare('SELECT * FROM asset WHERE id = ?').get(Number(assetId))
    if (!a) return undefined
    const detail = this.assetRow(db, a)
    detail.observations = loadAssetObservations(db, a.id)
    detail.edges = loadAssetEdges(db, a.id)
    return detail
  }

  /** 图谱投影：C 段 → 资产 → 开放端口（+ 域名解析关系）。 */
  graph(id, f = {}) {
    return projectAssetGraph(this.db(id), f)
  }

  /* ---------- 得分目标（攻防演练得分点 + 得分记录） ---------- */

  /** 首次打开靶标时播种默认得分点（已有则不动）。 */
  /** 作战阶段：首次读取时补种默认五阶段（与得分点同策略，老靶标自动获得）。 */
  seedStages(id) {
    const db = this.db(id)
    /* 自愈式补种：缺哪个补哪个（老库被上一版迁移误删的阶段会自动补回来） */
    const have = new Set(db.prepare('SELECT code FROM stage').all().map((r) => r.code))
    if (DEFAULT_STAGES.every((st) => have.has(st.code))) return { seeded: 0 }
    let order = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS n FROM stage').get().n + 1
    const stmt = db.prepare(`INSERT INTO stage(code, name, subtitle, color, goal, sections, tools, transition, sort_order, updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`)
    let seeded = 0
    for (const st of DEFAULT_STAGES) {
      if (have.has(st.code)) continue
      stmt.run(st.code, st.name, st.subtitle, st.color, st.goal, JSON.stringify(st.sections),
        st.tools, st.transition, order++, nowIso())
      seeded += 1
    }
    return { seeded: seeded }
  }

  listStages(id) {
    const db = this.db(id)
    this.seedStages(id)
    return db.prepare('SELECT * FROM stage ORDER BY sort_order, code').all().map((r, i) => ({
      code: r.code, name: r.name, subtitle: r.subtitle || '', color: r.color || '#64748b',
      goal: r.goal || '', sections: parseJson(r.sections, []), tools: r.tools || '',
      transition: r.transition || '',
      /* 链路里的真实位置（第几阶段）：界面画 ①②③ 与报告排序都用它，不要另行编号 */
      ordinal: i + 1,
      updated_at: r.updated_at || null,
    }))
  }

  /** 编辑阶段内容（名称/目标/手段分组/工具/ATT&CK/过渡语）。 */
  saveStage(id, patch = {}) {
    const db = this.db(id)
    if (!patch.code) throw new Error('stage.code required')
    const cur = db.prepare('SELECT * FROM stage WHERE code = ?').get(String(patch.code))
    db.prepare(`INSERT INTO stage(code, name, subtitle, color, goal, sections, tools, transition, sort_order, updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(code) DO UPDATE SET
        name = excluded.name, subtitle = excluded.subtitle, color = excluded.color, goal = excluded.goal,
        sections = excluded.sections, tools = excluded.tools,
        /* sort_order 必须一起更新：漏了它，用户拖动排序接口返回成功、库里没变 —— 静默失效。 */
        sort_order = excluded.sort_order,
        transition = excluded.transition, updated_at = excluded.updated_at`).run(
      String(patch.code),
      patch.name ?? (cur ? cur.name : String(patch.code)),
      patch.subtitle ?? (cur ? cur.subtitle : ''),
      patch.color ?? (cur ? cur.color : '#64748b'),
      patch.goal ?? (cur ? cur.goal : ''),
      patch.sections !== undefined ? JSON.stringify(patch.sections) : (cur ? cur.sections : '[]'),
      patch.tools ?? (cur ? cur.tools : ''),
      patch.transition ?? (cur ? cur.transition : ''),
      patch.sort_order ?? (cur ? cur.sort_order : 0),
      nowIso(),
    )
    return { code: String(patch.code), updated: true }
  }

  seedScorePoints(id) {
    return scorePointSeeder.seed(this, id)
  }

  listScorePoints(id, f = {}) {
    return scoreBoardQuery.list(this, id, f)
  }

  saveScorePoint(id, point = {}) {
    return scorePointAdmin.save(this, id, point)
  }

  deleteScorePoint(id, pointId) {
    return scorePointAdmin.delete(this, id, pointId)
  }
  addScoreHit(id, hit = {}) {
    return scoreHitWriter.add(this, id, hit)
  }

  /** 资产易打性评估：预期能拿到哪些成果、优先级多高。 */
  assessAsset(id, a = {}) {
    const db = this.db(id)
    let row
    if (a.asset_id !== undefined && a.asset_id !== null) row = db.prepare('SELECT * FROM asset WHERE id = ?').get(Number(a.asset_id))
    else if (a.ip) row = db.prepare('SELECT * FROM asset WHERE ip = ?').get(String(a.ip))
    if (row === undefined) throw new Error('asset not found（请传 asset_id 或 ip）')
    const priority = ['high', 'medium', 'low'].includes(a.priority) ? a.priority : (row.priority || 'medium')
    const stamp = nowIso()
    db.prepare('UPDATE asset SET priority = ?, potential = ?, assess_reason = ?, assessed_at = ?, assessed_by = ? WHERE id = ?')
      .run(priority, a.potential ?? (row.potential || ''), a.reason ?? (row.assess_reason || ''), stamp, a.assessed_by ?? null, row.id)
    this.#observe(db, 'asset', row.id, 'assess', priority + ' ' + (a.potential || ''), 'active', a.assessed_by ?? null, null)
    return { asset_id: row.id, ip: row.ip, priority, potential: a.potential ?? (row.potential || ''), assessed_at: stamp }
  }

  /* ---------- 资产测试状态（做了哪些测试 / 还剩什么攻击面） ---------- */

  /**
   * 记录对某个资产的测试情况。
   * @param id - 靶标 id。
   * @param t - `{ asset_id?, ip?, status?, test?, surface?, blocked?, updated_by? }`
   *   · test 会**追加**到测试记录（带时间戳）；
   *   · surface 覆盖「剩余可测攻击面」；
   *   · blocked=true 时封禁计数 +1。
   */
  updateAssetTest(id, t = {}) {
    const db = this.db(id)
    let row
    if (t.asset_id !== undefined && t.asset_id !== null) {
      row = db.prepare('SELECT * FROM asset WHERE id = ?').get(Number(t.asset_id))
    } else if (t.ip) {
      row = db.prepare('SELECT * FROM asset WHERE ip = ?').get(String(t.ip))
    }
    if (row === undefined) throw new Error('asset not found（请传 asset_id 或 ip）')
    const status = ['untested', 'testing', 'tested', 'blocked', 'abandoned', 'no_surface'].includes(t.status)
      ? t.status
      : (row.test_status || 'untested')
    const stamp = nowIso()
    /* 提示词历史上把这条记录叫 notes，模型也常照抄这个参数名；两种写法都收，
       统一落到 test_notes（追加式），避免"记了一行结论"其实什么都没写进去。 */
    const testText = [t.test, t.notes]
      .filter((x) => typeof x === 'string' && x.trim() !== '')
      .map((x) => x.trim())
      .join('；')
    let notes = row.test_notes || ''
    if (testText !== '') {
      notes = (notes === '' ? '' : notes.replace(/\n+$/, '') + '\n') + '[' + stamp + '] ' + testText
    }
    const surface = typeof t.surface === 'string' ? t.surface : (row.test_surface || '')
    const blockedCount = (row.blocked_count || 0) + (t.blocked === true ? 1 : 0)
    db.prepare(`UPDATE asset SET test_status = ?, test_notes = ?, test_surface = ?,
        test_updated_at = ?, test_updated_by = ?, blocked_count = ? WHERE id = ?`).run(
      status, notes, surface, stamp, t.updated_by ?? null, blockedCount, row.id,
    )
    if (testText !== '') {
      this.#observe(db, 'asset', row.id, 'test', testText, 'active', t.updated_by ?? null, null)
    }
    if (t.blocked === true) {
      this.#observe(db, 'asset', row.id, 'blocked', '第 ' + blockedCount + ' 次被封禁', 'active', t.updated_by ?? null, null)
    }
    return {
      asset_id: row.id, ip: row.ip, status, blocked_count: blockedCount,
      test_notes: notes, tests: notes, surface, updated_at: stamp,
      hint: blockedCount >= 3
        ? '已累计被封 ' + blockedCount + ' 次（>3 次口径）：请在这次调用里把 status 置 abandoned 并写清剩余攻击面，然后换目标。'
        : undefined,
    }
  }

  /** 测试状态统计（供概览与筛选）。 */
  testStats(id) {
    const db = this.db(id)
    const rows = db.prepare("SELECT COALESCE(test_status, 'untested') AS s, COUNT(*) AS n FROM asset GROUP BY s").all()
    const out = { untested: 0, testing: 0, tested: 0, blocked: 0, abandoned: 0, no_surface: 0 }
    for (const r of rows) out[r.s] = r.n
    return out
  }

  /* ---------- 漏洞 / 凭据 / 访问会话 ---------- */

  /** 记录一条漏洞；带 cve 时按 (asset_id, cve, target) 幂等更新。 */
  addVuln(id, v = {}) {
    const db = this.db(id)
    return vulnerabilityOperations.addVuln(this, id, v, (...args) => this.#observe(db, ...args))
  }

  /** Import existing SARIF findings as candidates; artifact URIs and code flows are data only. */
  importSarifFindings(id, raw, options = {}) {
    const db = this.db(id)
    return vulnerabilityOperations.importSarifFindings(this, id, raw, options, (...args) => this.#observe(db, ...args))
  }

  listVulns(id, f = {}) {
    return vulnerabilityOperations.listVulns(this, id, f)
  }

  /** Import already-produced Nuclei JSONL as candidate findings; never executes templates. */
  importNucleiFindings(id, raw, options = {}) {
    const db = this.db(id)
    return vulnerabilityOperations.importNucleiFindings(this, id, raw, options, (...args) => this.#observe(db, ...args))
  }

  updateVuln(id, vulnId, patch = {}) {
    return vulnerabilityOperations.updateVuln(this, id, Number(vulnId), patch)
  }

  vulnStats(id) {
    return vulnerabilityOperations.vulnStats(this, id)
  }

  addCredential(id, c = {}) { return accessAssets.addCredential(this, id, c) }

  credentialMigrationOf(id) { return accessAssets.credentialMigration(this, id) }

  listCredentials(id, f = {}) { return accessAssets.listCredentials(this, id, f) }

  addAccess(id, a = {}) {
    return accessAssets.addAccess(this, id, a, (db, ...args) => this.#observe(db, ...args))
  }

  listAccess(id, f = {}) { return accessAssets.listAccess(this, id, f) }

  /* ---------- WebShell 与隧道：打的过程中随时可复用的资产 ---------- */

  addWebshell(id, w = {}) {
    return accessAssets.addWebshell(this, id, w, (db, ...args) => this.#observe(db, ...args))
  }

  listWebshells(id, f = {}) { return accessAssets.listWebshells(this, id, f) }

  updateWebshell(id, wsId, patch = {}) { return accessAssets.updateWebshell(this, id, wsId, patch) }

  addTunnel(id, t = {}) {
    return accessAssets.addTunnel(this, id, t, (db, ...args) => this.#observe(db, ...args))
  }

  listTunnels(id, f = {}) { return accessAssets.listTunnels(this, id, f) }

  updateTunnel(id, tId, patch = {}) { return accessAssets.updateTunnel(this, id, tId, patch) }

  /**
   * 当前测试面板：正在测的资产 + 最近动过的资产（带各自已确认漏洞数/端口数/入口数）。
   * 攻击链页面的「当前正在测」区块用它，客户端每隔几秒轮询一次实现实时更新。
   */
  activeTests(id, f = {}) {
    return activeTestsReader.read(this, id, f)
  }

  /**
   * 攻击得分链路复现报告：只收录"拿到了分"的成果，平铺成列表。
   * 每条都尽量带上能直接粘进 Yakit Repeater 的原始请求：
   *   ① 显式关联的漏洞（score_hit.vuln_id）→ 该漏洞的 http_evidence（最准）
   *   ② 兜底：同资产 + 按目标 URL 路径匹配（标注为自动匹配）
   *   ③ 都没有 → 只给证据文本，并标 missing_evidence
   *
   * 每条另附 **「怎么拿到的」**（#hitTrace）：动作步骤（含实际命令与回显）+ 利用的漏洞 +
   * 拿到的凭据 / WebShell / 隧道 —— 回答"账号密码怎么来的、隧道怎么搭建的"。
   * 缺少步骤或命令的条目会被标 incomplete，并在报告里列出 gaps。
   */
  scoreReport(id, options = {}) {
    return scoreReportBuilder.build(this, id, options)
  }

  /**
   * 得分链路：把 score_hit 按时间拉平成一条链，只含"得分"相关的东西，不掺任何信息收集流水账。
   * 攻击链页面的「得分链路」视图用它。
   */
  scoreChain(id, f = {}) {
    return scoreChainReader.read(this, id, f)
  }

  /** 会话总览：给界面和提示词用的一屏摘要（含在线/离线统计）。 */
  sessionSummary(id) {
    return sessionProbe.summary(this, id)
  }

  /**
   * 实测连通性：WebShell 发 GET 探测，隧道做 TCP 连接，结果回写状态和检查时间。
   */
  async probeSessions(id, options = {}) {
    return sessionProbe.probe(this, id, options)
  }

  /**
   * 攻击图谱：在资产拓扑上叠加漏洞与已控制资产。
   * 节点 kind：segment / asset（meta.vulns 按严重级计数、meta.owned） / vuln（已确认）。
   * 边 relation：contains / exposes / resolves / has_vuln。
   */
  attackGraph(id, f = {}) {
    return buildAttackGraph(this, id, f)
  }

  /* ---------- 域名维度 / Web 资产 ---------- */

  /**
   * 按域名聚合资产：域名 → 该域名下的资产清单（无域名的资产归入「(未关联域名)」）。
   * @param f - `{ cidr? }` 只看某个 C 段（与左侧 C 段选择保持一致，避免维度串台）。
   */
  domainIndex(id, f = {}) { return webEvidence.domainIndex(this, id, f) }

  listWeb(id, f = {}) { return webEvidence.listWeb(this, id, f) }

  addHttpEvidence(id, e = {}) { return webEvidence.addHttpEvidence(this, id, e) }

  listHttpEvidence(id, f = {}) { return webEvidence.listHttpEvidence(this, id, f) }

  addEvidenceRecord(id, input = {}) { return webEvidence.addEvidenceRecord(this, id, input) }

  listEvidenceRecords(id, filter = {}) {
    return listEvidenceRecordsRecord(this.db(id), filter)
  }

  syncLegacyEvidence(id) { return webEvidence.syncLegacyEvidence(this, id) }

  auditEvidence(id) {
    const db = this.db(id)
    const snapshot = collectEvidenceAuditSnapshotRecord(db)
    return verifyEvidenceSnapshot(snapshot, () => this.dirOf(id))
  }

  /* ---------- 攻击链 ---------- */

  /**
   * 写一步攻击链。如果这一步拿到了分，带上 point_code（或 point_id）即可：
   * 服务端会自动记一条 score_hit 并把两者互相挂上，避免"写了步骤忘了记分/记了分说不清怎么拿的"。
   */
  addChainStep(id, s = {}) {
    const db = this.db(id)
    const next = (db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM attack_step').get() || { n: 1 }).n
    let pointId = s.point_id !== undefined && s.point_id !== null ? Number(s.point_id) : null
    if (pointId === null && s.point_code) {
      const row = db.prepare('SELECT id FROM score_point WHERE code = ?').get(String(s.point_code))
      if (row !== undefined) pointId = row.id
    }
    const seq = s.seq ?? next
    const legacyStage = s.stage ?? 'other'
    /* 只有这 5 个阶段 code 会被攻击链页面分桶；其它值（含已废弃的 external/foothold/tunnel/privilege）
       写了等于步骤不落在任何阶段，所以退回按老 stage 兜底，并显式告警。 */
    let stageWarning = null
    let stageCode
    if (typeof s.stage_code === 'string' && s.stage_code.trim() !== '') {
      const wanted = s.stage_code.trim()
      if (VALID_STAGE_CODES.includes(wanted)) {
        stageCode = wanted
      } else {
        stageCode = LEGACY_STAGE_MAP[legacyStage] ?? 'recon'
        stageWarning = '无效的 stage_code="' + wanted + '"（已忽略）：只接受 ' + VALID_STAGE_CODES.join('/')
          + '；本步按 stage 兜底落到 ' + stageCode + '。'
      }
    } else {
      stageCode = LEGACY_STAGE_MAP[legacyStage] ?? 'recon'
    }
    const result = db.prepare(`INSERT INTO attack_step(seq, stage, stage_code, title, detail, asset_id, vuln_id, access_id, point_id, evidence_ref, tool, agent, result, recorded_by, recorded_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      seq, legacyStage, stageCode, s.title ?? '', s.detail ?? null,
      s.asset_id ?? null, s.vuln_id ?? null, s.access_id ?? null, pointId, s.evidence_ref ?? null,
      s.tool ?? null, s.agent ?? null, s.result ?? null,
      s.recorded_by ?? null, nowIso(),
    )
    const stepId = Number(result.lastInsertRowid)
    let hit = null
    let scoreHint = null
    /* 带 point_code 且给了 evidence → 顺手记分（同一次调用完成"动作 + 得分"） */
    if (pointId !== null && typeof s.evidence === 'string' && s.evidence.trim() !== '') {
      try {
        hit = this.addScoreHit(id, {
          point_id: pointId, asset_id: s.asset_id ?? null, vuln_id: s.vuln_id ?? null, step_id: stepId,
          target: s.target ?? null, evidence: s.evidence, note: s.note ?? null, recorded_by: s.recorded_by ?? null,
          /* 自己注册/自建的账号不计分（只留过程） */
          self_created: s.self_created,
        })
        /* 服务级封顶（账号类 / 数据库权限）：步骤照常入库，但这笔分不再累加，
           必须把原因回给模型——否则它会以为"又刷了一个账号 = 又加了分"。 */
        if (hit && hit.warning) scoreHint = hit.warning
      } catch (error) {
        /* 步骤照常入库，但把原因回给模型——静默吞掉会让"记了分"其实是空的 */
        scoreHint = '步骤已入库，但记分失败：' + (error && error.message ? error.message : String(error))
        }
    } else if (pointId !== null) {
      scoreHint = '带了 point_code 但没给 evidence，本次**没有记分**（步骤已入库）：需要记分请补 redteam_score_hit，evidence 只写结果（目标资产 + 账号/权限/数据量）。'
    }
    return { id: stepId, seq: seq, stage_code: stageCode, point_id: pointId, hit: hit, score_hint: scoreHint, stage_hint: stageWarning }
  }

  listChain(id) {
    return this.db(id).prepare(`SELECT s.*, a.ip AS asset_ip, v.title AS vuln_title, v.severity AS vuln_severity, v.cve AS vuln_cve
      FROM attack_step s
      LEFT JOIN asset a ON a.id = s.asset_id
      LEFT JOIN vuln v ON v.id = s.vuln_id
      ORDER BY s.seq, s.id`).all()
  }

  /* ---------- 证据截图与攻击文件：实现见 store-evidence-files.js ---------- */

  shotsDirOf(id) { return shotsDir(this, id) }

  addShot(id, shot = {}) { return addShotRecord(this, id, shot) }

  listShots(id, f = {}) { return listShotRecords(this, id, f) }

  shotUrlOf(id, shot) { return shotUrl(id, shot) }

  deleteShot(id, shotId) { return deleteShotRecord(this, id, shotId) }

  readShot(id, shotId) { return readShotRecord(this, id, shotId) }

  attackFilesDirOf(id) { return attackFilesDir(this, id) }

  addAttackFile(id, f = {}) { return addAttackFileRecord(this, id, f) }

  listAttackFiles(id, f = {}) { return listAttackFileRecords(this, id, f) }

  attackFileTree(id) { return attackFileTreeRecords(this, id) }

  readAttackFile(id, fileId) { return readAttackFileRecord(this, id, fileId) }

  /* ---------- 知识库：通用 POC / EXP（全局共享，跨靶标复用） ---------- */

  knowledgePath() { return join(this.root, 'knowledge.db') }

  /** 找本机 nuclei 模板目录（装了模板才有；找不到返回 undefined）。 */
  nucleiTemplatesDir() {
    /* 环境适配里手填/自动分配的路径优先（Windows 尤其依赖这一条） */
    try {
      const configured = nucleiTemplatesDirOf(loadPlatformConfig(this.root), this.root)
      if (configured) return configured
    } catch { /* 忽略配置读失败，继续默认探测 */ }
    const candidates = [
      join(this.root, 'toolkit', 'nuclei-templates'),
      join(homedir(), '.local', 'nuclei-templates'),
      join(homedir(), 'nuclei-templates'),
      '/usr/share/nuclei-templates',
      '/opt/nuclei-templates',
    ]
    return candidates.find((p) => existsSync(p))
  }

  /** 模板库概览（界面与智能体“先查现成的”都能用）。 */
  templateStats() {
    return templateIndex.stats(this)
  }

  /**
   * 在本机 nuclei 模板库里检索：CVE 编号按文件名就能命中，组件/关键字再匹配 name 与 tags。
   * 这是“知识库里没有、但本机其实已有现成 POC”的那一层，先查它能省掉一轮互联网检索。
   */
  searchTemplates(q, limit = 40, offset = 0, category = '') {
    return templateIndex.search(this, q, limit, offset, category)
  }

  pocsDirOf() { return join(this.root, 'pocs') }

  /** 打开（必要时创建）全局知识库。与靶标库分开，跨靶标共享。 */
  kb() {
    if (this.kbHandle) return this.kbHandle
    mkdirSync(this.root, { recursive: true })
    mkdirSync(this.pocsDirOf(), { recursive: true })
    const handle = new DatabaseSync(this.knowledgePath())
    /* 同上：没有 FTS5 就不建 poc_fts，POC 检索退化成 LIKE（见 searchPocs） */
    try {
      handle.exec(HAS_FTS5 ? KNOWLEDGE_DDL + POC_FTS_DDL : KNOWLEDGE_DDL)
      migrateKnowledge(handle)
    } catch (error) {
      try { handle.close() } catch { /* 保留初始化错误 */ }
      throw error
    }
    this.kbHandle = handle
    return handle
  }


  /** 落库一份通用 POC/EXP，同名 code 会合并刷新。 */
  savePoc(p = {}) {
    return pocWriteOperations.save(this, p)
  }

  /** 检索知识库：Nday/1day 动手前的第一步。 */
  searchPocs(f = {}) {
    return searchPocsRecord(this.kb(), f)
  }

  /** 全量 code 集合，不受列表上限影响。 */
  pocCodeSet() {
    return pocCodeSetRecord(this.kb())
  }

  /** 取一条 POC 的完整内容。 */
  getPoc(key) {
    return pocWriteOperations.get(this, key)
  }

  listPocHistory(key, options = {}) {
    return listPocHistoryRecord(this.kb(), key, options)
  }

  listPocUsage(key, options = {}) {
    return listPocUsageRecord(this.kb(), key, options)
  }

  addPocReference(key, ref = {}) {
    return pocWriteOperations.addReference(this, key, ref)
  }

  listPocReferences(key) {
    return listPocReferencesRecord(this.kb(), key)
  }

  /** 标记一次复用并保留逐次历史。 */
  markPocUsed(key, usedOn, details = {}) {
    return pocWriteOperations.markUsed(this, key, usedOn, details)
  }

  /** 更新 POC 验证结论和正文。 */
  updatePoc(key, patch = {}) {
    return pocWriteOperations.update(this, key, patch)
  }

  deletePoc(key) {
    return pocWriteOperations.delete(this, key)
  }

  /** 知识库概览：界面顶部标签与智能体"先查库"时的一屏摘要。 */
  pocStats() {
    return pocStatsRecord(this.kb(), this.knowledgePath())
  }

  /**
   * 按目标分组的成果报告：每个 IP / URL / C 段一份，供界面展开收起。
   * 收录口径与 report() 一致（已验证/已利用且中危以上）。
   */
  reportTargets(id, options = {}) {
    return engagementReportBuilder.targets(this, id, options)
  }

  report(id, options = {}) {
    return engagementReportBuilder.report(this, id, options)
  }

  /* ---------- 写入原语 ---------- */
  #upsertSegment(db, seg) {
    db.prepare(`INSERT INTO segment(cidr, ip_start, ip_end, org, asn, country, city, source, first_seen, last_seen)
      VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(cidr) DO UPDATE SET
        org = COALESCE(excluded.org, segment.org),
        asn = COALESCE(excluded.asn, segment.asn),
        country = COALESCE(excluded.country, segment.country),
        city = COALESCE(excluded.city, segment.city),
        last_seen = excluded.last_seen`).run(
      seg.cidr, seg.ip_start ?? null, seg.ip_end ?? null, seg.org ?? null, seg.asn ?? null,
      seg.country ?? null, seg.city ?? null, seg.source ?? null, seg.first_seen ?? nowIso(), nowIso(),
    )
  }

  #upsertAsset(db, a) {
    const ip = normalizeAssetIp(a.ip)
    if (!ip) throw new Error(`资产 ip 不合法：${JSON.stringify(a?.ip ?? '')}`)
    /* 同一 IP 已有资产就沿用它原来的网段：UNIQUE(segment_cidr, ip) 按文本比，
       同一台主机换一种网段写法（/24 → /16）会变成两条资产，计分与去重全乱。 */
    const existing = db.prepare('SELECT id, segment_cidr FROM asset WHERE ip = ? LIMIT 1').get(ip)
    const cidr = existing ? existing.segment_cidr : (cidrContaining(a.segment_cidr, ip) || cidrOf(ip))
    this.#upsertSegment(db, { cidr, source: a.provenance, first_seen: a.first_seen })
    const t = nowIso()
    /* discovered_at = 本库第一次看到这条资产的时刻；重复采集只刷新 last_seen，
       不动 discovered_at（否则"发现时间"会变成"最后一次采集时间"，等于没记）。 */
    db.prepare(`INSERT INTO asset(segment_cidr, ip, ip_int, state, primary_name, confidence, first_seen, last_seen, discovered_at, scope)
      VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(segment_cidr, ip) DO UPDATE SET
        state = COALESCE(excluded.state, asset.state),
        primary_name = COALESCE(excluded.primary_name, asset.primary_name),
        scope = COALESCE(NULLIF(asset.scope, ''), excluded.scope),
        discovered_at = COALESCE(NULLIF(asset.discovered_at, ''), excluded.discovered_at),
        last_seen = excluded.last_seen`).run(
      cidr, ip, ipToInt(ip), a.state ?? 'unknown', a.primary_name ?? null, a.confidence ?? null,
      a.first_seen ?? t, t, a.discovered_at ?? t, a.scope || scopeOfIp(ip),
    )
    return db.prepare('SELECT id FROM asset WHERE segment_cidr = ? AND ip = ?').get(cidr, ip).id
  }

  #observe(db, entityKind, entityId, attr, value, provenance, tool, scanRunId = null, rawRef = null) {
    db.prepare(`INSERT INTO observation(entity_kind, entity_id, attr, value, provenance, tool, scan_run_id, collected_at, raw_ref)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(
      entityKind, entityId, attr ?? null, value == null ? null : String(value),
      provenance ?? 'unknown', tool ?? null, scanRunId ?? null, nowIso(), rawRef ?? null,
    )
  }

  #edge(db, srcKind, srcId, dstKind, dstId, relation, confidence, scanRunId = null) {
    db.prepare(`INSERT INTO edge(src_kind, src_id, dst_kind, dst_id, relation, confidence, scan_run_id, first_seen, last_seen)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(src_kind, src_id, dst_kind, dst_id, relation) DO UPDATE SET
        last_seen = excluded.last_seen,
        scan_run_id = COALESCE(excluded.scan_run_id, edge.scan_run_id)`).run(
      srcKind, String(srcId), dstKind, String(dstId), relation, confidence ?? null,
      scanRunId ?? null, nowIso(), nowIso(),
    )
  }

  /** 重建单个资产的全文索引行（列表、图谱、后续智能体共用一份索引）。 */
  #reindex(db, assetId) {
    const a = db.prepare('SELECT * FROM asset WHERE id = ?').get(assetId)
    if (!a) return
    /* 没有 FTS5 时不建索引表，这里直接跳过 —— 检索走 listAssets 的 LIKE 分支，
       所以上面那几段取值也不用白跑。 */
    if (!HAS_FTS5) return
    const names = db.prepare('SELECT name FROM asset_name WHERE asset_id = ?').all(assetId).map((r) => r.name).join(' ')
    const banners = db.prepare('SELECT banner FROM port WHERE asset_id = ? AND banner IS NOT NULL').all(assetId).map((r) => r.banner).join(' ')
    const titles = db.prepare('SELECT title FROM port WHERE asset_id = ? AND title IS NOT NULL').all(assetId).map((r) => r.title).join(' ')
      + ' ' + db.prepare('SELECT url FROM port WHERE asset_id = ? AND url IS NOT NULL').all(assetId).map((r) => r.url).join(' ')
      + ' ' + db.prepare(`SELECT s.product, s.name, s.version FROM service s JOIN port p ON p.id = s.port_id WHERE p.asset_id = ?`)
        .all(assetId).map((r) => [r.name, r.product, r.version].filter(Boolean).join(' ')).join(' ')
    const fps = db.prepare('SELECT vendor, product, version, category FROM fingerprint WHERE asset_id = ?')
      .all(assetId).map((r) => [r.category, r.vendor, r.product, r.version].filter(Boolean).join(' ')).join(' ')
    db.prepare('DELETE FROM asset_fts WHERE asset_id = ?').run(String(assetId))
    db.prepare('INSERT INTO asset_fts(asset_id, ip, names, banners, titles, fingerprints) VALUES(?,?,?,?,?,?)')
      .run(String(assetId), a.ip, names, banners, titles, fps)
  }

  /**
   * 采集结果入库（信息收集智能体与外部工具的统一 ingest 格式）。
   * bundle = { scan:{tool,argv,agent_session_id}, segments:[], assets:[], edges:[] }
   * asset  = { ip, state, primary_name, provenance, tool, names:[{name,kind}],
   *            ports:[{port,proto,service,product,version,banner,provenance,tool,
   *                    fingerprints:[{category,vendor,product,version,evidence}]}] }
   */
  importBundle(id, bundle = {}) {
    const db = this.db(id)
    const counts = { segments: 0, assets: 0, ports: 0, services: 0, fingerprints: 0, names: 0, edges: 0 }
    let runId = null
    db.exec('BEGIN')
    try {
      /* scan_run 必须和后面的导入在同一个事务里：以前它写在 BEGIN 之前，
         导入失败回滚时这条记录留着，统计里多出一次不存在的扫描。 */
      if (bundle.scan) {
        const r = db.prepare(`INSERT INTO scan_run(agent_session_id, tool, argv, started_at, status)
          VALUES(?,?,?,?,'completed')`).run(
          bundle.scan.agent_session_id ?? null, bundle.scan.tool ?? null,
          bundle.scan.argv ? JSON.stringify(bundle.scan.argv) : null, nowIso(),
        )
        runId = Number(r.lastInsertRowid)
      }
      for (const seg of bundle.segments || []) { this.#upsertSegment(db, seg); counts.segments++ }
      for (const a of bundle.assets || []) {
        const provenance = a.provenance || 'active'
        const tool = a.tool || (bundle.scan && bundle.scan.tool) || null
        const assetId = this.#upsertAsset(db, Object.assign({}, a, { provenance }))
        counts.assets++
        for (const n of a.names || []) {
          const name = normalizeAssetName(n.name)
          if (!name) throw new Error(`资产名称不能为空（资产 ${a.ip || a.primary_name || '?'}）`)
          const kind = String(n.kind ?? 'domain').trim().toLowerCase() || 'domain'
          db.prepare(`INSERT INTO asset_name(asset_id, name, kind, provenance, tool, first_seen, last_seen)
            VALUES(?,?,?,?,?,?,?) ON CONFLICT(asset_id, name, kind) DO UPDATE SET last_seen = excluded.last_seen`)
            .run(assetId, name, kind, n.provenance ?? provenance, tool, nowIso(), nowIso())
          counts.names++
          /* asset_name 保存归一化身份键；observation 保存原始采集值与来源，
             让不同工具/来源对同一名称的观察不会被 UNIQUE(asset_id,name,kind) 吞掉。 */
          this.#observe(db, 'asset', assetId, 'name', n.name, n.provenance ?? provenance, n.tool ?? tool, runId)
          this.#edge(db, 'domain', name, 'asset', assetId, 'resolves', null, runId)
        }
        if (a.primary_name) this.#observe(db, 'asset', assetId, 'primary_name', a.primary_name, provenance, tool, runId)
        for (const p of a.ports || []) {
          /* r7fix8：端口必须是 1..65535 的整数；否则整批导入会因 NOT NULL/NaN 失败且不指名。 */
          const portNum = Number(p.port)
          if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
            throw new Error(`端口非法：${JSON.stringify(p.port)}（资产 ${a.ip || a.primary_name || a.id || "?"}）`)
          }
          /* proto 归一：'tcp' / 'TCP' 是同一个协议，但 ON CONFLICT(asset_id, proto, port)
             按文本比 —— 不归一就会给同一端口落两行、面板里同一个 URL 出现两次。 */
          const proto = String(p.proto ?? 'tcp').trim().toLowerCase() || 'tcp'
          const pProv = p.provenance || provenance
          /* 入库即拒：URL 只允许 http(s):// 或站内相对路径。以前原样落库，javascript: 会一路
             进面板的 href（同源 XSS 可借用户会话打 /redteam/api）。存量数据靠出库净化兜底。 */
          if (p.url !== undefined && p.url !== null && String(p.url).trim() !== '' && !isSafeUrl(p.url)) {
            throw new Error(`端口 url 非法：${JSON.stringify(p.url)}（资产 ${a.ip || a.primary_name || a.id || '?'} 端口 ${portNum}；`
              + '只允许 http(s):// 或以 / 开头的相对路径）')
          }
          db.prepare(`INSERT INTO port(asset_id, proto, port, state, provenance, tool, banner, url, title, first_seen, last_seen)
            VALUES(?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(asset_id, proto, port) DO UPDATE SET
              state = excluded.state,
              banner = COALESCE(excluded.banner, port.banner),
              url = COALESCE(excluded.url, port.url),
              title = COALESCE(excluded.title, port.title),
              last_seen = excluded.last_seen`)
            .run(assetId, proto, portNum, p.state ?? 'open', pProv, p.tool ?? tool,
              p.banner ?? null, p.url ?? null, p.title ?? null, nowIso(), nowIso())
          const portId = db.prepare('SELECT id FROM port WHERE asset_id = ? AND proto = ? AND port = ?')
            .get(assetId, proto, portNum).id
          counts.ports++
          this.#observe(db, 'port', portId, 'open', `${p.port}/${proto}`, pProv, p.tool ?? tool, runId)
          if (p.service || p.product || p.version) {
            /* service / fingerprint 以前是裸 INSERT：同一资产重复导入会不断累积重复行，
               端口与服务统计被灌水。按"同一端口同一服务指纹"先查后写，只刷新 last_seen。 */
            const svcKey = db.prepare(`SELECT id FROM service WHERE port_id = ? AND COALESCE(name,'') = ? AND COALESCE(product,'') = ? AND COALESCE(version,'') = ?`)
              .get(portId, p.service ?? '', p.product ?? '', p.version ?? '')
            if (svcKey !== undefined) {
              db.prepare('UPDATE service SET last_seen = ? WHERE id = ?').run(nowIso(), svcKey.id)
            } else {
              db.prepare(`INSERT INTO service(port_id, name, product, version, cpe, provenance, tool, first_seen, last_seen)
                VALUES(?,?,?,?,?,?,?,?,?)`).run(
                portId, p.service ?? null, p.product ?? null, p.version ?? null, p.cpe ?? null,
                pProv, p.tool ?? tool, nowIso(), nowIso(),
              )
              counts.services++
            }
            this.#observe(db, 'port', portId, 'service', [p.service, p.product, p.version].filter(Boolean).join(' '), pProv, p.tool ?? tool, runId)
          }
          for (const fp of p.fingerprints || []) {
            const fpKey = db.prepare(`SELECT id FROM fingerprint WHERE asset_id = ? AND port_id = ? AND COALESCE(category,'') = ? AND COALESCE(vendor,'') = ? AND COALESCE(product,'') = ? AND COALESCE(version,'') = ?`)
              .get(assetId, portId, fp.category ?? '', fp.vendor ?? '', fp.product ?? '', fp.version ?? '')
            if (fpKey !== undefined) {
              db.prepare('UPDATE fingerprint SET last_seen = ?, confidence = COALESCE(?, confidence) WHERE id = ?')
                .run(nowIso(), fp.confidence ?? null, fpKey.id)
            } else {
              db.prepare(`INSERT INTO fingerprint(asset_id, port_id, category, vendor, product, version, evidence, confidence, provenance, tool, first_seen, last_seen)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
                assetId, portId, fp.category ?? null, fp.vendor ?? null, fp.product ?? null, fp.version ?? null,
                fp.evidence ?? null, fp.confidence ?? null, fp.provenance ?? pProv, fp.tool ?? tool, nowIso(), nowIso(),
              )
              counts.fingerprints++
            }
            this.#observe(db, 'asset', assetId, 'fingerprint',
              [fp.category, fp.vendor, fp.product, fp.version].filter(Boolean).join(' '),
              fp.provenance ?? pProv, fp.tool ?? tool, runId)
          }
        }
        this.#reindex(db, assetId)
      }
      for (const e of bundle.edges || []) {
        this.#edge(db, e.src_kind, e.src_id, e.dst_kind, e.dst_id, e.relation, e.confidence, runId)
        counts.edges++
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return { scan_run_id: runId, counts, stats: this.stats(id) }
  }

  /* ---------- 提示词：实现见 store-prompts.js，类门面保持原调用面 ---------- */

  promptManifestPathOf(id) { return promptManifestPath(this, id) }

  readPromptManifest(id) { return readPromptManifestRecord(this, id) }

  writePromptManifest(id, manifest) { return writePromptManifestRecord(this, id, manifest) }

  refreshDefaultPrompts(id, options = {}) {
    return refreshDefaultPromptRecord(this, id, options)
  }

  listPrompts(id) { return listPromptRecords(this, id) }

  resetPrompts(id, role) { return resetPromptRecords(this, id, role) }

  savePrompt(id, role, content) { return savePromptRecord(this, id, role, content) }

}
