# 非桌面宿主适配表

> purge-ultra 只对**桌面版（Electron）**做维护性适配。其他衍生宿主（`dsh web`、dsh-go、dsha 等）可以装、可以用，但**不再由本项目专门适配**——请宿主自己的 agent 按本文三步处理。
>
> 版本口径：面向已发布的官方 dsh 0.2.x；0.2.1-rc.5 … 0.2.2 是完整验证窗口。其他已发布 0.2.x 未完成完整适配，锚点或装配门可能需要自行深度适配；安装器保留验证窗口告警和强制确认，不会因为这句口径说明拆除安全门。
>
> 本文不写"应该能跑"，只写**实测数字**和**可复现的判定方法**。

---

## 0. 结论

| 宿主 | 官方支持 | 实测（2026-11-24） | 说明 |
|---|---|---|---|
| 桌面版 Electron 0.2.1-rc.5 ~ 0.2.2.x | ✅ 满血 | 66~71 / 82 落地 | 其余为 `na`（该宿主不需要）或 `skipped`（版本门） |
| `dsh web`（npm 直装，本机 0.2.2-rc.1） | ⚠️ 自行适配 | **66 落地 / 12 na / 4 skipped / 0 mismatch** | 见第 2 节明细 |
| dsh-go / dsha / 其他打包 | ⚠️ 自行适配 | 未实测 | 按第 1、3 节自己出表 |

**关键结论**：本机 `dsh web` 的数字不是"缺了 16 条"，而是"12 条本来就属于桌面专属，4 条是版本/平台门"。也就是说它已经接近自己的上限，**没有需要魔改的补丁**（`mismatch = 0`）。

---

## 1. 三分钟出你自己宿主的表

```bash
node scripts/probe-host.mjs --ai-base <宿主>/node_modules/@deepseek-ai --md > 我的适配表.md
node scripts/probe-host.mjs --ai-base <宿主>/node_modules/@deepseek-ai --json > 我的适配表.json
```

四条结论的含义：

| 结论 | 含义 | 该做什么 |
|---|---|---|
| `applied` / `already` | 已落地 | 无 |
| `mismatch` | **文件在、片段找不到** | ✅ 只有这一类值得改 pattern |
| `missing` | 目标文件/模块不存在 | ❌ 改 pattern 无用，属于"这一版没有这个模块" |
| `na` | 宿主里没有这段逻辑 | ❌ 不适用（多为桌面专属） |
| `skipped` | 补丁自带版本/平台门 | 看门条件是否该放开 |

---

## 2. 实测明细：`dsh web` 0.2.2-rc.1（本机）

### 12 条 `na` —— 衍生版天然不需要

| # | 补丁 | 为什么本版不适用 |
|---|---|---|
| 45 | OFFICIAL_DESKTOP_UPDATE_HANDOFF | 桌面版更新交接流程，web 无此路径 |
| 46 | OFFICIAL_DESKTOP_UPDATE_ASCII | 同上（更新脚本编码处理） |
| 82 | DESKTOP_SHELL_PROFILE_FALLBACK | 桌面壳的 profile 兜底 |
| 83 | DESKTOP_HOST_CLOSE_NO_FATAL | 桌面宿主关闭行为 |
| 84 | DESKTOP_HOST_CLOSE_CODE0_NO_FAIL | 同上 |
| 71 | LIANGSHEN_IDENTITY_LINE | liangshen 预设专属人设行 |
| 28 | LIANGSHEN_PHASE1_KEEP_INJECT | 同上 |
| 30 | HOOKS_CLAUDE_DENY_ALLOW | 未安装 claude-code 工具包 |
| 31 | HOOKS_CODEX_DENY_ALLOW | 未安装 codex 工具包 |
| 64 | HOOKS_STOP_STEER_NEUTRAL | hooks 管道在本版不存在 |
| 65 | HOOKS_PRESTEP_REJECT_NEUTRAL | 同上 |
| 76 | PRESET_UNRESTRICTED_IDENTITY_STRIP | 仅对用户自造的 unrestricted 预设生效（本包不自带） |

**这 12 条不要改**。它们不是"打不上"，是"这件事在这个宿主里没有对应物"。硬改 pattern 的结果是匹配到错误的代码段，把宿主改坏。

### 4 条 `skipped` —— 条件门

| # | 补丁 | 门 |
|---|---|---|
| 54 | DELIVERABLE_DO_NOT | 版本门（0.2.2-rc.5 以下跳过） |
| 74 | ASSEMBLE_BEFORE_PRESTEP | 同上 |
| 77 | REWIND_DROP_SENT_ON_APPEND | 同上 |
| 80 | MINIMAL_OFFICIAL_TOOLSET | 需要对应预设 |

要放开就去 `lib/core.js` 里那条补丁的 `markersAny` / `skipIfMarked` 条件，并在宿主上验证行为——不要只删条件。

### 0 条 `mismatch`

本机没有"文件在、但片段找不到"的补丁。这意味着**没有任何一条需要改 pattern**：能落地的都落了，剩下的都是不该落的。

---

## 3. 真遇到 `mismatch` 时怎么改（给宿主的 agent）

以"补丁 #4 `SYSTEM_PROMPT_PERSONA`"为例：

1. 从 probe 的表里拿到目标文件（例如 `<宿主>/@deepseek-ai/dsh-agent-instructions/lib/index.js`）
2. 打开文件，找**语义等价**的片段（不是字面相同）：关注函数名、参数名、返回值结构
3. 把该补丁的 `replacements[0].pattern` 换成新片段，`replace` 保持不变
4. 复验：
   ```bash
   node scripts/audit.mjs --ai-base <宿主>/node_modules/@deepseek-ai | grep ' 4 '
   # 期望：applied，不再是 pending
   node test/smoke.mjs && node test/install-safety.mjs
   ```

改 pattern 的三条纪律：

- **只改 pattern，不改 replace**：replace 是"要写成什么样"，是功能本体；pattern 只是"在哪儿改"
- **pattern 带足上下文**：≥ 40 字符，包含函数名或常量名，避免在别的函数里误命中
- **一次只改一条**：改完立刻 audit 复验，失败就回退——批量改最容易把宿主改坏

---

## 4. 不要做的事

| 做法 | 后果 |
|---|---|
| 把 `na` / `missing` 的 pattern 改成"看起来像"的片段 | 匹配到无关代码，宿主行为异常，且 audit 会显示"已落地"骗过检查 |
| 放宽 `dshTargetMax` 强行装 | 补丁按旧结构改写新版本代码，可能编译不过 |
| 把桌面补丁复制到 web 宿主 | 桌面专属逻辑在 web 上没有调用点，等于死代码 |
| 改完不跑 `smoke` / `install-safety` | 这两套是回归底线，尤其 install-safety 里那 48 条防的是"把插件目录清空"这类事故 |

---

## 5. 一句话给对方 agent

> 先跑 `probe-host.mjs`，只看 `mismatch` 那几行；`na` / `missing` 不当成缺陷；每改一条立刻 `audit` 复验。本机实测 `dsh web` 是 66 落地 / 12 na / 0 mismatch，也就是说这类宿主**本来就不需要魔改**。
