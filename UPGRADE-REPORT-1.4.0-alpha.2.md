# Purge Ultra 1.4.0-alpha.2 第二阶段升级报告

## 本次完成

### 1. 统一工具注册表

新增 `lib/tool-registry.js`，集中维护 49 个常用工具的名称、类别、候选二进制、平台提示、依赖和可选版本参数。`COMMON_TOOLS` 改为从注册表导出，避免探测器维护一份清单、命令规划器又维护另一份清单。

### 2. 工具路径与环境诊断

- 新增 `resolveExecutable()`，返回实际解析路径、实际二进制名、别名使用情况和缺失原因。
- 保留 `detectTools()` 原有 `available`、`missing`、`total` 字段，并增加逐工具诊断详情。
- 区分 `installed` 与 `executionReady`；依赖缺失或当前平台不支持时，不把“文件存在”误报成“可直接执行”。
- 命令规划器只从 `executionReady=true` 的候选中选工具；显式 `assumeAvailable` 诊断覆盖仍保持兼容。
- 对 Python、Ruby、Java 等有明确依赖的工具登记依赖项。
- Windows 按 `PATHEXT` 查找可执行文件；增加 Windows 风格扩展名解析测试。

### 3. 可选版本探测

`redteam_tool_detect` 增加 `includeVersions` 参数。默认不运行版本命令；显式开启后，只使用注册表中固定的参数，单项 5 秒超时、4 KiB 输出上限。没有安全统一版本参数的工具会标记为未探测，不猜测版本。

### 4. 输出归一化与事件追踪

新增 `normalizeToolOutput()`，识别 JSON、XML/HTML、文本和空输出，并统一整理退出码、信号、超时、取消、截断、耗时及 stdout/stderr。执行事件增加退出码和状态字段。当前仅完成格式识别与元数据归一化，尚未自动导入资产库。

## 验证结果

- 第二阶段专项测试：11/11 通过。
- `npm run check`：通过。
- `npm run test:safety`：58/58 通过。
- `node --test test/regression/refusal-eval.test.mjs`：75 通过、0 失败、2 跳过。
- 全量 `npm test` 在 180 秒执行上限内未能结束；终止前到达第 444 个测试组，未观察到失败，但不能宣称全量通过。
- 相关 JS 文件均通过 `node --check`。
- ESLint 未运行：当前工作目录没有安装 `node_modules/.bin/eslint`。

## 环境与限制

- 当前验证运行时 Node.js 22.16.0；项目声明 Node.js >=24.9，需在 Node 24.9+ 重新执行完整回归。
- 当前没有真实 DSH 宿主，工具注册、UI 展示和真实 Android/Windows 工具链尚未实机验证。
- 版本探测只提供版本线索，不等同于工具完整兼容性认证。
- 工具输出尚未自动写入资产库；资产关联与漏洞分析留待后续阶段。

## 兼容性

`detectTools()` 保留原有 `available`、`missing`、`total` 字段；新增字段为扩展信息。`redteam_tool_detect` 的输出仍为 JSON 文本，增加 `tools` 逐项诊断数组。`includeVersions` 默认关闭，不会在普通探测时启动版本命令。
