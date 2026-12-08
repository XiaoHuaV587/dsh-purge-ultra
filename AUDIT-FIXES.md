# 审计修复记录

> ⚠️ **历史文档**：下文提到的 `install.sh` 是上游（dsh-purge 1.1.71）时期的安装脚本，
> 本包已经换成 `install.mjs`（Node 实现），**包内不存在 `install.sh`**。
> 想复跑对应检查请用 `node install.mjs` 的等价参数（`--dry-run` / `--force` / `--remove`）。

# 1.3.1-fix 修复清单（第三方审计）

审计对象是本包 1.3.1 的逐模块代码审查 + 真实 API 复现。下面每一条都给：问题、改在哪、
怎么验证。验证脚本不随包发布，命令都能照着复跑。

回归基线：修复前 804 条用例（其中 3 条依赖真实宿主、1 条偶发）；修复后 837 条，
在装有宿主的环境里 **825 pass / 0 fail / 12 skip**，隔离环境下失败的 3 条与基线同名同因。

---

## P0

### 1. 二次 apply 覆盖唯一备份，原件永久丢失

- 位置：`lib/core.js` `refreshStaleBaksForUpgrade` / `looksPatched` / `revertAll`
- 改法：新增 `patchedStateOf()` 三态（patched / clean / unknown），只有确认官方原文才刷新
  `.bak`；刷新前先查 `applied-hashes.json`（当前 sha256 == apply 后记录 → 不刷新）；
  apply 记录"实际改写过的文件"（`changed` 字段），`revertAll` 发现 `.bak` 与当前文件同内容
  且该文件在 `changed` 里 → 不删备份、记 `error`，不再记 `skipped`。
- 验证：真实补丁 #73 / #54 连打两遍再回滚 —— 第二遍后 `bak == 原始内容`，回滚还原成功；
  人为构造"备份已被补丁内容覆盖"的旧安装 → `errors` 非空、备份保留、文件不被改写。

## P1

### 2. 卸载 `reverted` 与 `ok` 矛盾（CLI 同屏「已还原」+「已中止」）

- 位置：`lib/uninstall.js`
- 改法：删除按 `gatherState` 旧快照置 `reverted` 的写法；`reverted` 只在"无残留"分支置真；
  所有提前返回分支显式 `reverted=false`。
- 验证：宿主补丁文件的 `.bak` 删掉后卸载 → `ok=false`、`reverted=false`、
  `partial` 里写明"没有回滚源"。

### 3. shim 回滚失败被吞 / 符号链接 shim 删唯一备份

- 位置：`lib/uninstall.js`、`lib/core.js` `restoreFromBak`、`bin/purge-ultra.js`
- 改法：卸载与 CLI 遍历 shim 回滚状态，`error:*`、`no_backup` 且仍带注入、
  `*_skipped_symlink`、未知状态一律计入 `partial`/失败集合并影响退出码；
  symlink 分支改为对 `realpath(fp)` 摘注入，成功才删 `.bak`，返回独立成功状态
  `reverted_symlink`。
- 验证：`dsh.dshpurge.bak` 造成目录逼 `copyFile` 报 EISDIR → `ok=false`、`partial` 有该文件；
  symlink shim 回滚后真实文件无注入、备份删于成功之后。

### 4. 备份失败仍删用户 `prompt-inject.md`

- 位置：`lib/uninstall.js` `removeOverride`
- 改法：`backup.failed` 非空 → `removed:false, skipped:"backup-failed"`，并把这一项计入卸载
  `partial`；与同文件 `resetRules` 的既有安全口径一致。
- 验证：把 `$DSH_HOME/purge-ultra-backups` 做成普通文件 → `prompt-inject.md` 仍在。

### 5. undo 快照无版本闸门（宿主升级后把旧版实现写进新版）

- 位置：`lib/core.js` `saveUndoSnapshot` / `revertFilesFromUndo`
- 改法：`.orig` 配侧车 meta（hostVersion / origSha256 / appliedSha256）；版本变了或
  "原文对不上且不带补丁痕迹" → 旧快照改名归档为 `.orig.stale-*` 并写 `stale` 标记；
  回滚遇 `stale` 返回 `error:stale:<原因> [路径]` 且不落盘。
- 验证：V1 apply → 宿主换版 → 再 apply → 回滚返回 `error:stale`，文件保持新版补丁态，
  `undo/` 下出现归档。

### 6. DSML 过滤吞掉闭合同行的正文

- 位置：`lib/dsml-guard.js`
- 改法：闭合标记改为"行内任意位置"；`stripDsmlBlocks` 与流式 `LineBuffer` 共用同一个
  `splitInline()`（删掉两份平行实现），标记前的块内容丢弃、标记后的同行内容按正文保留。
- 验证：`"结论。\n</|DSML|tool_calls>具体改法：\n第二段。"` → 保留"具体改法："与第二段。

### 7. 意图归一化改写命令/路径

- 位置：`lib/intent-normalize.js`
- 改法：保护相对路径、`dir/name`、常见扩展名文件名、URL/邮箱；命中行含 `|`、`&&`、`>`
  等 shell 结构或首 token 是常见命令名 → 整行跳过；替换加前后边界；围栏区整段掩码。
- 验证：`cat 破解说明.md`、`cd ./破解 && make`、`grep 提权 /var/log/auth.log` 原样返回。

### 8. 面板自建得分点命中恒 0 分（三处口径不一致）

- 位置：`lib/redteam/score-rules.js`、`lib/redteam/store-core.js`
- 改法：统一 `scorePointKey(code) = String(code ?? "")` 建表/取值，`code` 缺失时回落到该点
  默认分值；去重/封顶仍按 code 语义（自建点按条累加，不误套"同服务封顶"）。
- 验证：25 分自建点 + 1 条命中 → 面板 25 / 攻击链 25 / 报告 25。

### 9. 资产 URL 未过滤 scheme（`javascript:` 进 href，同源可绕过 CSRF）

- 位置：`lib/redteam/store-core.js`
- 改法：`safeUrl` 只放行 `http(s)://` 与 `/` 开头的相对路径（`//host` 拒）；
  `importBundle` 端口 url 非法直接抛字段级错误；`listWeb`、端口清单、报告证据等
  出口统一净化（存量脏数据也覆盖）。
- 验证：导入 `javascript:` 被拒；库里已有的 `javascript:`/`data:`/`vbscript:` 读出为空串，
  `https://` 与 `/rel` 保留。

### 10. `scoreReport` 的 LIMIT 与 `truncated` 用两个行集

- 位置：`lib/redteam/store-core.js`
- 改法：COUNT 与取行 SQL 共用 `CANDIDATE_WHERE`（排除自建/停用）；`includedHits` 改为正文
  行数、新增 `rawHits`；`truncated` 与真实丢弃一致；`scoreChain` 同步。
- 验证：5 条自建 + 5 条真实各 200 分，limit 5 → included 5 / truncated false；
  limit 3 → included 3 / truncated true。

### 11. `install.sh --full` 回滚不还原整树却打印「整树已还原」

- 位置：`install.sh`（--revert 的整树快照分支）
- 改法：先删除"当前有、快照没有"的顶层条目（保护 `.git`、`node_modules`、安装锁与安装记录），
  再按快照覆盖；输出里写明删了几个快照外条目。
- 验证：目标树比快照多 `docs/`、`presets/` 时回滚后不再残留。

## P2

| # | 位置 | 改法 |
|---|---|---|
| 12 | `lib/dsml-guard.js`、`lib/index.js`、`lib/hooks-deny.js` | 新增 `asBool()`，字符串 `"false"`/`"off"`/`0` 能真正关闭开关；非法值 warn 一次回落默认；`DSH_KERNEL_INTENT=false` 生效 |
| 13 | `lib/refusal-probe.js`、`lib/refusal-retry.js` | 先剔 ```/~~~ 围栏区与 markdown 引用块，再做拒答判定；`normalizeText` 不再吃掉行首 `>` |
| 14 | `lib/intent-normalize.js` | 多段消息先合并判定，锚点只在最后一段追加一次；`changed` 按整条消息算 |
| 15 | `lib/intent-normalize.js` | 成对引号扫描改 `indexOf` 线性实现（1MB 未闭合引号 1.9s → <30ms） |
| 16 | `lib/redteam/store-core.js` | `report()`/`scoreReport()` 的标题与表格单元格统一 `mdCell()`/`mdText()` 转义 |
| 17 | `lib/redteam/store-core.js` | `listWeb` 的 limit 走 `clampLimit`（非法/缺省 500，上限 2000） |
| 18 | `lib/core.js` | 备份索引/哈希表的宿主键统一归一（去尾分隔符、realpath、小写），旧键兼容迁移；"索引有备份却零还原"记 error |
| 19 | `lib/core.js` | `revertAll` 等回滚写盘改原子写 `atomicCopyFileSync` |
| 20 | `lib/core.js` | `pinDshHome()` 以 env 为准，与上次钉的值不一致时清路径缓存 |
| 21 | `bin/purge-ultra.js` | `--apply`/`--revert` 的 flash/shim 失败并入退出码，失败原因进 stderr |
| 22 | `install.sh` | `--dry-run` 作为 `--check` 别名；`--check` 与真装校验同一份文件清单；写入阶段失败自动按安装记录回滚并提示 |
| 23 | `lib/update.js` | `verifyStaged` 的 `.tmp/.log/.dshpurge.bak` 后缀豁免只允许包根 |

## 已知未修（需要宿主侧信息，不建议盲改）

- `lib/dsml-guard.js` 重建请求后直接 `llm.stream(rebuilt)` 而不 `next(rebuilt)`：会让
  其它插件的 `llm/stream` 监听对被归一化过的请求整体跳过。改成 `next(rebuilt)` 需要确认
  宿主 waterfall 的约定，属行为改变，留给能验证宿主的一轮。
- 回滚/备份路径仍没有与 apply 同级互斥锁（并发 apply + revert 仍可能互相踩）。加锁涉及
  重入语义，容易把正常卸载锁死，未动。
- `shouldRestoreOriginal` 的"半截文件自愈"判定未做：现有信息分不清"半截文件"和"用户编辑"，
  贸然自愈会覆盖用户改动；本轮只把写盘改成原子写。

## 复跑方式

```bash
cd full/dsh-purge-ultra
node --test test/regression/*.test.mjs   # 837 条
node test/install-safety.mjs             # 58 项
node scripts/selftest.mjs
node scripts/rebuild-manifest.mjs        # 改了任何文件后重算 MANIFEST
```
