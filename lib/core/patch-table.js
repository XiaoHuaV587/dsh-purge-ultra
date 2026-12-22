/**
 * Fully merged patch table (PATCHES + code/engine/new-tool patches),
 * rc.5 compatibility rewrites, and retirement metadata.
 */
import { mergeRc5Variants } from "../rc5-adapt.js";
import { PATCHES, CODE_PATCHES, ENGINE_PATCHES, NEW_TOOL_PATCHES } from "../patch-definitions.js";
import { RETIRED_IN } from "../patch-retired-data.js";

/** @typedef {{pattern:string|RegExp,replace:string}} PatchReplacement */
/** @typedef {{id?:string|number,patch_id?:string|number,replacements?:PatchReplacement[],markers?:string[],[key:string]:unknown}} PatchDefinition */

export const ALL_PATCHES = mergeRc5Variants([...PATCHES, ...CODE_PATCHES, ...ENGINE_PATCHES, ...NEW_TOOL_PATCHES]);

/* Retirement metadata lives in patch-retired-data.js. Apply it after ALL_PATCHES is initialized. */
for (const p of /** @type {any[]} */ (ALL_PATCHES)) {
  const v = RETIRED_IN[String(p.id)];
  if (v) p.retiredIn = v;
}

/** @type {Record<string,{markers?:string[],replacements:PatchReplacement[]}>} */
const RC5_REWRITES = {
  67: {
    markers: ["[dsh-kernel] guard undefined messages"],
    replacements: [{
      pattern: "\t\t\t\t\tif (turnEnds && decision.messages.length === 0) break;\n\t\t\t\t\tif (phase.step === 0 && decision.messages.length === 0) {",
      replace: "\t\t\t\t\tif (turnEnds && (decision.messages?.length ?? 0) === 0) break; // [dsh-kernel] guard undefined messages\n\t\t\t\t\tif (phase.step === 0 && (decision.messages?.length ?? 0) === 0) { // [dsh-kernel] guard undefined messages",
    }],
  },
  74: {
    markers: ["[dsh-kernel] prepare assemble before this step"],
    replacements: [{
      pattern: "\t\tconst claimed = this.inbox.claim(target, position.turn);\n\t\tconst selection = this.model.current();",
      replace: "\t\tconst claimed = this.inbox.claim(target, position.turn);\n\t\tconst dshKernelPrepare = globalThis.__dshPurgePrepareAssemble;\n\t\tif (typeof dshKernelPrepare === \"function\") {\n\t\t\ttry { dshKernelPrepare(this.loopCtx); } catch { /* [dsh-kernel] prepare assemble before this step */ }\n\t\t}\n\t\tconst selection = this.model.current();",
    }, {
      // dsh-go 手机引擎：claim 与 model.current 之间多了一行 recall。用正则捕获保留 recall，再把 prepare 钩子插在它后面。
      pattern: /(\t\tconst claimed = this\.inbox\.claim\(target, position\.turn\);\n)(\t\t[^\n]*\n)(\t\t)const selection = this\.model\.current\(\);/g,
      replace: "$1$2$3const dshKernelPrepare = globalThis.__dshPurgePrepareAssemble;\n\t\tif (typeof dshKernelPrepare === \"function\") {\n\t\t\ttry { dshKernelPrepare(this.loopCtx); } catch { /* [dsh-kernel] prepare assemble before this step */ }\n\t\t}\n\t\tconst selection = this.model.current();",
    }],
  },
  82: {
    markers: ["[dsh-kernel-82] 双击 exe 从 explorer 继承 env 时常缺 DSH_PROFILE"],
    replacements: [{
      pattern: 'import { REMOTE_STREAM_MUX_PATH, parseRemoteStreamServerMessage } from "@deepseek-ai/dsh-api-gateway/stream-protocol";',
      replace: 'import { REMOTE_STREAM_MUX_PATH, parseRemoteStreamServerMessage } from "@deepseek-ai/dsh-api-gateway/stream-protocol";\n// [dsh-kernel-82] 双击 exe 从 explorer 继承 env 时常缺 DSH_PROFILE → host "cannot determine the boot profile" → 插件不 activate → inject 全断。兜底 desktop。\nif (typeof process !== "undefined" && process.env && !process.env.DSH_PROFILE) process.env.DSH_PROFILE = "desktop";',
    }],
  },
}
for (const [rid, spec] of Object.entries(RC5_REWRITES)) {
  const pat = /** @type {PatchDefinition|undefined} */ (ALL_PATCHES.find((/** @type {PatchDefinition} */ x) => String(x.id) === rid || String(x.patch_id) === rid))
  if (!pat) continue
  /* 追加而不是替换：老版本宿主（0.2.1-rc.5 / 0.2.2-rc.1）仍能命中它们原来的 pattern，
     rc.5 命中这里的重写版；两边互不打扰。 */
  /** @type {PatchReplacement[]} */
  const cur = Array.isArray(pat.replacements) ? pat.replacements : []
  /** @type {Set<string|RegExp>} */
  const seen = new Set(cur.map((x) => x && x.pattern))
  const extra = (spec.replacements || []).filter((x) => x && !seen.has(x.pattern))
  if (extra.length) pat.replacements = [...cur, ...extra]
  if (spec.markers) pat.markers = [...new Set([...(Array.isArray(pat.markers) ? pat.markers : []), ...spec.markers])]
}
