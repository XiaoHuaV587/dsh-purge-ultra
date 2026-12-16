/**
 * SQLite write operations for engagement stage definitions.
 *
 * The caller owns the database handle and supplies static stage metadata and
 * the clock function. This module keeps stage writes outside the store facade.
 */

/**
 * Seed any missing default stages without changing existing rows.
 * @param {any} db
 * @param {Array<{code:string, name:string, subtitle:string, color:string, goal:string, sections:unknown[], tools:string, transition:string}>} defaults
 * @param {() => string} nowIso
 * @returns {{seeded:number}}
 */
export function seedStages(db, defaults, nowIso) {
  /* 自愈式补种：缺哪个补哪个（老库被上一版迁移误删的阶段会自动补回来） */
  const have = new Set(db.prepare('SELECT code FROM stage').all().map((/** @type {{code:string}} */ row) => row.code))
  if (defaults.every((stage) => have.has(stage.code))) return { seeded: 0 }
  let order = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS n FROM stage').get().n + 1
  const stmt = db.prepare(`INSERT INTO stage(code, name, subtitle, color, goal, sections, tools, transition, sort_order, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`)
  let seeded = 0
  for (const stage of defaults) {
    if (have.has(stage.code)) continue
    stmt.run(stage.code, stage.name, stage.subtitle, stage.color, stage.goal, JSON.stringify(stage.sections),
      stage.tools, stage.transition, order++, nowIso())
    seeded += 1
  }
  return { seeded }
}

/**
 * Upsert one stage while retaining the existing defaults for omitted fields.
 * @param {any} db
 * @param {any} patch
 * @param {() => string} nowIso
 * @returns {{code:string, updated:true}}
 */
export function saveStage(db, patch, nowIso) {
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
