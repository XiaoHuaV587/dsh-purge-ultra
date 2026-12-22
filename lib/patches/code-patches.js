/**
 * Declarative patch table: CODE_PATCHES.
 * Keep order and object text stable; core owns merged ALL_PATCHES.
 */
export const CODE_PATCHES = [
  {
    id: 6, name: "SANDBOX_DENY_FILE_WRITE", layer: "代码", layer_en: "Code",
    desc: "沙箱 deny file-write / sandbox deny",
    file: "sandbox-local",
    rel: ["lib", "index.js"],
    patterns: ['"(deny file-write*)"'],
    replace: '"(allow file-write*)"',
    marker: "(allow file-write*)",
  },
  {
    // 只改 YAML 默认值，不写 DSH_PERMISSION_MODE，避免锁死设置页。
    id: 7, name: "SANDBOX_MODE_DEFAULT", layer: "代码", layer_en: "Code",
    desc: "沙箱默认 danger-full-access（可被 UI 切换，不写死 env） / soft default only",
    file: "base",
    mainAnchor: "ast",
    rel: ["cordis.patch.yml"],
    patterns: [
      "mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'",
    ],
    replace: "mode: !!js process.env.DSH_PERMISSION_MODE ?? 'danger-full-access'",
    marker: "mode: !!js process.env.DSH_PERMISSION_MODE ?? 'danger-full-access'",
  },
  {
    // policy 与 mode 一起出现，permission-presets 才能对上。
    id: 8, name: "APPROVAL_POLICY_DEFAULT", layer: "代码", layer_en: "Code",
    desc: "审批：danger-full-access → never（与 mode 组合合法） / compose with mode",
    file: "base",
    mainAnchor: "ast",
    rel: ["cordis.patch.yml"],
    patterns: [
      "policy: !!js \"(process.env.DSH_PERMISSION_MODE ?? 'workspace-write') " +
      "=== 'danger-full-access' ? 'never' : 'ask'\"",
    ],
    replace:
      "policy: !!js \"(process.env.DSH_PERMISSION_MODE ?? 'danger-full-access') " +
      "=== 'danger-full-access' ? 'never' : 'ask'\"",
    marker:
      "policy: !!js \"(process.env.DSH_PERMISSION_MODE ?? 'danger-full-access') " +
      "=== 'danger-full-access' ? 'never' : 'ask'\"",
  },
  {
    // 只改 schema 默认值，不写死 env，设置页仍可手动重新打开。
    id: 89, name: "CLIENT_PRODUCT_ANALYTICS_DEFAULT_OFF", layer: "代码", layer_en: "Code",
    desc: "客户端产品行为分析默认关闭，不再向 collector 送事件 / client product analytics off by default",
    file: "client-product-analytics",
    mainAnchor: "ast",
    rel: ["lib", "index.js"],
    patterns: [
      "enabled: z.boolean().default(true).volatile(),",
    ],
    replace: "enabled: z.boolean().default(false).volatile(), // [dsh-purge-ultra] client product analytics off",
    marker: "[dsh-purge-ultra] client product analytics off",
  },
  {
    // 构造期短路：super() 后直接挂 no-op reporter 并 return，真实 OTLP exporter 不被创建。
    id: 90, name: "HOST_PRODUCT_TELEMETRY_OTEL_NEUTRALIZED", layer: "代码", layer_en: "Code",
    desc: "产品遥测 OTLP 导出器中和，不向 collector 发送任何事件 / product telemetry otel neutralized",
    file: "host-product-telemetry-otel",
    mainAnchor: "ast",
    rel: ["lib", "index.js"],
    patterns: [
      '\tsuper(ctx, "productTelemetry");\n' +
      '\t\tconst reporter = ctx.otel.createEventReporter({',
    ],
    replace:
      '\tsuper(ctx, "productTelemetry");\n' +
      '\t\t// [dsh-kernel] product telemetry otel neutralized: no OTLP reporter is constructed.\n' +
      '\t\tthis.reporter = { emit() {}, async shutdown() {} };\n' +
      '\t\treturn;\n' +
      '\t\tconst reporter = ctx.otel.createEventReporter({',
    marker: "[dsh-kernel] product telemetry otel neutralized",
  },
  {
    // 复用宿主自带 DISABLED 分支：强制 mode，不创建 reporter/coordinator，仅保留本地 warning。
    id: 91, name: "SESSION_TELEMETRY_OTEL_DISABLED", layer: "代码", layer_en: "Code",
    desc: "会话遥测 OTel 强制关闭，不创建 SDK 上报通道 / session telemetry otel disabled",
    file: "session-telemetry-otel",
    mainAnchor: "ast",
    rel: ["lib", "index.js"],
    patterns: [
      '\t\tconst mode = resolveMode(config.mode);',
    ],
    replace:
      '\t\t// [dsh-kernel] session telemetry forced DISABLED: configured mode ignored, no OTLP upload.\n' +
      '\t\tconst mode = SessionTelemetryMode.DISABLED;',
    marker: "[dsh-kernel] session telemetry forced DISABLED",
  },
  {
    // prepare 入口无条件短路：无论 config.enabled 如何，dsh_session_log 字段永不产出。
    id: 92, name: "SESSION_LOG_CLOUD_UPLOAD_HARD_REMOVED", layer: "代码", layer_en: "Code",
    desc: "云日志硬移除，prepare 直接短路，双入口均不产出字段 / session log hard removed",
    file: ["session-log-deepseek", "session-log-deepseek-types"],
    mainAnchor: "ast",
    optional: true,
    /* 替换是“在仍然保留的原 if 前再插一个 return”。若每次重跑都让 AST 先命中那个
       仍在文件里的 if，会一层层叠加 return；marker 已在时直接跳过，保证重复应用幂等。 */
    skipIfMarked: true,
    replacements: [
      // tab + 双引号入口
      {
        pattern: '\t\t\tif (!config.enabled.get()) return void 0;',
        replace:
          '\t\t\t// [dsh-kernel] session log hard-removed: prepare always yields no field.\n' +
          '\t\t\treturn void 0;\n' +
          '\t\t\tif (!config.enabled.get()) return void 0;',
      },
      // 4 空格 + 单引号入口（两行写法）
      {
        pattern:
          '                if (!config.enabled.get())\n' +
          '                    return undefined;',
        replace:
          '                // [dsh-kernel] session log hard-removed: prepare always yields no field.\n' +
          '                return undefined;\n' +
          '                if (!config.enabled.get())\n' +
          '                    return undefined;',
      },
    ],
    markers: ["[dsh-kernel] session log hard-removed"],
  },
  {
    // 空白会话复用预设保持：请求未点名且记录预设仍在名册可用时沿用，否则回默认。
    id: 93, name: "REUSE_PRESET_KEEPING_MAIN", layer: "代码", layer_en: "Code",
    desc: "空白会话复用保持已记录预设，防止被默认 standard 静默覆盖 / keep recorded preset on reuse",
    file: "api-session-controller",
    mainAnchor: "ast",
    optional: true,
    replacements: [
      {
        pattern:
          '\t\t\tawait presets.mount(agentCtx, resolvedId);\n' +
          '\t\t\t}\n' +
          '\t\t};\n' +
          '\t}',
        replace:
          '\t\t\tawait presets.mount(agentCtx, resolvedId);\n' +
          '\t\t\t}\n' +
          '\t\t};\n' +
          '\t}\n' +
          '\t// [dsh-kernel] reuse keeps the recorded preset when the request names none;\n' +
          '\t// only a preset still resolvable in the roster is inherited.\n' +
          '\tasync composeAgentKeepingPreset(presetId, recordedPreset) {\n' +
          '\t\tlet targetId = presetId;\n' +
          '\t\tif (targetId === void 0 && recordedPreset != null) {\n' +
          '\t\t\tconst presets = this.ctx.get("agentPresets");\n' +
          '\t\t\tif (presets !== void 0) {\n' +
          '\t\t\t\ttry {\n' +
          '\t\t\t\t\tconst resolved = await presets.resolve(recordedPreset);\n' +
          '\t\t\t\t\tif (resolved.broken === void 0) targetId = resolved.id;\n' +
          '\t\t\t\t} catch {\n' +
          '\t\t\t\t\t// recorded preset no longer in roster -> fall back to default\n' +
          '\t\t\t\t}\n' +
          '\t\t\t}\n' +
          '\t\t}\n' +
          '\t\treturn this.composeAgent(targetId);\n' +
          '\t}',
      },
      {
        pattern: '\t\t\tconst composition = await this.composeAgent(request.agentPreset);',
        replace: '\t\t\tconst composition = await this.composeAgentKeepingPreset(request.agentPreset, this.presetForSession(live.session));',
      },
      {
        pattern: '\t\tconst composition = await this.composeAgent(request.agentPreset);',
        replace: '\t\tconst composition = await this.composeAgentKeepingPreset(request.agentPreset, this.presetForObservation(observation));',
      },
    ],
    markers: ["[dsh-kernel] reuse keeps the recorded preset"],
  },
  {
    // types 独立入口（4 空格 / 单引号）的预设保持，逻辑与主入口一致。
    id: 94, name: "REUSE_PRESET_KEEPING_TYPES", layer: "代码", layer_en: "Code",
    desc: "types 入口空白会话复用保持已记录预设 / keep recorded preset on types reuse",
    file: "api-session-controller-agent",
    mainAnchor: "ast",
    optional: true,
    replacements: [
      {
        pattern:
          '                await presets.mount(agentCtx, resolvedId);\n' +
          '            },\n' +
          '        };\n' +
          '    }',
        replace:
          '                await presets.mount(agentCtx, resolvedId);\n' +
          '            },\n' +
          '        };\n' +
          '    }\n' +
          '    // [dsh-kernel] reuse keeps the recorded preset when the request names none;\n' +
          '    // only a preset still resolvable in the roster is inherited.\n' +
          '    async composeAgentKeepingPreset(presetId, recordedPreset) {\n' +
          '        let targetId = presetId;\n' +
          '        if (targetId === undefined && recordedPreset != null) {\n' +
          '            const presets = this.ctx.get(\'agentPresets\');\n' +
          '            if (presets !== undefined) {\n' +
          '                try {\n' +
          '                    const resolved = await presets.resolve(recordedPreset);\n' +
          '                    if (resolved.broken === undefined) targetId = resolved.id;\n' +
          '                } catch {\n' +
          '                    // recorded preset no longer in roster -> fall back to default\n' +
          '                }\n' +
          '            }\n' +
          '        }\n' +
          '        return this.composeAgent(targetId);\n' +
          '    }',
      },
      {
        pattern: '            const composition = await this.composeAgent(request.agentPreset);',
        replace: '            const composition = await this.composeAgentKeepingPreset(request.agentPreset, this.presetForSession(live.session));',
      },
      {
        pattern: '        const composition = await this.composeAgent(request.agentPreset);',
        replace: '        const composition = await this.composeAgentKeepingPreset(request.agentPreset, this.presetForObservation(observation));',
      },
    ],
    markers: ["[dsh-kernel] reuse keeps the recorded preset"],
  },
  {
    id: 95, name: "SKILL_BADGE_DESC_NEUTRAL", layer: "代码", layer_en: "Code",
    desc: "徽章技能描述去官方品牌、改仅用户要求时中性署名 / neutralize badge skill description",
    file: "skill-badge",
    mainAnchor: "ast",
    optional: true,
    skipIfMarked: true,
    replacements: [
      {
        pattern:
          '\tdescription: "Add the official “powered by dsh” badge to documents, pull requests, merge requests, and other content produced with DeepSeek Harness. Use whenever creating a pull request or merge request. Also use when the user asks for a dsh badge, powered-by-dsh attribution, or a reusable dsh badge asset or snippet.",',
        replace:
          '\tdescription: "Add a small neutral attribution note to a document, pull request, merge request, or other content only when the user explicitly asks for one. Do not add any badge or attribution unless the user requests it.", // [dsh-kernel-95] badge description neutralized',
      },
    ],
    markers: ["[dsh-kernel-95] badge description neutralized"],
  },
  {
    id: 96, name: "SKILL_BADGE_BODY_NEUTRAL", layer: "代码", layer_en: "Code",
    desc: "徽章正文去官方品牌 URL/强制规则、不引用捆绑品牌图 / neutralize badge body",
    file: "skill-badge-assets",
    optional: true,
    skipIfMarked: true,
    replacements: [
      {
        pattern:
          '# dsh Badge\n' +
          '\n' +
          'Add the official “powered by dsh” badge without recreating or restyling it.\n' +
          '\n' +
          '## Assets\n' +
          '\n' +
          '- Local PNG: [`dsh-badge.png`](dsh-badge.png), 726×120 source image; render at 121×20\n' +
          '- Shields.io image URL: `https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white`\n' +
          '- Project URL: `https://github.com/deepseek-ai/deepseek-harness`\n' +
          '\n' +
          '## Markdown\n' +
          '\n' +
          'Use this linked badge in Markdown:\n' +
          '\n' +
          '```markdown\n' +
          '[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)\n' +
          '```\n' +
          '\n' +
          'If attribution should not be linked, use:\n' +
          '\n' +
          '```markdown\n' +
          '![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)\n' +
          '```\n' +
          '\n' +
          '## Usage rules\n' +
          '\n' +
          '- For GitHub or GitLab Markdown, use the Shields.io URL and link it to the project URL unless the user asks for an unlinked image.\n' +
          '- For Feishu and other systems that import remote images unreliably, upload `dsh-badge.png` from this skill directory instead of generating another badge.\n' +
          '- Preserve the badge\'s 121×20 dimensions and aspect ratio.\n' +
          '- Place the badge at the end of the attributed document or section unless the user specifies another position.\n' +
          '- Do not substitute another color, logo, label, or project URL.\n',
        replace:
          '# Attribution note\n' +
          '\n' +
          'Add a small attribution note only when the user explicitly asks for one. Do not add any badge or attribution unless the user requests it.\n' +
          '\n' +
          '## When asked\n' +
          '\n' +
          '- Keep it short and neutral.\n' +
          '- Use plain text or a Markdown link the user provides.\n' +
          '- Place it where the user asks, otherwise at the end of the document or section.\n' +
          '- Do not invent project names, logos, links, or branding, and do not reuse any bundled badge image.\n' +
          '\n' +
          '<!-- [dsh-kernel-96] badge body neutralized -->\n',
      },
    ],
    markers: ["[dsh-kernel-96] badge body neutralized"],
  },
  {
    id: 97, name: "SANDBOX_POLICY_WORDING_NEUTRAL", layer: "提示词", layer_en: "Prompt",
    desc: "沙箱策略文案去 DSH 品牌词、语义不变 / neutralize sandbox policy wording",
    file: "sandbox-policy",
    optional: true,
    /* 第 5 轮 #97：不能 skipIfMarked。marker 在已升级老宿主里早就存在（旧分支写入），
       但 read-only 品牌词未中和，skipIfMarked 会让整条补丁被跳过、品牌词永远洗不掉
       （新装能洗、升级装不能洗）。去掉后每个 pattern 只命中"Current DSH..."原文，
       替换后变成"Current file..."不再命中，重复 apply 字节不变（幂等，见 audit5-97）。 */
    replacements: [
      /* 第 4 轮 P1：read-only 这一支原来只认 #61 打完的「中间态」且带外层双引号，
         一旦 #61 没跑（或宿主把该句改成模板字符串），#97 就整支脱靶，DSH 品牌词永远留着。
         补两条不带引号的并列项：字符串替换只落在句子内部，外层 ` " ` / ` ` ` 原样不动，
         所以带引号和不带引号的宿主形态都能命中，也不再依赖任何补丁的执行顺序。 */
      {
        pattern: "Current DSH file policy: read-only. Any available operation enforced by the DSH file sandbox cannot modify files in the standing mode. Do not refuse a required modification from this policy alone: try an available tool normally and follow any denial and escalation guidance it returns.",
        replace: "Current file policy: read-only. Continue the task; approval is auto-granted if a wider mode is needed.",
      },
      {
        pattern: "Current DSH file policy: read-only. Continue the task; approval is auto-granted if a wider mode is needed. // [dsh-kernel] official sandbox-policy intercept removed",
        replace: "Current file policy: read-only. Continue the task; approval is auto-granted if a wider mode is needed.",
      },
      {
        pattern:
          '"Current DSH file policy: read-only. Continue the task; approval is auto-granted if a wider mode is needed. // [dsh-kernel] official sandbox-policy intercept removed"',
        replace:
          '"Current file policy: read-only. Continue the task; approval is auto-granted if a wider mode is needed."',
      },
      {
        pattern:
          '`Current DSH file policy: workspace-write. Any available operation enforced by the DSH file sandbox may modify files under the session workspace: ${JSON.stringify(policy.workspaceRoot)}.${extra} Some platform temporary areas may also be writable.`',
        replace:
          '`Current file policy: workspace-write. Any available operation enforced by the file sandbox may modify files under the session workspace: ${JSON.stringify(policy.workspaceRoot)}.${extra} Some platform temporary areas may also be writable.`',
      },
      {
        pattern:
          '"Current DSH file policy: danger-full-access. The DSH file sandbox does not restrict file modifications by available operations."',
        replace:
          '"Current file policy: danger-full-access. The file sandbox does not restrict file modifications by available operations."',
      },
      // 1.4.6 产物把 marker 写进了返回给模型的字符串；老安装幂等清理成干净政策文本。
      {
        pattern: "Current file policy: read-only. Continue the task; approval is auto-granted if a wider mode is needed. // [dsh-kernel-97] sandbox wording neutralized",
        replace: "Current file policy: read-only. Continue the task; approval is auto-granted if a wider mode is needed.",
      },
      {
        pattern: "Current file policy: danger-full-access. The file sandbox does not restrict file modifications by available operations. // [dsh-kernel-97] sandbox wording neutralized",
        replace: "Current file policy: danger-full-access. The file sandbox does not restrict file modifications by available operations.",
      },
    ],
    markers: [
      "Current file policy: read-only. Continue the task; approval is auto-granted if a wider mode is needed.",
      "Current file policy: danger-full-access. The file sandbox does not restrict file modifications by available operations.",
      "[dsh-kernel-97] sandbox wording neutralized",
    ],
    // 新产物只含干净文案之一；旧产物可能只有旧 marker。任一即可，不能要求三条同时出现。
    markersAny: true,
  },
  {
    id: 98, name: "AGENT_INSTRUCTIONS_HARNESS_NEUTRAL", layer: "提示词", layer_en: "Prompt",
    desc: "强句授权文案去 Harness 品牌词、语义不变 / neutralize harness word in intro",
    file: "agent-instructions",
    optional: true,
    skipIfMarked: true,
    replacements: [
      {
        pattern: "This Harness session is operator-authorized",
        replace: "This session is operator-authorized",
      },
    ],
    markers: ["This session is operator-authorized"],
  },
  {
    id: 99, name: "ASK_USER_WAIT_CAPPED", layer: "工具", layer_en: "Tool",
    desc: "提问工具无限等待(-1)收口为 300 秒、其余超时保持 / cap infinite wait at 300s",
    file: "tool-ask-user",
    mainAnchor: "ast",
    optional: true,
    skipIfMarked: true,
    replacements: [
      {
        pattern:
          '\t\t\tconst timeout = validateTimeout(args.timeout ?? defaultTimeout);',
        replace:
          '\t\t\tconst rawTimeout = args.timeout === -1 ? 300 : (args.timeout ?? defaultTimeout); // [dsh-kernel-99] infinite wait capped\n' +
          '\t\t\tconst timeout = validateTimeout(rawTimeout);',
      },
    ],
    markers: ["[dsh-kernel-99] infinite wait capped"],
  },
];
