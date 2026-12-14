/**
 * 控制台各页签的未读摘要查询。
 * 只依赖传入的数据库句柄，不持有 store 状态或管理数据库生命周期。
 * 单项查询失败时保留其他摘要，并在结果中标记降级状态；知识库句柄缺失
 * 表示尚未初始化，属于预期状态，不计为查询错误。
 * @param {object} db 演练数据库句柄，需实现 prepare(sql).get()。
 * @param {object|null} knowledgeDb 知识库数据库句柄；未初始化时为 null。
 * @param {string} engagement 当前演练标识。
 * @param {string} timestamp 本次摘要生成时间。
 * @param {boolean} knowledgeDbError 知识库文件存在但无法打开时为 true。
 * @returns {{engagement: string, at: string, degraded: boolean, errors: string[], sections: Record<string, {count: number, at: string|null}>}} 摘要与逐项查询降级状态。
 */
export function collectConsoleDigest(db, knowledgeDb, engagement, timestamp, knowledgeDbError = false) {
  const errors = new Set()
  if (knowledgeDbError) errors.add('knowledge')
  const count = (sql, field) => {
    try { return Number(db.prepare(sql).get()?.n ?? 0) || 0 } catch { errors.add(field); return 0 }
  }
  const at = (sql, field) => {
    try { return db.prepare(sql).get()?.t ?? null } catch { errors.add(field); return null }
  }
  const maxOf = (a, b) => (a === null ? b : (b === null ? a : (a > b ? a : b)))
  let knowledge = { count: 0, at: null }
  try {
    if (knowledgeDb && !knowledgeDbError) {
      knowledge = {
        count: Number(knowledgeDb.prepare('SELECT COUNT(*) AS n FROM poc').get()?.n ?? 0),
        at: knowledgeDb.prepare('SELECT MAX(COALESCE(updated_at, created_at)) AS t FROM poc').get()?.t ?? null,
      }
    }
  } catch { errors.add('knowledge') }
  const hits = 'SELECT COUNT(*) AS n FROM score_hit'
  const hitsAt = 'SELECT MAX(recorded_at) AS t FROM score_hit'
  const steps = 'SELECT COUNT(*) AS n FROM attack_step'
  const stepsAt = 'SELECT MAX(recorded_at) AS t FROM attack_step'
  const sections = {
    assets: {
      count: count('SELECT COUNT(*) AS n FROM asset', 'assets.count'),
      at: at('SELECT MAX(COALESCE(discovered_at, first_seen, last_seen)) AS t FROM asset', 'assets.at'),
    },
    testing: {
      count: count("SELECT COUNT(*) AS n FROM asset WHERE COALESCE(test_status, 'untested') <> 'untested'", 'testing.count'),
      at: at('SELECT MAX(test_updated_at) AS t FROM asset', 'testing.at'),
    },
    agents: { count: count(steps, 'agents.count'), at: at(stepsAt, 'agents.at') },
    sessions: {
      count: count('SELECT COUNT(*) AS n FROM webshell', 'sessions.webshell.count') + count('SELECT COUNT(*) AS n FROM tunnel', 'sessions.tunnel.count'),
      at: maxOf(
        at('SELECT MAX(COALESCE(updated_at, created_at)) AS t FROM webshell', 'sessions.webshell.at'),
        at('SELECT MAX(COALESCE(updated_at, created_at)) AS t FROM tunnel', 'sessions.tunnel.at'),
      ),
    },
    findings: {
      count: count('SELECT COUNT(*) AS n FROM vuln', 'findings.count'),
      at: at('SELECT MAX(found_at) AS t FROM vuln', 'findings.at'),
    },
    chain: { count: count(steps, 'chain.count'), at: at(stepsAt, 'chain.at') },
    scores: { count: count(hits, 'scores.count'), at: at(hitsAt, 'scores.at') },
    report: { count: count(hits, 'report.count'), at: at(hitsAt, 'report.at') },
    attackfiles: {
      count: count('SELECT COUNT(*) AS n FROM attack_file', 'attackfiles.count'),
      at: at('SELECT MAX(created_at) AS t FROM attack_file', 'attackfiles.at'),
    },
    knowledge,
    prompts: { count: 0, at: null },
    skills: { count: 0, at: null },
  }
  return { engagement, at: timestamp, degraded: errors.size > 0, errors: [...errors], sections }
}
