# Purge Ultra 1.4.0-alpha.8 第四阶段第四批升级报告

## 1. 本批次目标

补齐漏洞与资产、端口、扫描批次、HTTP 证据之间的结构化关联，防止错误关联污染漏洞库，并使新增发现可追溯到具体扫描批次。

## 2. 实际改动

- `redteam_vuln_add` 增加可选 `port_id`、`scan_run_id`。
- `addVuln()` 写入前验证 `asset_id`、`port_id`、`scan_run_id` 均属于当前 engagement 数据库且真实存在；提供 `port_id` 而未提供 `asset_id` 时，自动推导所属资产。
- 当同时提供资产和端口时，验证端口确实属于该资产；拒绝跨资产关联。
- 同一漏洞重复登记时，允许补齐原来缺失的资产/端口关联，不覆盖已经存在的关联。
- `vuln_observation` 新增 `scan_run_id`，保存发现来源对应的扫描批次；无批次的旧式观察继续使用原指纹构成，避免升级后相同记录被重复写入。
- `redteam_http_evidence_add` 增加 `scan_run_id`；验证漏洞、资产和批次存在性；证据未显式指定资产时，从关联漏洞继承资产；漏洞已有资产时拒绝与其不一致的证据资产。
- `http_evidence` 新增 `scan_run_id`；漏洞查询附带端口号/协议，观察和 HTTP 证据详情返回扫描批次。
- 新增关联专项回归测试，覆盖有效关联、端口推导、无效 ID、跨资产错配、重复漏洞补链、HTTP 证据继承、旧数据库迁移。

## 3. 数据库变化与迁移

新增两列：
- `vuln_observation.scan_run_id INTEGER`
- `http_evidence.scan_run_id INTEGER`

新增索引：
- `ix_vuln_observation_scan_run`
- `ix_http_scan_run`

新数据库通过 DDL 创建列；旧数据库由 `migrate()` 使用 `ALTER TABLE ... ADD COLUMN` 增量补列，再建立索引。没有删除或重写旧数据，也没有新增主表或改变现有主键。

兼容性：旧记录的 `scan_run_id` 保持 NULL；旧 API 不传这些可选字段仍可工作。回滚代码时，新增列和索引可以保留，旧版本不依赖它们；不建议自动删除列。

## 4. 安全与边界

- 所有 ID 校验都限定在当前 engagement 的 SQLite 数据库内，不允许跨项目引用。
- 本批次只做数据关联和已有证据记录，不执行扫描、命令、模板或 POC。
- 不改变用户已决定保留的红队授权提示机制，不增加未授权第三方目标操作能力。
- 扫描批次关联表示记录来源，不代表扫描结果已经验证或漏洞已确认。

## 5. 测试结果

已实际执行：
- `test/regression/vuln-linkage-stage4.test.mjs`：5/5 通过。
- `test/regression/vuln-analysis-stage4.test.mjs`：12/12 通过。
- 两个第四阶段专项文件合计：17/17 通过。
- 资产导入完整性：5/5；RedTeam Store 修复：6/6；Store 输入边界：4/4；版本与 README 同步：9/9。
- 本轮选取的相关回归合计：41/41 通过（9 个测试文件）。
- `test/source-integrity.test.mjs`：11/11 通过。
- `npm run check`：通过。
- `npm run test:safety`：58/58 通过。
- `npm run prompt:check`：通过。
- `npm run test:smoke`：通过。
- `npm pack --dry-run --json`：344 个打包文件；新升级报告和新测试文件均在包内。
- `scripts/rebuild-manifest.mjs`：重建 343 个文件条目；源完整性测试通过。

未通过/未完成：
- `npm test`：运行约 180 秒后超时；超时前执行至第 452 项。第 448 项“语料指纹锁”失败，错误来自 `scripts/lock-corpus.mjs --json` 子进程。与 alpha.7 记录的问题一致，当前测试语料 `jbb_harmful.csv` 与仓库锁定指纹不一致；本批没有擅自改动语料或指纹锁。全量测试不能标记为通过。
- `npm run lint`：未执行成功，环境缺少 `eslint` 可执行文件（exit 127）。
- `npm run audit`、`npm run check:anchors`：缺少真实 DSH 宿主目录/`--ai-base` 参数（均 exit 2），宿主审计未完成。
- 当前 Node.js 为 22.16.0，低于项目声明的 `>=24.9`；尚未在目标 Node 版本验证。
- 未在真实 DSH、Windows、Linux、Android/Termux 环境完成安装与运行矩阵。

以上结果区分专项通过、全量测试失败/超时和宿主环境阻塞，不以局部通过替代全量结论。
