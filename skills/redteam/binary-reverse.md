---
name: binary-reverse
description: 二进制逆向：静态反编译、符号与常量恢复、算法与协议还原、校验点定位、脱壳与补丁，覆盖 ELF / PE / APK / 固件
whenToUse: 拿到二进制或 APK 要还原逻辑、定位校验点、还原加密算法、写 patch 或脱壳时
role: exploit
enabled: true
---

# 二进制逆向

## 0 · 先分类，再选工具

| 拿到什么 | 第一步 | 主力工具 |
|---|---|---|
| ELF（Linux） | `file` + `checksec` | Ghidra / r2 / objdump |
| PE（Windows） | `file` + PEiD 查壳 | Ghidra / IDA / x64dbg |
| APK | `unzip -l` 看有无 `lib/*/libil2cpp.so` | jadx（Java 层）+ Frida/IDA（native 层） |
| 固件 | `binwalk -e` | binwalk + Ghidra（指定架构） |

```bash
file ./target
readelf -h ./target | grep -E 'Class|Machine|Type'   # ELF 架构与类型
readelf -d ./target | grep -E 'NEEDED|RPATH'          # 依赖
```

**架构不认识就先问**：`readelf -h` 的 Machine 字段决定反编译器的 processor 选项，选错会得到一堆无效指令。

---

## 1 · 静态快速侦察（五分钟出结论）

```bash
strings -n 6 ./target | head -80                  # 硬编码 URL/key/错误提示
strings -n 6 ./target | grep -iE 'http|key|secret|pass|token|debug|error'
readelf -sW ./target 2>/dev/null | head -40       # 动态符号，没 stripped 时直接看到函数名
objdump -d --no-show-raw-insn ./target | head -60 # 入口附近
```

**Ghidra 无头批量**（不想开 GUI 时）：

```bash
# 需要先装 ghidra，路径按实际改
analyzeHeadless /tmp/ghidra-proj rt -import ./target \
  -postScript ExportDecomp.java -deleteProject 2>&1 | tail -20
```

没有自定义脚本时，r2 更快出反编译：

```bash
r2 -q -c 'aaa; afl' ./target | head -40            # 函数列表
r2 -q -c 'aaa; s main; pdf' ./target | head -80    # 反编译 main
```

---

## 2 · 定位"关键那一段"

逆向的效率取决于**先找到校验点**，不是从头读。

**按字符串反查引用**（最常用）：

```bash
# 找到可疑字符串地址
r2 -q -c 'izz~密码' ./target
# 反查谁引用了它
r2 -q -c 'aaa; axt @ 0x地址' ./target
```

**按 API 反查**（PE/ELF 通用）：

```bash
# 常见的判定入口
strings ./target | grep -iE 'correct|invalid|wrong|success|激活|注册|验证|授权'
```

**按调用图缩小范围**：从 `main` 往下走，关注**有分支且两个分支都通向不同字符串**的函数——那基本就是 `if (check(x)) ok(); else fail();`。

---

## 3 · 算法识别（不重建，先认）

遇到一段看不懂的运算，先比对**魔数**，比逐条读汇编快一个数量级：

| 魔数（十六进制） | 算法 |
|---|---|
| `67452301 efcdab89 98badcfe 10325476` | MD5 |
| `6a09e667 bb67ae85 3c6ef372 a54ff53a` | SHA-256 |
| `9e3779b9` | TEA / XXTEA 的 delta |
| `c66363a5` 等 S-box 首项 | AES |
| `edb88320` | CRC32 |

```bash
# 在二进制里找魔数（小端）
python3 - <<'EOF'
import sys
data = open('target','rb').read()
for name, magic in {
    'MD5': bytes.fromhex('0123456789abcdeffedcba9876543210'),
    'SHA256': bytes.fromhex('67e6096a85ae67bb72f36e3c3af54fa5'),
    'TEA-delta': bytes.fromhex('b979379e'),
}.items():
    i = data.find(magic)
    print(name, hex(i) if i >= 0 else 'not found')
EOF
```

识别出算法后**不要重写实现**，直接调用现成库；逆向的产出是"知道它用什么 + 密钥/IV 从哪来"，不是手抄一遍 AES。

---

## 4 · 动态验证（静态看不懂就让它自己说）

**Frida hook 关键函数**（Android native / Linux 通用）：

```javascript
// hook.js —— 打印入参与返回，不改逻辑
const addr = Module.findBaseAddress('libtarget.so').add(0x12345);
Interceptor.attach(addr, {
  onEnter(args) {
    console.log('[in]', args[0].toInt32(), Memory.readUtf8String(args[1]));
  },
  onLeave(ret) {
    console.log('[out]', ret.toInt32());
  },
});
```

```bash
frida -U -f com.target.app -l hook.js --no-pause
# 桌面/本机进程
frida -n target -l hook.js
```

**x64dbg / gdb 下断**：

```bash
gdb -q ./target
# (gdb) b *0x401000
# (gdb) r arg1 arg2
# (gdb) x/20i $pc
# (gdb) info registers
```

---

## 5 · 协议还原

抓一段真实流量，对着 handler 逐字段对：

```bash
# 本机抓包（Android 走 adb 转发）
adb shell "tcpdump -i any -s0 -w /sdcard/cap.pcap port 443"
adb pull /sdcard/cap.pcap .
```

还原顺序：**长度字段 → magic → 版本 → 命令字 → payload → 校验**。先确定长度字段（通常是前 2/4 字节且值等于包长），其余字段靠改一个字节看服务端反应来定位。

---

## 6 · 脱壳（APK 常见）

```bash
# 判壳
unzip -l app.apk | grep -E 'lib/|assets/'
# 常见特征：libjiagu / libshella / libDexHelper / libmobisec
```

- **整体壳**：用 frida-dexdump 在运行时 dump 解密后的 dex
  ```bash
  pip install frida-dexdump
  frida-dexdump -U -f com.target.app
  ```
- **抽取壳**：需要 hook `OpenCommon`/`DefineClass` 那一层，或用 FART。
- **IL2CPP（Unity）**：不需要脱壳，直接 `Il2CppDumper` 处理 `libil2cpp.so` + `global-metadata.dat` 出 `dump.cs`。

---

## 7 · 打补丁（最后一招）

**不要直接改原文件**——先备份，改副本，记录偏移与原字节：

```bash
cp target target.bak
# 把条件跳转反转：74(JE) → 75(JNE)，或 NOP 掉整段判断
python3 - <<'EOF'
p = 'target'
d = bytearray(open(p,'rb').read())
off = 0x1234          # 从反编译里拿到的地址
print('before:', d[off:off+2].hex())
d[off:off+2] = b'\x90\x90'   # NOP NOP
open(p,'wb').write(d)
println = print('after :', d[off:off+2].hex())
EOF
chmod +x target
```

**补丁后必须验证**：跑一遍原流程，确认目标行为变了且没崩。崩了说明改到了别的指令中间（x86 变长指令，NOP 两个字节不一定对齐）。

---

## 8 · 交付物长什么样

逆向的交付不是"我看懂了"，是这三样：

1. **结论**：校验逻辑在哪（文件+偏移/函数名）、判据是什么（比较什么值）、算法是什么。
2. **可复现的脚本**：hook 脚本或 patch 脚本，别人拿着能跑。
3. **验证记录**：改之前什么样、改之后什么样、证据是什么（截图/命令输出）。

## 铁律

- **先备份再改**，原文件永远不动。
- **能 hook 就别 patch**：hook 可逆、可关、不破坏签名；patch 会改文件哈希，很多校验会因此失败。
- **算法识别优先于逐条读**：认魔数十分钟，读汇编两小时。
- **看不懂就先注入日志**：让程序自己把中间值打出来，比盯着反编译猜快得多。
