# Purge Ultra 1.4.0-alpha.13 第八阶段完整升级报告

## 1. 阶段目标

完成 Web 控制台与移动端体验阶段升级，将既有任务协作账本、证据账本和完整性审计能力接入可视化界面；改善窄屏导航、数据筛选和详情加载体验。保留现有 DSH 插件架构与红队功能语义。

## 2. 实际改动

### 2.1 任务协作控制台

- 新增「任务协作」页签。
- 展示任务总量以及 planned、assigned、running、blocked、completed、failed/cancelled 状态计数。
- 支持按任务状态和角色筛选，展示任务标题、角色、更新时间、子任务待处理数、事件数量、关联会话、阻塞原因和结果摘要。
- 选中任务后展示任务事件时间线，包括事件类型、状态变化、操作者/会话和事件详情。
- 新增只读 dispatch 操作 `coordinationTasks`、`coordinationTaskEvents`，复用第五阶段既有数据表与查询方法，不改变任务状态机。

### 2.2 证据中心

- 新增「证据中心」页签。
- 支持按证据类型筛选，按标题、类型、来源表、哈希和外部引用进行前端搜索。
- 展示证据数量、唯一哈希、缺失正文、失效漏洞/资产/扫描批次关联统计。
- 选择单条证据后加载其原始正文，显示 SHA-256、资产、漏洞和扫描批次关联。
- 增加 `evidenceList` 的 `id` 精确过滤，详情查看只读取一条证据，避免一次性将整个证据账本正文载入客户端。
- 提供历史证据同步入口，沿用原有幂等同步实现。

### 2.3 移动端与响应式布局

- 窄屏下主导航横向滚动，避免页签挤压换行。
- 任务/证据指标卡使用自适应网格。
- 证据列表与详情在窄屏下纵向排列；桌面端保留双栏。
- 工具栏控件允许换行，长文本与哈希支持换行显示。
- 不改变桌面宽屏现有主布局。

## 3. 数据库、兼容性与回滚

- 无新增数据库表、列、索引或迁移。
- 复用第五阶段 `coordination_task` / `coordination_task_event` 和第七阶段 `evidence_record`。
- `listEvidenceRecords()` 新增可选 `id` 过滤条件；不传该字段时旧查询行为保持不变。
- 新增的 dispatch 操作均为只读查询；历史证据同步继续调用既有幂等实现。
- 回滚代码到 alpha.12 即可；无需数据库降级，既有任务和证据数据保留。

## 4. 用户要求与行为边界

- 未增加新的红队授权判断、执行拦截、POC 过滤或自动禁用机制。
- 未改变现有红队工具执行语义、DSH 原生 subagent 调度或任务状态机。
- 证据详情显示既有原文；不会自动脱敏、改写或删除。
- 新增页面仅提供既有任务/证据数据的查询、筛选和展示。

## 5. 测试结果

新增 `test/regression/ui-stage8.test.mjs`，覆盖：
1. 控制台任务列表接口返回任务、状态统计和总数；
2. 任务事件接口只返回指定任务事件；
3. 证据列表支持 ID 精确查询和原文读取；
4. 证据审计接口返回账本统计；
5. 客户端包含任务/证据页签、页面组件和移动端布局规则。

实际执行结果：

- 新增 `test/regression/ui-stage8.test.mjs`：5/5 通过。
- 第五阶段任务账本与第七阶段证据账本相关回归合并执行：30/30 通过（4 个测试文件）。
- `test/source-integrity.test.mjs` + `test/regression/audit7.test.mjs`：17/17 通过。
- `npm run check`：通过。
- `npm run test:safety`：58/58 通过。
- `npm run prompt:check`：通过。
- `npm run test:smoke`：通过。
- `node --check client.js`：通过。
- `node scripts/verify-versions.mjs`：9/9 通过。
- `node scripts/verify-client.mjs`：6 个注册项组件均可执行；测试 stub 环境缺少 `MutationObserver` 时有 tooltip 跳过提示，不影响组件验证。
- `node scripts/verify-render.mjs`：44 个组件渲染无异常。
- `node scripts/verify-e2e.mjs`：端到端验证通过，路由注册与真实路由数据渲染通过。
- `npm pack --dry-run --json`：356 个打包文件，解包大小 5,865,749 bytes。
- `scripts/rebuild-manifest.mjs`：MANIFEST 355 个文件；逐文件 SHA-256 校验 355/355 匹配。

未通过或未完成：

- 全量 `npm test` 在约 210 秒执行上限内未取得最终汇总，日志运行到第 507 项后被执行环境终止；日志中止前没有看到测试失败断言，但不能将全量测试标记为通过。
- `npm run lint`：环境没有安装 `eslint` 可执行文件（exit 127）。
- `npm run audit`、`npm run check:anchors`：缺少真实 DSH 宿主包目录和 `--ai-base` 参数（exit 2），宿主审计/锚点检查未完成。
- 当前 Node.js 为 22.16.0，项目要求 `>=24.9`；尚未在 Node 24.9+ 环境验证。
- 未在真实 DSH 宿主和 Android/Termux、Windows、Linux 真实设备完成安装及交互矩阵。
- `verify-render` / `verify-e2e` 是项目内组件渲染与路由测试，不等于真实手机浏览器触控、不同屏幕尺寸的人工验收。

上述结果区分专项通过、模拟渲染通过、全量测试超时和真实宿主环境阻塞，不以局部通过替代全量结论。

## 6. 交付清单

- 完整插件 ZIP：Purge Ultra 1.4.0-alpha.13
- 独立报告：`UPGRADE-REPORT-1.4.0-alpha.13.md`
- 更新 `CHANGELOG.md`、README 版本标识、`package.json`、`MANIFEST.json`
- 新增控制台页面与专项回归测试
