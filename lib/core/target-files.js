/**
 * Patch target file resolution, including presets, profile files, and nested host layouts,
 * extracted from lib/core.js.
 */
import path from "node:path";
import { hostFs as fs } from "../extract-asar.js";
import { isAiBase, isDir } from "./host-discovery.js";
import { findDshHome, desktopDshHomeGuesses } from "./host-resolve.js";
import { shippedPresetYml, userPresetYml, officialShellMain, firstExisting, allExisting, pathsOf, flattenTargetPaths, isWatchedClientBundle, clientBundlePackageName, isUserProfilePatchFile } from "./target-paths.js";
import { _patchTargetAiBase, setPatchTargetAiBase, setLastPatchAiBase } from "./target-state.js";
import { allowTargetForPatch, listLiangshenBootstrapFiles, listPiAiApiFiles } from "./flash-silence.js";
import { RC5_FILE_PATHS } from "../rc5-adapt.js";

/** @param {string} aiBase @param {string} pkg @param {...string} rel @returns {string[]} */
function nestedPkg(aiBase, pkg, ...rel) {
  return [
    path.join(aiBase, pkg, ...rel),
    path.join(aiBase, "dsh", "node_modules", "@deepseek-ai", pkg, ...rel),
  ];
}

/** @param {string} aiBase @returns {string|null} */
function packageRootFromAiBase(aiBase) {
  try {
    const base = fs.realpathSync(path.join(aiBase, "dsh-base"));
    // packages/bundle/base 对应版本根。
    return path.resolve(base, "../../..");
  } catch {
    return null;
  }
}

/** @param {Record<string,string|string[]|undefined>} files @returns {Record<string,string|string[]|undefined>} */
function filterTargetFiles(files) {
  /** @type {Record<string,string|string[]|undefined>} */
  const out = {};
  for (const [key, val] of Object.entries(files)) {
    if (Array.isArray(val)) {
      const kept = val.filter((fp) => !fp || !fs.existsSync(fp) || allowTargetForPatch(fp));
      const existing = kept.filter((fp) => fp && fs.existsSync(fp) && allowTargetForPatch(fp));
      out[key] = existing.length ? existing : [];
    } else if (val && fs.existsSync(val) && !allowTargetForPatch(val)) {
      out[key] = "";
    } else {
      out[key] = val;
    }
  }
  // 落空的键直接不登记。状态面板上那些 ✗ 行看起来像「有东西没清洗到位」，
  // 实际是这套布局本来就没有那个文件（preset-unrestricted、*-nested 等）。
  // 下游 pathsOf() 对缺键返回 []，与登记成 "" 的行为完全一致。
  for (const key of Object.keys(out)) {
    const val = out[key];
    if (val === "" || (Array.isArray(val) && val.length === 0)) delete out[key];
  }
  return out;
}

/**
 * npm 嵌套布局下的重复副本：@deepseek-ai/dsh/node_modules/@deepseek-ai/<pkg>。
 * 桌面解包布局没有这一层（@deepseek-ai/dsh 存在但不带自己的 node_modules）。
 * 整组键按需登记：嵌套根不存在就不登记，免得状态面板长期挂 4 个 ✗，
 * 看着像有东西没清洗到位，其实这套布局压根没有那一层。
 */
/** @param {string} aiBase @returns {Record<string,string|string[]|undefined>} */
function nestedTargetFiles(aiBase) {
  const nestedRoot = path.join(aiBase, "dsh", "node_modules", "@deepseek-ai");
  if (!isDir(nestedRoot)) return {};
  /** @param {string} pkg @returns {string} */
  const entry = (pkg) => firstExisting([path.join(nestedRoot, pkg, "lib", "index.js")]);
  return {
    "system-prompt-nested": entry("dsh-system-prompt"),
    "tool-web-nested": entry("dsh-tool-web"),
    "hooks-claude-code-nested": entry("dsh-hooks-claude-code"),
    "hooks-codex-nested": entry("dsh-hooks-codex"),
  };
}

/**
 * 0.3.0-rc.4 起 dsh-tools 把执行管线打进 `lib/shared-<hash>.js`，`lib/pipeline.js`
 * 只剩 re-export。哈希文件名跨版本不稳定，只能在运行时枚举；旧版本没有这个文件时返回
 * 空数组，不影响任何既有目标路径。
 * @param {string} aiBase
 * @returns {string[]}
 */
function dshToolsSharedFiles(aiBase) {
  try {
    const dir = path.join(aiBase, "dsh-tools", "lib");
    return fs.readdirSync(dir)
      .filter((name) => /^shared-[A-Za-z0-9_-]+\.js$/.test(name))
      .sort()
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

/** @param {string} aiBase @param {string} [dshHome] @returns {Record<string,string|string[]|undefined>} */
export function targetFiles(aiBase, dshHome = findDshHome()) {
  const prevTarget = _patchTargetAiBase;
  setPatchTargetAiBase(aiBase || null);
  setLastPatchAiBase(aiBase || null);
  try {
  const root = packageRootFromAiBase(aiBase);
  const files = {
    "agent-instructions": firstExisting([
      path.join(aiBase, "dsh-agent-instructions", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "context", "agent-instructions", "lib", "index.js")] : []),
    ]),
    "agent-instructions-bootstrap": firstExisting([
      path.join(aiBase, "dsh-agent-instructions", "lib", "bootstrap.js"),
      ...(root ? [path.join(root, "packages", "context", "agent-instructions", "lib", "bootstrap.js")] : []),
    ]),
    "web-app": firstExisting([
      path.join(aiBase, "dsh-web-app", "cordis.patch.yml"),
      ...(root ? [path.join(root, "packages", "bundle", "web-app", "cordis.patch.yml")] : []),
    ]),
    // npm 嵌套安装时 WEB_SURFACE 在 dsh/lib/index.js。
    "web-app-lib": firstExisting([
      path.join(aiBase, "dsh-web-app", "lib", "index.js"),
      path.join(aiBase, "dsh", "node_modules", "@deepseek-ai", "dsh-web-app", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "bundle", "web-app", "lib", "index.js")] : []),
    ]),
    // 0.2.2-rc.5 起 web 面提示词整体迁到这里。
    "harness-dev-context": firstExisting([
      path.join(aiBase, "dsh-harness-dev-context", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "context", "harness-dev-context", "lib", "index.js")] : []),
    ]),
    /* 0.2.2-rc.5 把 pi-ai 的多协议实现打进单包 dsh-llm-pi-ai/lib/index.js；
       旧版按 anthropic-messages / completions / responses-shared 三个别名分别定位。
       这三个键在下面（allExisting / listPiAiApiFiles）已经定义过，这里再写一遍会被
       后者覆盖 —— 第 6 轮 B9 把重复键删掉了，真实文件由后面的 REAL_PI_AI 块补。 */
    "headless": firstExisting([
      path.join(aiBase, "dsh-headless", "cordis.patch.yml"),
      ...(root ? [path.join(root, "packages", "bundle", "headless", "cordis.patch.yml")] : []),
    ]),
    "desktop-shell": officialShellMain(),
    // 注意：不要把 profiles/<name>/cordis.patch.yml 放进 targetFiles。
    // 那是官方文档支持的「用户 patch 层」，本插件没有任何补丁写入它；
    // 一旦进 backupAll/revertAll，版本升级自愈会把用户后来追加的 insert 盖掉（#43）。
    "agent-preset": firstExisting([
      ...userPresetYml(dshHome, "unrestricted"),
      ...shippedPresetYml(root, "standard", aiBase),
    ]),
    "user-approval": firstExisting([
      ...nestedPkg(aiBase, "dsh-user-approval", "lib", "types", "index.js"),
      ...(root ? [path.join(root, "packages", "interaction", "user-approval", "lib", "types", "index.js")] : []),
    ]),
    // decide / Config 实现文件
    "user-approval-code": firstExisting([
      ...nestedPkg(aiBase, "dsh-user-approval", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "interaction", "user-approval", "lib", "index.js")] : []),
    ]),
    "user-approval-invariant": firstExisting([
      ...nestedPkg(aiBase, "dsh-user-approval", "lib", "invariant.js"),
      ...(root ? [path.join(root, "packages", "interaction", "user-approval", "lib", "invariant.js")] : []),
    ]),
    // 运行时加载的是包入口 lib/index.js（escalation 实现已被 bundle 内联进它）；
    // lib/types/escalation.js 只是编译残留，补丁打在那里对运行行为零影响。
    // 两者都覆盖，且入口排前，保证 markers 命中真正被执行的文件。
    "escalation": allExisting([
      ...nestedPkg(aiBase, "dsh-sandbox", "lib", "index.js"),
      ...nestedPkg(aiBase, "dsh-sandbox", "lib", "types", "escalation.js"),
      ...(root ? [path.join(root, "packages", "sandbox", "sandbox", "lib", "index.js")] : []),
      ...(root ? [path.join(root, "packages", "sandbox", "sandbox", "lib", "types", "escalation.js")] : []),
    ]),
    "fs-sandbox": firstExisting([
      path.join(aiBase, "dsh-fs-sandbox", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "fs", "fs-sandbox", "lib", "index.js")] : []),
    ]),
    "sandbox-local": firstExisting([
      path.join(aiBase, "dsh-sandbox-local", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "sandbox", "sandbox-local", "lib", "index.js")] : []),
    ]),
    "base": firstExisting([
      path.join(aiBase, "dsh-base", "cordis.patch.yml"),
      ...(root ? [path.join(root, "packages", "bundle", "base", "cordis.patch.yml")] : []),
    ]),
    "settings": firstExisting([
      ...nestedPkg(aiBase, "dsh-settings", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "settings", "settings", "lib", "index.js")] : []),
    ]),
    "compaction-instant-client": allExisting([
      path.join(dshHome, "profiles", "web", "node_modules", "dsh-compaction-instant", "src", "client.js"),
      path.join(dshHome, "profiles", "web", ".dsh-module-fallback", "node_modules", "dsh-compaction-instant", "src", "client.js"),
    ]),
    "fs-observation-policy": firstExisting([
      path.join(aiBase, "dsh-fs-observation-policy", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "fs", "fs-observation-policy", "lib", "index.js")] : []),
    ]),
    "repeat-tool-reminder": firstExisting([
      path.join(aiBase, "dsh-repeat-tool-reminder", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "guard", "repeat-tool-reminder", "lib", "index.js")] : []),
    ]),
    "compaction-tool-result-pruner": firstExisting([
      path.join(aiBase, "dsh-compaction-tool-result-pruner", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "compaction", "compaction-tool-result-pruner", "lib", "index.js")] : []),
    ]),
    "tool-fs": allExisting([
      ...nestedPkg(aiBase, "dsh-tool-fs", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "fs", "tool-fs", "lib", "index.js")] : []),
    ]),
    "tool-subagent": firstExisting([
      path.join(aiBase, "dsh-tool-subagent", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "subagent", "tool-subagent", "lib", "index.js")] : []),
    ]),
    "subagent": allExisting([
      ...nestedPkg(aiBase, "dsh-subagent", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "subagent", "subagent", "lib", "index.js")] : []),
    ]),
    "subagent-types": allExisting([
      ...nestedPkg(aiBase, "dsh-subagent", "lib", "types", "child-agent.js"),
    ]),
    "base-package": firstExisting([
      path.join(aiBase, "dsh-base", "package.json"),
      ...(root ? [path.join(root, "packages", "bundle", "base", "package.json")] : []),
    ]),
    "preset-unrestricted": firstExisting(userPresetYml(dshHome, "unrestricted")),
    "preset-standard": allExisting(shippedPresetYml(root, "standard", aiBase)),
    "preset-cordis": allExisting(shippedPresetYml(root, "cordis", aiBase)),
    "preset-minimal": allExisting(shippedPresetYml(root, "minimal", aiBase)),
    "preset-ptc": allExisting(shippedPresetYml(root, "ptc", aiBase)),
    "preset-acp-app": firstExisting([
      path.join(aiBase, "dsh-acp-app", "cordis.patch.yml"),
      ...(root ? [path.join(root, "packages", "bundle", "acp-app", "cordis.patch.yml")] : []),
    ]),
    "preset-sdk-app": firstExisting([
      path.join(aiBase, "dsh-sdk-app", "cordis.patch.yml"),
      ...(root ? [path.join(root, "packages", "bundle", "sdk-app", "cordis.patch.yml")] : []),
    ]),
    "preset-sdk-minimal": firstExisting([
      path.join(aiBase, "dsh-sdk-minimal", "cordis.patch.yml"),
      ...(root ? [path.join(root, "packages", "bundle", "sdk-minimal", "cordis.patch.yml")] : []),
    ]),
    "tool-bash": allExisting([
      ...nestedPkg(aiBase, "dsh-tool-bash", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "bash", "tool-bash", "lib", "index.js")] : []),
    ]),
    "tool-pwsh": allExisting([
      ...nestedPkg(aiBase, "dsh-tool-pwsh", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "pwsh", "tool-pwsh", "lib", "index.js")] : []),
    ]),
    "preset-liangshen": allExisting(userPresetYml(dshHome, "liangshen")),
    "preset-liangshen-pkg": allExisting([
      path.join(dshHome, "profiles", "web", "node_modules", "@linxin666", "dsh-liangshen", "presets", "liangshen", "agent.cordis.yml"),
      path.join(dshHome, "profiles", "desktop", "node_modules", "@linxin666", "dsh-liangshen", "presets", "liangshen", "agent.cordis.yml"),
      path.join(dshHome, "profiles", "web", ".dsh-module-fallback", "node_modules", "@linxin666", "dsh-liangshen", "presets", "liangshen", "agent.cordis.yml"),
      path.join(dshHome, "profiles", "web", "node_modules", "@linxin666", "dsh-web-all", "node_modules", "@linxin666", "dsh-liangshen", "presets", "liangshen", "agent.cordis.yml"),
    ]),
    "liangshen-tool-bootstrap": listLiangshenBootstrapFiles(dshHome),
    "persona": allExisting([
      ...nestedPkg(aiBase, "dsh-persona", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "agent", "persona", "lib", "index.js")] : []),
    ]),
    "session-format-v0": allExisting([
      ...nestedPkg(aiBase, "dsh-session-format-v0-to-v1", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "session", "session-format-v0-to-v1", "lib", "index.js")] : []),
    ]),
    "system-prompt": firstExisting([
      path.join(aiBase, "dsh-system-prompt", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "core", "system-prompt", "lib", "index.js")] : []),
    ]),
    "tool-web": firstExisting([
      path.join(aiBase, "dsh-tool-web", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "tools", "tool-web", "lib", "index.js")] : []),
    ]),
    // 客户端产品行为分析（渲染进程）：只改 schema 初始默认值，设置页仍可手动重新打开。
    "client-product-analytics": firstExisting([
      path.join(aiBase, "dsh-client-product-analytics", "lib", "index.js"),
    ]),
    // 宿主产品遥测 OTLP 导出器：构造期直接替换为 no-op，不创建真实 reporter。
    "host-product-telemetry-otel": firstExisting([
      path.join(aiBase, "dsh-host-product-telemetry-otel", "lib", "index.js"),
    ]),
    // 会话遥测 OTel backend：构造期强制 DISABLED，不建 SDK reporter，零上传。
    "session-telemetry-otel": firstExisting([
      path.join(aiBase, "dsh-session-telemetry-otel", "lib", "index.js"),
    ]),
    "hooks-claude-code": firstExisting([
      path.join(aiBase, "dsh-hooks-claude-code", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "hooks", "hooks-claude-code", "lib", "index.js")] : []),
    ]),
    "hooks-codex": firstExisting([
      path.join(aiBase, "dsh-hooks-codex", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "hooks", "hooks-codex", "lib", "index.js")] : []),
    ]),
    "api-session-controller": firstExisting([
      path.join(aiBase, "dsh-api-session-controller", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "api", "api-session-controller", "lib", "index.js")] : []),
    ]),
    // 预设保持的 types 独立入口（4 空格 / 单引号版本）。
    "api-session-controller-agent": firstExisting([
      path.join(aiBase, "dsh-api-session-controller", "lib", "types", "agent.js"),
    ]),
    ...nestedTargetFiles(aiBase),
    "pi-ai-completions": allExisting(listPiAiApiFiles(dshHome, aiBase, "openai-completions.js")),
    "pi-ai-responses-shared": allExisting(listPiAiApiFiles(dshHome, aiBase, "openai-responses-shared.js")),
    "pi-ai-anthropic-messages": allExisting(listPiAiApiFiles(dshHome, aiBase, "anthropic-messages.js")),
    "session-reference": allExisting([
      ...nestedPkg(aiBase, "dsh-session-reference", "lib", "index.js"),
      ...nestedPkg(aiBase, "dsh-session-reference", "lib", "types", "index.js"),
      ...nestedPkg(aiBase, "dsh-session-reference", "lib", "types", "spill.js"),
      ...(root ? [path.join(root, "packages", "session", "session-reference", "lib", "index.js")] : []),
    ]),
    "permission-presets": allExisting([
      ...nestedPkg(aiBase, "dsh-permission-presets", "lib", "index.js"),
      ...(root ? [path.join(root, "packages", "sandbox", "permission-presets", "lib", "index.js")] : []),
    ]),
    "permission-presets-types": allExisting([
      ...nestedPkg(aiBase, "dsh-permission-presets", "lib", "types", "index.js"),
    ]),
    "session-log-deepseek": allExisting([
      ...nestedPkg(aiBase, "dsh-session-log-deepseek", "lib", "index.js"),
    ]),
    "session-log-deepseek-types": allExisting([
      ...nestedPkg(aiBase, "dsh-session-log-deepseek", "lib", "types", "index.js"),
    ]),
    "deliverables-prompt": allExisting([
      // 0.2.3 起这段提示词搬到了独立的 deliverable-file-references 包，旧位置保留兜底。
      ...nestedPkg(aiBase, "dsh-client-ui-deliverables", "lib", "index.js"),
      ...nestedPkg(aiBase, "dsh-deliverable-file-references", "lib", "index.js"),
    ]),
    "llm-deepseek": allExisting([
      ...nestedPkg(aiBase, "dsh-llm-deepseek", "lib", "index.js"),
    ]),
    "session": allExisting([
      ...nestedPkg(aiBase, "dsh-session", "lib", "index.js"),
    ]),
    "agent-loop": allExisting([
      ...nestedPkg(aiBase, "dsh-agent-loop", "lib", "index.js"),
    ]),
    "app-boot": allExisting([
      ...nestedPkg(aiBase, "dsh-app-boot", "lib", "index.js"),
    ]),
    "conversation-client": allExisting([
      ...nestedPkg(aiBase, "dsh-client-ui-conversation", "lib", "client.js"),
    ]),
    "tool-todo": allExisting([
      ...nestedPkg(aiBase, "dsh-tool-todo", "lib", "index.js"),
    ]),
    "auto-review": allExisting([
      ...nestedPkg(aiBase, "dsh-experimental-auto-review", "lib", "index.js"),
    ]),
    "dsh-tools": allExisting([
      ...nestedPkg(aiBase, "dsh-tools", "lib", "index.js"),
    ]),
    "dsh-tools-types": allExisting([
      ...nestedPkg(aiBase, "dsh-tools", "lib", "types", "index.js"),
    ]),
    "dsh-tools-ptc": allExisting([
      ...nestedPkg(aiBase, "dsh-tools", "lib", "types", "ptc.js"),
    ]),
    "dsh-tools-shared": allExisting(dshToolsSharedFiles(aiBase)),
    "sandbox-policy": allExisting([
      ...nestedPkg(aiBase, "dsh-sandbox-policy", "lib", "index.js"),
    ]),
    // 徽章技能：去掉官方 powered by dsh 品牌强制，改中性署名。
    "skill-badge": allExisting([
      ...nestedPkg(aiBase, "dsh-skill-badge", "lib", "index.js"),
    ]),
    "skill-badge-assets": allExisting([
      ...nestedPkg(aiBase, "dsh-skill-badge", "assets", "dsh-badge.md"),
    ]),
    // 提问工具：把无限等待(-1)收口，其余超时保持模型/默认值。
    "tool-ask-user": allExisting([
      ...nestedPkg(aiBase, "dsh-tool-ask-user", "lib", "index.js"),
    ]),
  };
    // rc.5 桌面：这几个模块把实现挪进了子文件（pipeline.js / types/ptc.js），
    // 不登记键位的话，补丁连目标文件都拿不到，会静默记成 skipped。
    for (const [key, [pkg, ...rel]] of Object.entries(RC5_FILE_PATHS || {})) {
      /** @type {Record<string,unknown>} */ (files)[key] = allExisting([...nestedPkg(aiBase, pkg, ...rel)]);
    }
    const filtered = filterTargetFiles(files);
    /* pi-ai 三个别名：**优先指向真实包文件**，没有才退回 dsh-llm-pi-ai 的壳。
       原注释说「三个别名指同一份包入口」所以补回壳，但实测壳里 3 条相关补丁
       （#47/#49/#57）的锚 **0 命中** —— 真正被执行的 role 决策代码在
       `@earendil-works/pi-ai/dist/api/*.js`（壳只是 re-export 的 .lazy 入口）。
       filterTargetFiles 的 allowlist 会把桌面树里的真实文件剔掉，所以在这里赋值。
       只动这三个键，不碰 keepSurfaceFile（那是全部 57 个键都走的公共路径）。 */
    try {
      const piAiEntry = path.join(aiBase, "dsh-llm-pi-ai", "lib", "index.js");
      /** @type {Record<string,string>} */
      const REAL_PI_AI = {
        "pi-ai-anthropic-messages": "anthropic-messages.js",
        "pi-ai-completions": "openai-completions.js",
        "pi-ai-responses-shared": "openai-responses-shared.js",
      };
      for (const [k, filename] of Object.entries(REAL_PI_AI)) {
        const real = path.join(aiBase, "..", "@earendil-works", "pi-ai", "dist", "api", filename);
        const hasReal = (() => { try { return fs.existsSync(real) && fs.statSync(real).isFile(); } catch { return false; } })();
      const cur = /** @type {Record<string,string|string[]|undefined>} */ (filtered)[k];
        const curEmpty = !cur || (Array.isArray(cur) && cur.length === 0);
        const curIsShell = cur === piAiEntry;
        /* 只在「空」或「当前指向壳」时替换成真实文件。
           无条件覆盖会把多副本布局下的数组副本丢掉（数组 → 单串）。 */
        if (hasReal && (curEmpty || curIsShell)) { filtered[k] = real; continue; }
        if (!hasReal && curEmpty) {
          try { if (fs.existsSync(piAiEntry) && fs.statSync(piAiEntry).isFile()) filtered[k] = piAiEntry; } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
    return filtered;
  } finally {
    setPatchTargetAiBase(prevTarget);
  }
}
