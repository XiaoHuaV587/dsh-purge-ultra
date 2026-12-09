# Purge Ultra 1.4.0-alpha.5 第四阶段第一批升级报告

## 1. 本批次范围

第四阶段“漏洞分析能力升级”的第一批，重点是漏洞记录规范化、证据质量分诊和 Nuclei 已有 JSONL 输出的安全解析。当前工作在离线源码环境完成；不要求用户在手机上安装或运行 DSH。

## 2. 实际改动

- 新增 `lib/redteam/vuln-analysis.js`：CVE 编号规范化、confidence 校验、解释型分诊评分、Nuclei JSONL 解析。
- `addVuln` 写入时规范化 CVE，校验 confidence 必须在 0 到 1 之间；保留既有短编号格式兼容。
- `listVulns` 返回每条漏洞的 `triage`，包含优先级分数、严重级基础权重、置信度、证据完整度和解释。
- 新增 `redteam_vuln_import_nuclei` 工具，导入已经生成的 Nuclei JSONL 结果；导入条目固定为 `candidate`，不会自动确认为漏洞。
- 导入解析设置 1 MiB 和 10,000 行上限；坏 JSON 行单独记录，不影响其他有效行；批量写入使用 `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`。
- 新增 `test/regression/vuln-analysis-stage4.test.mjs`。

## 3. 评分说明

本批次的 `priority_score` 是内部排查优先级，不是 CVSS，不代表漏洞利用成功概率，也不代表目标被攻陷概率。严重级、confidence 和证据完整度分别保留；分数附有解释，不能代替人工复核。

## 4. 安全边界

- 不执行 Nuclei，不运行导入文件中的模板、脚本或 POC。
- 不新增主动扫描、漏洞利用、凭据窃取或第三方目标操作能力。
- 不自动把候选项提升为 `confirmed`。
- 不修改用户决定保留的红队授权提示机制。

## 5. 数据库与兼容性

- 无新增表、列、索引或数据库迁移。
- 旧数据库可直接使用；旧漏洞记录在查询时计算 triage，不需要回填。
- 新写入 CVE 会去除首尾空格并转为大写。为兼容既有项目数据，保留 `CVE-YYYY-N` 这种历史短编号格式。
- confidence 仅接受有限数值 0 到 1；超范围或非数字会拒绝，避免脏值进入库。
- 回滚代码无需数据库降级；新增数据仍是既有 vuln 表记录。建议回滚前备份数据库。

## 6. 测试结果

- 新增漏洞分析专项：6/6 通过。
- 与漏洞记录相关的既有回归组合：41/41 通过（包含本批新增用例及既有审计/修复用例）。
- `npm run check`：通过。
- `npm run test:safety`：58/58 通过。
- `npm run prompt:check`：通过。
- `npm run test:smoke`：通过。
- `npm test`：执行 180 秒后超时；超时前已运行到第 427 个测试套件附近，进程被终止，不能宣称全量通过。
- ESLint：未执行，当前环境未安装 `node_modules/.bin/eslint`。
- `npm run audit` 与 `npm run check:anchors`：未能执行宿主检查，环境缺少 `--ai-base` 指定的 DSH 宿主目录。
- 当前运行环境 Node 22.16.0，项目要求 Node >=24.9；目标版本未验证。
- Android/Termux、Linux、Windows 矩阵未验证。

## 7. 下一批建议

- 漏洞去重键与跨来源证据合并，避免不同来源覆盖彼此证据。
- 增加漏洞状态流转审计与误报/无法验证原因。
- 增加 Nuclei 字段映射覆盖测试及更多工具输出格式解析器。
- CVE 与组件/版本匹配应以可靠的版本范围数据为依据；未知版本不做确定性命中。
- 完成 evidence 与资产/端口/扫描批次的可追溯关联。
