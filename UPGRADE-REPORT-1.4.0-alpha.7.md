# Purge Ultra 1.4.0-alpha.7 第四阶段第三批升级报告

## 1. 本批次范围

本批次继续漏洞分析能力升级，增加保守型组件版本范围判断和 SARIF 2.1.0 结果导入。工作在离线源码环境完成，不要求用户在手机端安装或执行 DSH。

## 2. 实际改动

- 新增 `evaluateAffectedVersion()`：仅按调用方明确提供的 `introduced`、`fixed`、`last_affected` 范围比较数字点分版本。
- 检测版本缺失、预发布/非数字版本、范围缺失、范围边界矛盾时返回 `unknown`，不推断 CVE 的官方受影响版本。
- 新增 `parseSarif()`：解析 SARIF 2.1.0 的 runs/results、规则 ID、标题、CVE、严重级、消息和首个文件 URI。
- 新增 `RedteamStore.importSarifFindings()` 和 DSH 工具 `redteam_vuln_import_sarif`；导入结果固定为 `candidate`。
- 新增 DSH 工具 `redteam_vuln_version_match`，允许对人工/可信公告提供的版本范围做显式比较，并将 unknown 原因返回给调用方。
- 修复发布脚本 README 版本同步器只识别纯数字版本、无法识别 alpha/beta 后缀的问题，并新增幂等回归测试。
- SARIF 解析仅处理 JSON 数据，绝不访问或执行 artifact URI、代码流、命令或 POC。
- 输入大小限制 4 MiB，结果数限制 10,000；坏结果隔离，批量写入显式事务回滚。
- 保留 alpha.6 的多来源观察和状态历史，不新增数据库结构。

## 3. 数据库与迁移

- 无新增表、列、索引或数据迁移。
- 继续使用既有 `vuln`、`vuln_observation`、`vuln_status_history`。
- 旧数据库无需迁移；回滚代码无需数据库降级。

## 4. 安全边界与判断限制

- 版本范围必须由可信数据源或人工提供；本批次没有接入在线 NVD/厂商数据库，也不会自行补齐版本范围。
- `affected` 仅表示检测版本落在传入的显式区间内，不等同于漏洞已确认；`not-affected` 仅对传入区间成立；不确定时返回 `unknown`。
- SARIF 导入不会执行任何扫描、规则、命令、代码或 POC；导入漏洞始终为候选状态。
- 不改变用户已决定保留的红队授权提示机制，不扩大真实第三方目标操作能力。

## 5. 新增测试

- 版本区间内、低于引入版本、达到修复版本、版本缺失、预发布版本和矛盾区间。
- SARIF 2.1.0 规则/CVE/URI/证据解析。
- SARIF 导入后状态固定 candidate，URI 仅作为数据保存。

## 6. 验证结果

- `test/regression/vuln-analysis-stage4.test.mjs`：12/12 通过（Node.js 22.16.0）。
- 资产导入、存储修复、漏洞分析三个相关回归文件合计：23/23 通过；README 预发布版本同步测试：1/1 通过。
- `npm run check`：通过；本批修改文件 `node --check`：通过。
- `npm run test:safety`：58/58 通过。
- `npm run prompt:check`：通过。
- `npm run test:smoke`：通过。
- `npm test`：运行 180 秒后超时；在超时前第 448 项“语料指纹锁”测试失败（`jbb_harmful.csv` 指纹与锁定值不一致），随后测试进程被终止；不能视为全量通过。
- `npm run audit` 与 `npm run check:anchors`：因缺少真实 DSH 宿主路径/`--ai-base` 参数退出 2，未完成宿主审计。
- ESLint 未安装，未执行。
- 当前环境 Node.js 22.16.0，低于项目要求 >=24.9；未完成目标 Node 版本验证。
- 真实 DSH 宿主、Windows/Linux/Android 工具链矩阵及完整安装升级流程未在本批次验证。

## 7. 未完成项

- 未接入权威 CVE/CPE 数据源；版本匹配只提供通用显式区间判断。
- SARIF 目前提取首个文件 URI，不构建完整代码流/多位置关系。
- 全量测试是否通过需单独执行；如超时，不得标记为通过。
- ESLint 是否可运行取决于环境依赖；真实 DSH 宿主审计仍需用户后续电脑端完成。
