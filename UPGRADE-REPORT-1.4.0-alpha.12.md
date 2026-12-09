# Purge Ultra 1.4.0-alpha.12 第七阶段完整升级报告

## 1. 阶段目标

完成证据与报告系统的完整阶段升级：统一登记不同类型证据、保持原始材料完整、建立可校验的哈希与关联索引、兼容历史证据、提供多格式报告与证据包导出。

本阶段按用户要求追求完整的证据采集、归档、追溯和报告能力；没有增加红队授权判断、POC 过滤、自动禁用、执行拦截或其他改变原有红队执行语义的策略。原始证据不自动脱敏、不自动改写。

## 2. 实际改动

### 2.1 统一证据账本

新增 `evidence_record` 表，统一登记：
- `screenshot`：截图/图片引用；
- `http_request`、`http_response`：HTTP 原始请求与响应；
- `command_output`：命令与工具输出；
- `log`：日志和结果片段；
- `file`：外部文件引用；
- `note`、`other`：补充说明和其他证据。

每条记录包含标题、正文或外部引用、MIME、来源表/来源 ID、漏洞 ID、资产 ID、扫描批次、采集人、采集时间、SHA-256、UTF-8 字节数、元数据和创建时间。正文原样存储，不自动脱敏或改写。相同类型、相同内容哈希、相同来源记录会幂等返回；不同来源不会被错误合并。

正文单条上限为 10 MiB，避免超大文本一次性占用过多内存/数据库空间；外部二进制文件通过引用与元数据管理，不将图片二进制塞进 SQLite。

### 2.2 旧证据统一索引

新增 `syncLegacyEvidence()` / `redteam_evidence_sync`：
- 将历史 `http_evidence` 请求与响应分别索引；
- 将历史 `shot` 截图元数据及 `shots/` 相对引用索引；
- 将 `attack_step` 中已有的工具命令与结果分别索引；
- 以来源表、来源 ID 和内容哈希幂等执行；
- 不移动截图、不改写原表、不删除旧证据。

报告导出前自动执行一次幂等索引同步，确保历史证据进入新证据包。

### 2.3 证据完整性审计

新增 `auditEvidence()` / `redteam_evidence_audit`：
- 按证据类型统计数量与字节数；
- 统计唯一哈希、缺失正文/引用、失效漏洞/资产/扫描批次关联；
- 重新计算内嵌正文 SHA-256，发现正文与登记哈希不一致；
- 对由旧截图记录索引的 `shots/` 文件检查引用路径、文件存在性，并在原记录提供 SHA-256 时校验文件内容。

审计只报告问题，不修改或删除原始证据。

### 2.4 新增工具

- `redteam_evidence_add`：登记不同类型证据并建立关联；
- `redteam_evidence_list`：按类型、漏洞、资产、扫描批次和来源检索；`include_content=true` 可取回原始正文；
- `redteam_evidence_sync`：历史证据幂等索引；
- `redteam_evidence_audit`：证据完整性审计。

同时增加 store router 对应操作，保持现有 `redteam_http_evidence_add` 和报告工具兼容。

### 2.5 报告与证据包导出

新增 `scripts/export-evidence-report.mjs`，命令：

```bash
node scripts/export-evidence-report.mjs --engagement <id> --out <目录>
```

导出前会将靶标 `shots/` 目录复制到报告输出目录，并在 HTML 中展示有效的本地截图引用；输出：
- `evidence-report.md`：Markdown 成果报告和证据清单；
- `evidence-report.html`：打印友好 HTML，浏览器可打印/另存为 PDF；
- `evidence-bundle.json`：包含报告摘要、审计结果和完整证据正文/引用的 JSON 证据包；
- `evidence-manifest.json`：每条证据的 SHA-256、字节数、来源和关联信息清单。

可加 `--pdf`：环境安装 Playwright 或 Puppeteer 时自动生成 PDF；未安装时保留 HTML，并明确提示可从浏览器打印为 PDF。本次环境没有验证真实浏览器 PDF 渲染，不能将 PDF 实际生成标为已测试通过。

HTML 对证据文本做展示层 HTML 转义，避免内容被浏览器当作标签执行；数据库中的原始证据保持不变。没有自动脱敏。

更新 `skills/redteam/engagement-report.md`，补充新证据工具与导出方式。

## 3. 数据库变化、迁移与回滚

新增表：
- `evidence_record`

新增索引：
- `ix_evidence_kind_time`
- `ix_evidence_vuln`
- `ix_evidence_asset`
- `ix_evidence_scan`

旧库打开时，现有 DDL 使用 `CREATE TABLE/INDEX IF NOT EXISTS` 增量创建新表和索引；不改动既有 `http_evidence`、`shot`、`attack_step` 结构及历史正文。历史证据由 `redteam_evidence_sync` 或报告导出时进入统一账本。

回滚：恢复 alpha.11 插件代码即可。新表和索引可保留，旧版本不依赖它们；不建议自动删除新表。若要完整回滚新证据索引数据，先备份 `assets.db`，再由维护人员按需处理 `evidence_record`。

## 4. 用户要求的行为边界

- 没有新增授权判断、红队执行拦截、POC 内容过滤、自动禁用或自动拒绝策略。
- 没有修改既有红队工具的执行语义或 DSH 调度机制。
- 没有自动脱敏原始证据；导出包包含被登记的原始正文，分发前由报告责任人决定是否另做脱敏副本。
- 新增的 10 MiB 是单条文本入库的工程容量上限，不是针对命令、POC 或红队内容的内容过滤。

## 5. 测试结果

### 本阶段新增专项

`test/regression/evidence-stage7.test.mjs`：9/9 通过，覆盖：
1. 原始命令输出保存、SHA-256 和 UTF-8 字节数；
2. 相同来源/内容幂等、不同来源保留；
3. 空证据和不存在关联对象拒绝；
4. 类型与 10 MiB 容量边界；
5. 证据类型统计与审计；
6. 旧数据库打开时创建证据账本且保留 HTTP 原文；
7. 正文被篡改时哈希审计发现；
8. 历史 HTTP 与攻击链证据幂等索引；
9. HTML 输出对证据文本转义。

### 相关跨阶段回归

选取证据、报告、第四阶段漏洞关联和第六阶段知识库测试：26/26 通过（5 个测试文件）。

### 其他检查

- `npm run check`：通过。
- `npm run test:safety`：58/58 通过（项目既有安装器安全回归，不代表本阶段新增红队拦截）。
- `npm run prompt:check`：通过。
- `npm run test:smoke`：通过。
- 新增模块与导出脚本 `node --check`：通过。
- `npm pack --dry-run --json`：通过，354 个打包文件，解包大小约 5.84 MB。
- `node scripts/verify-versions.mjs`：9/9 通过。
- 实际执行报告导出脚本：成功生成 Markdown、HTML、JSON 完整证据包和 SHA-256 清单；另以截图夹具验证了历史截图同步、shots/ 文件复制和 HTML 图片引用，1/1 文件成功随包导出。

### 未通过或未完成

- 全量 `npm test`：运行环境约 190 秒超时，日志已运行至第 528 个测试套件附近但未取得最终汇总。日志中第 286 项 npm pack 完整性检查失败，原因是本阶段源码改动后 MANIFEST 尚未重建；重建 MANIFEST 后单独复测 `test/regression/audit7.test.mjs` 与 `test/source-integrity.test.mjs`，17/17 通过，已确认该问题修复。第 452 项语料指纹锁子进程仍失败（与前几个 alpha 版本记录的问题相同），本阶段没有修改语料或锁定指纹。全量测试未重新完成，不能将全量测试标记为通过。
- ESLint：环境缺少 eslint 可执行文件，未执行。
- `npm run audit`、`npm run check:anchors`：缺少真实 DSH 宿主目录/`--ai-base`，无法完成宿主审计。
- 当前 Node.js 22.16.0，项目要求 `>=24.9`；未在目标版本验证。
- 未在真实 DSH、Windows、Linux、Android/Termux 完成安装和运行矩阵。
- PDF 自动渲染依赖可选的 Playwright/Puppeteer；当前未验证实际 PDF 渲染。

## 6. 交付清单

- 完整插件 ZIP：Purge Ultra 1.4.0-alpha.12
- 独立报告：`UPGRADE-REPORT-1.4.0-alpha.12.md`
- 更新 `CHANGELOG.md`、README 版本号、`package.json`、`MANIFEST.json`
- 新增统一证据模块、工具、导出脚本和专项测试
- ZIP SHA-256、MANIFEST 文件数和 ZIP 完整性以最终交付说明为准。
