---
name: opsec-cleanup
description: 操作安全与痕迹处置：落地物清单、日志与时间戳处理、持久化手法、隧道与代理的匿名性、事后清理与回滚
whenToUse: 演练过程中需要控制噪音、或演练结束需要把落地物清理干净并留存证据
role: internal
enabled: true
---

# 操作安全与痕迹处置

## 0 · 两条原则

1. **清理不等于删除**：删日志本身就是最强的告警信号。正确做法是**记录清楚自己留了什么，按清单回收**。
2. **证据与痕迹是两件事**：证据要留（截图/命令输出），痕迹要清（落地文件/进程）。**别把证据文件留在目标机上**。

---

## 1 · 落地物清单（边做边记）

每做一步就往 `runs/` 追加一行，**做的时候记，不是事后回忆**：

| 时间 | 目标 | 动作 | 落地物路径 | 是否已清理 |
|---|---|---|---|---|
| 10:31 | 10.0.0.5 | 写 SSH 公钥 | `/root/.ssh/authorized_keys` 追加一行 | 否 |

**为什么要这张表**：没有它，演练结束后你无法回答"我到底在人家机器上留了什么"，对方也无法确认是否清干净。

```bash
# 建议直接落成文件，方便最后核对
RUNS=$DSH_HOME/redteam/runs/$(date +%Y%m%d-%H%M).md
echo "| $(date +%H:%M) | TARGET | ACTION | PATH | 否 |" >> "$RUNS"
```

---

## 2 · 常见落地物与回收方式

| 落地物 | 回收 |
|---|---|
| SSH 公钥追加 | 从 `authorized_keys` 删掉那一行（**不要删整个文件**） |
| WebShell | 删文件 + 删对应 `redteam_webshell` 记录 |
| 上传的工具（frp/chisel/nc） | 删二进制 + 杀进程 + 删 pid 文件 |
| cron / 计划任务 | `crontab -l` 对照删除；Windows 用 `schtasks /delete` |
| systemd service | `systemctl disable --now X && rm /etc/systemd/system/X.service` |
| 数据库写入的数据 | 按主键删，或恢复备份（**不能只删一部分**） |
| Redis CONFIG 改动 | 把 `dir`/`dbfilename` 改回原值，删写入的 key |
| Docker 容器 | `DELETE /containers/ID?force=1` |
| 代理/隧道进程 | `pkill -f chisel`，并确认端口已释放 |

**回收后必须验证**：`ss -lntp` 确认端口没了、`ps aux` 确认进程没了、`ls` 确认文件没了。**"我删了"不算，"我确认没了"才算。**

---

## 3 · 日志处理

### 3.1 先搞清楚会留什么

```bash
# Linux
ls /var/log/                     # auth.log / secure / syslog
last -20                         # 登录记录（wtmp）
lastlog                          # 每个账号最后登录
ls -la ~/.bash_history
cat /etc/passwd | grep -E 'sh$'  # 有没有新建账号

# Web 侧
ls /var/log/nginx/ /var/log/apache2/
```

```powershell
# Windows
Get-EventLog -LogName Security -Newest 20
wevtutil qe Security /c:5 /rd:true /f:text
```

### 3.2 处理方式

**演练场景下正确做法是"记录 + 报告"，不是"擦除"**：

- 日志里的记录是**蓝队复盘的依据**，擦了等于剥夺对方的改进机会。
- 真要控制噪音，控制的是**动作本身**（少打、别扫、别爆破），不是事后擦。

**如果明确要求清理**（比如红队对抗赛），也只清**自己的痕迹**，不要动别人的记录，且必须在报告里写明"已清理哪些日志项"。

---

## 4 · 时间戳与文件属性

```bash
# 改 mtime 与 atime（touch -d 指定时间）
touch -d '2026-01-15 09:00:00' /tmp/tool

# 恢复原文件的时间（先记下来）
stat /path/to/file          # 记 Access/Modify
touch -a -d "$(stat -c %x orig)" /path/to/file
```

**注意**：容器/云环境的日志常在外部（CloudTrail / SLS / 审计），本地改时间戳对那边无效。

---

## 5 · 隧道与代理的匿名性

| 手法 | 暴露点 |
|---|---|
| 直连 VPS 反弹 shell | VPS IP 直接暴露，且流量可疑 |
| CDN 前置（Cloudflare） | 好一些，但 SNI/证书仍可见 |
| 域前置（Domain Fronting） | 多数大厂已封 |
| 走目标已有服务（WebShell over HTTP） | 噪音最小，混在正常流量里 |
| 走云函数/Serverless 中转 | IP 干净，但云厂商会记录 |

**最低要求**：**别用自己真实 IP 直连**。至少过一层 VPS，VPS 也不要和任何个人信息关联。

```bash
# 确认出口 IP 不是自己
curl -s https://ifconfig.me
```

---

## 6 · 噪音控制（比清理更有效）

**事前控制 > 事后清理**：

- **扫描降速**：`nmap -T2` 而不是 `-T4`；`--max-rate 100`。
- **别全网段扫**：先确认范围，只打授权的那几个 IP。
- **爆破用喷洒**，且先查锁定策略（见 `ad-attack`）。
- **别用大字典打登录接口**，200 次失败就会触发 WAF。
- **WebShell 交互低频**：每次操作间隔几秒，别脚本化批量请求。
- **不要用会被杀的工具**：mimikatz 未加壳的二进制在很多 EDR 上是硬告警。

---

## 7 · 演练结束的收口清单

```bash
# 逐项确认（每项都要有输出，不能只是"我记得删了"）
echo "== 端口 ==";      ss -lntp | grep -vE ':(22|80|443)\b'
echo "== 进程 ==";      ps aux | grep -E 'chisel|frpc|nc -l|socat' | grep -v grep
echo "== 临时文件 ==";  ls -la /tmp /dev/shm 2>/dev/null | head -20
echo "== 账号 ==";      awk -F: '$3>=1000{print $1}' /etc/passwd
echo "== 计划任务 ==";  crontab -l 2>/dev/null; ls /etc/cron.d/ 2>/dev/null
echo "== SSH key ==";   cat ~/.ssh/authorized_keys 2>/dev/null
```

**每一项都要和 `runs/` 里的清单对得上**：清单里有、现在没了 → 已清理；清单里没有、现在有 → 有问题，要查。

---

## 8 · 交付

1. **落地物清单**（含清理状态），这是演练报告必须附的。
2. **噪音评估**：大概触发了哪些告警、对方多久能发现。这一项对蓝队价值很高。
3. **清理确认记录**：每条回收操作的命令与输出。

## 铁律

- **边做边记**，事后回忆必漏。
- **删日志不是清理**，是最强告警；清理的是自己放进去的东西。
- **回收后必须验证**（端口/进程/文件三条都要看到）。
- **别用真实 IP 直连**。
- **证据文件不留在目标机上**，拿回来存本地。
