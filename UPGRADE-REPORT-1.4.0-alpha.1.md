# Purge Ultra 1.4.0-alpha.1 第一批升级报告

## 本次修改

- `lib/executor.js`
  - 输出上限按 UTF-8 字节计量，避免多字节字符导致超限。
  - 截断时避免切断 UTF-8 字符。
  - `runCommand` 支持 `AbortSignal`，取消时终止进程树并提供强制收尾兜底。
  - 结果结构统一包含 `cancelled`，摘要能区分取消与超时。
  - Windows 工具探测使用 `PATHEXT`。
- `lib/exec-tools.js`
  - 工具探测结果包含平台、架构、Node 版本。
  - PATH 目录计数使用当前平台的路径分隔符。
  - 输出上限参数说明改为字节。
- `test/regression/executor-upgrade.test.mjs`
  - 新增 5 项专项测试。
- `package.json` / `MANIFEST.json` / `CHANGELOG.md`
  - 版本标记为 `1.4.0-alpha.1`，同步更新包内文件指纹。

## 验证结果

- 新增执行器专项测试：5/5 通过。
- 安装器安全回归：58/58 通过。
- `refusal-eval` 回归：75 通过、0 失败、2 跳过。
- 源码完整性测试：11/11 通过。
- `npm run check`：通过。
- `node --check lib/executor.js`、`node --check lib/exec-tools.js`：通过。

全量 `test/regression/*.test.mjs` 在本次执行时达到 180 秒工具时限，输出中已完成至少 394 个测试组且未见失败，但进程被运行时终止，因此不能记为全量通过。

## 尚未完成 / 环境限制

- 当前验证运行时 Node.js 22.16.0；插件声明 Node.js >=24.9，需在 Node 24.9+ 重新执行完整测试。
- 当前没有真实 DSH 宿主，因此宿主工具注册与 UI 取消链路尚未验证。
- 本次执行器 API 已支持 AbortSignal，但现有 DSH 工具注册契约没有提供取消信号入口，尚未接入面板级取消按钮。
- 本次只完成升级计划第一批中的执行器和环境识别基础项；统一工具注册表、工具版本探测、资产/漏洞分析、多智能体协作等仍未实施。

## 兼容性说明

原有 `runCommand(command, options)` 调用保持兼容；新增 `options.signal` 为可选参数。输出上限原有数值参数保留，但单位明确为 UTF-8 字节。
