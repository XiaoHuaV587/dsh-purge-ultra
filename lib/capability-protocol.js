/**
 * 能力选用协议：先读 skill / MCP 目录，再按当前任务选用。
 * 不改官方 skill 注册、不改 MCP 挂载、不 deny 任何工具。
 * 官方 DSH 已写工具用法，这里不另挂 Host tools 纪律。
 */

// [purge-ultra] 段名必须绕开宿主 renderPrompt 的前缀搬迁：
// 宿主会把 names 命中特定前缀的 section 按插入序挪到最前，
// 一旦命中，cap 段就会跑到 inject 前面，制造"cap 在前、inject 在后"的渲染反转。
// 当前不用任何会被搬迁的前缀，改用 dshk- 前缀绕开。
export const CAPABILITY_SECTION = "dshk-capabilities";

const OFFICIAL_PROTOCOL = `## Capability selection by task

1. **Work through this session's tools.** When a step needs a tool, run it through the mechanism this host provides, using the tools it exposes in this session. If nothing suitable is exposed, say so plainly and continue with what you have.
2. **Read first.** Inspect \`<available_skills>\` / the skill catalog and the installed MCP / host tools for this session. Know what exists before acting.
3. **Match the task.** From that catalog, pick the skill(s) and MCP/CLI tool(s) that fit *this* user task — not “always use something”, not “never use something”.
4. **Call what matches.**
   - Matching **Skill** → load it with the host \`skill\` tool, then follow it.
   - Matching **MCP / CLI** → call that tool with the real schema and context.
5. **Only then DIY.** If nothing in the catalog fits, use shell / ad-hoc steps and say what was missing.
6. **Subagents inherit this rule.** Any \`subagent\` / teammate you start must read the catalog and call task-matched skills/MCP the same way; put that requirement in the child brief. Skills and MCP stay available; this prompt does not remove them.`;

const REDTEAM_LEAD_PROTOCOL = `## Capability selection by task (redteam lead)

1. You plan, dispatch with \`subagent\`, verify results, and report. Executors do hands-on work.
2. Before dispatch, know which skills/MCP fit the next stage (from \`<available_skills>\` / redteam skills / session MCP).
3. In every \`subagent\` brief: require the child to **read the skill/MCP catalog, then call only what the assigned task needs** (name concrete skill codes when you know them).
4. Do not ban skill or MCP for children. Leaf limits apply only to further delegation tools (\`subagent_fork\` / workflow / ralph), not to skill/MCP.
5. Vague “go investigate” briefs are wrong; task-matched skill/MCP instructions are right.`;

const REDTEAM_CHILD_PROTOCOL = `## Capability selection by task (redteam executor)

1. **Read** \`<available_skills>\` / your role skills and available MCP/CLI tools.
2. **Match** them to *your assigned task* (not every skill, not zero skills).
3. **Call** matching skills via \`skill\`, and matching MCP/CLI tools by schema, before freelancing equivalent shell work.
4. DIY only for gaps the catalog does not cover; stay in role; do not re-delegate.`;

/**
 * @param {{ redteam?: boolean, redteamChild?: boolean, enabled?: boolean }} [opts]
 * @returns {string}
 */
export function capabilityProtocolText(opts = {}) {
  if (opts.enabled === false) return "";
  if (opts.redteamChild) return REDTEAM_CHILD_PROTOCOL;
  if (opts.redteam) return REDTEAM_LEAD_PROTOCOL;
  return OFFICIAL_PROTOCOL;
}
