# Purge Ultra 1.4.0-alpha.4 第三阶段第二批升级报告

## 1. 本批次目标

在 alpha.3 第一批基础上继续修复资产身份规范化和来源留存问题。重点是 IPv6 等价文本的统一，以及在资产名称归一后仍保留每次采集的原始名称、来源和工具。源码基线为 `1.4.0-alpha.3`，第一批 ZIP 不覆盖。

## 2. 发现与改动

### 2.1 IPv6 等价文本重复资产

旧逻辑只验证 IPv6，但直接保存输入字符串。相同地址的压缩/展开、大小写、前导零写法会成为不同的 `asset.ip`，进而形成重复资产。

修复：
- 展开为 8 组后生成小写、无前导零的标准压缩文本。
- 使用最长连续零组进行压缩；长度相同时选择最左侧零组。
- 保留 zone id（例如 `%eth0`），并将 zone 名称转为小写。
- 不同 zone id 不合并；空 zone、含空白或非法分隔符的 zone 被拒绝。
- IPv4-mapped IPv6 仍保持 IPv6 地址族，不自动与原生 IPv4 资产合并。

### 2.2 同一名称的多来源观察丢失

`asset_name` 的唯一键为 `(asset_id, name, kind)`，适合存放归一化后的名称身份，但不能单独承载同一名称的多来源历史。旧导入逻辑把归一化名称写入 observation，且来源工具仅能在唯一行中保留一份。

修复：
- `asset_name.name` 继续保存规范化名称，用于去重、检索和图谱关系。
- `observation.value` 保存原始采集名称。
- 每次观察独立保存 provenance、tool、scan_run_id 和采集时间，不因 asset_name 唯一键而丢失。

## 3. 文件改动

- `lib/redteam/store-core.js`
- `test/regression/asset-ingest-integrity.test.mjs`
- `package.json`
- `CHANGELOG.md`
- `UPGRADE-REPORT-1.4.0-alpha.4.md`
- `MANIFEST.json`（重新生成）

## 4. 测试结果

| 测试项 | 结果 |
|---|---:|
| 资产导入专项 | 5/5 通过 |
| 资产/存储相关回归组合 | 15/15 通过 |
| `npm run check` | 通过 |
| `npm run test:safety` | 58/58 通过 |
| `npm run prompt:check` | 通过 |
| `npm run test:smoke` | 通过 |
| Node.js 24.9+ | 未验证；当前 Node.js 22.16.0 |
| 全量 `npm test` | 本批次未执行完成，不宣称通过 |
| ESLint | 未执行 |
| 真实 DSH 宿主审计/面板流程 | 未执行；缺少宿主环境 |
| Android/Termux、Linux、Windows 工具链矩阵 | 未执行 |

SQLite 测试输出存在 Node SQLite ExperimentalWarning；不影响本批次已执行测试的通过结果，但应在项目要求的 Node.js 24.9+ 再验证。

## 5. 数据库兼容与回滚

- 无新增表、列、索引或数据库迁移。
- 新导入的 IPv6 资产使用统一文本形式；历史库中已有的等价 IPv6 重复记录不自动合并，避免破坏端口、漏洞、证据、观察、评分等关联。
- 同一归一化名称的每次采集都会新增 observation；旧 observation 保持原样。
- 回滚代码至 alpha.3 不需要数据库降级。若需回滚数据写入，可在数据库备份副本上处理本批次之后新增的观察记录；不建议直接批量删除生产记录。

## 6. 本批次未完成项目

1. 历史 IPv6 重复资产的无损归并方案与演练。
2. 多来源冲突检测、差异展示与冲突裁决。
3. 资产质量评分与存在概率分离、评分解释。
4. 首次发现、最近发现、最近变化和消失检测语义。
5. 图谱分页/采样及大规模资产性能测试。
6. SQLite 备份/失败回滚专项演练。
7. 工具输出自动导入资产库的端到端验证及真实 DSH 流程。
8. Node.js 24.9+、真实宿主、Android/Termux、Linux、Windows 验证。

## 7. 安全边界

本批次只处理本地资产数据规范化与来源追溯，不增加主动扫描、漏洞利用或第三方目标执行能力；不修改用户决定保留的红队授权提示机制。
