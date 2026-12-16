import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import {
  mkdirSync, readFileSync, writeFileSync, existsSync, copyFileSync,
  renameSync, unlinkSync, rmSync,
} from 'node:fs'
import { join } from 'node:path'

import { assertPathWithin } from './validate.js'
import { nowIso, slugTarget } from './ip-utils.js'
import { clampLimit } from './store-utils.js'
import { pngSize } from './store-asset-normalize.js'
import { assertImportSource } from './store-import-source.js'

/**
 * 证据截图与攻击文件的文件 CRUD。
 * 本模块不持有 RedteamStore 状态，通过传入的 store 访问数据库和靶标目录。
 *
 * @typedef {{ root: string, dirOf(id: string): string, db(id: string): any }} EvidenceStore
 *
 * @typedef {Object} ShotInput
 * @property {string} [path]
 * @property {string} [data_base64]
 * @property {string} [label]
 * @property {string} [note]
 * @property {'screenshot' | 'card'} [kind]
 * @property {string} [point_code]
 * @property {number | string} [point_id]
 * @property {number | string} [hit_id]
 * @property {number | string} [asset_id]
 * @property {number | string} [vuln_id]
 * @property {string} [target]
 * @property {string} [source_ref]
 * @property {string} [captured_at]
 * @property {string} [agent]
 * @property {string} [found_by_agent]
 * @property {string} [file]
 *
 * @typedef {Object} ShotFilter
 * @property {string} [point_code]
 * @property {number | string} [hit_id]
 * @property {number | string} [asset_id]
 * @property {number | string} [vuln_id]
 * @property {number} [limit]
 *
 * @typedef {Object} RepresentativeGroup
 * @property {number} point_id
 * @property {string} point_code
 * @property {number[]} hit_ids
 * @property {number | null} asset_id
 * @property {string} [target]
 *
 * @typedef {Object} AttackFileInput
 * @property {string} [target]
 * @property {string} [target_kind]
 * @property {string} [name]
 * @property {'poc' | 'exp' | 'script' | 'wordlist' | 'other'} [kind]
 * @property {string} [content]
 * @property {string} [path]
 * @property {string} [description]
 * @property {string} [evidence]
 * @property {number | null} [asset_id]
 * @property {number | null} [vuln_id]
 * @property {string} [created_by]
 *
 * @typedef {Object} AttackFileFilter
 * @property {string} [target]
 * @property {AttackFileInput['kind']} [kind]
 */
  /* ------------------------------------------------------------------ 证据截图 */
  /** 截图落盘目录：`<靶标目录>/shots`。与 attack-files 平级，方便整包拷贝交付。 */
/**
 * @param {EvidenceStore} store
 * @param {string} id
 * @returns {string}
 */
function shotsDirOf(store, id) { return join(store.dirOf(id), 'shots') }

  /**
   * 登记一张证据截图（把图片拷进靶标目录，库里只存文件名与元数据）。
   *
   * 为什么必须显式区分 kind：
   *   · `screenshot` —— 现场截图，可以直接当验收材料；
   *   · `card`       —— 由当日记录生成的"证据摘录卡"，**不是现场截图**。
   *   两者混在一起，验收人会把生成的卡当成现场证据 —— 这是最不能出的事，
   *   所以库里存 kind、面板与报告都按它标不同颜色与文案。
   *
   * @param id - 靶标 id。
   * @param shot - `{ path | data_base64, label, note, kind, point_code, hit_id, asset_id, target, source_ref, captured_at, agent }`
   */
/**
 * @param {EvidenceStore} store
 * @param {string} id
 * @param {ShotInput} shot
 */
function addShot(store, id, shot = {}) {
    const db = store.db(id)
    const dir = shotsDirOf(store, id)
    mkdirSync(dir, { recursive: true })
    const kind = shot.kind === 'card' ? 'card' : 'screenshot'
    /* 文件名：显式给就用给的（去路径分隔符），否则按 时间-得分点-序号 生成 */
    const ext = (() => {
      const src = String(shot.path || '')
      const m = /\.([A-Za-z0-9]{2,5})$/.exec(src)
      return m === null ? 'png' : m[1].toLowerCase()
    })()
    const stamp = String(shot.captured_at || new Date().toISOString()).replace(/[-:T]/g, '').slice(0, 14)
    const slug = String(shot.point_code || 'shot').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'shot'
    let file = String(shot.file || '').trim().replace(/[/\\]/g, '-')
    if (file === '') {
      let n = 1
      do { file = stamp + '-' + slug + '-' + String(n).padStart(2, '0') + '.' + ext; n += 1 }
      while (existsSync(join(dir, file)))
    }
    const dest = assertPathWithin(join(dir, file), [dir])
    let buf = null
    if (typeof shot.data_base64 === 'string' && shot.data_base64.trim() !== '') {
      buf = Buffer.from(shot.data_base64.replace(/^data:[^,]+,/, ''), 'base64')
    } else if (typeof shot.path === 'string' && shot.path.trim() !== '') {
      /* H3（第 3 轮审查）：这里以前只有 existsSync，`{"path":"/etc/passwd"}` 就能把
         本机任意可读文件拷进靶标再从面板读回。和 savePoc/addAttackFile 走同一道闸：
         只允许工作区或临时目录，且按 realpath 判（防软链绕）。 */
      const src = assertImportSource(store, shot.path, store.dirOf(id))
      if (!existsSync(src)) throw new Error('shot source not found: ' + shot.path)
      buf = readFileSync(src)
    } else {
      throw new Error('shot path or data_base64 required')
    }
    if (buf.length === 0) throw new Error('shot file is empty')
    /* P0-4：先落 tmp，库行写成功后再 rename，避免「盘上已覆盖、库里仍旧」。
       V2：同名重登记必须 upsert，不能 DELETE+INSERT —— 那样第二次只传 data_base64 时
       label/target/point_id/hit_id/asset_id 全被清成 null，shot id 也变了（报告里按 id 引用的图会断）。 */
    const sameFile = db.prepare('SELECT id FROM shot WHERE file = ?').get(file)
    const tmpDest = dest + '.' + String(process.pid) + '.tmp'
    writeFileSync(tmpDest, buf)
    const mime = /^\x89PNG/.test(buf.slice(0, 4).toString('latin1')) ? 'image/png'
      : (buf.slice(0, 2).toString('latin1') === '\xff\xd8' ? 'image/jpeg'
        : (buf.slice(0, 4).toString('latin1') === 'RIFF' ? 'image/webp' : 'application/octet-stream'))
    const dim = pngSize(buf)
    const pointId = (() => {
      const code = String(shot.point_code || '').trim()
      if (code === '') return shot.point_id === undefined || shot.point_id === null ? null : Number(shot.point_id)
      const row = db.prepare('SELECT id FROM score_point WHERE code = ?').get(code)
      return row === undefined ? null : Number(row.id)
    })()
    const now = nowIso()
    let cur
    try {
      db.exec('BEGIN')
      cur = db.prepare(`INSERT INTO shot (point_id, hit_id, asset_id, vuln_id, target, label, note,
          file, kind, mime, bytes, width, height, sha256, source_ref, captured_at, found_by_agent, agent, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(file) DO UPDATE SET
          point_id = COALESCE(excluded.point_id, shot.point_id),
          hit_id = COALESCE(excluded.hit_id, shot.hit_id),
          asset_id = COALESCE(excluded.asset_id, shot.asset_id),
          vuln_id = COALESCE(excluded.vuln_id, shot.vuln_id),
          target = COALESCE(excluded.target, shot.target),
          label = COALESCE(excluded.label, shot.label),
          note = COALESCE(excluded.note, shot.note),
          kind = excluded.kind,
          mime = excluded.mime, bytes = excluded.bytes,
          width = excluded.width, height = excluded.height,
          sha256 = excluded.sha256,
          source_ref = COALESCE(excluded.source_ref, shot.source_ref),
          captured_at = excluded.captured_at,
          found_by_agent = COALESCE(excluded.found_by_agent, shot.found_by_agent),
          agent = COALESCE(excluded.agent, shot.agent)`).run(
        pointId,
        shot.hit_id === undefined || shot.hit_id === null ? null : Number(shot.hit_id),
        shot.asset_id === undefined || shot.asset_id === null ? null : Number(shot.asset_id),
        shot.vuln_id === undefined || shot.vuln_id === null ? null : Number(shot.vuln_id),
        String(shot.target || '').trim() || null,
        String(shot.label || '').trim() || null,
        String(shot.note || '').trim() || null,
        file, kind, mime, buf.length, dim.width, dim.height,
        createHash('sha256').update(buf).digest('hex'),
        String(shot.source_ref || shot.path || '').trim() || null,
        String(shot.captured_at || now).trim(),
        String(shot.agent || '').trim() || null,
        String(shot.agent || '').trim() || null,
        now,
      )
      /* rename 放在提交之前：库里这一行成功、盘上还是旧字节的组合不会出现。 */
      renameSync(tmpDest, dest)
      db.exec('COMMIT')
    } catch (e) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      try { unlinkSync(tmpDest) } catch { /* ignore */ }
      throw e
    }
    /* upsert 之后 lastInsertRowid 不可靠（冲突分支返回的是别的插入），按 file 回查。 */
    const row = db.prepare('SELECT id FROM shot WHERE file = ?').get(file)
    const rowId = row === undefined ? Number(cur.lastInsertRowid) : Number(row.id)
    return { ok: true, id: rowId, updated: sameFile !== undefined, file: file, kind: kind, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') }
  }

  /** 证据截图列表（可按得分点 / 命中 / 资产过滤）。 */
/**
 * @param {EvidenceStore} store
 * @param {string} id
 * @param {ShotFilter} f
 */
function listShots(store, id, f = {}) {
    const db = store.db(id)
    const where = []
    const args = []
    if (f.point_code !== undefined && f.point_code !== null && String(f.point_code) !== '') {
      where.push('s.point_id = (SELECT id FROM score_point WHERE code = ?)')
      args.push(String(f.point_code))
    }
    /** @type {Array<[string, keyof ShotFilter]>} */
    const filters = [['hit_id', 'hit_id'], ['asset_id', 'asset_id'], ['vuln_id', 'vuln_id']]
    for (const [col, key] of filters) {
      const value = f[key]
      if (value !== undefined && value !== null && String(value) !== '') {
        where.push('s.' + col + ' = ?')
        args.push(Number(value))
      }
    }
    const sql = `SELECT s.*, p.code AS point_code, p.name AS point_name
      FROM shot s LEFT JOIN score_point p ON p.id = s.point_id
      ${where.length > 0 ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY s.captured_at, s.id LIMIT ?`
    const items = db.prepare(sql).all(...args, clampLimit(f.limit, 500, 2000))
    return {
      ok: true,
      items: items.map((/** @type {any} */ x) => Object.assign({}, x, { url: shotUrlOf(id, x) })),
      total: items.length,
    }
  }

  /** 截图的可访问引用：面板/报告里贴的就是它（相对靶标目录）。 */
/**
 * @param {string} id
 * @param {{ file: string }} shot
 * @returns {string}
 */
function shotUrlOf(id, shot) { return 'shots/' + shot.file }

  /** 删除一张截图（连同磁盘文件）。 */
/**
 * @param {EvidenceStore} store
 * @param {string} id
 * @param {number | string} shotId
 */
function deleteShot(store, id, shotId) {
    const db = store.db(id)
    const row = db.prepare('SELECT * FROM shot WHERE id = ?').get(Number(shotId))
    if (row === undefined) throw new Error('shot not found: ' + shotId)
    try {
      const p = assertPathWithin(join(shotsDirOf(store, id), row.file), [shotsDirOf(store, id)])
      if (existsSync(p)) rmSync(p, { force: true })
    } catch { /* 文件不在就当已删 */ }
    db.prepare('DELETE FROM shot WHERE id = ?').run(Number(shotId))
    return { ok: true, id: Number(shotId) }
  }

  /**
   * 读一张截图的字节（面板用 `<img src="data:...">` 显示）。
   * 走 base64 而不是新开静态路由：这条 HTTP 桥已经做了同源校验，
   * 再开一个能按文件名读任意路径的静态入口，等于绕开校验读靶标目录。
   */
/**
 * @param {EvidenceStore} store
 * @param {string} id
 * @param {number | string} shotId
 */
function readShot(store, id, shotId) {
    const db = store.db(id)
    const row = db.prepare('SELECT * FROM shot WHERE id = ?').get(Number(shotId))
    if (row === undefined) throw new Error('shot not found: ' + shotId)
    const p = assertPathWithin(join(shotsDirOf(store, id), row.file), [shotsDirOf(store, id)])
    if (!existsSync(p)) throw new Error('shot file missing on disk: ' + row.file)
    const buf = readFileSync(p)
    return { ok: true, id: Number(row.id), mime: row.mime || 'image/png', bytes: buf.length, base64: buf.toString('base64') }
  }
  /**
   * 给一批得分条目挂"代表截图"，**每个得分点最多 3 张**（批量得分点如终端权限会有几十条命中，
   * 逐条贴图既没信息量又把页面/报告撑爆）。
   *
   * 选取优先级：命中级 > 得分点+目标级 > 得分点级；同一优先级里现场截图优先于生成的证据卡。
   *
   * @param id - 靶标 id。
   * @param groups - `[{ point_id, point_code, hit_ids: number[], asset_id, target }]`
   * @param limit - 每个得分点最多几张（默认 3）。
   */
/**
 * @param {EvidenceStore} store
 * @param {string} id
 * @param {RepresentativeGroup[]} groups
 * @param {number} limit
 * @returns {Map<number, any[]>}
 */
function representativeShots(store, id, groups, limit = 3) {
    const db = store.db(id)
    let all = []
    try { all = db.prepare('SELECT * FROM shot ORDER BY captured_at, id').all() } catch { all = [] }
    if (all.length === 0) return new Map()
    const byHit = new Map()
    const byPoint = new Map()
    for (const sh of all) {
      if (sh.hit_id !== null && sh.hit_id !== undefined) {
        if (!byHit.has(Number(sh.hit_id))) byHit.set(Number(sh.hit_id), [])
        byHit.get(Number(sh.hit_id)).push(sh)
      }
      if (sh.point_id !== null && sh.point_id !== undefined) {
        if (!byPoint.has(Number(sh.point_id))) byPoint.set(Number(sh.point_id), [])
        byPoint.get(Number(sh.point_id)).push(sh)
      }
    }
    /** @param {any} sh */
    const rank = (sh) => (sh.kind === 'card' ? 1 : 0)
    const out = new Map()
    for (const g of groups) {
      /* 候选池按"关联强度"分层：命中级 → 目标/资产级 → 得分点级。
         同一层内**现场截图优先于生成的证据卡**，再按时间 —— 否则批量得分点里
         后补的卡片会把真截图挤出前 3 张（实测：60 台终端只挑出 3 张卡片）。 */
      const pool = []
      for (const hid of (g.hit_ids || [])) pool.push(...(byHit.get(Number(hid)) || []))
      const pointShots = byPoint.get(Number(g.point_id)) || []
      for (const sh of pointShots) {
        if (g.target && sh.target && String(sh.target) === String(g.target)) pool.push(sh)
        else if (g.asset_id !== null && g.asset_id !== undefined && sh.asset_id === g.asset_id) pool.push(sh)
      }
      for (const sh of pointShots) pool.push(sh)
      const picked = []
      const seen = new Set()
      const ordered = pool.slice().sort((a, b) => rank(a) - rank(b)
        || String(a.captured_at || '').localeCompare(String(b.captured_at || ''))
        || Number(a.id) - Number(b.id))
      for (const sh of ordered) {
        if (sh === undefined || sh === null || seen.has(sh.id)) continue
        seen.add(sh.id)
        picked.push(sh)
        if (picked.length >= limit) break
      }
      out.set(Number(g.point_id), picked)
    }
    return out
  }
  /** 攻击文件根目录：<靶标>/attack-files/<目标>/… */
/**
 * @param {EvidenceStore} store
 * @param {string} id
 * @returns {string}
 */
function attackFilesDirOf(store, id) { return join(store.dirOf(id), 'attack-files') }

  /**
   * 保存一个攻击文件到「目标文件夹」并登记。evidence 必填——只收录实际生效的东西。
   * @param id - 靶标 id。
   * @param f - `{ target, name, kind, content|path, description, evidence, asset_id?, vuln_id?, created_by? }`
   */
  /* 来源校验：导入文件时，来源必须落在 RedTeam 工作区或系统临时目录内。
     以前只校验目标路径，绝对路径来源（/etc/shadow、~/.ssh/id_rsa）可被原样复制入库。
     具体实现见 store-import-source.js。 */
/**
 * @param {EvidenceStore} store
 * @param {string} id
 * @param {AttackFileInput} f
 */
function addAttackFile(store, id, f = {}) {
    const db = store.db(id)
    const target = String(f.target || '').trim()
    if (target === '') throw new Error('attack file target required（IP / URL / C 段）')
    const name = String(f.name || '').trim().replace(/[/\\]/g, '-')
    if (name === '') throw new Error('attack file name required')
    const evidence = String(f.evidence || '').trim()
    if (evidence === '') throw new Error('attack file evidence required：只收录实际生效的脚本/POC/EXP，请写明验证效果')
    const slug = slugTarget(target)
    const dir = join(attackFilesDirOf(store, id), slug)
    mkdirSync(dir, { recursive: true })
    /* target 为 `..`/`.` 时 slugTarget 会原样返回，join 之后就跑出 attack-files/ 了。
       写路径也过一遍根目录校验，保证文件一定落在本靶标目录内。 */
    const filePath = assertPathWithin(join(dir, name), [attackFilesDirOf(store, id)])
    if (typeof f.content === 'string' && f.content.length > 0) {
      writeFileSync(filePath, f.content, 'utf8')
    } else if (typeof f.path === 'string' && f.path.length > 0) {
      const src = assertImportSource(store, f.path, store.dirOf(id))
      if (!existsSync(src)) throw new Error('source path not found: ' + f.path)
      copyFileSync(src, filePath)
    } else {
      throw new Error('attack file content or path required')
    }
    /** @type {AttackFileInput['kind']} */
    const kind = ['poc', 'exp', 'script', 'wordlist', 'other'].includes(f.kind ?? '') ? f.kind : 'script'
    db.prepare(`INSERT INTO attack_file(target, target_kind, name, kind, path, description, evidence, asset_id, vuln_id, created_by, created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(target, name) DO UPDATE SET
        kind = excluded.kind, path = excluded.path, description = excluded.description,
        evidence = excluded.evidence, created_at = excluded.created_at`).run(
      target, f.target_kind ?? null, name, kind, filePath,
      f.description ?? null, evidence, f.asset_id ?? null, f.vuln_id ?? null,
      f.created_by ?? null, nowIso(),
    )
    return { target, name, kind, path: filePath }
  }

/**
 * @param {EvidenceStore} store
 * @param {string} id
 * @param {AttackFileFilter} f
 */
function listAttackFiles(store, id, f = {}) {
    const db = store.db(id)
    const where = []
    const args = []
    if (f.target) { where.push('target = ?'); args.push(f.target) }
    if (f.kind) { where.push('kind = ?'); args.push(f.kind) }
    const clause = where.length ? 'WHERE ' + where.join(' AND ') : ''
    return db.prepare(`SELECT * FROM attack_file ${clause} ORDER BY target, name`).all(...args)
  }

  /** 攻击文件按目标分组（每个 IP / URL / C 段一个文件夹）。 */
/**
 * @param {EvidenceStore} store
 * @param {string} id
 */
function attackFileTree(store, id) {
    const groups = new Map()
    for (const row of listAttackFiles(store, id, {})) {
      if (!groups.has(row.target)) groups.set(row.target, { target: row.target, folder: slugTarget(row.target), count: 0, files: [] })
      const g = groups.get(row.target)
      g.files.push(row)
      g.count++
    }
    return Array.from(groups.values()).sort((a, b) => b.count - a.count || a.target.localeCompare(b.target))
  }

/**
 * @param {EvidenceStore} store
 * @param {string} id
 * @param {number | string} fileId
 */
function readAttackFile(store, id, fileId) {
    const row = store.db(id).prepare('SELECT * FROM attack_file WHERE id = ?').get(Number(fileId))
    if (row === undefined) return undefined
    let content = ''
    try {
      /* path 来自库列（智能体写过）：必须限定在本靶标目录内，否则面板会变成任意文件读取器 */
      const safe = assertPathWithin(row.path, [store.dirOf(id)])
      content = readFileSync(safe, 'utf8')
    } catch (error) {
      content = '（拒绝或读取失败：' + (error instanceof Error ? error.message : String(error)) + '）'
    }
    return { ...row, content }
  }
export {
  shotsDirOf,
  addShot,
  listShots,
  shotUrlOf,
  deleteShot,
  readShot,
  representativeShots,
  attackFilesDirOf,
  addAttackFile,
  listAttackFiles,
  attackFileTree,
  readAttackFile,
}
