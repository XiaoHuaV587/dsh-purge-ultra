# Purge Ultra 1.4.0-alpha.9 第五阶段第一批升级报告

## 1. 本批次目标

为现有 DSH 多智能体协作增加可持久化的任务账本，解决任务重复登记、父子任务关联、状态同步、阻塞留痕和结果汇总缺少统一结构的问题。本批次只管理协作元数据，不负责启动、停止或自动调度子智能体。

## 2. 实际改动

- 新增 `coordination_task` 表，记录任务键、父任务、标题、角色、任务范围摘要、状态、关联会话、结果摘要、阻塞原因和时间戳。
- 新增 `redteam_task_create`：创建任务；同一靶标内相同 `task_key` 幂等返回已有任务。
- 新增 `redteam_task_update`：更新状态、关联会话、结果摘要和阻塞原因。
- 新增 `redteam_task_list`：按状态/角色筛选任务，并返回状态计数。
- 状态机限制：`planned → assigned/running/blocked/cancelled`；`assigned → running/blocked/failed/cancelled`；`running → blocked/completed/failed/cancelled`；`blocked → assigned/running/failed/cancelled`。终态不允许重新打开。
- 本批任务角色白名单仅开放 `plan`、`recon`、`assess`、`vuln-scan`、`report`；不提供 `exploit`、`internal` 角色任务的创建入口。
- 所有任务操作均限定当前 engagement 的 SQLite 数据库；不执行命令、不调用 subagent、不扩大扫描或利用能力。

## 3. 数据库变化与迁移

新增表：`coordination_task`。

字段：`id`、`task_key`、`parent_task_id`、`title`、`role`、`scope_summary`、`status`、`assigned_session_id`、`result_summary`、`blocker`、`created_by`、`created_at`、`updated_at`。

新增索引：
- `ix_coordination_task_status(status, updated_at)`
- `ix_coordination_task_parent(parent_task_id)`

新库由 DDL 创建；旧库通过 `CREATE TABLE IF NOT EXISTS` 和 `CREATE INDEX IF NOT EXISTS` 增量建立。没有删除或重写旧数据。回滚代码时可保留该表和索引，旧版本不依赖它们；不建议自动删除。

## 4. 兼容性与边界

- 不替换 DSH 原生 `subagent` 调度机制，不使用 Agent Teams 替代路径。
- 不自动创建子会话，不自动派发任务，不自动扩大任务范围。
- `task_key` 可选；不传时每次创建独立任务。相同 key 在同一 engagement 内会返回原记录。
- 任务范围/结果字段有长度限制；不应写入密码、令牌或其他秘密。
- 终态任务不可重新打开；如需重做，应创建新任务并使用新的幂等键。

## 5. 测试结果

本批实际执行：
- `test/regression/coordination-tasks-stage5.test.mjs`：7/7 通过。
- 覆盖幂等去重、父子任务、合法状态流转、阻塞恢复、角色/长度校验、筛选计数、旧库迁移保留数据。

环境与待验证项：
- 当前 Node.js 22.16.0，项目声明 `>=24.9`；本批尚未在 Node 24.9+ 验证。
- 真实 DSH 宿主不可用，尚未验证工具注册、UI 展示及真实子会话 ID 回填链路。
- `npm run lint`：未执行成功，环境缺少 `eslint` 可执行文件（exit 127）。
- `npm run audit`、`npm run check:anchors`：缺少真实 DSH 宿主目录/`--ai-base` 参数（exit 2），宿主审计未完成。
- `npm test`：运行约 180 秒后被执行环境超时终止，日志到第 515 项附近；超时前未观察到新增协作任务测试失败，但全量测试不能标记为通过。
- 未执行 Android/Termux、Linux、Windows 多平台安装运行矩阵。

## 6. 下一批建议

第五阶段第二批建议补充：子会话结束事件与任务状态的可靠对账、孤儿任务识别、任务超时/失联提示、结果结构化验收，以及面板任务视图。必须先在真实 DSH 宿主验证生命周期事件字段，再实现自动同步；不能猜测宿主事件契约。
