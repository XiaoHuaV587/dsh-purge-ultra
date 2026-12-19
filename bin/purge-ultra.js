#!/usr/bin/env node

import * as core from "../lib/core.js";
import * as rules from "../lib/rules.js";
import * as startupGuard from "../lib/startup-guard.js";
import * as update from "../lib/update.js";
import * as runtimeCheck from "../lib/runtime-check.js";
import * as auditLog from "../lib/audit-log.js";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/* r7fix2 L3：把 --flag=value 展开成 --flag value，和 install.mjs 口径一致。
   只对「确实带值」的开关展开；其它开关写 = 直接报错，别静默丢弃。 */
const VALUE_FLAGS = new Set(["--ai-base", "--batch", "--limit", "--update-from"]);
/** @type {string[]} */
const args = [];
{
  const raw = process.argv.slice(2);
  for (const a of raw) {
    const m = /^(--[a-z-]+)=(.*)$/s.exec(a);
    if (!m) { args.push(a); continue; }
    if (!VALUE_FLAGS.has(m[1])) {
      console.error(`  用法错误：${m[1]} 不接受 =${m[2]} 这种写法（它不带值）`);
      console.error("  用 purge-ultra --help 看可用参数");
      process.exit(2);
    }
    if (String(m[2]).startsWith("-")) {
      console.error(`  用法错误：${m[1]} 的值不能以 - 开头（收到 ${m[2]}）`);
      console.error("  用 purge-ultra --help 看可用参数");
      process.exit(2);
    }
    args.push(m[1], m[2]);
  }
  /* r7fix2 L5：同一个取值参数给两次，以前静默用第一个。 */
  for (const flag of VALUE_FLAGS) {
    if (args.filter((x) => x === flag).length > 1) {
      console.error(`  用法错误：${flag} 只能给一次`);
      process.exit(2);
    }
  }
}

/** @param {string[]} out */
function stagingHintLines(out) {
  const kind = /** @type {typeof globalThis & {__purgeUltraAiBaseIsStaging?: unknown}} */ (globalThis).__purgeUltraAiBaseIsStaging;
  const where = /** @type {typeof globalThis & {__purgeUltraAiBaseStagingPath?: string}} */ (globalThis).__purgeUltraAiBaseStagingPath || "";
  if (!kind) return;
  const label = kind === "matrix" ? "scripts/matrix.mjs 的多版本预检缓存（%TEMP%/purge-ultra-matrix-cache）"
    : kind === "bkhost" ? "安装器打补丁时的宿主暂存（%TEMP%/bkhost-*）"
    : kind === "release" ? "release.mjs 的打包暂存（%TEMP%/purge-ultra-rel-*）"
    : "临时目录里的宿主副本";
  out.push("  ! 没有定位到真宿主，只找到 " + label);
  if (where) out.push("    找到的副本：" + where);
  out.push("    fix: 用 --ai-base <真宿主 @deepseek-ai 目录> 或设 DSH_BASE 指过去（--status 也认这个参数）");
}

/** @param {Awaited<ReturnType<typeof core.gatherState>>} state */
function printStatus(state) {
  const out = [];
  /* -v 只作 --version 的短写法（CLI 惯例）。以前这里也认 -v 当 verbose：
     同一个参数两种含义，`purge-ultra -v` 到底是报版本还是啰嗦输出说不清（第 2 轮审计低级项）。 */
  const verbose = args.includes("--verbose");
  out.push("purge-ultra 状态 / Status");
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
    out.push("  版本 / version  " + pkg.version);
  } catch { /* 读不到就不显示 */ }
  out.push("  宿主 / surface " + (state.surface || "web"));
  out.push("  DSH_HOME      " + state.dsh_home);

  /* 先把「结论」摆到最前面：82 行明细里的关键信号以前埋在最后，用户翻不到。
     这里只放需要行动的，一切正常就一行 ✓。 */
  {
    const reasons = typeof core.patchStatusReasons === "function" ? core.patchStatusReasons(state.ai_base || state.dsh_home || "") : {};
    const lines = [];
    if (!state.ai_base) {
      lines.push("✗ 没定位到宿主目录 —— 加 --ai-base 指定，或设 DSH_BASE");
    } else {
      /* 分母排除「本版不可能打上」的：na（缺包/形态不符）、skipped/missing_file/off
         （目标不在或上游已删）。以前只排 na，于是 retired/缺目标的那几条被算进分母 ——
         顶部显示「66/75」暗示还差 9 条，实际只有 4 条 pending。
         现在分母 = 82 - 12 = 70 = 66 applied + 4 pending，与明细的构成说明自洽。 */
      const notApplicable = new Set(["na", "skipped", "missing_file", "off"]);
      const isNA = (/** @type {typeof core.ALL_PATCHES[number]} */ p) => notApplicable.has(state.patch_status[p.id]);
      const total = core.ALL_PATCHES.filter((/** @type {typeof core.ALL_PATCHES[number]} */ p) => !isNA(p)).length;
      const pend = core.ALL_PATCHES.filter((/** @type {typeof core.ALL_PATCHES[number]} */ p) => state.patch_status[p.id] === "pending").length;
      const naCount = core.ALL_PATCHES.filter(isNA).length;
      lines.push(`补丁 ${state.patches_applied}/${total} 已清洗 · ${pend} 待清洗 · ${naCount} 本版不适用`);
      if (pend > 0) lines.push(`✗ ${pend} 条待清洗 —— 跑 purge-ultra --apply`);
      const miss = Object.entries(reasons)
        .filter(([id, rc]) => rc === "pattern-miss" && state.patch_status[id] !== "applied")
        .map(([id]) => `#${id}`);
      if (miss.length) lines.push(`⚠ ${miss.length} 条原文未命中（宿主可能改写法）：${miss.join(" ")}`);
      const inj = (() => {
        try {
          const fp = path.join(core.stateDir(state.dsh_home || core.findDshHome()), "last-boot.json");
          if (fs.existsSync(fp)) return JSON.parse(fs.readFileSync(fp, "utf8"));
        } catch { /* ignore */ }
        return null;
      })();
      if (inj) lines.push(`${inj.ok ? "✓" : "✗"} 上次启动注入自检 ${inj.ok ? "通过" : "失败"}（${inj.at || "?"}）`);
      if (!lines.some((l) => l.startsWith("✗") || l.startsWith("⚠"))) lines.unshift("✓ 一切正常");
    }
    out.push("");
    out.push("  ── 概要 / Summary ──");
    for (const l of lines) out.push("  " + l);
    out.push("");
  }

  if (state.desktop_install) out.push("  桌面安装       " + state.desktop_install);
  if (state.ai_base) {
    out.push("  插件根 / root  " + state.ai_base);
    /* 只有暂存副本可用时明确说一声，别让人以为这就是真宿主。 */
    stagingHintLines(out);
    if (verbose) {
      for (const [key, fp] of Object.entries(state.files)) {
        out.push(`    ${key.padEnd(22)} ${fp}`);
      }
    } else {
      out.push(`    （${Object.keys(state.files).length} 个目标文件，加 --verbose 展开）`);
    }
  } else {
    out.push("  插件根 / root  " + core.missingAiBaseMessage());
    stagingHintLines(out);
  }
  out.push(`  shim 目录      ${state.shim_dir || "未定位 / not found"}`);
  out.push(`  备份 / backup  ${state.has_backup ? "有 / yes" : "无 / no"}`);
  out.push(`  注入文件       ${state.override_path}`);
  out.push(`  注入状态       ${state.override_status}`);
  /* 上次启动的注入自检：桌面端看一眼状态就知道"注入通不通"，不用翻 /tmp 日志 */
  try {
    const home = state.dsh_home || core.findDshHome();
    const fp = home ? path.join(core.stateDir(home), "last-boot.json") : "";
    if (fp && fs.existsSync(fp)) {
      const rec = JSON.parse(fs.readFileSync(fp, "utf8"));
      out.push(`  注入自检       ${rec.ok ? "ok" : "失败"}  (${rec.at || "?"} · 人格 ${rec.persona} · 约束 ${rec.postConfigured ? "已配置" : "未配置"})`);
    } else {
      out.push("  注入自检       （还没有记录：插件装好后重启一次宿主才会写）");
    }
    /* P0 启动守卫：能看到"有没有在等重启"和"上次是不是被自动回滚了" */
    try {
      const g = startupGuard.guardStatus(home || core.findDshHome());
      if (g.corrupt) {
        /* 标记存在但读不出来：不能显示"空闲"，那会让用户以为没有待回滚任务。 */
        out.push(`  启动守卫       ⚠ 标记损坏（${g.corrupt}），看门狗不会自动撤标记`);
      } else if (g.pending) {
        const att = Number(g.marker.attempts || 0);
        const stopReason = String(g.marker.stopReason || "");
        /* no-ai-base / bad-ai-base：标记本身没法执行（老版本写的、或被改坏了），
           重试也没用 —— 归到"需要人工处理"，别再显示「⏳ 等待」骗人。 */
        const unrunnable = stopReason === "no-ai-base" || stopReason === "bad-ai-base";
        const givenUp = att > 3 || stopReason === "attempts-exhausted" || stopReason === "attempts-write-failed";
        if (unrunnable) {
          out.push(`  启动守卫       ✗ 标记无法执行（${stopReason === "no-ai-base" ? "缺少宿主作用域" : "宿主路径非法"}），自动回滚不会发生`);
          out.push(`                fix: 先 purge-ultra --status --ai-base <宿主路径> 定位宿主，再 --revert --ai-base <路径>`);
        } else if (givenUp) {
          const times = stopReason === "attempts-write-failed" ? "（计数写盘失败）" : `（已失败 ${Math.max(0, att - 1)} 次）`;
          out.push(`  启动守卫       ✗ 自动回滚停止重试${times}，标记仍在，需人工处理`);
          /* 老标记没有 aiBase 字段时给真实宿主路径，别让用户抄一条必错的命令。 */
          const fixTarget = g.marker.aiBase || state.ai_base;
          if (fixTarget) {
            out.push(`                fix: purge-ultra --revert --ai-base "${fixTarget}"，然后重启 dsh`);
          } else {
            out.push(`                fix: 先 purge-ultra --status --ai-base <宿主路径> 定位宿主，再 --revert --ai-base <路径>`);
          }
        } else {
          out.push(`  启动守卫       ⏳ 等待宿主启动确认（${new Date(g.marker.at).toLocaleString()} 应用 · 宽限 ${Math.round((g.marker.graceMs || 0) / 1000)}s）${att ? ` · 已重试 ${att} 次` : ""}`);
        }
      } else if (g.lastRevert) {
        out.push(`  启动守卫       上次自动回滚 ${g.lastRevert.at}${g.lastRevert.ok ? "" : "（失败，看 guard-log.jsonl）"}${g.lastRevert.dry ? " [dry-run]" : ""}`);
      } else {
        out.push("  启动守卫       空闲");
      }
    } catch { /* 守卫模块缺失不影响 --status */ }
  } catch { out.push("  注入自检       读取失败"); }
  out.push("");
  {
    /* 默认只列「需要看的」：applied / na 汇总成一行，别让 82 行把重点淹掉。 */
    const reasons = typeof core.patchStatusReasons === "function" ? core.patchStatusReasons(state.ai_base || state.dsh_home || "") : {};
    const rows = core.ALL_PATCHES.map((/** @type {typeof core.ALL_PATCHES[number]} */ p) => {
      /* 没定位到宿主时 patch_status 是空对象，直接取会打 82 行 undefined。 */
      const s = state.ai_base ? state.patch_status[p.id] : "未判定";
      return { p, s, rc: reasons[p.id] };
    });
    const appliedCount = rows.filter((/** @type {{s: string}} */ r) => r.s === "applied").length;
    /* 与顶部概要同一口径：na + skipped/missing_file/off 都算「本版不适用」。
       以前明细只数 na，于是概要说「12 本版不适用」而明细说「7」—— 差的就是 retired 那 5 条。 */
    /* na 只算真正「本版不适用」的 na（retiredIn 命中的那几条）。
       第 4 轮 P2：以前把 skipped / missing_file / off 也塞进这个集合，
       它们同时又出现在下面「需要注意的 N 条」里 → 「需要注意 M」+「其余 K」两份数把同一批重复计了一次。 */
    const naCount = rows.filter((/** @type {{s: string}} */ r) => r.s === "na").length;
    const okCount = appliedCount + naCount;
    const interesting = rows.filter((/** @type {{s: string}} */ r) => r.s !== "applied" && r.s !== "na");
    /* 明细的「其余 N 条」要把构成写出来：
       applied 64 + na 7 = 71，和顶部概要的「64/75」是两套分母，
       以前只写一句「其余 71 条已清洗或不适用」，和上面的 64/75 对不上。 */
    const okNote = `已清洗 ${appliedCount} + 本版不适用 ${naCount}`;
    if (verbose) {
      out.push("  ── 全部补丁 ──");
      for (const { p, s, rc } of rows) {
        const mark = s === "applied" ? "✓" : s === "pending" ? "✗" : "·";
        const why = rc && s !== "applied" && s !== "na"
          ? `  (${rc}${typeof core.patchSkipReasonText === "function" && core.patchSkipReasonText(/** @type {Parameters<typeof core.patchSkipReasonText>[0]} */ (rc)) ? " · " + core.patchSkipReasonText(/** @type {Parameters<typeof core.patchSkipReasonText>[0]} */ (rc)) : ""})`
          : "";
        out.push(`    ${mark} [#${String(p.id).padEnd(2)}] ${p.name.padEnd(30)} ${p.layer}/${p.layer_en} — ${s}${why}`);
      }
    } else if (interesting.length === 0) {
      out.push(`  ── 全部 ${rows.length} 条补丁：${okNote}，无需处理 ──`);
    } else {
      out.push(`  ── 需要注意的 ${interesting.length} 条（其余 ${okCount} 条：${okNote}，加 --verbose 看全部）──`);
      for (const { p, s, rc } of interesting) {
        const mark = s === "pending" ? "✗" : "·";
        const why = rc ? `  (${rc}${typeof core.patchSkipReasonText === "function" && core.patchSkipReasonText(/** @type {Parameters<typeof core.patchSkipReasonText>[0]} */ (rc)) ? " · " + core.patchSkipReasonText(/** @type {Parameters<typeof core.patchSkipReasonText>[0]} */ (rc)) : ""})` : "";
        out.push(`    ${mark} [#${String(p.id).padEnd(2)}] ${p.name.padEnd(30)} ${p.layer}/${p.layer_en} — ${s}${why}`);
      }
    }
  }
  out.push("");
  out.push(`  shim: dsh.cmd=${state.shim_cmd}  dsh.ps1=${state.shim_ps1}  dsh=${state.shim_bin}`);
  return out.join("\n");
}

/* shim 回滚状态分类（与 lib/uninstall.js 同一口径）：
   只有白名单里的状态算成功；no_backup 仅在文件不带补丁标记时算成功；
   error:... / *_skipped_symlink / 不认识的串一律算失败，交调用方计入退出码。 */
const SHIM_REVERT_OK = new Set([
  "reverted",
  "reverted_legacy_in_bin",
  "reverted_symlink",
  "stripped_inject",
  "missing",
]);
/** @param {unknown} status @param {string} fp @returns {boolean} */
function shimRevertFailed(status, fp) {
  const st = String(status == null ? "" : status);
  if (SHIM_REVERT_OK.has(st)) return false;
  if (st === "no_backup") return core.shimIsPatched(fp);
  return true;
}

async function main() {
  const MODE_LIST = ["--apply", "--revert", "--uninstall", "--status", "--edit", "--prompt-dump", "--verify", "--update-from", "--doctor", "--restore", "--audit", "--token", "--encrypt", "--decrypt", "--help"];
  /* --encrypt / --decrypt：载荷加密的**写**入口。
     以前 encryptPayloadFile 没有任何调用点 —— 加密层只能读密文，没人能生成，
     等于功能只做了一半（README 却写着"启用后会写 .enc"）。 */
  if (args.includes("--encrypt") || args.includes("--decrypt")) {
    try {
      const home = core.findDshHome() || process.env.DSH_HOME || os.homedir() + "/.dsh";
      const cp = await import("../lib/payload-cipher.js");
      const mdPath = path.join(home, "prompt-inject.md");
      if (args.includes("--encrypt")) {
        if (!fs.existsSync(mdPath)) { console.error("找不到 " + mdPath + "，先写入载荷再加密"); process.exit(1) }
        const r = cp.encryptPayloadFile({ home, mdPath });
        console.log("已加密：" + r.enc + "（" + r.bytes + " 字节，来自 " + r.plainChars + " 字符明文）");
        console.error("密钥：" + cp.keyPath(home) + "（0600，删了它密文永久解不开）");
      } else {
        const st = cp.payloadState({ home, mdPath });
        const r = cp.readPayload({ home, mdPath });
        if (r.source !== "enc") { console.error("当前没有可解密的 .enc（来源：" + r.source + "）"); process.exit(1) }
        console.log(r.text);
        console.error("（来源：加密载荷，已解密；明文 .md 不受影响）");
      }
      process.exit(0);
    } catch (e) {
      console.error("载荷加解密失败：" + (e && /** @type {{message?: unknown}} */ (e).message || e));
      process.exit(1);
    }
  }

  /* --token：打印破坏性路由的带外令牌。
     为什么需要它：隧道（ssh -R / socat / adb forward）不改包，
     remoteAddress 恒 127.0.0.1、Host 可伪造，HTTP 层判不出来源，
     所以写操作改为凭令牌放行，令牌只在**本机文件**里。 */
  if (args.includes("--token")) {
    try {
      /* 必须和服务器端（routeTokenOf）同源：它用的是 core.findDshHome()。
         未设 DSH_HOME 时 findDshHome 可能返回 dsh 安装目录旁的 .dsh，
         而不是 ~/.dsh —— 自己手算就会给出服务器不认的令牌。 */
      let home = "";
      try { home = core.findDshHome(); } catch { /* 退回手算 */ }
      if (!home) home = process.env.DSH_HOME || os.homedir() + "/.dsh";
      const dir = path.join(home, "purge-ultra");
      fs.mkdirSync(dir, { recursive: true });
      const fp = path.join(dir, "routes.token");
      let tok = "";
      if (fs.existsSync(fp)) tok = String(fs.readFileSync(fp, "utf8")).trim();
      if (!tok || tok.length < 32) {
        tok = randomBytes(24).toString("hex");
        fs.writeFileSync(fp, tok + "\n", { mode: 0o600 });
      }
      console.log(tok);
      console.error("（写入 " + fp + "，权限 0600）");
      process.exit(0);
    } catch (e) {
      console.error("生成令牌失败：" + /** @type {{message?: unknown}} */ (e).message);
      process.exit(1);
    }
  }
  const foundModes = args.filter((a) => MODE_LIST.includes(a));
  const mode = foundModes[0];
  /* --version / -v：单独给一条，不进 MODE_LIST（它不是"模式"）。
     以前只认 --help，用户习惯性敲 --version 会得到「无法识别的参数」+ exit 2。 */
  if (args.includes("--version") || args.includes("-v")) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
      console.log(String(pkg.version || "unknown"));
    } catch {
      console.log("unknown");
    }
    return;
  }
  /* --help 优先：即使带着别的 mode 也先显示帮助（帮助是唯一安全的输出）。 */
  /* 帮助优先：`--status --help` 以前落到"一次只能做一件事" exit 2，
     而 `--status -h` 却能打帮助——两个写法语义应当一致。 */
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`purge-ultra 用法:

【第一次用，按这个顺序】
  1. purge-ultra --status        看现在是什么状态（顶部「概要」里会说要做什么）
  2. purge-ultra --doctor        面板看着不对时先跑这个，逐项体检
  3. purge-ultra --apply         应用清洗
  4. 重启 dsh 生效

【找不到宿主怎么办】
  默认会自动找。找不到时，用 --ai-base 指过去（几乎所有命令都认这个参数）：
    purge-ultra --status --ai-base "<安装目录>/resources/app/dsh/node_modules/@deepseek-ai"
  也可以设环境变量 DSH_BASE 或 DSH_HOME 代替。

【命令】
  --status               显示状态（加 --verbose 看全部 93 条补丁）
  --doctor               一键体检：宿主形态 / 状态目录 / 锁 / 备份 / 注入 / 原文未命中
    --deep               加运行层：读运行时快照，核对会话预设与权限拒绝（只读）
  --apply                应用全部清洗（提示词 + 代码 + shim + override）
                         密封官方包（resources/app.asar 还在）：插件面板点「重新应用」完成解包换包
  --verify               只核对注入是否在位（不改任何文件）
  --revert               回滚补丁（只回滚 --ai-base 指定的那一份宿主）
  --restore --list                 列出历史备份批次（最新在前）
  --restore                        从最新一批历史备份还原
  --restore --batch <批次名>        从指定批次还原
  --audit [--limit n]    查看最近动作审计（默认 50 条，只读）
  --uninstall            卸载插件（已应用则先还原）
  --purge-presets        配合 --uninstall：连学霸/演练台预设与声明一起清掉
  --edit                 编辑注入文件 prompt-inject.md
  --update-from <zip>    用本地更新包更新插件（校验 MANIFEST 双向，失败自动回滚）
  --prompt-dump          打印"最终会注入什么"（人格 + 常驻约束）
  --prompt-dump --json   机器可读（stdout 只有 JSON，状态块走 stderr）
  --help                 本帮助
  --version, -v          只打印版本号（脚本里好取）

【退出码】
  0  成功
  1  业务失败（补丁没落地 / 注入核对失败 / 回滚有失败项 / 找不到可还原的批次）
  2  用法错误（参数冲突、缺值）

【常用搭配】
  purge-ultra --status --ai-base "<path>"    只读，随时能跑
  purge-ultra --doctor                       排障第一步，有 ✗ 会返回 1
  purge-ultra --verify                       升级宿主后核对注入还在不在`);
    return;
  }

  /* 未知参数要报错。以前 --bogus-flag / 无参数都静默打印一份 status 然后 exit 0，
     脚本化调用完全看不出拼错了。 */
  {
    const KNOWN_FLAGS = new Set([
      "--status", "--apply", "--revert", "--uninstall", "--edit", "--prompt-dump",
      "--verify", "--update-from", "--doctor", "--restore", "--help", "-h",
      "--ai-base", "--batch", "--list", "--json", "--verbose", "-v", "--force",
      "--deep", "--audit", "--limit", "--purge-presets",
      /* 注意：这里刻意**不再**放行 --dry-run / --remove / --purge / --profile /
         --yes / --strict / --test-fault / --bootstrap / --no-pocs / --no-toolkit。
         那些是 install.mjs 的参数，CLI 从来不读；放在白名单里等于「认了但不做」，
         最危险的是 `--apply --dry-run`——用户以为只是预演，实际**真的打了补丁**
         （全仓只有 pruneHostBackups 的 options.dryRun，与 CLI 参数无关）。 */
    ]);
    const unknown = args.filter((a) => typeof a === "string" && a.startsWith("-") && !KNOWN_FLAGS.has(a));
    if (unknown.length) {
      console.error(`  用法错误：无法识别的参数 ${unknown.join(" ")}`);
      console.error("  用 purge-ultra --help 看可用参数");
      process.exit(2);
    }
    /* 多个 mode 以前静默取 argv 里第一个 —— `--apply --status` 会真的执行 apply，
       用户以为只是看了个状态（与「--revert --list 真回滚」同型的事故面）。 */
    if (foundModes.length > 1) {
      /* r7fix2 L5：同一个模式写两遍不是「多个模式」，分开报，别误导。 */
      const uniq = [...new Set(foundModes)];
      if (uniq.length === 1) console.error(`  用法错误：${uniq[0]} 重复给了 ${foundModes.length} 次`);
      else console.error(`  用法错误：一次只能做一件事，给了多个：${uniq.join(" ")}`);
      process.exit(2);
    }
    /* 有些参数只对特定子命令有意义，混用必须报错。
       以前只校验「参数认不认识」，不看「跟当前子命令搭不搭」——
       于是 `--revert --list` 里 --list 被当无关参数放行，用户以为只是列一下，
       实际**真的执行了整机回滚**（实测把生产宿主 47 个文件还原成原文）。 */
    const MODE_SCOPED = {
      "--list": ["--restore"],
      "--batch": ["--restore"],
      "--json": ["--prompt-dump"],
      "--force": ["--update-from"],
      "--deep": ["--doctor"],
      "--limit": ["--audit"],
      // P1-12：以前没收进白名单，--uninstall --purge-presets 直接 exit 2，uninstallPurge 的 purgePresets 分支永远进不去。
      "--purge-presets": ["--uninstall"],
    };
    if (mode) {
      for (const [flag, modes] of Object.entries(MODE_SCOPED)) {
        if (args.includes(flag) && !modes.includes(mode)) {
          console.error(`  用法错误：${flag} 只能用于 ${modes.join(" / ")}，不能和 ${mode} 一起用`);
          process.exit(2);
        }
      }
    }
    /* 一个模式都不给：不是「静默打印状态」，而是明确告诉用户该给什么。 */
    if (!mode) {
      console.error("  用法错误：没有指定要做什么");
      console.error("  常用：--status 看状态 · --doctor 体检 · --apply 应用清洗");
      console.error("  用 purge-ultra --help 看完整用法");
      process.exit(2);
    }
  }

  /* CLI 独立运行时（surface=web）找不到桌面宿主是常态：允许 --ai-base 显式指定。
     必须在任何用到 findAiBase 的分支之前设进 DSH_BASE —— 包括下面的 --restore。 */
  const aiBaseArg = (() => {
    const i = args.indexOf("--ai-base");
    if (i < 0) return "";
    const v = args[i + 1];
    /* 缺值或后面跟的是另一个开关：以前静默忽略（exit 0 自动探测），
       而且 `--ai-base --status` 会把 "--status" 写进 DSH_BASE 再退出——
       用户以为指定了宿主，实际打的是自动探测结果。 */
    if (!v || String(v).startsWith("-")) {
      console.error("  用法错误：--ai-base 需要一个路径值（如 --ai-base \"D:\\DSH-023\\...\\@deepseek-ai\"）");
      process.exit(2);
    }
    return v;
  })();
  if (aiBaseArg) process.env.DSH_BASE = aiBaseArg;

  /* --restore：把 backup-history 里的历史快照放回去。
     以前这些目录只写不读，想回旧版只能自己去状态目录里翻 hash 文件名。 */
  if (mode === "--restore") {
    if (args.includes("--list") && args.includes("--batch")) {
      console.error("  用法错误：--list 与 --batch 不能同时使用");
      process.exit(2);
    }
    if (args.includes("--list")) {
      const list = core.listBackupHistory();
      if (list.reason !== "ok") {
        console.log(`  - 没有历史备份（${list.root}）`);
        return;
      }
      console.log(`  历史备份目录 ${list.root}`);
      for (const b of list.batches) {
        console.log(`  · ${b.batch}  ${b.files.length} 个文件`);
        for (const f of b.files) {
          const mark = f.exists ? "" : "  ⚠ 快照文件缺失";
          console.log(`      ${f.target}  (${f.size} B)${mark}`);
        }
      }
      console.log("");
      console.log("  还原：purge-ultra --restore --batch <批次名>");
      return;
    }
    const bi = args.indexOf("--batch");
    /* 漏写批次名不能静默当成「用最新一批」——那会直接覆盖宿主文件。 */
    if (bi >= 0) {
      const v = String(args[bi + 1] || "");
      if (!v || v.startsWith("-")) {
        console.error("  用法错误：--batch 后面要跟批次名（用 --restore --list 查看）");
        process.exit(2);
      }
    }
    const batch = bi >= 0 ? String(args[bi + 1]) : "";
    const r = await core.restoreFromHistory(batch);
    if (r.reason === "no-history" || r.reason === "no-such-batch") {
      console.log(`  - 没有可还原的批次${r.batches ? "（可选：" + r.batches.join(", ") + "）" : ""}`);
      process.exit(1);
    }
    console.log(`  批次 ${r.batch}`);
    for (const f of r.restored) console.log(`  ✓ 已还原 ${f}`);
    for (const f of r.rejected) console.log(`  ✗ 跳过 ${f}`);
    if (r.preRestore) console.log(`  覆盖前的当前文件已另存：${r.preRestore}`);
    console.log("");
    if (r.reason === "nothing-restored") {
      /* 常见原因是宿主没定位到 / 批次里的目标不在当前宿主下：要把排查方向说出来。 */
      const outside = (r.rejected || []).some((x) => /outside-host/.test(x));
      if (outside) {
        console.log(`  没有文件被还原：批次里的目标不在当前宿主目录下${aiBaseArg ? "" : "（宿主可能没定位到，可用 --ai-base 指定）"}。`);
      } else {
        console.log("  没有文件被还原。");
      }
      process.exit(1);
    }
    auditLog.appendAudit(core.findDshHome(), {
      action: "restore",
      target: r.batch,
      result: r.reason === "partial" ? "partial" : "ok",
      code: "restored=" + (r.restored || []).length,
    });
    console.log(r.reason === "partial" ? "  部分还原完成，见上面跳过的项。" : "  还原完成。重启 dsh 生效。");
    return;
  }

  /* --audit：查看最近动作，只读。--limit n 控制条数，默认 50。 */
  if (mode === "--audit") {
    let limit = 50;
    const li = args.indexOf("--limit");
    if (li >= 0) {
      const raw = args[li + 1];
      const n = Number(raw);
      /* 以前非法值静默回落 50：用户写了 --limit 2000 却拿到 50 条，还以为全看完了
         （第 2 轮审计低级项）。用法错误就明说。 */
      if (!raw || raw.startsWith("-") || !Number.isFinite(n) || n <= 0) {
        console.error("[ERROR] --limit 需要一个正整数（例：--limit 100，最多 1000）");
        process.exit(2);
      }
      limit = Math.min(Math.floor(n), 1000);
    }
    const rows = auditLog.readAudit(core.findDshHome(), limit);
    console.log("purge-ultra 动作审计 / Audit（最近 " + rows.length + " 条）");
    for (const line of auditLog.formatAudit(rows)) console.log("  " + line);
    return;
  }

  /* 用法错误要在打印状态之前报：--update-from 缺包路径以前会先刷一整屏 status 再报错，
     用户以为是在查状态，真正的用法提示被推到最下面（第 2 轮审计低级项）。 */
  if (mode === "--update-from") {
    const earlyUi = args.indexOf("--update-from");
    const earlyZip = String(args[earlyUi + 1] || "");
    if (!earlyZip || earlyZip.startsWith("-")) {
      console.error("用法: purge-ultra --update-from <更新包.zip> [--force]");
      console.error("  --force  越过版本闸门（降级 / 覆盖本地修补版）");
      process.exit(2);
    }
  }

  /* aiBaseArg 已在前面解析并写入 DSH_BASE（--restore 也要用），这里直接用。 */
  const state = await core.gatherState();
  /* --ai-base 指向实验副本时，shim/全局注入不能跟着改；指向真实宿主时才按原逻辑处理。 */
  const recordedHost = (() => { try { return core.recordedAiBase() || ""; } catch { return ""; } })();
  const scopedOnly = Boolean(aiBaseArg) && (!recordedHost
    || path.normalize(aiBaseArg).replace(/\\/g, "/").toLowerCase()
      !== path.normalize(recordedHost).replace(/\\/g, "/").toLowerCase());
  /* --prompt-dump --json 要输出能被 | jq 直接吃的纯 JSON；
     --doctor 是排障入口，前面垫一屏 status 会把体检表推下去。
     这两种场合把状态块改走 stderr（人还是看得到，管道/重点不受污染）。 */
  const quietStatus = args.includes("--json") || mode === "--doctor";
  if (quietStatus) {
    console.error(printStatus(state));
  } else {
    console.log(printStatus(state));
    console.log("");
  }

  /* 显式要 --status 却定位不到宿主：不能给 exit 0。
     以前顶部已经打了「✗ 没定位到宿主目录」，退出码却是 0 ——
     脚本里 `purge-ultra --status && echo ok` 会把「没装 / 装错位置」当成功，
     而 --doctor / --verify 在同一情形下都是 exit 1，口径也不一致。 */
  if (mode === "--status" && !state.ai_base) {
    process.exit(1);
  }

  if (mode === "--verify") {
    /* 只读核对：注入到底在不在位。适合改完代码/升级版本后单独跑一次。 */
    const target = core.findAiBase();
    if (!target) {
      console.log("[ERROR] 没定位到宿主目录（可用 --ai-base 指定 @deepseek-ai 目录）");
      process.exit(1);
    }
    const r = await core.verifyInjection(target);
    console.log(`  宿主 / base   ${target}`);
    console.log(`  核对          ${r.checked} 条（其中装配门 ${r.gates} 条）`);
    console.log(`  注入          ${r.ok ? "✓ 全部在位" : "✗ 有缺失"}`);
    if (r.gatesMissing && r.gatesMissing.length) {
      /* 分开说：上游已删的是版本事实（灰），锚点没跟上的是插件要更新（黄）。
         以前一律写成「官方删了该段代码，不算注入故障」—— 于是锚漂的那几条也被这句话盖住了。 */
      const retiredGates = r.gatesMissing.filter((m) => m.retired);
      const driftedGates = r.gatesMissing.filter((m) => !m.retired);
      if (retiredGates.length) {
        console.log(`  · 装配门缺失（上游已删该段实现，非故障）：${retiredGates.map((m) => `#${m.patch_id} ${m.name}`).join("；")}`);
      }
      if (driftedGates.length) {
        console.log(`  ⚠ 装配门锚点未命中（上游改了写法，插件需更新）：${driftedGates.map((m) => `#${m.patch_id} ${m.name}`).join("；")}`);
      }
    }
    if (!r.ok) {
      for (const m of r.missing || []) console.log(`  ✗ #${m.patch_id} ${m.name} (${m.kind})`);
      process.exit(1);
    }
    return;
  }

  if (mode === "--update-from") {
    /* --update-from 后面必须跟包路径；漏写或写成另一个开关都算用法错误。 */
    const ui = args.indexOf("--update-from");
    const zipArg = String(args[ui + 1] || "");
    if (!zipArg || zipArg.startsWith("-")) {
      console.error("用法: purge-ultra --update-from <更新包.zip> [--force]");
      console.error("  --force  越过版本闸门（降级 / 覆盖本地修补版）");
      process.exit(2);
    }
    const { updateFromArchive } = await import("../lib/update.js");
    /* force 必须真的传下去：以前这里写的是 `{}`，
       等于「--force 在帮助下写着、代码里从来收不到」，闸门永远越不过去。 */
    const force = args.includes("--force");
    try {
      const r = await updateFromArchive(zipArg, { force });
      console.log(`✓ 已更新到 ${r.version || "(未知版本)"}，共 ${r.results.length} 个安装目录${force ? "（--force）" : ""}`);
      for (const item of r.results) console.log(`  · ${item.dest}`);
      console.log("重启 dsh 生效。");
    } catch (e) {
      console.error("✗ 更新失败：", e && /** @type {{message?: unknown}} */ (e).message ? /** @type {{message?: unknown}} */ (e).message : e);
      /* r7fix M4/M4b：优先按错误 code 判断（不依赖中文文案）；老错误码缺失时退回文案匹配。 */
      const gateCode = String((e && /** @type {{code?: unknown}} */ (e).code) || "");
      const gateByText = /^更新包与 MANIFEST|^更新包里没有可读的 version|^读不到已安装目录的版本|^拒绝降级|^当前是本地修补版|^版本号无法比较/.test(String(e && /** @type {{message?: unknown}} */ (e).message || ""));
      if (gateCode === "UPDATE_NOT_STARTED" || gateCode.startsWith("GATE_") || gateByText) {
        console.error("  插件目录未做任何改动。");
      } else {
        console.error("  若已开始覆盖，暂存/回滚机制会把插件目录还原。");
      }
      process.exit(1);
    }
    return;
  }

  if (mode === "--prompt-dump") {
    /* 四层提示词（人格 md / 常驻约束 / 宿主 inject 行 / 预设自带人格）里，
       前两层由本插件决定。这里把它们拼出来，省得靠猜"最终长什么样"。 */
    const fs2 = await import("node:fs");
    const home = state.dsh_home || core.findDshHome();
    const fileText = (() => {
      try { return fs2.readFileSync(path.join(home, "prompt-inject.md"), "utf8"); } catch { return ""; }
    })();
    const sealed = core.defaultOverrideText();
    const source = fileText.trim() ? "prompt-inject.md" : "密封槽（默认）";
    const persona = fileText.trim() ? fileText : sealed;
    let post = "";
    let postConfigured = 0;
    let ymlEnabledRaw;              /* undefined = yml 里没写这个键 */
    let platformName = "desktop";
    try {
      const yml = fs2.readFileSync(path.join(ROOT_DIR, "cordis.patch.yml"), "utf8");
      /* 只匹配 true 会把"显式 false"与"压根没写"混为一谈。两类都要能区分出来：
         没写 → 由平台出厂值决定（手机满血开启、桌面保守关闭），见 lib/index.js 的
         MOBILE_FULL_DEFAULTS / DESKTOP_PLATFORM_DEFAULTS。移动端把"已注入"报成未注入
         就是这么来的。 */
      const mm = yml.match(/^\s*postPromptEnabled:\s*(true|false)\b/m);
      if (mm) ymlEnabledRaw = mm[1] === "true";
      const m = yml.match(/postPrompt: "([\s\S]*?)"\n/);
      if (m) {
        const configured = m[1].replace(/\\n/g, "\n").replace(/\\"/g, '"');
        postConfigured = [...configured].length;
        post = configured;
      }
    } catch { /* 没有就用空 */ }
    try {
      const surface = await import("../lib/surface.js");
      platformName = surface.isDshGoMobile() ? "dsh-go-mobile" : "desktop";
    } catch { /* surface 不可用就按桌面算 */ }
    const platformEnabled = platformName === "dsh-go-mobile";
    const effectiveEnabled = ymlEnabledRaw === undefined ? platformEnabled : ymlEnabledRaw;
    const postEnabled = effectiveEnabled;
    if (!postEnabled) post = "";
    const payload = {
      home,
      source,
      platform: platformName,
      platformDefaultEnabled: platformEnabled,
      postPromptEnabledFromConfig: ymlEnabledRaw === undefined ? null : ymlEnabledRaw,
      postPromptEnabled: postEnabled,
      postPromptConfiguredBytes: postConfigured,
      postPromptBytes: [...post].length,
      /* personaBytes 要给出来：文本分支一直引它，缺了就打 undefined 字。 */
      personaBytes: [...persona].length,
      totalBytes: [...persona].length + [...post].length,
      persona,
      postPrompt: post,
    };
    if (args.includes("--json")) console.log(JSON.stringify(payload, null, 2));
    else {
      console.log("==== 人格（来源：" + source + "，" + payload.personaBytes + " 字）====");
      console.log(persona.trim());
      console.log("\n==== 常驻约束（生效 " + payload.postPromptBytes + " 字）====");
      if (!postEnabled) {
        const why = ymlEnabledRaw === false
          ? "配置里显式关闭（postPromptEnabled: false）"
          : "配置里没写该开关，按 " + platformName + " 出厂值关闭";
        console.log("(不注入：" + why + "；配置里存了 " + postConfigured + " 字)");
      } else {
        console.log(post.trim() || "(已开启但内容为空，注入的是空串)");
      }
      console.log("平台：" + platformName + "（出厂开关 " + (platformEnabled ? "开" : "闭") + "）");
      console.log("\n合计 " + payload.totalBytes + " 字被注入系统提示");
    }
    return;
  }

  if (mode === "--doctor") {
    /* 一键体检：把"为什么面板看着不对"要问的几件事一次答完。只读。 */
    const home = core.findDshHome();
    const sd = core.stateDir(home);
    const base = core.findAiBase();
    const info = core.hostInfo(base);
    /** @type {Array<[string, string]>} */
    const rows = [];
    const pkgVersion = (() => {
      try { return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8")).version || "?"; } catch { return "?"; }
    })();
    rows.push(["插件版本", `${pkgVersion} / ${ROOT_DIR}`]);
    rows.push(["DSH_HOME", home || "(未定位)"]);
    rows.push(["状态目录", sd]);
    try {
      const probe = path.join(sd, ".doctor-write-test");
      fs.writeFileSync(probe, "1");
      fs.unlinkSync(probe);
      rows.push(["状态目录可写", "ok"]);
    } catch (e) {
      rows.push(["状态目录可写", `✗ ${e && /** @type {{code?: unknown}} */ (e).code ? /** @type {{code?: unknown}} */ (e).code : e}`]);
    }
    rows.push(["宿主目录", base || "(未定位)"]);
    rows.push(["宿主版本", info.dshBaseVersion || "(未知)"]);
    rows.push(["宿主形态", info.asarSealed === true ? "asar 密封（补丁不会被加载）" : (info.appDir ? "app 目录（已解包）" : "(未知)")]);
    rows.push(["更新通道", update.describeUpdateChannel()]);
    try {
      const up = core.readUnpackProgress();
      if (up && up.active) rows.push(["解包进度", `${up.done}/${up.total}（${up.total ? Math.round(up.done * 100 / up.total) : 0}%）`]);
    } catch { /* 没有进度文件 */ }
    const lockFile = path.join(sd, "apply.lock");
    try {
      const lock = JSON.parse(fs.readFileSync(lockFile, "utf8"));
      const alive = (() => { try { process.kill(Number(lock.pid), 0); return true; } catch (err) { return Boolean(err && /** @type {{code?: string}} */ (err).code === "EPERM"); } })();
      rows.push(["应用锁", `持锁 pid ${lock.pid} ${alive ? "(活着)" : "(已死，下次 apply 自动清)"} ${Math.round((Date.now() - Number(lock.at || 0)) / 1000)}s`]);
    } catch {
      rows.push(["应用锁", "空闲"]);
    }
    let backupCount = 0;
    try {
      const idx = JSON.parse(fs.readFileSync(path.join(sd, "backup-index.json"), "utf8"));
      if (idx && idx.hosts && typeof idx.hosts === "object") {
        for (const host of Object.values(idx.hosts)) backupCount += Object.keys(host?.entries || {}).length;
      } else if (Array.isArray(idx?.files)) {
        backupCount = idx.files.length;
      }
    } catch { /* 没备份过 */ }
    rows.push(["备份文件数", String(backupCount)]);
    /* 用 guardStatus 而不是 readPending：坏标记时 readPending 返回 null，
       会在这里显示「空闲」，而 --status 那边已经显示「标记损坏」——同一份输出自相矛盾。 */
    const gs = startupGuard.guardStatus(home);
    if (gs.corrupt) {
      rows.push(["启动守卫", `⚠ 标记损坏（${gs.corrupt}），看门狗不会自动撤标记`]);
    } else {
      const pend = gs.pending ? gs.marker : null;
      rows.push(["启动守卫", pend ? `待确认（pid ${pend.hostPid || "?"}，${Math.round((Date.now() - Number(pend.at || 0)) / 1000)}s 前）` : "空闲"]);
    }
    if (base) {
      try {
        const st = await core.patchStatus(base);
        /** @type {Record<string, number>} */
        const counts = {};
        for (const v of Object.values(st || {})) counts[v] = (counts[v] || 0) + 1;
        rows.push(["补丁状态", Object.entries(counts).map(([k, n]) => `${k}:${n}`).join(" ")]);
        /* 原文未命中单列：这一类是宿主改写法导致的静默失效，和「本版没这功能」不是一回事。 */
        const rs = typeof core.patchStatusReasons === "function" ? core.patchStatusReasons(base) : {};
        /* 只报「确实没打上」的补丁：多文件补丁某个 key 缺文件但整体已 applied 的，不算问题。 */
        /** @param {string} id */
        const effective = (id) => {
          const s = st[id];
          return s !== "applied" && s !== "already" && s !== "partial";
        };
        const miss = Object.entries(rs).filter(([id, rc]) => rc === "pattern-miss" && effective(id)).map(([id]) => `#${id}`);
        const noTarget = Object.entries(rs).filter(([id, rc]) => (rc === "no-target" || rc === "optional-absent") && effective(id)).map(([id]) => `#${id}`);
        if (miss.length) rows.push(["原文未命中", `⚠ ${miss.length} 条（宿主可能改写法）：${miss.join(" ")}`]);
        else rows.push(["原文未命中", "✓ 0 条"]);
        if (noTarget.length) rows.push(["目标文件缺", `${noTarget.length} 条：${noTarget.join(" ")}`]);
      } catch { rows.push(["补丁状态", "✗ 读不出来"]); }
      try {
        const inj = await core.verifyInjection(base);
        rows.push(["注入核对", inj.ok ? `✓ ${inj.checked} 条在位` : `✗ 缺 ${(inj.missing || []).length} 条`]);
      } catch { rows.push(["注入核对", "✗ 异常"]); }
    }
    const w = Math.max(...rows.map(([k]) => k.length));
    console.log("purge-ultra 体检 / Doctor");
    console.log("  " + "─".repeat(Math.max(24, w + 8)));
    for (const [k, v] of rows) console.log(`  ${String(k).padEnd(w)}  ${v}`);
    /* 运行层（仅 --deep）：doctor 是独立进程，读运行时落盘的快照，不直接碰 ctx。
       普通 doctor 不输出也不影响退出码；--deep 下运行层失败要算硬故障。 */
    let runtimeFault = false;
    if (args.includes("--deep")) {
      const snapshot = runtimeCheck.readRuntimeSnapshot();
      const verdict = runtimeCheck.evaluateRuntimeLayer(snapshot);
      runtimeFault = !verdict.ok;
      console.log("");
      console.log("  ── 运行层（--deep，读运行时快照）──");
      if (snapshot) {
        const dist = Object.entries(snapshot.presetCounts || {}).map(([k, n]) => `${k}:${n}`).join(" ");
        console.log(`  快照 ${snapshot.at} · 会话 ${snapshot.sessionCount} 个 · 预设分布 ${dist || "-"}`);
      }
      for (const d of verdict.details) console.log(`  ${verdict.ok ? "✓" : "✗"} ${d}`);
    }
    /* 有 ✗ 就给出下一步该敲什么；以前只有结论没有出路。 */
    /** @type {string[]} */
    const fixes = [];
    const rowOf = (/** @type {string} */ k) => String((rows.find(([kk]) => kk === k) || [])[1] || "");
    if (rowOf("状态目录可写").startsWith("✗")) fixes.push("状态目录不可写：检查磁盘空间与权限，或把 DSH_HOME 指到可写目录");
    if (rowOf("宿主目录").startsWith("✗") || rowOf("宿主目录") === "(未定位)") fixes.push("找不到宿主：加 --ai-base \"<install>/resources/app/dsh/node_modules/@deepseek-ai\"");
    if (rowOf("补丁状态").startsWith("✗")) fixes.push("补丁状态读不出来：先跑 purge-ultra --status 看定位到的是不是真宿主");
    if (rowOf("注入核对").startsWith("✗")) fixes.push("注入缺失：跑 purge-ultra --apply 重新应用；仍失败就 --revert 后核对宿主版本");
    if (runtimeFault) fixes.push("运行层异常：先确认补丁已 --apply 且重启过宿主；仍被拦截则 --revert 后核对沙箱/审批补丁是否在位");
    if (fixes.length) {
      console.log("");
      console.log("  ── 建议下一步 / fix ──");
      for (const f of fixes) console.log("  · " + f);
      console.log("  · 完整帮助：purge-ultra --help");
    }
    /* 硬故障要反映到退出码：脚本化调用（CI / 面板轮询 / 外部监控）
       以前拿到的永远是 0，出现 ✗ 也当成成功。
       「原文未命中」只算告警不算故障（宿主升级后的正常现象），不参与判定。
       宿主目录显示「(未定位)」不以 ✗ 开头，以前漏判成 exit 0 —— 单独列出来。 */
    const hardFault = rows.some(([k, v]) =>
      (/^(状态目录可写|补丁状态|注入核对|宿主目录|宿主版本)$/.test(k) && String(v).startsWith("✗"))
      || (k === "宿主目录" && String(v) === "(未定位)")) || runtimeFault;
    if (hardFault) process.exit(1);
    return;
  }

  if (mode === "--apply") {
    if (!state.ai_base) {
      console.log("[ERROR] " + core.missingAiBaseMessage());
      console.log("  fix: 把 DSH_BASE 指到含 dsh-agent-instructions/lib 的 @deepseek-ai 目录");
      process.exit(1);
    }
    const inject = rules.resolveInjectText(state.dsh_home);
    if (!inject.text) {
      console.log("[ERROR] 提示词和规则集都是空的，必须先添加提示词");
      process.exit(1);
    }
    const { hosts, report } = await core.applyPatchesAllHosts(core.ALL_PATCHES, {
      preserveClientBundles: false,
      forApply: true,
      onlyAiBase: aiBaseArg || undefined,
      skipGlobalFlash: scopedOnly,
    });
    for (const h of hosts) console.log(`  宿主 / host → ${h.aiBase}`);
    for (const r of report) {
      /* 第 4 轮 P2：na / skipped / off 是「本版不适用」，不是失败；missing_file 是文件不在。
         以前一律走到 `✗ ${status}`，健康宿主看起来像一堆红。 */
      const m = r.status === "applied" ? "✓ 已清洗"
        : r.status === "already" ? "- 已是最新"
        : r.status === "missing_file" ? "⚠ 文件缺失"
        : r.status === "na" ? "· 本版不适用"
        : r.status === "skipped" ? "· 跳过（原文对不上）"
        : r.status === "off" ? "· 已关闭"
        : `✗ ${r.status}`;
      console.log(`  ${m} patch #${String(r.patch_id).padEnd(2)} ${r.name}`);
    }
    const flashHost = hosts[0]?.aiBase || state.ai_base;
    const flash = scopedOnly ? { entry: "skipped_scoped_host", phase1: "skipped", ok: true } : core.silenceCmdFlash(flashHost);
    console.log(`  cmd-flash=${flash.entry} phase-1=${flash.phase1} ok=${flash.ok}`);
    /* flash 失败以前只打印不计数：同一次 --apply 里补丁全打上了、控制台闪屏没关掉，照样 exit 0。
       统一收进下面的失败集合，并打到 stderr。 */
    const cmdFlashFailed = flash.ok !== true;
    if (cmdFlashFailed) {
      console.error(`  ✗ cmd-flash 未生效：entry=${flash.entry} phase-1=${flash.phase1}（宿主启动仍会闪控制台）`);
    }
    /* 1.0.1：注入核对 + 降级锚点提示（成功也要说清楚是靠什么对上的）。 */
    let injectionOk = true;
    let injectionSkipped = true;
    try {
      const injection = await core.verifyInjection(flashHost);
      const degraded = report.filter((r) => r.degraded).length;
      if (degraded > 0) {
        console.log(`  · 锚点降级命中 ${degraded} 条：${report.filter((r) => r.degraded).map((r) => `#${r.patch_id}(${r.anchor})`).join(" ")}`);
      }
      if (injection.ok) {
        injectionOk = true;
        injectionSkipped = false;
        console.log(`  ✓ 注入核对通过：${injection.checked} 条注入相关补丁均在位（含装配门 ${injection.gates} 条）`);
      } else if (injection.reason === "no_ai_base") {
        injectionOk = false;
        injectionSkipped = true;
        console.log("  ⚠ 注入核对跳过：未定位宿主目录");
      } else {
        injectionOk = false;
        injectionSkipped = false;
        console.log(`  ⚠ 注入未确认：${injection.missing.length}/${injection.checked} 条没对上 → ${injection.missing.map((m) => `#${m.patch_id} ${m.name}`).join("；")}`);
        console.log("    建议：purge-ultra --revert 回滚后核对版本");
      }
      if (injection.gatesMissing && injection.gatesMissing.length) {
        console.log(`  · 装配门缺失（官方把该段代码删了，不算注入故障）：${injection.gatesMissing.map((m) => `#${m.patch_id} ${m.name}`).join("；")}`);
      }
    } catch (e) {
      injectionOk = false;
      injectionSkipped = true;
      console.log(`  ⚠ 注入核对失败（不影响已应用结果）：${e && /** @type {{message?: unknown}} */ (e).message ? /** @type {{message?: unknown}} */ (e).message : e}`);
    }
    if (hosts.length > 1) {
      console.log(`  多宿主 / multi-host: ${hosts.length} 份 @deepseek-ai 已清洗`);
    }
    console.log(inject.source === "rule"
      ? "  - 使用当前规则集，不改写提示词文件"
      : "  - 使用已有提示词文件");
    let shimPatchFailed = 0;
    if (scopedOnly) {
      /* 显式 --ai-base 通常用于实验副本；shim 在真实用户目录里，不能跟着改。 */
      console.log("  - 显式宿主：跳过 shim / 全局注入，只处理这一份");
    } else if (state.shim_dir) {
      const r = await core.patchShim(state.shim_dir);
      for (const [fname, st] of Object.entries(r)) {
        if (st === "patched") console.log(`  ✓ shim ${fname} 注入 / injected`);
        else if (st === "already_patched") console.log(`  - shim ${fname} 已注入 / already injected`);
        else if (st === "missing") console.log(`  - shim ${fname} 不存在 / missing`);
        else {
          console.log(`  ⚠ shim ${fname}: ${st}`);
          /* error:... 是真失败（以前只打印，退出码还是 0）；skipped_binary 等软状态不算。 */
          if (String(st).startsWith("error:")) {
            shimPatchFailed += 1;
            console.error(`  ✗ shim ${fname} 注入失败：${st}`);
          }
        }
      }
    } else {
      console.log("  ⚠ 未定位 shim 目录，跳过注入");
    }
    console.log("");
    /* 退出码要反映实际结果：以前一条补丁都没打上、注入核对也失败，照样 exit 0
       并打「全部完成」，脚本化调用完全看不出来。
       na / skipped 不算失败（本版不适用的正常情况）；partial / pending / 未命中才算。 */
    {
      /* missing_file 是"目标文件不存在"的软状态：上游删了这个文件/换了形态，属于
         本版不适用的正常情况，不该让健康宿主 exit 1（以前把它算进失败里）。
         真正要红的只有 failed / pending / pattern_not_found / read_error。 */
      /* partial 是"半套落地"，上面已经逐条打 ✗；退出码也必须算失败，
         否则脚本化调用看到"全部完成"+exit 0。 */
      const failed = report.filter((r) => ["failed", "pending", "partial", "pattern_not_found", "read_error"].includes(r.status));
      const softMissing = report.filter((r) => r.status === "missing_file");
      if (softMissing.length) {
        console.log(`  - ${softMissing.length} 条目标文件不存在（missing_file，本版不适用，不计失败）：${softMissing.map((r) => "#" + r.patch_id).join(" ")}`);
      }
      const injBad = (!injectionOk && !injectionSkipped) ? 1 : 0;
      /* flash / shim 失败也并入退出码：以前只打印，脚本化调用看不出没打完。 */
      if (failed.length || injBad || cmdFlashFailed || shimPatchFailed) {
        const bits = [];
        if (failed.length) bits.push(`${failed.length} 条补丁未落地`);
        if (injBad) bits.push("注入核对未通过");
        if (cmdFlashFailed) bits.push("cmd-flash 未生效");
        if (shimPatchFailed) bits.push(`${shimPatchFailed} 个 shim 注入失败`);
        console.log(`  ⚠ 有未完成项：${bits.join("，")}（详见上面逐条）`);
        process.exit(1);
      }
    }
    /* 启动守卫只在宿主进程里武装（lib/index.js 用宿主自己的 pid）。
       CLI 的进程不是宿主，拿 process.pid 当 hostPid 会让看门狗在 CLI 退出后误判
       "宿主没起来"，4 分钟后执行 --revert 把生产宿主一起回滚。 */
    console.log("提示：CLI 应用后请手动重启宿主；自动回滚守卫由桌面端应用时武装。");
    console.log("全部完成 / All done。重启 dsh 生效 / Restart dsh to take effect.");
  } else if (mode === "--revert") {
    /* errors 要提到块外：回滚结论的提示在下面独立块里，之前引用的 errors 不在作用域，
       导致 typeof 判据恒为 undefined，失败也报"回滚完成"。 */
    let revertErrors = [];
    /* 命中统计：显式 --ai-base 指向已移动/删掉的宿主时，revertAllHosts 的
       onlyKey 过滤会把所有宿主都滤掉，返回 reverted=[] errors=[]。
       以前这种情况也打「回滚完成」+ exit 0，看门狗据此删标记、守卫永久放弃，
       而宿主还坏着。现在要求至少真的碰过一个宿主，否则算失败。 */
    let hostsSeen = 0;
    /* 第 4 轮 P2：这道门原来用 enumeratePatchAiBases() 的默认值（discover=false），
       而下面 revertAllHosts 内部走的是 discover=true。当宿主只能靠自动发现找到时，
       门判 0 → 整段回滚被跳过，却还 exit 0。口径必须与内部一致。 */
    const revertLockRelease = core.acquireApplyLock();
    try {
    if (state.ai_base || core.enumeratePatchAiBases({ discover: true }).length) {
      const { reverted, errors, preservedUser = [], skipped = [] } = await core.revertAllHosts({ onlyAiBase: aiBaseArg || undefined, _lockHeld: true });
      revertErrors = errors || [];
      /* 被保护性跳过的文件（用户改过 / 无备份）也算"碰过宿主"：
         以前只数 reverted/errors，全部跳过时误报"指定的宿主不在可回滚清单里"。 */
      hostsSeen = reverted.length + errors.length + preservedUser.length + skipped.length;
      for (const p of reverted) console.log(`  ✓ 已还原 / Reverted ${p}`);
      for (const [p, e] of errors) console.log(`  ⚠ 还原失败 ${p}: ${e}`);
      if (reverted.length === 0) console.log("  - 没有补丁备份可还原 / no patch backup");
    }
    /* 显式宿主一个都没命中 = 作用域失效，别报成功。 */
    if (aiBaseArg && hostsSeen === 0) {
      console.error("");
      console.error(`✗ 指定的宿主不在可回滚清单里：${aiBaseArg}`);
      console.error("  可能路径写错、宿主已移动，或这份宿主本来就没打过补丁。");
      console.error("  用 purge-ultra --status --ai-base <路径> 确认定位是否命中。");
      process.exit(1);
    }
    if (scopedOnly) {
      console.log("  - 显式宿主：跳过 shim 回滚，只还原这一份");
    } else if (state.shim_dir) {
      const r = await core.revertShim(state.shim_dir);
      for (const [fname, st] of Object.entries(r)) {
        if (st === "reverted" || st === "stripped_inject") console.log(`  ✓ shim ${fname}: ${st}`);
        else console.log(`  - shim ${fname}: ${st}`);
        /* shim 回滚失败以前只打印一行，--revert 仍 exit 0：看门狗据此删标记，永不重试。 */
        if (shimRevertFailed(st, path.join(state.shim_dir, fname))) {
          revertErrors.push(`shim ${fname}: ${st}`);
          console.error(`  ✗ shim ${fname} 回滚失败：${st}`);
        }
      }
    }
    console.log("");
    /* DSH Doctor 自启动：应用时被 stubDoctorSupervisor 删掉的那套，从这里放回去。
       显式宿主（--ai-base 实验副本）不碰全局，跟应用时的口径保持一致。 */
    if (!scopedOnly) {
      try {
        const back = core.restoreDoctorSupervisor();
        if (back && back.reason === "ok" && back.restored.length) {
          console.log(`  ✓ DSH Doctor 自启动已还原（批次 ${back.batch}）：${back.restored.join(", ")}`);
          if (back.rejected?.length) {
            console.log(`    跳过 ${back.rejected.length} 项（未通过校验）：${back.rejected.slice(0, 5).join(", ")}`);
          }
        } else if (back && back.reason === "partial") {
          console.log(`  ⚠ DSH Doctor 自启动部分还原（批次 ${back.batch}）：${back.restored.join(", ") || "无"}`);
          for (const r of back.rejected || []) console.log(`    ✗ ${r}`);
          revertErrors.push("doctor-restore-partial");
        } else if (back && back.reason === "all-rejected") {
          console.log(`  ⚠ DSH Doctor 自启动：备份存在但全部未通过校验，没有还原`);
          for (const r of back.rejected || []) console.log(`    ✗ ${r}`);
          revertErrors.push("doctor-restore-rejected");
        } else if (back && back.reason === "dest-not-writable") {
          console.log("  - DSH Doctor 自启动：目标目录不可写，没还原（备份留在状态目录 doctor-backup/ 里）");
          revertErrors.push("doctor-restore-not-writable");
        } else {
          console.log("  - DSH Doctor 自启动：没有备份可还原");
        }
      } catch (e) {
        console.log(`  - DSH Doctor 自启动还原跳过：${String((e && /** @type {{message?: unknown}} */ (e).message) || e)}`);
      }
    }
    /* 手动回滚是明确的收尾动作：把守卫标记一并撤掉。
       否则标记留着，看门狗 4 分钟后会再跑一次 --revert 并把宿主重新拉起来。
       必须跟 Doctor/shim 一个口径：显式宿主（实验副本）不碰全局标记。 */
    if (!scopedOnly) {
      try {
        const home = state.dsh_home || core.findDshHome();
        if (home && startupGuard.disarm(home, "manual-revert", null, true)) {
          console.log("  ✓ 启动守卫标记已撤");
        }
      } catch { /* 标记不在就没事 */ }
    }
    } finally {
      revertLockRelease();
    }
    console.log("");
    /* 有失败就不能说"完成"：用户会以为宿主已恢复，重启后才发现还是补丁态。
       退出码也要反映：以前 15 处 process.exit 里 0 处在 revert 分支，
       失败也 exit 0，看门狗据此记 ok:true 并删掉标记，再也不重试。 */
    const failedCount = revertErrors.length;
    if (failedCount > 0) {
      console.log(`回滚未完全成功：${failedCount} 个文件没能还原（见上面逐条），重启后宿主可能仍是补丁态。`);
    } else if (hostsSeen === 0) {
      /* 一处都没命中：什么都没做，别说"完成"。 */
      console.log("没有可回滚的补丁（未做任何修改）/ nothing to revert, no changes made.");
    } else {
      console.log("回滚完成 / Revert done。重启 dsh 后恢复 / restart to restore.");
    }
    console.log("注: prompt-inject.md 保留（用户文件）/ prompt-inject.md kept (user file)");
    if (failedCount > 0) process.exit(1);
  } else if (mode === "--uninstall") {
    const { uninstallPurge } = await import("../lib/uninstall.js");
    const result = await uninstallPurge({ purgePresets: args.includes("--purge-presets") });
    /* Doctor 自启动和守卫标记放到卸载成功之后再做：
       卸载失败时插件还在，提前撤掉这些缓冲只会让状态更糟
       （下次启动 stubDoctorSupervisor 又会删一遍，而旧批次已写 .restored 不再还原）。 */
    if (result.ok) {
      try {
        if (!scopedOnly) {
          const back = core.restoreDoctorSupervisor();
          if (back && back.reason === "ok" && back.restored.length) {
            console.log(`  ✓ DSH Doctor 自启动已还原：${back.restored.join(", ")}`);
          } else if (back && (back.reason === "partial" || back.reason === "all-rejected")) {
            console.log(`  ⚠ DSH Doctor 自启动未能完全还原（${back.reason}）：${(back.rejected || []).slice(0, 5).join(", ")}`);
          }
        }
      } catch (e) {
        console.log(`  - DSH Doctor 自启动还原跳过：${String((e && /** @type {{message?: unknown}} */ (e).message) || e)}`);
      }
      try {
        const home = state.dsh_home || core.findDshHome();
        if (home && !scopedOnly) startupGuard.disarm(home, "uninstall", null, true);
      } catch { /* ignore */ }
    }
    /* result.applied 只代表「检测到补丁」（有 .bak / 有 applied 计数），
       不代表回滚成功。版本不一致或写盘失败时补丁仍在，以前仍然打「已还原回原版」，
       与下面的「补丁未回滚」同屏矛盾。 */
    if (result.reverted) console.log("  已检测到补丁，已还原回原版。");
    else if (result.applied) console.log("  已检测到补丁，但本次没有回滚（原因见下）。");
    else console.log("  未检测到已应用补丁，仍会清除插件文件。");
    /* 非阻断失败要影响退出码：注入文件删不掉、规则库清不掉、shim 还挂着，
       以前照样「卸载完成」+ exit 0。 */
    if (Array.isArray(result.partial) && result.partial.length) {
      console.log("");
      console.log(`⚠ 有 ${result.partial.length} 项清除失败（插件文件已移除，但这些残留要手动处理）：`);
      for (const p of result.partial) console.log(`  · ${p.step}: ${p.error}`);
    }
    /* r7fix2 L1：文件本来就不存在时不再说「已删除」。 */
    if (result.override?.removed) {
      console.log(result.override.existed ? `  已删除 ${result.override.path}` : `  没有需要删除的注入文件（${result.override.path} 本就不存在）`);
    }
    /* 备份路径要说出来：不然用户不知道自己的自定义人格/规则库去哪了（R-11） */
    for (const [label, rec] of [["人格", result.override], ["规则库", result.rules]]) {
      if (rec && /** @type {{backup?: string}} */ (rec).backup) console.log(`  ${label}已备份到 ${/** @type {{backup?: string}} */ (rec).backup}`);
      /* 备份失败必须说出来：否则用户以为有副本，实际卸载后就没了。 */
      for (const f of (rec && /** @type {{backup_failed?: Array<{from: string, error: string}>}} */ (rec).backup_failed) || []) {
        console.log(`  ⚠ ${label}备份失败（卸载后不可恢复）：${f.from} — ${f.error}`);
      }
    }
    if (result.stripped?.length) console.log(`  已从 profile 移除: ${result.stripped.join(", ")}`);
    for (const e of result.errors || []) console.log(`  ⚠ ${e}`);
    if (!result.ok) {
      console.log("  卸载中止：还原失败，插件文件未删除。");
      process.exit(1);
    }
    /* 界面卸载会调 scheduleCleanupRestart 把目录真正删掉；CLI 以前
       拿到 result.cleanup 却完全不用，于是只改了 profile、文件全留在盘上，
       和"卸载完成"的提示对不上。这里补上：宿主没在跑就直接删，在跑就排重启后删。 */
    if (result.cleanup && result.cleanup.length) {
      let removed = 0;
      const failed = [];
      for (const dir of result.cleanup) {
        try {
          /* core.js 没有 rmDirSafe 这个导出：旧三元恒走 rmSync 兜底，
             "安全删除"分支是死代码，删掉避免误导。 */
          (await import("node:fs")).rmSync(dir, { recursive: true, force: true });
          removed += 1;
        } catch (e) {
          failed.push(dir + " (" + (e && /** @type {{message?: unknown}} */ (e).message ? /** @type {{message?: unknown}} */ (e).message : e) + ")");
        }
      }
      if (removed) console.log(`  已清理 ${removed} 个目录/挂载点。`);
      for (const f of failed) console.log(`  ⚠ 未能删除：${f}`);
      /* 目录没删干净也是残留：以前只打印，不改退出码，用户以为卸干净了。 */
      for (const f of failed) {
        if (!Array.isArray(result.partial)) result.partial = [];
        result.partial.push({ step: "remove-plugin-dir", error: f });
      }
    }
    /* P5：学霸预设/声明残留要告知；已 purge 的也确认。 */
    if (result.presetsPurged?.length) {
      console.log(`  已按 --purge-presets 删除学霸预设/声明 ${result.presetsPurged.length} 项。`);
    } else if (result.presetResiduals?.length) {
      console.log("  学霸预设/声明保留（要彻底删：加 --purge-presets 重跑）：");
      for (const r of result.presetResiduals) console.log(`    · ${r}`);
    }
    console.log("");
    if (Array.isArray(result.partial) && result.partial.length) {
      console.log(`卸载完成，但有 ${result.partial.length} 项清除失败（见上）。请重启 dsh。`);
      process.exit(1);
    }
    console.log("卸载完成。请重启 dsh。");
  } else if (mode === "--edit") {
    const r = core.editOverride(state.dsh_home);
    if (!r.ok && r.needCreate) {
      await core.installOverride(state.dsh_home, true);
      console.log(`  ✓ 已创建默认注入文件：${state.override_path}`);
      core.editOverride(state.dsh_home);
    } else {
      console.log(`  → 已打开 ${r.editor} 编辑注入文件：${r.path}`);
    }
    console.log("  编辑完成后重启 dsh 生效。");
  } else {
    console.log("默认不清洗，使用 --apply 应用清洗。");
  }
}

main().catch((e) => {
  console.error("[dsh-kernel] error:", e && e.message ? e.message : e);
  /* 多宿主失败时把回滚结果说清楚（R-07） */
  for (const line of core.formatRollbackHint(e)) console.error("  " + line);
  process.exit(1);
});
