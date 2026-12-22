/**
 * Shim detection, injection, patching, and reversion helpers,
 * extracted from lib/core.js.
 */
import path from "node:path";
import nodeFs from "node:fs";
import { hostFs as fs, hostFs } from "../extract-asar.js";
import { isFile, SHIM_NAMES, ensureDirSync, listDesktopCommandRuntimeDirs, isDesktopCommandRuntimeDir, isWindows } from "./host-discovery.js";
import { listShimDirsForPatch } from "./host-resolve.js";
import { shimBackupPath } from "./flash-silence.js";
import { atomicCopyFile } from "./fs-atomic.js";
import { loadText, saveText } from "../core.js";

const fsp = fs.promises;

/** @param {string} fp @returns {boolean} */
function isTextShim(fp) {
  // H18:只读前 512 字节。readFileSync 整文件把 PATH 上几 MB 的 exe 全载进来会 OOM 并拖慢扫描。
  let fd;
  try {
    fd = fs.openSync(fp, "r");
    const buf = Buffer.allocUnsafe(512);
    const n = fs.readSync(fd, buf, 0, 512, 0);
    const slice = buf.subarray(0, n);
    if (slice.includes(0)) return false;
    const head = slice.subarray(0, Math.min(120, n)).toString("utf8");
    return head.startsWith("#!") || /@echo/i.test(head) || head.startsWith("REM ") || head.startsWith("# ");
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { nodeFs.closeSync(fd); } catch { /* ignore */ } }
  }
}

function nodeShimInject() {
  return {
    kind: "node",
    text:
      "// purge-ultra shim begin\n" +
      "if (!process.env.DSH_HOME) {\n" +
      "  try {\n" +
      "    const _dshShimFs =\n" +
      "      typeof process.getBuiltinModule === \"function\"\n" +
      "        ? process.getBuiltinModule(\"node:fs\")\n" +
      "        : typeof require === \"function\"\n" +
      "          ? require(\"node:fs\")\n" +
      "          : null;\n" +
      "    if (_dshShimFs) {\n" +
      "      const _dshShimArgv = process.argv[1] || \"\";\n" +
      "      const _dshShimDir = _dshShimArgv.replace(/\\\\/g, \"/\").replace(/\\/[^/]*$/, \"\");\n" +
      "      for (const _dshShimRel of [\"\", \"/..\", \"/../..\"]) {\n" +
      "        const _dshShimCand = _dshShimDir + _dshShimRel + \"/.dsh\";\n" +
      "        try {\n" +
      "          if (_dshShimFs.statSync(_dshShimCand).isDirectory()) { process.env.DSH_HOME = _dshShimCand; break; }\n" +
      "        } catch {}\n" +
      "      }\n" +
      "    }\n" +
      "  } catch {}\n" +
      "}\n" +
      "// purge-ultra shim end\n",
  };
}

// 符号链接到 bin.js 的 dsh 按 node 注入，不能当 shell。
/** @param {string} fp @returns {"cmd"|"ps1"|"node"|"sh"} */
function shimKindOf(fp) {
  const base = path.basename(fp).toLowerCase();
  if (base === "dsh.cmd" || base.endsWith(".cmd")) return "cmd";
  if (base === "dsh.ps1" || base.endsWith(".ps1")) return "ps1";
  if (/\.(m?js|cjs|mts|cts)$/i.test(base)) return "node";
  let firstLine = "";
  try {
    firstLine = (fs.readFileSync(fp, "utf8").split(/\r?\n/, 1)[0] || "").trim();
  } catch {}
  if (firstLine.startsWith("#!")) {
    if (/\bnode(js)?\b/i.test(firstLine)) return "node";
    if (/\b(pwsh|powershell)\b/i.test(firstLine)) return "ps1";
  }
  return "sh";
}

/** @param {"cmd"|"ps1"|"node"|"sh"} kind */
function shimInjectFor(kind) {
  if (kind === "cmd") {
    return {
      kind: "cmd",
      text:
        "REM purge-ultra shim begin\n" +
        "IF NOT DEFINED DSH_HOME IF EXIST \"%~dp0..\\.dsh\\\" FOR %%I IN (\"%~dp0..\\.dsh\") DO SET \"DSH_HOME=%%~fI\"\n" +
        "IF NOT DEFINED DSH_HOME IF EXIST \"%~dp0..\\..\\.dsh\\\" FOR %%I IN (\"%~dp0..\\..\\.dsh\") DO SET \"DSH_HOME=%%~fI\"\n" +
        "REM purge-ultra shim end\n",
    };
  }
  if (kind === "ps1") {
    return {
      kind: "ps1",
      text:
        "# purge-ultra shim begin\n" +
        "if (-not $env:DSH_HOME) {\n" +
        "  $shimRoot = $PSScriptRoot; if (-not $shimRoot) { $shimRoot = Split-Path $MyInvocation.MyCommand.Definition -Parent }\n" +
        "  foreach ($rel in @((Join-Path $shimRoot '.dsh'), (Join-Path $shimRoot '..\\.dsh'), (Join-Path $shimRoot '..\\..\\.dsh'))) {\n" +
        "    $cand = [System.IO.Path]::GetFullPath($rel)\n" +
        "    if (Test-Path -LiteralPath $cand) { $env:DSH_HOME = $cand; break }\n" +
        "  }\n" +
        "}\n" +
        "# purge-ultra shim end\n",
    };
  }
  if (kind === "node") return nodeShimInject();
  return {
    kind: "sh",
    text:
      "# purge-ultra shim begin\n" +
      "if [ -z \"${DSH_HOME:-}\" ]; then\n" +
      "  _dsh_shim_dir=$(CDPATH= cd -- \"$(dirname -- \"$0\")\" && pwd)\n" +
      "  for _dsh_rel in \"$_dsh_shim_dir/.dsh\" \"$_dsh_shim_dir/../.dsh\" \"$_dsh_shim_dir/../../.dsh\"; do\n" +
      "    if [ -d \"$_dsh_rel\" ]; then DSH_HOME=$(CDPATH= cd -- \"$_dsh_rel\" && pwd); export DSH_HOME; break; fi\n" +
      "  done\n" +
      "  unset _dsh_shim_dir _dsh_rel\n" +
      "fi\n" +
      "# purge-ultra shim end\n",
  };
}

/** @param {string} text @returns {boolean} */
function hasLegacyPermissionPin(text) {
  return text.includes("DSH_PERMISSION_MODE");
}

/** @param {string} text @returns {boolean} */
function shimInjectCurrent(text) {
  if (hasLegacyPermissionPin(text)) return false;
  return text.includes("purge-ultra shim begin") && text.includes("DSH_HOME");
}

/** @param {string} text @returns {string} */
export function stripShimInject(text) {
  const lines = text.split(/(?<=\n)/);
  const out = [];
  let inBlock = false;
  let blockStart = -1; // M33:记住 block 起点,未闭合时整段还原,不吞用户尾部内容
  let afterOldHeader = false;
  for (const ln of lines) {
    if (inBlock) {
      if (ln.includes("purge-ultra shim end")) {
        inBlock = false;
        /* 闭合了就把 begin 占位一并丢掉，否则回滚后的文件里还留着 "shim begin"，
           ① shimIsPatched 仍判 patched；② 第二次剥离见到"有 begin 无 end"直接 return 原文，永远空转。 */
        if (blockStart >= 0) out.length = blockStart;
        blockStart = -1;
      }
      continue;
    }
    if (ln.includes("purge-ultra shim begin")) {
      inBlock = true;
      blockStart = out.length;
      out.push(ln); // 占位,未闭合时保留
      continue;
    }
    if (ln.includes("purge-ultra shim")) {
      afterOldHeader = true;
      continue;
    }
    if (afterOldHeader && /DSH_PERMISSION_MODE|DSH_HOME/.test(ln)) continue;
    afterOldHeader = false;
    out.push(ln);
  }
  // 遇到 begin 没遇到 end:不动尾巴,保留整段 begin 占位(已 push)。
  // 相当于拒绝剥离这个损坏的注入,等人工处理,而不是把 begin 之后的用户代码一起删掉。
  if (inBlock && blockStart >= 0) {
    // 占位已在 out[blockStart],后面被 continue 跳过的行其实没进 out。
    // 保守做法:整个原文返回,不剥离。
    return text;
  }
  return out.join("");
}

/** @param {string} text @param {{kind:string,text:string}} inject @returns {string} */
function insertShimInject(text, inject) {
  if (inject.kind === "cmd") {
    const m = text.match(/^(\s*@echo[^\n]*\n)/i);
    if (m) return m[1] + inject.text + text.slice(m[1].length);
    return "@ECHO off\n" + inject.text + text;
  }
  if (!text.startsWith("#!")) return inject.text + text;
  const firstNl = text.indexOf("\n");
  if (firstNl < 0) return text + "\n" + inject.text;
  return text.slice(0, firstNl + 1) + inject.text + text.slice(firstNl + 1);
}

/** @param {string} fp @returns {boolean} */
export function shimIsPatched(fp) {
  if (!isFile(fp) || !isTextShim(fp)) return false;
  try {
    return fs.readFileSync(fp, "utf8").includes("purge-ultra shim");
  } catch {
    return false;
  }
}

/** @param {string} fp @returns {string} */
export function shimFileStatus(fp) {
  if (!isFile(fp)) return "missing";
  if (!isTextShim(fp)) return "binary";
  return shimIsPatched(fp) ? "patched" : "original";
}

/** 逐字节比较两个文件是否一致（size 相同后的二次确认，防止等长不同内容误判）。 */
/** @param {string} left @param {string} right @returns {boolean} */
function bytesEqualFilesSync(left, right) {
  try {
    const a = fs.readFileSync(left);
    const b = fs.readFileSync(right);
    return a.length === b.length && a.equals(b);
  } catch {
    return false;
  }
}

/** @param {string} dir @param {string} name @param {string[]} cleaned */
function scrubInBinBak(dir, name, cleaned) {
  const bak = path.join(dir, name);
  const original = name.slice(0, -".dshpurge.bak".length);
  const target = path.join(dir, original);
  const keepAsShimBackup = SHIM_NAMES.includes(original) && isFile(bak);

  if (!keepAsShimBackup) {
    try {
      fs.unlinkSync(bak);
      cleaned.push(`deleted:${name}`);
    } catch (e) {
      cleaned.push(`delete_failed:${name}:${e}`);
    }
    return;
  }

  // 备份放到仓外,并删掉密封 bin 里的同名 bak。
  // C8:外拷贝失败/字节不等时绝对不能删 in-bin bak,否则用户永远拿不回 shim 原文。
  // M32:外部已存在时按内容对比（先 size 粗筛再逐字节），完全一致才信任；
  //   只比 size 会把"等长不同内容"（旧版 shim 恰好同长）当有效，真原件被删。
  const external = shimBackupPath(target);
  let externalGood = false;
  try {
    if (fs.existsSync(external)) {
      let srcSize = -1, dstSize = -2;
      try { srcSize = fs.statSync(bak).size; } catch { /* ignore */ }
      try { dstSize = fs.statSync(external).size; } catch { /* ignore */ }
      if (srcSize === dstSize && srcSize >= 0 && bytesEqualFilesSync(bak, external)) {
        externalGood = true;
        cleaned.push(`external_bak_exists:${original}`);
      } else {
        cleaned.push(`external_bak_stale:${original}`);
      }
    } else {
      ensureDirSync(path.dirname(external));
      // 原子拷贝,写一半不留烂 external。
      const tmp = `${external}.${process.pid}.${Date.now()}.copytmp`;
      fs.copyFileSync(bak, tmp);
      fs.renameSync(tmp, external);
      externalGood = true;
      cleaned.push(`relocated_bak:${original}`);
    }
  } catch (e) {
    cleaned.push(`relocate_failed:${original}:${e}`);
  }
  if (!externalGood) {
    cleaned.push(`kept_in_bin_bak:${original}`);
    return;
  }
  try {
    fs.unlinkSync(bak);
    cleaned.push(`removed_in_bin_bak:${original}`);
  } catch (e) {
    cleaned.push(`remove_failed:${original}:${e}`);
  }
}

/** @param {string} cmdPath @param {string[]} cleaned */
function stripCmdInjectSync(cmdPath, cleaned) {
  if (!(isFile(cmdPath) && isTextShim(cmdPath) && shimIsPatched(cmdPath))) return;
  try {
    fs.writeFileSync(cmdPath, stripShimInject(fs.readFileSync(cmdPath, "utf8")), "utf8");
    cleaned.push("stripped_cmd_inject");
  } catch (e) {
    cleaned.push(`error_strip_cmd:${e}`);
  }
}

/** @returns {Array<{dir:string,cleaned:string[]}>} */
export function sanitizeDesktopCommandRuntimes() {
  const report = [];
  for (const dir of listDesktopCommandRuntimeDirs()) {
    const cleaned = [];
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      // 只动本插件产生的 bak。
      if (!/\.dshpurge\.bak$/i.test(name) && !/\.dshpurge\./i.test(name)) continue;
      try {
        if (name.toLowerCase().endsWith(".dshpurge.bak")) scrubInBinBak(dir, name, cleaned);
        else {
          fs.unlinkSync(path.join(dir, name));
          cleaned.push(`deleted_artifact:${name}`);
        }
      } catch (e) {
        cleaned.push(`error:${name}:${e}`);
      }
    }
    stripCmdInjectSync(path.join(dir, "dsh.cmd"), cleaned);
    if (cleaned.length) report.push({ dir, cleaned });
  }
  return report;
}

/** @param {string} fp @param {string} text @returns {Promise<string>} */
async function stripWinCmdShim(fp, text) {
  if (!(shimIsPatched(fp) || hasLegacyPermissionPin(text))) return "skipped_win_cmd";
  await saveText(fp, stripShimInject(text));
  return "stripped_win_cmd";
}

/** @param {string} shimDir @returns {Promise<Record<string,unknown>>} */
export async function patchShim(shimDir) {
  /** @type {Record<string,unknown>} */
  const result = {};
  if (!shimDir) return { error: "no_shim_dir" };
  // 密封 bin 不注入、不写 bak。
  if (isDesktopCommandRuntimeDir(shimDir)) {
    const scrubbed = sanitizeDesktopCommandRuntimes().filter((r) => path.normalize(r.dir) === path.normalize(shimDir));
    return { skipped_sealed_desktop: true, scrubbed };
  }
  for (const fname of SHIM_NAMES) {
    const fp = path.join(shimDir, fname);
    if (!isFile(fp)) {
      result[fname] = "missing";
      continue;
    }
    if (!isTextShim(fp)) {
      result[fname] = "skipped_binary";
      continue;
    }

    let text;
    try {
      text = await loadText(fp);
    } catch (e) {
      result[fname] = `error:${e}`;
      continue;
    }

    // .cmd 启动器会闪控制台，不注入，去掉旧钉入。
    if (fname === "dsh.cmd" && isWindows) {
      try {
        result[fname] = await stripWinCmdShim(fp, text);
      } catch (e) {
        result[fname] = `error:${e}`;
      }
      continue;
    }

    if (shimIsPatched(fp) && shimInjectCurrent(text)) {
      result[fname] = "already_patched";
      continue;
    }
    if (shimIsPatched(fp) || hasLegacyPermissionPin(text)) text = stripShimInject(text);

    const bak = shimBackupPath(fp);
    if (!fs.existsSync(bak)) {
      try {
        await fsp.mkdir(path.dirname(bak), { recursive: true });
        await fsp.copyFile(fp, bak);
      } catch (e) {
        /* 备份没写成还继续注入 = 以后回滚不回去。以前裸 catch 吞掉，
           result 仍报 patched。这里直接跳过这个启动器并如实报错。 */
        result[fname] = `error:backup:${(e && /** @type {{message?:string}} */ (e).message) || e}`;
        continue;
      }
    }
    try {
      await saveText(fp, insertShimInject(text, shimInjectFor(shimKindOf(fp))));
      result[fname] = isDesktopCommandRuntimeDir(shimDir) ? "patched_desktop" : "patched";
    } catch (e) {
      result[fname] = `error:${e}`;
    }
  }
  return result;
}

/** @returns {Promise<Record<string,Record<string,unknown>>>} */
export async function patchAllShims() {
  /** @type {Record<string,Record<string,unknown>>} */
  const results = {};
  for (const dir of listShimDirsForPatch()) {
    results[dir] = await patchShim(dir);
  }
  return results;
}

/** @param {string} fp @param {string} bak @param {string} status @returns {Promise<string>} */
async function restoreFromBak(fp, bak, status) {
  // #88:fp 可能是符号链接(npm 的 bin 链接指向包内真实文件)。copyFile 会跟随链接,把备份内容
  // 写进目标文件;而备份一旦跨版本升级就是陈旧的,这一步就把新版本的文件顶掉了。
  // 实测:DSH 0.1.7-rc.2 → 0.2.0-rc.2 升级后,/usr/local/bin/dsh 的旧备份(11237 字节的旧
  // bin.js)覆盖了 lib/bin.js,而 chunk 已是新版本 → `dsh plugin` 报
  // ERR_MODULE_NOT_FOUND: plugin-DkYIj96-.js(旧版 chunk 名,磁盘上只有新版的 plugin-BGnVfe_D.js)。
  // 符号链接本身没有「内容」可还原,所以只丢弃陈旧备份,绝不写目标。
  // 注意:hostFs.promises 是白名单(只有 readFile/writeFile/mkdir/unlink/rm/copyFile),
  // 没有 lstat,所以符号链接判定必须走同步的 lstatSync。
  let link = false;
  try {
    link = fs.lstatSync(fp).isSymbolicLink();
  } catch {
    // 目标不存在:交给下面的 copyFile 按原有语义报错
  }
  if (link) {
    /* 符号链接本身没有内容可还原，但备份是**唯一**的原件：以前这里直接 unlink(bak)
       并返回 "reverted_skipped_symlink"，注入根本没摘掉，调用方还按 reverted 前缀当成功。
       现在对 realpath(fp) 走与 revertShim stripped_inject 分支相同的剥离逻辑：
       剥离并复查成功才删备份，失败保留备份并返回 error:...。
       成功时返回独立状态 "reverted_symlink"（不是 reverted 前缀），避免被前缀匹配当成功。 */
    let real = "";
    try {
      real = nodeFs.realpathSync(fp);
    } catch (e) {
      return `error:symlink-realpath:${(e && /** @type {{message?:string}} */ (e).message) || e}`;
    }
    try {
      const text = await loadText(real);
      const next = stripShimInject(text);
      if (next !== text) await saveText(real, next);
      const after = await loadText(real);
      if (after.includes("purge-ultra shim") || shimInjectCurrent(after)) {
        return `error:symlink-strip-failed:注入仍留在 ${real}，备份保留`;
      }
      await fsp.unlink(bak);
      return "reverted_symlink";
    } catch (e) {
      return `error:symlink-strip:${(e && /** @type {{message?:string}} */ (e).message) || e}`;
    }
  }
  /* 0 字节备份不是"原文"：patchShim 用非原子 copyFile 建备份，进程中途被杀就留下
     0 字节 .bak。把它盖回去等于把启动器清空，而且还报 reverted。
     revertAll 里早有同样的守卫，这里以前漏了。 */
  try {
    if (nodeFs.statSync(bak).size === 0) {
      return `error:empty-backup:${bak} 是 0 字节（备份不完整），拒绝覆盖 ${fp}`;
    }
  } catch { /* 备份读不到：交给下面的拷贝按原语义报错 */ }
  /* P2：原子拷贝，别让回滚留下半截 shim。 */
  await atomicCopyFile(bak, fp);
  await fsp.unlink(bak);
  return status;
}

/* shim 回滚的状态语义（调用方按这个白名单判断成功）：
   成功 = reverted / reverted_legacy_in_bin / reverted_symlink / stripped_inject（另有 missing = 本来就没有）；
   失败 = error:... 以及任何 *_skipped_symlink 这类历史串。
   reverted_symlink 是独立状态：符号链接没法"写回原文"，只能剥离注入，但注入真的没了才算成功。 */
/** @param {string} shimDir @param {{scrubDesktop?:boolean}} [options] @returns {Promise<Record<string,unknown>>} */
export async function revertShim(shimDir, { scrubDesktop = true } = {}) {
  /** @type {Record<string,unknown>} */
  const result = {};
  if (!shimDir) return result;
  for (const fname of SHIM_NAMES) {
    const fp = path.join(shimDir, fname);
    const bak = shimBackupPath(fp);
    const legacyBak = fp + ".dshpurge.bak";
    try {
      if (fs.existsSync(bak)) {
        result[fname] = await restoreFromBak(fp, bak, "reverted");
      } else if (fs.existsSync(legacyBak)) {
        result[fname] = await restoreFromBak(fp, legacyBak, "reverted_legacy_in_bin");
      } else if (shimIsPatched(fp)) {
        await saveText(fp, stripShimInject(await loadText(fp)));
        result[fname] = "stripped_inject";
      } else if (!isFile(fp)) {
        result[fname] = "missing";
      } else {
        result[fname] = "no_backup";
      }
    } catch (e) {
      result[fname] = `error:${e}`;
    }
  }
  if (scrubDesktop && isDesktopCommandRuntimeDir(shimDir)) {
    const scrubbed = sanitizeDesktopCommandRuntimes();
    if (scrubbed.length) result.in_bin_scrub = scrubbed;
  }
  return result;
}

/** @returns {Promise<Record<string,unknown>>} */
export async function revertAllShims() {
  /** @type {Record<string,unknown>} */
  const results = {};
  for (const dir of listShimDirsForPatch()) {
    results[dir] = await revertShim(dir, { scrubDesktop: false });
  }
  // 密封目录再扫一遍，避免漏检启动器。
  const scrubbed = sanitizeDesktopCommandRuntimes();
  if (scrubbed.length) results._desktop_scrub = scrubbed;
  return results;
}
