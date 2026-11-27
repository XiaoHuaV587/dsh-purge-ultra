# 给 AI 的安装说明

## 一句话

```bash
node install.mjs
```

Windows 上如果没有 `node`（`CommandNotFoundException`），用这个，它会自己找 DSH 自带的 node：

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1
```

## 它会做什么

1. 找 `DSH_HOME`（`~/.dsh` 或 `%USERPROFILE%\.dsh`）
2. **自动探测要装到哪个 profile**：扫 `profiles/*`，挑 bundles 里含 `@deepseek-ai/dsh-base` 的那个；多个候选时优先“已装过本插件”且最近修改的。也可以 `--profile desktop` 指定
3. 复制插件到 `<DSH_HOME>/plugins/dsh-purge-ultra`
4. 在该 profile 的 `package.json` 里写 `link` 依赖 + bundle 行；如果原来指向别的版本目录，会提示已改指向
5. 建 `node_modules` 软链（Windows 无权限时降级 junction）
6. 调 `applyPatches()` 打宿主补丁，版本自适应，认不出的条目跳过

## 装之前

```bash
node install.mjs --dry-run        # 只看计划，不写任何文件
```

先看它选的 profile 对不对。选错了加 `--profile <名字>`。

## 装之后看三件事

| 检查 | 正常值 |
|---|---|
| 补丁写入 | 几十条，跟宿主版本有关 |
| 语法损坏 | 0；非 0 立刻 `--remove` |
| profile bundles | 多出 `purge-ultra` |

## 卸载

```bash
node install.mjs --remove          # 摘 profile，不动宿主补丁
node bin/purge-ultra.js --revert    # 回滚宿主补丁（用 .bak 还原）
```

## 已装过旧版本

直接跑新版的 `install.mjs`，它会把 profile 里的 `link` 改指向新目录。
旧目录不会自动删除，确认新版能用之后自己删。

## 支持的宿主

实测 0.2.1-rc.5 / 0.2.2-rc.1 / 0.2.2-rc.5。0.2.3-alpha.2 在版本窗口（≤0.2.2）之外，安装器会拦，不建议 --force。
补丁带版本变体：老版本走原 pattern，新版本走追加变体。
