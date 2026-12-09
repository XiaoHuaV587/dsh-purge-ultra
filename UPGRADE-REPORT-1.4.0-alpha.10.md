# Purge Ultra 1.4.0-alpha.10 第五阶段升级报告

## 1. 阶段目标与结论

本版本将第五阶段作为一个完整阶段交付，不再拆分批次。目标是把 alpha.9 的协作任务账本补齐为可审计的协作闭环：任务创建、分配、运行、子会话结束回填、父子任务验收、事件追踪和失败/阻塞留痕。

## 2. 实际改动

- 保留 alpha.9 的 `coordination_task` 任务账本、三个任务工具、幂等键和状态机。
- 新增 `coordination_task_event` 表，记录任务创建、状态变化、字段更新、操作者、关联会话和时间。
- 新增 `redteam_task_events` 工具，提供单任务事件审计查询。
- 任务列表增加 `open_children` 与 `event_count`，方便父任务验收与进度判断。
- 接入代码库已有的 DSH `subagent/end` 事件监听器：使用已在原有并发名额释放逻辑中读取的 `info.id`，精确匹配任务 `assigned_session_id`。
- 子会话结束时，关联的 assigned/running 任务被置为 blocked，阻塞原因明确写为“等待父会话验收”；系统不把结束事件误判为成功或失败。
- 重复结束事件不会覆盖已进入 completed/failed/cancelled 的任务；只有仍处于 assigned/running 的任务会被回填。
- 父任务有未解决子任务时，拒绝将父任务标记 completed；子任务全部进入 completed/failed/cancelled 后允许父任务完成。
- 状态/字段更新与事件写入在 SQLite 事务内提交，异常时回滚。

## 3. 数据库变化与迁移

新增表：`coordination_task_event`。

字段：`id`、`task_id`、`event_type`、`from_status`、`to_status`、`actor`、`session_id`、`details`、`created_at`。

新增索引：`ix_coordination_task_event_task(task_id, id)`。

新数据库由 DDL 创建；旧数据库由 `migrate()` 使用 `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` 增量创建。不会删除或重写 `coordination_task`、资产、漏洞或其他既有数据。回滚代码时可以保留该附属表和索引；旧代码不依赖它们，不建议自动删除。

## 4. 兼容性与安全边界

- 保留 DSH 原生 `subagent` 调度，不自动创建子会话、不自动派发、不自动停止或重试子会话。
- 生命周期监听器复用源码已有 `ctx.on('subagent/end', info)` 事件契约和 `info.id` 字段；未引入猜测的事件名称或字段。
- 子会话结束只回填为 blocked 等待人工/父会话验收，不把“结束”解释为“成功”。
- 任务操作限定当前 engagement SQLite 数据库；会话 ID 必须精确匹配，不按模糊名称匹配。
- 不新增主动扫描、漏洞利用、凭据访问或第三方目标操作能力；不修改用户决定保留的红队授权提示机制。

## 5. 实际测试结果

本次实际执行：
- `coordination-tasks-stage5.test.mjs` + `coordination-stage5-complete.test.mjs`：16/16 通过。
- 覆盖任务幂等、父子关系、状态机、父任务验收门槛、事件日志、子会话结束回填、重复事件幂等、精确 session 匹配、非法 session 忽略、旧库迁移。

其他测试在打包前执行并记录：见最终报告追加的测试结果章节。全量测试若超时或失败，不得标记为通过。

## 6. 未验证项

- 真实 DSH 宿主未提供，无法完成实际 `subagent/end` 事件端到端回放、真实子会话 ID 回填和 Web UI 验收。虽然事件契约复用了源码已有监听器，但真实宿主联动仍属待验证。
- 当前执行环境 Node.js 版本可能低于项目声明要求；最终报告将记录实际 `node -v`。
- 未在 Android/Termux、Windows、Linux 做完整安装运行矩阵。
- lint、宿主 audit、anchors 和全量测试以本次实际执行结果为准，未执行/失败/超时项目单独列出。

## 7. 回滚

回滚插件代码到 alpha.9 即可恢复原任务账本行为。新增 `coordination_task_event` 表和索引可保留，不影响 alpha.9；不需要数据降级或删除表。若回滚代码，不再自动执行子会话结束回填，已写入事件记录仍保留供后续版本读取。

### 本次实际执行的验证明细

- 两个协作专项测试文件：16/16 通过（包含本阶段新增 9 项与 alpha.9 既有 7 项）。
- `npm run check`：通过。
- `npm run test:safety`：58/58 通过。
- `npm run prompt:check`：通过。
- `npm run test:smoke`：通过。
- `test/source-integrity.test.mjs`：11/11 通过。
- `npm pack --dry-run --json`：通过，348 个文件，解包大小 5,771,831 字节。
- `npm test`：执行环境在约 190 秒后超时终止；日志运行至第 511 项附近。第 450 项“语料指纹锁”明确失败，子进程 `scripts/lock-corpus.mjs --json` 返回非零；该问题此前 alpha.7/alpha.8 已记录，疑似仓库语料与锁定指纹不一致，本阶段未擅自改动语料或指纹。其余已输出项目中未观察到本阶段协作测试失败。全量测试不通过/未完成。
- `npm run lint`：未执行成功，环境缺少 `eslint`（exit 127）。
- `npm run audit`、`npm run check:anchors`：因缺少真实 DSH 宿主目录和 `--ai-base` 参数未执行（均 exit 2）。
- 执行环境 Node.js：v22.16.0；项目声明 `>=24.9`，尚未在目标 Node 版本验证。
- 未进行真实 DSH、Windows、Linux、Android/Termux 安装运行矩阵。
