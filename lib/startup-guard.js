/**
 * 启动健康守卫（P0）
 *
 * 解决的问题：点「应用」之后宿主如果起不来（补丁写坏了、插件导入失败、宿主崩溃），
 * 现状是**没有任何自动兜底** —— 只能靠人回忆"刚才点了应用"再去手动 --revert。
 * 2026-11-26 那次桌面版起不来就是这条路。
 *
 * 机制（不引入依赖、不改宿主）：
 *   1. 每次「应用」成功后写一个标记文件：<DSH_HOME>/purge-ultra/pending-apply.json
 *      （记录 token / 时间 / 当时宿主 pid / 宿主 exe / 宽限期）。
 *   2. 同时 spawn 一个脱离父进程的看门狗（本文件 --watch 模式）。
 *   3. 宿主正常起来后，插件在自己的 apply() 里调用 disarm() 删掉标记 —— 这就是"启动成功"的凭据。
 *   4. 看门狗循环：原宿主 pid 还活着 = 用户还没重启，继续等（不会误杀正在跑的会话）；
 *      pid 没了 = 重启发生了，再等 graceMs（默认 4 分钟）看新宿主有没有 disarm；
 *      到点还没有 → 执行 purge-ultra --revert，写进 guard-revert.json，并把宿主重新拉起来。
 *
 * 硬上限：整个过程最多 hardCapMs（默认 60 分钟）；宿主 pid 一直活着就一直不动作。
 * 安全阀：PURGE_ULTRA_GUARD_DRY=1 时只记录不执行，用于验证链路。
 *
 * 进程身份：宿主是 Electron，主进程和 renderer/gpu/utility 共用同一个镜像路径，
 * 所以「镜像路径相同」不能当身份判据。标记里额外记 hostArgvMarker（argv 指纹），
 * 判断「还是不是原来那个进程」时优先用它。
 */
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

/** @typedef {{ v: number, token: string, at: number, label?: unknown, surface?: unknown, hostPid?: number | null, hostExe?: string, hostArgvMarker?: string, aiBase?: string, graceMs?: number, hardCapMs?: number, attempts?: number }} GuardMarker */
/** @typedef {{ pid?: number, exe?: string, argvMarker?: string }} GuardIdentity */
/** @typedef {{ pid: number, exe: string, argvMarker: string, at: number }} WatchdogRecord */
/** @typedef {{ ok: true, value: string } | { ok: false, err: string }} CmdlineProbe */
/** @typedef {{ ok: boolean, skipped?: boolean, dry?: boolean, why?: string, status?: number | null, stdout?: string, stderr?: string }} RevertResult */

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const MARKER_NAME = "pending-apply.json";
export const RECORD_NAME = "guard-revert.json";
export const LOG_NAME = "guard-log.jsonl";
export const DEFAULT_GRACE_MS = 240000;
export const DEFAULT_HARD_CAP_MS = 3600000;

/* 状态目录必须是一个能落地的绝对路径：dshHome 来自环境变量/参数，
   带 .. 或写成相对路径时，标记、日志、备份会落到意料之外的位置。
   不强制限定在用户目录下（有人就是把 DSH_HOME 放在别的盘），但必须绝对且不含上跳。

   注意顺序：必须在 **path.resolve 之前**校验原始输入。
   以前 guardDir 先 resolve 再交给 assertSafeDir，而 resolve 会把 `..` 折叠掉、
   把相对路径补成绝对 —— 两条判据永远为假，等于没有校验。
   实测 `..\..\evil` 会落到工作目录之外，`relhome` 跟着 cwd 走。 */
/** @param {unknown} rawDir
 * @param {string} label */
function assertSafeDir(rawDir, label) {
  const raw = String(rawDir || "").trim();
  if (!raw) throw new Error(`${label} 不能为空`);
  if (!path.isAbsolute(raw)) throw new Error(`${label} 不是绝对路径：${raw}`);
  /* 逐段看原始输入，不经过 resolve */
  const segs = raw.replace(/[\\/]+/g, "/").split("/");
  if (segs.some((s) => s === "..")) throw new Error(`${label} 含路径上跳：${raw}`);
  return path.normalize(raw);
}

/** @param {unknown} dshHome */
export function guardDir(dshHome) {
  const raw = String(dshHome || "").trim();
  if (!raw) throw new Error("guardDir: dshHome 不能为空");
  const abs = assertSafeDir(raw, "DSH_HOME");
  const dir = path.join(abs, "purge-ultra");
  return assertSafeDir(dir, "purge-ultra 状态目录");
}

/** @param {unknown} dshHome */
export function markerPath(dshHome) {
  return path.join(guardDir(dshHome), MARKER_NAME);
}

/* 三态读取：读不出内容 ≠ 文件不存在。
   以前统一返回 null，于是「标记损坏」和「没有标记」变成同一件事，
   disarm 会把坏标记当无主标记删掉，守卫就这样被静默解除。 */
/** @param {string} fp */
function readJsonState(fp) {
  let raw;
  try {
    raw = fs.readFileSync(fp, "utf8");
  } catch (e) {
    if (e && /** @type {{ code?: string }} */ (e).code === "ENOENT") return { state: "absent" };
    return { state: "unreadable", err: String((e && /** @type {{ message?: string }} */ (e).message) || e) };
  }
  try {
    const value = JSON.parse(raw);
    return { state: "ok", value };
  } catch {
    return { state: "corrupt", raw: String(raw).slice(0, 200) };
  }
}

/* 兼容旧调用点：只要「能解析出来的对象」，其余一律 null。 */
/** @param {string} fp */
function readJson(fp) {
  const st = readJsonState(fp);
  return st.state === "ok" ? st.value : null;
}

/** @param {string} fp
 * @param {unknown} value */
function writeJsonAtomic(fp, value) {
  const dir = path.dirname(fp);
  fs.mkdirSync(dir, { recursive: true });
  /* Date.now() 同毫秒会撞车，加随机后缀；写入或 rename 失败要清掉 tmp，
     否则并发 arm 会在状态目录里堆几百个孤儿文件。 */
  const tmp = fp + ".tmp-" + process.pid + "-" + randomBytes(4).toString("hex");
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, fp);
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch { /* 清理失败不影响主流程 */ }
  }
}

/* 日志单行不许无限长：label 之类的外部字符串进来要截断，否则一行能写到几百 KB。 */
const LOG_FIELD_MAX = 200;
/** @param {unknown} v */
function clip(v) {
  if (v === null || v === undefined) return v;
  if (typeof v === "number" || typeof v === "boolean") return v;
  const s = String(v);
  return s.length > LOG_FIELD_MAX ? s.slice(0, LOG_FIELD_MAX) + "…" : s;
}

/** @param {unknown} dshHome
 * @param {Record<string, unknown>} record */
function appendLog(dshHome, record) {
  try {
    /** @type {Record<string, unknown>} */
    const safe = {};
    for (const [k, v] of Object.entries(record || {})) safe[k] = clip(v);
    const fp = path.join(guardDir(dshHome), LOG_NAME);
    fs.appendFileSync(fp, JSON.stringify(safe) + "\n", "utf8");
  } catch { /* 日志写不进去不影响守卫生效 */ }
}

/** @param {unknown} dshHome
 * @returns {GuardMarker | null} */
export function readPending(dshHome) {
  let fp;
  try {
    fp = markerPath(dshHome);
  } catch {
    return null;
  }
  const st = readJsonState(fp);
  if (st.state !== "ok") return null;
  const marker = st.value;
  return marker && marker.token ? marker : null;
}

function newToken() {
  return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
}

/* 宿主是 Electron：主进程和 renderer/gpu/utility 是同一个镜像路径，
   只有 argv 能区分。挑 argv 里能唯一定位「这个宿主实例」的片段做指纹。 */
/** @param {unknown} argv */
export function argvMarkerOf(argv) {
  const joined = (Array.isArray(argv) ? argv : []).join(" ");
  if (!joined) return "";
  const pats = [
    /(?:^|\s)(--user-data-dir=(?:"[^"]*"|\S+))/i,
    /(?:^|\s)((?:\S*[\\/])?dsh-desktop-host[\\/][^\s"]+)/i,
    /(?:^|\s)((?:\S*[\\/])?dsh-subprocess-local[\\/][^\s"]+)/i,
    /(?:^|\s)((?:\S*[\\/])?dsh[\\/]lib[\\/]index\.js)/i,
  ];
  for (const re of pats) {
    const m = re.exec(joined);
    if (m && m[1]) return m[1].replace(/"/g, "");
  }
  /* 兜底：把 --type= 之类的次要参数剔掉，留下主参数 */
  const main = (Array.isArray(argv) ? argv : []).slice(1).filter((a) => a && !/^--(type|lang|no-sandbox|enable-)/.test(a));
  return main.length ? main.join(" ") : "";
}

/* 身份字段不能套 clip()：截断后 arm 存的是截断值、boot 传的是原始值，
   两侧不对称 → 永远 argv-mismatch → 守卫撤不掉 → 正常启动也被回滚。
   超长就改成定长摘要，两侧同源计算，长度恒定且不失配。 */
const IDENTITY_MAX = 200;
/** @param {unknown} s */
function identityOf(s) {
  const v = String(s === null || s === undefined ? "" : s);
  if (v.length <= IDENTITY_MAX) return v;
  return "sha256:" + createHash("sha256").update(v).digest("hex").slice(0, 32);
}

/** @param {unknown} v
 * @param {unknown} fallback */
function toSafePid(v, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return Number(fallback) > 0 ? Number(fallback) : null;
  return Math.floor(n);
}

/** 应用成功后武装：写标记。返回标记对象（失败返回 null，绝不抛）。 */
/* 最近一次 arm 失败的原因（供上层区分「武装成功」和「静默没武装」）。
   以前 arm 失败只写日志、调用方拿到 null 也不知道为什么。 */
let lastArmFailure = "";
export function lastArmError() {
  return lastArmFailure;
}

/** @param {unknown} dshHome
 * @param {Partial<GuardMarker> & Record<string, unknown>} [meta]
 * @returns {(GuardMarker & { watchdog?: boolean }) | null} */
export function arm(dshHome, meta = {}) {
  if (!dshHome) { lastArmFailure = "no-dsh-home"; return null; }
  lastArmFailure = "";
  const m = meta && typeof meta === "object" ? meta : {};
  /* aiBase 会原样进 argv（回滚时拼成 `--revert --ai-base <路径>`）。
     相对路径在这里就拒掉，别等 grace 到期、跑 runRevert 才说 bad-ai-base ——
     那时用户已经在等宿主重启了，错误来得太晚。 */
  const aiBaseRaw = String(m.aiBase || "");
  if (aiBaseRaw && !path.isAbsolute(aiBaseRaw)) {
    lastArmFailure = "bad-ai-base";
    return null;
  }
  const marker = {
    v: 2,
    token: newToken(),
    at: Date.now(),
    label: clip(m.label || ""),
    surface: clip(m.surface || ""),
    hostPid: toSafePid(m.hostPid, process.pid),
    /* hostExe 空串会让 sameHostProcess() 与 markerBelongsTo() 直接放行，
       等于关掉 pid 复用保护。调用方没给就退回当前进程的 execPath，别再写空。 */
    hostExe: String(m.hostExe || process.execPath || ""),
    /* Electron 下 exe 路径没有区分度，argv 指纹才是身份。
       这里走 identityOf 而不是 clip：超长要变成定长摘要，不能截断。 */
    hostArgvMarker: identityOf(m.hostArgvMarker !== undefined ? m.hostArgvMarker : argvMarkerOf(process.argv)),
    /* 这只守卫负责哪个宿主：回滚时据此把 --ai-base 传回去，
       否则 --revert 会扫全机所有 DSH 安装，把生产宿主一起回滚掉。 */
    aiBase: String(m.aiBase || ""),
    graceMs: Number(m.graceMs) > 0 ? Math.min(Number(m.graceMs), DEFAULT_HARD_CAP_MS) : DEFAULT_GRACE_MS,
    hardCapMs: Number(m.hardCapMs) > 0 ? Number(m.hardCapMs) : DEFAULT_HARD_CAP_MS,
  };
  /* graceMs 不能超过 hardCapMs，否则硬上限先到期，永远等不到回滚。 */
  if (marker.graceMs > marker.hardCapMs) marker.graceMs = marker.hardCapMs;
  try {
    writeJsonAtomic(markerPath(dshHome), marker);
    appendLog(dshHome, { at: new Date().toISOString(), event: "arm", token: marker.token, label: marker.label, pid: marker.hostPid });
    return marker;
  } catch (e) {
    lastArmFailure = String((e && /** @type {{message?: string}} */ (e).message) || e);
    try {
      appendLog(dshHome, { at: new Date().toISOString(), event: "arm-fail", err: lastArmFailure });
    } catch { /* 状态目录不可写时 appendLog 也会失败 */ }
    return null;
  }
}

/* 身份比对：把 exe 归一成可比较的形式（去掉 \\?\ 前缀、统一大小写、走 realpath 去掉符号链接）。 */
/** @param {unknown} fp */
function normalizeExe(fp) {
  let s = String(fp || "").trim();
  if (!s) return "";
  s = s.replace(/^"+|"+$/g, "").trim();
  if (!s) return "";
  /* UNC 长路径前缀要单独处理，否则 "\\?\UNC\srv\share\x" 会被当成相对路径解到 cwd 下。 */
  if (/^\\\\\?\\UNC\\/i.test(s)) s = "\\\\" + s.slice(8);
  else if (/^\\\\\?\\/.test(s)) s = s.slice(4);
  /* 相对路径跟着 cwd 走，两个进程 cwd 不同就永远比不上；不如明确当作「未知」。
     POSIX 绝对路径（/opt/node/bin/node）必须认：以前只认 Windows 盘符/UNC，
     normalizeExe 在 Linux/macOS 恒返回 ""，sameExe 恒 false —— 守卫撤不掉、
     宽限期后把健康宿主回滚掉，revert 后也永不重启宿主。 */
  if (!/^[a-zA-Z]:[\\/]/.test(s) && !/^\\\\/.test(s) && !s.startsWith("/")) return "";
  /** @type {string[]} */
  const candidates = [];
  try {
    candidates.push(fs.realpathSync(s));
  } catch { /* 文件不在就按字面比 */ }
  try {
    candidates.push(fs.realpathSync.native(s));
  } catch { /* 同上 */ }
  candidates.push(s);
  for (const c of candidates) {
    if (c) return path.resolve(c).toLowerCase();
  }
  return "";
}

/** @param {unknown} a
 * @param {unknown} b */
function sameExe(a, b) {
  const na = normalizeExe(a);
  const nb = normalizeExe(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  /* 长短路径（8.3）写法不同：比 inode，同一文件必相等。 */
  try {
    const sa = fs.statSync(na);
    const sb = fs.statSync(nb);
    return sa.dev === sb.dev && sa.ino === sb.ino && sa.ino !== 0;
  } catch {
    return false;
  }
}

/* 标记是不是「上一个实例」写的：写标记的时刻早于本进程启动，就说明本进程是重启后的新进程。
   重启时旧 pid 常常还没退干净（托盘重启、Electron 子进程拖尾），
   只看「原 pid 还活着」会把成功启动判成没启动，然后被看门狗回滚。 */
/** @param {GuardMarker} marker */
function isMarkerFromPreviousInstance(marker) {
  const at = Number(marker && marker.at) || 0;
  if (!at) return false;
  const myStart = Date.now() - Math.round(process.uptime() * 1000);
  /* 余量要小：重启链路是 kill→sleep(500)→relaunch，marker.at 到新进程创建
     只隔 0.5~1.7s。留 2 秒会把「旧进程赖死 + 新进程已起」这个本该放行的场景
     误判成拒绝，然后 4 分钟后回滚。200ms 只吸收时钟抖动。 */
  return at < myStart - 200;
}

/**
 * 这个标记是不是「当前这个进程」挂的。
 *
 * 多宿主共用一个 .dsh 时，网页端先起来会跑到这里把桌面端的标记删掉，
 * 桌面端随后起不来就再也不会自动回滚。所以 disarm 必须先核对身份。
 *
 * 判定顺序（严格优先）：
 *   1. 标记坏了/没有 token → 拒绝（不知道是谁的，就不许动）
 *   2. argv 指纹两边都有 → 不同就拒绝；相同再看 pid 是否被别人占着
 *   3. exe 两边都有 → 不同就拒绝
 *   4. 只有 pid → pid 相同放行；原 pid 已死放行（宿主已经退出了，别卡死）
 *   5. 完全没身份信息（v1 老标记）→ 放行，否则升级前的老标记永远删不掉
 */
/** @param {GuardMarker | null | undefined} marker
 * @param {GuardIdentity | null | undefined} expect */
function markerBelongsTo(marker, expect) {
  if (!marker || typeof marker !== "object" || !marker.token) {
    return { ok: false, why: "invalid-marker" };
  }
  const hostPid = Number(marker.hostPid) || 0;
  const hostExe = String(marker.hostExe || "");
  const exp = expect && typeof expect === "object" ? expect : {};
  const curPid = Number(exp.pid || process.pid) || 0;
  const curExe = String(exp.exe || process.execPath || "");
  /* argv 指纹：Electron 下唯一有区分度的判据。两侧都过 identityOf 保证对称
     （超长原始串会变成定长 sha256 摘要，不会因为截断而不一致）。 */
  const hostArgv = identityOf(String(marker.hostArgvMarker || ""));
  const curArgv = identityOf(String(exp.argvMarker !== undefined ? exp.argvMarker : argvMarkerOf(process.argv)));

  if (hostArgv && curArgv) {
    if (hostArgv !== curArgv) {
      return { ok: false, why: "argv-mismatch", hostPid, curPid };
    }
    if (hostPid && curPid && hostPid !== curPid) {
      /* 同一个 argv 指纹、不同 pid。两种可能：
         (a) 原宿主真的还活着 → 不能替它撤；
         (b) 原 pid 还没退干净，而这次就是重启后的新进程 → 必须撤销否则误回滚。
         区分办法：marker 是旧实例写的（写标记的时刻早于本进程启动），
         且本进程 argv 与它一致，就按「重启成功」处理。 */
      if (!pidAlive(hostPid)) return { ok: true, why: "argv-match-pid-gone" };
      if (isMarkerFromPreviousInstance(marker)) {
        return { ok: true, why: "argv-match-restarted" };
      }
      return { ok: false, why: "pid-mismatch-alive", hostPid, curPid };
    }
    return { ok: true, why: "argv-match" };
  }

  if (hostExe && curExe) {
    if (!sameExe(hostExe, curExe)) return { ok: false, why: "exe-mismatch" };
    if (hostPid && curPid && hostPid !== curPid && pidAlive(hostPid)) {
      if (isMarkerFromPreviousInstance(marker)) {
        return { ok: true, why: "exe-match-restarted" };
      }
      return { ok: false, why: "pid-mismatch-alive", hostPid, curPid };
    }
    return { ok: true, why: "exe-match" };
  }
  if (hostPid && curPid) {
    if (hostPid === curPid) return { ok: true, why: "pid-match" };
    if (pidAlive(hostPid)) return { ok: false, why: "pid-mismatch-alive", hostPid, curPid };
    return { ok: true, why: "pid-gone" };
  }
  return { ok: true, why: "no-identity" };
}

/* 删标记前做一次 token 复核：arm 可能在我们读完到删之间写了新一代标记，
   不核 token 会删掉别人的新标记，等于把刚武装的守卫掐掉。 */
/** @param {string} fp
 * @param {string} token */
function unlinkIfSameToken(fp, token) {
  const st = readJsonState(fp);
  if (st.state !== "ok") return false;
  if (String(st.value && st.value.token) !== String(token)) return false;
  try {
    fs.unlinkSync(fp);
    return true;
  } catch {
    return false;
  }
}

/**
 * 宿主启动成功（插件已加载）→ 删标记。
 * expect: { pid, exe, argvMarker }，不传就沿用当前进程（兼容老调用方）。
 * force: true 时不核对身份，用于 --revert / 卸载这类明确的收尾动作。
 */
/** @param {unknown} dshHome
 * @param {string} [reason]
 * @param {GuardIdentity | null} [expect]
 * @param {boolean} [force] */
export function disarm(dshHome, reason = "boot-ok", expect = null, force = false) {
  if (!dshHome) return false;
  let fp;
  try {
    fp = markerPath(dshHome);
  } catch {
    return false;
  }
  const st = readJsonState(fp);
  if (st.state === "absent") return false;
  /* 坏掉的标记绝不动：读不出主人是谁，就当它还有主。 */
  if (st.state === "corrupt" || st.state === "unreadable") {
    appendLog(dshHome, {
      at: new Date().toISOString(),
      event: "disarm-skip",
      reason,
      why: `marker-${st.state}`,
      detail: st.state === "corrupt" ? st.raw : st.err,
    });
    return false;
  }
  const marker = st.value;
  /* "null" / "[]" / "123" 都是合法 JSON，解析出来不是对象，直接取 token 会崩。
     这类标记同样属于「读不出主人」，按损坏处理。 */
  if (!marker || typeof marker !== "object" || Array.isArray(marker) || !marker.token) {
    appendLog(dshHome, {
      at: new Date().toISOString(),
      event: "disarm-skip",
      reason,
      why: "invalid-marker",
      detail: JSON.stringify(marker).slice(0, 120),
    });
    return false;
  }
  const markerToken = String(marker.token || "");
  const expectObj = expect && typeof expect === "object"
    ? expect
    : { pid: process.pid, exe: process.execPath, argvMarker: argvMarkerOf(process.argv) };
  if (!force) {
    const verdict = markerBelongsTo(marker, expectObj);
    if (!verdict.ok) {
      appendLog(dshHome, {
        at: new Date().toISOString(),
        event: "disarm-skip",
        token: markerToken,
        reason,
        why: verdict.why,
        hostPid: marker.hostPid || null,
        curPid: expectObj.pid || null,
      });
      return false;
    }
  }
  if (!unlinkIfSameToken(fp, markerToken)) {
    appendLog(dshHome, {
      at: new Date().toISOString(),
      event: "disarm-skip",
      token: markerToken,
      reason,
      why: "token-changed",
    });
    return false;
  }
  appendLog(dshHome, {
    at: new Date().toISOString(),
    event: "disarm",
    token: markerToken,
    reason,
    forced: Boolean(force),
  });
  return true;
}

/* 看门狗单例：连点「应用」会 spawn 好几只，每只都等着回滚，最后重复 revert、重复拉宿主。
   在状态目录放一个 watchdog.pid，活着就复用，死了才重起。
   坑：只认 pid 的话，pid 被复用（Windows 重启后从低位重发）或文件里被写进一个
   无关的活 pid，就会「返回 true 但一只狗都没起」——守卫静默失效，日志里一个字都没有。
   所以文件里存 {v,pid,exe,argvMarker,at}，复用前先核对身份。 */
const WATCHDOG_PID_NAME = "watchdog.pid";

/** @param {unknown} dshHome */
function watchdogPidPath(dshHome) {
  return path.join(guardDir(dshHome), WATCHDOG_PID_NAME);
}

/** @param {unknown} dshHome
 * @returns {WatchdogRecord | 0} */
function readWatchdogPid(dshHome) {
  const st = readJsonState(watchdogPidPath(dshHome));
  if (st.state !== "ok") return 0;
  const v = st.value;
  /* 兼容旧格式（纯数字） */
  const n = typeof v === "number" ? v : Number(v && v.pid);
  return Number.isFinite(n) && n > 0 ? { pid: Math.floor(n), exe: String((v && v.exe) || ""), argvMarker: String((v && v.argvMarker) || ""), at: Number((v && v.at) || 0) } : 0;
}

/** @param {unknown} dshHome */
function writeWatchdogPid(dshHome) {
  try {
    const rec = {
      v: 1,
      pid: process.pid,
      exe: String(process.execPath || ""),
      argvMarker: identityOf(argvMarkerOf(process.argv)),
      at: Date.now(),
    };
    fs.writeFileSync(watchdogPidPath(dshHome), JSON.stringify(rec), "utf8");
  } catch { /* 写不进去就退化成无 pidfile 行为 */ }
}

/** @param {unknown} dshHome
 * @param {number | undefined} onlyIfPid */
function clearWatchdogPid(dshHome, onlyIfPid) {
  try {
    const cur = readWatchdogPid(dshHome);
    if (onlyIfPid && cur && cur.pid && cur.pid !== onlyIfPid) return;
    fs.unlinkSync(watchdogPidPath(dshHome));
  } catch { /* ignore */ }
}

/* 这只「记录在案的看门狗」到底还在不在：pid 活着 + exe 对得上才算。 */
/** @param {WatchdogRecord | 0 | null | undefined} rec */
function watchdogAlive(rec) {
  if (!rec || !rec.pid) return false;
  if (rec.pid === process.pid) return false;
  if (!pidAlive(rec.pid)) return false;
  if (rec.exe) {
    const probe = probeHostCmdline(rec.pid);
    /* 探测失败时按「活着」处理，宁可复用也不要重复起；但 exe 明确不同就是被复用了。 */
    if (probe.ok && rec.exe && !sameExe(rec.exe, probe.value.split(/["']/)[1] || probe.value.split(/\s+/)[0])) {
      return false;
    }
  }
  return true;
}

/** 在独立进程里跑看门狗（脱离宿主，宿主崩了它还在）。 */
/** @param {unknown} dshHome */
export function spawnWatchdog(dshHome) {
  if (!dshHome) return false;
  try {
    /* 先收拾上一次抢锁崩溃留下的孤儿锁，否则标记被 rename 走了，
       下面 readPending 会返回 null，守卫就再也起不来。 */
    recoverOrphanClaims(dshHome);
    if (!readPending(dshHome)) return false;
    /* 已有一只活着就不再起第二只；但要核对身份，别被复用/伪造的 pid 骗过。 */
    const alive = readWatchdogPid(dshHome);
    /* 自己就是那只狗（重试路径会从 watch 内部再调一次）：pid 文件里是自己时
       watchdogAlive 对自己返回 false，以前于是把**自己的** pidfile 删掉、打一条假的
       "watchdog-stale"，单例保护在重试窗口里完全失效（两只狗同时等 grace）。
       这里把「真的是自己」也算作活着 —— 但要 pid + exe + argv 三样都对上，
       只有 pid 对上（伪装）仍然按 stale 处理。 */
    const aliveRecord = /** @type {WatchdogRecord} */ (alive);
    const isSelfEntry = Boolean(alive)
      && Number(aliveRecord.pid) === process.pid
      && normalizeExe(aliveRecord.exe) === normalizeExe(process.execPath)
      /* 写入端（writeWatchdogPid）落盘的是 identityOf(...)，超长会变 sha256 摘要；
         比对端也必须过 identityOf，否则长 argv 下两边永不相等，
         自己把自己当 stale 删掉再重起（实测退化成双狗）。 */
      && identityOf(String(aliveRecord.argvMarker || "")) === identityOf(argvMarkerOf(process.argv));
    if (alive && (isSelfEntry || watchdogAlive(alive))) return true;
    /* pid 文件在但不认（被复用/伪造/内容坏了）：留着只会继续骗后面的调用，先清掉。 */
    if (alive) {
      try { fs.unlinkSync(watchdogPidPath(dshHome)); } catch { /* ignore */ }
      appendLog(dshHome, { at: new Date().toISOString(), event: "watchdog-stale", pid: alive.pid });
    }
    const script = fileURLToPath(import.meta.url);
    const child = spawn(process.execPath, [script, "--watch", markerPath(dshHome)], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PURGE_ULTRA_GUARD_PARENT: String(process.pid) },
    });
    /* spawn 失败是异步的 error 事件，没有监听就是 uncaughtException，会把宿主带走。 */
    let spawnFailed = "";
    child.on("error", (e) => {
      spawnFailed = String((e && e.message) || e);
      try { appendLog(dshHome, { at: new Date().toISOString(), event: "watchdog-spawn-fail", err: spawnFailed }); } catch { /* ignore */ }
    });
    child.unref();
    /* 以前 spawn 失败只靠异步 error 事件记日志，而 return true 在事件到来前就执行了，
       spawnFailed 永远是空串、调用方永远以为看门狗起来了（第 2 轮审计 M7）。
       同步能判的是 child.pid：拿不到 pid 说明进程根本没起，直接返回 false 让上层报警。 */
    if (!child.pid) {
      try { appendLog(dshHome, { at: new Date().toISOString(), event: "watchdog-spawn-fail", err: spawnFailed || "no pid（进程未启动）" }); } catch { /* ignore */ }
      return false;
    }
    return true;
  } catch (e) {
    try { appendLog(dshHome, { at: new Date().toISOString(), event: "watchdog-spawn-fail", err: String((e && /** @type {{message?: string}} */ (e).message) || e) }); } catch { /* ignore */ }
    return false;
  }
}

/** 一步到位：武装 + 起看门狗。应用成功后调用。 */
/** @param {unknown} dshHome
 * @param {Partial<GuardMarker> & Record<string, unknown>} [meta] */
export function armAndWatch(dshHome, meta = {}) {
  const marker = arm(dshHome, meta);
  if (!marker) return marker;
  /* 看门狗起不来时武装仍然有效（回滚靠宿主启动检测），但再没人定时看护。
     以前把 spawnWatchdog 的返回值直接丢掉，调用方以为「武装 + 看护」都成了。
     现在把结果挂到返回值上并留痕，上层能据此告警。 */
  const watchdog = spawnWatchdog(dshHome) === true;
  if (!watchdog) {
    try { appendLog(dshHome, { at: new Date().toISOString(), event: "arm-without-watchdog" }); } catch { /* ignore */ }
  }
  try {
    return typeof marker === "object" ? { ...marker, watchdog } : marker;
  } catch {
    return marker;
  }
}

/** 供 --status / 自检读取。 */
/** @param {unknown} dshHome */
export function guardStatus(dshHome) {
  if (!dshHome) return { pending: false, marker: null, lastRevert: null, reason: "no-home" };
  let st;
  let dir;
  try {
    dir = guardDir(dshHome);
    st = readJsonState(path.join(dir, MARKER_NAME));
  } catch (e) {
    return { pending: false, marker: null, lastRevert: null, reason: "bad-home", err: String((e && /** @type {{message?: string}} */ (e).message) || e) };
  }
  const marker = st.state === "ok" && st.value && st.value.token ? st.value : null;
  const record = readJson(path.join(dir, RECORD_NAME));
  return {
    pending: Boolean(marker),
    marker,
    lastRevert: record || null,
    /* 标记存在但读不出来：不能当作「空闲」，要让上层能显示出来。 */
    corrupt: st.state === "corrupt" || st.state === "unreadable" ? st.state : "",
  };
}

/** @param {unknown} pid */
function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(/** @type {number} */ (pid), 0);
    return true;
  } catch (e) {
    return e && /** @type {{code?: string}} */ (e).code === "EPERM";
  }
}

/* pid 会被复用：只看 kill(0) 会把"宿主已退出、pid 被别的进程占了"判成宿主还活着，
   看门狗于是永远不触发回滚。这里再核一次身份。
   注意：Electron 下主进程和 renderer/gpu 共用同一镜像路径，所以镜像相同不能证明
   是同一个进程 —— 必须配合 argv 指纹（marker.hostArgvMarker）才可靠。 */
let probeCache = { key: "", at: 0, value: true };

/** @param {number} pid
 * @returns {CmdlineProbe} */
function probeHostCmdline(pid) {
  /* POSIX 没有 powershell：先读 /proc/<pid>/cmdline（Linux），再退 `ps -o command=`（macOS）。
     以前这里直接 spawn powershell.exe，POSIX 上恒失败 → watchdogAlive 只能靠 pidAlive，
     pid 被复用/伪造的 pidfile 会被当成"狗还活着"，守卫静默失效。 */
  if (process.platform !== "win32") {
    try {
      const fp = `/proc/${Number(pid)}/cmdline`;
      const raw = fs.readFileSync(fp, "utf8").replace(/\0/g, " ").trim();
      if (raw) return { ok: true, value: raw };
      return { ok: false, err: "empty" };
    } catch { /* 没有 /proc（macOS/proot）→ 退 ps */ }
    try {
      const r = spawnSync("ps", ["-p", String(Number(pid)), "-o", "command="], { timeout: 4000, windowsHide: true, encoding: "utf8" });
      if (r && r.error) return { ok: false, err: String(r.error && /** @type {{message?: string}} */ (r.error).message) };
      const got = String((r && r.stdout) || "").trim();
      return got ? { ok: true, value: got } : { ok: false, err: "empty" };
    } catch (e) {
      return { ok: false, err: String((e && /** @type {{message?: string}} */ (e).message) || e) };
    }
  }
  try {
    /* powershell.exe 5.1 往管道写的是控制台输出编码（中文 Windows = 936），
       不先切成 UTF-8 的话，命令行里的中文用户名会变成乱码，
       argv 指纹就永远比不上——宿主明明活着却被判死，4 分钟后误回滚。 */
    const preamble =
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); " +
      "$OutputEncoding = [System.Text.UTF8Encoding]::new($false); ";
    const r = spawnSync("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `${preamble}$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" -ErrorAction SilentlyContinue; if ($p) { $p.CommandLine }`,
    ], { timeout: 6000, windowsHide: true, encoding: "utf8" });
    if (r && r.error) return { ok: false, err: String(r.error && /** @type {{message?: string}} */ (r.error).message) };
    if (r && r.status !== 0 && r.status !== null) return { ok: false, err: `exit-${r.status}` };
    const got = String((r && r.stdout) || "").trim();
    return got ? { ok: true, value: got } : { ok: false, err: "empty" };
  } catch (e) {
    return { ok: false, err: String((e && /** @type {{message?: string}} */ (e).message) || e) };
  }
}

/**
 * 命令行里的第一个可执行路径。
 * 不能裸 split(/\s+/)[0]：`C:\Program Files\{\ldots}\dsh.exe` 会被切成 `C:\Program`，
 * sameExe 为假 → 健康宿主被判死亡 → 启动守卫回滚用户刚打好的补丁。
 */
/** @param {unknown} cmdline */
export function firstCmdToken(cmdline) {
  const text = String(cmdline || "").trim();
  if (!text) return "";
  if (text[0] === '"') {
    const end = text.indexOf('"', 1);
    return end > 0 ? text.slice(1, end) : text.slice(1);
  }
  /* 没加引号但路径带空格：优先截到 .exe 为止。 */
  const m = /^(.+?\.exe)(?=\s|$)/i.exec(text);
  if (m) return m[1];
  return text.split(/\s+/)[0];
}

/* 命令行 → argv 数组。给 argvMarkerOf 用：直接把整条命令行当"单个 argv"
   传给 argvMarkerOf，兜底分支（argv.slice(1)）会得到空数组，重算永远失败。 */
/** @param {unknown} text */
export function splitCmdline(text) {
  /** @type {string[]} */
  const out = [];
  let cur = "";
  let quote = "";
  let started = false;
  for (const ch of String(text || "")) {
    if (quote) {
      if (ch === quote) quote = "";
      else cur += ch;
      started = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        out.push(cur);
        cur = "";
        started = false;
      }
      continue;
    }
    cur += ch;
    started = true;
  }
  if (started) out.push(cur);
  return out;
}

/** @param {GuardMarker} marker
 * @param {unknown} dshHome */
function sameHostProcess(marker, dshHome) {
  const pid = Number(marker && marker.hostPid) || 0;
  if (!pid) return true;
  const argvMarker = String((marker && marker.hostArgvMarker) || "");
  const exe = String((marker && marker.hostExe) || "");
  const key = `${pid}|${argvMarker}|${exe}`;
  if (probeCache.key === key && Date.now() - probeCache.at < 30000) return probeCache.value;

  let value = true;
  if (process.platform === "win32") {
    const probe = probeHostCmdline(pid);
    if (!probe.ok) {
      /* 查不到（powershell 被策略禁、超时、无权限）：只能按活着处理，
         但必须留痕，否则「看门狗永不动作」会完全无声。 */
      if (dshHome) appendLog(dshHome, { at: new Date().toISOString(), event: "host-probe-fail", pid, err: probe.err });
      value = true;
    } else if (argvMarker) {
      /* 有 argv 指纹就以它为准：命令行走包含关系即认为还是那个宿主。 */
      if (String(argvMarker).startsWith("sha256:")) {
        /* 摘要型指纹（arm 时 argv 超长被 identityOf 转成 sha256:）。
           以前把 "sha256:..." 直接当子串去 includes 真实命令行 → 恒 false，
           健康宿主被判死 → 4 分钟后误回滚 + 重启（实测复现）。
           正确做法：对真实命令行重算 argvMarkerOf → identityOf，两边同源比对；
           提取不到模式时退回 exe 比对。 */
        const recomputed = identityOf(argvMarkerOf(splitCmdline(probe.value)));
        if (recomputed === argvMarker) {
          value = true;
        } else if (!recomputed) {
          value = exe ? sameExe(exe, firstCmdToken(probe.value)) : true;
        } else {
          value = false;
        }
      } else {
        /** @param {unknown} s */
        const norm = (s) => String(s || "").replace(/["']/g, "").toLowerCase();
        value = norm(probe.value).includes(norm(argvMarker));
      }
    } else if (exe) {
      value = sameExe(exe, firstCmdToken(probe.value));
    }
  }
  probeCache = { key, at: Date.now(), value };
  return value;
}

/* 回滚前抢锁：多只狗同时到点时只有一只抢到，避免重复 revert / 重复拉宿主。 */
/* 抢锁：Windows 上 rename 到同一目标并不保证互斥（实测多进程同刻可同时「成功」），
   所以先用 O_EXCL 建一个 .revert.lock —— open(..., "wx") 是原子的，只有一个能成。
   拿到锁之后才去 rename 标记，并核对抢到的是不是自己这一代。
   锁里写 pid + 时间：进程崩溃留下的锁超过 LOCK_STALE_MS 视为残留，可以清掉重抢。 */
const LOCK_STALE_MS = 10 * 60 * 1000;

/** @param {string} markerFile
 * @param {string} token */
function claimForRevert(markerFile, token) {
  const lockFile = markerFile + ".revert.lock";
  /* 清残留锁：解析不出 pid/time 或者超时，就当没人持有。 */
  try {
    const raw = fs.readFileSync(lockFile, "utf8").trim();
    const [pidStr, atStr] = raw.split(/\s+/);
    const lockPid = Number(pidStr);
    const lockAt = Number(atStr);
    const stale = !Number.isFinite(lockAt) || (Date.now() - lockAt > LOCK_STALE_MS);
    const ownerDead = Number.isFinite(lockPid) && lockPid > 0 && !pidAlive(lockPid);
    if (stale || ownerDead) fs.unlinkSync(lockFile);
  } catch { /* 文件不存在 = 没锁 */ }

  let fd;
  try {
    fd = fs.openSync(lockFile, "wx");
  } catch {
    return ""; // 别人拿着锁
  }
  try {
    fs.writeSync(fd, `${process.pid} ${Date.now()}`);
  } catch { /* ignore */ }
  try { fs.closeSync(fd); } catch { /* ignore */ }

  const claimed = markerFile + ".claimed-" + String(token || "").slice(0, 32);
  try {
    fs.renameSync(markerFile, claimed);
  } catch {
    try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
    return "";
  }
  const st = readJsonState(claimed);
  const got = st.state === "ok" && st.value ? String(st.value.token || "") : "";
  if (!got || got !== String(token || "")) {
    /* 抢到的是别人那一代：放回去，让它的主人继续处理。 */
    try {
      if (!fs.existsSync(markerFile)) fs.renameSync(claimed, markerFile);
      else fs.unlinkSync(claimed);
    } catch { /* 放不回去就留着，recoverOrphanClaims 会处理 */ }
    try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
    return "";
  }
  return claimed;
}

/** @param {string} markerFile */
function releaseRevertLock(markerFile) {
  try { fs.unlinkSync(markerFile + ".revert.lock"); } catch { /* ignore */ }
}

/* 抢锁后进程被杀/崩溃会留下 .claimed-*，而标记被 rename 走了 →
   readPending 变 null、spawnWatchdog 不起、新狗以为是「已 disarm」。
   结果守卫永久失效且无声。所以每次 spawn 前先看有没有孤儿锁，有就放回标记。 */
/** @param {unknown} dshHome */
export function recoverOrphanClaims(dshHome) {
  let dir;
  let marker;
  try {
    dir = guardDir(dshHome);
    marker = markerPath(dshHome);
  } catch {
    return { recovered: [], reason: "bad-home" };
  }
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.startsWith(MARKER_NAME + ".claimed-"));
  } catch {
    return { recovered: [], reason: "no-dir" };
  }
  if (names.length === 0) return { recovered: [], reason: "clean" };
  const recovered = [];
  /* 标记已经回来了（说明是一次正常收尾但没清锁）→ 直接删锁。 */
  const markerState0 = readJsonState(marker);
  /* 第 6 轮 A9：marker 状态原来只在循环外读一次。多个 .claimed-* 时第一代被
     rename 回 marker，但 markerState 还是 "absent"，下一个 claim 再 rename 一次
     就把它覆盖掉（POSIX rename 是覆盖语义），先恢复的那一代直接丢。
     现在按名字排序 + 每次重新读 marker，保证只恢复第一代，其余按残留清理。 */
  names.sort();
  let restored = false;
  for (const name of names) {
    const claimed = path.join(dir, name);
    const st = readJsonState(claimed);
    if (st.state !== "ok" || !st.value || !st.value.token) {
      try { fs.unlinkSync(claimed); } catch { /* ignore */ }
      continue;
    }
    const markerState = restored ? readJsonState(marker) : markerState0;
    if (markerState.state === "absent" && !restored) {
      /* 唯一的真相被 rename 走了：放回去，守卫继续工作。只放第一代。 */
      try {
        fs.renameSync(claimed, marker);
        restored = true;
        recovered.push(st.value.token);
        appendLog(dshHome, { at: new Date().toISOString(), event: "claim-recovered", token: st.value.token });
        continue;
      } catch {
        /* 放不回去就留着，下次再试：绝不能落到下面的 unlink ——
           marker 还 absent 时把唯一 claim 删掉等于守卫真相永久丢失。 */
        continue;
      }
    }
    /* 标记还在，这把锁是残留 → 清掉。 */
    try {
      fs.unlinkSync(claimed);
      recovered.push(`cleared:${st.value.token}`);
    } catch { /* ignore */ }
  }
  return { recovered, reason: recovered.length ? "recovered" : "clean" };
}

/** @param {string} claimed
 * @param {string} markerFile
 * @param {boolean} restoreMarker */
function releaseClaim(claimed, markerFile, restoreMarker) {
  try {
    if (!restoreMarker) {
      fs.unlinkSync(claimed);
    } else {
      /* 回滚失败时把标记放回去，让下一次还能重试。
         但**必须原子地 no-clobber**：Windows 上 rename 到已存在目标是覆盖，
         existsSync 检查与 rename 之间还有 TOCTOU 窗口（实测新一代标记会被旧世代顶掉）。
         用 linkSync 硬链接原子占位：目标已存在会 EEXIST，绝不覆盖。
         FAT/exFAT 不支持硬链接时退化为「检查后 copyFileSync」——宁可保守失败。 */
      /** @param {string} why */
      const dropClaim = (why) => {
        try { fs.unlinkSync(claimed); } catch { /* ignore */ }
        try {
          const home = path.dirname(path.dirname(markerFile));
          appendLog(home, { at: new Date().toISOString(), event: "claim-dropped", why });
        } catch { /* ignore */ }
        return releaseRevertLock(markerFile);
      };
      try {
        fs.linkSync(claimed, markerFile);
        try { fs.unlinkSync(claimed); } catch { /* ignore */ }
      } catch (e) {
        if (e && /** @type {{code?: string}} */ (e).code === "EEXIST") return dropClaim("newer-marker-present");
        /* 不支持硬链接（FAT/exFAT 等）：退化为 copy + 复核 token。 */
        try {
          const me = JSON.parse(fs.readFileSync(claimed, "utf8"));
          if (!me || !me.token) return dropClaim("claimed-unreadable");
          fs.copyFileSync(claimed, markerFile);
          const cur = JSON.parse(fs.readFileSync(markerFile, "utf8"));
          if (!cur || cur.token !== me.token) {
            /* 目标在拷贝瞬间出现了新一代：把旧 claim 留在 claimed 里让 recover 处理，
               绝不覆盖新一代标记。 */
            return dropClaim("newer-marker-race");
          }
          try { fs.unlinkSync(claimed); } catch { /* ignore */ }
        } catch (e2) {
          /* 放不回去就放弃这一代重试（保守，不覆盖新标记）。 */
          return dropClaim(`link-fallback-failed:${String((e2 && /** @type {{code?: string}} */ (e2).code) || "err")}`);
        }
      }
    }
  } catch { /* ignore */ }
  /* 不管成败都要放锁，否则下次抢不到（靠 LOCK_STALE_MS 兜底太慢）。 */
  releaseRevertLock(markerFile);
}

/* 回滚必须限定在「武装这只守卫时处理的那个宿主」。
   以前只传 --revert，而 --revert 会 enumeratePatchAiBases() 扫出机器上所有 DSH 安装，
   于是一个沙箱/实验副本的守卫能把生产宿主一起回滚掉（实测发生过两次）。
   marker 里记下 aiBase，回滚时显式传回去。

   老标记（没有这个字段）**不能**退回裸 --revert —— 那等于恢复全机回滚。
   没有作用域就明确拒绝并保留标记，让人来处理。 */
/**
 * 一次回滚结果是否应当安排重试。
 * 第 5 轮 M2：dry-run 的 runRevert 返回 { ok:false, dry:true }，旧判据 `!ok && !skipped`
 * 把它当成"真失败"，于是 dry 验证会重跑 3 轮、把 attempts 写进真实标记、退出码非 0。
 * dry 与 skipped 都无实际回滚动作，不应重试。
 */
/** @param {{ ok?: boolean, skipped?: boolean, dry?: boolean }} [result] */
export function shouldRetryRevert(result = {}) {
  return Boolean(result.ok) === false && result.skipped !== true && result.dry !== true;
}

/** @param {boolean} dry
 * @param {unknown} aiBase
 * @returns {RevertResult} */
function runRevert(dry, aiBase) {
  const cli = path.join(HERE, "..", "bin", "purge-ultra.js");
  const target = String(aiBase || "").trim();
  if (!target) {
    return { ok: false, skipped: true, why: "no-ai-base", status: 0, stdout: "", stderr: "标记里没有宿主作用域，拒绝执行整机回滚" };
  }
  /* aiBase 会原样进 argv。不校验形状的话，被投毒的标记写个 "--force"
     就能让 CLI 把它当值取走、DSH_BASE 失效，退回启发式发现 = 又变回整机回滚。 */
  if (target.startsWith("-") || !path.isAbsolute(target)) {
    return { ok: false, skipped: true, why: "bad-ai-base", status: 0, stdout: "", stderr: `标记里的宿主路径不合法：${target.slice(0, 120)}` };
  }
  const argv = ["--revert", "--ai-base", target];
  /* 第 4 轮 P2：dry-run 不能当成功（ok:true），否则 watch 会真删标记、记录成成功回滚。 */
  if (dry) return { ok: false, dry: true, status: 0, stdout: `[dry-run] 本应执行 purge-ultra ${argv.join(" ")}` };
  try {
    const r = spawnSync(process.execPath, [cli, ...argv], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      timeout: 180000,
      windowsHide: true,
      encoding: "utf8",
    });
    return { ok: r.status === 0, status: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || "") };
  } catch (e) {
    return { ok: false, status: -1, stdout: "", stderr: String((e && /** @type {{message?: string}} */ (e).message) || e) };
  }
}

/* 允许被重新拉起的 exe 形态。
   marker 是磁盘上的文件，能写 DSH_HOME 的人可以把它改成任意 exe ——
   以前这里只检查 existsSync，等于给了一个「回滚后执行任意程序」的口子。

   注意这**只能是提高门槛，不能是完整防线**：marker 本身是攻击面，
   hostExe 字段同样可被改写。能做的是把要求收到「必须落在 aiBase 推导出的
   安装根内」：
     - 挡掉 C:\Windows\System32\evil.exe 这类完全无关的路径；
     - realpath 双侧比对，挡掉 junction/符号链接逃逸；
     - 同一安装根里的 installer/uninstaller 也要排除 —— 实测
       `D:\DSH-023\Uninstall DeepSeek Harness.exe` 以前能过判据（basename 命中
       "deepseek"），等于把卸载器当宿主拉起来。 */
/** @param {string} exe
 * @param {unknown} aiBase */
function isRelaunchableHostExe(exe, aiBase) {
  const norm = normalizeExe(exe);
  if (!norm) return false;
  const base = path.basename(norm).toLowerCase();
  if (!/\.exe$/.test(base)) return false;
  /* 解释器/终端拉起来立刻退出，没有意义，也不该被当成宿主。 */
  if (/^(node|electron|cmd|powershell|pwsh|wscript|cscript|mshta|rundll32|regsvr32)(\.exe)?$/.test(base)) return false;
  /* 安装器/卸载器/修复器：名字里带这些词的 exe 不是宿主。 */
  if (/uninstall|卸载|setup|install|update|repair|修复|upgrade/.test(base)) return false;

  /* 必须有可推导的安装根；推不出来就不重启（安全方向：用户自己开）。 */
  const target = String(aiBase || "").trim();
  if (!target) return false;
  const aiNorm = (() => { try { return path.resolve(target).replace(/\\/g, "/"); } catch { return ""; } })();
  if (!aiNorm) return false;
  let installRoot = "";
  const m = /^(.*?)\/resources\/app(\/|$)/i.exec(aiNorm);
  if (m && m[1]) {
    installRoot = m[1];             // <install>/resources/app/dsh/node_modules/@deepseek-ai
  } else {
    /* 非桌面布局（web/npm 全局）：退到 aiBase 上两级，至少限定在同一个包目录树里。 */
    try { installRoot = path.dirname(path.dirname(path.resolve(target))); } catch { return false; }
  }
  if (!installRoot) return false;

  let exeReal = "";
  let rootReal = "";
  try { exeReal = fs.realpathSync(norm); } catch { return false; }
  try { rootReal = fs.realpathSync(installRoot); } catch { return false; }
  const e = exeReal.replace(/\\/g, "/").toLowerCase();
  const r = rootReal.replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
  if (!r) return false;
  const inRoot = e === r || e.startsWith(r + "/");
  if (!inRoot) return false;
  /* 最后一道：仍然要像 DSH 的宿主可执行文件（防止安装根里放个别的 .exe）。 */
  const baseReal = path.basename(exeReal).toLowerCase();
  return baseReal.includes("harness") || baseReal.includes("deepseek");
}

/** @param {GuardMarker} marker
 * @param {boolean} dry */
function relaunchHost(marker, dry) {
  const exe = String(marker.hostExe || "");
  if (!exe || !fs.existsSync(exe)) return false;
  if (dry) return false;
  if (!isRelaunchableHostExe(exe, marker.aiBase)) return false;
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(exe, [], { detached: true, stdio: "ignore", windowsHide: false, env });
    /* detached spawn 的 EACCES/ENOENT 等异步错误走 'error' 事件：没监听就是
       uncaughtException，把看门狗进程直接打死（restart-web/restart-desktop 都挂了监听）。 */
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** @param {string} markerFile */
async function watch(markerFile) {
  const dry = String(process.env.PURGE_ULTRA_GUARD_DRY || "") === "1";
  const first = readJsonState(markerFile);
  if (first.state !== "ok" || !first.value || !first.value.token) return 0;
  let marker = first.value;
  const dshHome = path.dirname(path.dirname(markerFile));
  writeWatchdogPid(dshHome);
  let startedAt = Date.now();
  let deadAt = 0;
  try {
    for (;;) {
      await sleep(5000);

      /* 每轮重读：用户可能又点了一次「应用」写了新一代标记。
         抱着旧快照去回滚，会把刚武装的新守卫一起干掉。 */
      const cur = readJsonState(markerFile);
      if (cur.state === "absent") return 0; // 启动成功，已 disarm
      if (cur.state === "ok" && cur.value && cur.value.token) {
        if (cur.value.token !== marker.token) {
          /* 换世代：重开计时，别拿旧 graceMs 去判新标记。 */
          appendLog(dshHome, { at: new Date().toISOString(), event: "generation-change", from: marker.token, to: cur.value.token });
          marker = cur.value;
          deadAt = 0;
          startedAt = Date.now();
        }
      } else if (cur.state === "corrupt" || cur.state === "unreadable") {
        /* 标记坏了：不知道主人是谁，不能替它决定回滚，也不能删。 */
        appendLog(dshHome, { at: new Date().toISOString(), event: "marker-corrupt", detail: cur.state === "corrupt" ? cur.raw : cur.err });
        return 0;
      }

      if (pidAlive(marker.hostPid) && sameHostProcess(marker, dshHome)) {
        deadAt = 0;
        if (Date.now() - startedAt > (marker.hardCapMs || DEFAULT_HARD_CAP_MS)) {
          /* 硬上限到了就收手，但标记留着：否则 --status 永远显示「等待中」，用户没法判断。 */
          appendLog(dshHome, { at: new Date().toISOString(), event: "hard-cap", token: marker.token });
          return 0;
        }
        continue;
      }
      if (!deadAt) {
        deadAt = Date.now();
        appendLog(dshHome, { at: new Date().toISOString(), event: "host-down", token: marker.token });
        continue;
      }
      if (Date.now() - deadAt < (marker.graceMs || DEFAULT_GRACE_MS)) continue;

      /* 抢锁：多只狗同时到点，只有一只能 rename 成功。 */
      const claimed = claimForRevert(markerFile, marker.token);
      if (!claimed) {
        appendLog(dshHome, { at: new Date().toISOString(), event: "revert-skip", token: marker.token, why: "claimed-by-other" });
        return 0;
      }
      /* 回滚只针对「武装这只守卫时处理的那个宿主」，别扩大到整机所有安装。
         marker.aiBase 由 arm() 写入；老标记没有这个字段时 runRevert 会拒绝执行
         （不能退回裸 --revert，那等于恢复整机回滚）。 */
      const result = runRevert(dry, marker.aiBase || "");
      const record = {
        at: new Date().toISOString(),
        token: marker.token,
        label: marker.label || "",
        dry,
        ok: Boolean(result.ok),
        skipped: result.skipped || false,
        why: result.why || "",
        status: result.status,
        stdout: String(result.stdout || "").slice(-800),
        stderr: String(result.stderr || "").slice(-800),
        relaunched: relaunchHost(marker, dry),
      };
      try {
        writeJsonAtomic(path.join(guardDir(dshHome), RECORD_NAME), record);
      } catch { /* 记录失败也继续 */ }
      appendLog(dshHome, { ...record, event: "revert" });
      /* 回滚失败就把标记放回去，下次还能重试；成功才真正删掉。
         第 4 轮 P2：dry-run 无副作用，强制恢复标记（以前 dry 被当成功、标记被真删）。 */
      releaseClaim(claimed, markerFile, dry ? true : !result.ok);
      if (shouldRetryRevert(result)) {
        /* 只在「真的试过但失败」时重排：标记放回去了，但现在没有进程会再碰它
           （看门狗马上退出），用户会一直看到「等待宿主启动确认」而永远没有第二次。
           这里记一次失败次数，超过上限就停，避免无限重启。 */
        const MAX_ATTEMPTS = 3;
        let nextAttempts = 0;
        let wroteOk = false;
        try {
          const cur = readJsonState(markerFile);
          if (cur.state === "ok" && cur.value && cur.value.token === marker.token) {
            /* 用刚读到的 cur.value.attempts 自增，不要用循环开头的 marker 快照：
               两只看门狗同时是 2 时会各写 3，上限被绕开。 */
            nextAttempts = Number(cur.value.attempts || 0) + 1;
            if (nextAttempts < MAX_ATTEMPTS) {
              writeJsonAtomic(markerFile, { ...cur.value, attempts: nextAttempts });
              wroteOk = true;
            }
          }
        } catch { /* ignore */ }
        if (wroteOk && nextAttempts < MAX_ATTEMPTS) {
          appendLog(dshHome, { at: new Date().toISOString(), event: "revert-retry", token: marker.token, attempt: nextAttempts });
          /* 不再 spawn 新看门狗接手 —— 那样会碰到「pidfile 是自己 → isSelfEntry
             返回 true → 没 spawn 任何东西 → finally 又清掉 pidfile → 零只狗存活」的
             死局（实测复现）。改成**当前狗自己再等一轮**：重置 grace 计时，继续
             watch 主循环，到时再抢锁重试。attempts 上限仍然兜住。 */
          deadAt = 0;
          startedAt = Date.now();
          continue;
        }
        /* 要么超过上限、要么 attempts 写盘失败：停止重试。
           哨兵必须落盘，否则 --status 永远显示「⏳ 等待」而实际无人等待。 */
        /* 超过上限时根本没写 attempts（不是"写失败"），停止原因要分开记：
           以前一律记 attempts-write-failed，排查时会被引到写盘问题上。 */
        const exhausted = nextAttempts >= MAX_ATTEMPTS;
        const stopReason = exhausted ? "attempts-exhausted" : "attempts-write-failed";
        try {
          const cur = readJsonState(markerFile);
          if (cur.state === "ok" && cur.value && cur.value.token === marker.token) {
            writeJsonAtomic(markerFile, {
              ...cur.value,
              attempts: Math.max(nextAttempts, MAX_ATTEMPTS),
              stopReason,
            });
          }
        } catch { /* ignore */ }
        appendLog(dshHome, { at: new Date().toISOString(), event: "revert-give-up", token: marker.token, attempts: nextAttempts, stopReason });
      } else if (!result.ok && result.skipped) {
        /* 标记里没有 aiBase（老版本写的）或 aiBase 形状非法 —— runRevert 直接拒绝执行，
           这一轮不会重试（重试也是同样的拒绝）。以前这里什么都不写：标记被 releaseClaim
           放回、却没有哨兵，`--status` 永远显示「⏳ 等待宿主启动确认」，而实际零个进程在等。
           写一个 stopReason，让状态页能说清「为什么不回滚、要人工做什么」。 */
        try {
          const cur = readJsonState(markerFile);
          if (cur.state === "ok" && cur.value && cur.value.token === marker.token) {
            writeJsonAtomic(markerFile, {
              ...cur.value,
              stopReason: result.why === "bad-ai-base" ? "bad-ai-base" : "no-ai-base",
            });
          }
        } catch { /* ignore */ }
        appendLog(dshHome, { at: new Date().toISOString(), event: "revert-skipped", token: marker.token, why: result.why || "" });
      }
      return result.ok ? 0 : 1;
    }
  } finally {
    clearWatchdogPid(dshHome, process.pid);
  }
}

const invokedDirectly = (() => {
  try {
    return path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (invokedDirectly && process.argv.includes("--watch")) {
  const file = process.argv[process.argv.indexOf("--watch") + 1];
  if (!file) process.exit(2);
  watch(file).then((code) => process.exit(code || 0)).catch(() => process.exit(1));
}
