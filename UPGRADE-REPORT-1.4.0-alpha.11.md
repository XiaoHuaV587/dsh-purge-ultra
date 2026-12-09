# Purge Ultra 1.4.0-alpha.11 第六阶段完整升级报告

## 1. 阶段目标

完成知识库与 POC 资料管理阶段：在不改变既有红队工具执行语义的前提下，补齐条目生命周期元数据、版本与来源修订记录、维护历史、逐次复用历史，以及与漏洞/资产/HTTP 证据/扫描批次的引用关联。

用户对本阶段明确提出：内容涉及既有红队预设功能，不要擅自增加安全措施或拦截功能。本阶段按此要求执行。

## 2. 实际改动

### 2.1 知识条目元数据

`poc` 表新增字段：
- `lifecycle_status`：资料状态标记，常用值 draft/current/deprecated/archived；这是纯元数据，不会自动执行、禁用或拦截条目。
- `tested_versions`：记录已测试的组件版本范围，与原 `versions` 影响版本描述分开。
- `source_revision`：来源提交号、模板修订号或上游版本标识。
- `last_reviewed_at`：最近复核时间。
- `review_note`：最近复核备注。

原有 `verified` / `verified_note` 字段语义保持不变，不将 lifecycle_status 与 verified 混为一谈。

### 2.2 维护历史与复用历史

新增 `poc_history`：记录条目创建、字段更新、关联引用和复用事件；保存操作者、事件详情与时间。历史详情只记录字段名和元数据，不复制 POC 正文。

新增 `poc_usage`：每次 `redteam_poc_use` 除更新既有 `hit_count` / `used_on` 外，另存一条使用记录，包含目标、engagement、资产、操作者、备注和时间。

### 2.3 关联引用

新增 `poc_reference`：可为知识条目记录 vulnerability、asset、http_evidence、scan_run 或 external 类型引用，保存引用 ID、靶标 ID、标签、备注和时间。引用为知识库中的元数据链接，不会自动读取或执行引用对象。重复引用（包括 engagement_id 为空的情况）会更新既有记录，不重复堆积。

### 2.4 工具与导入兼容

新增工具：
- `redteam_poc_history`
- `redteam_poc_reference_add`
- `redteam_poc_reference_list`

扩展既有 `redteam_poc_add`、`redteam_poc_update`、`redteam_poc_search`、`redteam_poc_list` 和 `redteam_poc_use`，保留旧参数与返回字段兼容。JSON 批量导入保留新增生命周期、测试版本、来源修订与复核元数据；原有按 code 判重逻辑保持不变。

`pocStats()` 增加生命周期分布统计。`getPoc()` 附带最近 20 条维护历史、复用历史和关联引用。

## 3. 数据库变化、迁移与回滚

### 新增列

- `poc.lifecycle_status TEXT NOT NULL DEFAULT 'current'`
- `poc.tested_versions TEXT`
- `poc.source_revision TEXT`
- `poc.last_reviewed_at TEXT`
- `poc.review_note TEXT`

### 新增表与索引

- `poc_history`，索引 `ix_poc_history_poc(poc_id, id)`
- `poc_usage`，索引 `ix_poc_usage_poc(poc_id, id)`
- `poc_reference`，索引 `ix_poc_reference_poc(poc_id, id)`
- 新增索引 `ix_poc_lifecycle(lifecycle_status)`

旧 `knowledge.db` 由 `migrateKnowledge()` 先检查列，再使用 `ALTER TABLE` 增量补列；附属表和索引通过 `CREATE ... IF NOT EXISTS` 创建。旧条目 lifecycle_status 默认 current；不回填虚构的测试版本、复核时间或历史事件。原正文、code、verified、来源和既有使用计数均保留。

回滚：恢复 alpha.10 插件代码即可。新增列和附属表可以保留，alpha.10 不依赖这些新对象；无需删除数据库列或表。若要完全回滚数据，先备份 `knowledge.db`，再由维护人员按需处理新增元数据表。

## 4. 按用户要求保留的行为

本阶段没有新增安全拦截、授权判断、POC 内容过滤、自动禁用、执行限制或红队策略变更。没有改变既有 POC/EXP 内容存取工具的行为，没有修改用户此前决定保留的红队授权提示机制，也没有修改 DSH 调度架构。

新增 lifecycle_status 只用于资料管理与检索，不会影响现有工具能否使用条目。

## 5. 测试结果

### 新增与相关专项

- `knowledge-stage6.test.mjs`：8/8 通过。
- 与知识库/POC、导入、存储、第五阶段协作和第四阶段漏洞关联相关的 11 个测试文件：123/123 通过。
- 覆盖新条目元数据、旧库迁移、生命周期筛选、复核历史、逐次复用、关联引用幂等（含 NULL engagement）、JSON 导入元数据保留、删除时附属记录清理，以及第四/第五阶段回归。

### 其他检查

- `npm run check`：通过。
- `npm run test:safety`：58/58 通过。该项是项目既有安装安全回归，不代表本阶段新增红队拦截。
- `npm run prompt:check`：通过。
- `npm run test:smoke`：通过。
- `test/source-integrity.test.mjs`：最终 MANIFEST 重建后 11/11 通过。
- `test/regression/sync-readme-version.test.mjs`：1/1 通过。
- 修复 `scripts/verify-versions.mjs` 将 alpha 版本按点拆分后生成 `NaN` 版本的问题；版本仓端到端验收改用有效 `-verify.1` 后缀。
- `node scripts/verify-versions.mjs`：9/9 检查通过，覆盖版本仓安装、升级保留、当前挂载识别、回滚和无效版本拒绝。
- `npm pack --dry-run --json`：通过，350 个打包文件，解包大小约 5.8 MB；升级报告和新增专项测试均包含在包内。

### 未通过或未完成

- 全量 `npm test`：执行环境约 200 秒超时；日志到第 506 项附近后被终止。第 451 项“语料指纹锁”失败，子进程 `scripts/lock-corpus.mjs --json` 返回非零，与此前 alpha.7/alpha.8/alpha.10 记录的问题相同。本阶段没有修改语料文件或指纹锁。不能将全量测试标记为通过。
- ESLint：环境缺少 `eslint` 可执行文件，未能运行。
- `npm run audit`、`npm run check:anchors`：缺少真实 DSH 宿主目录/`--ai-base`，未能执行。
- 当前 Node.js 为 v22.16.0，项目声明 `>=24.9`；未在 Node 24.9+ 验证。
- 未在真实 DSH、Windows、Linux、Android/Termux 完成安装与运行矩阵。

## 6. 交付清单

- 完整插件 ZIP：Purge Ultra 1.4.0-alpha.11
- 本报告：`UPGRADE-REPORT-1.4.0-alpha.11.md`
- 已更新 `CHANGELOG.md`、README 版本号、`package.json`、`MANIFEST.json`
- 新增回归测试：`test/regression/knowledge-stage6.test.mjs`
- 最终 SHA-256、MANIFEST 文件数与 ZIP 完整性检查结果以交付说明为准。
