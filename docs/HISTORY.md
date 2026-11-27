# 历史与实现记录

本文件记录上游 1.1.x 基线的兼容性说明与实现要点；本分支版本号以 package.json 与 CHANGELOG.md 为准。

---

# 上游 1.1.71 的兼容性修复说明

本包基于 **dsh-purge 1.1.71** 原始代码，在安装之前就把 DSH 0.2.1 的崩溃点修掉了，
目标是"装上直接能用"，而不是等宿主抛 `unknown prompt variable` 崩了再改。

## 原始 1.1.71 为什么装上必崩

1. `lib/identity.js` 的 `CWD_ONLY_SUFFIX` 硬编码 `Your working directory is {{cwd}}.`，
   运行时由 `overlayOfficialIdentity()` 无条件写进 `deployment:persona-suffix`。
   这段是直接 push 进 sections 数组的，**没有经过 `escapeDshInterpolation()`**。
2. `cordis.patch.yml` 里 `personaSuffix:` 也写死了同一句 `{{cwd}}`。
3. DSH 0.2.1 起插值只注册 `provider` / `model`，`cwd` 已移除 → 渲染抛
   `unknown prompt variable "{{cwd}}"`，整轮对话失败。插件挂在全局 hook
   `prompt.assemble` 上，所以每一轮、每个会话（含 QQ 机器人）都会命中，表现为"必崩"。

## 本包做的修改

- lib/identity.js: `CWD_ONLY_SUFFIX` 改为静态句，不再硬编码 `{{cwd}}`
- lib/identity.js: `isCwdOnlyText()` 认回原始 `Your working directory is {{cwd}}.`，身份覆盖能正常替换
- lib/identity.js: `overlayOfficialIdentity()` 支持传真实 cwd，写入 `Your working directory is <真实路径>.`；拿不到才写静态句
- lib/identity.js: 新增 `sanitizeUnsupportedPromptVars()`，装配末尾兜底：cwd 转真实路径/静态句，其余未知变量折成 `{ {x}}`
- lib/identity.js: `rewritePromptAssembly()` 取会话 cwd 并调用兜底（普通模式与红队模式同一路径）
- package.json: `dshTarget` 0.2.0-rc.2 → 0.2.1-rc.2（避免宿主按目标版本判为不兼容）
- cordis.patch.yml: personaSuffix 置空（原来写死 `Your working directory is {{cwd}}.`，这是必崩点之一）
- presets/redteam/agent.cordis.yml: 删除 0.2.1 已废弃的 `toolFilter` 块 —— 这是红队模式选不中的根因
- presets/redteam/agent.cordis.yml: 清理注释里的 `{{model}}` / `{{cwd}}` 记号

## 红队模式

- 删除 `toolFilter`（0.2.1 废弃项），红队预设才能注册成功、模式下拉里才能选中。
- 红队与普通模式共用 `rewritePromptAssembly`，兜底转义对两者同时生效。

## 行为开关

- 默认按 0.2.1 口径：只放行 `provider` / `model`。
- 若宿主确实注册了 `cwd`（例如 0.2.0 系），设环境变量 `DSH_KERNEL_CWD=variable`（或 `1` / `on`）。

## 未改动

- 破甲核心（剥官方身份、注入人格、hooks 放行、能力协议）一行未动。
- `lib/core.js` 中 `ALLOW_EXEC_PERSONA_BLOCK` / `ALLOW_EXEC_PERSONA_LINE` 两个含
  `{{cwd}}` 的常量是未被引用的死代码，且装配末尾有兜底，故保留原样。

---

# 关于 0.2.2-rc.5 的适配说明

在 1.1.71 的基础上只做"让 82 条清洗在 rc.5 上重新全部落地"的改动，破甲核心逻辑没动。

## 怎么定位的

把 rc.5 的宿主包完整拉下来（`@deepseek-ai/dsh@0.2.2-rc.5`，338 个包），
用插件自己的 `targetFiles()` + `applyReplacementsToText()` 对 82 条补丁逐个试匹配：

- rc.1：命中 30 处写入
- rc.5（适配前）：少 4 条能落地的补丁，web 面两条完全找不到目标文件
- rc.5（适配后）：同样 30 处写入，26 条补丁命中，14 个宿主文件全部 `node --check` 通过

## rc.5 到底改了什么

| # | 补丁 | rc.5 的变化 | 处理 |
|---|---|---|---|
| 17 | 观察策略读写意图放行 | `editIntent`/`deleteIntent` 收敛到 `requirePresent()` | 新增方法体 pattern；**顺手把 deleteIntent 也放行**（原来只管 write/edit） |
| 18 | 重复调用守卫禁用 | `tools/post-execute` 去掉了 `kind === "block"` 分支 | 按新方法体重写 pattern |
| 32 | Web 面去自称 | 提示词整包迁到 `dsh-harness-dev-context` | `targetFiles()` 新增该键，补丁 `file` 加新目标 |
| 53 | 去掉"禁止另开服务器" | 同上，且句子一半在冻结历史文本里 | 只改当前提示词，`LEGACY_WEB_SURFACE` 故意不动 |
| 1 | 全局免责声明 | `WORKSPACE_CONTEXT_INTRO` 已并入 `AGENT_INSTRUCTIONS_INTRO`，官方把强句撤回了 | 无需改，旧 pattern 直接命中 |
| 2 / 3 | 旧污染清理 | 干净环境本来就没污染 | 失配属正常，不影响功能 |
| 21 | bash 超时迁移 | 只清插件自己早先写进去的标记 | 同上 |

## 为什么 LEGACY_WEB_SURFACE 不能碰

那是 rc.5 里"冻结的历史渲染文本"，给旧会话回放用。改了它，
与老会话记录的提示词对不上，宿主会认为段落变了、重写日志里的 prompt。

## 新增文件

- `lib/rc5-adapt.js`：rc.5 专用 replacements，由 `mergeRc5Variants()` 追加到
  原 replacements **之后**，所以老版本仍按原顺序命中，不会回归。
- `package.json`：`dshTarget` → `0.2.2-rc.5`。

## 红队模式 / 演练台（rc.5 实测）

在隔离的 `$DSH_HOME` 里真起了一次 rc.5 web profile，插件装载后：

| 项 | 结果 |
|---|---|
| 红队预设注册 | `preset-declare.json`: `ok: true, phase: registered, broken: null`，19 个行全部 started |
| 预设落地 | `$DSH_HOME/.agent-presets/redteam/{agent.cordis.yml,anchor-gate.mjs,preset.yml}` |
| 演练台事实库 | `$DSH_HOME/redteam/{engagements,skills,setup.sh}` 正常初始化，`node:sqlite` 可用 |
| 演练台 UI 桥 | `POST /redteam/api` 返回 405（路由存在），不是 404 |
| 宿主报错 | 无 error / 无 fail |

### 修掉的一处真问题

`presets/redteam/agent.cordis.yml` 里有一行：

```yaml
- id: tool-subagent-list-agents
  name: '@deepseek-ai/dsh-tool-subagent-control/list-agents'
```

`dsh-tool-subagent-control` 从 0.2.1 起就只有主入口，没有 `/list-agents` 子路径
（rc.1 和 rc.5 都没有，`list_agents` 工具本身在主入口里注册）。
这一行永远 "never started"，把整个预设顶成 `registered-broken` —— 红队模式就在下拉里点不动。

处理：删掉这一行（上一行 `tool-subagent-control` 已经是主入口，会注册 `list_agents`），
`lib/redteam/index.js` 的工具 id 清单同步去掉该 id。

### 另外

`cordis.patch.yml` 开头 5 条 `- id: redteam-*` 是给"从旧独立红队包迁移过来"的用户清行用的。
rc.5 没有那些 entry，启动时会打 5 行 `patch: entry "..." not found` 的 **warn**（不致命）。
全新安装用不上，想清掉日志可以直接删这几行。

## 静音版

删掉两处会在 rc.5 启动时刷屏的补丁层条目：

1. 开头 5 条 `- id: redteam-store / redteam-ui / redteam-mode / redteam-mode-store / redteam-mode-ui`
   —— `disabled: true` 的旧独立红队包行。0.2.1 之后这些 entry 根本不存在，
   cordis 的 patch 层每找不到一条就打一行 `patch: entry "..." not found`。
2. 顶层 `- id: purge-ultra inject: [systemPrompt, tools]`
   —— 冗余。真正的插件行在下面的 `insert:` 段里，`inject` 和 `config` 都由那里给，
   顶层这条永远匹配不到 entry。

实测：`--dump-config` 无任何 not found；启动日志只有一行 URL；红队预设仍是
`ok: true / 19 plugins / broken: null`。

保留不动的：`- id: system-prompt config: ...`，那个 entry 在 rc.5 里真实存在。

## 补丁编号台账

ALL_PATCHES 是 82 条，id 范围 1-88，**缺 20 / 27 / 41 / 44 / 79 / 81**。
缺号不是丢数据 —— 那几个号是早期整理时合并掉的（同一处实现被并进相邻补丁，
或功能后来被 retired 连号一起删），代码里**没有任何地方对 id 做算术假设**
（状态表、显示分组、--status 全按 id 当字符串键）。

| 缺号 | 去向 |
|---|---|
| 20 | 并入 #19（tool result pruner 的兄弟项） |
| 27 | 并入 #26（minimal persona purge） |
| 41 | 并入 #42（settings legacy api） |
| 44 | 并入 #43（web preset identity strip） |
| 79 | 并入 #78（overlay restore from bak） |
| 81 | 并入 #80（minimal official toolset） |

**不要**按 id 连续去推断版本或条数；要看条数就读 ALL_PATCHES.length。

