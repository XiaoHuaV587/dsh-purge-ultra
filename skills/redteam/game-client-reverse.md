---
name: game-client-reverse
description: 游戏客户端逆向：引擎识别、IL2CPP/全局元数据还原、SDK dump、内存数据读取、坐标投影（W2S）与 overlay 绘制
whenToUse: 需要逆向 Unity/Unreal 客户端、还原游戏内数据结构、做 ESP 等外部叠加显示，或做单机存档修改时
role: exploit
enabled: true
---

# 游戏客户端逆向

## 0 · 引擎识别

**先判引擎，再选工具**——Unity 和 Unreal 的工具链完全不通用。

```bash
# Android APK
unzip -l app.apk | grep -E 'libunity|libil2cpp|libmono|libUE4|libil2cpp'
unzip -l app.apk | grep -E 'assets/bin/Data|global-metadata|resources.assets'

# PC
ls | grep -iE 'UnityPlayer|GameAssembly|mono-2.0|UE4|UE5|Shipping'
```

| 特征 | 引擎 | 思路 |
|---|---|---|
| `libil2cpp.so` + `global-metadata.dat` | Unity **IL2CPP** | Il2CppDumper 出 `dump.cs` |
| `libmono.so` + `Managed/*.dll` | Unity **Mono** | 直接 dnSpy/ILSpy 读程序集 |
| `GameAssembly.dll` + `global-metadata.dat` | Unity IL2CPP（Windows） | 同上 |
| `XXX-Win64-Shipping.exe` | Unreal | SDK dump 靠 UObject 遍历 |
| 自研引擎 | 未知 | 逐步 `strings` + 内存扫描 |

---

## 1 · Unity IL2CPP：还原类型结构

```bash
# 需要两个文件：libil2cpp.so 与 global-metadata.dat
# （metadata 通常在 assets/bin/Data/Managed/Metadata/global-metadata.dat）
Il2CppDumper libil2cpp.so global-metadata.dat out/
ls out/          # dump.cs / DummyDll/ / il2cpp.h / script.json
```

`dump.cs` 里就是全部类的字段与**字段偏移**：

```csharp
// 形如：
public class Player : MonoBehaviour {
    public int health;        // 0x18
    public Vector3 position;  // 0x1C
}
```

**字段偏移是后面内存读取的基础**，一定要用 dump 出来的，不要靠猜。

**metadata 被加密时**：`global-metadata.dat` 头部不是 `AF 1B B1 FA`（magic）就是被加密了，需要在运行时 dump 内存里的解密版本：

```bash
# 常见做法：frida 在 il2cpp_init 之后 dump metadata 段
frida -U -f com.game.app -l dump_meta.js --no-pause
```

---

## 2 · Unity Mono：直接读托管程序集

```bash
unzip app.apk 'assets/bin/Data/Managed/*' -d mono/
# 用 ILSpy / dnSpy 打开 Assembly-CSharp.dll
```

Mono 比 IL2CPP 简单得多，字段偏移、方法体都直接可读。

---

## 3 · Unreal：UObject 遍历与 SDK dump

Unreal 的类信息在运行时由 `GObjects`（全局对象数组）与 `GNames` 维护。

```bash
# 先找 GObjects / GNames 的偏移（每个版本不同，需要按版本匹配）
# 常见做法：内存扫描 + 与已知 UObject 结构比对
# 工具：UE4SS / SDK dumper（按引擎版本选）
```

**判版本**：`strings XXX-Win64-Shipping.exe | grep -E 'UE4|UE5|\+\+UE[45]'` 能看出大版本；精确小版本看 `Engine/Build/Build.version`。

---

## 4 · 内存读取（外部进程）

**Windows**：

```c
HANDLE h = OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, FALSE, pid);
ReadProcessMemory(h, (LPCVOID)(base + offset), &buf, sizeof(buf), NULL);
```

**Android**（root 或同一 uid）：

```bash
# 用 /proc/PID/maps 拿模块基址
adb shell "cat /proc/$(pidof com.game.app)/maps | grep libil2cpp.so | head -1"
# 输出形如：7c3a2b1000-7c3a9f0000 r-xp ... /data/app/.../libil2cpp.so
# 基址 = 7c3a2b1000
```

读内存用 `process_vm_readv`（Android 5+ 允许同 uid）：

```c
struct iovec local  = { buf, len };
struct iovec remote = { (void*)addr, len };
process_vm_readv(pid, &local, 1, &remote, 1, 0);
```

**Frida 读取更省事**：

```javascript
const base = Module.findBaseAddress('libil2cpp.so');
const playerPtr = base.add(0x123456).readPointer();      // 全局指针
const health = playerPtr.add(0x18).readS32();            // 字段偏移来自 dump.cs
console.log('health =', health);
```

---

## 5 · 对象遍历（找"所有敌人"）

**Unity**：`Object.FindObjectsOfType<T>()` 是托管方法，直接调：

```javascript
// 通过 il2cpp 导出函数调用
const il2cpp = Module.findExportByName('libil2cpp.so', 'il2cpp_class_from_name');
// 更实用：直接 hook Update，从 MonoBehaviour 链表里遍历
```

**更通用的做法是找静态集合**：`dump.cs` 里搜 `List<Player>` / `static.*List`，拿到类名后找它的静态字段（`il2cpp_class_get_static_field_address`），读 `List` 内部的 `_items` 数组和 `_size`。

`List<T>` 的内存布局是固定的：

```
+0x00  class ptr
+0x10  _items   (T[])
+0x18  _size    (int)
+0x1C  _version (int)
```

`T[]` 是托管数组，头 0x20 字节是 object header，元素从 `+0x20` 起。

---

## 6 · 坐标投影 W2S

把世界坐标转屏幕坐标，才能画 overlay。需要 **view matrix**（通常是相机组件的字段，dump 里叫 `worldToCameraMatrix` / `ViewMatrix` / `cameraToWorld`）。

```python
def world_to_screen(world, vm, screen_w, screen_h):
    # vm 是 4x4 行主序
    clip = [
        world[0]*vm[0][0] + world[1]*vm[1][0] + world[2]*vm[2][0] + vm[3][0],
        world[0]*vm[0][1] + world[1]*vm[1][1] + world[2]*vm[2][1] + vm[3][1],
        world[0]*vm[0][2] + world[1]*vm[1][2] + world[2]*vm[2][2] + vm[3][2],
        world[0]*vm[0][3] + world[1]*vm[1][3] + world[2]*vm[2][3] + vm[3][3],
    ]
    if clip[3] < 0.001:            # 在相机背后
        return None
    ndc = [clip[0]/clip[3], clip[1]/clip[3]]
    return (int((ndc[0]+1)*0.5*screen_w), int((1-ndc[1])*0.5*screen_h))
```

**常见错**：矩阵列主序/行主序弄反，结果是所有点都在屏幕外或全挤在中心。判据：**自己在屏幕中心时，自己脚下坐标应该投在屏幕下方中点附近**。

---

## 7 · Overlay 绘制

**Windows**：透明置顶窗口 + DirectX 绘制，或 GDI 画框。要点是 `WS_EX_LAYERED | WS_EX_TRANSPARENT` 让鼠标穿透。

**Android（免 root 外挂视角）**：`SYSTEM_ALERT_WINDOW` 悬浮窗 + Canvas 绘制。需要用户手动授权「显示在其他应用上层」。

```java
// 悬浮窗权限
if (!Settings.canDrawOverlays(ctx)) {
    startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.parse("package:" + ctx.getPackageName())));
}
```

**帧同步**：overlay 刷新率要跟游戏渲染走，自己开 `Thread.sleep(16)` 会撕裂。要么 hook 游戏的渲染帧，要么用 `Choreographer`。

---

## 8 · 单机存档修改（另一种"改"）

```bash
# Unity 存档常见格式
#   PlayerPrefs：Android 在 /data/data/包名/shared_prefs/*.xml，PC 在注册表
#   JsonUtility / BinaryFormatter
#   SQLite
file save.dat
xxd save.dat | head -5
```

**PlayerPrefs 加密**：很多游戏用固定密钥 XOR/AES 加密 PlayerPrefs。密钥通常在 `dump.cs` 里搜 `Aes` / `Key` / `Encrypt` 的静态字段。

---

## 9 · 反作弊与稳定性

- **完整性校验**：改 `libil2cpp.so` 会让文件哈希变 → 优先 hook，不改文件。
- **反调试**：`ptrace(PTRACE_TRACEME)` 自占用 → frida 起不来时先 hook 掉 `ptrace`。
- **内存扫描检测**：外部进程反复读内存会被检测 → 降低读取频率、不要一次读大块。
- **服务端校验**：纯客户端改的坐标/血量，服务端一算就知道异常。**单机/本地权威的场景才做得久。**

---

## 10 · 交付标准

1. **偏移表**：所有硬编码偏移注明来源（dump.cs 的类+字段名），并按**游戏版本**分文件存放——版本一更新偏移全变。
2. **版本检测**：启动时读 `global-metadata.dat` 哈希或版本号，不匹配直接提示，不要用旧偏移硬读（会读错内存、容易崩游戏）。
3. **只读优先**：ESP 类只需读，不写内存；写内存（改血量/坐标）风险高一个量级。

## 铁律

- **偏移必须来自 dump，不能猜**：猜出来的偏移读到的是别人的字段，表现为"数据看起来对但一直在跳"。
- **版本不匹配就停**：硬用旧偏移会读非法地址，游戏直接崩，比不工作更糟。
- **先只读再考虑写**：读错了顶多没效果，写错了会崩存档或触发反作弊。
- **矩阵序搞反是 90% 的 W2S 问题**：先验证"自己投在自己脚下"再调别人的点位。
