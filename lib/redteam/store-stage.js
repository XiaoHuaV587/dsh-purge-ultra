/**
 * 攻击链阶段归属的纯判定逻辑。
 *
 * 本模块不持有数据库句柄、不读写宿主文件、不访问 Cordis；只根据得分点记录、
 * 显式阶段覆盖表和资产/目标地址推导阶段 code，便于把阶段口径从 `store-core.js`
 * 的查询/状态层中拆出独立边界。
 */
import { scopeOfIp } from './ip-utils.js'
import { POINT_STAGE_OVERRIDE } from './store-metadata-data.js'

/**
 * 自动推导一条得分属于哪个阶段：
 *   ① 显式 stage_code 优先；
 *   ② 类型特判（POINT_STAGE_OVERRIDE）；
 *   ③ 按命中资产的内外网归属；
 *   ④ 没有 asset_id 时按 target 里的地址判断。
 * @param {object} hit - 得分命中记录。
 * @param {string} [hit.stage_code] - 显式阶段 code。
 * @param {string} [hit.code] - 得分点 code。
 * @param {string} [hit.target] - 目标地址或描述。
 * @param {string} [assetScope] - 资产归属：`internal` / `external`。
 * @returns {'recon'|'internet'|'boundary'|'internal'|'target'|string} 阶段 code。
 */
export function scoreStageOf(hit, assetScope) {
  if (hit && typeof hit.stage_code === 'string' && hit.stage_code !== '') return hit.stage_code
  /* 用 hasOwnProperty 守卫，避免 hit.code 撞上原型成员（constructor/toString/…）。 */
  const code = hit && hit.code
  const override = (code !== null && code !== undefined
    && Object.prototype.hasOwnProperty.call(POINT_STAGE_OVERRIDE, code))
    ? POINT_STAGE_OVERRIDE[code]
    : undefined
  if (override !== undefined) return override
  if (assetScope === 'internal') return 'internal'
  if (assetScope === 'external') return 'internet'
  const t = String((hit && hit.target) || '')
  const m = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/.exec(t)
  if (m !== null) return scopeOfIp(m[1]) === 'internal' ? 'internal' : 'internet'
  return 'internet'
}
