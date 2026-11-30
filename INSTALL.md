# Purge Ultra 安装说明（给朋友用的一页纸）

## 一、装之前先看三条（不满足就别装）

1. **桌面版 DSH**：安装目录下要有
   `<安装目录>\resources\app\dsh\node_modules\@deepseek-ai`
2. **`resources\app.asar` 不能存在**。有这个文件时，补丁写进 `resources\app` 也不生效（Electron 读 asar）。
   处理：把 `app.asar` 改名成 `app.asar.bak`，再重启。
3. **宿主版本在 0.2.1-rc.5 ～ 0.2.3-alpha 之间**。0.2.3-alpha 系列上游把注入门那几段搬去
   dsh-system-prompt 的 admission 了，patched.11 起已补新锚，四条装配门都能打上。

## 一·五、只支持桌面版吗？

不是"只支持"，是"只**为桌面版做过适配**"。

`dsh web` / dsh-go / dsha 这类宿主也能装。**别照抄数字，看口径**：`--status` 概要行的
「已清洗 / 本版适用」会随宿主版本变（同一台机器不同时点都能差几条），只要
「需要改」是 0、`--verify` 的注入核对 ✓ 就算装好了。
你的宿主上具体是什么情况，跑一条命令就有表：

```bash
node scripts/probe-host.mjs --ai-base "<宿主>/node_modules/@deepseek-ai" --md
```

详细说明见 [`docs/ADAPT-OTHER-HOSTS.md`](docs/ADAPT-OTHER-HOSTS.md)。

## 二、安装（三步）

```powershell
# 1) 解压到任意目录（zip 里根目录是 dsh-purge-ultra/）
Expand-Archive "$HOME\Desktop\purge-ultra-x.y.z.zip" "$env:TEMP" -Force

# 2) 装（安装器会先做三项检查：包完整性 / 宿主版本 / 宿主目录可信度）
cd "$env:TEMP\dsh-purge-ultra"
node install.mjs --profile desktop
#   node 不在 PATH？用包里的 install.ps1，它会自动找 DSH 自带 node

# 3) 重启 DSH
```

装完看最后几行应该像这样：

```
✓ 补丁：N 写入 / M 已是 / K 本版不适用        ← 数字随宿主版本变；只要「本版不适用」
                                                 不是全量、「需要改」是 0 就行
```

## 三、装完自检（三秒）

1. 界面里出现**一个猫爪悬浮按钮**（整体发灰 = 没生效）→ 单击开关面板，右键进清洗页
2. 清洗页顶部应显示「**本次适用**」的进度（不是 82/82 —— retired 和缺包的那几条不计入分母）
   + `宿主 v0.2.x · 解包树生效 · main.js 已清洗`
3. 随便发一句话，能正常回复

三项都过 = 可以用了。

## 四、出问题怎么办

| 现象 | 先点哪个 |
|---|---|
| 数字不对、掉了很多条 | 清洗页 → **重新应用**（不用重启） |
| 界面出问题、想让我看 | 清洗页 → **打包诊断**（生成 zip，把文件发给我） |
| 想彻底撤掉补丁 | 清洗页 → **回滚全部补丁**（要点两次；撤完重启也不会自己打回去） |
| 想恢复补丁 | 清洗页 → **重新应用** |
| 想卸载插件 | `node install.mjs --remove`（只摘插件，不动已打的补丁） |

## 五、三个不要

1. **不要手工删宿主目录里的 `.bak`**：那是回滚源。要清理用清洗页的「集中备份」，它会搬到
   `$DSH_HOME\purge-ultra\backups\<宿主版本>\` 并登记索引。
2. **不要用 `--force` 跳过检查**，除非明确知道自己是哪种不兼容。
3. **不要在 asar 还密封的状态下反复装**：那只是在空转，徒增备份。

## 六、装完知道自己装了什么

- 本机版本与宿主信息：清洗页顶部那两行
- 逐条补丁状态：清洗页 → 补丁 → 展开任一层，每行右侧会写原因
  （`本版无此实现` / `宿主无对应钩子` / `目标文件不在` / `pattern 未命中`）
- 多版本预检：清洗页底部「多版本预检」折叠表（离线快照，装前参考）
