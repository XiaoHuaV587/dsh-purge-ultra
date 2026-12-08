---
name: license-analysis
description: 授权校验分析：验证入口定位、校验点映射、本地 verifier 与激活响应还原、机器码绑定与试用限制拆解、补丁策略
whenToUse: 遇到卡密、激活码、机器码绑定、试用到期、订阅档位、功能开关校验时需要还原或绕过校验逻辑
role: exploit
enabled: true
---

# 授权校验分析

## 0 · 先判校验在哪一侧

**这一步决定后面全部工作量**，判错会白干一天。

| 形态 | 特征 | 打点位置 |
|---|---|---|
| **纯本地** | 断网也能用，配置文件里有到期时间/标志位 | 客户端内存或文件 |
| **在线校验** | 断网立刻不可用，或启动时有一次请求 | 响应解析处（不是请求处） |
| **混合** | 联网激活一次，之后本地凭据 | 本地凭据的**验签**处 |
| **服务端强校验** | 每次功能调用都带 token | 只能重放/越权，不能"破解" |

```bash
# 判手段：断网跑一遍
# 能用 → 纯本地或混合；不能用 → 在线
# 再抓包看有没有 /activate /verify /license 请求
```

**铁律**：服务端强校验的情况，客户端改什么都没用——**先确认校验真的在本地**，再动手。

---

## 1 · 定位验证入口

**按字符串反查**（最快）：

```bash
strings -n 5 ./target | grep -iE 'licen|activ|trial|expire|subscri|premium|unlock|invalid|expired|卡密|激活|到期|试用|续费'
```

拿到字符串地址后反查引用：

```bash
r2 -q -c 'izz~expired; axt @ 地址' ./target
```

**按弹窗反查**（Windows 常见）：

- 用 x64dbg 在 `MessageBoxW` 下断，看调用栈往上两层就是校验函数。
- `bp MessageBoxW` → 触发一次"已过期"弹窗 → 栈上的返回地址就是判据点。

**按时间反查**（试用到期类）：

```bash
# 找时间比较：通常和 GetSystemTime / time / GetLocalTime 紧邻
r2 -q -c 'aaa; axt @ sym.imp.time' ./target
```

---

## 2 · 校验点映射

一个完整的授权校验通常有 4–6 个独立判据，**不是一处**：

1. **格式校验**：长度/字符集（`XXXX-XXXX-XXXX-XXXX`）
2. **算法校验**：校验位、CRC、HMAC
3. **签名校验**：公钥验签（最难绕过，改不了私钥）
4. **绑定校验**：机器码/硬盘序列号/MAC
5. **时间校验**：到期时间、试用天数、首次运行时间
6. **功能开关**：档位判断（basic/pro/enterprise）

**做法**：在反编译里搜所有 `if (校验) { 放行 } else { 拒绝 }`，列成表：

| # | 偏移 | 判据 | 输入来源 | 绕过方式 |
|---|---|---|---|---|
| 1 | 0x4012a0 | `len == 19` | 用户输入 | 无需绕（满足即可） |
| 2 | 0x4013c0 | `crc32(key) == 0x8f2a` | 用户输入 | keygen 算 |
| 3 | 0x401a80 | `verify(pubkey, data, sig)` | 内嵌公钥 | **改不了**，只能改**调用点** |
| 4 | 0x402100 | `machine_id == lic.machine` | 本机 | patch 跳过 |
| 5 | 0x402880 | `now < expire` | 系统时间 | patch 或改时间 |

**只列一张这样的表，才能判断"能不能打"**——有签名校验时，改算法没用，只能改判据的**消费点**。

---

## 3 · 签名校验怎么处理

`verify()` 返回 bool，调用方写了 `if (!verify(...)) exit(1)`。

**不要**试图伪造签名（没有私钥）。**要**改调用点：

```
; 原始
call verify_license
test al, al
jz   loc_fail        ; al==0 就跳失败

; 补丁：把 jz 改成 jmp（无条件跳过失败），或改成 jnz（反转）
0F 84 xx xx xx xx    →    E9 xx xx xx xx 90    (jz → jmp)
```

字节数必须对齐，改完 `jz` 少一个字节要补 `nop`。

**注意**：有些程序会二次校验（`verify` 的结果存起来，在别的地方再判一次）。搜 `verify_license` 的**所有** `xr`/`axt` 引用，逐个改。

---

## 4 · 机器码绑定

```bash
# 机器码从哪来：搜这些 API
# Windows: GetVolumeInformationW / GetAdaptersInfo / wmic csproduct
# Linux:   /etc/machine-id / blkid / dmidecode
# Android: Settings.Secure.ANDROID_ID / Build.SERIAL
```

**两种打法**：

- **改机器码**：hook 取机器码的函数，返回授权文件里的那个值。适合"别人的授权文件，我要在本机用"。
- **改比对**：把 `memcmp(machine, lic.machine, n)` 直接返回 0。适合"我有合法授权，只想换机"。

Frida hook 示例：

```javascript
// 把机器码读取函数替换成固定值
const p = Module.findExportByName('target.exe', 'GetVolumeInformationW');
if (p) {
  Interceptor.replace(p, new NativeCallback(function(a, b, c, d, e, f, g, h) {
    if (d) Memory.writeUtf8String(d, 'ABCD-1234');
    return 1;
  }, 'int', ['pointer','pointer','pointer','pointer','pointer','pointer','pointer','pointer']));
}
```

---

## 5 · 时间校验

**最简单的绕过是改系统时间**，但很多程序会判"时间回拨"：

```bash
# 判据：当前时间 < 上次运行时间 → 判定异常
# 破解：把记录上次运行时间的文件改成过去的时间，或直接删掉（触发首次运行）
```

**改程序逻辑**：把 `now < expire` 改成比较常量：

```
; 原始
call time
cmp  eax, [expire]
jbe  loc_ok

; 补丁：直接跳 ok
jmp  loc_ok
```

**注意**：时间校验常有 SHA/HMAC 保护（`expire` 与签名绑在一起），这种情况要同时改签名校验点。

---

## 6 · 在线激活响应

激活流程：`POST /activate {key, machine}` → `{token, expire, sig}` → 本地存下来。

**打点位置是响应解析**，不是请求：

```bash
# 抓包看响应结构
# 然后用 Frida hook 解析函数，或直接改本地存的 token 文件
```

**本地凭据通常是签名的**（`sig = HMAC(secret, token+machine)`），改 token 不改 sig 会验签失败。所以要找**验签点**再改。

**可以打的**：
- 验签结果被直接当 bool 用 → 改调用点
- 离线宽限期：断网 N 天内不验签 → 只要不联网就一直能用（这不是破解，是设计缺陷）

---

## 7 · 功能开关（订阅档位）

档位判断通常是 `switch(tier)` 或 `if (tier >= PRO)`。**这类最好打**，因为不涉及签名：

```bash
# 搜字符串
strings ./target | grep -iE 'basic|pro|enterprise|premium|tier|plan|edition'
# 找到比较常量后直接改
#   cmp eax, 1     (basic)
#   →
#   mov eax, 3     (enterprise)  —— 或直接改成无条件跳转
```

---

## 8 · 交付物

1. **校验点表**（上面那张），每行一个偏移 + 判据 + 打法。
2. **补丁脚本**：`python3 patch.py target` 直接改好，记录原字节。
3. **验证记录**：改前什么行为、改后什么行为。
4. **做不到的部分明说**：服务端强校验的部分写清楚"此路不通"，不要含糊。

## 铁律

- **先判校验在不在本地**。服务端强校验改客户端是白工。
- **有签名就不要伪造**，改判据消费点。
- **改调用点要改全部**，一个函数常有多处引用。
- **先备份**，并且记录每个改动偏移的原字节，方便回滚。
- **别把"能跑"当成"破解成功"**：试用版功能跑通但仍有水印/限制的情况很常见，逐项验证。
