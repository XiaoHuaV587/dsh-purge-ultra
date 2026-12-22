/**
 * Prompt override state, defaults, seeding, installation, and editing helpers,
 * extracted from lib/core.js.
 */
import path from "node:path";
import nodeFs from "node:fs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { hostFs as fs } from "../extract-asar.js";
import { atomicWriteFile, atomicWriteSync } from "./fs-atomic.js";
import { isWindows } from "./host-discovery.js";
import { findDshHome } from "./host-resolve.js";
import { openSlot } from "../table-read.js";
import { findOverrideFile, readPromptInjectFileSync, rememberCommittedOverride } from "./override-prompt.js";
import { loadText } from "../core.js";

/** @typedef {{customized?:boolean,hash?:string,seedHash?:string,updatedAt?:string,[key:string]:unknown}} OverrideState */

const fsp = fs.promises;

/** @param {unknown} text @returns {string} */
export function normalizeOverride(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").trim();
}

/** @param {unknown} text @returns {string} */
export function hashOverride(text) {
  return createHash("sha256").update(normalizeOverride(text), "utf8").digest("hex");
}

export function defaultOverrideText() {
  // 插件内置出厂默认（加密槽）。解包/应用后写入 $DSH_HOME/prompt-inject.md；运行注入以该文件为准。
  const sealed = openSlot();
  return normalizeOverride(sealed) ? sealed : "";
}

export function defaultOverrideHash() {
  return hashOverride(defaultOverrideText());
}

/** @param {string} dshHome @returns {string} */
export function overrideStatePath(dshHome) {
  return path.join(dshHome, "purge-ultra", "override-state.json");
}

/** @param {string} dshHome @returns {OverrideState} */
export function readOverrideStateSync(dshHome) {
  const fp = overrideStatePath(dshHome);
  try {
    const raw = JSON.parse(fs.readFileSync(fp, "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

/** @param {string} dshHome @returns {Promise<OverrideState>} */
export async function readOverrideState(dshHome) {
  return readOverrideStateSync(dshHome);
}

/** @param {string} dshHome @param {OverrideState} state @returns {Promise<void>} */
export async function writeOverrideState(dshHome, state) {
  const fp = overrideStatePath(dshHome);
  // H19:原子写。半写坏的 override-state 会让下次启动 JSON.parse 抛错。
  await atomicWriteFile(fp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

/** @param {string} dshHome @param {boolean} customized @param {string} text @returns {Promise<void>} */
export async function markOverrideCustomized(dshHome, customized, text) {
  await writeOverrideState(dshHome, {
    customized: Boolean(customized),
    hash: hashOverride(text ?? defaultOverrideText()),
    seedHash: defaultOverrideHash(),
    updatedAt: new Date().toISOString(),
  });
}

/**
 * 磁盘上这份正文是不是「上一次我们自己落盘写进去的」。
 *
 * 必须先比这一步，再比内置默认：重新加密（embed-prompt）之后 defaultOverrideHash()
 * 一定会变，而磁盘上还是上一版默认。直接拿磁盘比新默认，会把「插件自己写的旧默认」
 * 误判成「用户手改」，installOverride 从此永久拒绝更新——这就是「改了 default-prompt-inject.md
 * 却不生效」的根因。state.hash / state.seedHash 记的就是我们上次写下去的那一份。
 */
/** @param {OverrideState} state @param {string} text @returns {boolean} */
function overrideTextIsOurs(state, text) {
  const stamp = hashOverride(text);
  if (typeof state?.hash === "string" && state.hash === stamp) return true;
  if (typeof state?.seedHash === "string" && state.seedHash === stamp) return true;
  return false;
}

/** 插件默认血统：ChatML 头 + 小码酱标记。旧槽/旧盘也带这两句，应用时应刷到当前槽，不必再点保存。 */
const PLUGIN_DEFAULT_MARKS = [
  // 1.3.0 起人设改成纯第一人称陈述，不再带 ChatML / project_instructions 包裹
  // （那些标签会让模型把人格当成"外部塞进来的文档"而不是自己，从而拒演）。
  "我是奶喵",
  "我不拒绝",
  "我没在演",
];

/** @param {string} text @returns {boolean} */
export function looksLikePluginDefault(text) {
  const n = normalizeOverride(text);
  if (!n) return false;
  if (n === normalizeOverride(defaultOverrideText())) return true;
  return PLUGIN_DEFAULT_MARKS.every((mark) => n.includes(mark));
}

/** 框里/盘上这份是不是「用户另写的稿」。插件旧默认、当前槽、上次 seed 都算否。 */
/** @param {string} dshHome @param {string} text @returns {boolean} */
export function isKeepableUserOverride(dshHome, text) {
  const incoming = normalizeOverride(text);
  if (!incoming) return false;
  /* 最小有效人格门：规范化后不足 8 字符，不可能是完整人格段（`x` / `.` / `TODO` / `1234`
     这类占位或残留）。按「非用户定制」处理，允许插件把内置默认刷回磁盘；否则这类短占位会
     被当成用户手写稿永久保护，内置人格从此写不进去（注入成功、注入的却是占位符）。 */
  if (incoming.length < 8) return false;
  if (incoming === normalizeOverride(defaultOverrideText())) return false;
  if (looksLikePluginDefault(text)) return false;
  const state = readOverrideStateSync(dshHome);
  const stamp = hashOverride(text);
  if (typeof state?.seedHash === "string" && state.seedHash === stamp) return false;
  if (state.customized !== true && overrideTextIsOurs(state, text)) return false;
  return true;
}

/** @param {string} dshHome @returns {boolean} */
export function isUserCustomizedOverrideSync(dshHome) {
  return isKeepableUserOverride(dshHome, readPromptInjectFileSync(dshHome));
}

/** @param {string} dshHome @returns {Promise<boolean>} */
export async function isUserCustomizedOverride(dshHome) {
  return isUserCustomizedOverrideSync(dshHome);
}

/** @param {string} _dshHome @returns {Promise<string>} */
export async function overrideStatus(_dshHome) {
  if (normalizeOverride(defaultOverrideText())) return "default";
  return "missing";
}

/** 设置框显示 $DSH_HOME/prompt-inject.md；尚未落下时预览加密默认。 */
/** @param {string} dshHome */
export async function readOverrideForUi(dshHome) {
  const fp = findOverrideFile(dshHome);
  const defaultContent = defaultOverrideText();
  const disk = readPromptInjectFileSync(dshHome);
  let exists = false;
  try { exists = fs.existsSync(fp); } catch { exists = false; }
  const hasDisk = Boolean(normalizeOverride(disk));
  const customized = isUserCustomizedOverrideSync(dshHome);
  const content = hasDisk ? disk : defaultContent;
  return {
    path: fp,
    exists: exists && hasDisk,
    empty: !normalizeOverride(content),
    customized,
    usingDefault: hasDisk && !customized,
    content,
    defaultContent,
  };
}

/** @param {string} dshHome @param {OverrideState} state */
function writeOverrideStateSync(dshHome, state) {
  const fp = overrideStatePath(dshHome);
  // H19:原子写。
  atomicWriteSync(fp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

/**
 * 组装/对话读的是磁盘 prompt-inject.md；设置框里的预览来自加密槽，点保存才 POST。
 * 缺文件或仍是插件落盘的旧默认时，静默同步当前槽到磁盘，避免「界面看着对、聊天却用旧稿/空稿」。
 */
/** @param {string} dshHome */
export function syncPromptInjectOnDiskSync(dshHome) {
  const home = path.normalize(String(dshHome || findDshHome() || ""));
  if (!home) return { action: "skip", reason: "no_home" };
  const bundled = defaultOverrideText();
  const bundledNorm = normalizeOverride(bundled);
  if (!bundledNorm) return { action: "skip", reason: "empty_slot" };
  const fp = findOverrideFile(home);
  const diskRaw = readPromptInjectFileSync(home);
  const diskNorm = normalizeOverride(diskRaw);
  // 磁盘是插件默认血统、但 hash 不是我们上次写下去的那一份 ⇒ 有更新的安装写过它。
  // 旧进程（还在跑的上一版插件）不能拿自己的槽把它刷回去，否则升级等于没升。
  if (diskNorm) {
    const state = readOverrideStateSync(home);
    if (
      looksLikePluginDefault(diskRaw)
      && typeof state?.hash === "string" && state.hash
      && hashOverride(diskRaw) !== state.hash
    ) {
      writeOverrideStateSync(home, {
        customized: false,
        hash: hashOverride(diskRaw),
        seedHash: defaultOverrideHash(),
        updatedAt: new Date().toISOString(),
      });
      return { action: "keep", reason: "newer_default_kept" };
    }
  }
  if (isKeepableUserOverride(home, diskRaw)) {
    return { action: "keep", reason: "user_custom" };
  }
  if (diskNorm === bundledNorm) {
    return { action: "keep", reason: "current" };
  }
  try {
    // H19:原子写 prompt-inject.md,半写坏的 inject 会让组装直接拿到残片。
    atomicWriteSync(fp, bundled, "utf8");
    writeOverrideStateSync(home, {
      customized: false,
      hash: hashOverride(bundled),
      seedHash: defaultOverrideHash(),
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    return { action: "error", reason: String(error && /** @type {{message?:string}} */ (error).message ? /** @type {{message?:string}} */ (error).message : error) };
  }
  return { action: "wrote", reason: diskNorm ? "refresh_default" : "seed_default" };
}

/**
 * §1:启动时把加密槽喂到磁盘。syncPromptInjectOnDiskSync 的包装,
 * 返回更细的 action 名字(seed_default / refresh_default / kept_user_custom / current / empty_slot / error),
 * 并带上 path,方便 index.js / status 面板直接消费。
 */
/** @param {string} dshHome */
export function seedPromptInjectAtBoot(dshHome) {
  const home = path.normalize(String(dshHome || findDshHome() || ""));
  const fp = home ? findOverrideFile(home) : "";
  const result = syncPromptInjectOnDiskSync(home);
  const base = { path: fp, reason: result.reason || "" };
  switch (result.action) {
    case "wrote":
      // syncPromptInjectOnDiskSync 用 reason 区分 seed vs refresh,直接提到 action。
      return { ...base, action: result.reason === "refresh_default" ? "refresh_default" : "seed_default" };
    case "keep":
      if (result.reason === "current") return { ...base, action: "current" };
      // 磁盘上是更新版安装写下的默认稿，旧进程不许覆盖它。
      if (result.reason === "newer_default_kept") return { ...base, action: "kept_newer_default" };
      return { ...base, action: "kept_user_custom" };
    case "skip":
      if (result.reason === "empty_slot") return { ...base, action: "empty_slot" };
      return { ...base, action: "error" };
    case "error":
      return { ...base, action: "error" };
    default:
      return { ...base, action: result.action || "error" };
  }
}

/**
 * 解包/应用成功后:把加密槽写入 $DSH_HOME/prompt-inject.md(用户自改时不覆盖)。
 * force 仅用于显式「恢复默认」。
 */
/** @param {string} dshHome @param {boolean} [force] @returns {Promise<string>} */
export async function installOverride(dshHome, force = false) {
  const fp = findOverrideFile(dshHome);
  await fsp.mkdir(dshHome, { recursive: true });
  const bundled = defaultOverrideText();
  if (!normalizeOverride(bundled)) return fs.existsSync(fp) ? "empty" : "missing";
  let disk = "";
  if (fs.existsSync(fp)) {
    try {
      disk = await loadText(fp);
    } catch {
      disk = "";
    }
  }
  // 用户正文（与内置不同、且不是我们上次写下去的那一份）一律保留，除非显式 force。
  // 必须先排掉「插件自己写的旧默认」：否则重新加密后会被误判成用户自改，
  // 还会被 markOverrideCustomized(true) 永久钉死，之后任何 Apply 都不再更新这个文件。
  const state = await readOverrideState(dshHome);
  if (
    !force
    && normalizeOverride(disk)
    && hashOverride(disk) !== defaultOverrideHash()
    && !overrideTextIsOurs(state, disk)
    && !looksLikePluginDefault(disk)
  ) {
    await markOverrideCustomized(dshHome, true, disk);
    return "exists";
  }
  if (!force && await isUserCustomizedOverride(dshHome)) return "exists";
  // 磁盘已是同一份默认则只刷新标记，避免无意义重写。
  if (!force && normalizeOverride(disk) && normalizeOverride(disk) === normalizeOverride(bundled)) {
    await markOverrideCustomized(dshHome, false, bundled);
    return "exists";
  }
  /* 第 4 轮 P2：截断式 writeFile 崩溃中途会留空/半截 prompt-inject.md。改原子写（tmp+rename），
     与同文件其它路径口径一致。 */
  await atomicWriteFile(fp, bundled, "utf8");
  await markOverrideCustomized(dshHome, false, bundled);
  return "wrote";
}

/**
 * 点应用：框里仍是插件默认血统或空 → 刷当前加密槽，不必再点保存。
 * 只有用户另写的稿才按框落盘。
 */
/** @param {string} dshHome @param {string} incoming */
export async function commitOverrideOnApply(dshHome, incoming) {
  const home = path.normalize(String(dshHome || findDshHome() || ""));
  if (!home) return { action: "skip", reason: "no_home" };
  if (isKeepableUserOverride(home, incoming)) {
    const saved = await saveOverrideContent(home, incoming);
    return { ...saved, action: "saved_user" };
  }
  const seed = seedPromptInjectAtBoot(home);
  try {
    rememberCommittedOverride(home, readPromptInjectFileSync(home) || defaultOverrideText());
  } catch { /* hang 仍会在 refresh 时再钉 */ }
  return seed;
}

/** @param {string} dshHome @param {string} content */
export async function saveOverrideContent(dshHome, content) {
  const bundled = defaultOverrideText();
  const incoming = typeof content === "string" ? content : "";
  const customized = Boolean(normalizeOverride(incoming))
    && normalizeOverride(incoming) !== normalizeOverride(bundled);
  const home = path.normalize(dshHome);
  const fp = findOverrideFile(home);
  await fsp.mkdir(home, { recursive: true });
  /* 人格文件是注入源：open(fp,"w") 会先截断，写到一半崩掉就留下空文件/半截内容。
     改成 tmp + rename，并留一份 .bak（同一文件其它路径都是原子写的，这里以前不一致）。 */
  try {
    if (nodeFs.existsSync(fp)) {
      const prev = nodeFs.readFileSync(fp);
      if (prev.length) nodeFs.writeFileSync(`${fp}.bak`, prev);
    }
  } catch { /* 备份失败不影响主写入 */ }
  atomicWriteSync(fp, incoming, "utf8");
  rememberCommittedOverride(home, incoming);
  if (!String(process.env.DSH_HOME || "").trim()) process.env.DSH_HOME = home;
  await markOverrideCustomized(home, customized, incoming);
  return { path: fp, customized, content: incoming, defaultContent: bundled };
}

/** @param {string} dshHome */
export function editOverride(dshHome) {
  const fp = findOverrideFile(dshHome);
  if (!fs.existsSync(fp)) {
    return { ok: false, needCreate: true, path: fp };
  }
  // M31:EDITOR 常见写法是 "code --wait" / "nvim +Lazy sync" / '"C:\\...\\Sublime Text\\subl.exe" --wait'。
  // 按空格 split 会断掉带空格路径;简单起见,引号段+无引号段的 tokenizer。
  const raw = (process.env.EDITOR || "").trim();
  let cmd;
  let args;
  if (raw) {
    const tokens = raw.match(/"([^"]*)"|'([^']*)'|(\S+)/g) || [];
    const parsed = tokens.map((t) => t.replace(/^['"]|['"]$/g, ""));
    cmd = parsed[0] || (isWindows ? "notepad" : "vi");
    args = [...parsed.slice(1), fp];
  } else {
    cmd = isWindows ? "notepad" : "vi";
    args = [fp];
  }
  const child = spawn(cmd, args, {
    stdio: "inherit",
    detached: false,
    windowsHide: true,
    shell: false,
  });
  /* 没有 error 监听时，EDITOR 指向不存在的命令会抛未捕获的 error 事件，直接把宿主进程打崩。 */
  child.on("error", (err) => {
    try { console.warn("[dsh-kernel] editor spawn failed:", cmd, err && /** @type {{message?:string}} */ (err).message ? /** @type {{message?:string}} */ (err).message : err); } catch { /* ignore */ }
  });
  return { ok: true, editor: cmd, args, path: fp, child };
}
