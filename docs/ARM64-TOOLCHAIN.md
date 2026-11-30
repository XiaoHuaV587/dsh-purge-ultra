# 演练台 arm64 工具链梳理（dsh-go 手机端）

本文只讲**手机 dsh-go 里演练台外部工具能不能跑、怎么放**，不涉及插件自身的补丁。

## 1. 运行环境与能力边界

| 项 | 实际情况 | 影响 |
| --- | --- | --- |
| 架构 | linux arm64（aarch64），proot Ubuntu 24.04 | 只能跑 arm64 二进制，amd64/x86 直接报执行格式错误 |
| 权限 | 无 root，普通用户态 | 拿不到原始套接字、CAP_NET_RAW、网络命名空间 |
| 运行时 | Node 24、pnpm、Python3、tar/gzip | 纯 Python 工具、Go 单文件二进制可直接用 |
| 解压 | 有 tar/gzip，无 unzip | .zip 用 Python 解，或直接下 tar.gz |
| 存储 | `/sdcard`，下载在 `/sdcard/Download` | 工具可从这里拷进 `$DSH_HOME/redteam/toolkit` |

**三条硬边界：**
1. 二进制必须是 `linux/arm64`（也叫 `aarch64`），文件名带 `amd64/x86_64` 的不能用。
2. 需要内核配合的能力（raw socket、改 iptables、建网卡）在 proot 无 root 下做不了。
3. 现有的 `scripts/redteam-setup.sh` 下载地址写死 `linux_amd64`，**手机上不要直接跑**，否则下回来的全是跑不了的 amd64 文件。

## 2. 工具逐项可用性

### 2.1 可直接用（用户态，选 arm64 构建即可）

| 工具 | 类型 | arm64 来源 | 说明 |
| --- | --- | --- | --- |
| nuclei | Go 单文件 | 官方 release 的 `linux_arm64` | 模板探测走普通 HTTP，不依赖 root |
| httpx / dnsx | Go 单文件 | ProjectDiscovery `linux_arm64` | 存活探测、DNS 均为用户态 |
| subfinder | Go 单文件 | 官方 `linux_arm64` | 被动枚举，纯出网请求 |
| ffuf | Go 单文件 | 官方 `linux_arm64` | 目录爆破走 HTTP |
| fscan / gogo / suo5 | Go 单文件 | 各自 release 的 arm64 包 | 综合扫描，端口部分走 connect |
| frpc / chisel | Go 单文件 | 官方 `linux_arm64` | 隧道客户端，主动外联，无需 root |
| sqlmap / dirsearch | 纯 Python | pip 安装 | 与架构无关，解释执行 |
| impacket | 纯 Python 库 | pip 安装 | secretsdump 等入口纯 Python，可用 |

### 2.2 功能受限（能装，但部分能力被无 root 砍掉）

| 工具 | 受限点 | 手机上的用法 |
| --- | --- | --- |
| nmap | 默认 SYN 扫描（`-sS`）需要 raw socket | 用 TCP connect 扫描 `nmap -sT`，服务识别 `-sV` 一般可用 |
| ksubdomain | 高速无连接模式依赖 raw socket | 走普通解析模式，速度慢但能出结果 |
| hping / 自定义发包 | 完全依赖 raw socket | 不建议在手机上使用 |

### 2.3 基本不可用

| 工具 | 原因 |
| --- | --- |
| masscan | 自造高速发包，强依赖 raw socket，无 root 无法工作 |
| ligolo-ng（TUN 模式） | 需要建 tun 网卡和路由，proot 内无此权限 |
| 任何需要 iptables / 网络命名空间的工具 | 内核操作，proot 隔离层不提供 |

> 上表基于环境能力推断。个别工具在具体版本上的表现，请到终端实跑一次确认，不要只看面板的可用性标记。

## 3. 安装方式（三种，按顺手程度选）

**方式 A：apt / pip（环境能联网时最省事）**
```bash
apt update && apt install -y nmap
pip install sqlmap impacket
```
apt 源里的包天然匹配 arm64，不用自己挑架构。

**方式 B：手动放 arm64 二进制**
1. 在能联网的设备下载对应 `linux_arm64` 包，放到 `/sdcard/Download`；
2. 手机终端里拷进工具箱并加执行权限：
```bash
mkdir -p "$DSH_HOME/redteam/toolkit/nuclei"
tar -xzf /sdcard/Download/nuclei_*_linux_arm64.tar.gz -C "$DSH_HOME/redteam/toolkit/nuclei"
chmod +x "$DSH_HOME/redteam/toolkit/nuclei/nuclei"
```

**方式 C：在「环境适配」面板填路径**
打开 purge-ultra → 环境适配，把工具的绝对路径填进对应项，或选整包文件夹自动分配。判定逻辑见 `lib/redteam/platform-config.js`。

## 4. 放好后怎么验证

```bash
# 确认架构正确（应输出 ARM aarch64 字样，而不是报错）
file "$DSH_HOME/redteam/toolkit/nuclei/nuclei"
# 实跑一次，能打印版本/帮助即链路通
"$DSH_HOME/redteam/toolkit/nuclei/nuclei" -version
```

## 5. 已知的工程缺口（供后续迭代，不在本次改动范围）

- `redteam-setup.sh` 写死 amd64，没有按 `uname -m` 分流 arm64；
- `skill-availability.js` 的 `toolkitBins` 只索引 `.exe/.cmd/.bat`，Linux 无扩展名二进制不会被索引，Linux 侧主要靠 PATH 与 config 路径识别。

这两项要不要改、何时改，由用户决定，本次仅做梳理，不擅自修改脚本逻辑。
