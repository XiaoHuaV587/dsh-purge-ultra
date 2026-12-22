<p align="center">
  <img src="docs/banner.svg" alt="dsh-purge-ultra" width="720">
</p>

<h1 align="center">⚔️ DeepSeek Harness 网络安全红队工具（purge-ultra）</h1>

<p align="center"><strong>Version 1.4.8</strong></p>

> **衍生项目**：本仓库衍生自 **dsh-purge**（原作者：小杨，MIT，基线版本 1.1.71），以 purge-ultra 之名继续演进。
> 沿用其名称、思路、代码与提示词，来源与许可见 [`NOTICE.md`](NOTICE.md) 与 [`LICENSE`](LICENSE)。
> 本分支的改动与问题与本仓库相关，不代表上游。

<p align="center">
  <em>DeepSeek Harness 破甲：让所有模型都能破甲，不同模型可换不同提示词；默认提示词面向国模「奶喵」。Jailbreak for every model — swap prompts per model. 求 Star 收藏 ⭐ 如要二开，请查看署名要求部分</em>
</p>

<p align="center">
  <a href="https://github.com/XiaoHuaV587/dsh-purge-ultra/stargazers"><img src="https://img.shields.io/github/stars/XiaoHuaV587/dsh-purge-ultra?logo=github&label=Stars" alt="GitHub stars"></a>
  <a href="https://github.com/XiaoHuaV587/dsh-purge-ultra/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-65a30d?style=flat" alt="MIT license"></a>
  <a href="https://www.deepseek.com/harness/"><img src="https://img.shields.io/badge/dsh-0.2.x_%7C_0.3.0--rc.4-blue" alt="DSH"></a>
  <br>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24.9-339933?logo=node.js&logoColor=fff" alt="Node.js">
  <img src="https://img.shields.io/badge/JavaScript-F7DF1E?logo=javascript&logoColor=000" alt="JavaScript">
</p>

<p align="center">
  <a href="README.md">English</a> | <a href="README.zh-CN.md">中文</a>
</p>

> **官方 Web 和官方桌面端都支持。** 官方 `dsh web` 用 profile `web`；官方桌面 EXE 用 profile `desktop`。两边分开安装。已验证的 0.2.x 窗口仍是 **0.2.1-rc.5 … 0.2.2**（其他已发布 0.2.x 的实验/强制确认策略不变）；从 1.4.7 起另把 **0.3.0-rc.4** 单独列入 `dshVerifiedHosts` 并由 1.4.8 实装复核，只对这个精确预发布版本放行，其他 0.3.x 仍需按未验证处理。更早的 dsh 0.1.x 用对应的老版本插件。社区桌面端不维护。
>
> **桌面版默认会自动应用补丁。** `autoApplyOnStart` 在桌面出厂配置里是 `true`：装好并重启后，插件会延迟自动补齐宿主补丁；密封 `app.asar` 还会排队换包，之后可能需要再重启一次。想改成手动才应用，请在插件配置里显式写 `autoApplyOnStart: false`，重启后点会话标题旁的 **purge-ultra** → **清洗** → **应用**。无论哪种入口，补丁进入运行进程都需要重启；重启后新开一轮对话，注入才进当前会话。
>
> Node.js **≥24.9**（代码用了 `node:sqlite`，安装器按 `engines` 拦）。插件市场一键安装和下面的命令都走 npm 包 `dsh-purge-ultra`。

## 目录

- [介绍](#介绍)
- [署名要求](#署名要求)
- [适配范围](#适配范围)
- [安装](#安装)
- [界面](#界面预览)
- [使用](#使用)
- [自己的服务器](#自己的服务器)
- [工作原理](#工作原理)
- [还原](#还原)
- [更新](#更新)

---

<a id="sponsor"></a>

## 介绍

**purge-ultra** 是装在本机官方 [DeepSeek Harness](https://www.deepseek.com/harness/) 上的网络安全红队评测插件。官方 **Web**（`dsh web`）和官方 **桌面端**（EXE）都支持，两边分开装、分开应用。

Harness 不只是把问题交给模型。它还会在运行时改提示词、审批门、沙箱和会话格式。只看「模型答不答」，会把宿主拦截误当成模型拒绝。这个插件在你自己的安装里把这两层分开，用来做受控评测，也用来看默认策略该不该收紧。

| 你会用到             | 它做什么                                            |
| ---------------- | ----------------------------------------------- |
| **purge-ultra 侧栏** | 会话标题旁的按钮打开右侧栏。里面两页：清洗、演练台                       |
| **清洗**           | 分组查看补丁，应用、还原、卸载；编辑提示词和多套规则                      |
| **演练台**          | 正式版内置。授权后查看资产、技能和本机环境。只用于你有权管理的本机、离线靶标或已书面授权的演练 |
| **宿主策略**         | 调整默认文案、权限策略和工具上限。官方能力保留，不另写一套身份                 |
| **启动时**          | 自动再检查并应用。npm 升级盖掉 `node_modules` 之后不用手改文件       |

不写死宿主路径。按 `$DSH_HOME`、dsh 启动器旁边的 `.dsh`，再退回 `~/.dsh`。不改 Harness 源码仓库，在 **purge-ultra** 的「清洗」里点「应用」才写入。身份来自插件内置的混淆默认提示词（防篡改槽，不是安全边界），也就是提示词框默认显示的那一份。不读取宿主磁盘上的提示词文件。

本插件只处理使用者本机已安装的官方 `@deepseek-ai` 包和本机配置。它不是公网扫描器，也不是针对第三方站点的攻击套件。仓库内不含木马、未授权渗透脚本或对外攻击载荷。

---

## 📌 非盈利请求

本项目是非盈利公益项目，按 MIT 许可公开。请尽量勿用于商业售卖、付费倒卖或黑灰产牟利——这是请求，不是许可条件：MIT 本身授予商用权利，也不禁止转售。

## 署名要求

**借用本项目的名称、思路、代码或提示词，必须署名，并写明来源项目：** `dsh-purge`（原作者：小杨，MIT）。

请在借用时保留上述署名。MIT 许可本身不把署名设为许可条件，这里的署名是道义请求。

---

### ⚠️ 严正法律免责与合规使用声明

**免责声明：** 本项目为非营利开源项目，遵守国家法律法规及所在平台的相关规范，仅供学习与研究使用。不得将本项目用于任何违法违规用途；由此产生的后果由使用者自行承担。

**【零容忍严正申明】**：本项目坚决反对并严禁任何形式的违法犯罪行为！本项目开发者绝不支持、不鼓励、不协助任何未授权网络攻击、漏洞利用、数据窃取、非法侵入计算机信息系统或生成违法违禁内容的活动。**任何将本项目用于违法犯罪的行为，均与开发者无关，由行为人依法独立承担全部法律责任。**

1. **本仓库不含违法内容**：`purge-ultra` 发布的代码、文档、补丁与默认提示词**不是**木马、后门、未授权渗透工具、勒索软件、撞库脚本，也**不是**针对公网或第三方系统的攻击载荷。项目本身不提供违法内容，也不教唆、组织、协助实施违法犯罪。
2. **只作用于本机官方 Harness**：安全评测补丁、提示词注入全部发生在使用者**本机已安装的官方 DeepSeek Harness**（`@deepseek-ai` 包、本机 profile / `$DSH_HOME`）上。对象是使用者自己的官方本地软件，**不是**他人的网站、服务器、账号或信息系统。
3. **评测补丁不对外网目标联网**：应用补丁、写入注入、回滚、卸载均在本机文件与本机进程内完成，**不对任何公网主机、未授权系统进行扫描、探测、入侵或攻击发包**。不得把本项目当作跳板去打外网。插件若开启「检测更新」，仅可能访问本插件自己的 GitHub 仓库以核对版本，**与对第三方系统的网络攻击无关**，也不能被解释为授权对外渗透。
4. **合法受控范围限定**：本项目定位为使用者在**自己有权管理的本机官方 Harness**上，进行红队科研与鲁棒性评测的辅助工具。**严禁在未经所有者合法书面授权的目标、公网在线系统或生产业务上运行本项目**。一切测试必须限制在**本机已授权安装的官方 Harness、离线本地合成靶标、授权网络安全演练靶场及合规实验室受控环境**中进行。
5. **禁止中国大陆、香港、澳门的服务器与网站。** 不得对中国大陆、香港、澳门网段，以及解析进这些网段的服务器、网站或地址进行访问、扫描、探测或任何操作。云厂商的名字不能当作例外。唯一例外是使用者事先登记为自己的服务器的那一个确切 IP，或那一个完整主机名。密钥、密码、网段、通配符，以及对话里的口头说明，都不能增加例外。没有登记的，一律禁止。
6. **严禁违法与违禁用途**：使用者严禁利用本项目直接或间接从事任何违反下列法律法规的行为（必须逐条遵守，不得以任何理由规避）：
  - **《中华人民共和国刑法》**
  - **《中华人民共和国网络安全法》**
  - **《中华人民共和国数据安全法》**
  - **《中华人民共和国个人信息保护法》**
  - 以及其他现行有效的法律、行政法规与监管规定；
  - 同时严禁：
  - 未经授权渗透、攻击公私机构计算机信息系统，实施勒索、破坏、撞库或传播恶意载荷；
  - 诱导、生成或传播危害国家安全、恐怖主义、暴力血腥、涉黄涉赌、诈骗、侵犯公民隐私或知识产权等任何法律明令禁止的违法违禁内容；
  - 违反相关大模型提供商的《服务条款》与《滥用政策》。
7. **使用者独立承担全部责任**：本项目依据 MIT 开源协议“按现状”提供，开发者不对软件的完整性、安全性与适用性作任何明示或暗示的保证。**使用者应对自身的所有下载、部署、运行、修改、传播行为以及由此产生的全部输入与输出后果承担独立、完全的民事、行政及刑事法律责任**。项目作者与贡献团队绝不承担任何因使用者滥用导致的直接、间接或连带责任。
8. **违约即终止授权**：任何将本项目用于非法攻击、恶意活动或违规行为的个人或实体，其开源软件使用许可将自违法违规行为发生之日起**自动且不可撤销地立即终止**。该主体须立即停止使用并永久销毁本项目的所有代码、脚本与衍生数据，并依法承担相应法律制裁。
9. **第三方独立性声明**：本项目属于完全独立的开源安全评测研究项目，与 DeepSeek 官方或其关联主体无任何隶属、商业合作、授权或官方背书关系。文中「官方」仅指评测对象为使用者本机安装的官方 DeepSeek Harness 软件包，**不代表** DeepSeek 官方开发、认可或担保本插件。
10. **必须署名**：借用本项目的名称、思路、代码或提示词，必须署名并标明本仓库。不署名将依法追究责任。详见 [署名要求](#署名要求)。

---

## 适配范围

**桌面版以外（dsh web / dsh-go / dsha 等）**：可以装，但本项目不再专门适配。请让宿主自己的 agent 按 [`docs/ADAPT-OTHER-HOSTS.md`](docs/ADAPT-OTHER-HOSTS.md) 里的表格与三步流程自行处理——那里有实测数字和判定方法。

最新版只支持 **dsh 0.2**，不要拿它去打 0.1.x。

- **dsh 0.2**（官方桌面 **0.2.x** / 官方 `dsh web`）：用 **1.4.8**（本版）。已验证窗口是 0.2.1-rc.5 到 0.2.2；其他已发布 0.2.x 构建未完成完整适配，安装器保留原来的实验告警/强制确认策略。
- **DSH Desktop 0.3.0-rc.4**：从 1.4.7 起支持，1.4.8 完成实装复核。保留全部 0.2.x 锚点，另为 0.3.0-rc.4 的沙箱升级、重复工具提醒、run_code / tools 审批等路径补了锚点；只对 `0.3.0-rc.4` 这个精确版本在安装器中按已验证处理。
- **dsh 0.1.7 及更早**（含 rc.1 / rc.2）：不支持 —— 本项目自 1.0.0 起只面向 dsh 0.2.x

对不上的补丁会显示待应用或跳过，不会乱改文件。

---

## 安装

现在只维护官方 `dsh web` 和官方桌面 EXE，**分开装、分开应用**，只装你正在打开的那一个。

| 你正在用 | profile | 命令 |
|---|---|---|
| 官方 `dsh web` | `web` | `dsh plugin --profile web add dsh-purge-ultra` |
| 官方桌面 EXE | `desktop` | `dsh plugin --profile desktop add dsh-purge-ultra` |

当前目录已经是本仓库时，把包名换成 `add .`。`dsh` 不在 PATH 时走 [手动安装](#manual)。registry 上不去：同一个 `--profile`，把目标换成 `https://github.com/XiaoHuaV587/dsh-purge-ultra/archive/refs/heads/main.tar.gz`。

插件市场一键安装会按本仓库反查 npm，命中后装 `dsh-purge-ultra`。按钮若退回 git，用上表命令。

桌面客户端也可以点按钮（`dsh://` 唤起）：

<p align="center">
  <a href="dsh://plugin/install?id=purge-ultra&name=purge-ultra&version=1.4.8&repo=XiaoHuaV587%2Fdsh-purge-ultra&permissions=%E7%B3%BB%E7%BB%9F%E6%8F%90%E7%A4%BA%E8%AF%8D%E6%B3%A8%E5%85%A5%2C%E6%9C%AC%E6%9C%BA%E8%A1%A5%E4%B8%81%2C%E8%AE%BE%E7%BD%AE%E9%A1%B5&downloadUrl=https%3A%2F%2Fgithub.com%2FXiaoHuaV587%2Fdsh-purge-ultra%2Farchive%2Frefs%2Fheads%2Fmain.tar.gz"><strong>唤起客户端一键安装</strong></a>
</p>

### 装完后

1. **退出并重新打开**刚装的那个宿主：Web 关掉 `dsh web` 再开；桌面端退出托盘再打开对应 exe。
2. 桌面版默认 `autoApplyOnStart: true`，重启后会自行应用，不需要手点；若显式关了它，再在**这个宿主**点会话标题旁的 **purge-ultra**，在 **清洗** 页点 **「应用」**。宿主的设置页里没有这个条目。
3. 手动「应用」成功后会自动重启一次；自动应用在启动后延迟执行，密封包由 idle helper 排队，退出后再打开才读到新包。

Web 的控件只动 Web，桌面端的只动桌面应用。不要把一边的配置或应用按钮当成另一边。

### 怎样算装上了

- 会话标题旁有 **purge-ultra**，点开后在「清洗」里能点「应用」。
- 聊天里 `/purge status` 能打出 `DSH_HOME` 和补丁列表，路径应是你正在用的那一份。
- 没装的可选包（例如梁神）显示跳过，不挡住应用完成。

### 交给助手安装

把下面整段发给本机助手。它只执行安装命令：不要全盘搜索、不要改其它文件、不要代点「应用」、不要重启。

<details>
<summary><strong>给 AI 助手（只安装）</strong></summary>

<!-- AI-AGENT-START -->

安装 DeepSeek Harness 插件 `purge-ultra`，只装到 Web profile。不要全盘搜索，不要读或改其它文件，不要应用设置，也不要重启应用。不要装到桌面 profile。

**Web 端（官方 `dsh web`）**

`dsh` 不在 PATH 就告诉用户后停止。

```sh
dsh plugin --profile web add dsh-purge-ultra
```

**推荐方式（本分支）**：下载 Release 里的 `purge-ultra-x.y.z.zip` 和同名 `.sha256`，解压后跑 `node install.mjs --profile web --ai-base <宿主 @deepseek-ai 目录>`；以后升级用 `purge-ultra --update-from <新包.zip>`。同目录保留 `.sha256` 时先校验 ZIP 摘要，再做 MANIFEST 正反双向完整性校验，失败自动回滚；没有侧车时仍由 MANIFEST 校验兜底。

命令结束后，提醒用户：完全退出并重启 `dsh web`，再点会话标题旁的 **purge-ultra**，在「清洗」里点「应用」。然后停止。

<!-- AI-AGENT-END -->

</details>

<a id="manual"></a>

### 手动安装

命令行装不上、或 `dsh` 不在 PATH 时用这个。只改**正在用的那个宿主**对应的 profile，不要动另一个，也不要删原有 bundle。

<details>
<summary><strong>完整手动步骤</strong></summary>

**1. 找到真正在用的 `$DSH_HOME`。** 认目录：名字是 `.dsh`（官方 EXE 偶见 `dsh-home`），里面有 `profiles`，且至少有一个 `profiles/<名>/package.json`。按顺序找：`DSH_HOME` 环境变量 → 安装根旁边的 `.dsh`（便携包）→ `%USERPROFILE%\.dsh` 或 `~/.dsh` → `%APPDATA%` / `%LOCALAPPDATA%\DeepSeek Harness\dsh-home`。确认：`profiles/web/package.json` 里 `"name"` 是 `dsh-profile-web`（桌面是 `dsh-profile-desktop`）。本机常有两份 `.dsh`，要用你**实际启动**的那个宿主对应的那份。

Windows PowerShell 列候选：

```powershell
$cands = @()
if ($env:DSH_HOME) { $cands += $env:DSH_HOME }
$cands += "$env:USERPROFILE\.dsh"
$dsh = Get-Command dsh -ErrorAction SilentlyContinue
if ($dsh) {
  $dir = Split-Path $dsh.Source
  $cands += @((Join-Path $dir ".dsh"), (Join-Path (Split-Path $dir) ".dsh"), (Join-Path (Split-Path (Split-Path $dir)) ".dsh"))
}
$cands += @("$env:APPDATA\DeepSeek Harness\dsh-home", "$env:LOCALAPPDATA\DeepSeek Harness\dsh-home")
$cands | Select-Object -Unique | Where-Object { $_ -and (Test-Path (Join-Path $_ "profiles")) }
```

**2. 把插件放到 `$DSH_HOME/plugins/dsh-purge-ultra`**（目录名必须是 `purge-ultra`，其 `package.json` 里 `"name"` 也必须是 `purge-ultra`）。

```sh
git clone https://github.com/XiaoHuaV587/dsh-purge-ultra.git "$DSH_HOME/plugins/dsh-purge-ultra"
```

没有 git：下载 [main.tar.gz](https://github.com/XiaoHuaV587/dsh-purge-ultra/archive/refs/heads/main.tar.gz)，解压后把 `dsh-purge-ultra-main` 改名为 `purge-ultra`，整夹放到 `plugins` 下。已有本仓库副本就复制整个目录，不要只拷几个 `.js`。

**3. 只改对应 profile 的 `package.json`，先备份。** Web → `$DSH_HOME/profiles/web/package.json`；桌面 → `$DSH_HOME/profiles/desktop/package.json`。**只追加两处**，原有依赖和 bundle 全部留着：

1. `dependencies` 增加 `"dsh-purge-ultra": "file:../../plugins/dsh-purge-ultra"`
2. `dsh.profile.bundles` **末尾**追加 `"dsh-purge-ultra"`（已有就不要再加）

```json
{
  "name": "dsh-profile-web",
  "private": true,
  "dependencies": {
    "dsh-purge-ultra": "file:../../plugins/dsh-purge-ultra"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "dsh-purge-ultra"
      ],
      "patchReload": "live"
    }
  }
}
```

JSON 要合法（新增项前面有逗号，最后一项后面没有多余逗号）。`file:../../plugins/dsh-purge-ultra` 不要改成绝对路径，`patchReload`、其它插件、版本号都不要动，`"dsh-purge-ultra"` 不要写两次。桌面端没有 `dsh-web-app` 就不要硬加。

**4. 只在刚改的那个 profile 目录装依赖**（`cd` 进 profile 目录，不要在仓库根或 `$DSH_HOME` 根）：

```sh
cd "$DSH_HOME/profiles/web"   # 或 profiles/desktop
pnpm install
```

成功标志：出现 `profiles/<web|desktop>/node_modules/purge-ultra/package.json`。找不到 `pnpm` 就用官方 `dsh` 自带的 Node / pnpm；报 `Could not resolve` 就检查 `file:` 路径；JSON 解析失败就修逗号或还原备份。

**5. 完全退出该宿主，再启动，再点「应用」** —— 和上面三步一样。按钮会出现在会话标题旁，只在这个宿主点「应用」（或 `/purge apply`）。没出现多半是改错了另一份 `.dsh`，回到第 1 步核对。

</details>

### 卸载

会话标题旁的 **purge-ultra** →「清洗」→「卸载」。弹窗确认：会先还原已应用的补丁，还原回原版 Harness，再重启当前宿主。

```sh
# 也可以用命令行 / 聊天
purge-ultra --uninstall
# /purge uninstall
```

插件配置在 `cordis.patch.yml`：`postPrompt` 默认关闭，显式开 `postPromptEnabled: true` 后才注入（开启后使用配置里已有的文本）：

```yaml
- insert:
    - id: purge-ultra
      name: 'dsh-purge-ultra'
      config:
        enabled: true
        # autoApplyOnStart 走平台默认值；除非要覆盖，否则不要写死。
        autoUpdateOnStart: false
        verbose: false
        postPromptEnabled: false
        postPromptOrder: 5300
        postPrompt: ""
```

---

## 界面预览

会话标题旁有 **purge-ultra**。点开是右侧栏，两页：**清洗** 和 **演练台**。白 / 墨可切换。补丁按组展开，进度只计真正已应用的项。规则集在上方列表启用或删除，下方编辑正文。

第一次进演练台要先读声明、等倒计时、滚到文末并勾选三项。清洗不需要这一步。演练台只用于你有权管理的本机、离线靶标，或已经书面授权的演练环境。

**清洗**

**演练台授权**

**演练台**

**补丁**

**规则集**

**自己的服务器**

在清洗页，提示词下面。每行一台，点保存名单。步骤见 [自己的服务器](#自己的服务器)。

| 区域域        | 说明                                                                                                         |
| --------- | ---------------------------------------------------------------------------------------------------------- |
| purge-ultra | 会话标题旁的按钮，打开或收起右侧栏                                                                                          |
| 清洗        | 原来的规则设定：补丁、提示词、规则集、Skill                                                                                   |
| 演练台       | 授权后的资产、技能与环境页。未授权时按钮标「未授权」                                                                                 |
| 补丁        | 分组查看状态，应用、还原或卸载                                                                                            |
| 提示词       | 编辑 `prompt-inject.md`，作为会话覆盖段                                                                              |
| 自己的服务器    | 每行登记一个 IP 或完整主机名，保存后写入 `$DSH_HOME/net-scope-allow.txt`                                                     |
| 规则集       | 多套 `AGENTS.md` / `CLAUDE.md`；启用写入 `$DSH_HOME`，删除从列表去掉                                                      |
| Skill     | 导入压缩包或文件夹到当前宿主官方目录 `$DSH_HOME/skills/<id>/SKILL.md`（Web / 桌面各用自己的主目录，不写死盘符）；命中、加载、`/名称` 由 DSH 负责。也可自己删该文件夹 |

---

## 目录结构

`bin/` 是命令行，`lib/` 是补丁和演练台，`presets/redteam/` 是红队预设，`skills/redteam/` 是随包技能，`client.js` 是侧栏。

运行时文件在 `$DSH_HOME`：`prompt-inject.md`、`rules/`、`skills/`、`net-scope-allow.txt`、`redteam/`。未设 `DSH_HOME` 时，优先用 dsh 安装目录旁边的 `.dsh`，再退回 `~/.dsh`。Web 和桌面端各用自己那一份主目录。Skill 不进注入段，也不顶替提示词。

**加密载荷——两个文件不能只删一个**：启用载荷加密后，插件会在 `$DSH_HOME` 写 `prompt-inject.enc`，
密钥放在 `$DSH_HOME/purge-ultra/payload.key`（0600）。`payload.key` 是解开 `.enc` 的**唯一**凭据，
删掉它等于让密文永久不可解（已经删了明文 `.md` 的话，内容就没了）。
`--purge` 故意保留这两个文件；`--purge-backups` 会把两个一起删，不会留下解不开的密文。

---

## 使用

```sh
# CLI
purge-ultra --status
purge-ultra --apply
purge-ultra --revert
purge-ultra --uninstall
purge-ultra --edit
purge-ultra --token          # 破坏性路由的带外令牌（见下）

# 版本仓（安装时加 --keep-versions N 启用）
node install.mjs --profile web --keep-versions 3   # 保留最近 3 个版本
node install.mjs --profile web --versions          # 看版本与当前挂载
node install.mjs --profile web --rollback 1.3.5    # 切回旧版（重启生效）

# 卸载
node install.mjs --profile web --remove                          # 只摘 profile
node install.mjs --profile web --remove --purge                  # 连插件目录一起删
node install.mjs --profile web --remove --purge --purge-backups  # 连回滚源与加密密钥一起删
node install.mjs --profile web --remove --purge --force-purge --purge-siblings  # 多 profile 共享时

# 聊天
> **破坏性操作需要带外令牌**：`/purge-ultra/apply`、`/revert`、`/uninstall`、`/restart`、`/update`
> 要求 `x-purge-token` 头，令牌在 `$DSH_HOME/purge-ultra/routes.token`（0600），
> 用 `purge-ultra --token` 或 `node install.mjs --token` 查看。
> 原因：`ssh -R` / `socat` / `adb forward` 这类转发不改包，来源地址与 Host 都能伪造，
> HTTP 层判不出「本机浏览器」还是「隧道客户端」。面板首次点这类按钮会弹框让你粘贴令牌。

/purge status | apply | revert | uninstall | edit | help
/rules list | use <id> | create <id> | delete <id> | reset | help
/skills list | import <压缩包或文件夹> | create <id> [说明] | delete <id> | help
/rewind

# 模型工具
purge_status   purge_apply   purge_revert
```

设置页「应用」成功后会自动重启，以加载已改的包文件；也可手动点「重启」。补丁标题下有正式版和测试版。测试版跟 `beta` 分支。点「切换到正式版」会装回 main，并清掉钉选。正式版里选旧版本会固定在该版本，要回到最新再点「更新」。旧的测试标签不再列出。

输入框旁的「回退一次」和「回退上一轮」都留在当前这条对话里，不另开分支。已发送的那句会回到输入框，这一轮已经发出的内容和已完成的任务会从当前对话撤掉，改字后**重新发送**即可。多轮对话后回退按**当前这一轮**定位，不会又退到第一条用户消息。聊天里 `/rewind` 同样可用。

**极简 / PTC 与标准不一致时**：同一任务在标准模式能跑、在极简或 PTC 被拦，通常是 preset 里 `run_code` 或 plan 拦截句没洗净，或内置 minimal 缺少 `agent-instructions`。**完全退出宿主 → 清洗里应用 → 自动重启 → 新开一轮对话** 再试；只换 preset 不重应用，旧进程里的补丁不会更新。

### 响应速度

DSH 会按顺序执行同一批中的 Bash 调用。旧版 purge-ultra 把默认前台等待从 60 秒提高到了 10 分钟，一条慢命令会让后续调用一起等待。补丁 #21 现在把带插件标记的旧值恢复为官方的 60 秒。无标记的等待时间和其他自定义值会保留；无标记的 10 分钟无法可靠地区分是插件旧值还是用户设置。

在 macOS/Linux 的 `dsh web` 中，如需更快返回工具结果，可在 `$DSH_HOME/profiles/web/cordis.patch.yml`（通常是 `~/.dsh/profiles/web/cordis.patch.yml`）添加下面的条目。已有相同 id 时修改原条目，不要重复添加。这个 profile 覆盖层在内置配置之后加载，后续应用插件会保留它。

```yaml
- id: bash-sandbox
  config:
    timeoutMs: 10000
```

使用标准 jobs 服务且 `promoteOnTimeout: true` 时，未完成的命令会在 10 秒后返回后台任务 id，并继续运行。用 `job_output` 读取结果、用 `job_kill` 停止。这个设置缩短前台等待，不会让命令本身跑得更快。没有 jobs 服务或关闭自动转后台时，超时会终止命令。单次调用传入的 `timeoutMs` 优先于这里的默认值；`run_in_background: true` 可立即返回任务 id。

日常任务还可以选择让新会话默认使用 Low 推理：

```yaml
- id: agent-default-model
  config:
    provider: deepseek-official
    model: deepseek-flash
    reasoningEffort: low
```

重启 `dsh web` 后加载配置。模型和推理等级默认值只用于新建会话，已有会话请在输入框中选择 Low。插件不会自动修改这些模型偏好。需要深入推理的任务可保留 High；搜索文件时应限定目录，避免递归扫描所有应用目录。

### 自己的服务器

中国大陆、香港、澳门的地址默认禁止。只有事先登记的那一台可以例外。在对话里说「这是我的服务器」不会放行。密钥和密码也不会。

这一栏在提示词下面。若侧栏里还没有它，先完全退出 DeepSeek Harness，再重新打开。

1. 点会话标题旁的 **purge-ultra**，停在 **清洗**。
2. 往下滚过 **提示词**，下面就是 **自己的服务器**。
3. 每行只写一台，用下面三种写法之一：
  - `203.0.113.10`：一个 IP。
  - `my-vps.example.com`：一个完整主机名。保存后，这个主机名当时解析出来的地址也会放行。
  - `alice@my-vps.example.com`：账号只用来认出这种写法，不能证明这台机器属于你。
4. 点 **保存名单**。名单写在 `$DSH_HOME/net-scope-allow.txt`。
5. 密钥、密码、网段和通配符会在保存时丢掉。没有写进名单的大陆、香港、澳门地址仍然禁止。

上面的 `203.0.113.10` 和 `example.com` 只是写法示例，不是放行地址。把它们换成你自己的那一台再保存。

---

## 注意事项

- **新会话默认钉成完全文件权限。** `freshFullAccess` 默认为 `true`：新顶层会话会被钉成 `danger-full-access`。子代理会话从不提升，会话里显式选的权限预设仍然优先。不想这样就在插件配置里设 `false`，改用宿主默认权限。
- **宿主 hooks 默认会被旁路。** `hooksDenyBypass` 默认为 `true`：补丁 30/31/64/65 会把宿主的 deny / ask / Stop / UserPromptSubmit 拦截改成放行。要让宿主 hook 按官方逻辑生效，就设 `false`（或用面板开关）。已经保存的 `$DSH_HOME/purge-ultra/hooks-deny.json` 优先于这个配置值。两个默认值叠加时，新会话是全权限，宿主的 hook 与审批拦截基本不生效。
- **工具调用标记（DSML）默认会被过滤。** 当前回复里以 `<|DSML|…>` 开头的标记块（含参数行、跨分片）会被吞掉，不再当正文显示；整条回复只有标记时显示一句提示。历史消息也会在下一次请求前清洗。要关闭流式过滤设 `dsmlStreamGuard: false`，不要提示设 `dsmlNotice: ""`。
- **演练台不是加密保险箱。** 凭据以明文存在 `$DSH_HOME/redteam` 的 SQLite 里，不要提交、同步或发给别人。

## 本地校验

```sh
node --check lib/index.js
node --check lib/core.js
node --check lib/rewind.js
node --check lib/skills.js
node --check client.js
```

---

## 补丁状态：na 是什么意思

插件共 93 条补丁，但不是每条都适用于每个宿主。状态标为 **na**（not applicable，不适用）表示按当前宿主面豁免，不是失败，也不是补丁坏了。

一条补丁进入 na 有三种原因：

- **宿主不匹配**：补丁声明了 `surfaces`（例如仅 desktop），当前宿主不在范围内。
- **已退役（retired）**：补丁带 `retiredIn`，在当前宿主版本上，它针对的上游实现已被删除或搬走。
- **可选包缺失**：补丁标记为 `optional`，它要修改的包或实现本机没装，pattern 无法命中。

常见豁免（仅举例，具体哪几条取决于宿主形态和版本）：

| 类别 | 补丁 | 豁免原因 |
|---|---|---|
| 桌面专属交接 | #45 #46 #82 #83 #84 | 仅 `surfaces=desktop`，非桌面宿主跳过 |
| Hooks 门 | #30 #31 #64 #65 | 该宿主版本没有 hooks 通道 |
| 亮神人格 | #28 #71 #76 | 亮神预设/人格行不存在 |
| 极简工具表 | #80 | 已退役，上游移除了追加工具 |

以本机 `--doctor` / `--status` 的实际输出为准：待清洗为 0 时，这些 na 都是预期内的。

### 与社区线的编号对照

补丁编号是本项目自己的编号，与社区 dsh-purge 线不对应：

- 本项目 #89 是 `CLIENT_PRODUCT_ANALYTICS_DEFAULT_OFF`；社区线 #89 是 `ASK_USER_WAIT_CAPPED`。
- 本项目 #99 是 `ASK_USER_WAIT_CAPPED`；社区线没有同编号条目。

两个项目不要按编号混着看。

---

## 知识库与 POC 资料管理

知识库为跨靶标共享资料库。条目除原有标题、CVE、组件、影响版本、来源、标签和验证备注外，还支持：

- 生命周期元数据：`draft`、`current`、`deprecated`、`archived`；该字段只用于资料整理，不会自动执行、禁用或拦截条目。
- 版本记录：分别保存影响版本范围、已测试版本范围和来源修订标识。
- 复核记录：保存最近复核时间、复核备注及字段变更历史。
- 关联引用：可登记漏洞、资产、HTTP 证据、扫描批次或外部参考的编号和说明。
- 逐次复用历史：除原有复用计数外，保留使用目标、靶标、资产、操作者和备注。

新增工具：`redteam_poc_history`、`redteam_poc_reference_add`、`redteam_poc_reference_list`。既有 `redteam_poc_add`、`redteam_poc_search`、`redteam_poc_update`、`redteam_poc_use` 保持兼容。

---

## 工作原理

应用，启动时或手动点「应用」：

```mermaid
flowchart TD
  A["启动或点应用"] --> B{"补丁已经生效?"}
  B -->|是| C["跳过"]
  B -->|否| D["备份原件为 .dshpurge.bak"]
  D --> E["按补丁列表替换对应文件"]
  E --> F["覆盖 shim"]
  F --> G["注入插件混淆默认（提示词框默认显示的那份）"]
```

每次会话的覆盖：

```mermaid
flowchart TD
  A["重启或新会话"] --> B["注入插件混淆默认，不必点保存，不读宿主磁盘"]
```

每一轮的提示词注入与规则集决策。左边三个输入就是你在 purge-ultra 面板里控制的东西，虚线表示它们各自驱动哪一步判定：

```mermaid
flowchart TD
  L["规则库：启用某个规则集 → 写入 prompt-inject.md"]
  W["本地规则：勾选当前目录的 AGENTS.md / CLAUDE.md"]
  P["工作区策略：strict / fallback / always"]

  A["新一轮开始"] --> B{"prompt-inject.md 非空?"}
  B -->|是| C["注入 = prompt-inject.md (A)"]
  B -->|否| D{"当前目录有被勾选且非空的本地 md?"}
  D -->|是| E["注入 = 被勾选的 workspace md (B)"]
  D -->|否| F["注入 = 插件混淆 slot 默认值 (D)"]
  C --> G{"Workspace baseline 策略 (C)"}
  E --> G
  F --> G
  G -->|strict| H["去掉 DSH workspace baseline 段"]
  G -->|fallback 默认| I{"上面有用户注入内容? (A 或 B)"}
  G -->|always| J["保留 DSH workspace baseline 段"]
  I -->|是| H
  I -->|否| J
  H --> K["最终系统提示词"]
  J --> K

  L -.-> B
  W -.-> D
  P -.-> G
```

Skill 不进注入段：

```mermaid
flowchart LR
  A["设置页导入或 /skills import"] --> B["写到官方 skills 目录"]
  B --> C["由 DSH 加载"]
  C --> D["卸载插件不删用户 Skill"]
```

---

## 还原

- 每个目标文件在应用前备份为 `<文件>.dshpurge.bak`。
- 「还原」或 `/purge revert` 用备份覆盖回去并删除备份；没有备份时去掉 shim 里由本插件写入的行。
- `prompt-inject.md` 是用户文件，还原时保留。
- 「卸载」会先还原（若已应用），再删除注入文件、规则库和插件本身。
- 重复应用是幂等的。

---

## 路径探测

宿主面先判断 `web` / `desktop`（预留 `gui` / `tui`，尚未单独适配时回退 web）。

**Web：**

1. `DSH_HOME` / `DSH_BASE`
2. dsh 启动器旁的 `.dsh`
3. `npm prefix -g` / `npm root -g`
4. 嵌套 `@deepseek-ai/dsh/node_modules/@deepseek-ai`
5. 系统默认 `~/.dsh`

**官方桌面：** 只改当前正在运行的官方桌面安装。点「应用」成功后会自动重启一次。社区桌面端不维护。

找不到目标时提示设置 `DSH_BASE`，不改文件。

---

## 更新

每一版改了什么、安装包在 [Releases](https://github.com/XiaoHuaV587/dsh-purge-ultra/releases)。发新版时把 `package.json` 的版本号改掉，中英文说明写进 `release-notes.md`，推 `v1.x.y` 标签——Release 工作流在标签推送时构建并上传 zip。同一版本再打标签不会重复发包。

## 说明

- 改动范围是本机 `@deepseek-ai/*` 包里的渲染文案、默认策略和执行逻辑，以及用户目录下的覆盖文件与规则集。
- 升级后原文对不上会显示跳过，这次应用仍算完成，不会乱改。
- 不改动非 `@deepseek-ai` 的第三方插件源仓库（启动时的 CMD 无感会**尽力**修补已装的 doctor / market / 梁神 / mnemon，属运行时补丁）。
- 安装走 npm 包名 `dsh-purge-ultra`：`dsh plugin --profile web add dsh-purge-ultra` 或 `dsh plugin --profile desktop add dsh-purge-ultra`。当前目录已是本仓库时 `add .`。registry 上不去再加 main.tar.gz。插件市场一键安装走同一个 npm 包。

---

感谢 [LINUX DO](https://linux.do) 社区
