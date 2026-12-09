# Purge Ultra 1.4.0-alpha.3 第三阶段第一批升级报告

## 1. 本批次目标

第三阶段为资产分析能力升级。本批次先修复资产导入、观察记录和图谱关系的可追溯性，并统一域名身份键，优先保护现有 SQLite 数据正确性。源码基线为 `1.4.0-alpha.2`，原始 ZIP 保持只读。

## 2. 基线与源码盘点

- 基线包：`Purge-Ultra-1.4.0-alpha.2-第二阶段优化.zip`
- 基线 SHA-256：`77c91b1bce557ed70ba02e6e4ea660eb7e96837f3371a9606f786a490bd24284`
- 基线 ZIP 完整性：`unzip -t` 检查通过，无损坏条目。
- 盘点模块：`lib/redteam/store-core.js`、`schema.js`、`store.js`、`tools.js`、`client.js`、`ui.js`。
- 现有结构已包含 `asset`、`asset_name`、`port`、`service`、`fingerprint`、`observation`、`edge`、`scan_run` 等表，并已有资产查询、图谱和发现时间线能力。本批次选择修复现有链路，不另建资产子系统。

## 3. 发现并修复的问题

### 3.1 扫描批次 ID 写错字段

旧逻辑在 `importBundle()` 调用 `#observe()` 时把 `runId` 作为最后一个参数传入，但 `#observe()` 将它写进 `observation.raw_ref`，没有写进 schema 已有的 `observation.scan_run_id`。结果是观察记录无法按扫描批次关联，`raw_ref` 还被污染成数字 ID。

修复后：
- `#observe()` 将扫描批次 ID 写入 `scan_run_id`。
- `raw_ref` 独立保留，当前没有真实引用时写 `NULL`。
- 测试验证观察记录 `scan_run_id` 与 `scan_run.id` 相同，`raw_ref` 为 `NULL`。

### 3.2 图谱关系边缺少扫描批次关联

旧 `#edge()` 插入时未写 `edge.scan_run_id`。修复后导入的域名解析边和 bundle 自带关系边均记录批次 ID；冲突更新时刷新 `last_seen`，并保留已有批次关联，新的非空批次 ID 可更新最近关联。

### 3.3 域名身份键不统一

旧逻辑直接使用外部输入名称作为 `asset_name` 唯一键和图谱边 ID。DNS 名称大小写不敏感，末尾根点也不改变域名身份，因此 `Example.COM.` 和 `example.com` 会形成重复项。

修复后统一 trim、转小写、移除末尾根点；名称为空时拒绝导入。名称写入仍在 `importBundle()` 事务内，校验失败会回滚本批次资产和扫描记录。

### 3.4 查询索引

新增三个幂等索引：
- `ix_obs_scan_run`：按扫描批次检索观察记录。
- `ix_obs_provenance_time`：按来源和采集时间检索观察记录。
- `ix_asset_discovered`：按资产发现时间检索。

## 4. 文件改动

- `lib/redteam/store-core.js`
- `lib/redteam/schema.js`
- `test/regression/asset-ingest-integrity.test.mjs`（新增）
- `package.json`
- `CHANGELOG.md`
- `UPGRADE-REPORT-1.4.0-alpha.3.md`
- `MANIFEST.json`（重新生成）

## 5. 测试结果

| 测试项 | 结果 |
|---|---:|
| 新增资产导入专项 | 3/3 通过 |
| 资产/存储相关回归组合 | 17/17 通过 |
| `npm run check` | 通过 |
| `npm run test:safety` | 58/58 通过 |
| 全量 `npm test` | 180 秒上限超时；终止前已完成 402 个测试组，进入下一组后被终止；此前未观察到失败，但全量不通过/不完整 |
| ESLint | 未运行，未安装依赖目录中的 ESLint |
| `npm run audit` / `npm run check:anchors` | 因缺少真实 DSH 宿主目录，分别以 exit 2 提示 `--ai-base`；属于环境阻塞 |
| `node scripts/selfcheck.mjs` | 13 项中 12 项通过；唯一失败为宿主目录不可定位；语法、字典、MANIFEST 完整性、冒烟均通过 |
| Node 24.9+ | 未验证；当前 Node 22.16.0 |
| 真实 DSH 宿主 | 未验证，当前环境没有宿主 |

本批次专项回归命令覆盖新资产测试、既有 store 修复、store 边界、URL scheme 和 Web 列表限制。测试进程显示 Node SQLite ExperimentalWarning；测试结果通过。

## 6. 数据库兼容与回滚

- 无新增表、无新增列、无重建、无删除数据。
- 只新增 `CREATE INDEX IF NOT EXISTS` 索引，老库可幂等建立。
- 代码回滚至 alpha.2 不要求数据库降级；新索引不会破坏旧代码。需要清理索引时应先备份数据库，再在副本中执行 `DROP INDEX IF EXISTS ix_obs_scan_run; DROP INDEX IF EXISTS ix_obs_provenance_time; DROP INDEX IF EXISTS ix_asset_discovered;`。
- 本批次没有执行旧库备份恢复演练，因此不声称已验证完整恢复流程。

## 7. 未完成项目

本批次仅完成第三阶段第一批。后续仍需：
1. IPv6 等价文本地址的规范化和历史重复记录处理方案（先制定无损迁移策略，不直接合并旧资产）。
2. 多来源观察记录、原始值和冲突的独立保留/展示。
3. 资产质量评分与存在概率分离，评分因素可解释。
4. 首次发现、最近发现、最近变化和消失检测语义。
5. 图谱分页/采样、查询性能和大规模数据压力测试。
6. SQLite 迁移备份/失败回滚专项。
7. 工具输出解析到资产库的端到端导入验证，以及真实 DSH 面板流程。
8. Node 24.9+、Android/Termux、Linux、Windows 工具链矩阵验证。

## 8. 安全边界

本批次只增强资产数据完整性、来源追溯和查询效率；不增加第三方目标扫描或利用能力，不改动用户已决定保留的红队授权提示机制。
