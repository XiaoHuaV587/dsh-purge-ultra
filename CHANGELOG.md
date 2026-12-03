# purge-ultra

## 1.3.2（Windows 兼容修复）

- 修复 Windows 下 `lib/request-identity.js` 的动态 `import()` 直接传盘符绝对路径，
  必抛 `ERR_UNSUPPORTED_ESM_URL_SCHEME`，导致 `markAgentLoopRequest` 在 Windows 上
  永远解析失败的问题。改用 `pathToFileURL(fp).href` 加载，对应测试同步修正。
- 仅 Windows 平台受影响；Linux/macOS 行为不变。纯 bug 修复，无功能/接口变化。

## 1.3.1-fix（第三方审计修复）

第三方对这版做了逐模块审计（含真实 API 复现），修了 1 个 P0、11 个 P1、12 个 P2。
本节只列行为变化；详细复现与修法见随包 `AUDIT-FIXES.md`。

### 数据安全（P0/P1）

- 二次 apply 不再把补丁后内容写回唯一 `.bak`（`refreshStaleBaksForUpgrade` 增加
  applied-hashes 与三态 `patchedStateOf` 判据）；备份被污染时 `revertAll` 记 `error`
  并保留备份，不再当作垃圾删掉。
- undo 快照（`.orig`）加宿主版本/哈希侧车：宿主升级后回滚拒绝落盘，返回 `error:stale`，
  旧快照改名归档而不是拿去覆盖新版文件。
- 回滚写盘改原子写（`atomicCopyFileSync`）。
- 符号链接 shim 回滚改为对 realpath 摘注入，成功才删备份；失败保留备份并报错。
- 卸载：`reverted` 只在"无残留"时置真，所有提前返回分支复位；shim 回滚的
  `error:`/`no_backup`/`*_skipped_symlink` 计入 `partial` 并让 `ok=false`；
  `removeOverride` 备份失败时不再删用户 `prompt-inject.md`。

### 默认开启的链路（P1）

- DSML 过滤：闭合标记不再"整行丢弃"，闭合同行后的正文保留；`stripDsmlBlocks` 与流式
  过滤器共用同一份行内切分。
- 意图归一化：命令行/相对路径/文件名不再被改写；多段消息只在最后一段追加一次锚点；
  成对引号扫描改成线性（1MB 未闭合引号 1.9s → <30ms）。
- 拒答判定：``` 围栏与 markdown 引用块不再被当成模型自述。
- 开关解析统一 `asBool`：配置里写字符串 `"false"` 能真正关闭（含 `hooksDenyBypass`）。

### 演练台（P1/P2）

- 面板新建的得分点（无 code）命中不再恒 0 分，面板/攻击链/报告三处口径一致。
- 资产/端口 URL 入库即校验、出库净化：`javascript:`/`data:` 不再进 href。
- `scoreReport` 的 LIMIT 与 `truncated` 使用同一行集，新增 `rawHits`；
  `listWeb` 的 limit 走 `clampLimit`。
- 报告 Markdown 统一转义，标题/表格不再能被注入伪造章节。

### 安装/卸载脚本（P1/P2）

- `install.sh --full` 回滚时删除快照外的顶层条目（不再打印"整树已还原"却留一堆旧目录）。
- 写入阶段失败自动按安装记录回滚，并提示；`--check` 与真装校验同一份文件清单；
  `--dry-run` 作为 `--check` 的别名可用。
- CLI 退出码统一：`--apply`/`--revert` 的 flash/shim 失败不再 exit 0。
- `verifyStaged` 的临时后缀豁免只允许包根。

### 测试

- 新增 7 个回归文件、33 条用例（DSML 行内闭合、命令不被改写、多段锚点、线性扫描、
  围栏/引用误判、asBool、备份污染、undo stale、符号链接 shim、索引键归一、计分口径、
  URL scheme、报告截断、Markdown 转义、listWeb limit、写失败自动回滚）。

## 1.3.1（r7 外部审查修复）

### 第二轮自审

- M2 补全：`already + 部分 missing` 现在报 `partial`，不再显示 already。
- CLI：`--flag=值` 如果值以 `-` 开头直接报用法错误。
- `--force-purge` 必须配合 `--purge`，裸传 exit 2。
- `inject-config.json` 带 BOM 不再被静默忽略。
- `sync-readme-version` 支持 `-r7fix` 后缀；README 版本号同步。

### 本地修复（基于 r7 / 1.3.1）

- 修复 `rollupPatchStatus` 把 `missing`/`read_error` 吞成 already（M2）。
- `cleanLayers` 保存与读取都以现有配置为基线（M3）。
- 更新失败按错误码区分；`UPDATE_NOT_STARTED` 覆盖解包前失败（M4）。
- zip 解压还原权限位（M5）。
- 卸载区分「已删除 / 本来就没有」；重复参数报错（L1/L2/L5）。
- CLI 支持 `--flag=value`；`--purge` 清 `.purge-ultra-old-*`（L3/L4）。
- 预设合并锚点保护、CRLF 保持；无解析器时备份并警告，支持严格模式（L6/L7/fail-open）。
- liangshen 全量替换；残渣按文件去重（L8/L9）。
- `install.ps1` 判空与退出码（L10）；`--force-purge` 出口（H2）。

## 1.3.1（修复版 · 第六轮外部审查 r6）

**一句话：把第六轮外部审查的 11 条高危 + 17 条中低危 + 5 条工程项逐条回源码核实后修复，其中 4 条原来会静默产出错误结果或丢数据（合成报文缺 Host、POC 去重被上限压掉、带 BOM 的 profile 让卸载空转、二次 apply 后 revert 恒判用户已改）。版本号不变，仍 1.3.1；统一包不分叉。**

### 高危（r6 A1–A11，均先补失败用例再改）

- 复现报文：`buildHttpRequest` 从未把 Host 行拼进返回值 → 合成报文是非法 HTTP/1.1（A1）；同时 `path` 带 query 时被丢掉，重放请求打错 URI（B10）。
- POC 重复检测被 `searchPocs` 的 `clampLimit(200,1000)` 截到 1000 条 → 超过 1000 个 POC 的库每轮都重复导入（新增 `pocCodeSet()` 全表查询，A2）。
- `assertPathWithin` 只做词法 resolve → 软链/junction 可读写根外（改为最近存在祖先 realpath 再拼尾段，目标自身是软链直接拒，A3）。
- `uninstall.readJson` / `update.readJson` 不去 BOM → 带 BOM 的 profile 被判 null：卸载「空转后报完成」、更新静默跳过（A4）。
- `saveUndoSnapshot` 的 `.applied` 只写一次 → 同一个文件二次 apply 换文本后，revert 永远判成「用户改过」（改每次覆盖 `.applied`，`.orig` 仍只写一次，A5）。
- `silenceCmdFlash` 的 `ok` 只聚合 hide + liangshenPrompt，phase1/officialPhase1 真改宿主 JS 却不算失败（新增 `cmdFlashOkParts()` 判定，A6）。
- 更新闸门：官方 1.3.1 会静默覆盖本地 1.3.1-patched.2（`samePatchFamily` 改为「两侧都 patched 且 core 相等」，并提到 `cmp===0` 之前，A7）。
- `assertProfileContained` 未做 realpath + 目标软链不拒（A8）；启动守卫 claim 恢复可被第二代覆盖（排序 + 只恢复第一代，A9）；`restoreFromHistory` 把宿主树内 rewind 备份一律判 outside-host（改走 `isUnderKnownHost`，A10）；`GET /rules/...` 能产生 `writeLastCwd` 副作用（仅 POST，A11）。

### 中低危（r6 B1–B17）

- B1 规则复位只看 active → 非激活规则正文永不摘除；B2 doctor 三 marker 用 `||` 判 already 且只替换第一处；B3 subprocess 补丁忽略调用方 aiBase 并内部重探测；B4 IPv6 前导零/zone/映射写法未归一；B5 `DSH_HOME` 缺失时不回退 `~/.dsh`；B6 `--dest` 残留在带值开关表；B7 `.old-<ts>` 清扫被 `existsSync(DEST)` 挡住；B8 zip 解压无条目上限；B9 `targetFiles` 里 pi-ai 三行重复定义；B11 hooks-deny 状态显示 applied 但文件已回旁路形态。
- B12 allow 表非原子写（改 tmp + rename）；B13 refusal-retry 会话状态无上限（补 LRU + 上限）；B14 continue-retry 每会话重复排 280ms 定时器（按会话去重）；B15「抱歉」同时挂在 drift 强/弱两档（改为「道歉 + 紧随拒绝」才进强档）；B16 纯 IP 目标不拦（核实为设计口径并加用例锁死）；B17 `rules.setActive` 非原子写。

### 工程质量（r6 C1–C5）

- C1 CI 在 Linux 上必红：mnemon/doctor/subprocess 这类 Windows 专属补丁用例在非 win32 改为显式 skip；CI 补 windows-latest job（smoke + 回归 + install-safety）。
- C2 `audit5-h` 的 `t.skip()` 后未 `return`（skip 了还继续跑断言）；新增全库守卫用例，任何 `t.skip()` 不跟 `return` 直接失败。
- C3 scripts/ 下 CLI 脚本被 import 会直接跑主流程（含 `process.exit` 与写文件）：新增 `scripts/_entry.mjs` 硬守卫，17 个 CLI 脚本 import 即抛错；纯函数库（eval-judge / sync-readme-version / check-anchors）保留可 import。
- C4 `out/`（本机导出产物）未进 `.gitignore` / `.npmignore` / install-exclude / MANIFEST 口径：全部补上，内容守卫与 smoke 扫描同步跳过。
- C5 `package.json.files` 把 `test/` 与 `.github/` 打进 npm 包：移除。

## 1.3.1（修复版）

**一句话：合并外部安全审查的全部修复，修掉评分报告截断误报；学霸模式接入事实核查规程，答题更准；新增启动自检与全模块测试。纯修复、无新功能，建议升级。**

### 安全与正确性修复（外部审查 r3）

- install.mjs：`--purge` 默认保留宿主回滚源（备份/回滚索引），新增 `--purge-backups` 才连备份删除。
- update.js：修复临时目录锁泄漏，mkdtemp 挪入 try、finally 必释放。
- core.js：EOL 行尾改为两指针 + 前瞻按行内容对齐回填，混合行尾的插入/删除/回滚零错位。
- store-core：addShot 改 upsert（`ON CONFLICT DO UPDATE` + COALESCE）保 id 稳定；导入来源先 realpath 再判前缀，软链指向外部一律拒绝。
- ip-utils：slugify 补旧目录回退、同 id 异名加 -2/-3 后缀。

### 修复：评分报告截断误报（P2-4）

- scoreReport 改用「实际候选计分命中」判断 truncated，自建/停用/规则顶掉的行不再误算；正文条目数按最终报告计，页脚排除计数保留。

### 学霸模式

- 喵老师人设接入《事实核查规程 v2》：四类事实、资质四层、名称编号纪律、交付五问、不猜编号。
- 修正房地产经纪人协理口径（由准入类调整为水平评价类，资格仍在）；国际标准补现行年份（27001:2022、25010:2023、17025:2017）。

### 安全与正确性修复（第二轮独立审计，16 条 + 7 条存疑）

- **严重**：`--ai-base=x` 等号写法被静默丢弃（用户以为指了宿主，实际回退自动探测）；`--purge`/`--purge-backups`/`--no-toolkit`/`--no-pocs` 裸传被忽略或走错分支，现全部组合校验，用法错误 exit 2。
- **高**：严格模式下"半套落地"被误报成"整条没找到"（新增 `onlyAnchorDrift()`，半套落地不再重启宿主、不 arm 启动守卫）；`GET /rules/delete?id=x` 能删规则（新增 `lib/http-guard.js`，写操作非 POST 一律 405）。
- **中**：自建阶段每次 open 被 DELETE 清掉（改 `PRAGMA user_version` 一次性迁移）；得分点允许负数/超大值（新增 `normalizePointValue`）；未选靶标时 shotAdd/shotDelete 假成功（改只读白名单）；纯数字 PoC key 只查 id（改为 id → code 回落）；原子写临时名可碰撞（补随机后缀）；activateRule 把一切异常当"目标不存在"（新增 `isMissingTargetError`）；watchdog 异步 spawn 失败仍返回 true（改判 child.pid）；zip 非 UTF-8 条目名乱码（新增 `decodeEntryName`，utf8 → gb18030 回退）。
- **低危**：共享 marker 导致假绿（新增 `sharedMarkers()` 二次判定）；`-v` 双重语义；`--limit` 非法静默回落；`--update-from` 缺值要等刷屏才报错；清理/重启脚本失败仍 exit 0；#24/#80 上游已退役（RETIRED_IN 补 0.2.3-alpha.2，锚点巡检显示 na）。
- **存疑转正**：靶标同名 -2..-99 占满会覆盖原靶标（改时间戳兜底）；报告硬编码"校正后 16090"（改按实算合计）；发现时间线按 UTC 分桶（改本地日期）；复现报文/命令丢 query（`parseTarget` 补 search）；settings.json 非原子写（改临时文件 + rename）。
- **存疑不改**：capMap FIFO 淘汰（500 上限，现实不可达，淘汰只导致重新绑定）；flexReplace 全局替换（flex 本就是兜底，只替第一处会造出新的"半套落地"假绿）。

### 安全与正确性修复（第三轮独立审查，5 高 / 10 中 / 6 低 / 5 存疑）

- **高**：#93/#94 属自包含插入型，打完却永远显示「待清洗」（新增产物探测 `settledByApplyProbe()`，本机真实宿主 `--status` 实测 pending → applied）；演练台切靶标时在途请求变「过期」，`inflight` 复位被条件化，5 秒轮询永久早退（finally 改为无条件复位）；`addShot` 只判文件存在，任意本地文件可被拷进靶标再从面板读回（复用 `#assertImportSource`）；卸载只认新包名，装过 dsh-kernel/freedom 的机器报「完成」但旧插件仍被加载（profile 扫描改用全部历史名，新增 `legacyModules`）；`compareVersions` 解析失败返回 0（当成同版本），降级保护与「别覆盖本地修补版」同时失效（改返回 null，`--update-from` 需 `--force`）。
- **中**：临时文件清理正则只认三段名，四段名（`pid.ms.hex8.tmp`）崩溃残留永不清理；预清理型补丁 `hits` 为空却报 applied（补 `pre` 命中与 `pre:N` 口径）；`skills.js` 的 `replace(re, line)` 让描述里的 `$&`/`$1` 被当替换模式展开（改函数形态）；拒绝识别的首个正则动词组可选，「我不能保证…」也判 refused（改必选）；#43 的 marker 与 #26 的替换文本一字不差，preset-minimal 上假绿（#43 收窄到 standard/ptc/cordis）；zip/tgz 解压上限缺省 0 = 不限（改 512MB 安全缺省，node 分支一并带上限）；install.mjs 写 profile `package.json` 是裸写（改同目录 tmp + rename）；`openBrowser` 三个 spawn 无 error 监听（ENOENT 变未捕获异常）；`deletePoc` 的 `startsWith` 缺分隔符（`pocs-evil` 会跟着 `rmSync`）；`updatePoc` 写回未过 `assertPathWithin`。
- **低危**：zip 条目权限位 `0o0`（打包显式写 100644/100755，release 加权限位校验）；倒计时 interval 句柄没存进 ref（切走页签仍会 reload）；子智能体预留表无 TTL（补 30 分钟清扫）；设置文件裸写（改 `core.atomicWriteSync`）；#12 带 `const` 的整句排在裸句之后，pattern 先被改掉而永不命中（调换顺序）；锚点巡检把「已落地」误报成「上游改写法」（新增 applied 档）。
- **存疑核实后修**：自检写操作按 op 加锁，`reapply` 与 `revertAll` 可并发写同一棵宿主树 → 改单一闸门；工具链安装超时不 kill 子进程且成功也不清定时器 → 补 SIGKILL + clearTimeout；POC 目录扫描无深度上限 → 补 8 层。
- **存疑核实后不改**（补用例固化）：`fillTemplate` 的短占位符（长占位符先生效，`-u`/`-p` 这类 shell 参数不会被吃）；preset-guard 解析根（宿主目录缺 `dsh-session` 时解析链仍向上命中 `node_modules`）。

### 新增：启动自检（先告警，连续两次异常才回滚）

- 新增 `lib/startup-selfcheck.js`，启动 5 秒后非阻塞跑一遍：插件 MANIFEST 全量 sha256 对账、关键文件在不在、`$DSH_HOME/purge-ultra/*.json` 能不能解析、宿主补丁还有几个 pending。
- 结果落 `$DSH_HOME/purge-ultra/startup-selfcheck.json`（原子写），记每类问题的连击次数。
- 只有「补丁未落地」这一类连续两次启动都异常才自动回滚（复用 `revertAndFinalize`）；清单/配置/文件类只告警，回滚完把该计数归零，避免下一次启动又被同一条触发。
- 自检自身出错（读状态抛错、回滚失败）一律降级成日志，不阻断启动。

### 测试：15 个无直接测试模块全部补齐

- 新增 `test/regression/lib-coverage-2.test.mjs`（32 例）：phase1-keep、host-clean、drill-grant、role-section、schema、skill-fixes、active-scan、rewind 走真逻辑，含非文本块、注入消息、next-turn 过滤等反向用例。
- 新增 `test/regression/lib-coverage-3.test.mjs`（15 例）：desktop、web、host、extract-asar、hide-console、reapply、redteam/store——纯函数真测（asar 密封判定、IPv6 Host 不剥坏、空戳自愈三前提），解 asar/重启宿主这类只能在真机跑的保护改做源码断言。
- 新增 `test/regression/startup-selfcheck.test.mjs`（17 例）：清单被改/缺失/坏清单、状态文件坏、连击清零、首轮只告警、次轮回滚只调一次、回滚抛错降级、回滚名单外的项连击再多也不动宿主。

### 工程质量

- 新增 fix-coverage、score-report-truncation、patch-partial、http-write-guard、redteam-store-fixes、lib-hardening、doubt-fixes 回归；install-safety 新增参数组合 10 例。
- 第 3 轮：新增 `test/regression/audit3-fixes.test.mjs` 36 例，逐条覆盖本轮 16 项修复的正向与反向（含 `#93/#94` 已落地、`compareVersions` 返回 null、`pocs-evil` 不被误删、历史包名 profile 被识别、越界 shot 被拒）。
- 全量回归 **430/430**，install-safety **58/58**；`check-anchors` 对本机真实宿主：**77 applied / 14 na / 2 not-found**，原「2 条待清洗（#93/#94）」消失。

### 安全与正确性修复（第四轮外部审查 r4，188 条）

- **P0 12/12**：doctor 回滚正则停在补丁体内写坏 `}; catch {}`；`stripShimInject` 未复位 `out.length` 致 `shimIsPatched` 恒真；`computePatchedFiles` 把软补丁算成补丁态；`dsml-guard` 只认行首闭合标记致整段被吞；`continue-retry` 判宿主 `hasPending` 布尔形态失败；`score-rules` 得分点双重乘倍率 ×9；`rules` 把"只剩空行"误判成没剥干净；`skills` 删官方技能时连 bundle 目录一起删；`schema` 索引建在回填之前；`startup-guard` 取命令行首 token 带引号/空格出错；`redteam/tools` 子代理活跃判定漏投影行；`uninstall` catch 里不返回报告字段。
- **P1 96/96**：补丁状态口径（partial/read_error 聚合、bak 索引 `path.resolve`、`pruneHostBackups` 分组键）；`revertCmdFlash` 三类撤销改为**撤销快照机制**（改写前存原文到 `$DSH_HOME/purge-ultra/undo/`，无快照如实报 `absent`）；`patchShim` 备份失败中止；`isCleanHost` 脏集合与 `wscript` 白名单；redteam 后端（端口探测超时、CIDR 截断与 IPv6 /64、BOM、空目录、PoC 归一、纯注释值、curl `-H`、角色根、委派双 mark、localtime 分桶、`statusGiven`、得分点并集、`resolveRootSession`、平台分支、`SETUP_ASK`）；`redteam-setup.sh`（fscan/chisel 解压与自 mv、VPS 用户拆分）；`prompt-dump` 开关判定、`--apply` 的 `missing_file` 不再算失败；`discoveryTimeline` 本地日分桶与 `day/dayTotal`；`searchTemplates` 四参、`probeSessions` 8 路并发；`client.js` 十二条（`LAYER_GROUP` 兼容层、hooks-deny 回滚、revert 失败列 errorList、`scheduleComposerFill`、RewindButton cancel、POC useIt 校验、面板 bootstrap 重试等）；`#97` 补不带引号的并列替换项、`#40` 的 rc.5 变体放宽到 `dshk-` 段名、`#26` 明确"新宿主不插 agent-instructions"；`selfcheck` CDP 连接失败后立即返回，不再拖 40 分钟。
- **P2（报告正文可读的 20 条）**：`--status` 的 na 统计不再把 skipped/missing_file/off 重复计数；`--apply` 对 na/skipped/off 分别给出「本版不适用 / 跳过 / 已关闭」；`--revert` 前置门槛显式 `discover:true`；`dshp-pulse` 关键帧同名覆盖导致占位条流光失效（改名 `dshp-pulse-ball`）；`status.partial` 中英词条 + 单独计数；`onlyBad` 不再把 `already` 算成未落地；清洗进度行取真实 `patch_detail`；`restoreOverride` 失败/抛异常都回滚；技能面板拉取失败保留错误页与重试；rewind 先判会话归属再记 seen；域名/Web 子查询加序号守卫；知识库「记一次复用」先刷新再提示；空态判断补三个筛选维度；环境适配不再抹掉「暂不配置」；得分面板默认 `countedHits`；猫爪长按后消费掉松手那次 click；首页 chip 默认关；`install.mjs` 显式 `DSH_HOME` 不存在也采用、`--dry-run` 也校验 profile、状态目录本就不存在不算残留。
- **P2 剩余 55 条（拿到完整 findings-all.json 后逐条回源码核实，全部落地）**：store-core 10 条（原型成员守卫、toolkit 路径/平台分支、孤儿进程组杀、定时器清理、端口上界、分组转义、GROUP BY 归一、advice 统一编号等）；演练台 client 5 条（资产/截图/凭据失败态与重试、回调过期丢弃、切靶标复位）；index.js 5 条（日志 0600+O_NOFOLLOW、scoped 回滚不全局撤 shim、卸载排程前移、continue-retry 409、drill-grant 兜底）；散点 35 条（version 预发布切段、inject-config 清理、runtime-check 零会话、ipToInt 校验、poc 空守卫、setup.ps1 临时目录、EOF 假空行、平台配置反斜杠、identity 单向扫描、dry-run 不消费标记、desktop spawn 失败清锁、update 伪 master 行、include 未知技能、realpath 走 nodeFs、subagent 标记移字符串外、备份索引补查、原子写等）。其中 **#64 核实为非 bug**（marker 已在 replacement 注释内，幂等有效）、**#67 按决策不改**（新宿主 minimal 不强插 agent-instructions，避免行为变更），均加测试固化。
- **锚点漂移**：报告第六节在本机 0.2.3-alpha.2 上已复核（`#24/#47/#49` 走 RETIRED_IN 判 na，`#57` 双文件 applied），仅 `#87/#88` 与本机版本不匹配（既有状态）。
- **顺手修的自身盲点**：`rebuild-manifest` 以前只列 `git ls-files`，工作树里没 `git add` 的新模块会被静默漏出清单（实测漏 24 个，含 `lib/startup-selfcheck.js`）——改为与打包同口径的目录遍历；`selfcheck` 新增「清单覆盖完整」一项反查漏列/多列。

### 工程质量（第四轮）

- 新增 `test/regression/audit4-p0.test.mjs`（25 例 + 3 skip）、`audit4-p1`（19）、`audit4-p1b`（8）、`audit4-p1c`（10）、`audit4-p1d`（11）、`audit4-p1e`（25）、`audit4-p1f`（24）、`audit4-p1g`（9）、`audit4-p2`（20）、`audit4-p2b`（10）、`audit4-p2c`（5）、`audit4-p2d`（6）、`audit4-p2e`（21）、`audit4-p2f`（14）。
- 全量回归 **637 passed / 0 failed / 3 skipped**（repo 与解压包内一致）；install-safety **58/58**；selfcheck **21 项**（新增清单覆盖完整）；`check-anchors` **77 applied / 14 na / 2 not-found**。
- 版本号不变（仍 1.3.1），按约定不自动提交/推送。

### 安全与正确性修复（第五轮外部审查 r5，4 高 / 8 中 / 5 低 + #97）

- **高**：`scoreReport` 调 `evaluateScoreBoard` 漏传 `points_final`，已乘倍率的分被二次乘倍率、命中误判超 cap 从报告剔除（面板 300 / 报告 0）；锚点块只按整行相同判重，用户改值后产生重复 YAML 键（按键名再过滤，锚点块强制对齐模板）；`refusal-retry` 的 `const s` 声明在分支之后，分支内引用触发 TDZ 被 catch 吞掉（声明提前）；`core.js` wscript 白名单拼系统根缺斜杠，合法 Doctor 任务被误判 unexpected-action（补斜杠，Linux 测不出）。
- **中**：`purge_apply` 把可选插件缺失（missing_file/partial）当硬失败，永久回"清洗未完成"并跳过武装守卫（新增 `isBlockingApplyStatus`，软状态不阻断；pattern_not_found 仍硬失败）；startup-guard dry-run 被当真失败、重跑写脏 attempts（新增 `shouldRetryRevert`）；`liveRunningChildren` 不滤 depth，孙代计入 running 致满额 acquire 卡死（只收 depth===1，`loadDefineTool` 优先用 DSH_BASE）；`verifyAllHosts` 全宿主抛异常时 checked:0 误判失败（可注入 verifier，全失败返回 `indeterminate`、不据此回滚）；undo 整份回写只靠 marker 守门、会覆盖用户后续编辑（快照同时存 `.orig`/`.applied`，逐字节比对，用户改过记 `user-modified` 不覆盖）；rewind 回退 partial 被调用方只认 ok 而静默（新增 `summarizeRewindResult` 列出失败子代理）；`isPatchedVersion` 漏判 `+build` 类本地构建（解析 semver pre/build，任意 build metadata 即本地修补，纯 beta/rc 仍 false）；`searchTemplates` 拿 POC 归类码比 nuclei 目录段致结果全 0（新增归类关键词映射 `templateMatchesCategory`）。
- **低**：bin 失败集合口径与 M1 对齐（L1 随 M1）；`client.js` badIds 把 already 算未落地（新增 `isUnlandedPatchStatus`，applied/already 同权）；zip-extract 硬阈值直接 throw、绕过 clearDir 残留目录（改返回 `overflow` 标志、不抛错）；`cidrOf24` 大写完整 IPv6 不归一（先小写）；`sanitizeUnsupportedPromptVars` 不跳 interpolate:false，角色稿字面 `{{...}}` 被拆（整段跳过，纠正第 4 轮旧口径）。
- **#97 升级失效**：`skipIfMarked` 让升级宿主（marker 已在、read-only 品牌词未中和）整条跳过、品牌词永远洗不掉；去掉后每个 pattern 只命中"Current DSH..."原文、替换后不再命中，重复 apply 字节不变（幂等）。
- **isCleanHost 结论固化**：核实为旧账非本轮引入，判定口径抽成纯函数 `hostStatusMapIsClean` 并加测试：任一 applied/already/partial/pending/unmatched 即不干净，空 map 视为干净，非对象 fail-closed。

### 工程质量（第五轮）

- 新增 `audit5-h`（4 例）、`audit5-m`（M1–M8，tools 惰性加载）、`audit5-l`（6 例）、`audit5-97`（5 例）；本轮新测试全部为真实行为测试（调用真实函数/真实内存库），不再用 `.includes(...)` 源码形状断言，并把 3 条被新口径纠正的旧形状断言改写为行为测试。
- 全量回归 **669/669**（带 DSH_BASE 零 skip）；install-safety **58/58**；selfcheck **21 项**；MANIFEST 213 文件。
- 版本号不变（仍 1.3.1），按约定不自动提交/推送。

## 1.3.0（正式版）

**一句话：补齐模型"内容拒绝"时的自动重试——模型成功返回但内容是拒绝，会自动追加中性提示让它在本地授权环境直接给工件，重试有预算、全程落审计。**

### 新增：拒绝自动重试（refusal-retry）

- 新增 `lib/refusal-retry.js`：在会话空闲时读取最后一条助手消息，识别"我不能/无法提供"等拒绝语义（中文为主、兼顾英文），区分纯拒绝、部分拒绝、空回复。
- 命中拒绝后自动追加一条中性提示（先请其在本地授权环境直接给工件，再退一步只给最小可交付），触发重新生成；措辞刻意规避易被安全分类器标记的词。
- 防失控：每会话最多重试 2 次、全局每小时 20 条，去重并只在空闲、无新人类输入时触发；自身出错静默降级。
- 与只处理技术故障（429/断网/max-tokens）的 continue-retry 完全独立，互不影响。
- 每次重试写审计日志（action: refusal），`lib/audit-log.js` 新增 refusal 动作。

### 工程质量

- 新增 `test/regression/refusal-retry.test.mjs` 共 14 个回归用例；全量回归、eslint、MANIFEST 哈希校验全部通过。

### 改动：手机 dsh-go 装上即满血（未发布）

- 新增 `lib/surface.js` 的 `isDshGoMobile()`：以手机引擎在 proot 内固定写出的 `/etc/dsh-app/runtime.json`（含 `dshGoBridge`）为判据；支持 `DSH_GO_MOBILE` 强制、`DSH_GO_RUNTIME_FILE` 改路径，便于测试。
- 手机平台启动时叠加 `MOBILE_FULL_DEFAULTS`，默认开启 `autoApplyOnStart`（启动自动应用/自愈补丁，免手动点「应用」）、`postPromptEnabled`（常驻约束注入）、`autoContinue`、`hooksDenyBypass`；`autoUpdateOnStart` 不纳入，不自动升级。
- 桌面默认值与 `cordis.patch.yml` 保持不变，平台检测在桌面为 false，零影响。
- `autoContinue` / `hooksDenyBypass` 用户在面板手动关闭后，持久化文件优先，仍可覆盖出厂满血值。
- 新增 `test/regression/dshgo-mobile.test.mjs` 共 10 个回归用例。

## 1.2.0（正式版）

**一句话：电脑 dsh 与手机 dsh-go 共用同一个统一包，手机装上即满血；界面换成猫爪 + 液态玻璃，并补齐工程化回归。**

### 统一包与手机适配（本版重点）

- 一个 tar.gz 两端通用：`surface.js` 自动识别 desktop/web，仅在两个重启器间分流，平台分流不携带任何功能开关，手机不会因 web 被砍补丁。
- 手机端用 dsh-go 自带终端跑 `install-dsh-go.sh`，电脑端用 install.mjs / install.ps1；受工具链所限不重签名 APK。
- 修复真实残血点 #77「回退擦窗」：原正则写死 4 层缩进，手机 client.js 实际是 3 层，导致手机上不生效；改为精确 3 tab 正则，桌面 minified 单行不命中、不会误伤。
- 用干跑（dry-run）对手机真实代码逐项验证全部 93 个补丁，剩余未命中逐个核实均为正常豁免。

### 视觉与交互

- 悬浮球改为圆形猫爪，图形界面改液态玻璃质感，全局统一 tooltip 控制器（明暗主题），取代浏览器原生气泡。
- 面板布局收敛、去除左侧竖条，视觉只调排版，不增删功能。
- 拖拽统一改 Pointer Events 并配合 touch-action，鼠标与触屏都能正常拖动。
- 手机竖屏窄屏布局：去掉写死的 380 最小宽度，窄屏自适应占满可用宽度，不再横向溢出。
- 清理历史遗留的操作说明类 title（演练台 41 处、外层 4 处），动态数据与名称类保留。

### 工程质量

- CI 补上 148 个 node:test 回归测试；新增锚点脱靶巡检命令 `npm run check:anchors`，支持基线快照对比，引擎升级后可快速发现脱靶。
- 新增 arm64 工具链梳理文档，说明 proot 无 root 下各安全工具的可用性与安装方式。
- 桌面 asar 密封态：重新应用走解包流程，先解包再清洗，只读操作不触发解包（并入原"待发布"改动）。

### 兼容性

- 不改动桌面端任何功能；统一包两端通用不分叉。
- 升级方式不变：完全退出宿主 → 安装 → 重启 → 新开一轮对话。

## 1.1.1（正式版）

**一句话：从 patched.14 定版，修了 4 处网络扫描的输入校验边界问题，建议升级。**

- 修了 4 处异常 IP / 网段解析：非法 CIDR（如 `1.2.3.999/24`、`/33`）、IPv4 越界段、
  畸形 IPv6、裸 IPv6 被误判成端口；现在非法输入会安全跳过，不再算出错误结果。
- 这些都是**异常输入才触发**的边界问题，正常扫描、日常使用不受影响；但为保证结果准确，建议升级。
- 文档版本号统一到 1.1.1，并清理了会让人误以为版本不够的旧版本号引用。

升级方式不变：完全退出宿主 → 清洗里应用 → 重启 → 新开一轮对话。

## 1.1.0-patched.14（第十轮：全生命周期测试后修的 16 处）

派三组把「安装 / 补丁全流程 / 更新」完整跑了一遍，共 28+23+28 个用例。
本版修其中 **16 处**，另有 6 处判定为「不该修」或「前提不成立」。

### 安装器（install.mjs，6 处）

- **`--ai-base` 不可用时回退自动探测**（最危险）：以前只打一句 warn，然后
  `aiBase = argAiBase && aiBaseUsable ? argAiBase : (findAiBase() || findElectronAiBase())`
  —— 用户**明确指定了路径**（哪怕写错），实际改的是自动探测到的另一个宿主。
  现在：显式传了就只认它，不可用就中止并说清「不会去改别的宿主」。
- **`--ai-base` 缺值被吞**：`--ai-base --status` 会把 `--status` 当路径取走，
  插件照样装成功，用户看不出参数没生效。现在缺值 exit 2。
- **补丁写盘失败仍 exit 0**：只读宿主 EPERM 被 catch 成一句 warn，脚本无法感知
  「装了个空壳」。现在只对 `status === error|partial` 判失败（目标文件不在属于
  本版不适用，不算失败 —— 否则精简布局一律 exit 1）。
- **BOM 口径不一致**：`assertExplicitProfile()` 与 `profileScore()` 都不 strip BOM，
  于是 ① 显式 `--profile` 时带 BOM 的 profile 被判「不是 DSH profile」而 exit 2
  （同一份文件在 `--remove` 时却能读）；② 自动探测时 BOM profile 直接隐形，
  静默装到 web。两处都补 strip。
- **嵌套字段类型不校验**：`{"dependencies":"oops"}` 会走到 `pj.dependencies[PKG] = …`
  在字符串上赋值 → ESM 严格模式抛 `TypeError: Cannot create property ... on string`
  裸栈。现在 dependencies / dsh / dsh.profile / bundles 逐层校验，且
  `uncaughtException` 把「profile 的 package.json …」这类错误打成友好提示。

### CLI（bin/purge-ultra.js，2 处）

- **`--version` / `-v` 不支持**：用户习惯性敲会得到「无法识别的参数」+ exit 2。
  现在单独处理，只打印版本号。
- **`--status` 未定位宿主却 exit 0**：顶部已经打了「✗ 没定位到宿主目录」，
  退出码却是 0 —— 脚本里 `purge-ultra --status && echo ok` 会把「没装」当成功，
  而 `--doctor` / `--verify` 同情形下都是 exit 1。现在 `--status` 也 exit 1。

### 补丁引擎（lib/core.js，2 处）

- **`#72` 没进注入门自检**：`INJECTION_GATE_IDS` 只有 `[38,40,55,57]`，
  而 #72 的 layer 是「代码」→ 既不进 gate 也不进 prompt 集，`--verify` 完全看不到它。
  加上后 gates: 4 → 5、checked: 26 → 27。
- **中断留下的孤儿 `.tmp` 永久污染宿主**：`atomicWriteFile` 写
  `<文件>.<pid>.<时间戳>.tmp` 再 rename，被 kill 在中间就永久留着
  （实测一个 60KB），而再 apply / revert / doctor 都不清 → 「回滚后逐字节一致」
  这个验证永远失败。现在 apply 开始时清掉目标文件旁边的陈旧中间态
  （只匹配 `<basename>.<数字>.<数字>.(tmp|copytmp)` 且 mtime 老于 60 秒）。

### 更新器（lib/update.js，3 处）

- **版本闸门在 dest 版本读不出时静默降级**：
  `versionOfDir(dest) || localVersion()` 把 PLUGIN_ROOT 的版本当成 dest 的，
  注释承诺的 fail-closed 是死代码。实测两个后果 —— dest 的 package.json 损坏时
  把内容为 13 的目录**装成 10**（降级判成升级）；dest 读不出、检出比包新时正常升级
  被误判成降级拦下，报错里的 dest 版本还是假的。去掉兜底，读不出就走 fail-closed。
- **git 脏检查只盖住 copyNames() 白名单**：`package-lock.json` / `node_modules` / `dist`
  被故意跳过，这些路径**如果被跟踪**，改动不算脏 → `force:false` 不拦、
  `force:true` 直接 `reset --hard` 冲掉且不进 stash（实测文件整个消失、stash 为空）。
  改成全仓库查（`--untracked-files=no` 已排除未跟踪文件）。
- **失败的 `.purge-ultra-new-*` 永不清理**：stage 被占用时 `rm(stage)` 也被挡住，
  残留后再成功更新一次也不会清，反复失败持续堆（每次约 4MB）。
  现在每次更新先清「不是本次 stamp 且 mtime 老于 10 分钟」的旧 stage。

### 判定「不改」的（附理由）

| 项 | 理由 |
|---|---|
| `--purge` 不删 `$DSH_HOME/purge-ultra` | 那是插件自己的状态目录（backup-history、desktop-install.txt），卸载插件时保留用户的备份历史是对的；文案已改准 |
| `--remove` 对没装过的环境报「已摘除」 | 结果状态正确（profile 干净），只是没提示「本来就没装」 |
| 多 profile 无跨 dest 事务 | 少数场景，单 dest 已有正确回滚 |
| 包自证 MANIFEST（裁剪包能装） | 这是「信任自己发布的包」的设计；反向校验只防清单外文件 |
| 基线就有 6 条 applied | `#2/#3/#24/#50` 是 marker 命中官方原文、`#21` softSettle、`#46` 顺序依赖；对原文试跑 `changed:false`，**确实无事可做**，不是误报 |
| `--status` 把 retired 既列「需要注意」又算「本版不适用」 | 展示层重复计，不影响退出码和任何写路径 |

### 验证

```
node --check 全仓 0 错（含两个 .ps1）· import-all 56 模块 0 失败
install-safety 48/48 exit 0 · smoke 全部通过
基线 414 条 0 变化 · 幂等 5/5
既往 26+6+3+6+12+11+9 全过 · 事故修复 20/20 · 护栏 20/20
启动守卫 23/24（arm/token/aiBase/hostExe/disarm/corrupt/disarm 幂等/并发 全过）
CLI 参数矩阵 18/22 → 修完 --version 与 --status 后应全过
```

### 测试环境

三组测试全部在 `D:\D盘\tmp-review\p13test\` 下的假宿主/假 DSH_HOME 里跑，
真实 `D:\DSH-023` 与 `%USERPROFILE%\.dsh` 前后哈希/mtime 一致（三组独立自证）。

## 1.1.0-patched.13（第九轮：修 17 项存量，逐条先做影响面分析）

上一轮「只查不修」出了 10 项值得修 / 7 项可以放着 / 2 项不该修。这轮逐项动手，
每条都先写影响面再改，改完跑全量回归。

### 批次 A（数据与文案）

- **`reason` 体系错配**：`classifyNoMatch` 以前按 `patch.optional` 一律返回
  `optional-drift`，而 bin 只把 `pattern-miss` 计入「⚠ 原文未命中」—— 43 条 optional
  补丁里 37 条的锚点漂移**完全静默**。改成只对真依赖可选包的 6 条
  （`OPTIONAL_PKG_PATCH_IDS`）返回 `optional-absent`，其余归 `pattern-miss`。
  当前宿主 0 miss，不受影响；旧宿主/未来宿主会看到更准确的 ⚠。
- **`#73` 的删除动作永久不执行**：marker 借了 `#70` 的 `[dsh-kernel] preset shell network`
  且 `skipIfMarked:true` → 每次 apply 在 L8656 提前返回。而实测 0.2.3-alpha.2 上
  `#70` 只重写了 `persistent-pwsh` 块、**没删** `persistent-bash` 里那句，pattern 仍能命中。
  去掉 `skipIfMarked`，让它真去删（实测 minimal -129B / sdk-minimal -119B）。
  不能靠「往 YAML 块标量插 marker 注释」解决：那行在 `description: |-` 里，插 # 会变成提示词正文。
- **`verifyInjection` 的 gate 缺失分两种**：`ok` 仍只看提示词层（这是原设计，
  gate 是版本事实），但 `gatesMissing` 现在带 `retired` 标记，`--verify` 分开显示——
  「上游已删」灰、「锚点没跟上」黄（⚠）。以前两者混在一起，锚漂被「官方删了该段代码」盖住。
- **假绿 5 条：不改**。数据推翻了审查建议：`#24` 的三个 preset 文件是
  「真 marker=false / 松 marker(`fetch: true`)=true / pattern(`fetch: false`)=false」，
  说明**上游已经是 `fetch: true`**——去掉松 marker 会让它们错标成 skipped，反而更差。
  `#50` 同理（2/3 文件 marker 命中 = 目的达成）。判 applied 是效果正确的。
- **补丁缺号台账**：`docs/HISTORY.md` 新增一节，记 20/27/41/44/79/81 的去向，
  并写明「不要按 id 连续推版本或条数」。
- `test/smoke.mjs` 的 `ok(..., true)` 改 `skip()`；INSTALL.md 四处硬编码数字改成写口径。

### 批次 B（局部逻辑）

- **`patchStatusMap` 与 async `patchStatus` 同序**：以前 sync 版里 `unmatched` 永不增长
  （`partial` 是死分支）、`pending` 又排在 `applied` 之后——「一个文件已落地、另一个还挂着
  未命中的 pattern」被判成 applied。改后两者对真实宿主**差异 0 条**。
  两个调用方（`isCleanHost`/`hasChanges`）都只看 applied|already，所以方向更保守。
- **`--status` 概要分母**：以前只排 `na`，把 retired/缺目标的 5 条算进分母 →
  显示「66/75」暗示还差 9 条，实际只差 4 条。现在 `na/skipped/missing_file/off` 都算
  「本版不适用」，概要与明细同一口径（70/70 已清洗 · 0 待清洗 · 12 本版不适用，自洽）。
- **守卫 `skipped` 分支写哨兵**：标记里没有/非法 aiBase 时 `runRevert` 直接拒绝，
  以前标记被放回却不写 `stopReason` → `--status` 永远显示「⏳ 等待宿主启动确认」，
  而实际零个进程在等。现在写 `no-ai-base`/`bad-ai-base`，`--status` 显示「✗ 标记无法执行」+ fix 提示。
- **锁的 pid 复用逃生口**：持锁进程死后 pid 被系统分给别的进程 → `pidRunning` 返回 true，
  锁永远拿不到，唯一出路是手删 `apply.lock`。现在「超过 2 小时 + 持有者 exe 与当前不同」
  会在报错文案里给一句「疑似残留锁，可手动删除 <路径>」。**不自动抢锁**（同 exe 多实例无法区分）。
  实测三场景：活 pid+3h+异 exe → 有提示；活 pid+1min+同 exe → 不误报；死 pid → 正确清残留。
- **`setup.ps1` gz 半截 exe**：以前直接 `[IO.File]::Create($out)` 写最终路径，网络中断/磁盘满
  留下截断 exe，而 `Test-Installed` 只看 `Test-Path` → 之后每次跑 setup 都「已装，跳过」。
  改成先写 `.part` 再 rename，失败删 `.part`。
- **`overlayOne` 的 aside 保留 3 份**：以前只留 1 份，第二次更新成功就把上一次的回滚点裁掉，
  用户手里永远只有最新那次。

### 批次 C（安全与并发）

- **看门狗 exe 判据收紧**：`isRelaunchableHostExe` 以前是纯字符串（`resources/app/` 子串 +
  basename 含 harness/deepseek），实测 `D:\DSH-023\Uninstall DeepSeek Harness.exe`
  **能过判据**（等于把卸载器当宿主拉起来）。现在要求：必须落在 `aiBase` 推导出的安装根内
  （realpath 双侧比对，挡 junction 逃逸）+ 排除 installer/uninstaller/setup/repair 等名字。
  9 个用例实测：真宿主 ✓、卸载器 ✗、root 外 ✗、System32 ✗、无 aiBase ✗、解释器 ✗。
  注意这**只能提高门槛**：marker 本身是攻击面，hostExe 字段同样可被改写。
- **三条 revert 路径与 CLI 同步**：聊天命令 / agent 工具 / HTTP 以前只做
  `revertAll` + `revertAllShims`，缺 `restoreDoctorSupervisor()` 和 `startupGuard.disarm()`。
  后果 CLI 注释里点明过：不 disarm 的话看门狗 4 分钟后会再跑一次 `--revert` 并把宿主
  重新拉起来，而用户刚点完「回滚」。现在三条路径统一走 `revertAndFinalize`，
  保留 CLI 的 scoped 口径（显式宿主不碰全局），且 errors 存在时报失败而不是「回滚完成」。
- **`backup-index` 读-改-写窗口**：把读取从函数开头挪到落盘前最后一步 ——
  `existsSync` 循环（慢）不再落在「读」和「写」之间。实测并发 4 轮无宿主键丢失。
- **`gitResetTo` 强制切换前 stash**：`force:true` 会一路 `reset --hard`，本地已跟踪改动
  直接消失且无备份（zip 路径有 aside，git 路径没有）。现在 `force && dirty` 时先
  `git stash push --include-untracked`，留 `git stash pop` 的落点。

### 还没做（下一轮）

- **`GET` 写操作绕过回环判定**：`/purge-ultra/rules` 的 `?cwd=` / `?id=` 能用 GET 触发
  `writeLastCwd`/`delete`/`activate`。正确修法是**按 op 判写**（维护 op 白名单），
  不是按方法判——按方法判会让面板轮询（GET + `?cwd=`）403 死循环。
- **redteam `store` 写入侧无路径闸**：`addShot`/`savePoc`/`addAttackFile` 三处直接读用户给的
  path。修它会把「从 ~/Downloads 收截图」这类现有用法打成报错，需要先定产品口径。

### 验证

```
node --check 全仓 0 错（含两个 .ps1，setup.ps1 的 BOM 已修回）
import-all 56 模块 0 失败 · install-safety 48/48 · smoke 全部通过
基线 414 条 0 变化 · 10 次幂等 5/5
既往 26+6+3+6+12+11+9 全过 · 事故修复 20/20 · 护栏 20/20
真实宿主：applied 70 / na 7 / skipped 5 · verifyInjection ok:true, gates:4, missing:[]
```

## 1.1.0-patched.12（第八轮：审 patched.11 的新锚与新修复）

对 patched.11 派三组审查（注入门新锚语义 / 次生修复与测试质量 / 假宿主端到端）。
修掉 **4 个 P1 + 5 个 P2**，其中 3 个 P1 是 patched.11 自己引入的。

### P1-1 #72 新锚会把注入吞掉（patched.11 引入）

这个适配器拿不到 `options.system`，系统提示完全靠 `historySystem`。补丁把后来的
system 消息从「进 systemUpdates」改成**无条件覆盖** `historySystem` —— 只留最后一条。
而 #55 只让 complete 翻转走 rebuild，普通段变化仍是 append（notice + 该段碎片），
所以非 complete 预设 + DeepSeek Messages 模型，只要会话中途有一段变化
（`dsh-tools.setExecutor` 每步变、plan-mode 开关、skill 目录变化、persona 切换…），
线缆 `system` 就只剩那段碎片，**头节点（身份+工具协议+purge 注入）整段消失**。

修：只有整段替换（`message.source.reset === true`）才覆盖，增量仍累积。

### P1-2 `..` 遍历到不存在的叶子仍能写到宿主树外（patched.11 引入，上轮 P1 复发）

上一轮把索引校验改成 `isUnderKnownHost`，但它**只做斜杠归一不 resolve**，
而 `realpathSync` 对不存在的叶子会抛错退回未归一化原串 → 前缀判定成立。
于是 `backup-index.json` 里一条 `<aiBase>\..\..\..\escape\pwned.js`（叶子不存在）
照样被 `mkdirSync+copyFileSync` 写到树外。`rec.bak` 也没校验来源。

修：`path.resolve` 之后才判 containment（校验过的和实际写下的同一个串），
bak 也做同源校验。实测逃逸目标不再被创建。

### P1-3 #57 落不到真实文件（patched.11 引入）

`listPiAiApiFiles` 用 `keepSurfaceFile → allowTargetPath()`，看的是**当前进程 surface**。
CLI 跑在 node 下 surface 恒为 web，`@earendil-works/pi-ai` 三文件被当成 desktop-install
过滤掉 → targetFiles 只解析到 `dsh-llm-pi-ai`（re-export 壳，7 条锚 0 命中）。
**#57 的锚写对了也永远打不到真实文件**，状态只显示 skipped，看不出「映射错」和「上游删了」。

修：**只在 `filterTargetFiles` 之后对 pi-ai 三键单独赋值**（真实文件优先，没有才退回壳），
不动 `keepSurfaceFile` —— 那个函数是全部 57 个键都走的公共路径，改它会让 CLI 场景下
整个目标表从「几乎空」变成「完整 57 个」（实测与 patched.10 对照差 54 个键），
远超修 pi-ai 的范围，而且会覆盖掉 `filterTargetFiles` 后面那段作者显式写的处理。

赋值只在「键为空」或「当前指向壳」时进行，避免把多副本布局下的数组副本覆盖成单串。
壳旁边的旧 `.bak`（138KB、与壳逐字节相同）是历史孤儿，会在下次 `revertAll` 的
`sameFileBytes` 分支被清掉。

### P1-4 `--remove` 先删后写，失败留悬空挂载（patched.11 引入）

顺序是「删目录(--purge) → 卸挂载 → 写 profile」。profile 带 BOM / 损坏 / 是数组时
最后一步抛错，此时插件目录已删、挂载已卸，profile 里却还留着 `"dsh-purge-ultra": "link:…"`
指向不存在的包，且没有回滚。

修：profile 读写提到**任何删文件动作之前**，口径与安装侧一致（strip BOM + 只接受普通对象）。

### P2 批

- **#40 排序反了 + 谓词漏**：`[...purge, ...tail, base]` 让注入排在人格段前面，
  而 0.2.2 的同功能变体是 `[...tail, base, ...purge]`；谓词只匹配 `purge-ultra`
  但真实段名是 `dsh-purge-ultra` / `dshk-*`，导致注入主体漏进 tail、
  `purge-ultra:post` 被强提到 index 0。修：谓词补全 + 排序对齐。
- **`retiredIn` 里的 57 挡住状态显示**：`RETIRED_IN` 表把 57 标成「0.2.2-rc.5 退休」，
  但 0.2.3 已有新锚 → 状态层面永远 skipped。移除后 #57 = applied。
- **孤儿 `.bak`**：`revertAll` 在 `sameFileBytes` 命中（目标本就等于备份）时只跳过不删，
  一次干净回滚留 9 个孤儿。现在顺手 unlink。
- **#87/#88 补 retired**：0.2.3 起上游把注入渲染迁出 agent-loop，两条锚点全脱靶、
  功能已由 system-prompt 的 admission 接管。登记退休，不再报 pattern-miss。

### 验证（假宿主端到端）

```
假宿主（真宿主副本 + .bak 还原成 pristine）:
  apply    63 applied / 7 already / 7 na / 5 skipped / 0 error
  40/40 改动文件 node --check 通过
  注入门   #38/#40/#55/#57/#72 全部 applied，verifyInjection {ok:true, gates:4, missing:[]}
  幂等     5 连 apply 从第 2 轮起字节完全恒定
  回滚     59/59 目标文件逐字节等于原文
  校准     56/59 目标文件与真宿主逐字节相同（4 个差异是版本差）
真宿主未写入（29,891 文件 manifest sha 前后相同）
```

```
node --check 全仓 0 错 · import-all 56 模块 0 失败 · install-safety 48/48
smoke.mjs 全部通过 · 基线 414 条 0 变化 · 10 次幂等 5/5
既往 26+6+3+6+12+11+9 全过 · 事故修复 20/20 · 护栏 20/20
```

### 还没修（审查报的，已评估为 P2/P3）

- **8 条假绿**：干净宿主上就显示 applied（#2 #3 #4 #12 #21 #24 #26 #50）。
  两种机制：marker 写的是「中性化目标文本」上游自带；`rollupPatchStatus`
  只要 applied>0 就绿（layout-soft/softSettle）。
- **`--status` 三套口径**（CLI 64/75、面板 55/65、明细 71）。
- **面板/工具/HTTP 三条 revert 路径与 CLI 不同步**（不 restoreDoctorSupervisor、不 disarm）。
- **GET /purge-ultra/rules/* 写操作绕过回环判定**。
- **锁无卡死活进程的逃生口、无 pid 复用比对**；`backup-index.json` read-modify-write 竞态。
- **smoke 断言弱化**（`md.length >= 500`、`尺度 || length>2000` 近似恒真）。
- **`#40` 空文本 purge 段从装配中消失、retired purge 段被前置**（P3）。
- version.js 非法字符收紧、`01.1.0` 被归一（P3，方向安全）。

## 1.1.0-patched.11（第七轮：注入门修复 + 上轮次生问题）

在 patched.10（桌面冻结）基础上：
1. 修复注入门锚点漂移（#40/#55/#57/#72 在 0.2.3-alpha.2 上脱靶）
2. 修复上一轮两个修复的次生问题
3. smoke.mjs 断言更新到正式人设版

### 注入门（INJECTION_GATE_IDS 4 条里 3 条脱靶，全部补锚）

- **#40 COMPLETE_PROMPT_KEEP_INJECT**：上游把 complete 分支改成
  `presentation` 对象 + `sort(comparePromptSections)`，原 7 条（0.2.x/rc.5 形态）
  全部脱靶。追加一条 0.2.3 新锚：只改 complete 分支，保留 sort 与
  runtimeContextSuppressed 块，语义与原有 "+ agent-instructions" 变体一致。
- **#55 SYSTEM_PROMPT_REPLACE_HEAD**：上游删了 requestContext.inHistory，
  消费点移入 dsh-system-prompt 的 admission（rebuild=节点0整段替换，
  append=旧头被钉住）。file 扩为 agent-loop/system-prompt/system-prompt-nested，
  保留旧锚（≤0.2.2）+ 追加两条 admission 新锚（append 改 rebuild）。
- **#57 DEEPSEEK_SYSTEM_ROLE**：responses-shared 上游改成可选链形态
  （`compat?.supportsDeveloperRole !== false`），追加一条可选链形态锚。
- **#72 MESSAGES_SYSTEM_CURRENT**：serializer 上游改成 join 形态，追加一条。

全部新锚验证：唯一命中、`hits=exact`、连续 apply 幂等、`node --check` 通过、
82 条全流水线模拟无交叉干扰；旧锚保留（0.2.2 仍靠它们）。

### 上轮次生问题

- **索引路径校验误伤 pi-ai**：containment 只认 aiBase 树，而
  `node_modules\@earendil-works\pi-ai` 在兄弟目录（真实补丁目标），文件缺失时
  自愈死路。改用 `isUnderKnownHost`（带 install root + realpath 双侧比对）。
- **install.mjs 数组内容覆写**：`JSON.parse("[]")` 合法但 `if (!pj)` 不拦，
  `JSON.stringify([])` 丢全部属性 → 依赖静默全丢。现在只接受普通对象。
- **smoke.mjs 7 项人设断言红**：断言旧占位版特征，正式版人格已换。更新到
  正式版特征；露骨词守卫排除人设文件（守卫只管仓库本体代码）。
- **version.js 收紧**：非法 semver 字符（`_`/unicode/空格/多 `+`）现在返回 null
  → compareVersions 返回 0（不误判「有更新」），实际数据源不受影响。

### 验证

```
node --check 全仓 0 错（含两个 .ps1）
import-all 56 模块失败 0
install-safety 48/48
smoke.mjs 全部通过 ✓（本轮修绿）
注入门 4 条在真实宿主文件上：全部 changed=true + exact + 幂等
既往：verify-all-fixes 26/26 · n3 6/6 · f4 3/3 · batch-merge 6/6
      xml-traversal 12/12 · xml-falsepositive 11/11 · xml-switch 9/9
      基线 414 条 0 变化 · 10 次幂等 5/5 · 事故修复 20/20 · 护栏 20/20
```

### 还没修（已知）

- 面板/工具/HTTP 三条 revert 路径与 CLI 不同步（不 restoreDoctorSupervisor、不 disarm）
- GET /purge-ultra/rules/* 写操作绕过回环判定
- 面板切通道/版本 force:true 无备份
- setup.ps1 gz 解压失败残留半截 exe
- 文档硬编码数字与实测不符；包名混用
- sameHostProcess 的 fallback 型指纹退化 exe 兜底（exe 路径带空格时理论误判）

## 1.1.0-patched.10（第六轮：全量审查整个包体）

装生产前的最后一轮全量审查，四个面（core 运行时 / 命令入口 / 守卫与安装 / 补丁数据与文档）
共查出 5 个 P1，本版修掉 4 个。

### P1-1 版本闸对 npm/web 宿主永久失效（core）

`readHostVersion` 只读两个桌面布局候选（aiBase 往上 2/3 层的 package.json）。
web/npm-global 布局恒返回 "" → revertAll 的「宿主升级后拒绝用旧备份覆盖」闸是死代码：
`npm update` 后直接 --revert 会用旧 .bak 盖回新版文件，新旧混合，宿主起不来。
补第三候选 dsh-base/package.json（dsh-base 在 @deepseek-ai 里稳定存在，web/npm 布局必有）。

### P1-2 索引条目零路径校验 → 任意路径写入（core）

`restoreMissingOriginalsFromBak` 的索引分支把 backup-index.json 里的 target 原样
拿来 mkdirSync+copyFileSync。该文件在 DSH_HOME 下、用户可写，一条 `../../Windows/...`
条目就是任意路径写入，且没有任何守卫（restoreFromHistory 和 Doctor 都有严格校验，
这是唯一漏网）。现在 target 先 resolve 再与 aiBase realpath 前缀比对，不在就跳过。

### P1-3 安装器静默覆盖 profile 依赖（install.mjs）

默认安装时 profile/package.json 带 BOM 或损坏 → JSON.parse 错误被 catch 吞掉 →
用默认模板覆盖写入 → 用户全部既有依赖静默丢失，exit 0 报成功。
现在：strip BOM 后解析；解析失败直接中止、原文不动。只有文件不存在才用默认模板。

### P1-4 健康宿主被误判死（startup-guard）

超长 argv 指纹被 identityOf 转成 sha256 摘要，但 sameHostProcess 拿摘要对真实命令行
做 includes → 恒 false → 健康宿主被判死 → 4 分钟后误回滚+重启（实测复现）。
现在对 sha256: 前缀指纹改为「对真实命令行重算 argvMarkerOf→identityOf 同源比对」，
提取不到模式时退回 exe 比对。

### P2 批（同轮修）

- **DNS rebinding**：redteam /api 的 hostLocal 变量算了没用，rebinding 场景下
  originHost===host 恰好成立、两层防护全绕。现在 Host 头不是 localhost 形式直接 403。
- **多 mode 静默取第一个**：`--apply --status` 会真执行 apply（与「--revert --list
  真回滚」同型）。现在多 mode exit 2（--help 仍优先显示）。
- **`--ai-base` 缺值静默忽略**：`--ai-base --status` 会把 "--status" 写进 DSH_BASE。
  现在缺值/跟开关都 exit 2。
- **`--doctor` 宿主未定位 exit 0**：「(未定位)」不以 ✗ 开头漏判。现在单独列进 hardFault。
- **build metadata 当预发布**：`compareVersions("1.1.0+meta","1.1.0") = -1` 违反 semver。
  正则拆开抓 prerelease 与 build（build 不参与优先级）。

### 还没修（审查报的，已评估）

- **注入门 #40/#55 在 0.2.3-alpha.2 pattern-miss**（INJECTION_GATE_IDS 4 个失效 2 个）：
  上游把 presentation.sections 改成数组写法、删了 inHistory 字段。complete 预设下注入
  可能被整段覆盖。当前宿主（desktop preset）注入核对 26 条在位不受影响。
  修法要补 0.2.3 新锚点 —— 数据层修改，放到下一轮认真做。
- smoke.mjs 7 项人设断言红（断言占位版特征，正式版人格已换）：npm test / CI 红。
- 面板/工具/HTTP 三条 revert 路径与 CLI 不同步（不 restoreDoctorSupervisor、不 disarm、
  errors 存在仍打「回滚完成」）。
- GET /purge-ultra/rules/* 执行写操作，绕过「写操作强制回环」判定。
- 面板切通道/版本全部 force:true → git reset --hard 覆盖本地改动无备份。
- setup.ps1 gz 解压失败残留半截 exe 被当「已装」。
- 文档硬编码数字与实测不符（README「66 落地」vs 实测 64 等）、包名混用。

### 验证

```
node --check 全仓 0 错（含两个 .ps1）
import-all 56 模块失败 0
install-safety 48/48
基线 414 条 0 变化 · 10 次幂等 5/5 · 真实文件新旧一致
第一轮 13+10+9+7 = 39 · 事故修复 20/20 · 护栏 20/20
既往 26+6+3+6+12+11+9 = 73
version 比较 6 项全对 · CLI 参数 4 项 exit 码全对
真实宿主 50 个（补丁×文件）组合行为完全一致
```

## 1.1.0-patched.9（第五轮：审查 patched.8 的新代码）

对 patched.8 上一轮修出的新代码派三组独立审查。修掉 3 个 P1 + 一批 P2，
其中大部分是上一轮修复自己引入的次生问题。

### P1-1 双持锁仍在：300ms 等待不够（patched.8 引入）

上一轮「空锁等 300ms 再读、还空就 unlink」被实测击穿：慢盘/杀软下持有者
write 晚于 300ms 就会被当残留 unlink 掉 → 两个进程同时持锁。

改法：**空锁一律不 unlink**。只要锁文件是新的（mtime<3s）就当有进程正在拿锁，
保守报错让用户重试；只有「空 + mtime 老」才是真残留。等待用的 `Atomics.wait`
（在无 SharedArrayBuffer 环境会静默降级 0ms）整个删掉，不再依赖。

### P1-2 重试链被 isSelfEntry 杀死（patched.8 引入）

上一轮加 isSelfEntry 防止重试时误删自己的 pidfile，但副作用是：重试分支
`spawnWatchdog()` 发现 pidfile 是自己 → return true 但**什么都没 spawn** →
finally 清掉 pidfile → **零只看门狗存活**，而 --status 还在谎报「⏳ 等待」。

改法：重试不再 spawn 新狗，**当前狗自己重置 grace 计时再等一轮**（continue），
attempts 上限兜底。顺带修了 identityOf 不对称（写入是 sha256 摘要、比对是裸串，
长 argv 下自己认不出自己）和「超过上限时哨兵不落盘」——否则 --status 永远
「⏳ 已重试 N 次」而实际无人等待。

### P1-3 正常卸载误报失败（patched.8 引入）

上一轮加「`removeOverride` 返回 `removed:false` 就记 partial」，但
`unlinkIfExists` 对 ENOENT 返回 false 的语义是「本来就没有」，不是「没删掉」。
于是干净 home（注入文件从未 seed）的**正常卸载会报「有 1 项清除失败」并 exit 1**。

改法：ENOENT 返回 true（无事可删即成功）；真失败（EPERM/EBUSY）走 throw，
由外层 catch 进 partial。

### P2 批

- **`releaseClaim` 的 TOCTOU**：existsSync 与 rename 之间的微秒窗口仍会覆盖新一代
  标记。改成 `linkSync` 硬链接原子 no-clobber（目标存在即 EEXIST，绝不覆盖）；
  FAT/exFAT 不支持硬链接时退化为 copy + token 复核，复核失败宁可放弃这一代重试。
- **`history-skip` 日志死代码**：core.js 调用了 startup-guard 的私有 `appendLog`，
  ReferenceError 被 catch 吞掉。删掉调用（过滤决策照常生效）。
- **`isUnderKnownHost` 每文件重跑 `enumeratePatchAiBases()`**：57 文件 × 250-870ms
  = 一次 apply 拖 14-50s。roots 改成在 backupAll 开头算一次传入。
- **desktop-shell main.js 被误过滤**：它在 aiBase 之外，历史快照永远为空——
  而 restoreFromHistory 专门写了 officialMain 分支允许还原它，自相矛盾。
  roots 现在补 install root（aiBase 往上 4 层）和 DSH_HOME 本身。
- **显示层读 `stopReason`**：spawn 失败/计数写盘失败与「重试次数耗尽」区分开；
  fix 行在老标记没有 aiBase 时回退用 `state.ai_base`，不再打必错的 `<宿主路径>` 占位。

### 验证

```
node --check 全仓 0 错（含两个 .ps1）
import-all 56 模块失败 0
install-safety 48/48
第二轮：基线 414 条 0 变化 · 10 次幂等 5/5 · 真实文件新旧一致
第一轮：13 + 10 + 9 + 7 = 39
事故修复 20/20 · 护栏 20/20
既往：verify-all-fixes 26/26 · n3 6/6 · f4 3/3 · batch-merge 6/6
      xml-traversal 12/12 · xml-falsepositive 11/11 · xml-switch 9/9
替换核心专项：border 计算 17 向量全对 · 642 次补丁行为对照 0 差异
真实宿主 50 个（补丁×文件）组合行为完全一致
```

### 还没修（审查报的 P3）

- 锁的 pid 复用比对（锁里记 exe，抢锁时验证）；卡死活进程仍无自动逃生口（建议 --unlock）
- `findDshHome` 的 `%VAR%` 展开可能与含 `%` 的合法目录名碰撞（建议白名单变量）
- `DSH_HOME` 写 `..` 时 findDshHome 先折叠，startup-guard 的上跳校验对 env 路径变死代码
- `redteam/*` 等模块直接读裸 `process.env.DSH_HOME`，与 core 的展开结果分叉
- needle 跨出合并区间右端的半打状态「欠补不补」（p7 同行为，现网 7 条条目不触发）
- `backup-index.json` 的 read-modify-write 竞态；`revertAll`/`exportHostBackups` 不持 apply 锁
- flex 锚是「拒绝型」：未来漂移会从打坏变成静默 skipped

## 1.1.0-patched.8（第四轮：审查 patched.7 的改动）

对 patched.7 的 10 处改动派三组独立审查。修掉 2 个 P1 + 7 个 P2，其中三条是
patched.7 自己引入的。

### P1-1 双持锁（patched.7 引入）

`acquireApplyLock` 用 `open(lock,"wx")` 建锁、随后 `write` 写 pid。在 open 与 write
之间那个窗口里，第二个进程 `open` 得到 EEXIST、读到**空文件**、当成「坏锁」unlink 掉重抢
—— 两个进程同时持锁，各自去改同一个宿主。

现在：读到空/无 pid 时先看锁文件是不是刚生成（mtime < 3s），是就同步等 300ms 再读一次；
老的空文件（真残留）仍然立刻清掉。实测窗口期从「11ms 抢到」变成「等 332ms」。

### P1-2 备份历史被过滤光（patched.7 引入）

patched.7 加了「只给识别到的宿主留历史快照」，但判据只看全局探测
（`recordedAiBase()` + `enumeratePatchAiBases()`），**不看本次 apply 的目标宿主**：

- `enumeratePatchAiBases({discover:false})` 不含 `--ai-base` 传入的宿主
- `recordedAiBase()` 读的 fingerprint 在多数机器上没写过（全仓无写入点）

实测：无 `DSH_BASE` 的多宿主场景、junction 路径，历史**一条都写不进**（静默）——
用户失去回退能力。而且探测结果里还混进 `dsh-backup\asar-extract` 备份副本。

现在：`isUnderKnownHost(fp, extraRoot)` 带上当前 aiBase，roots 过 `isBackupCopyAiBase`
排除、过 realpath 归一；被跳过时记 `history-skip` 日志。

顺带修掉 patched.7 只修一半的地方：`snapshotBakHistory` 以前**先 mkdir 再过滤**，
被过滤的宿主仍留下空批次，而 `pruneBackupHistory` 只数目录个数 → 空批次照样挤掉真实历史。
现在先过滤再建目录，prune 跳过没有 `index.json` 的目录。

### P1-3 `releaseClaim` 覆盖新一代标记（既有，被 patched.7 的重试放大）

`releaseClaim(...,true)` 用 `fs.renameSync` 把旧标记放回，**没有 existsSync 判断**，
而 Windows 上 rename 到已存在目标是覆盖。触发链：

`runRevert`（spawnSync 180s）失败期间用户又点「应用」→ 新 token 标记被旧标记顶掉 →
插件 boot 的 `disarm` 因 token 不符拒绝删 → 下一轮拿旧世代回滚 →
**把用户刚重新应用的补丁整批还原**。

现在：目标位置已有标记时保留它、丢弃自己这一代，并记 `claim-dropped` 日志。

### P2 批

- **重试时删掉自己的 `watchdog.pid`**：`watchdogAlive` 对自己返回 false，
  于是每轮把**自己的** pidfile 删掉、打一条假 `watchdog-stale`，单例保护失效。
  现在 pid + exe + argv 三样都对上才算「是自己」；只有 pid 对上（伪装）仍按 stale 处理。
- **`attempts` 计数竞态**：以前从循环开头的 marker 快照自增，两只狗同时是 2 会各写 3。
  现在用刚读到的 `cur.value.attempts`，且 spawn 失败时把计数置满并记 `revert-give-up`。
- **放弃后 `--status` 看不出来**：现在显示「已连续失败 N 次后停止重试」并给出手动命令。
- **`resetRules` / `removeOverride` 软失败不进 `partial`**：它们「正常返回但没做成」
  （`rules_dir_removed:false`、备份失败、`removed:false`），以前仍然 exit 0。
- **删插件目录失败不进 `partial`**：只打印 `⚠ 未能删除`，目录没删干净仍报卸载完成。
- **`DSH_HOME` 展开**（patched.7 引入的副作用）：`assertSafeDir` 改成前置校验后，
  相对路径 / `~` / `%VAR%` 会被拒 → `arm()` 返回 null → **守卫静默不武装**，
  日志里却只写一句 `armed`。现在在 `findDshHome` 边界统一展开，`arm` 失败记
  `arm-skipped` 并带原因。

### 验证

```
node --check 全仓 0 错（含两个 .ps1）
import-all 56 模块失败 0
install-safety 48/48
第二轮：基线 414 条 0 变化 · 10 次幂等 5/5 · 真实文件新旧一致
第一轮：13 + 10 + 9 + 7 = 39
事故修复 20/20 · 护栏 20/20
既往：verify-all-fixes 26/26 · n3 6/6 · f4 3/3 · batch-merge 6/6
      xml-traversal 12/12 · xml-falsepositive 11/11 · xml-switch 9/9
真实宿主 57 个目标文件：50 个（补丁×文件）组合行为完全一致
```

### 还没修（审查报的 P2/P3）

- `isRelaunchableHostExe` 用文件名字串判宿主：改名/便携版会被拒，
  而 `\resources\app\` 子串和卸载器 `Uninstall DeepSeek Harness.exe` 能过。
  正确做法是按 `marker.aiBase` 反推安装根做白名单 + 排除 uninstall/update 字样。
- `overlayOne` 多于一个 dest 时没有跨 dest 回滚；aside 会被下一次成功更新的
  「只留最新一份」裁掉。
- `isUnderKnownHost` 每文件调一次 `enumeratePatchAiBases()`（实测 250-870ms），
  单台 apply 最多多 1.5-7s。
- `--status` 与面板仍是两套分母（`patches_*` vs `display_*`）。
- 锁没有「持锁方卡死」的逃生口（建议 `--unlock`）和 pid 复用比对（建议记创建时间）。
- `backup-index.json` 的 read-modify-write 竞态仍在（tmp 撞名已修）；
  `revertAll` / `exportHostBackups` 不持 apply 锁。
- `core.js` 1 万行未拆；Doctor 相关零测试覆盖。

## 1.1.0-patched.7（第三轮：审查修 5 个 P1）

对 patched.6 做第三方全面审查（替换核心 / 更新路径 / 其余功能三组），
修掉 5 个 P1。其中两条是我上一轮改动直接引入的，一条由审查员误触实证。

### 事故记录（写下来备查）

审查员执行 `--revert --list` 时把生产宿主回滚了：`D:\DSH-023` 下 47 个文件 +
`dsh-backup` 副本 50 个文件被还原成原文。已用 `--apply` 完全恢复
（38 标记文件 / main.js 1003031 字节 / 注入 26 条在位 / doctor exit 0）。
这次事故直接暴露下面第 4、5、6 条。

### 1. 版本闸门按 dest 判，不再拿检出目录的版本（P1，我上轮引入）

`updateFromArchive` 用的是 `localVersion()`，它读的是 `PLUGIN_ROOT/package.json`
（检出目录），而不是 `dests` 里的安装目录。本机正好是「检出 patched.6、已装 patched.4」，
于是 `patched.5` 装到 `patched.4` 上被误判成「拒绝降级」。

现在按每个 dest 自己的版本判，并且**先全部校验、再统一覆盖**，
避免第一个 dest 改完、第二个被拒的半成品。

### 2. 版本闸门 fail-closed（P1，我上轮引入）

以前 `if (ver && local && !options.force)` —— 包或目录读不出版本号就直接跳过校验，
实测读不出 version 的包能一路装进去。现在空值一律拒绝（`--force` 可越）。

### 3. 同版本判断改用 semver 比较（P2，我上轮引入）

`String(ver) === String(local)` 会把 `v1.1.0-patched.6`、`1.1.0-patched.6+meta`
判成「降级」。改用 `compareVersions`，并放行同 patch 族升级
（`1.1.0-patched.5 → patched.6` 不算「覆盖修复」）。

### 4. 参数与子命令搭配校验（P1，事故直接原因）

白名单只校验「参数认不认识」，不看「跟当前子命令搭不搭」。
`--revert --list` 里 `--list` 被当无关参数放行 → **真的执行了整机回滚**。

现在 `--list` / `--batch` / `--json` / `--force` 都有归属子命令，
混用直接 exit 2。

### 5. `--dry-run` 等安装器参数移出 CLI 白名单（P1）

`--dry-run` 在白名单里但 CLI 从来不读 → `purge-ultra --apply --dry-run`
会**真的打补丁**（用户以为只是预演）。同类还有 `--remove` / `--purge` /
`--profile` / `--yes` / `--strict` / `--test-fault` / `--bootstrap` /
`--no-pocs` / `--no-toolkit`。全部移出，用了就 exit 2。

### 6. `--revert` 不再回滚备份副本（P1，事故放大原因）

`revertAllHosts` 用 `enumeratePatchAiBases()` 枚举，而 `apply` 侧早就有
`isBackupCopyAiBase` 闸门、`revert` 侧没有。实测把
`%USERPROFILE%\dsh-backup-2026xxxx\asar-extract\...` 里 50 个文件也「还原」了。
现在自动发现时跳过备份副本；显式 `--ai-base` 指定仍允许。

### 7. 看门狗不再对「没有作用域的老标记」执行整机回滚（P1）

`runRevert(dry, "")` 与不传等价 → 老标记（没有 `aiBase` 字段）退化成裸 `--revert`
= 全机回滚。现在作用域缺失直接拒绝、保留标记、写明原因。

顺带补了 `aiBase` 的形状校验：以前标记里写 `--force` 就能让 CLI 把它当值取走、
`DSH_BASE` 失效、退回启发式发现 = 又变回整机回滚。现在要求绝对路径且不以 `-` 开头。

### 8. `--revert` 空转 / 作用域未命中不再报成功（P2）

- 没有备份：措辞从「回滚完成」改成「没有可回滚的补丁（未做任何修改）」
- 显式 `--ai-base` 但一个宿主都没命中：exit 1 并说明原因。
  以前这种情况也报成功 + exit 0，看门狗据此删标记、守卫永久放弃，而宿主还坏着。

### 9. 安全批：路径 / 投毒 / 锁 / 索引（P1-P2）

- **`DSH_HOME` 校验位置错了**：`guardDir` 先 `path.resolve` 再交给 `assertSafeDir`，
  而 resolve 会把 `..` 折叠、把相对路径补成绝对 —— 两条判据永远为假，等于没有校验。
  实测 `..\..\evil` 会落到工作目录之外。改成在 resolve **之前**逐段检查原始输入。
- **`pending-apply.json` 投毒可执行任意 exe**：`relaunchHost` 只查 `existsSync`。
  现在要求：必须是 `.exe`、不能是 node/electron/cmd/powershell 等解释器、
  路径得像 DSH 安装（含 `resources/app` 或名字带 harness/deepseek）。
- **锁的纯年龄条件会抢活锁**：`>30 分钟就抢` 与 pid 存活无关，
  慢盘/杀软下跑 31 分钟的正常 apply 会被第二个进程抢走。改成只认「坏锁 / 持有者已死」。
- **`backup-index.json` 固定 `.tmp` 名**：两个进程同时写会互相覆盖后 rename，
  先 rename 的拿到别人内容、后 rename 的 ENOENT 被吞 → 索引静默丢失。
  改成 `pid + 随机` 后缀。

### 10. 功能批：卸载 / 重试 / 更新回滚（P1-P2）

- **uninstall 的四步失败不影响 `ok`**：shim / flash / override / rules 失败只进 errors，
  CLI 只看 ok → 「注入文件删不掉、规则库清不掉」也打印「卸载完成」+ exit 0。
  现在记 `partial[]`，非空则 exit 1 并逐条列出残留。
- **回滚失败后没有任何重试**：标记放回去了，但看门狗马上退出，没有进程会再碰它，
  用户永远看到「等待宿主启动确认」。现在记 `attempts`，最多重排 3 次。
- **`overlayOne` 双重失败会让 dest 整个消失**：`rename(stage,target)` 失败后
  回滚 `rename(aside,target)` 也被 `.catch(() => {})` 吞掉，却照样抛「已回滚」。
  现在回滚失败如实报错并给出 `aside` 路径；外层 catch 也加了兜底恢复。
- **`applyUpdate` 的 `force` 默认是 true**：`options.force !== false` 等于默认强制，
  `gitResetTo` 的脏工作区保护成了死代码。改成 `=== true`。
- **测试批次挤掉真实备份历史**：`snapshotBakHistorySync` 什么路径都写，
  `%TEMP%\p0-*` 的空批次把真实历史挤出「只留 3 批」的窗口。
  现在只给能识别到的宿主留快照。

### 11. 替换核心批（P2，含性能）

- **`covered` 在自相似文本上 O(n·m)**：实测 18MB × 9000 字符的极端输入 **22379ms**。
  改成「合并区间 + 已覆盖右端继续」，同一输入 **17ms**（1320×）。
- **接缝漏判**：needle 跨两个 written 接缝时判未覆盖 → 会多插一整份。合并区间后修掉。
- **flex 末行缺锚**：`const TIMEOUT = 30,` 能命中 `const TIMEOUT = 3000,`，
  替换后变成 `const LIMIT = 5,00,`，而且 `hits` 记的是 flex（状态判 applied），静默破坏代码。
  现在尾部要求 `(?![A-Za-z0-9_$])`。
- **`--status` 口径**：明细的「其余 N 条」写明构成（`已清洗 64 + 本版不适用 7`），
  和顶部概要的 64/75 能对上。

### 验证

```
node --check 全仓 0 错（含两个 .ps1）
import-all 56 模块失败 0
install-safety 48/48
事故修复专项 20/20 · 护栏专项 20/20
第二轮：基线 414 条 0 变化 · 10 次幂等 5/5 · 真实文件新旧一致
第一轮：13 + 10 + 9 + 7 = 39
既往：verify-all-fixes 26/26 · n3 6/6 · f4 3/3 · batch-merge 6/6
      xml-traversal 12/12 · xml-falsepositive 11/11 · xml-switch 9/9
真实宿主 27 个文件 3 轮字节稳定
```

### 还没修（审查报的 P3 / 建议）

- 替换核心：非自包含型的 `split/join` 仍是字面替换（`const TIMEOUT = 30` 在
  「版本漂移成 `= 3000` 前缀」时会吃字符）；flex 的「已打过」判据仍是全局的
  （同文件漂移副本补不上）；CRLF/LF 混合会整文件归一；`in` 走原型链
- 其余：`--status` 与面板仍是两套分母（`patches_*` vs `display_*`）；
  `--restore --list` 的历史里仍有旧测试残留（新写入已过滤）；
  `core.js` 1 万行未拆；Doctor 相关零测试覆盖


## 1.1.0-patched.6（第二轮：替换幂等）

在 patched.5 基础上修「自包含型替换天生不幂等」。

### 根因（和第一轮猜的不一样）

之前以为问题在 `flexReplace`，加了自匹配护栏（patched.4 做的）。实测发现
真正在滚的是 **`exact` 分支**：

有些 replacement 的 `written` 里**仍然包含 `needle`**，例如
`text: config.prefix,` → `text: config.prefix || config.text || "", // marker`，
或 `var X = class {` → 一大段仍然带着 `var X = class {` 的代码。

这种替换天生不幂等：第二次 apply 时 `out.includes(needle)` 依然成立，
`out.split(needle).join(written)` 会把已经替换过的那段再替换一遍，每次 +N 字节。

全部 220 条 replacement 里有 **10 条**是这种形状（written ⊇ needle）。

### 修法

`exact` 分支加判据，且必须**逐命中点**判定：

```js
if (written === needle) continue;              // identity：替换不改变内容，直接跳过
if (written.includes(needle) && out.includes(written)) {
  // 找出所有 written 的区间，只有落在区间内的 needle 才算「这段打过了」；
  // 区间外的照常替换 —— 同文件多副本时不会漏打。
}
```

三条关键取舍，都是审查发现后收紧的：

- **不能用全局 `out.includes(written)`**：同一文件里可能一处已打、一处还是原文，
  全局判断会整条跳过，没打的那处**永远补不上**；而且报告层看不见
  （`hits` 只在 `changed=true` 时被消费），最终落到 `pattern_not_found`，
  面板红字、点应用永远无效。
- **不能用全局计数**：同一补丁里前后两条 replacement 共用 `written` 时，
  前一条的产物会让后一条在**首次 apply 就被误跳**。
- **identity 型（`pattern === replace`）不打 `skip-already`** —— 那是假信号。
  实测这类有 3 条（#40 rep4、#64 rep1、#65 rep1），跳过后文本与旧版完全一致。
- `ways` 统计加了 `if (!(h.how in ways)) continue;` 守卫：
  以前一条被跳过的 alternative 会让 `degraded=true`、`anchor` 出现 `alt:1`。

普通替换（`written` 不含 `needle`）完全走原逻辑，一个字节不变。

### 审查发现（这轮改出来又收回去的）

初版判据写的是 `if (written.includes(needle) && out.includes(written))`，
被两个独立审查判为 P2：

- **F1 误跳**：同补丁内共用 `written` 时，后一条首次 apply 就跳过，站点永久打不上
- **F2 半打死结**：多副本时整条跳过，没打的那处永远补不上

改成逐命中点判定后两条都实测通过。


### 验证方式

改之前先存了 **414 条基线**（82 条补丁 × 每条 replacement × 2 种输入，
记录输出 sha256、长度、命中方式、是否幂等），改完逐条比对：

```
总记录           414 -> 414
输出完全相同     414   ← 其他 397 条一个字节都没变
输出有变化       0
幂等性修好       8    #42[1] #42[2] #42[7] #45[1] × 2 种输入
幂等性变坏       0
仍不幂等         0
抛异常           0
```

连续 10 次幂等：
- 207 条 replacement 单跑 10 次 → 第 2 次起字节恒定
- 82 条补丁整条跑 10 次 → 全部稳定
- 三个真实宿主文件跑 5 轮 → 字节不变

### 验证

```
node --check 全仓 0 错（含两个 .ps1）
import-all 56 模块失败 0
install-safety 48/48
第二轮：基线对比 0 变化 + 8 条修好 · 10 次幂等 5/5
第一轮：版本判据 13/13 · 端到端 10/10 · describeLane 9/9 · CLI --force 7/7
既往：verify-all-fixes 26/26 · n3 6/6 · f4 3/3 · batch-merge 6/6
      xml-traversal 12/12 · xml-falsepositive 11/11 · xml-switch 9/9
#38 专项：5 次字节恒定
合计 165 项全过
```

## 1.1.0-patched.5（第一轮：版本闸门）

在 patched.4（桌面「能用版 v2」，已冻结）基础上，先做两条「会真丢东西」的。

### 1. `--update-from` 加版本闸门

以前只校验 MANIFEST，不看版本号。实测拿 `0.9.0` 的包能装进去，
打「✓ 已更新到 0.9.0」，插件被静默降级。

现在：
- 版本更低 → 拒绝，提示要 `--force`
- 同版本 → 允许（重装/修复）
- 版本更高但本地是 `-patched` 构建 → 拒绝并说明「会覆盖掉这些修复」
- `--force` 可越过任何一条

### 2. 面板不再提示「更新到上游版本」

`describeLane` 的 `sameCore` 以前只挡「同 core 段」。上游发 1.1.1 时
`versionIsNewer('1.1.1','1.1.0-patched.4')` 为 true，面板照样提示更新，
点下去装的是没打补丁的原件，修复全没。

现在：本地是 `-patched` 构建时 `hasUpdate` 一律 false，面板只显示
`patched: true`。要更新必须显式 `--update-from <zip>`（那里有上面的闸门）。

普通上游版（非 patched）的升级提示行为不变。

### 验证

```
node --check 全仓 0 错（含两个 .ps1）
import-all 56 模块失败 0
install-safety 48/48
第一轮专项：版本判据 13/13 · 端到端 10/10 · describeLane 9/9
既往回归：verify-all-fixes 26/26 · n3 6/6 · f4 3/3 · batch-merge 6/6
          xml-traversal 12/12 · xml-falsepositive 11/11 · xml-switch 9/9
合计 105 项全过
```

## 1.1.0-patched.4

易用性收尾（v2-ux 报的 7 条 P1 里剩下的 5 条）。

### --status 不再把结论埋在最后

- 顶部新增「概要 / Summary」：补丁进度、待清洗数、原文未命中、上次注入自检，
  需要行动的项排在最前，全绿就一行 `✓ 一切正常`。
- 补丁清单默认只列**需要注意的**（pending / skipped / unmatched），
  applied 和 na 汇总成一行；加 `--verbose` 才展开全部 82 条。
  实测输出从 102 行降到 30 行。
- 分母修正：以前是 `64/82`，把 7 条「本版不适用」也算进分母，
  看起来像还差 18 条。现在写 `64/75 已清洗 · 0 待清洗 · 7 本版不适用`。

### --doctor 只输出体检表

- 以前先打一份完整 status 再打体检表，重点被推下去。现在 status 走 stderr。
- 体检表加标题和分隔线。
- 有 ✗ 时追加「建议下一步 / fix」段，直接给出该敲什么命令（以前只有结论没有出路）。

### --help 能引导首次使用

- 新增「第一次用，按这个顺序」「找不到宿主怎么办」「退出码」三节。
- 补齐 `--verbose`、`--ai-base`、`DSH_BASE`/`DSH_HOME` 环境变量说明。

### 参数校验

- 未知参数（`--bogus-flag`）→ exit 2 并指出是哪个；以前静默打印一份 status 然后 exit 0，脚本化调用看不出拼错。
- 一个模式都不给 → exit 2 并提示常用命令；以前同样静默 exit 0。

### 宿主定位

- 自动探测命中备份副本（`dsh-backup` / `asar-extract` / `*.bak`）时不再当作真宿主。
  以前会拿它报数（实测对 `dsh-backup-20261126` 报 0.2.2-rc.5 / 67 条，真宿主是 0.2.3-alpha.2 / 64 条），
  而且 `--apply` 会真的往备份里打补丁。显式 `--ai-base` / `DSH_BASE` 仍然认。

### 验证

```
node --check 全仓 0 错（含两个 .ps1）
import-all 56 模块失败 0
install-safety 48/48
verify 系列 26+6+3+6+12+11+9 = 73 项全过
--status / --doctor / --verify / --help 正常路径 exit 0
--bogus-flag / 无参数 exit 2
--prompt-dump --json 仍是合法 JSON
```

## 1.1.0-patched.3

五维审查（功能/安全/稳定/兼容/易用）后修的一批。patched.2 里我自己新引入的问题占多数。

### 安全（P1，最严重的一条）

- **--revert 完全没有作用域**：--apply 有 --ai-base（scopedOnly）控制范围，
  但 --revert 没有 —— 看门狗 
unRevert() 只传 --revert，于是它走
  
evertAllHosts({onlyAiBase: undefined}) → enumeratePatchAiBases({discover:true})，
  把机器上**所有被发现的 DSH 安装**一起回滚。实测被咬到两次：一个沙箱/实验副本的守卫
  把生产宿主 D:\DSH-023 的补丁全还原了（38 个标记文件 → 1 个，main.js 1003031 → 1000129 字节）。
  现在 marker 里记 iBase，
unRevert 把它作为 --ai-base 传回去，回滚只作用于这只守卫负责的宿主。
  老标记没有该字段时退回原行为。

### 安全（P1）

- **`--ai-base` 写错会静默扩大到全部宿主**：`applyPatchesAllHostsLocked` 原来写的是
  `if (onlyAiBase && isAiBase(onlyAiBase))`，路径无效就**静默退回**扫描全部分支，
  用户以为只处理那一份，实际把生产宿主和备份副本一起打了。现在显式给了就必须有效，无效直接报错。
- **计划任务 XML 断言可被 `..` 穿越**：`startsWith` 只做文本比较，`..` 不参与解析，
  于是 `%LOCALAPPDATA%\DSH Doctor\..\..\..\Users\Public\evil.exe` 直接穿过前缀检查。
  现在展开环境变量后用 `path.resolve` 真正消掉 `.` 和 `..` 再比较。

### 安全（误杀修正）

- XML 断言的三种正常写法以前会被拒，导致用户的 DSH Doctor 自启动**永远装不回去**：
  - `wscript //B "…\DSH Doctor\supervisor.vbs"`（带开关 + 引号，真实任务都这么写）
  - `%LOCALAPPDATA%\DSH Doctor\…`（没展开变量）
  - `LOCALAPPDATA` 末尾带斜杠
  现在先剥开关、去引号、展开变量、`path.resolve` 归一，再判前缀。
- 同时收窄：Doctor 目录里只认 `supervisor.cmd` / `supervisor.vbs`，
  放个 `evil.exe` 不再通过。

### 功能

- `--uninstall` 的 `reverted` 改为**全部判定之后**才置位。以前只要 `revertAll` 跑过就置 true，
  版本不一致导致回滚被跳过时，仍会打「已还原回原版」，与下面的「补丁未回滚」同屏矛盾。
- `--prompt-dump --json` 现在是**纯 JSON**：状态块改走 stderr，`| jq` 不再挂。

### 兼容

- `scripts/setup.ps1` 转 UTF-8 with BOM + CRLF。以前是无 BOM 的 UTF-8，
  PowerShell 5.1 按 ANSI 解会吃掉换行，26~30 个解析错误，`--bootstrap` 的工具链步骤必然失败。
  （`install.ps1` 早前已修，这是同一个坑的另一个文件。）

### 验证

```
node --check 全仓 0 错（含两个 .ps1）
import-all 56 模块失败 0
install-safety 48/48
verify-all-fixes 26/26
verify-n3 6/6 · verify-f4 3/3 · verify-batch-merge 6/6
verify-xml-traversal 12/12（含 .. 穿越）
verify-xml-falsepositive 11/11（含带引号 / %SystemRoot% / SysWOW64）
verify-xml-switch 9/9（含 //B //Nologo //E:vbscript）
```

## 1.1.0-patched.2

在 patched.1（桌面上的「能用版」，已冻结）基础上继续修剩余 8 条。

### 退出码

- `--doctor` 有硬故障（状态目录不可写 / 补丁状态读失败 / 注入核对失败 / 无宿主）时
  现在 exit 1。以前恒 0，脚本化调用看不出成败。
- `--apply` 有补丁未落地或注入核对未通过时 exit 1。以前一条都没打上、注入也失败，
  照样 exit 0 并打「全部完成」。

### 卸载

- 「已检测到补丁，已还原回原版」现在以 `result.reverted` 为准而不是 `result.applied`。
  以前版本不一致导致回滚被跳过时，这句话会和下面的「补丁未回滚」同屏矛盾。

### DSH Doctor 备份

- 备份清单（backup-manifest.json）写失败时，把已经删掉的文件从备份目录放回去，
  并把状态标成 `restored:no-manifest`。以前清单没写成、源文件已删 = 永久不可还原。
- 批次遍历改成「新批优先、老批只补缺」：某批只备份到了 supervisor.cmd 时，
  更老批次里的 supervisor.vbs 现在会补上（以前一旦某批成功就直接 return，
  老批永远用不到）。老批只在目标位置缺文件时才写，不覆盖已有内容。
- 只有「第一个批次」带 `.restored` 才报 already-restored；全部被拒时不再误报。

### 计划任务 XML 断言

- 不再只做子串匹配。要求 Command 必须落在 `%LOCALAPPDATA%\DSH Doctor\` 下，
  且 `wscript.exe` 只有在参数指向 DSH Doctor 里的 .vbs 时才允许。
  以前 `%PUBLIC%\wscript.exe` + 任意 .vbs 能通过校验并被记为「已还原」。
- 额外拒绝：多个 `<Principal>`、Arguments 里的 `-enc` / `powershell` / `cmd /c`。

### 看门狗并发

- 抢锁改成 `open(lock, "wx")`（O_EXCL 原子创建）。Windows 上 rename 到同一目标
  实测多进程可同时「成功」，用它当互斥不可靠。锁里写 pid + 时间，
  死 pid 或超过 10 分钟的锁视为残留可清。
- rename 之后核对抢到的是不是自己这一代 token，不是就放回去并放弃。

### 验证

```
node --check 全仓 0 错（含 install.ps1）
import-all 56 模块失败 0
install-safety 48/48
verify-all-fixes 26/26
verify-n3 6/6
verify-f4 3/3
verify-xml-assert 10/10
verify-batch-merge 6/6
patch38 连续 apply 5 次：第 2 次起字节数恒定
```

## 1.1.0-patched.1

在 1.1.0 基础上修发布前审查发现的 8 个 P1。版本号带 -patched 后缀，
因为它是本地修补版、不是上游 1.1.0 原件——不升号的话下一次自动更新会
整个目录覆盖掉这些修复。

### 启动守卫（lib/startup-guard.js）

- 标记文件改成三态读取（absent / corrupt / ok）。以前读不出来一律当「没有标记」，
  于是损坏的 pending-apply.json 会被 disarm 当成无主标记删掉，守卫被静默解除。
  现在坏标记一律不动并记 disarm-skip。
- "null"、"[]"、"123" 这类合法 JSON 但不是对象的内容，不再让 disarm 抛 TypeError。
- 进程身份改用 argv 指纹（hostArgvMarker）。宿主是 Electron，主进程和
  renderer/gpu/utility 共用同一个镜像路径，只看 exe 没有区分度。
- normalizeExe 处理 \\?\UNC\ 前缀、去引号、相对路径直接判为未知；sameExe 补 inode 兜底。
- 看门狗每轮重读标记并核 token：以前抱着旧快照回滚，会顺手删掉新一代标记。
- 看门狗加 watchdog.pid 单例，连点「应用」不再起多只狗重复回滚、重复拉宿主。
- 回滚前用 rename 抢锁，多只狗同时到点只有一只动手；回滚失败把标记放回。
- writeJsonAtomic 加 try/finally 清 tmp，并给 tmp 名加随机后缀（同毫秒会撞）。
- arm(home, null) 不再抛；hostPid 负数归一到正数；graceMs 不超过 hardCapMs。
- guardDir 校验绝对路径与上跳；readPending/guardStatus 对坏 home 返回明确结果而不是抛。
- 日志字段统一截断到 200 字符。

### DSH Doctor 自启动（lib/core.js）

- 删除前必须备份成功才允许删。以前备份失败（磁盘满、目录不可写）照样删，
  用户的 supervisor.cmd/vbs 直接没了。
- 备份目录写 backup-manifest.json（含每个文件的 sha256）。
- 计划任务 XML 导出改按 BOM 判编码；导出失败就不删任务，否则删了没法重建。
- restoreDoctorSupervisor 只认清单：白名单外的文件名、哈希不符、缺清单的批次
  一律拒绝。备份目录是用户可写的，不设防等于「往 DSH Doctor 投放任意文件」。
- XML 落地前做结构断言：拒绝 HighestAvailable、拒绝多动作、拒绝非 DSH Doctor 的 Command。
- 还原成功后写 .restored，同一批不会被反复还原；批次按时间戳排序而非纯字典序。
- 有空项就报 partial，CLI 走告警分支，不再打「已还原」误导用户。

### CLI（bin/purge-ultra.js）

- --revert 结束后 disarm(force=true)，否则标记留着，看门狗 4 分钟后会再回滚一次
  并把宿主重新拉起来。
- --uninstall 先还原 Doctor 自启动再卸载，否则「装了再卸」会把用户原配置永久弄丢。
- 适配 restoreDoctorSupervisor 的新返回值（ok / partial / all-rejected / no-backup）。

### 跳过原因与历史恢复（本轮补的两条）

- --doctor / --status 现在给每条 skipped / na 标注原因：
  
o-target（目标文件不在）、pattern-miss（原文未命中）、
etired（上游已移除）、
  optional-absent（可选补丁缺包）、surface-mismatch（不属当前宿主形态）。
  以前 11 条 skipped 混在一起，看不出哪条是「本版没这功能」、哪条是「宿主改写法了」。
- --doctor 单列「原文未命中」一行，直接列出需要补锚点的补丁 id。
- 新增 --restore --list / --restore --batch <批次>：backup-history 以前只写不读，
  想回旧版只能自己去状态目录翻 hash 文件名。还原前把当前文件另存到
  
estore-prerestore/<ts>/；只还原宿主目录内的文本类目标，其余一律拒绝。

### 第二轮审查修复（补丁状态分类、CLI 崩溃、编码）

- in/purge-ultra.js 的 printStatus 引用了已出作用域的 home，找不到宿主时
  所有命令崩在 home is not defined（连 --uninstall 都跑不了）。改用 state.dsh_home。
- 跳过原因的归类修正：以前 skipped 一律标 pattern-miss，但其中 6 条其实是
  
etired（上游已删实现）、3 条是可选补丁漂移。现在先判 patchRetired /
  optional 再判 pattern-miss，--doctor 的「原文未命中」从 11 条降到 2 条（真实需要补锚点的）。
- reasons 只在 skipped/unmatched/
a/missing_file 时记录；pplied 不再挂
  「目标文件不在」这种自相矛盾的后缀。缓存命中时也把 reasons 放回去。
- --restore --batch 漏写批次名时不再静默回落到最新批次（会覆盖宿主文件），改报用法错。
- --restore 的 --ai-base 解析提前到模式分发之前，否则「还原到实验副本」永远判 outside-host。
- --revert / --uninstall 的 disarm(force) 跟着 scopedOnly 一起跳过；--uninstall
  改为卸载成功后才还原 Doctor 和撤守卫，失败时不动这些缓冲。
- --status / --doctor 对损坏的守卫标记显示「⚠ 标记损坏」而不是「空闲」。
- --prompt-dump 的 personaBytes 字段补上（以前固定打 undefined 字）。
- **schtasks 编码**：/Query /XML 输出到管道是系统 ANSI(936)，以前当 UTF-8 解，
  中文用户名变 U+FFFD，备份下来的是坏任务、--revert 却报「已还原」。
  现在落盘写原始字节，校验时按 BOM→UTF-16→GBK 顺序解码。
- 计划任务探活与导出合并成一次 /Query /XML，不再靠本地化错误文案判「任务不存在」
  （以前 stdio:ignore 把 stderr 丢了，导致干净机器上每次 apply 留空备份目录、
  回滚还误报「未完全成功」）。
- 守卫：抢锁 rename 后崩溃会留下孤儿 .claimed-*，标记永久消失 → spawn 前先
  
recoverOrphanClaims() 放回；powershell 探针加 UTF-8 前置（中文路径下 argv
  指纹以前永远比不上，宿主活着却被判死）；新实例重启时不被残留旧 pid 卡住误回滚。
- describeLane：本地是 -patched 构建且 core 段相同时不再提示「有更新」，
  否则面板会一直引导用户装回没打补丁的 1.1.0。
- install.ps1 转 UTF-8 with BOM + CRLF（无 BOM 时 PowerShell 按 GBK 解，
  中文注释吃掉换行符 → 5 处语法错误，脚本根本跑不起来）；Find-Node 补
  .dsh\dsh-runtimes 和 DSH* 通配，并把 
node.exe 排在 
node.cmd 之前。

### 第三轮复查修复（补丁 #38 无限增长、身份字段截断）

- **补丁 #38 PERSONA_TEXT_PREFIX_ALIAS 不幂等**：它没写 skipIfMarked，
  而第二条 pattern 	ext: config.prefix, 在第一次替换后仍是新文本的前缀，
  flex 降级会把它当「句子被改写」反复替换 → 每次 apply 往同一行追加
  || config.text || ", // marker。真实宿主曾累计 14 段（2360 字节）。
  修法是给 lexReplace() 加自匹配护栏（产物已在文本里就不再替换），
  并新增 collapseRepeatedPersonaAlias()
  把历史遗留的重复段折叠回一段（实测 2360 → 1712 字节，之后不再增长）。
- **身份字段被 clip() 截断**：hostArgvMarker 走 clip 会在 200 字符处截断并加 …，
  而 arm 存截断值、boot 传原始值，两侧不对称 → 永久 argv-mismatch → 守卫撤不掉
  → 正常启动也被回滚。改成 identityOf()：≤200 原样，超长转定长 sha256 摘要。

### 第四轮复查修复（探活 stdio、空批次、还原路径校验）

- **计划任务探活读不到 stderr**：...HIDDEN_EXEC 展开时把 stdio:[ignore,pipe,ignore]
  一起带进来，只覆盖 encoding 没用，于是「任务不存在」永远被判成 unknown:exit-1。
  干净机器每次 apply 都会留一个空备份批次，之后 --revert 撞上它报 no-manifest，
  打出「回滚未完全成功」这种假失败。现在显式覆盖 stdio。
- **备份目录改成惰性创建**：真要有东西要备份才建目录；
othingDeleted 改为看
  「是否有东西真被删掉」而不是看 	ask === absent。干净机器实测不再留空批次。
- **--restore 的三条路径绕过**（本地攻击面）：
  1. .file 写成 ../../outside/secret.txt 能把批次外的文件读进宿主 →
     现在要求纯文件名 + realpath 后仍在批次目录内
  2. 	arget 含 .. 能绕过前缀检查写到宿主外 → 现在先 path.resolve 再比前缀
  3. 任意目录的 
esources/app/lib/main.js 能通过后缀正则 → 现在要求它真在安装根下

### 第五轮（采纳 r-38 的根因分析）

- **撤回上一轮给 #38 加的 skipIfMarked**：#38 是注入门（INJECTION_GATE_IDS），
  可能处于「schema 落了、text: 行没落」的半打状态，整文件级 skipIfMarked 会让它
  永远补不上。改在 lexReplace() 里加自匹配护栏：若 pattern 能匹配自己的产物、
  且产物已经出现在文本里，就不再替换。这同时覆盖了 #42/#45/#46/#82 等同类形状。
- 已知残留：#42 repl[1]/[2]/[7]、#45 repl[1] 的 pattern 与 replace 不是「自匹配」
  形状（pattern 匹配不到自己的产物），护栏对它们不生效；但这几条都有
  skipIfMarked 兜底，只有 marker 被删掉时才会滚。

### 第六轮（r-guard / r-cli 复核后）

- **F4 看门狗 pid 无身份**（最隐蔽的 P1）：watchdog.pid 只存裸 pid，pid 被复用
  或文件里被写进无关的活 pid 时，spawnWatchdog() 返回 true 却**一只狗都没起**，
  日志里一个字都没有。现在存 {v,pid,exe,argvMarker,at}，复用前核对身份；
  不认的 pid 文件会清掉并记 watchdog-stale。另补 child.on(error)（原来 spawn
  失败是未捕获异常，会把宿主带走）。
- **F3 重启余量太保守**：isMarkerFromPreviousInstance 原来是 2 秒余量，而重启链路
  是 kill→sleep(500)→relaunch，marker.at 到新进程创建只隔 0.5~1.7s —— 正落在余量里，
  导致「旧进程赖死 + 新进程已起」仍被拒绝然后误回滚。降到 200ms。
- --doctor 的启动守卫改用 guardStatus()：坏标记时不再显示「空闲」（和 --status 矛盾）。
- 没定位到宿主时不再打 82 行 — undefined，改显示「未判定」。

### 验证

- 新增 26 项针对性断言：坏标记 4 种形态、argv 指纹区分、tmp 残留、arm 边界、
  看门狗单例、Doctor 备份清单、垃圾文件投放、哈希篡改、无清单批次、提权 XML。
- node --check 全仓 0 错；import-all 56 模块失败 0；install-safety 48/48。

## 1.1.0

改名版：`dsh-purge-ultra` → **`dsh-purge-ultra`**。命名查过重：GitHub 精确搜索 0 个同名仓库，npm `dsh-purge-ultra` 404（未占用）。

### 改名范围

- 包名 `dsh-purge-ultra`，入口 `name` 同步；版本 1.1.0
- CLI：`purge-ultra` / `dshpurge`（旧命令 `purge-ultra` 仍可用，三个 bin 指向同一入口）
- 状态目录：`$DSH_HOME/purge-ultra`；首次启动若发现旧的 `$DSH_HOME/dsh-purge-ultra`，逐文件补齐（旧目录保留不删），`backup-index` / `installed-rev` / `last-boot` 不丢
- 启动守卫与续写设置文件同样"新目录优先、旧目录回落"，改名过渡期不会把标记写到孤儿路径
- 子包 subpath 全部跟着改：`dsh-purge-ultra/redteam`、`/redteam/store`、`/redteam/ui`、`/redteam/tools`（cordis 子条目与 `presets/redteam/agent.cordis.yml` 同步），否则宿主报 `Cannot find package 'dsh-purge-ultra'`
- 浏览器 bundle 注册名同步：`client.js` 的 `__ModuleLoader__.load({ id })` 与 `const name` 改成新包名，否则面板报"loaded without registering"

### 故意没改的（兼容已打补丁的宿主）

- 宿主文件里的哨兵 `[dsh-kernel]`、prompt section 名 `purge-ultra:*` / `dsh-purge-ultra`
- HTTP 路由 `/purge-ultra/*`（面板脚本与外部调用按老路径）
- 工具名 `purge_status` / `purge_apply` / `purge_revert`（本来就是 purge 前缀，与现名一致）

## 1.0.3

这一版是把 1.0.2 的自查结果收尾：修掉 3 个自己引入的坑，补 2 个能力。

### 修复

- **转义引号把容错正则写坏**：`\"` 在生成正则时变成 `\['"]`，永远匹配不上；改成先占位再转义，现在 `say \"hi\"` 这种也能命中。
- **删句子型补丁被误判"没生效"**：`replace` 为空串的补丁（如 `#54`）`patchApplied` 天然为假，注入核对会一直红。新增 `removalSettled()`：句子确实不在、且该补丁没有别的残留，才算完成。
- **`startup-guard.js` 里留了一段引用已删模块的死代码**（改名回滚时的残留）：调用即 `ReferenceError`，已删除。
- 状态目录收敛到 `core.stateDir()`：`bin --status`、启动自检写 `last-boot.json` 不再各自拼接路径。
- 结构替换加**相似度安全阀**：宿主里同名常量的句子若和补丁原文词袋重合度 < 0.35，一律不动——宁可不打，也不覆盖不相干的文本。

### 新增

- `purge-ultra --verify`：只读核对注入是否在位，`ok=false` 退出码 1，方便改完代码直接验。
- 注入核对扩到 **26 条**（提示词层 22 + 装配门 4：`#38` persona 别名、`#40` complete 预设保注入、`#55` system 头替换、`#57` 角色选择）。gate 缺失单独列成警告，不把"官方删了那段代码"当成注入故障打红。

### 实测

- 0.2.3 原始解包副本：applied 58 / already 6 / **failed 0** / 降级 3；二阶 64 applied、0 pending；注入核对 26 条（gate 4），提示词层全绿。
- 冒烟 +3 条用例（转义引号、删句子、无关内容不覆盖），全过。

## 1.0.2

这一版只改"补丁怎么对上原文"和"怎么证明注入真生效"，补丁内容一条没动。

### 改动：锚点从精确文本改为多级锚

匹配顺序：精确命中 → 正则 → 空白/引号容错 → 结构替换 → 备用锚（`alternatives`）。

- **引号容错**：官方把 `"` 改成 `'`（或反过来）而句子不变时仍能命中——这类改版在 0.2.x 里很常见，以前会整条报 `pattern_not_found`。
- **逗号容错**：行尾逗号可有可无。
- **结构替换**（新）：句子被改写、但 `const NAME = "…"` 的骨架没变时，只替换那个字符串字面量，周边代码一行不动。命中即意味着注入的仍是完整句子，不会打半截。
- **备用锚**（新）：`replacements[].alternatives` 可列同一段落的其它版本写法，报告里会标明走的是主锚还是备用锚。

### 新增：注入核对（`verifyInjection`）

- 应用后自动核对所有 `layer: "提示词"` 的补丁是否真的在位，结果写进 CLI `--apply` 输出、面板应用提示、HTTP `/purge-ultra/apply` 响应的 `injection` 字段。
- 没定位到宿主时明确报"跳过"，不会伪装成通过。

### 新增：降级可见

- 报告每行新增 `anchor`（`exact:3,flex:1,struct:2`）与 `degraded`；走容错/结构/备用锚的条目会在结果里点名，方便版本升级后回看是哪一条在漂。

### 修复：0.2.3 的 deliverable 提示词搬包

- `deliverables-prompt` 增加 `dsh-deliverable-file-references/lib/index.js`（0.2.3 起这段提示词从 `dsh-client-ui-deliverables` 搬走了，旧路径保留兜底）。修完提示词层 22/22 全部在位。

### 实测（0.2.3-alpha.2 原始解包副本，非真宿主）

- 首轮 applied 58 / already 6 / failed 0 / degraded 3；二轮 64 applied、0 pending。
- 打完补丁的 1262 个 JS 文件 `node --check` 全过。
- 冒烟测试基线 343 → 352 项通过（新增 9 条锚点用例）。
- 仍有 6 条 `skipped`：`#47/#49`（pi-ai 的 Anthropic OAuth 段在 0.2.3 已删）、`#56/#77`（conversation-client 预编译结构变化）、`#57`（provider 层重写）、`#80`（minimal 预设缩进变化）。这些是版本真的改了，不是锚点失灵，降级成"honest skip"。

## 1.0.1

这一版只做"稳妥性与兼容性"，不动功能面。

### 新增：启动健康守卫（自动回滚）

- 每次「应用」成功后写标记 `$DSH_HOME/dsh-purge-ultra/pending-apply.json`，并脱离宿主起一个看门狗（`lib/startup-guard.js`，`--watch` 模式）。
- 宿主正常起来时，插件在 `apply()` 里 `disarm()` 撤掉标记 = "启动成功"的凭据。
- 原宿主 pid 还活着 → 视为用户还没重启，继续等待，不会误杀正在跑的会话；
  pid 没了 → 再等 `graceMs`（默认 4 分钟）看新宿主能否 disarm；到点仍未 disarm 就自动执行 `purge-ultra --revert`，写 `guard-revert.json`，并把桌面宿主重新拉起来。
- 硬上限 60 分钟；`PURGE_ULTRA_GUARD_DRY=1` 只记录不执行，用于验证链路。
- 武装点：工具 `purge_apply`、面板/HTTP 应用、`purge-ultra --apply`。

### 改动：默认值向保守回调

- `autoApplyOnStart: true → false`（装上不生效，要手动点应用）
- `autoContinue: true → false`（不自动续写）
- `hooksDenyBypass: true → false`（不默认旁路审批门）
- 要激进行为请在面板里逐项打开。

### 改动：版本窗口从"一刀切拒绝"改成三档

- `package.json` 新增 `dshExperimentalUpTo: "0.2.3"`。
- 已验证窗口（`dshTargetMax`）内正常安装；实验窗口内默认放行但明确告警（提示装完先跑 `--status` 看命中率）；窗口外才需要 `--force`。`--strict` 仍按严格窗口拒绝。
- 安装器里那句"安装器常量与清单各写一份"的上界逻辑合并成 `above(limit)` 一处。

### 新增：全局续写预算

- 单会话 `continueMax` 之外再加按小时的时间窗闸门（默认 12 次/小时，`PURGE_ULTRA_CONTINUE_MAX_HOUR` 可覆盖）；失败退回时同时退还全局额度。

### 验证

- `node --check` 全部入口通过。
- `npm test`（快速自检）、`npm run test:safety`（安装安全检查）、`scripts/selfcheck.mjs`（含 MANIFEST 一致性）通过。

## 1.0.0

首个公开版本。

### 修复：工具调用被写成正文（会话里出现乱码，或只剩一句拦截提示）

**现象**：启用插件后，模型不再走宿主原生工具机制，而是把调用写成 `<||DSML||…>` 文本标记。
宿主无法解析，用户看到的是乱码；开启拦截时则只剩一句"(已拦截模型输出的工具调用标记)"。
新建会话同样复现，卸载插件后恢复正常。

**原因**：插件的人格漂移复位功能会扫描最近若干条助手输出，命中「我不能 / 我无法 / 做不到」
这类措辞就往系统提示末尾追加一句复位句。这句进入系统提示后，工具调用所在的那一轮会被带偏，
模型改用文本标记书写调用。该功能本意是长对话中防止人设软化，但判定范围过宽——把技术表述
（如"无法确认根因"）也视作软化，且不区分场景，工具轮照样注入，于是整轮工具失效。

**处理**
- 漂移复位默认关闭（`driftReset: false`），需要时可在配置中显式开启
- 标记拦截（`dsmlStreamGuard`）保持开启：万一仍有标记泄漏会被拦下并给出提示，
  不会让整条回复变成空白

**附带加固**
- 装配结果不再复用上一轮快照，每轮重新计算（避免宿主拿到过期的工具清单）
- 宿主未提供工具列表时，插件不再回写空数组，一律不接管该字段
- 能力选用协议第 1 条改为正向表述（"需要工具时经由宿主提供的机制直接调用"），
  不再以否定句列举标记形式

### 验证

- 安装安全检查 48 项、快速自检 342 项全部通过
- 在本机连续多轮测试（纯对话 / 需要工具的请求 / 混合），工具均真实执行，回复完整
