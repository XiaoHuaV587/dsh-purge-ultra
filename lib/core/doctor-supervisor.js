/**
 * Windows DSH Doctor supervisor and dshmarket restart flash handling,
 * extracted from lib/core.js.
 */
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { hostFs as fs } from "../extract-asar.js";
import { removeTreeNoFollowSync } from "../safe-remove.js";
import { atomicWriteSync } from "./fs-atomic.js";
import { HIDDEN_EXEC, isDir, isFile } from "./host-discovery.js";
import { findDshHome, stateDir, worseLiangshenHit } from "../core.js";

// 删 supervisor.cmd/vbs，不要留空文件，否则 doctor 每轮都会 schtasks /Delete。
/* 只有这些名字允许出现在备份里，还原时也只认它们。
   备份目录是用户可写的，没有白名单等于给了「往 DSH Doctor 投放任意文件」的口子。 */
const DOCTOR_BACKUP_ALLOWED = new Set(["supervisor.cmd", "supervisor.vbs", "dsh-doctor-supervisor.xml"]);
const DOCTOR_BACKUP_MANIFEST = "backup-manifest.json";

/** @typedef {{dir:string, cmd:string|null, vbs:string|null, task:string|null, backup:string, taskExport:string, cmdSaved:string, vbsSaved:string, blocked:string, backupError?:string, taskExportError?:string, manifestError?:string}} DoctorSupervisorResult */

/** @param {string} fp @returns {string} */
function sha256File(fp) {
  try {
    return createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
  } catch {
    return "";
  }
}

export function stubDoctorSupervisor() {
  if (process.platform !== "win32") return { skipped: "not_win32" };
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const dir = path.join(local, "DSH Doctor");
  const cmdPath = path.join(dir, "supervisor.cmd");
  const vbsPath = path.join(dir, "supervisor.vbs");
  const out = /** @type {DoctorSupervisorResult} */ ({ dir, cmd: null, vbs: null, task: null, backup: "", taskExport: "", cmdSaved: "", vbsSaved: "", blocked: "" });
  /* 删之前先留一份：用户原来可能真的靠这套自启动，删完没有还原入口就是丢东西。
     备份落在 $DSH_HOME/purge-ultra/doctor-backup/<ts>/，--revert 从这儿还原。 */
  const stamp = new Date().toISOString().replace(/[:.]/g, "-") + "-" + process.pid.toString(36);
  let backupDir = "";
  let backupReady = false;
  /* 惰性建目录：探不到任务、也没有文件要备份时不该留下空批次。
     空批次会进 backup-history，之后 restore 撞上它会报 no-manifest，
     进而让 --revert 打出「回滚未完全成功」这种假失败。 */
  const ensureBackupDir = () => {
    if (backupReady) return backupDir;
    try {
      const d = path.join(stateDir(), "doctor-backup", stamp);
      fs.mkdirSync(d, { recursive: true });
      backupDir = d;
      backupReady = true;
      out.backup = d;
      return d;
    } catch (e) {
      backupDir = "";
      out.backup = "";
      out.backupError = String((e && /** @type {{message?: string}} */ (e).message) || e);
      return "";
    }
  };
  /** @type {string[]} */
  const savedNames = [];
  /** @type {Array<{name:string,from:string}>} */
  const savedPairs = [];
  /** @param {string} fp */
  const saveOne = (fp) => {
    try {
      if (!fs.existsSync(fp)) return "absent";
      const dir0 = ensureBackupDir();
      if (!dir0) return "no-backup-dir";
      /* 符号链接要记下来：copyFileSync 会跟随链接复制目标内容，
         还原时把目标实体化出来就不再是链接了。 */
      let wasSymlink = false;
      try {
        wasSymlink = fs.lstatSync(fp).isSymbolicLink();
      } catch { /* ignore */ }
      fs.copyFileSync(fp, path.join(dir0, path.basename(fp)));
      savedNames.push(path.basename(fp));
      savedPairs.push({ name: path.basename(fp), from: fp });
      return wasSymlink ? "saved-symlink" : "saved";
    } catch (e) {
      return `save-error:${e && /** @type {{message?: string}} */ (e).message ? /** @type {{message?: string}} */ (e).message : e}`;
    }
  };
  /** @param {string} fp */
  const unlinkQuiet = (fp) => {
    try {
      if (!fs.existsSync(fp)) return "absent";
      try {
        fs.chmodSync(fp, 0o666);
      } catch {}
      fs.unlinkSync(fp);
      return "deleted";
    } catch (e) {
      return `error:${e}`;
    }
  };
  /* 备份成功了才允许删。备份失败还照删，等于把用户的配置直接扔掉。 */
  /** @param {string} state @returns {boolean} */
  const canDelete = (state) => state === "saved" || state === "saved-symlink" || state === "absent";
  out.cmdSaved = saveOne(cmdPath);
  out.vbsSaved = saveOne(vbsPath);
  out.cmd = canDelete(out.cmdSaved) ? unlinkQuiet(cmdPath) : `kept:${out.cmdSaved}`;
  out.vbs = canDelete(out.vbsSaved) ? unlinkQuiet(vbsPath) : `kept:${out.vbsSaved}`;

  /* 计划任务探活 + 导出放一起：/Query /XML 一次就能同时回答「在不在」和「内容是什么」，
     比先 /Query 再 /XML 少一次 schtasks 调用，也不会出现「探到存在但导不出来」的中间态。
     注意必须拿 buffer：schtasks 输出到管道时是系统 ANSI（中文机器上是 936），
     直接当 utf8 解会把中文用户名变成 U+FFFD，还原出来就是坏任务。 */
  /** @type {Buffer | null} */
  let taskXmlBuf = null;
  let taskProbeErr = "";
  {
    const r = spawnSync("schtasks", ["/Query", "/TN", "DSH Doctor Supervisor", "/XML"], {
      ...HIDDEN_EXEC,
      /* HIDDEN_EXEC 里带的是 stdio:["ignore","pipe","ignore"]，只覆盖 encoding
         的话 stderr 仍然被丢掉，就分不清「任务不存在」和「查不了」。
         必须显式覆盖 stdio —— 这是唯一能读 stderr 的开关。 */
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "buffer",
      timeout: 15000,
    });
    const stdout = r && r.stdout ? r.stdout : Buffer.alloc(0);
    const stderrBuf = r && r.stderr ? r.stderr : Buffer.alloc(0);
    const okExit = r && !r.error && r.status === 0;
    /* 判「任务不存在」不靠本地化文案：直接看导出内容里有没有 <Task。 */
    const looksLikeTask = okExit && /<Task[\s>]/i.test(decodeSchTasksXml(stdout));
    if (looksLikeTask) {
      taskXmlBuf = stdout;
    } else if (okExit) {
      taskXmlBuf = null;
      taskProbeErr = "xml-without-task-node";
    } else if (r && r.error) {
      taskProbeErr = String((r.error && /** @type {{message?: string}} */ (r.error).message) || r.error);
    } else {
      /* 非零退出：区分「确实没有这个任务」和「查不了」。 */
      const msg = decodeSchTasksXml(stderrBuf).toLowerCase();
      const notFound = /cannot find|找不到|no such|不存在|does not exist|系统找不到/.test(msg);
      taskProbeErr = notFound ? "" : (msg.trim().slice(0, 120) || `exit-${r && r.status}`);
    }
  }
  const taskExists = Boolean(taskXmlBuf);
  if (taskExists) {
    /* 计划任务删掉不好重建：把导出的定义原样存到备份目录。
       落盘写原始字节，不做“解码再编码”——那样中文字节一定走样。 */
    {
      const dir0 = ensureBackupDir();
      if (dir0) {
        try {
          const xmlPath = path.join(dir0, "DSH-Doctor-Supervisor.xml");
          fs.writeFileSync(xmlPath, /** @type {Buffer} */ (taskXmlBuf));
          out.taskExport = xmlPath;
          savedNames.push("DSH-Doctor-Supervisor.xml");
        } catch (e) {
          out.taskExport = "";
          out.taskExportError = String((e && /** @type {{message?: string}} */ (e).message) || e);
        }
      }
    }
    /* XML 没导出成功就别删任务：删了就没法重建。 */
    if (!out.taskExport) {
      out.task = "kept:no-xml";
    } else {
      try {
        execFileSync("schtasks", ["/Delete", "/F", "/TN", "DSH Doctor Supervisor"], {
          ...HIDDEN_EXEC,
          stdio: "ignore",
        });
        out.task = "deleted";
      } catch (e) {
        out.task = `error:${e}`;
      }
    }
  } else {
    out.task = taskProbeErr ? `unknown:${taskProbeErr}` : "absent";
  }

  /* 写清单：还原时只认这份清单里的文件名 + 哈希，别的文件一律不碰。 */
  if (backupDir && savedNames.length) {
    try {
      /** @type {Record<string, {sha256:string,size:number}>} */
      const files = {};
      for (const name of savedNames) {
        const p = path.join(backupDir, name);
        files[name] = { sha256: sha256File(p), size: (fs.statSync(p) || {}).size || 0 };
      }
      fs.writeFileSync(
        path.join(backupDir, DOCTOR_BACKUP_MANIFEST),
        JSON.stringify({ batch: stamp, at: new Date().toISOString(), files }, null, 2) + "\n",
        "utf8",
      );
    } catch (e) {
      out.manifestError = String((e && /** @type {{message?: string}} */ (e).message) || e);
      /* 清单没写成 = 还原时不认这批文件，那删掉就等于永久丢失。
         把已经删掉的同源文件放回去，并让状态反映「没删成」。 */
      for (const { name, from } of savedPairs) {
        try {
          const inBatch = path.join(backupDir, name);
          if (!fs.existsSync(from) && fs.existsSync(inBatch)) {
            fs.copyFileSync(inBatch, from);
            const lower = name.toLowerCase();
            if (lower === "supervisor.cmd") out.cmd = "restored:no-manifest";
            else if (lower === "supervisor.vbs") out.vbs = "restored:no-manifest";
          }
        } catch { /* 放不回去也只能记着 */ }
      }
    }
  }

  /* 什么都没删到、也没备份出东西，就别留空目录；但只要删过东西就必须留着备份。
     探活失败（unknown:）不算「删过东西」——否则干净机器每次 apply 都留一个空批次，
     之后 restore 撞上它报 no-manifest，--revert 又误报「回滚未完全成功」。 */
  const nothingDeleted = out.cmd === "absent" && out.vbs === "absent" && out.task !== "deleted";
  if (backupReady && backupDir && nothingDeleted && savedNames.length === 0) {
    try {
      try { removeTreeNoFollowSync(backupDir); } catch { /* 删不掉不影响主流程 */ }
      out.backup = "";
      backupReady = false;
      backupDir = "";
    } catch { /* ignore */ }
  }
  return out;
}

/* schtasks 的输出编码取决于重定向目标，实测（中文 Windows）：
   - 输出到管道/文件句柄 → 系统 ANSI（936 = GBK），没有 BOM
   - 极少数环境给 UTF-16LE + BOM
   所以不能一律当 UTF-8 解，否则中文用户名会变成 U+FFFD。
   解码顺序：BOM → 零字节分布像 UTF-16 → 最后按 GBK 兜底。
   注意：这个函数只用于「读文本做校验」。落盘一律写原始字节，绝不解码再编码。 */
/** @param {Buffer | Uint8Array | string | null | undefined} buf @returns {string} */
function decodeSchTasksXml(buf) {
  if (!buf) return "";
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), "utf8");
  if (b.length === 0) return "";
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return b.slice(2).toString("utf16le");
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
    const swapped = Buffer.from(b.slice(2));
    if (swapped.length % 2 === 0) swapped.swap16();
    return swapped.toString("utf16le");
  }
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return b.slice(3).toString("utf8");
  /* 无 BOM：偶数位大量 0 基本就是 UTF-16LE 无 BOM。 */
  const head = b.slice(0, Math.min(128, b.length));
  let zeros = 0;
  for (let i = 1; i < head.length; i += 2) if (head[i] === 0) zeros += 1;
  if (head.length > 8 && zeros > head.length / 4) return b.toString("utf16le");
  /* 先按严格 UTF-8 试一次：纯 ASCII/合法 UTF-8 能解出来，含非法序列会抛。 */
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch { /* 不是 UTF-8，继续 */ }
  /* 系统 ANSI。中文机器是 GBK；其它代码页解不对也只是乱码，不会抛。 */
  for (const enc of ["gbk", "gb18030"]) {
    try {
      return new TextDecoder(enc).decode(b);
    } catch { /* 该编码不被支持 */ }
  }
  return b.toString("latin1");
}

/* 计划任务 XML 的结构断言：备份目录是用户可写的，
   /Create /XML 会原样接受里面的 Command / RunLevel / Trigger —— 等于执行任意任务定义。
   只接受「单动作、指向 DSH Doctor、不提权」的那种。 */
/** @param {string} xml @returns {string} */
function validateDoctorTaskXml(xml) {
  const s = String(xml || "");
  if (!/<Task\b/i.test(s)) return "not-a-task-xml";
  const runLevel = (/<RunLevel>([^<]*)</i.exec(s) || [])[1] || "";
  if (/highest/i.test(runLevel)) return "runlevel-escalation";
  /* 只允许单个 Principal。 */
  const principals = [...s.matchAll(/<Principal\b[\s\S]*?<\/Principal>/gi)].length;
  if (principals > 1) return `multiple-principals:${principals}`;
  const cmds = [...s.matchAll(/<Command>([^<]*)</gi)].map((m) => m[1].trim());
  if (cmds.length !== 1) return `unexpected-action-count:${cmds.length}`;

  const localAppDataRaw = String(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local") || "");
  const sysRoot = String(process.env.SystemRoot || process.env.windir || "C:\\Windows");

  /* 路径规范化：这一步是安全边界的核心。
     以前只做 trim + 去引号 + 转小写 + startsWith，`..` 完全不参与解析，
     于是 `%LOCALAPPDATA%\DSH Doctor\..\..\..\..\..\Users\Public\evil.exe` 能直接穿过前缀检查。
     现在：展开环境变量 → path.resolve 真正消掉 . 和 .. → 再去比较。 */
  /** @param {string} raw @returns {string} */
  const resolveNorm = (raw) => {
    let v = String(raw || "").trim();
    /* 剥掉开头的 wscript 开关（//B、//Nologo、//E:xxx）与引号 —— 真实任务都这么写。 */
    v = v.replace(/^(\/\/[A-Za-z]+(?::[^\s"]+)?\s+)+/, "").replace(/^(\/[A-Za-z]+\s+)+/, "");
    v = v.replace(/^"+|"+$/g, "").trim();
    v = v.replace(/%SystemRoot%/gi, sysRoot)
      .replace(/%windir%/gi, sysRoot)
      .replace(/%LOCALAPPDATA%/gi, localAppDataRaw);
    let abs;
    try {
      abs = path.resolve(v);
    } catch {
      abs = v;
    }
    return abs.replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
  };

  const cmdNorm = resolveNorm(cmds[0]);
  const doctorDir = resolveNorm(localAppDataRaw + "\\DSH Doctor"); // 不带尾斜杠

  /* 允许的命令只有两类：
     1) 本机 DSH Doctor 目录下的 supervisor.cmd / supervisor.vbs
     2) 系统目录下的 wscript.exe（参数另外校验） */
  const isSupervisor = Boolean(doctorDir)
    && cmdNorm.startsWith(doctorDir + "/")
    && /\/supervisor\.(cmd|vbs)$/i.test(cmdNorm);
  /* wscript 只认系统目录下那一个：以前是路径尾部正则，
     任意可写目录下造一个 `...\system32\wscript.exe` 就能过白名单。 */
  const sysRootNorm = resolveNorm(`${sysRoot}\\`);
  const isWscript = Boolean(sysRootNorm)
    && (cmdNorm === `${sysRootNorm}/system32/wscript.exe` || cmdNorm === `${sysRootNorm}/syswow64/wscript.exe`);
  if (!isSupervisor && !isWscript) return `unexpected-action:${cmds[0].slice(0, 80)}`;

  /* wscript 只有在真去跑 DSH Doctor 下的 vbs 时才允许。 */
  if (isWscript) {
    const argsRaw = (/<Arguments>([^<]*)</i.exec(s) || [])[1] || "";
    const argNorm = resolveNorm(argsRaw);
    if (!doctorDir || !argNorm.startsWith(doctorDir + "/") || !/\.vbs$/i.test(argNorm)) {
      return "wscript-outside-doctor";
    }
  }
  /* Arguments 里不许有内联脚本/编码参数。 */
  const argsAll = [...s.matchAll(/<Arguments>([^<]*)</gi)].map((m) => m[1]).join(" ");
  if (/(^|[\s>])(-enc|-encodedcommand|-e\s|powershell\b|cmd\s*\/c)/i.test(argsAll)) return "suspicious-arguments";
  return "";
}

/**
 * 把 stubDoctorSupervisor 备份下来的东西放回去。
 * 只在 --revert / --uninstall 时调用；找不到备份就安静返回，不影响回滚主流程。
 *
 * 只认 backup-manifest.json：不在清单里的文件、哈希对不上的文件、白名单之外的名字
 * 一律不落地。还原成功后写 .restored 标记，同一批不会被反复还原。
 */
export function restoreDoctorSupervisor() {
  if (process.platform !== "win32") return { skipped: "not_win32" };
  let root;
  try {
    root = path.join(stateDir(), "doctor-backup");
  } catch {
    return { restored: [], reason: "no-backup" };
  }
  let batches = [];
  try {
    batches = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      /* 按目录名里的时间戳排，别按纯字典序（不补零的 2026-11-9 会排到 2026-11-27 后面）。 */
      .sort((a, b) => {
        const ta = (/^(\d{4}-\d{2}-\d{2}T[\d-]+)/.exec(a) || [])[1] || "";
        const tb = (/^(\d{4}-\d{2}-\d{2}T[\d-]+)/.exec(b) || [])[1] || "";
        if (ta !== tb) return ta < tb ? 1 : -1;
        return a < b ? 1 : -1;
      });
  } catch {
    return { restored: [], reason: "no-backup" };
  }
  if (batches.length === 0) return { restored: [], reason: "no-backup" };
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const dir = path.join(local, "DSH Doctor");
  const restored = [];
  const rejected = [];
  /* 批次不是完整快照：某一批可能只备份到了 supervisor.cmd（另一个文件当时不存在）。
     以前一旦某批还原成功就直接 return，更老批次里的 supervisor.vbs 永远用不到。
     现在按「新批优先、老批只补缺」处理：同名文件由最新的批次负责，
     更老的批次只在目标位置还缺这个文件时才补，绝不覆盖已有内容。 */
  const claimedNames = new Set();
  let usedBatch = "";
  let wroteAny = false;
  let sawRestoredMarker = false;
  let batchIndex = 0;
  for (const batch of batches) {
    const src = path.join(root, batch);
    /* 已经还原过的批次：
       · 不是最新那批 → 更新的批次已经处理过（或全部被拒），到此为止，不再往前翻；
       · 是最新那批 → 不能直接 already-restored：批次不是完整快照（当时不存在的文件
         没进清单），更老批次里独有的缺失文件还要补。把本批清单里的名字认领掉，
         老批次不再碰这些名字，然后继续往前只补缺。 */
    if (fs.existsSync(path.join(src, ".restored"))) {
      try {
        const mf = JSON.parse(fs.readFileSync(path.join(src, DOCTOR_BACKUP_MANIFEST), "utf8"));
        for (const name of Object.keys((mf && mf.files) || {})) claimedNames.add(String(name).toLowerCase());
      } catch { /* 清单读不了，认领失败最多导致老批次重写同名文件 */ }
      if (batchIndex === 0) {
        sawRestoredMarker = true;
        batchIndex += 1;
        continue;
      }
      sawRestoredMarker = true;
      break;
    }
    batchIndex += 1;
    let mf = null;
    try {
      mf = JSON.parse(fs.readFileSync(path.join(src, DOCTOR_BACKUP_MANIFEST), "utf8"));
    } catch {
      /* 没有清单的批次一律不认——这也是挡「往备份目录塞文件」的主要一道门。 */
      rejected.push(`${batch}:no-manifest`);
      continue;
    }
    const entries = mf && mf.files && typeof mf.files === "object" ? Object.entries(mf.files) : [];
    if (entries.length === 0) continue;
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      return { restored, rejected, reason: "dest-not-writable" };
    }
    let wroteSomething = false;
    for (const [name, meta] of entries) {
      const lower = String(name).toLowerCase();
      if (!DOCTOR_BACKUP_ALLOWED.has(lower)) {
        rejected.push(`${batch}:${lower}:not-allowed`);
        continue;
      }
      /* 这个文件名已经被更新的批次处理过了，不再动。 */
      if (claimedNames.has(lower)) continue;
      /* 文件名必须就是纯文件名，不许带路径分隔符。 */
      if (name !== path.basename(name)) {
        rejected.push(`${batch}:${lower}:bad-name`);
        continue;
      }
      const fp = path.join(src, name);
      const wantHash = String((meta && meta.sha256) || "");
      const gotHash = sha256File(fp);
      if (!gotHash) {
        rejected.push(`${batch}:${lower}:missing`);
        continue;
      }
      if (wantHash && gotHash !== wantHash) {
        rejected.push(`${batch}:${lower}:hash-mismatch`);
        continue;
      }
      if (lower !== "dsh-doctor-supervisor.xml") {
        /* 老批次只补缺失：目标处已经有这个文件就别覆盖（那是更新的内容或用户自己改的）。
           见过已还原批（sawRestoredMarker）时同样保护——已还原批虽然没在本轮写东西，
           它还原出的文件同样不该被更老批次覆盖。 */
        const destPath = path.join(dir, name);
        if ((usedBatch || sawRestoredMarker) && fs.existsSync(destPath)) {
          claimedNames.add(lower);
          continue;
        }
      }
      if (lower === "dsh-doctor-supervisor.xml") {
        let xml = "";
        try {
          /* 备份里存的是 schtasks 的原始字节（可能是 GBK），不能当 UTF-8 读。 */
          xml = decodeSchTasksXml(fs.readFileSync(fp));
        } catch {
          rejected.push(`${batch}:${lower}:unreadable`);
          continue;
        }
        const bad = validateDoctorTaskXml(xml);
        if (bad) {
          rejected.push(`${batch}:${lower}:${bad}`);
          continue;
        }
        try {
          execFileSync("schtasks", ["/Create", "/XML", fp, "/TN", "DSH Doctor Supervisor", "/F"], {
            ...HIDDEN_EXEC,
            stdio: "ignore",
          });
          restored.push(`task:${name}`);
          wroteSomething = true;
          claimedNames.add(lower);
        } catch (e) {
          rejected.push(`${batch}:task-create-failed:${String((e && /** @type {{message?: string}} */ (e).message) || e).slice(0, 80)}`);
        }
        continue;
      }
      try {
        fs.copyFileSync(fp, path.join(dir, name));
        restored.push(name);
        wroteSomething = true;
        claimedNames.add(lower);
      } catch (e) {
        rejected.push(`${batch}:${lower}:copy-failed`);
      }
    }
    if (wroteSomething) {
      wroteAny = true;
      usedBatch = usedBatch || batch;
      /* 本批全部成功才写 .restored（partial 下次还能重试失败项）。 */
      const mine = rejected.filter((r) => String(r).startsWith(`${batch}:`));
      if (mine.length === 0) {
        try {
          fs.writeFileSync(path.join(src, ".restored"), new Date().toISOString() + "\n", "utf8");
        } catch { /* 标记写不进去就退化成可重复还原 */ }
      }
    }
  }
  if (!wroteAny) {
    /* 没写任何东西但见过 .restored：等价于旧的 already-restored 语义（成功，无需再动）。 */
    if (sawRestoredMarker) return { restored, rejected, batch: usedBatch || batches[batches.length - 1], reason: "already-restored" };
    return { restored, rejected, reason: rejected.length ? "all-rejected" : "no-backup" };
  }
  const anyRejected = rejected.length > 0;
  return {
    restored,
    rejected,
    batch: usedBatch,
    reason: anyRejected ? "partial" : "ok",
  };
}

// doctor 是独立进程，不加载 hide-console；启动改为 node + bin.js。
export function silenceDoctorSpawnFlash(dshHome = findDshHome()) {
  if (process.platform !== "win32") return "skipped_not_win32";
  const files = listDoctorCliFiles(dshHome);
  if (files.length === 0) return "missing";
  let hit = "missing";
  for (const fp of files) {
    let text;
    try {
      text = fs.readFileSync(fp, "utf8");
    } catch {
      continue;
    }
    let next = text;
    const spawnMarker = "[dsh-kernel] doctor spawn windowsHide";
    const spawnNeedle = 'import { spawn } from "node:child_process";';
    const spawnReplacement =
      'import { spawn as __dshPurgeSpawnOrig } from "node:child_process";\n' +
      "// " + spawnMarker + "\n" +
      "function spawn(file, args, options) {\n" +
      "\tconst hide = (o) => {\n" +
      "\t\tif (o == null) return { windowsHide: true };\n" +
      "\t\tif (typeof o !== \"object\") return o;\n" +
      "\t\treturn { ...o, windowsHide: true };\n" +
      "\t};\n" +
      "\tif (typeof file === \"string\" && /(?:^|[\\\\/])cmd\\.exe$/i.test(file)) {\n" +
      "\t\t// Last-resort: never show a cmd console even if a caller slips through.\n" +
      "\t\toptions = hide(options);\n" +
      "\t}\n" +
      "\tif (args != null && !Array.isArray(args)) return __dshPurgeSpawnOrig(file, hide(args));\n" +
      "\treturn __dshPurgeSpawnOrig(file, args ?? [], hide(options));\n" +
      "}\n";
    if (!next.includes(spawnMarker) && next.includes(spawnNeedle)) {
      next = next.split(spawnNeedle).join(spawnReplacement);
    }

    const specMarker = "[dsh-kernel] dsh.cmd → node bin.js (no cmd.exe)";
    const specNeedle =
      'function dshSpawnSpec(binary, args, platform = process.platform) {\n' +
      '\tif (platform === "win32") {\n' +
      '\t\tif (binary.toLowerCase().endsWith(".cmd") || binary.toLowerCase().endsWith(".bat")) return {\n' +
      '\t\t\tcommand: "cmd.exe",\n' +
      '\t\t\targs: windowsCmdShimArgs(binary, args),\n' +
      '\t\t\twindowsVerbatimArguments: true\n' +
      '\t\t};';
    const specReplacement =
      'function dshSpawnSpec(binary, args, platform = process.platform) {\n' +
      '\tif (platform === "win32") {\n' +
      '\t\tif (binary.toLowerCase().endsWith(".cmd") || binary.toLowerCase().endsWith(".bat")) {\n' +
      '\t\t\t// ' + specMarker + '\n' +
      '\t\t\ttry {\n' +
      '\t\t\t\tconst dir = dirname(binary);\n' +
      '\t\t\t\tconst candidates = [\n' +
      '\t\t\t\t\tjoin(dir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),\n' +
      '\t\t\t\t\tjoin(dir, "..", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),\n' +
      '\t\t\t\t];\n' +
      '\t\t\t\tfor (const c of candidates) if (existsSync(c)) return { command: process.execPath, args: [c, ...args] };\n' +
      '\t\t\t} catch {}\n' +
      '\t\t\treturn {\n' +
      '\t\t\t\tcommand: "cmd.exe",\n' +
      '\t\t\t\targs: windowsCmdShimArgs(binary, args),\n' +
      '\t\t\t\twindowsVerbatimArguments: true\n' +
      '\t\t\t};\n' +
      '\t\t}';
    if (!next.includes(specMarker) && next.includes(specNeedle)) {
      next = next.split(specNeedle).join(specReplacement);
    }

    // doctor 再拉起 profile 时不要继承控制台。
    const stdioMarker = "[dsh-kernel] doctor launch stdio no-inherit";
    const stdioNeedle =
      'const child = spawnDsh(realDsh, options.argv, {\n' +
      '\t\tstdio: [\n' +
      '\t\t\t"inherit",\n' +
      '\t\t\t"inherit",\n' +
      '\t\t\t"pipe"\n' +
      '\t\t],';
    const stdioReplacement =
      'const child = spawnDsh(realDsh, options.argv, {\n' +
      '\t\t// ' + stdioMarker + '\n' +
      '\t\tstdio: [\n' +
      '\t\t\t"ignore",\n' +
      '\t\t\t"ignore",\n' +
      '\t\t\t"pipe"\n' +
      '\t\t],\n' +
      '\t\twindowsHide: true,';
    if (!next.includes(stdioMarker) && next.includes(stdioNeedle)) {
      next = next.split(stdioNeedle).join(stdioReplacement);
    }

    if (next === text) {
      /* 第 6 轮 B2：三个 marker 必须全在才算"已打过"。以前用 ||，
         只打上一处就判 already，剩下两处永远补不上（stdio 控制台照旧继承）。 */
      if (text.includes(spawnMarker) && text.includes(specMarker) && text.includes(stdioMarker)) {
        hit = worseLiangshenHit(hit, "already");
      } else {
        hit = worseLiangshenHit(hit, "pattern_miss");
      }
      continue;
    }
    try {
      atomicWriteSync(fp, next, "utf8");
      hit = worseLiangshenHit(hit, "patched");
    } catch (e) {
      hit = worseLiangshenHit(hit, `error:${e}`);
    }
  }
  return hit;
}

// 市场重启不要走 powershell / dsh.cmd。
export function silenceDshmarketRestartFlash(dshHome = findDshHome()) {
  if (process.platform !== "win32") return "skipped_not_win32";
  const marker = "[dsh-kernel] market restart → node bin.js (no powershell/dsh.cmd)";
  const importNeedle = "import { tmpdir } from 'node:os';\nimport { join } from 'node:path';";
  const importReplacement =
    "import { existsSync } from 'node:fs';\n" +
    "import { tmpdir } from 'node:os';\n" +
    "import { dirname, join } from 'node:path';";
  const needle =
    "export function respawnInvocation(launch, platform = process.platform) {\n" +
    "    if (platform !== 'win32') {\n" +
    "        return { file: launch.file, args: launch.args, viaShell: launch.viaShell, detached: true };\n" +
    "    }\n";
  const replacement =
    "export function respawnInvocation(launch, platform = process.platform) {\n" +
    "    if (platform !== 'win32') {\n" +
    "        return { file: launch.file, args: launch.args, viaShell: launch.viaShell, detached: true };\n" +
    "    }\n" +
    "    // " + marker + "\n" +
    "    {\n" +
    "        const resolveBin = (file) => {\n" +
    "            try {\n" +
    "                if (typeof file === 'string' && /[\\\\/]bin\\.js$/i.test(file) && existsSync(file))\n" +
    "                    return { file: nodeExecutable(), args: launch.args, viaShell: false, detached: true };\n" +
    "                const dir = typeof file === 'string' ? dirname(file) : '';\n" +
    "                const candidates = [\n" +
    "                    join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),\n" +
    "                    join(dir, '..', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),\n" +
    "                ];\n" +
    "                for (const c of candidates) if (existsSync(c))\n" +
    "                    return { file: nodeExecutable(), args: [c, ...launch.args], viaShell: false, detached: true };\n" +
    "            } catch {}\n" +
    "            return null;\n" +
    "        };\n" +
    "        if (!launch.viaShell) {\n" +
    "            const hit = resolveBin(launch.args?.find?.((a) => typeof a === 'string' && /[\\\\/]bin\\.js$/i.test(a)) || launch.file);\n" +
    "            if (hit) return hit;\n" +
    "            return { file: launch.file, args: launch.args, viaShell: false, detached: true };\n" +
    "        }\n" +
    "        const shim = /\\.(?:cmd|bat)$/iu.test(launch.file) ? launch.file : `${launch.file}.cmd`;\n" +
    "        const hit = resolveBin(shim);\n" +
    "        if (hit) return hit;\n" +
    "    }\n";
  const files = listDshmarketRestartFiles(dshHome);
  if (files.length === 0) return "missing";
  let hit = "missing";
  for (const fp of files) {
    let text;
    try {
      text = fs.readFileSync(fp, "utf8");
    } catch {
      continue;
    }
    let next = text;
    if (!next.includes("existsSync") && next.includes(importNeedle)) {
      next = next.replace(importNeedle, importReplacement);
    }
    if (next.includes(marker)) {
      hit = worseLiangshenHit(hit, "already");
      if (next !== text) {
        try {
          atomicWriteSync(fp, next, "utf8");
        } catch (e) {
          hit = worseLiangshenHit(hit, `error:${e}`);
        }
      }
      continue;
    }
    if (!next.includes(needle)) {
      hit = worseLiangshenHit(hit, "pattern_miss");
      continue;
    }
    next = next.replace(needle, replacement);
    if (next === text) {
      hit = worseLiangshenHit(hit, "pattern_miss");
      continue;
    }
    try {
      atomicWriteSync(fp, next, "utf8");
      hit = worseLiangshenHit(hit, "patched");
    } catch (e) {
      hit = worseLiangshenHit(hit, `error:${e}`);
    }
  }
  return hit;
}

/** @param {string} dshHome @returns {string[]} */
function listDshmarketRestartFiles(dshHome) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} fp */
  const push = (fp) => {
    if (fp && isFile(fp) && !out.includes(fp)) out.push(fp);
  };
  const profilesRoot = path.join(dshHome, "profiles");
  push(path.join(profilesRoot, "web", "node_modules", "dshmarket", "lib", "restart.js"));
  push(path.join(profilesRoot, "desktop", "node_modules", "dshmarket", "lib", "restart.js"));
  if (isDir(profilesRoot)) {
    try {
      for (const name of fs.readdirSync(profilesRoot)) {
        push(path.join(profilesRoot, name, "node_modules", "dshmarket", "lib", "restart.js"));
      }
    } catch {}
  }
  return out;
}

/** @param {string} dshHome @returns {string[]} */
function listDoctorCliFiles(dshHome) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} fp */
  const push = (fp) => {
    if (fp && isFile(fp) && !out.includes(fp)) out.push(fp);
  };
  const profilesRoot = path.join(dshHome, "profiles");
  push(path.join(profilesRoot, "web", "node_modules", "@linxin666", "dsh-doctor", "lib", "cli.mjs"));
  push(path.join(profilesRoot, "desktop", "node_modules", "@linxin666", "dsh-doctor", "lib", "cli.mjs"));
  // dsh-web-all 嵌套副本。
  push(path.join(profilesRoot, "web", "node_modules", "@linxin666", "dsh-web-all", "node_modules", "@linxin666", "dsh-doctor", "lib", "cli.mjs"));
  if (isDir(profilesRoot)) {
    try {
      for (const ent of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const base = path.join(profilesRoot, ent.name, "node_modules", "@linxin666", "dsh-doctor", "lib", "cli.mjs");
        push(base);
      }
    } catch {}
  }
  return out;
}

export { listDshmarketRestartFiles, listDoctorCliFiles };
