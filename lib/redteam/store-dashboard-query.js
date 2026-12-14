/**
 * 控制台各页签的未读摘要查询。
 * 只依赖传入的数据库句柄，不持有 store 状态或管理数据库生命周期。
 */
export function collectConsoleDigest(db, knowledgeDb, engagement, timestamp) {
  const count = (sql) => {
    try { return Number(db.prepare(sql).get()?.n ?? 0) || 0 } catch { return 0 }
  }
  const at = (sql) => {
    try { return db.prepare(sql).get()?.t ?? null } catch { return null }
  }
  const maxOf = (a, b) => (a === null ? b : (b === null ? a : (a > b ? a : b)))
  let knowledge = { count: 0, at: null }
  try {
    if (knowledgeDb) {
      knowledge = {
        count: Number(knowledgeDb.prepare('SELECT COUNT(*) AS n FROM poc').get()?.n ?? 0),
        at: knowledgeDb.prepare('SELECT MAX(COALESCE(updated_at, created_at)) AS t FROM poc').get()?.t ?? null,
      }
    }
  } catch { /* 知识库还没建：视为无更新 */ }
  const hits = 'SELECT COUNT(*) AS n FROM score_hit'
  const hitsAt = 'SELECT MAX(recorded_at) AS t FROM score_hit'
  const steps = 'SELECT COUNT(*) AS n FROM attack_step'
  const stepsAt = 'SELECT MAX(recorded_at) AS t FROM attack_step'
  const sections = {
    assets: {
      count: count('SELECT COUNT(*) AS n FROM asset'),
      at: at('SELECT MAX(COALESCE(discovered_at, first_seen, last_seen)) AS t FROM asset'),
    },
    testing: {
      count: count("SELECT COUNT(*) AS n FROM asset WHERE COALESCE(test_status, 'untested') <> 'untested'"),
      at: at('SELECT MAX(test_updated_at) AS t FROM asset'),
    },
    agents: { count: count(steps), at: at(stepsAt) },
    sessions: {
      count: count('SELECT COUNT(*) AS n FROM webshell') + count('SELECT COUNT(*) AS n FROM tunnel'),
      at: maxOf(
        at('SELECT MAX(COALESCE(updated_at, created_at)) AS t FROM webshell'),
        at('SELECT MAX(COALESCE(updated_at, created_at)) AS t FROM tunnel'),
      ),
    },
    findings: {
      count: count('SELECT COUNT(*) AS n FROM vuln'),
      at: at('SELECT MAX(found_at) AS t FROM vuln'),
    },
    chain: { count: count(steps), at: at(stepsAt) },
    scores: { count: count(hits), at: at(hitsAt) },
    report: { count: count(hits), at: at(hitsAt) },
    attackfiles: {
      count: count('SELECT COUNT(*) AS n FROM attack_file'),
      at: at('SELECT MAX(created_at) AS t FROM attack_file'),
    },
    knowledge,
    prompts: { count: 0, at: null },
    skills: { count: 0, at: null },
  }
  return { engagement, at: timestamp, sections }
}
