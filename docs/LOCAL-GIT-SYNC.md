# 本地 GitHub 直连工作流

本机可直接与 GitHub 通信，提交、推送全部在本地完成，无需切换云主机。

## Git 环境

独立安装最新版 Git for Windows（位于 `C:\Program Files\Git`，已加入系统 PATH），同步脚本默认调用它。Flutter 自带的旧版 MinGit 保留在原目录、不做改动，两者互不影响。

## 凭据

凭据由 Git Credential Manager 保存在 Windows 凭据库中，`git push` 时自动读取，无需手动输入令牌。令牌不写入代码或仓库配置；如需更换，在 GitHub 的 Personal access tokens 页面管理。

## 同步脚本

仓库外层目录提供 `git-sync.ps1`：

| 命令 | 作用 |
|---|---|
| `.\git-sync.ps1 -Message "提交说明"` | 暂存全部改动并提交，随后尝试推送 |
| `.\git-sync.ps1 -Retry` | 网络恢复后补推所有未推送的提交 |
| `.\git-sync.ps1 -Status` | 查看本地与远程的差距 |

## 断网处理

本地提交不依赖网络。连不上 GitHub 时，提交会安全留在本地，脚本会提示有多少个提交待推送；网络恢复后执行 `.\git-sync.ps1 -Retry` 即可补推，不会丢失任何改动。
