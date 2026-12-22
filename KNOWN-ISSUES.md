# 已知问题与遗留项（1.4.1 后续）

> 历史标注：本表是 **1.4.1 后续收口记录**，不代表 1.4.2 或 1.4.3 改动的当前遗留清单。1.4.3 的桌面自动补丁、sealed-asar idle swap 复核修复记录见 `CHANGELOG.md` 的 1.4.3 段。

## 1.4.3 延后项

- macOS 宿主进程探测的 `comm`/`ucomm`/`command` 兜底，以及 BSD `etime` 不可用时的 `etimes` 兼容尚未加固；Windows 主链路不受影响。
- 显式 `--ai-base` 在多宿主或便携版布局下仍可能被 discover 结果覆盖。
- POSIX helper 临时脚本退出清理、锁窗口与 helper 寿命对齐、PPID 排除口径、旧任务按安装实例隔离、安装解包 stamp 等小项排入后续版本。
- 安装器在 POSIX 宿主仍打开时保留旧的直改 `app.asar` 兜底分支；Windows 占用会走 busy 兜底，彻底收口将在后续版本统一改为 `idleOnly`。

本版只修两项 P2，其余四项按评审结论保持现状。这里逐条列清楚，避免"以为都修了"。

| 编号 | 问题 | 本版状态 | 影响 | 后续 |
| --- | --- | --- | --- | --- |
| P2-① | Apply 失败时自动回滚被应用锁挡住，回滚被跳过 | **已修复** | 失败后宿主可能停在改了一半的状态 | — |
| P2-② | Windows 下命令引号与 shell 判据按 POSIX 规则走 | **已修复** | 带空格路径、`& \| %` 参数被拆坏 | 见下"仍需实机验证" |
| P3-③ | 凭据 `v1:` 前缀碰撞：以 `v1:` 开头的真实口令被误当密文 | **1.4.7 已修** | 以值直接解密时只对通过严格 iv/tag/长度校验的旧信封按密文处理；数据库 `secret_enc` 列走 `assumeCiphertext`，损坏密文仍标记不可读。新写入一律用 `pucred1:` 结构化信封 | 已补回归，见 `audit-v147-dsh030.test.mjs` 与 `cred-encryption.test.mjs` |
| P3-④ | 密钥初始化缺独占创建，多进程首启可能各生成一把钥匙 | **已修（1.4.8 文档校正）** | `publishKeyAtomic()` 先把完整密钥写入独占临时文件并 `fsync`，再用 `fs.linkSync(tmp, key)` 原子发布；并发失败方收到 `EEXIST` 后回读已发布密钥并加固权限，不会各用一把钥匙 | 保留多进程并发回归继续覆盖 |
| P4-⑤ | POSIX 已有密钥文件权限不再复查（Windows 已加固） | **已修（1.4.8 文档校正）** | `reviewCachedKeyPermissions()` 在每次读到缓存/已有密钥时检查 mode，不是 0600 就 `chmodSync` 并回读；仍不为 0600 则抛错禁用密钥。仅 Windows 走 ACL 分支 | 保留 POSIX 回归继续覆盖 |
| 评估-⑥ | 迁移前留下的 `.pre-enc.bak` 明文库备份无自动清理 | **仅评估，不改代码** | 新安装不产生；老库升级才留一份，位于 `~/.dsh` 下；诊断包不包含该文件 | 后续评估清理策略，本版不动迁移逻辑 |

## 本版改动

- `lib/core.js`：失败回滚调用 `revertAll` 时透传 `_lockHeld`，避免重入抢锁（P2-①）。
- `lib/executor.js`：`needsShellForPlatform()` 按平台判定；`splitArgv()` 在 Windows 下不再把反斜杠当转义符（此前 `node D:\proj\a.mjs` 会被吃成 `D:\proja.mjs`，进程起来后报"找不到模块"）。
- `lib/command-builder.js`：`shellQuote()` 按平台选引号（Windows 双引号 / POSIX 单引号），上下文与 `buildCommand` 透传平台；Windows 下参考 MSVC CRT 参数规则把尾随反斜杠与引号前反斜杠成对（实测 Node 目标程序下 `D:\dir\` 曾被转成 `D:\dir"`）。规则适用范围见下"引号规则边界"。
- `lib/exec-tools.js`：`redteam_exec` 新增可选 `argv` 参数，走 argv 直传、不经 shell。

## 真机验证（Windows 11 实跑，非单元模拟）

| 场景 | 结果 |
| --- | --- |
| 全路径双引号包裹（command-builder 输出形态） | 通过，argv 原样保留 |
| 无引号 + 反斜杠路径（`node D:\proj\a.mjs`） | 通过（修复前报"找不到模块"） |
| 可执行文件路径带空格 + 加双引号 | 通过 |
| cwd 指向带空格目录 | 通过 |
| `C:\Program Files\Git\cmd\git.exe --version` | 通过 |
| powershell 路径带空格 + 嵌套引号 | 通过 |
| 参数含 `&` 且加了引号 | 通过 |
| 参数含 `&` 未加引号 | 失败（cmd 把 `&` 当命令分隔，语法层面） |

## 已知限制（不修，属命令行语法）

- **路径带空格又完全不加引号**：cmd 和任何命令行解析器都会按空格拆，必须加引号。这不是本插件能纠正的。
- **参数含 `%`**：cmd 做变量展开，加双引号也挡不住（`%PATH%` 会被替换成整条 PATH）。这类命令返回"成功"但参数已变形，比报错更隐蔽，别这么写。
- **`!VAR!` 延迟展开**：Node 启动 cmd 不带 `/V:ON`，默认不展开；但若注册表 `HKCU\Software\Microsoft\Command Processor\DelayedExpansion` 被开启，`!` 会被 cmd 解释，本工具的 shell 判据不覆盖这种继承环境。
- **空串参数**：`splitArgv` 无法表达空的 argv 元素，`""` 会被丢弃；shell:false 直 spawn 路径下这是已知边界。redteam 命令模板不产生空串参数。
- **Windows 单引号**：cmd 下 `'` 是普通字符，但 `splitArgv` 按类 POSIX 规则把它当引号消费；仅当命令不含任何 cmd 元字符、走 shell:false 直 spawn 时才经过 `splitArgv`。redteam 模板在 Windows 一律用双引号，不会产生裸单引号参数。
- **连续裸引号**（如 `""""`）：解析器配对状态未定义，空串与裸引号都会丢失；正常命令模板不会生成这种形态。

## 引号规则边界（别把转义保证外推）

Windows 命令行存在三层解析，本工具只覆盖其中两条：

1. **壳层**：`shell:true` 时 Node 经 `cmd.exe /d /s /c` 启动（不是 PowerShell）；`shell:false` 时 `CreateProcess` 直接启动、参数走 argv 数组。
2. **命令行重组**：`shell:true` 中间隔一层 cmd.exe，cmd 按自己的引号/反斜杠规则重组命令行；`shell:false` 不经命令行字符串，由本工具的 `splitArgv` 自行拆分。
3. **目标程序参数解析**：MSVC CRT / `CommandLineToArgvW` 的反斜杠成对规则只对"目标进程通过 CreateProcess 命令行启动、且其 CRT 用标准解析"成立；Go、Rust 非标准用法、或程序自解析命令行时规则可能不同。本工具 `shellQuote` 的成对转义参考的是这套 CRT 规则，**不宣称对所有 Windows 程序通用**；真机验证样本是 Node（`process.argv`，CommandLineToArgvW 系）。

redteam 命令模板的参数形态是 URL、IP、端口、字典路径、服务名，不以反斜杠结尾、不含裸双引号，因此上述边界不触及常规用法；参数需要原样保真且目标解析规则不明时，应走 `redteam_exec` 的 `argv` 直传（shell:false，数组不经命令行字符串）。

## 环境提示

本机 Windows 默认沙箱会拦截对仓库目录的写入（EPERM），跑测试、打包、git 操作需要提升写授权；只读检查不受影响。
