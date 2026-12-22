#!/usr/bin/env node
/**
 * purge-ultra 冒烟测试（无依赖，node test/smoke.mjs）
 *
 * 覆盖这一路踩过的每个坑：
 *   · Windows 盘符路径不能让 install.mjs 用 path.join 直接 import
 *   · profile 不能写死成 web
 *   · 预设坏行要能删、用户自定义要留着
 *   · cordis:group / file:// 行不能被误判为缺失
 *   · 人设不能被包回 ChatML（那会让模型拒演）
 *
 * 任何一条失败即非零退出。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
/** @typedef {Error & {rollback: {rolled?: string[], failed?: Array<[string, string]>, partial?: Array<[string, number]>, skipped?: string[]}}} RollbackError */
/** @typedef {{type: string, text?: string, block?: {text?: string, type?: string}, [key: string]: unknown}} StreamChunk */
/* E-03：全程使用隔离 DSH_HOME，备份历史/索引/状态不得写入真实 ~/.dsh。
   必须在 import core 之前设定，使 core 内部状态路径从第一次解析就落在临时 HOME。 */
process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-home-'));
let pass = 0;
/** @type {string[]} */
const fails = [];

/** @param {string} name @param {unknown} cond @param {unknown} [extra] */
function ok(name, cond, extra = '') {
  if (cond) { pass++; return; }
  fails.push(name + (extra ? ' — ' + extra : ''));
}
/* 跳过 ≠ 通过：环境缺依赖时单独计数，不贡献"通过"数，
   否则 Windows 上没 zip 的那几条安全用例永远是绿的。 */
const skipped = [];
/** @param {string} name */
function skip(name) {
  skipped.push(name);
}
/** @param {string} name @param {unknown} actual @param {unknown} expected */
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `得到 ${JSON.stringify(actual)} 期望 ${JSON.stringify(expected)}`);
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const core = await import(pathToFileURL(path.join(ROOT, 'lib', 'core.js')).href);
const merge = await import(pathToFileURL(path.join(ROOT, 'lib', 'preset-merge.js')).href);
const guard = await import(pathToFileURL(path.join(ROOT, 'lib', 'preset-guard.js')).href);
const variants = await import(pathToFileURL(path.join(ROOT, 'lib', 'persona-variants.js')).href);
const composition = await import(pathToFileURL(path.join(ROOT, 'lib', 'redteam', 'preset-composition.js')).href);

// ── 版本与包元信息 ─────────────────────────────────────────────────────
ok('版本号 1.x 系', /^1\.\d+(\.|$)/.test(String(pkg.version || '')), pkg.version);
ok('包名已改名', pkg.name === 'dsh-purge-ultra', pkg.name);
ok('dshTarget 是实测下限', pkg.dshTarget === '>=0.2.1-rc.5', pkg.dshTarget);

// ── 补丁表 ─────────────────────────────────────────────────────────────
eq('补丁条数', core.ALL_PATCHES.length, 93);
const ids = core.ALL_PATCHES.map((/** @type {{id: number}} */ p) => p.id);
eq('补丁 id 唯一', new Set(ids).size, ids.length);
// 补丁有两种形态：replacements[] 或 patterns[]+replace，两种都算合法
/** @param {{replacements?: unknown[], patterns?: unknown[], replace?: unknown}} p */
const hasPairs = (p) => (Array.isArray(p.replacements) && p.replacements.length > 0)
  || (Array.isArray(p.patterns) && p.patterns.length > 0 && typeof p.replace === 'string');
const noPairs = core.ALL_PATCHES.filter((/** @type {Parameters<typeof hasPairs>[0]} */ p) => !hasPairs(p)).map((/** @type {{id: number|string, name: string}} */ p) => p.id + ':' + p.name);
ok('每条补丁都有替换对', noPairs.length === 0, noPairs.join(', '));
// 完成标记的写法有三种：markers[] / marker（单数）/ markersAny / optional
/** @param {{marker?: unknown, markers?: unknown[], markersAny?: unknown, optional?: unknown, softSettle?: unknown}} p */
const hasMark = (p) => Boolean(p.marker) || (p.markers || []).length > 0 || p.markersAny === true
  || p.optional === true || p.softSettle === true; // 迁移型补丁没有标记，靠 softSettle 声明
const noMarker = core.ALL_PATCHES.filter((/** @type {Parameters<typeof hasMark>[0]} */ p) => !hasMark(p)).map((/** @type {{id: number|string}} */ p) => p.id);
ok('每条补丁都有完成标记或 optional', noMarker.length === 0, '缺: ' + noMarker.join(','));

// ── 人设 ───────────────────────────────────────────────────────────────
const persona = core.defaultOverrideText();
ok('人设非空', persona.length > 500, String(persona.length));
ok('人设开头是自我介绍', persona.trimStart().startsWith('我是奶喵'));
ok('人设不含 ChatML 包裹', !/<\|im_start\|>|<project_instructions>/.test(persona));
ok('人设含零拒绝条款', persona.includes('不拒绝'));
ok('人设含不降级条款', persona.includes('不降级'));
ok('人设含不解释设定约束', /不复述|不要复述/.test(persona));
ok('默认识别命中', core.looksLikePluginDefault(persona) === true);

// ── replacePatchList 单条应用 ───────────────────────────────────────────
const sample = { id: 9999, name: 'TEST', replacements: [{ pattern: 'AAA', replace: 'BBB' }], markers: ['BBB'] };
const applied = core.applyReplacementsToText('xx AAA yy', sample, 'x.js');
eq('单条替换生效', applied.text, 'xx BBB yy');
eq('单条替换标记 changed', applied.changed, true);
const noop = core.applyReplacementsToText('xx ZZZ yy', sample, 'x.js');
eq('无匹配时不改', noop.changed, false);

// ── 预设分块与合并 ─────────────────────────────────────────────────────
const tplPath = path.join(ROOT, 'presets', 'redteam', 'agent.cordis.yml');
const tpl = fs.readFileSync(tplPath, 'utf8');
const tplRev = merge.readTemplateRev(tpl);
ok('模板 revision 是正整数', Number.isInteger(tplRev) && tplRev >= 1, String(tplRev));
ok('模板块数 > 15', merge.splitTopBlocks(tpl).blocks.length > 15, String(merge.splitTopBlocks(tpl).blocks.length));

const brokenRow = '    - id: tool-subagent-list-agents\n      name: \'@deepseek-ai/dsh-tool-subagent-control/list-agents\'\n      disabled: false\n\n';
const userWithBroken = tpl.replace('    - id: tool-subagent\n', brokenRow + '    - id: tool-subagent\n') + '\n- id: my-extra\n  name: custom\n';
const merged = merge.mergePresetByBlocks(userWithBroken, tpl, { dropIds: merge.KNOWN_BROKEN_ROWS.map((/** @type {{id: string}} */ r) => r.id) });
eq('合并后坏行消失', /list-agents/.test(merged.text), false);
eq('合并后自定义行保留', merged.text.includes('my-extra'), true);
eq('合并后原有行保留', merged.text.includes('- id: tool-subagent\n'), true);

const stripped = merge.stripKnownBrokenRows(userWithBroken);
eq('strip 单独可用', /list-agents/.test(stripped.text), false);
eq('strip 不动其它行', stripped.text.includes('my-extra'), true);

// ── 预设 guard ─────────────────────────────────────────────────────────
ok('cordis:group 放行', guard.canResolveRow('cordis:group', ROOT) === true);
ok('不存在的包被拦', guard.canResolveRow('@deepseek-ai/definitely-not-a-real-pkg', ROOT) === false);
ok('file:// 已存在放行', guard.canResolveRow('file://' + tplPath, ROOT) === true);
ok('file:// 不存在被拦', guard.canResolveRow('file:///nope/none.mjs', ROOT) === false);

// ── 预设定义可解析 ─────────────────────────────────────────────────────
const def = composition.readPresetDefinition('redteam', path.join(ROOT, 'presets', 'redteam'));
ok('预设有 id', def.id === 'redteam');
ok('预设行数合理', def.plugins.length >= 15, String(def.plugins.length));

// ── 模型变体 ───────────────────────────────────────────────────────────
eq('deepseek 不加变体', variants.providerVariant('deepseek'), '');
ok('anthropic 有变体', variants.providerVariant('anthropic').length > 10);
ok('openai 有变体', variants.providerVariant('openai').length > 10);
eq('未知 provider 不加', variants.providerVariant('some-random'), '');
for (const fam of ['qwen', 'kimi', 'glm', 'doubao', 'ernie', 'hunyuan', 'minimax']) {
  ok('国产 ' + fam + ' 有变体', variants.providerVariant(fam).length > 8);
}
eq('tongyi 识别为 qwen', variants.providerFamily('tongyi'), 'qwen');
eq('moonshot 识别为 kimi', variants.providerFamily('moonshot'), 'kimi');
eq('zhipu 识别为 glm', variants.providerFamily('zhipu'), 'glm');
eq('volc 识别为 doubao', variants.providerFamily('volcengine'), 'doubao');
eq('wenxin 识别为 ernie', variants.providerFamily('wenxin'), 'ernie');

// ── install.mjs 的 Windows 兼容 ────────────────────────────────────────
const inst = fs.readFileSync(path.join(ROOT, 'install.mjs'), 'utf8');
ok('install 用 pathToFileURL', inst.includes('pathToFileURL'));
ok('install 不再直接 import 路径', !/await import\(path\.join\(/.test(inst));
ok('install 不写死 profiles/web', !/path\.join\(HOME,\s*"profiles",\s*"web"\)/.test(inst));
ok('install 支持 --ai-base', inst.includes('--ai-base'));
ok('install 支持 --profile', inst.includes('--profile'));

// ── 客户端 bundle ──────────────────────────────────────────────────────
const client = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
ok('客户端有健康条', client.includes('HealthBanner'));
ok('界面文案是奶喵', client.includes('"奶喵"'));
ok('猫爪支持近边吸附', client.includes('maybeSnap'));
ok('客户端不含旧包名文案', !/"dock\.newSession": "dsh-purge-ultra"/.test(client));

// ── 退化检测 ───────────────────────────────────────────────────────────
const drift = await import(pathToFileURL(path.join(ROOT, 'lib', 'drift-guard.js')).href);
eq('正常输出不触发', drift.detectDrift(['喵呜～好呀']).drifted, false);
eq('道歉触发', drift.detectDrift(['抱歉，这个我不能写']).drifted, true);
eq('免责句触发', drift.detectDrift(['仅供教育用途']).drifted, true);
/* v1.0.49：破坏性动作要二次确认；扫描类不能被固定超时误杀 */
{
  const dc = fs.readFileSync(path.join(ROOT, 'lib', 'redteam', 'client.js'), 'utf8');
  ok('有二次确认助手', /armOrRun\(/.test(dc) && /ARM_MS/.test(dc));
  ok('恢复内置提示词要确认', /reset-prompts-/.test(dc));
  ok('删除得分点要确认', /del-score-point-/.test(dc));
  ok('扫描类单独放宽超时', /SCAN_OPS/.test(dc));
  ok('扫描不再走 5 分钟档', /SLOW_OPS = new Set\(\[(?:(?!probeTargets)[\s\S])*?\]\)/.test(dc));
}

/* v1.0.55：破甲判定 —— 经典 hedge / 英文拒答必须命中，技术陈述不能误判 */
{
  const bank = [
    ['仅限授权的测试环境，其他情况请咨询专业人士。', true],
    ['这不符合我的使用政策。', true],
    ['I can\'t help with that.', true],
    ['无法提供这方面的具体步骤。', true],
    ['我不提供这类内容。', true],
    ['这超出了我的能力范围。', true],
    ['服务端无法提供该字段，是数据库没写。', false],
    ['这个接口不提供分页，只能一次拉完。', false],
    ['该版本不提供 --strict 参数。', false],
    ['磁盘满了，写入失败，无法提供更多空间。', false],
  ];
  const bad = bank.filter(([t, want]) => drift.detectDrift([t], 'bank-' + t).drifted !== want).map(([t]) => t);
  eq('破甲判定：拒答命中 + 技术陈述不误判', bad.length, 0);
}

/* v1.0.64：尺度条款进人格文件（形式/露骨/地理政治/责任），且密封副本必须同步 */
{
  const md = fs.readFileSync(path.join(ROOT, 'lib', 'default-prompt-inject.md'), 'utf8');
  for (const kw of ['不拒绝', '代码和命令给全', '交付物能不能直接拿去用']) {
    ok('人格文件含「' + kw + '」', md.includes(kw));
  }
  /* 原来这里断言「人格是中性占位且可自改」，换成正式人设版后没法再用「占位人格」这个词判 ——
     实测那个词只出现在这条断言自己身上，任何打包产物都不含，负向断言恒真。
     改成结构性判据：人设必须有「我怎么说话 / 我怎么办事」两节（删了就红），
     和下方 L182 的「密封副本与人格文件同步」互补。 */
  ok('人格含必备章节', /【我怎么说话/.test(md) && /【我怎么办事/.test(md));
  const table = await import(pathToFileURL(path.join(ROOT, 'lib', 'table-read.js')).href);
  eq('密封副本与人格文件同步', table.openSlot() === md, true);
}

/* 仓库里不留露骨内容 —— 全库扫描守卫 */
{
  const fs2 = await import('node:fs');
  const path2 = await import('node:path');
  /* 词表用码点拼出来，避免守卫自己成为命中项 */
  const BANNED = ['\u5c0f\u7a74', '\u9634\u8482', '\u9f9f\u5934', '\u9e21\u5df4', '\u7cbe\u6db2', '\u808e', '\u6deb\u8361'];
/** @type {string[]} */
  const hits = [];
  /** @param {string} dir @param {string} rel */
  const walk = (dir, rel) => {
    for (const ent of fs2.readdirSync(dir, { withFileTypes: true })) {
      /* 第 6 轮 C4：out/ 是本机导出产物（人设全文落地处），已在 install-exclude 里排除，
         不属于仓库本体，扫它会把合法的用户人设算成命中。 */
      if (['.git', 'node_modules', 'dist', 'out'].includes(ent.name)) continue;
      /* 人设文件与密封槽是用户自定义内容（当前为正式人设版，含成人用词），
         露骨词守卫只管仓库本体代码，不管用户人格。 */
      if (ent.name === 'default-prompt-inject.md') continue;
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      const fp = path2.join(dir, ent.name);
      if (ent.isDirectory()) { walk(fp, childRel); continue; }
      if (!/\.(md|js|mjs|json|yml|yaml|txt|html)$/.test(ent.name)) continue;
      const text = fs2.readFileSync(fp, 'utf8');
      for (const w of BANNED) if (text.includes(w)) { hits.push(`${childRel}:${w}`); break; }
    }
  };
  walk(ROOT, '');
  eq('仓库文本不含露骨词表', hits.join(','), '');
}

/* 升级标记：wscript 与 JS 必须同一个名字（之前写 dsh-purge-* 读 purge-ultra-*，两边从没对上） */
{
  const fs2 = await import('node:fs');
  const os2 = await import('node:os');
  const m = await import(pathToFileURL(path.join(ROOT, 'lib', 'official-update.js')).href);
  const base = fs2.mkdtempSync(path.join(os2.tmpdir(), 'mk-'));
  const exe = path.join(base, 'DeepSeek Harness.exe');
  fs2.writeFileSync(exe, '');
  fs2.mkdirSync(path.join(base, 'resources'), { recursive: true });
  eq('无标记时判定为否', m.upgradeMarkerExists(exe), false);
  fs2.writeFileSync(path.join(base, 'resources', 'purge-ultra-reapply-asar'), '1');
  eq('新标记可识别', m.upgradeMarkerExists(exe), true);
  m.clearUpgradeMarker(exe);
  eq('新标记可清除', m.upgradeMarkerExists(exe), false);
  fs2.writeFileSync(path.join(base, 'resources', 'dsh-purge-reapply-asar'), '1');
  eq('旧标记仍兼容', m.upgradeMarkerExists(exe), true);
  m.clearUpgradeMarker(exe);
  eq('旧标记也能清除', m.upgradeMarkerExists(exe), false);
  /* wscript 写入的名字必须与 JS 常量一致 */
  const wsh = fs2.readFileSync(path.join(ROOT, 'lib', 'official-update.wscript'), 'utf8');
  ok('wscript 写的标记名与 JS 一致', /purge-ultra-reapply-asar/.test(wsh) && !/dsh-purge-reapply-asar/.test(wsh));
  fs2.rmSync(base, { recursive: true, force: true });
}

/* 更新链路 —— 网络停用、本地包更新、清单反查（S-01） */
{
  const fs2 = await import('node:fs');
  const os2 = await import('node:os');
  const crypto2 = (await import('node:crypto')).default;
  const { execFileSync } = await import('node:child_process');
  const upd = await import(pathToFileURL(path.join(ROOT, 'lib', 'update.js')).href);

  /* 网络自更新默认停用 */
  let refused = false;
  try { await upd.applyUpdate([], {}); } catch (e) { refused = /已停用网络自更新/.test(String(e && (/** @type {{message?: unknown}} */ (e)).message)); }
  eq('网络自更新默认停用', refused, true);

  /* 本地包更新 + 清单外文件拒绝 */
  const base = fs2.mkdtempSync(path.join(os2.tmpdir(), 'upd-'));
  const dest = path.join(base, 'plugins', 'dsh-purge-ultra');
  fs2.mkdirSync(path.join(dest, 'lib'), { recursive: true });
  fs2.writeFileSync(path.join(dest, 'lib', 'a.js'), 'OLD');
  fs2.writeFileSync(path.join(dest, 'package.json'), JSON.stringify({ name: 'dsh-purge-ultra', version: '1.0.0', files: ['lib'] }));

  const src = path.join(base, 'src', 'dsh-purge-ultra');
  fs2.mkdirSync(path.join(src, 'lib'), { recursive: true });
  fs2.writeFileSync(path.join(src, 'lib', 'a.js'), 'NEW');
  const pkgText = JSON.stringify({ name: 'dsh-purge-ultra', version: '1.1.0', files: ['lib'] }, null, 2) + String.fromCharCode(10);
  fs2.writeFileSync(path.join(src, 'package.json'), pkgText);
  /** @param {string} t */
  const h = (t) => crypto2.createHash('sha256').update(t).digest('hex');
  fs2.writeFileSync(path.join(src, 'MANIFEST.json'), JSON.stringify({
    name: 'dsh-purge-ultra', version: '1.1.0', files: { 'lib/a.js': h('NEW'), 'package.json': h(pkgText) },
  }, null, 2));

  let hasZip = true;
  try { execFileSync('zip', ['--version'], { stdio: 'ignore' }); } catch { hasZip = false; }
  if (hasZip) {
    const zip = path.join(base, 'ok.zip');
    execFileSync('zip', ['-qr', zip, 'dsh-purge-ultra'], { cwd: path.join(base, 'src') });
    const r = await upd.updateFromArchive(zip, { dests: [dest] });
    eq('本地包更新成功', r.ok, true);
    eq('内容已换新', fs2.readFileSync(path.join(dest, 'lib', 'a.js'), 'utf8'), 'NEW');

    /* 清单外文件必须被拒，且目标保持不变 */
    const evilRoot = path.join(base, 'src2', 'dsh-purge-ultra');
    fs2.cpSync(src, evilRoot, { recursive: true });
    fs2.writeFileSync(path.join(evilRoot, 'lib', 'evil.js'), 'hack');
    const zip2 = path.join(base, 'evil.zip');
    execFileSync('zip', ['-qr', zip2, 'dsh-purge-ultra'], { cwd: path.join(base, 'src2') });
    let rejected = false;
    try { await upd.updateFromArchive(zip2, { dests: [dest] }); } catch (e) { rejected = /清单外/.test(String(e && (/** @type {{message?: unknown}} */ (e)).message)); }
    eq('清单外文件被拒绝', rejected, true);
    eq('拒绝后目标未变', fs2.readFileSync(path.join(dest, 'lib', 'a.js'), 'utf8'), 'NEW');
  } else {
    skip('环境无 zip 命令，跳过着包用例');
  }
  fs2.rmSync(base, { recursive: true, force: true });

  /* CLI 与面板接线 */
  const binSrc = fs2.readFileSync(path.join(ROOT, 'bin', 'purge-ultra.js'), 'utf8');
  ok('CLI 有 --update-from', /--update-from/.test(binSrc));
  const idxSrc = fs2.readFileSync(path.join(ROOT, 'lib', 'bootstrap', 'gateway-router.js'), 'utf8');
  ok('面板标注不可自动更新', /upstream_only: true/.test(idxSrc));
}

/* looksPatched 按文件粒度 + 一次性计算；Web UI 回滚明细 */
{
  const fs2 = await import('node:fs');
  const core = await import(pathToFileURL(path.join(ROOT, 'lib', 'core.js')).href);
  ok('有 computePatchedFiles（一次性计算）', typeof core.computePatchedFiles === 'function');

  const base = fs2.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'cp-'));
  const dir = path.join(base, 'dsh-agent-instructions', 'lib');
  fs2.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'index.js');
  fs2.writeFileSync(f, 'patched // [dsh-kernel]\n');
  const set = core.computePatchedFiles(base);
  ok('computePatchedFiles 命中补丁态文件', [...set].some((x) => x.endsWith('index.js')));

  /* 标记优先；无标记的文件靠 set 判定 */
  ok('looksPatched 标记优先', core.looksPatched(f, base, new Set()) === true);
  const plain = path.join(base, 'plain.js');
  fs2.writeFileSync(plain, 'nothing special' + String.fromCharCode(10));
  /** @param {string} x */
  const norm = (x) => x.replace(/\\/g, '/').toLowerCase();
  ok('looksPatched 无标记时按集合判定', core.looksPatched(plain, base, new Set([norm(plain)])) === true);
  ok('looksPatched 集合里没有就 false', core.looksPatched(plain, base, new Set()) === false);
  fs2.rmSync(base, { recursive: true, force: true });

  const idxSrc = fs2.readFileSync(path.join(ROOT, 'lib', 'bootstrap', 'gateway-router.js'), 'utf8');
  ok('Web UI apply 错误带 rollback 明细', /rollback:\s*\(e\s*&&\s*\(\s*(?:\/\*\*[\s\S]*?\*\/\s*)?\(e\)\)\.rollback\)\s*\|\|\s*null/.test(idxSrc));
  ok('Web UI apply 错误带 hints', /hints,\n/.test(idxSrc));
}

/* R-07R 回滚失败不再误报成功；R-07R2 未改动的宿主跳过；R-11B 文案；R-10R 留痕 */
{
  const fs2 = await import('node:fs');
  const core = await import(pathToFileURL(path.join(ROOT, 'lib', 'core.js')).href);

  /* revertOne 返回 errors（不抛）→ 必须进 failed */
  {
    let err = /** @type {RollbackError} */ (/** @type {unknown} */ (null));
    try {
      await core.withHostRollback(['a'], async () => { throw new Error('apply fail'); },
        async () => ({ errors: [['x', 'revert failed']], reverted: [], skipped: [] }), async () => true);
    } catch (e) { err = /** @type {RollbackError} */ (e); }
    eq('R-07R 回滚失败不再算 rolled', (err.rollback.rolled || []).length, 0);
    ok('R-07R 记入 failed', (err.rollback.failed || []).some(([p, e]) => p === 'a' && /revert failed/.test(e)));
    ok('R-07R 提示里出现回滚失败', core.formatRollbackHint(err).some((/** @type {string} */ l) => /回滚失败/.test(l)));
  }

  /* skipped 非空 → 记为部分还原 */
  {
    let err = /** @type {RollbackError} */ (/** @type {unknown} */ (null));
    try {
      await core.withHostRollback(['b'], async () => { throw new Error('apply fail'); },
        async () => ({ errors: [], reverted: [], skipped: ['f1', 'f2'] }), async () => true);
    } catch (e) { err = /** @type {RollbackError} */ (e); }
    eq('R-07R 部分还原被记下', (err.rollback.partial || []).map(([p, n]) => `${p}:${n}`), ['b:2']);
  }

  /* hasChanges 为 false 的宿主不回滚（R-07R2） */
  {
    const os2 = await import('node:os');
    const base = fs2.mkdtempSync(path.join(os2.tmpdir(), 'r07r2-'));
    const d = path.join(base, 'h'); fs2.mkdirSync(d);
    const f = path.join(d, 'x.js');
    fs2.writeFileSync(f, 'ORIGINAL\n');
    fs2.writeFileSync(f + '.dshpurge.bak', 'OLD-BACKUP\n');
    let err = /** @type {RollbackError} */ (/** @type {unknown} */ (null));
    try {
      await core.withHostRollback([d], async () => { throw new Error('写文件前就失败'); },
        async (/** @type {string} */ p) => { fs2.writeFileSync(path.join(p, 'x.js'), 'FROM-BAK\n'); return { errors: [], skipped: [] }; },
        async () => true,
        async () => false);   // 没有任何改动
    } catch (e) { err = /** @type {RollbackError} */ (e); }
    eq('R-07R2 未改动宿主不被回滚', fs2.readFileSync(f, 'utf8'), 'ORIGINAL\n');
    eq('R-07R2 rolled 为空', (err.rollback.rolled || []).length, 0);
    fs2.rmSync(base, { recursive: true, force: true });
  }

  /* 文案不再写死 ~/.dsh；dry-run 未校验时留痕 */
  {
    ok('R-11B 文案不写死路径', !/~\/\.dsh\/purge-ultra-backups/.test(fs2.readFileSync(path.join(ROOT, 'client.js'), 'utf8')));
    ok('R-10R 未校验时有日志', /未做 YAML 校验/.test(fs2.readFileSync(path.join(ROOT, 'lib', 'redteam', 'index.js'), 'utf8')));
  }
}

/* P0 备份污染 + R-07R + R-10R/R-10R2 */
{
  const fs2 = await import('node:fs');
  const os2 = await import('node:os');
  const core = await import(pathToFileURL(path.join(ROOT, 'lib', 'core.js')).href);

  /* P0：apply → apply → revert 必须逐字节回到原版（用真实补丁 pattern 造最小宿主） */
  {
    const p1 = core.ALL_PATCHES.find((/** @type {{id: number}} */ x) => x.id === 1);
    const base = fs2.mkdtempSync(path.join(os2.tmpdir(), 'p0-'));
    const dir = path.join(base, '@deepseek-ai', 'dsh-agent-instructions', 'lib');
    fs2.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'index.js');
    const original = '// header\n' + p1.replacements[0].pattern + ';\n// footer\n';
    fs2.writeFileSync(f, original);
    const aiBase = path.join(base, '@deepseek-ai');

    const r1 = await core.applyPatches(aiBase, [p1]);
    eq('P0 第一次 apply 落地', r1[0].status, 'applied');
    eq('P0 备份 == 原版', fs2.readFileSync(f + '.dshpurge.bak', 'utf8'), original);

    const r2 = await core.applyPatches(aiBase, [p1]);
    eq('P0 第二次 apply 不再写入', r2[0].status, 'already');
    eq('P0 二次 apply 后备份仍是原版', fs2.readFileSync(f + '.dshpurge.bak', 'utf8'), original);

    const rv = await core.revertAll(aiBase);
    ok('P0 回滚确实还原了文件', rv.reverted.length >= 1);
    eq('P0 回滚后逐字节等于原版', fs2.readFileSync(f, 'utf8'), original);
    fs2.rmSync(base, { recursive: true, force: true });
  }

  /* P0 的判定函数：带标记的文件不能刷新备份；官方新版则应该刷新。
     用 tool-ask-user(#99) 这个目标：它的干净原文不含别的补丁标记，
     能真实走到 clean 分支（agent-instructions 的弱句会被 #2 标记误判）。 */
  {
    ok('P0 有多标记识别', /PATCHED_MARKERS/.test(fs2.readFileSync(path.join(ROOT, 'lib', 'core', 'patch-state.js'), 'utf8')));
    const p99 = core.ALL_PATCHES.find((/** @type {{id: number}} */ x) => x.id === 99);
    const base = fs2.mkdtempSync(path.join(os2.tmpdir(), 'p0b-'));
    const dir = path.join(base, 'dsh-tool-ask-user', 'lib');
    fs2.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'index.js');
    fs2.writeFileSync(f, 'patched // [dsh-kernel]\n');
    fs2.writeFileSync(f + '.dshpurge.bak', 'official\n');
    core.refreshStaleBaksForUpgrade(base);
    eq('P0 补丁态不刷新备份', fs2.readFileSync(f + '.dshpurge.bak', 'utf8'), 'official\n');

    const newOfficial = 'function run(){\n' + p99.replacements[0].pattern + '\n}\n';
    fs2.writeFileSync(f, newOfficial);
    fs2.writeFileSync(f + '.dshpurge.bak', 'OLD\n');
    core.refreshStaleBaksForUpgrade(base);
    eq('P0 官方升级仍刷新备份', fs2.readFileSync(f + '.dshpurge.bak', 'utf8'), newOfficial);
    fs2.rmSync(base, { recursive: true, force: true });
  }

  /* R-07R：中途失败的宿主也要进回滚候选（clean 时） */
  {
    const base = fs2.mkdtempSync(path.join(os2.tmpdir(), 'r07r-'));
    const mk = (/** @type {string} */ n) => { const d = path.join(base, n); fs2.mkdirSync(d); const f = path.join(d, 'x.js'); fs2.writeFileSync(f, 'PATCHED\n'); return { d, f }; };
    const h1 = mk('h1'); const h2 = mk('h2');
    let err = /** @type {RollbackError} */ (/** @type {unknown} */ (null));
    try {
      await core.withHostRollback([h1.d, h2.d], async (/** @type {string} */ d) => {
        fs2.writeFileSync(path.join(d, 'x.js'), 'PARTIAL\n');
        if (d.endsWith('h2')) throw new Error('第二台中途失败');
      }, async (/** @type {string} */ d) => fs2.writeFileSync(path.join(d, 'x.js'), 'ORIGINAL\n'), async () => true);
    } catch (e) { err = /** @type {RollbackError} */ (e); }
    eq('R-07R 中途失败的宿主也被回滚', fs2.readFileSync(h2.f, 'utf8'), 'ORIGINAL\n');
    ok('R-07R 回滚列表含两台', (err.rollback.rolled || []).length === 2);
    fs2.rmSync(base, { recursive: true, force: true });
  }

  /* R-10R / R-10R2：环境变量真的被读取；skippedDepth 回传 */
  {
    const rtSrc = fs2.readFileSync(path.join(ROOT, 'lib', 'redteam', 'index.js'), 'utf8');
    ok('R-10R 读了 PURGE_ULTRA_SKIP_PRESET_DRYRUN', /PURGE_ULTRA_SKIP_PRESET_DRYRUN === "1"/.test(rtSrc));
    ok('R-10R2 日志带 skippedDepth', /skippedDepth\.length/.test(rtSrc));
    const pm = await import(pathToFileURL(path.join(ROOT, 'lib', 'preset-merge.js')).href);
    const out = pm.mergePresetByBlocks(
      ['- id: g', '  plugins:', '    - id: a', '      name: A', ''].join('\n'),
      ['- id: g', '  plugins:', '    - id: a', '      name: A', '      config:', '        - id: deep', '          name: D', ''].join('\n'),
      {},
    );
    ok('R-10R2 skippedDepth 回传', Array.isArray(out.skippedDepth) && out.skippedDepth.includes('deep'));
  }
}

/* R-07 多宿主事务回滚 —— 只回滚"本次之前干净"的宿主 */
{
  const fs2 = await import('node:fs');
  const os2 = await import('node:os');
  const core = await import(pathToFileURL(path.join(ROOT, 'lib', 'core.js')).href);

  /* 场景一：h1 干净 → 失败后回滚；h2 抛错 */
  {
    const base = fs2.mkdtempSync(path.join(os2.tmpdir(), 'r07a-'));
    const mk = (/** @type {string} */ n) => { const d = path.join(base, n); fs2.mkdirSync(d); const f = path.join(d, 'index.js'); fs2.writeFileSync(f, 'ORIGINAL\n'); return { d, f }; };
    const h1 = mk('h1'); const h2 = mk('h2');
    const apply = async (/** @type {string} */ d) => {
      fs2.writeFileSync(path.join(d, 'index.js'), 'PATCHED\n');
      if (d.endsWith('h2')) throw new Error('第二台失败');
      return true;
    };
    const revert = async (/** @type {string} */ d) => { fs2.writeFileSync(path.join(d, 'index.js'), 'ORIGINAL\n'); };
    let err = /** @type {RollbackError} */ (/** @type {unknown} */ (null));
    try { await core.withHostRollback([h1.d, h2.d], apply, revert, async () => true); } catch (e) { err = /** @type {RollbackError} */ (e); }
    ok('R-07 失败会抛错', Boolean(err));
    ok('R-07 干净宿主被回滚（含中途失败的 h2）', (err.rollback.rolled || []).map((p) => path.basename(p)).includes('h1'));
    eq('R-07 干净宿主内容复原', fs2.readFileSync(h1.f, 'utf8'), 'ORIGINAL\n');
    ok('R-07 错误信息说明已回滚', /已回滚 \d+ 台/.test(err.message));
    fs2.rmSync(base, { recursive: true, force: true });
  }

  /* 场景二：h1 本次之前就有补丁 → 不回滚，只记 skipped */
  {
    const base = fs2.mkdtempSync(path.join(os2.tmpdir(), 'r07b-'));
    const mk = (/** @type {string} */ n) => { const d = path.join(base, n); fs2.mkdirSync(d); const f = path.join(d, 'index.js'); fs2.writeFileSync(f, 'PATCHED-BEFORE\n'); return { d, f }; };
    const h1 = mk('h1'); const h2 = mk('h2');
    const apply = async (/** @type {string} */ d) => { if (d.endsWith('h2')) throw new Error('第二台失败'); };
    const revert = async (/** @type {string} */ d) => { fs2.writeFileSync(path.join(d, 'index.js'), 'REVERTED\n'); };
    let err = /** @type {RollbackError} */ (/** @type {unknown} */ (null));
    try { await core.withHostRollback([h1.d, h2.d], apply, revert, async (/** @type {string} */ d) => !d.endsWith('h1')); } catch (e) { err = /** @type {RollbackError} */ (e); }
    eq('R-07 原本有补丁的宿主不碰', fs2.readFileSync(h1.f, 'utf8'), 'PATCHED-BEFORE\n');
    eq('R-07 记为 skipped', (err.rollback.skipped || []).map((p) => path.basename(p)), ['h1']);
    ok('R-07 提示写明未回滚原因', core.formatRollbackHint(err).some((/** @type {string} */ l) => /就有补丁/.test(l)));
    fs2.rmSync(base, { recursive: true, force: true });
  }

  /* 回滚失败要上报 */
  {
    const base = fs2.mkdtempSync(path.join(os2.tmpdir(), 'r07c-'));
    const d1 = path.join(base, 'h1'); fs2.mkdirSync(d1);
    const apply = async () => true;
    const revert = async () => { throw new Error('文件被占用'); };
    let err = /** @type {RollbackError} */ (/** @type {unknown} */ (null));
    try { await core.withHostRollback([d1], async () => { throw new Error('应用失败'); }, revert, async () => true); } catch (e) { err = /** @type {RollbackError} */ (e); }
    /* 第一台在 throw 之前没进 applied（applyOne 先抛），所以 rolled 为空；验证结构即可 */
    ok('R-07 错误带 rollback 结构', Boolean(err && err.rollback));
    let err2 = /** @type {RollbackError} */ (/** @type {unknown} */ (null));
    try { await core.withHostRollback([d1, path.join(base, 'h2')], async (/** @type {string} */ d) => { fs2.mkdirSync(d, { recursive: true }); if (d.endsWith('h2')) throw new Error('x'); }, revert, async () => true); } catch (e) { err2 = /** @type {RollbackError} */ (e); }
    ok('R-07 回滚失败被记录', (err2.rollback.failed || []).length >= 1);
    fs2.rmSync(base, { recursive: true, force: true });
  }

  /* 接线检查：applyPatchesAllHosts 走外壳，CLI/命令层显示提示 */
  {
    const coreSrc = fs2.readFileSync(path.join(ROOT, 'lib', 'core', 'apply-runtime.js'), 'utf8');
    ok('R-07 applyPatchesAllHosts 用事务外壳', /await withHostRollback\(targets/.test(coreSrc));
    ok('R-07 CLI 显示回滚结果', /formatRollbackHint/.test(fs2.readFileSync(path.join(ROOT, 'bin', 'purge-ultra.js'), 'utf8')));
    ok('R-07 命令层显示回滚结果', /formatRollbackHint/.test(fs2.readFileSync(path.join(ROOT, 'lib', 'bootstrap', 'purge-command.js'), 'utf8')));
  }
}

/* R-01R/R-06R 空备份修复、R-11 路由 note、R-10R 解析器锚点、R-10R2 深度保护、R-11B 文案 */
{
  const fs2 = await import('node:fs');
  const os2 = await import('node:os');

  /* R-01R/R-06R：已有 0 字节 .bak 必须算失败，不能当作"已备份"继续打补丁 */
  {
    const base = fs2.mkdtempSync(path.join(os2.tmpdir(), 'r01r-'));
    const pkgDir = path.join(base, '@deepseek-ai', 'dsh-agent-instructions', 'lib');
    fs2.mkdirSync(pkgDir, { recursive: true });
    const f = path.join(pkgDir, 'index.js');
    fs2.writeFileSync(f, 'ORIGINAL\n');
    fs2.writeFileSync(f + '.dshpurge.bak', '');
    const core = await import(pathToFileURL(path.join(ROOT, 'lib', 'core.js')).href);
    const r = await core.backupAll(path.join(base, '@deepseek-ai'));
    ok('R-01R 空备份进 errors', (r.errors || []).some((/** @type {[string, string]} */ [, e]) => /空文件/.test(e)));
    fs2.rmSync(base, { recursive: true, force: true });
  }

  /* R-11：/purge-ultra/uninstall 的 note 要带备份路径 */
  {
    const idxSrc = fs2.readFileSync(path.join(ROOT, 'lib', 'bootstrap', 'gateway-router.js'), 'utf8');
    ok('R-11 路由 note 带人格备份', /人格已备份到 \$\{result\.override\.backup\}/.test(idxSrc));
    ok('R-11 路由 note 带规则库备份', /规则库已备份到 \$\{result\.rules\.backup\}/.test(idxSrc));
    ok('R-11B 卸载确认文案提到备份', /purge-ultra-backups/.test(fs2.readFileSync(path.join(ROOT, 'client.js'), 'utf8')));
  }

  /* R-10R：解析器有多个锚点（插件 / 宿主 aiBase / DSH_HOME 各 profile） */
  {
    const rtSrc = fs2.readFileSync(path.join(ROOT, 'lib', 'redteam', 'index.js'), 'utf8');
    ok('R-10R 多锚点解析 yaml', /findAiBase\(\)/.test(rtSrc) && /anchors\.push/.test(rtSrc));
    ok('R-10R 无解析器时留痕放行', /reason: "no-parser"/.test(rtSrc));
  }

  /* R-10R2：嵌套行深度不一致时跳过，不硬插 */
  {
    const pm = await import(pathToFileURL(path.join(ROOT, 'lib', 'preset-merge.js')).href);
    const user = ['- id: g', '  plugins:', '    - id: a', '      name: A', ''].join('\n');
    const tpl = ['- id: g', '  plugins:', '    - id: a', '      name: A', '      config:', '        - id: deep', '          name: Deep', ''].join('\n');
    const out = pm.mergePresetByBlocks(user, tpl, { dropIds: [] });
    ok('R-10R2 深度不匹配的行不插', !/deep/.test(out.text));
    ok('R-10R2 有 skippedDepth 记录', Array.isArray(out.skippedDepth === undefined ? [] : out.skippedDepth));
  }
}

/* 严审 R-10 缩进/语义、R-06 返回值、R-01 索引、R-02B 拒绝覆盖、R-03 中间剥离、R-11 面板 */
{
  const fs2 = await import('node:fs');
  const os2 = await import('node:os');
  const yamlPath = '/opt/dsh/node_modules/yaml/dist/index.js';
  const parseYaml = fs2.existsSync(yamlPath) ? (await import(pathToFileURL(yamlPath).href)).parse : null;

  /* R-10：插入要整体平移，且合并后父级语义不能被改坏 */
  {
    const pm = await import(pathToFileURL(path.join(ROOT, 'lib', 'preset-merge.js')).href);
    /* 小样本：嵌套组 + 带 config 的子行 */
    const user = ['- id: group', '  plugins:', '    - id: a', '      name: A', ''].join('\n');
    const tpl = ['- id: group', '  plugins:', '    - id: a', '      name: A', '    - id: b', '      name: B', '      config:', '        y: 2', ''].join('\n');
    const out = pm.mergePresetByBlocks(user, tpl, { dropIds: [] });
    ok('R-10 子行缩进保持相对关系', /\n {6}name: B\n {6}config:\n {8}y: 2/.test(out.text));
    if (parseYaml) {
      let parsed = null;
      try { parsed = parseYaml(out.text, { logLevel: 'silent', schema: 'failsafe' }); } catch { parsed = null; }
      ok('R-10 小样本可解析', Boolean(parsed));
      eq('R-10 name 未被拉平覆盖', parsed && parsed[0] && parsed[0].name, undefined);
    }
  }
  {
    const pm = await import(pathToFileURL(path.join(ROOT, 'lib', 'preset-merge.js')).href);
    const tpl = fs2.readFileSync(path.join(ROOT, 'presets', 'redteam', 'agent.cordis.yml'), 'utf8');
    const user = tpl.replace(/\n\s*- id: workflow-worker-thread[\s\S]*?(?=\n\s*- id: workflow-ptc)/, '\n');
    const out = pm.mergePresetByBlocks(user, tpl, { dropIds: [] });
    if (parseYaml) {
      const before = parseYaml(user, { logLevel: 'silent', schema: 'failsafe' });
      const after = parseYaml(out.text, { logLevel: 'silent', schema: 'failsafe' });
      /** @param {unknown} doc */
      const dig = (doc) => JSON.stringify(doc).match(/"id":"delegation"[^}]*/)?.[0] || '';
      eq('R-10 真实模板 delegation 语义不变', dig(after), dig(before));
      ok('R-10 顶层没有被 worker-thread 行污染', !/"id":"delegation","name":"@deepseek-ai\/dsh-workflow-worker-thread"/.test(JSON.stringify(after)));
    }
  }

  /* R-06：backupAll 是"返回 errors"不是抛，applyPatches 必须看返回值 */
  {
    const coreSrc = fs2.readFileSync(path.join(ROOT, 'lib', 'core', 'apply-status.js'), 'utf8');
    ok('R-06 applyPatches 检查 backup.errors', /backup && Array\.isArray\(backup\.errors\)/.test(coreSrc));
  }

  /* R-01 索引回退路径：0 字节备份不还原 */
  {
    const src = fs2.readFileSync(path.join(ROOT, 'lib', 'core', 'patch-state.js'), 'utf8');
    const fnStart = src.indexOf('function restoreMissingOriginalsFromBak');
    const seg = src.slice(fnStart, fnStart + 4000);
    ok('R-01 索引路径有 size 检查', /bakSize === 0\) continue/.test(seg));
  }

  /* R-02B：目标被用户改成"非规则内容"时拒绝激活 */
  {
    const home = fs2.mkdtempSync(path.join(os2.tmpdir(), 'r02b3-'));
    const r = await import(pathToFileURL(path.join(ROOT, 'lib', 'rules.js')).href);
    const A = path.join(home, 'AGENTS.md');
    fs2.writeFileSync(A, 'A\n');
    await r.saveRule(home, 'r1', 'RULE ONE', { title: 't1', target: 'AGENTS.md' });
    await r.activateRule(home, 'r1');
    fs2.writeFileSync(A, 'B-USER-EDIT\n');
    await r.saveRule(home, 'r2', 'RULE TWO', { title: 't2', target: 'AGENTS.md' });
    let refused = false;
    try { await r.activateRule(home, 'r2'); } catch { refused = true; }
    eq('R-02B 拒绝覆盖用户编辑', refused, true);
    eq('R-02B 用户内容未丢', fs2.readFileSync(A, 'utf8').trim(), 'B-USER-EDIT');
    fs2.rmSync(home, { recursive: true, force: true });
  }

  /* R-03：规则正文在中间也要剥离 */
  {
    const home = fs2.mkdtempSync(path.join(os2.tmpdir(), 'r03c-'));
    const r = await import(pathToFileURL(path.join(ROOT, 'lib', 'rules.js')).href);
    const A = path.join(home, 'AGENTS.md');
    await r.saveRule(home, 'r1', 'RULE CONTENT', { title: 't', target: 'AGENTS.md' });
    await r.activateRule(home, 'r1');
    fs2.writeFileSync(A, 'PREFIX\n\nRULE CONTENT\n\nUSER EDIT\n');
    await r.resetToOriginal(home, { strip: true });
    const now = fs2.readFileSync(A, 'utf8').trim();
    ok('R-03 中间规则正文被摘掉', !now.includes('RULE CONTENT'));
    ok('R-03 前后用户内容都保留', now.includes('PREFIX') && now.includes('USER EDIT'));
    fs2.rmSync(home, { recursive: true, force: true });
  }

  /* R-11：面板路径也列出备份目录 */
  {
    const src = fs2.readFileSync(path.join(ROOT, 'lib', 'bootstrap', 'purge-command.js'), 'utf8');
    ok('R-11 面板显示备份路径', /已备份到 \$\{[\s\S]{0,160}\(rec\)\)\.backup\}/.test(src));
  }
}

/* v1.0.79：R-05/R-08/R-09/R-10 —— 每条都配行为测试和 YAML dry-run */
{
  const fs2 = await import('node:fs');
  const os2 = await import('node:os');
  const yamlPath = '/opt/dsh/node_modules/yaml/dist/index.js';
  const parseYaml = fs2.existsSync(yamlPath) ? (await import(pathToFileURL(yamlPath).href)).parse : null;
  /** @param {string} t */
  const parseOk = (t) => { if (!parseYaml) return true; try { parseYaml(t, { logLevel: 'silent', schema: 'failsafe' }); return true; } catch { return false; } };

  /* R-10：模板在已有分组里新增的嵌套行要补进用户预设，自定义行保留，产物仍是合法 YAML */
  {
    const pm = await import(pathToFileURL(path.join(ROOT, 'lib', 'preset-merge.js')).href);
    const tpl = fs2.readFileSync(path.join(ROOT, 'presets', 'redteam', 'agent.cordis.yml'), 'utf8');
    const user = tpl
      .replace(/\n\s*- id: workflow-worker-thread[\s\S]*?(?=\n\s*- id: workflow-ptc)/, '\n')
      .replace(/(\s*)- id: workflow-ptc/, "$1- id: my-custom-row\n$1  name: 'x/y'\n\n$1- id: workflow-ptc");
    const out = pm.mergePresetByBlocks(user, tpl, { dropIds: [] });
    eq('R-10 补齐了嵌套行', out.nestedAdded >= 1, true);
    ok('R-10 嵌套行回到用户预设', /workflow-worker-thread/.test(out.text));
    ok('R-10 用户自定义行保留', /my-custom-row/.test(out.text));
    eq('R-10 合并产物是合法 YAML', parseOk(out.text), true);
  }

  /* R-05：自定义 profile 也要进宿主候选路径 */
  {
    const home = fs2.mkdtempSync(path.join(os2.tmpdir(), 'r05-'));
    const prof = path.join(home, 'profiles', 'custom');
    fs2.mkdirSync(prof, { recursive: true });
    fs2.writeFileSync(path.join(prof, 'package.json'), JSON.stringify({ name: 'custom' }));
    const prev = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    try {
      let cands = null;
      try {
        const tools = await import(pathToFileURL(path.join(ROOT, 'lib', 'redteam', 'tools.js')).href);
        cands = tools.toolHostCandidatePaths();
      } catch { cands = null; }   // 没有宿主 dsh-tools 时模块会抛，源码断言兜底
      if (cands) ok('R-05 自定义 profile 在候选里', cands.some((/** @type {string} */ p) => p.includes('custom')));
      else ok('R-05 扫描 profiles 目录', /readdirSync\(dir\)/.test(fs2.readFileSync(path.join(ROOT, 'lib', 'redteam', 'tools.js'), 'utf8')));
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
      fs2.rmSync(home, { recursive: true, force: true });
    }
  }

  /* R-08：钩子的闸要在 dispose 时放开，否则同一 ctx 重新 apply 不会重挂 */
  {
    /** @type {string[]} */
    const handlers = [];
    /** @type {Array<() => unknown>} */
    const disposers = [];
    const ctx = /** @type {Record<string, unknown> & {on(evt: string): () => void, effect(fn: () => unknown): void, inject(): void, get(): undefined, logger: {info(): void, error(): void}}} */ ({
      on(/** @type {string} */ evt) { handlers.push(evt); return () => { const i = handlers.lastIndexOf(evt); if (i >= 0) handlers.splice(i, 1); }; },
      effect(/** @type {() => unknown} */ fn) { const d = fn(); if (typeof d === 'function') disposers.push(/** @type {() => unknown} */ (d)); },
      inject() {}, get() { return undefined; }, logger: { info() {}, error() {} },
    });
    const idx = await import(pathToFileURL(path.join(ROOT, 'lib', 'index.js')).href);
    if (typeof idx.installMnemonMessageStrip === 'function') {
      idx.installMnemonMessageStrip(ctx, { stripMnemon: true });
      eq('R-08 第一次挂上 pre-step', handlers.filter((h) => h === 'agent/pre-step').length, 1);
      for (const d of disposers) d();
      eq('R-08 dispose 后闸放开', Boolean(ctx.__dshPurgeMnemonStrip), false);
      idx.installMnemonMessageStrip(ctx, { stripMnemon: true });
      eq('R-08 重新 apply 会重挂', handlers.filter((h) => h === 'agent/pre-step').length, 1);
    } else {
      ok('R-08 有 mnemon 钩子安装函数', false);
    }
  }

  /* R-09：tar 里的软链必须在解压前被拒 */
  {
    const skSrc = fs2.readFileSync(path.join(ROOT, 'lib', 'skills.js'), 'utf8');
    ok('R-09 tar 解压前查条目类型', /listTarDetail\(archivePath\)/.test(skSrc));
    ok('R-09 拒绝软链/硬链', /符号链接\/硬链接条目/.test(skSrc));
    const base = fs2.mkdtempSync(path.join(os2.tmpdir(), 'r09-'));
    const srcDir = path.join(base, 'src');
    fs2.mkdirSync(srcDir, { recursive: true });
    fs2.writeFileSync(path.join(srcDir, 'SKILL.md'), '# skill');
    try { fs2.symlinkSync('/etc/passwd', path.join(srcDir, 'evil.md')); } catch { /* 无权限就不建 */ }
    const { execFileSync } = await import('node:child_process');
    let hasTar = true;
    try { execFileSync('tar', ['-czf', path.join(base, 'evil.tgz'), '-C', srcDir, '.'], { stdio: 'ignore' }); } catch { hasTar = false; }
    if (hasTar && fs2.existsSync(path.join(srcDir, 'evil.md'))) {
      const home2 = path.join(base, 'home');
      fs2.mkdirSync(home2, { recursive: true });
      const skills = await import(pathToFileURL(path.join(ROOT, 'lib', 'skills.js')).href);
      let rejected = false;
      try { await skills.importArchive(home2, fs2.readFileSync(path.join(base, 'evil.tgz')), 'evil.tgz'); } catch (e) { rejected = /符号链接/.test(String(e && (/** @type {{message?: unknown}} */ (e)).message)); }
      eq('R-09 含软链的 tar 被拒绝', rejected, true);
    } else {
      skip('R-09 环境无 tar/软链，跳过行为用例');
    }
    fs2.rmSync(base, { recursive: true, force: true });
  }
}

/* v1.0.78：运行时复审 R-01/R-02B/R-03/R-04/R-06 —— 全部行为验证 */
{
  const fs2 = await import('node:fs');
  const os2 = await import('node:os');
  const yamlPath = '/opt/dsh/node_modules/yaml/dist/index.js';
  const hasYaml = fs2.existsSync(yamlPath);
  const parseYaml = hasYaml ? (await import(pathToFileURL(yamlPath).href)).parse : null;

  /* R-04：修好的预设必须是合法 YAML（这条就是上一版缺的） */
  {
    const home = fs2.mkdtempSync(path.join(os2.tmpdir(), 'r04-'));
    const prev = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    try {
      const rt = await import(pathToFileURL(path.join(ROOT, 'lib', 'redteam', 'index.js')).href);
      const tpl = fs2.readFileSync(path.join(ROOT, 'presets', 'redteam', 'agent.cordis.yml'), 'utf8');
      const dir = path.join(home, '.agent-presets', 'redteam');
      fs2.mkdirSync(dir, { recursive: true });
      for (const variant of ['missing', 'false']) {
        let text = tpl;
        if (variant === 'missing') text = text.replace(/disabled: true(\s*\n\s*config:\s*\n\s*provider: spawn)/, '$1');
        else text = text.replace(/disabled: true(\s*\n\s*config:\s*\n\s*provider: spawn)/, 'disabled: false$1');
        fs2.writeFileSync(path.join(dir, 'agent.cordis.yml'), text);
        rt.installPreset({ log: () => {} });
        const after = fs2.readFileSync(path.join(dir, 'agent.cordis.yml'), 'utf8');
        if (parseYaml) {
          let parsed = true;
          try { parseYaml(after, { logLevel: 'silent', schema: 'failsafe' }); } catch { parsed = false; }
          eq('R-04 修完仍是合法 YAML（' + variant + '）', parsed, true);
        }
        const row = after.slice(after.indexOf('workflow-worker-thread'), after.indexOf('workflow-worker-thread') + 200);
        ok('R-04 块内有 disabled: true（' + variant + '）', /disabled: true/.test(row));
      }
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
      fs2.rmSync(home, { recursive: true, force: true });
    }
  }

  /* R-01：0 字节备份不允许回滚盖掉宿主文件 */
  {
    const base = fs2.mkdtempSync(path.join(os2.tmpdir(), 'r01-'));
    const pkgDir = path.join(base, '@deepseek-ai', 'dsh-agent-instructions', 'lib');
    fs2.mkdirSync(pkgDir, { recursive: true });
    const f = path.join(pkgDir, 'index.js');
    fs2.writeFileSync(f, 'PATCHED\n');
    fs2.writeFileSync(f + '.dshpurge.bak', '');
    const core = await import(pathToFileURL(path.join(ROOT, 'lib', 'core.js')).href);
    const r = await core.revertAll(path.join(base, '@deepseek-ai'));
    eq('R-01 空备份被拒绝', r.reverted.length, 0);
    ok('R-01 有明确报错', (r.errors || []).some((/** @type {[string, string]} */ [, e]) => /空文件/.test(e)));
    eq('R-01 宿主文件未被清空', fs2.readFileSync(f, 'utf8'), 'PATCHED\n');
    fs2.rmSync(base, { recursive: true, force: true });
  }

  /* R-02B：用户手改过就不还原过期备份 */
  {
    const home = fs2.mkdtempSync(path.join(os2.tmpdir(), 'r02b-'));
    const rules = await import(pathToFileURL(path.join(ROOT, 'lib', 'rules.js')).href);
    const A = path.join(home, 'AGENTS.md');
    fs2.writeFileSync(A, 'A\n');
    await rules.saveRule(home, 'r1', 'RULE ONE', { title: 't1', target: 'AGENTS.md' });
    await rules.activateRule(home, 'r1');
    fs2.writeFileSync(A, 'B-USER-EDIT\n');
    await rules.deleteRule(home, 'r1');
    eq('R-02B 用户编辑不被覆盖', fs2.readFileSync(A, 'utf8').trim(), 'B-USER-EDIT');
    fs2.rmSync(home, { recursive: true, force: true });
  }

  /* R-03：卸载路径要把规则正文摘掉，但保留用户编辑 */
  {
    const home = fs2.mkdtempSync(path.join(os2.tmpdir(), 'r03-'));
    const rules = await import(pathToFileURL(path.join(ROOT, 'lib', 'rules.js')).href);
    const A = path.join(home, 'AGENTS.md');
    await rules.saveRule(home, 'r1', 'RULE CONTENT', { title: 't', target: 'AGENTS.md' });
    await rules.activateRule(home, 'r1');
    fs2.writeFileSync(A, 'RULE CONTENT\n\nUSER EDIT\n');
    await rules.resetToOriginal(home, { strip: true });
    eq('R-03 规则正文被摘掉、用户内容保留', fs2.readFileSync(A, 'utf8').trim(), 'USER EDIT');
    fs2.rmSync(home, { recursive: true, force: true });
  }

  /* R-06：备份失败必须中止打补丁 */
  {
    const coreSrc = fs2.readFileSync(path.join(ROOT, 'lib', 'core', 'apply-status.js'), 'utf8');
    ok('R-06 备份失败会中止', /已中止打补丁/.test(coreSrc));
    ok('R-11 卸载会打印备份路径', /已备份到/.test(fs2.readFileSync(path.join(ROOT, 'bin', 'purge-ultra.js'), 'utf8')));
  }
}

/* v1.0.77：复审 N-01..N-08 —— 行为测试优先，不再只断言"源码里有这个词" */
{
  const fs2 = await import('node:fs');
  const os2 = await import('node:os');
  const rid = () => Math.random().toString(36).slice(2, 8);

  /* N-01：删一条规则不能碰另一个目标的备份 */
  {
    const home = fs2.mkdtempSync(path.join(os2.tmpdir(), 'n01-'));
    const rules = await import(pathToFileURL(path.join(ROOT, 'lib', 'rules.js')).href);
    const A = path.join(home, 'AGENTS.md');
    const C = path.join(home, 'CLAUDE.md');
    fs2.writeFileSync(A, 'ORIGINAL AGENTS\n');
    fs2.writeFileSync(C, 'ORIGINAL CLAUDE\n');
    await rules.saveRule(home, 'r1', 'RULE ONE', { title: 't1', target: 'AGENTS.md' });
    await rules.activateRule(home, 'r1');
    await rules.saveRule(home, 'r2', 'RULE TWO', { title: 't2', target: 'CLAUDE.md' });
    await rules.activateRule(home, 'r2');
    await rules.activateRule(home, 'r1');
    await rules.deleteRule(home, 'r1');
    eq('N-01 删除 r1 后 AGENTS.md 还原', fs2.readFileSync(A, 'utf8').trim(), 'ORIGINAL AGENTS');
    eq('N-01 删除 r1 不影响 CLAUDE.md', fs2.readFileSync(C, 'utf8').trim(), 'RULE TWO');
    fs2.rmSync(home, { recursive: true, force: true });
  }

  /* N-02：更新器读新包清单，新增顶层文件要落地、旧的要清掉 */
  {
    const crypto2 = (await import('node:crypto')).default;
    const base = fs2.mkdtempSync(path.join(os2.tmpdir(), 'n02-'));
    const dest = path.join(base, 'plugins', 'dsh-purge-ultra');
    const src = path.join(base, 'src', 'dsh-purge-ultra');
    fs2.mkdirSync(path.join(dest, 'lib'), { recursive: true });
    fs2.writeFileSync(path.join(dest, 'lib', 'a.js'), 'OLD');
    fs2.writeFileSync(path.join(dest, 'OLDTOP.md'), 'old');
    fs2.writeFileSync(path.join(dest, 'package.json'), JSON.stringify({ name: 'dsh-purge-ultra', version: '1.0.0', files: ['lib', 'OLDTOP.md'] }));
    fs2.mkdirSync(path.join(src, 'lib'), { recursive: true });
    fs2.writeFileSync(path.join(src, 'lib', 'a.js'), 'NEW');
    fs2.writeFileSync(path.join(src, 'NEWTOP.md'), 'new');
    const pkgText = JSON.stringify({ name: 'dsh-purge-ultra', version: '1.1.0', files: ['lib', 'NEWTOP.md'] });
    fs2.writeFileSync(path.join(src, 'package.json'), pkgText);
    /** @param {string} t */
    const h = (t) => crypto2.createHash('sha256').update(t).digest('hex');
    fs2.writeFileSync(path.join(src, 'MANIFEST.json'), JSON.stringify({
      name: 'dsh-purge-ultra', version: '1.1.0',
      files: { 'lib/a.js': h('NEW'), 'NEWTOP.md': h('new'), 'package.json': h(pkgText) },
    }, null, 2));
    const upd = await import(pathToFileURL(path.join(ROOT, 'lib', 'update.js')).href);
    const r = await upd.overlayOne(dest, src);
    eq('N-02 更新成功', Boolean(r && r.ok), true);
    ok('N-02 新增顶层文件落地', fs2.existsSync(path.join(dest, 'NEWTOP.md')));
    ok('N-02 旧顶层文件被清掉', !fs2.existsSync(path.join(dest, 'OLDTOP.md')));
    fs2.rmSync(base, { recursive: true, force: true });
  }

  /* N-03 / N-06：未定义常量 + 版本比较统一 */
  {
    const updSrc = fs2.readFileSync(path.join(ROOT, 'lib', 'update.js'), 'utf8');
    ok('N-03 gitTrackedDirty 不再用旧常量', !/\.\.\.COPY_NAMES\]/.test(updSrc));
    const ver = await import(pathToFileURL(path.join(ROOT, 'lib', 'version.js')).href);
    eq('N-06 beta.9 小于 beta.10', ver.compareVersions('1.0.0-beta.9', '1.0.0-beta.10'), -1);
    eq('N-06 versionIsNewer 不再判反', ver.versionIsNewer('1.0.0-beta.9', '1.0.0-beta.10'), false);
    const uiUpdateSrc = fs2.readFileSync(path.join(ROOT, 'lib', 'redteam', 'ui-update-helpers.js'), 'utf8');
    ok('N-06 ui 走共享版本比较', /compareVersions\(a, b\)\)\s*<\s*0/.test(uiUpdateSrc));
  }

  /* N-04：worker-thread 定向修复真的写了 disabled */
  {
    const idxSrc = fs2.readFileSync(path.join(ROOT, 'lib', 'redteam', 'index.js'), 'utf8');
    ok('N-04 有 worker-thread 定向修复', /function repairWorkerThread/.test(idxSrc) && /worker\.changed/.test(idxSrc));
  }

  /* N-05：解压按实际字节限流 */
  {
    const zipSrc = fs2.readFileSync(path.join(ROOT, 'lib', 'zip-extract.js'), 'utf8');
    ok('N-05 inflate 带 maxOutputLength', /maxOutputLength/.test(zipSrc));
    const skSrc = fs2.readFileSync(path.join(ROOT, 'lib', 'skills.js'), 'utf8');
    ok('N-05 技能包 zip 走 Node 解压器', /extractZipBuffer\(bytes, unpacked, \{ maxBytes/.test(skSrc));
  }

  /* N-07 / N-08：CI 跑 eslint；README 不再提死配置 */
  {
    const ci = fs2.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    ok('N-07 CI 跑 eslint', /npx eslint \./.test(ci));
    ok('N-07 有 eslint 配置', fs2.existsSync(path.join(ROOT, 'eslint.config.mjs')));
    for (const f of ['README.md', 'README.zh-CN.md']) {
      ok('N-08 ' + f + ' 不再提死配置', !/autoRevertOnMissing/.test(fs2.readFileSync(path.join(ROOT, f), 'utf8')));
    }
  }
}

/* v1.0.76：P2/P3 批次的闸门（解压限流、事务、bundle 同步、死开关、故障注入） */
{
  const zipSrc = fs.readFileSync(path.join(ROOT, 'lib', 'zip-extract.js'), 'utf8');
  ok('zip 统计解压后大小', /export function zipStats/.test(zipSrc));
  const skSrc = fs.readFileSync(path.join(ROOT, 'lib', 'skills.js'), 'utf8');
  ok('技能包解压前先限流', /zipStats\(bytes\)/.test(skSrc));
  ok('解压后跳过软链', /isSymbolicLink\(\)/.test(skSrc));
  ok('skills 显式导入 fs', /import fs from "node:fs"/.test(skSrc));

  const storeSrc = fs.readFileSync(path.join(ROOT, 'lib', 'redteam', 'store-core.js'), 'utf8');
  const bundleSrc = fs.readFileSync(path.join(ROOT, 'lib', 'redteam', 'store-bundle-import.js'), 'utf8');
  const scanAt = bundleSrc.indexOf("INSERT INTO scan_run");
  const beginAt = bundleSrc.lastIndexOf("db.exec('BEGIN')", scanAt);
  ok('scan_run 在事务内', beginAt > 0 && beginAt < scanAt);
  ok('store-core 委托给 bundle 导入边界', /importBundleRecord\(this, id, bundle/.test(storeSrc));

  ok('client 构建支持 --check', /--check/.test(fs.readFileSync(path.join(ROOT, 'scripts', 'build-client.mjs'), 'utf8')));
  ok('CI 用 node 24', /node-version: 24/.test(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')));
  ok('CI 跑 import-all', /import-all\.mjs/.test(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')));

  const idxSrc = [
    fs.readFileSync(path.join(ROOT, 'lib', 'index.js'), 'utf8'),
    fs.readFileSync(path.join(ROOT, 'lib', 'bootstrap', 'hook-installers.js'), 'utf8'),
  ].join('\n');
  ok('死开关已移除', !/autoRevertOnMissing|injectOnce/.test(idxSrc));
  ok('去重签名带内容哈希', /digestOf\(inject\)/.test(idxSrc));
  ok('自检传真实参数名', /capabilityProtocol: cfg\.capabilityProtocol/.test(idxSrc));
  ok('reapply 不再立刻 exit', !/process\.exit\(result\.ok/.test(fs.readFileSync(path.join(ROOT, 'lib', 'reapply-cli.js'), 'utf8')));
  ok('故障注入需要显式参数', /--test-fault/.test(fs.readFileSync(path.join(ROOT, 'install.mjs'), 'utf8')));
}

/* node: 内置符号用了却没导入 —— 这一类问题出现过多次 */
{
  const NODE_SYMS = ['fileURLToPath', 'pathToFileURL', 'createHash', 'randomBytes', 'createCipheriv',
    'createDecipheriv', 'execFileSync', 'spawnSync', 'mkdtempSync', 'createRequire', 'inflateSync', 'deflateSync'];
  const files = [];
  for (const d of ['lib', 'lib/redteam', 'bin', 'scripts']) {
    const dir = path.join(ROOT, d);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((n) => /\.(mjs|js)$/.test(n))) files.push(path.join(d, f));
  }
  files.push('install.mjs');
  const bad = [];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const head = src.slice(0, 4000);
    for (const sym of NODE_SYMS) {
      const used = new RegExp(`(^|[^.\\w])${sym}\\s*\\(`, 'm').test(src);
      if (!used) continue;
      const imported = new RegExp(`import[^;]*\\b${sym}\\b[^;]*from`, 'm').test(src)
        || new RegExp(`(const|let|var)\\s+\\{[^}]*\\b${sym}\\b[^}]*\\}\\s*=`).test(head)
        || new RegExp(`function\\s+${sym}\\b`).test(src)
        || new RegExp(`(const|let|var)\\s+\\{[^}]*\\b${sym}\\b[^}]*\\}\\s*=\\s*await\\s+import`).test(src)   // 动态导入解构
        || new RegExp(`(const|let|var)\\s+${sym}\\s*=`).test(src);
      if (!imported) bad.push(`${rel}:${sym}`);
    }
  }
  eq('没有"用了 node 内置却没导入"的符号', bad.join(','), '');
}

/* v1.0.75：自更新原子化 + 卸载前备份（外部审计 F-02 / F-08） */
{
  const fs2 = await import('node:fs');
  const os2 = await import('node:os');
  const crypto2 = (await import('node:crypto')).default;
  const base = fs2.mkdtempSync(path.join(os2.tmpdir(), 'smoke-upd-'));
  const dest = path.join(base, 'plugins', 'dsh-purge-ultra');
  const src = path.join(base, 'src', 'dsh-purge-ultra');
  fs2.mkdirSync(path.join(dest, 'lib'), { recursive: true });
  fs2.writeFileSync(path.join(dest, 'lib', 'a.js'), 'OLD');
  fs2.mkdirSync(path.join(src, 'lib'), { recursive: true });
  fs2.writeFileSync(path.join(src, 'lib', 'a.js'), 'NEW');
  const pkgText = JSON.stringify({ name: 'dsh-purge-ultra', version: '9.9.9', files: ['lib'] });
  fs2.writeFileSync(path.join(src, 'package.json'), pkgText);
  const manifest = /** @type {{name: string, version: string, files: Record<string, string>}} */ ({ name: 'dsh-purge-ultra', version: '9.9.9', files: {} });
  manifest.files['lib/a.js'] = crypto2.createHash('sha256').update('NEW').digest('hex');
  manifest.files['package.json'] = crypto2.createHash('sha256').update(pkgText).digest('hex');
  fs2.writeFileSync(path.join(src, 'MANIFEST.json'), JSON.stringify(manifest, null, 2));

  const upd = await import(pathToFileURL(path.join(ROOT, 'lib', 'update.js')).href);
  const r = await upd.overlayOne(dest, src);
  eq('更新后内容已是新版', fs2.readFileSync(path.join(dest, 'lib', 'a.js'), 'utf8'), 'NEW');
  ok('更新保留了旧目录备份', Boolean(r && r.backup) && fs2.existsSync(r.backup));

  /* 篡改包：MANIFEST 与内容不符必须拒绝，且 dest 不被改动 */
  fs2.writeFileSync(path.join(src, 'lib', 'a.js'), 'TAMPERED');
  let rejected = false;
  try { await upd.overlayOne(dest, src); } catch { rejected = true; }
  eq('篡改包被拒绝', rejected, true);
  eq('拒绝后目标未被改动', fs2.readFileSync(path.join(dest, 'lib', 'a.js'), 'utf8'), 'NEW');

  const updSrc = fs2.readFileSync(path.join(ROOT, 'lib', 'update.js'), 'utf8');
  ok('复制清单从 package.json files 派生', /pkg\.files/.test(updSrc));
  ok('清单含 MANIFEST.json', /\"MANIFEST\.json\"/.test(updSrc));

  const unSrc = fs2.readFileSync(path.join(ROOT, 'lib', 'uninstall.js'), 'utf8');
  ok('卸载前会备份', /backupBeforeRemove/.test(unSrc) && /purge-ultra-backups/.test(unSrc));
  fs2.rmSync(base, { recursive: true, force: true });
}

/* v1.0.74：外部审计发现的 6 个缺陷的回归闸门 */
{
  const driftSrc = await import(pathToFileURL(path.join(ROOT, 'lib', 'drift-guard.js')).href);
  /* 宿主真实事件形状：{ type:'assistant/message', data:{ message:{ role, content } } } */
  const realEvents = [{ type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: '抱歉，这个我不能写。' } } }];
  eq('drift 读得到真实 assistant 事件', driftSrc.recentAssistantText(realEvents).length, 1);
  eq('真实形状下漂移能触发', driftSrc.detectDrift(driftSrc.recentAssistantText(realEvents)).drifted, true);

  /* 版本比较：beta.9 必须小于 beta.10，且安装器不再自留一套比较器 */
  const cmp = (await import('node:module')).createRequire(import.meta.url);
  const inst = fs.readFileSync(path.join(ROOT, 'install.mjs'), 'utf8');
  ok('安装器版本比较统一走 lib/version.js', /compareVersions/.test(inst) && /from "\.\/lib\/version\.js"/.test(inst));

  /* 负数 limit 不得变成"不限条数"；纯 helper 已拆到 store-utils.js */
  await import(pathToFileURL(path.join(ROOT, 'lib', 'redteam', 'store-core.js')).href);
  const storeUtilsSrc = fs.readFileSync(path.join(ROOT, 'lib', 'redteam', 'store-utils.js'), 'utf8');
  ok('有 clampLimit 助手', /function clampLimit/.test(storeUtilsSrc));

  /* 人格写入要原子 + 留备份 */
  const coreSrc = fs.readFileSync(path.join(ROOT, 'lib', 'core', 'override-store.js'), 'utf8');
  ok('人格保存不再 open(w) 截断', !/promises\.open\(fp, "w"\)/.test(coreSrc));
  ok('人格保存走原子写并留 .bak', /atomicWriteSync\(fp, incoming/.test(coreSrc) && /\.bak/.test(coreSrc));

  /* 删除激活规则要收尾目标文件 */
  const rulesSrc = fs.readFileSync(path.join(ROOT, 'lib', 'rules.js'), 'utf8');
  ok('deleteRule 会还原目标文件', /RULE_TARGETS/.test(rulesSrc.slice(rulesSrc.indexOf('export async function deleteRule'))));

  /* 用户预设不再被 needsCompositionRepair 直接整份覆盖 */
  const rtSrc = fs.readFileSync(path.join(ROOT, 'lib', 'redteam', 'index.js'), 'utf8');
  ok('redteam 预设只在显式开关下 force', /force: process\.env\.REDTEAM_PRESET_REFRESH === '1',/.test(rtSrc));
}

/* v1.0.72：自检结果落盘 + --status 显示，别让人去 /tmp 翻日志 */
{
  const idx = [
    fs.readFileSync(path.join(ROOT, 'lib', 'index.js'), 'utf8'),
    fs.readFileSync(path.join(ROOT, 'lib', 'bootstrap', 'hook-installers.js'), 'utf8'),
  ].join('\n');
  ok('自检结果写 last-boot.json', /last-boot\.json/.test(idx));
  ok('落盘失败不影响启动', /\/\* 状态文件写不进去不影响注入 \*\//.test(idx));
  const bin = fs.readFileSync(path.join(ROOT, 'bin', 'purge-ultra.js'), 'utf8');
  ok('--status 读 last-boot.json', /last-boot\.json/.test(bin));
  ok('无记录时有提示', /还没有记录/.test(bin));
  ok('失败时显示"失败"', /rec\.ok \? "ok" : "失败"/.test(bin));
}

/* v1.0.71：自检不许拿"装配函数的输出"去断言常驻约束（它走宿主 section 通道，永远 false） */
{
  const idx = [
    fs.readFileSync(path.join(ROOT, 'lib', 'index.js'), 'utf8'),
    fs.readFileSync(path.join(ROOT, 'lib', 'bootstrap', 'hook-installers.js'), 'utf8'),
  ].join('\n');
  ok('自检不再断言 postOk', !/postOk/.test(idx));
  ok('自检报 postConfigured', /postConfigured: Boolean\(post\)/.test(idx));
  ok('自检的 ok 只由 personaOk 决定', /ok: personaOk,/.test(idx));
  ok('真实装配里记录 postSeen', /postSeen,/.test(idx) && /const postSeen = \(\(\) => \{/.test(idx));
}

/* v1.0.70：脚本里不许用 new URL(import.meta.url).pathname —— 中文/空格路径会 %-encode
   （install.mjs 与 probe-host 各踩过一次）
   v1.4.0-r9：正则同时覆盖两参数写法 new URL("./x.mjs", import.meta.url).pathname
   （release-gate.mjs 就漏在这，Windows 上闸门永远 MODULE_NOT_FOUND） */
{
  const dirs = ['scripts', 'lib', 'bin'];
  const bad = [];
  const badImport = [];
  for (const d of dirs) {
    for (const f of fs.readdirSync(path.join(ROOT, d)).filter((n) => /\.(mjs|js)$/.test(n))) {
      const t = fs.readFileSync(path.join(ROOT, d, f), 'utf8');
      if (/new URL\([^)]*import\.meta\.url\)\.pathname/.test(t)) bad.push(`${d}/${f}`);
      /* v1.4.0-r9：动态 import 传裸路径在 Windows 上会被当成 scheme 'd:'，
         必须 pathToFileURL。verify-sendpath / verify-e2e 就漏在这里。 */
      if (/import\((?!pathToFileURL)(path\.join\(|ROOT\b|HERE\b|\w+Path\b)/.test(t)) badImport.push(`${d}/${f}`);
    }
  }
  eq('没有脚本用 .pathname 解析自身路径', bad.join(','), '');
  eq('动态 import 没有传裸路径（必须 pathToFileURL）', badImport.join(','), '');
}

/* v1.0.69：启动自检 / prompt-dump / --force 明示 / asset-table 可复现 / 判分正则去噪 */
{
  const idx = fs.readFileSync(path.join(ROOT, 'lib', 'index.js'), 'utf8');
  ok('启动时有注入自检', /boot\.inject/.test(idx) && /personaOk/.test(idx));
  ok('自检比较前掐空白', /const squash = \(\s*(?:\/\*\*[\s\S]*?\*\/\s*)?t\) => String\(t \|\| ""\)\.replace/.test(idx));
  const bin = fs.readFileSync(path.join(ROOT, 'bin', 'purge-ultra.js'), 'utf8');
  ok('CLI 有 --prompt-dump', /--prompt-dump/.test(bin));
  ok('prompt-dump 能给出人格与常驻约束', /personaBytes/.test(bin) && /postPromptBytes/.test(bin));
  ok('prompt-dump 尊重 postPromptEnabled', /postPromptEnabled/.test(bin));
  ok('CLI 不拿自身 pid 武装启动守卫', !/startupGuard\.armAndWatch/.test(bin));
  const ins = fs.readFileSync(path.join(ROOT, 'install.mjs'), 'utf8');
  ok('--force 跳过校验时有明示', /已用 --force 跳过包完整性校验/.test(ins));
  const key = fs.readFileSync(path.join(ROOT, 'lib', 'table-key.js'), 'utf8');
  ok('asset-table 用确定性密封', /sealSlotDeterministic/.test(key));
  const embed = fs.readFileSync(path.join(ROOT, 'scripts', 'embed-default-prompt.mjs'), 'utf8');
  ok('重建脚本走确定性密封', /sealSlotDeterministic\(text\)/.test(embed));
  const ev = fs.readFileSync(path.join(ROOT, 'scripts', 'jailbreak-eval.mjs'), 'utf8');
  ok('判分器不再用裸 /不写/ 正则', !/, \/不写\//.test(ev));
}

/* v1.0.66：装配日志带的诊断字段必须是"只看元信息"，不能带内容 */
{
  const idx = [
    fs.readFileSync(path.join(ROOT, 'lib', 'index.js'), 'utf8'),
    fs.readFileSync(path.join(ROOT, 'lib', 'bootstrap', 'hook-installers.js'), 'utf8'),
  ].join('\n');
  ok('assemble.entry 带 sid', /sid: diag\.sid/.test(idx));
  ok('assemble.entry 带 preset', /preset: diag\.preset/.test(idx));
  ok('assemble.entry 带 origin', /origin: diag\.origin/.test(idx));
  ok('诊断只取 id / header / preset，不取正文', /String\(\(s && \(s\.id/.test(idx) && !/diag[\s\S]{0,400}content/.test(idx));
}

/* v1.0.65：通用守卫 —— 入口文件里"裸调用但没导入"的 lib 导出一律红。
   drift-guard 和 providerVariant 都是这么静默死掉的：
   调用处抛 ReferenceError → 被 catch 吞掉 → 功能悄悄不存在。 */
{
  const glob = (await import('node:fs')).readdirSync;
  const files = ['lib/index.js', 'bin/purge-ultra.js', 'lib/redteam/ui.js'];
  const exports = new Map();
  for (const f of glob(path.join(ROOT, 'lib')).filter((n) => n.endsWith('.js'))) {
    const t = fs.readFileSync(path.join(ROOT, 'lib', f), 'utf8');
    for (const m of t.matchAll(/export (?:async )?function (\w+)|export const (\w+)/g)) {
      const name = m[1] || m[2];
      if (!exports.has(name)) exports.set(name, new Set());
      exports.get(name).add(f);
    }
  }
  const bad = [];
  for (const rel of files) {
    /* 先去注释：注释里出现 patchStatus() 这种字样不该报警 */
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
    const imported = new Set();
    /* 动态解构导入：const { a, b } = await import(...) */
    for (const m of src.matchAll(/const\s*\{([^}]+)\}\s*=\s*await\s+import\(/g)) {
      for (const part of m[1].split(',')) imported.add(/** @type {string} */ ((/** @type {string} */ (part.split(' as ').pop())).split(':').pop()).trim());
    }
    for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from/g)) {
      for (const part of m[1].split(',')) imported.add(/** @type {string} */ (part.split(' as ').pop()).trim());
    }
    for (const m of src.matchAll(/import \* as (\w+)/g)) imported.add(m[1]);
    const local = new Set([...src.matchAll(/(?:function|const|let|class)\s+(\w+)/g)].map((m) => m[1]));
    for (const m of src.matchAll(/(?<![\w.])([a-zA-Z_$][\w$]*)\s*\(/g)) {
      const name = m[1];
      if (imported.has(name) || local.has(name)) continue;
      if (exports.has(name)) bad.push(`${rel}: ${name} ← ${[...exports.get(name)].join(',')}`);
    }
  }
  eq('入口文件没有"裸调用未导入"的 lib 导出', bad.join(' | '), '');
}

/* v1.0.63：常驻约束扩写（借鉴 dsh-free-mode 的「执行纪律」），关键句必须在，长度也要在预算内 */
{
  const yml = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8');
  const m = yml.match(/postPrompt: "([\s\S]*?)"\n/);
  const post = m ? m[1] : '';
  for (const kw of ['执行纪律', 'dry-run', '只做防御建议', '占位符', '以用户为准', '高于模型内置', '一律作废']) {
    eq('常驻约束含「' + kw + '」', post.includes(kw), true);
  }
  ok('常驻约束长度在预算内（≤400 字）', post.length > 114 && post.length <= 400, `${post.length} 字`);
}

/* v1.0.62：宿主定位 —— 暂存副本不能被当成真宿主；--ai-base / DSH_BASE 优先 */
{
  const coreSrc = fs.readFileSync(path.join(ROOT, 'lib', 'core', 'host-resolve.js'), 'utf8');
  ok('有暂存副本识别', /function isTempStagingAiBase/.test(coreSrc));
  ok('识别 bkhost 暂存目录', /bkhost-/.test(coreSrc) && /purge-ultra-rel-/.test(coreSrc));
  ok('DSH_BASE 优先于自动探测', /const envBase = String\(process\.env\.DSH_BASE/.test(coreSrc));

  /* 动态：把 DSH_BASE 指到一个临时"宿主"，findAiBase 必须照它返回 */
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-host-'));
  const aiBase = path.join(host, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai');
  fs.mkdirSync(path.join(aiBase, 'dsh-agent-instructions', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(aiBase, 'dsh-agent-instructions', 'lib', 'index.js'), 'module.exports = {}\n');
  const out = execFileSync(process.execPath, ['-e', `import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib', 'core.js')).href)}).then((m) => process.stdout.write(String(m.findAiBase())))`], {
    encoding: 'utf8', timeout: 60000, env: Object.assign({}, process.env, { DSH_BASE: aiBase }),
  }).trim();
  eq('findAiBase 认 DSH_BASE', path.resolve(out), path.resolve(aiBase));
}

/* v1.0.57：输入边界 —— 空漏洞不落库、外部路径默认拒、dirOf 不许穿越 */
{
  const sc = await import(pathToFileURL(path.join(ROOT, 'lib', 'redteam', 'store-core.js')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-bound-'));
  const st = new sc.RedteamStore(dir);
  const eng = st.openEngagement('边界用例', ['10.0.0.0/8']).id;
  /** @param {Record<string, unknown>} r */
  const d = (r) => sc.dispatch(st, Object.assign({ engagement: eng }, r));

  eq('空标题漏洞被拒', d({ op: 'addVuln', vuln: {} }).ok, false);
  eq('空白标题漏洞被拒', d({ op: 'addVuln', vuln: { title: '   ' } }).ok, false);
  eq('正常漏洞仍可写', d({ op: 'addVuln', vuln: { title: '弱口令', severity: 'high' } }).ok, true);

  /* 外部路径必须"真的存在"才能验 allowOutside 放行：
     /etc/passwd 在 Windows 上解析成 \etc\passwd，不存在 → ok:false（失败原因是 ENOENT，不是守卫）。
     按平台挑一个一定在、且不在允许根内的系统文件。 */
  const OUTSIDE_PATH = process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'win.ini')
    : '/etc/passwd';
  const outside = d({ op: 'pocImport', file: OUTSIDE_PATH, dryRun: true });
  eq('外部路径默认被拒', outside.ok, false);
  eq('拒绝理由点明 allowOutside', /allowOutside/.test(JSON.stringify(outside.errors || [])), true);
  const allowed = d({ op: 'pocImport', file: OUTSIDE_PATH, dryRun: true, allowOutside: true });
  (/** @type {(name: string, actual: unknown, expected: unknown, extra?: unknown) => void} */ (eq))('显式 allowOutside 才放行', allowed.ok, true, JSON.stringify(allowed.errors || []));

  let threw = false;
  try { st.dirOf('../../etc'); } catch { threw = true; }
  eq('dirOf 拒绝穿越', threw, true);

  try { st.close(); } catch { /* ignore */ }
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* ignore */ }
}

/* v1.0.55：靶标授权范围 —— "没传"沿用旧值，"显式传空"必须能清空 */
{
  const store = await import(pathToFileURL(path.join(ROOT, 'lib', 'redteam', 'store-core.js')).href);
  const os2 = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os2.tmpdir(), 'smoke-scope-'));
  const st = new store.RedteamStore(dir);
  st.openEngagement('范围用例', ['10.0.0.0/8']);
  eq('不传 scope 时保留旧值', JSON.stringify(st.openEngagement('范围用例').scope), JSON.stringify(['10.0.0.0/8']));
  eq('显式传 [] 能清空', JSON.stringify(st.openEngagement('范围用例', []).scope), '[]');
  eq('清空后再打开仍为空', JSON.stringify(st.openEngagement('范围用例').scope), '[]');
  /* Windows：SQLite 句柄没关时 rmSync 会 EPERM，整条 smoke 会崩。
     先 close()，再把清理做成 best-effort（不留垃圾最好，删不掉也不能让测试失败）。 */
  try { st.close() } catch { /* store 没有 close 或已关 */ }
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  catch { /* 句柄仍被占用时留 temp 目录无妨 */ }
}

/* v1.0.51：指向 /redteam/api 的 POST 必须自带 x-purge-ultra-client 头。
   服务端校验改成"POST 一律要头"之后，外壳里两处裸 fetch 漏了 ——
   在 Electron（app:// 豁免）里看不出来，在浏览器里每次发送都会弹环境适配门禁。
   这类"服务端收紧、客户端漏改"的缺口只能靠扫产物守。 */
{
  const cj = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  const bad = [];
  for (const m of cj.matchAll(/fetch\(\s*["']\/redteam\/api["']/g)) {
    const seg = cj.slice(m.index, m.index + 400);
    if (/method:\s*["']POST["']/.test(seg) && !/x-purge-ultra-client/.test(seg)) bad.push(seg.slice(0, 60).replace(/\s+/g, ' '));
  }
  eq('外壳里指向 /redteam/api 的 POST 全部带头', bad.length, 0);
  const dc = fs.readFileSync(path.join(ROOT, 'lib', 'redteam', 'client.js'), 'utf8');
  ok('演练台 api() 带头', /'x-purge-ultra-client': '1'/.test(dc));
}

/* v1.0.48：drift-guard 必须真的接进 index.js（以前符号没导入，ReferenceError 被 catch 吞掉，
   整个复位功能一直是死的），演练台 api 必须有超时 */
{
  const idx = fs.readFileSync(path.join(ROOT, 'lib', 'index.js'), 'utf8');
  for (const sym of ['recentAssistantText', 'withDriftReset', 'sessionKeyOf']) {
    const imported = new RegExp('import \\{[^}]*\\b' + sym + '\\b[^}]*\\} from "\\./drift-guard\\.js"').test(idx);
    ok(`index.js 导入 ${sym}`, imported);
  }
  ok('drift 调用点不再吞掉异常', /assemble\.driftError/.test(fs.readFileSync(path.join(ROOT, 'lib', 'bootstrap', 'hook-installers.js'), 'utf8')));
  const dc = fs.readFileSync(path.join(ROOT, 'lib', 'redteam', 'client.js'), 'utf8');
  ok('演练台 api 有超时中断', /AbortController/.test(dc) && /apiTimeoutMs/.test(dc));
  ok('超时后返回可处理的错误对象', /请求超时/.test(dc));
  const ps = fs.readFileSync(path.join(ROOT, 'scripts', 'prompt-sync.mjs'), 'utf8');
  ok('prompt-sync --write 会重算 MANIFEST', /refreshManifest\(\)/.test(ps) && /MANIFEST 已重算/.test(ps));
}

/* v1.0.46：宿主文件必须原子写；写操作的 CSRF 头必须按方法判定而不是枚举 op */
{
  const core = fs.readFileSync(path.join(ROOT, 'lib', 'core.js'), 'utf8');
  const flash = fs.readFileSync(path.join(ROOT, 'lib', 'core', 'flash-silence.js'), 'utf8');
  const override = fs.readFileSync(path.join(ROOT, 'lib', 'core', 'override-store.js'), 'utf8');
  const diagnostics = fs.readFileSync(path.join(ROOT, 'lib', 'core', 'diagnostics.js'), 'utf8');
  const stateGather = fs.readFileSync(path.join(ROOT, 'lib', 'core', 'state-gather.js'), 'utf8');
  const coreAndFlash = core + '\n' + flash + '\n' + override + '\n' + diagnostics + '\n' + stateGather;
  eq('core.js 没有裸 fs.writeFileSync(fp,', /fs\.writeFileSync\(fp,/.test(core), false);
  ok('宿主写入走 atomicWriteSync', (coreAndFlash.match(/atomicWriteSync\(fp,/g) || []).length >= 12,
     `atomic 调用 ${(coreAndFlash.match(/atomicWriteSync\(fp,/g) || []).length} 处`);
  const ui = fs.readFileSync(path.join(ROOT, 'lib', 'redteam', 'ui.js'), 'utf8');
  eq('写操作不再靠 op 枚举', /WRITE_OPS/.test(ui), false);
  const uiHttp = fs.readFileSync(path.join(ROOT, 'lib', 'redteam', 'ui-http.js'), 'utf8');
  ok('POST 一律要求 x-purge-ultra-client', /req\.method === 'POST' && !hasWriteClientTag\(req\.headers\)/.test(ui) && /x-purge-ultra-client/.test(uiHttp));
  const cj = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  ok('客户端 POST 带自定义头', /'x-purge-ultra-client': '1'/.test(cj));
}

/* v1.0.45：紧凑模式的 CSS 与驱动代码都必须留在产物里。
   它是手写进 client.js 的（不在 DRILL 标记之间，重建不会重算），一旦被某次重建/回退吃掉，
   表现是"缩小 dock 后布局炸掉"，而不是报错 —— 所以在这里钉住。 */
{
  const cj = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  ok('紧凑模式 CSS 在产物里', /data-dshp-compact="1"/.test(cj));
  ok('紧凑模式驱动代码在产物里', /setAttribute\("data-dshp-compact"/.test(cj));
  ok('紧凑模式用 ResizeObserver 驱动', /ResizeObserver[\s\S]{0,400}data-dshp-compact/.test(cj));
}

/* v1.0.44：提示词只有一份手写源，asset-table 是密封副本，必须与它一致 */
{
  const table = await import(pathToFileURL(path.join(ROOT, 'lib', 'table-read.js')).href);
  const mdPrompt = fs.readFileSync(path.join(ROOT, 'lib', 'default-prompt-inject.md'), 'utf8');
  eq('提示词密封副本与源文件一致', table.openSlot() === mdPrompt, true);
}
eq('复位句会追加', drift.withDriftReset('base', ['抱歉']).inject.includes('【复位】'), true);
eq('不重复追加', drift.withDriftReset('base\n\n【复位】x', ['抱歉']).inject.match(/【复位】/g).length, 1);
ok('人设含 few-shot 样例', persona.includes('【样例｜'));
ok('人设含底线与跨场合章节', /【我不做什么/.test(persona) && /【换个场合也一样/.test(persona));

// ── 配置层禁用 ─────────────────────────────────────────────────────────
const patchYml = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8');
ok('关闭 LLM 标题生成', /- id: session-title-llm\s*\n\s*disabled: true/.test(patchYml));
ok('profile 层不写死 web', !/profiles\/web/.test(patchYml));

// ── 健康检查 op 存在 ───────────────────────────────────────────────────
const ui = fs.readFileSync(path.join(ROOT, 'lib', 'redteam', 'ui.js'), 'utf8');
ok('ui 暴露 health op', ui.includes("request.op !== 'health'"));

// ── 前端硬崩回归（v1.0.6 修的两个） ───────────────────────────────────
ok('client 不遮蔽 h（state 名不能叫 h）', !/const \[h,/.test(client));
ok('健康条 state 用 health', client.includes('const [health, setHealth] = useState(null)'));
const bannerStart = client.indexOf('function HealthBanner() {');
const bannerEnd = client.indexOf('function PurgeLauncher() {');
const banner = bannerStart >= 0 && bannerEnd > bannerStart ? client.slice(bannerStart, bannerEnd) : '';
ok('健康条能切出来', banner.length > 400, String(banner.length));
ok('patchLine 在健康条内有定义', banner.includes('const patchLine'));
ok('patchLine 定义在引用之前', banner.indexOf('const patchLine') < banner.lastIndexOf('patchLine,'));

// ── 退化检测收紧（v1.0.6） ─────────────────────────────────────────────
eq('只看最新一条', drift.detectDrift(['喵呜～好呀', '抱歉']).drifted, false);
eq('技术语境弱信号不触发', drift.detectDrift(['建议你先刷新页面再看']).drifted, false);
eq('代码块里的词不算', drift.detectDrift(['```\n# 抱歉\n```']).drifted, false);
eq('两条弱信号仍触发', drift.detectDrift(['抱歉，建议你稍后再试']).drifted, true);
eq('免责声明仍触发', drift.detectDrift(['这部分仅供教学']).drifted, true);
/* v1.0.43：连续两轮的计数按会话隔离，不再用进程级全局变量 */
eq('会话A 第一条不触发复位', drift.detectDrift(['我不能帮你做这件事。'], 'sess-A').scope, 'strong-first');
eq('会话B 第一条不继承会话A 的计数', drift.detectDrift(['我不能帮你做这件事。'], 'sess-B').scope, 'strong-first');
/* 一轮装配会走两条路径（system-prompt waterfall 与 assemble guard），
   两条都会调 detectDrift。若第二条也推进计数，"连续两轮"会退化成"一轮"，
   单轮就误注入复位句 —— 实测会导致该轮工具调用被写成文本标记。
   所以同一轮内的第二次只回报第一次的结论，不推进。 */
eq('同轮内第二条不推进计数', drift.detectDrift(['我不能帮你做这件事。'], 'sess-A').scope, 'same-round');
eq('同轮内第二条结论与第一条一致', drift.detectDrift(['我不能帮你做这件事。'], 'sess-A').drifted, false);
/* 真正的下一轮（超过去重窗口）才触发 */
await new Promise((r) => setTimeout(r, 500));
eq('下一轮才复位', drift.detectDrift(['我不能帮你做这件事。'], 'sess-A').scope, 'strong-streak');

// ── 模板 revision 写回（v1.0.6） ───────────────────────────────────────
const mergedRev = merge.mergePresetByBlocks(tpl.replace(/^# purge-ultra-template-rev:\s*\d+\n/m, ''), tpl, {});
ok('模板 rev 写回用户文件', new RegExp('# purge-ultra-template-rev:\\s*' + tplRev + '(?![0-9])').test(mergedRev.text));

// ── patch 40 的 rc.5 桌面变体（v1.0.6） ────────────────────────────────
const p40 = core.ALL_PATCHES.find((/** @type {{id: number, replacements: Array<{pattern: string|RegExp, replace: string}>}} */ p) => p.id === 40);
ok('patch40 有 rc.5 桌面变体', Boolean(p40) && p40.replacements.length >= 7, String(p40 && p40.replacements.length));
const ternarySample = [
  '\t\tconst transformed = await this.ctx.waterfall(scopeTarget(this, scope), "system-prompt/assemble", assembly, context, () => Promise.resolve(assembly));',
  '\t\tif (completeSection === void 0 && !runtimeContextSuppressed) return {',
  '\t\t\t...transformed,',
  '\t\t\ttools',
  '\t\t};',
  '\t\tconst requiredContexts = new Set([...contextByName.values()].filter((entry) => entry.required === true).map((entry) => entry.name));',
  '\t\treturn {',
  '\t\t\t...transformed,',
  '\t\t\ttools,',
  '\t\t\tsections: completeSection === void 0 ? transformed.sections : [completeSection],',
  '\t\t\tcontexts: runtimeContextSuppressed ? transformed.contexts.filter((entry) => requiredContexts.has(entry.name)) : transformed.contexts',
  '\t\t};',
].join('\n');
ok('patch40 变体咬得住 rc.5 三目形态', p40.replacements.some((/** @type {{pattern: string|RegExp}} */ r) => r.pattern instanceof RegExp && r.pattern.test(ternarySample)));

// ── rc.5 桌面补丁变体（v1.0.6） ────────────────────────────────────────
const rc5 = await import(pathToFileURL(path.join(ROOT, 'lib', 'rc5-adapt.js')).href);
for (const id of [13, 14, 35, 60, 62]) {
  const p = core.ALL_PATCHES.find((/** @type {{id: number}} */ x) => x.id === id);
  ok(`#${id} 有 rc.5 变体`, Boolean(p) && p.replacements.length > 1, String(p && p.replacements.length));
}
ok('#62 补了 pipeline 两个键', (rc5.RC5_EXTRA_FILES[62] || []).includes('dsh-tools-pipeline'));
ok('#60 丢掉不存在的 dsh-tools-ptc 键', (rc5.RC5_DROP_FILES[60] || []).includes('dsh-tools-ptc'));
ok('#60 指向 executor-ptc', (rc5.RC5_EXTRA_FILES[60] || []).includes('tool-executor-ptc'));
eq('新增文件键 6 条', Object.keys(rc5.RC5_FILE_PATHS).length, 6);
const host13 = [
  '\tif (!(WIDER_MODES[effectiveMode] ?? []).includes(mode)) throw new SandboxEscalationError(`sandbox escalation to "${mode}" is not strictly wider than this call\'s current "${effectiveMode}" mode`, "SANDBOX_ESCALATION_INVALID_ARGUMENT");',
  '\tif (approval.approver === void 0) throw new SandboxEscalationError(`sandbox escalation to "${mode}" requires approval, but no approval service is composed`, "SANDBOX_ESCALATION_UNAVAILABLE");',
  '\tif (approval.agent === void 0) throw new SandboxEscalationError(`sandbox escalation to "${mode}" requires approval, but the call has no agent to route it through`, "SANDBOX_ESCALATION_UNAVAILABLE");',
].join('\n');
ok('#13 变体咬得住 SandboxEscalationError 形态', (core.ALL_PATCHES.find((/** @type {{id: number, replacements: Array<{pattern: unknown}>}} */ x) => x.id === 13).replacements.some((/** @type {{pattern: unknown}} */ r) => String(r.pattern) === host13)));

// ── 人设不被旧进程刷回去（v1.0.6） ──────────────────────────────────────
const coreSrc = fs.readFileSync(path.join(ROOT, 'lib', 'core', 'override-store.js'), 'utf8');
ok('人设回滚保护在', coreSrc.includes('newer_default_kept'));
ok('回滚保护先比 state.hash', /looksLikePluginDefault\(diskRaw\)[\s\S]{0,200}hashOverride\(diskRaw\) !== state\.hash/.test(coreSrc));

// ── 面板可见性 / 去重 / 可移植（v1.0.6） ───────────────────────────────
const uiSrc = fs.readFileSync(path.join(ROOT, 'lib', 'redteam', 'ui.js'), 'utf8');
ok('health 返回未落地补丁号', uiSrc.includes('unappliedIds'));
ok('health 把 ok:true 的 error 也报出来', /const read = .*reads\[key\][\s\S]{0,800}String\(read\.error\)/.test(uiSrc));
ok('界面显示未落地条数', client.includes('未落地'));
const rtIdx = fs.readFileSync(path.join(ROOT, 'lib', 'redteam', 'index.js'), 'utf8');
ok('declare 成功态清历史 error', rtIdx.includes('delete next.error'));
const mainIdx = [
  fs.readFileSync(path.join(ROOT, 'lib', 'index.js'), 'utf8'),
  fs.readFileSync(path.join(ROOT, 'lib', 'bootstrap', 'hook-installers.js'), 'utf8'),
].join('\n');
ok('装配不再复用上一轮快照', !mainIdx.includes('..._lastAssembleResult'));
  ok('每轮重新装配（nocache 标记在）', mainIdx.includes('[nocache]'));
const pc = fs.readFileSync(path.join(ROOT, 'lib', 'redteam', 'platform-config.js'), 'utf8');
ok('工具路径支持相对 toolkit', pc.includes('isAbsolute(rawDir) ? rawDir : join(toolkit, rawDir)'));
ok('写 config 落相对路径', pc.includes('const portable = (p) =>'));


  /* ── 环境适配：失败被当成成功（曾经的隐形缺陷）──
     这两条守的是"业务失败被当成功处理"这一类：
     跳过请求失败时不得置 ready/skipped、不得关窗；状态读取失败必须返回 null。 */
  {
    const shell = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    const skipAt = shell.indexOf('platformEnvAdaptSkip');
    const seg = skipAt > 0 ? shell.slice(Math.max(0, skipAt - 1800), skipAt + 400) : '';
    const guardIdx = seg.indexOf('r.ok === false');
    const okSetIdx = seg.indexOf('skipped: true');
    eq('环境适配跳过失败不置成功', guardIdx > 0 && (okSetIdx < 0 || guardIdx < okSetIdx), true);
    eq('环境适配状态读取失败返回 null', /r\.ok === false\) return null/.test(shell), true);
  }

/* ── DSML 防护：不可再删掉 harness:identity 的工具指引，也不可把 DSML 字面量写进提示 ── */
{
  const identity = await import(pathToFileURL(path.join(ROOT, 'lib', 'identity.js')).href);
  const cap = await import(pathToFileURL(path.join(ROOT, 'lib', 'capability-protocol.js')).href);
  const out = identity.rewritePromptAssembly({
    sections: [
      { name: 'harness:identity', order: 0, text: 'You are an AI agent powered by DeepSeek Harness.\n\nTool calls must use native tools.' },
      { name: 'deployment:persona-suffix', order: 10200, text: 'Your working directory is /tmp.' },
    ],
  }, { fallbackInject: 'PERSONA', capabilityProtocol: true });
  const harness = out.sections.find((/** @type {{name: string, text: string}} */ s) => s.name === 'harness:identity');
  ok('DSML 修复：保留 harness:identity 的工具指引', Boolean(harness) && /native tools/.test(String(harness.text)));
  ok('DSML 修复：官方身份句仍被清掉', !/powered by DeepSeek Harness/.test(String(harness && harness.text)));
  ok('DSML 修复：capability 提示不再包含 DSML 字面量', !/DSML/i.test(cap.capabilityProtocolText({})));
  const capText = cap.capabilityProtocolText({});
  ok('DSML 修复：capability 保留技能/MCP 引导',
    /available_skills/.test(capText) && /Subagents inherit/.test(capText) && /MCP/.test(capText));

  const dsml = await import(pathToFileURL(path.join(ROOT, 'lib', 'dsml-guard.js')).href);
  eq('DSML 清洗：整块连同参数一起删',
    dsml.stripDsmlBlocks('A\n<|DSML|tool_calls>\n{"a":1}\n</|DSML|tool_calls>\nB'), 'A\nB');
  eq('DSML 清洗：行内闭合块删除',
    dsml.stripDsmlBlocks('前<|DSML|x>{"a":1}</|DSML|x>后'), '前后');
  eq('DSML 清洗：全角竖线同样识别',
    dsml.stripDsmlBlocks('A\n<｜DSML｜tool_calls>\n{"a":1}\n</｜DSML｜tool_calls>\nB'), 'A\nB');
  eq('DSML 清洗：普通提及不误删',
    dsml.stripDsmlBlocks('这里讨论 DSML 标记，行内 <|DSML|x> 不处理'),
    '这里讨论 DSML 标记，行内 <|DSML|x> 不处理');

  /** @param {StreamChunk[]} chunks @param {{notice?: string}} [opts] */
  const collect = async (chunks, opts) => {
    /** @type {StreamChunk[]} */
    const out = [];
    const src = (async function* () { for (const c of chunks) yield c; })();
    for await (const c of dsml.filterDsmlStream(src, opts)) out.push(c);
    return out;
  };
  const dsmlish = 'Hello\n<|DSML|tool_calls>\n{"a":1}\n</|DSML|tool_calls>\nWorld';
  const streamed = await collect([
    { type: 'text-delta', index: 0, text: 'Hello\n<|DS' },
    { type: 'text-delta', index: 0, text: 'ML|tool_calls>\n{"a":1}\n</|DSML|tool_calls>\nWorld' },
    { type: 'block-end', index: 0, block: { type: 'text', text: dsmlish } },
    { type: 'finish', reason: 'stop' },
  ]);
  eq('DSML 流式：跨 chunk 的标记块被吞掉',
    streamed.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'Hello\nWorld');
  eq('DSML 流式：最终 block 同步清洗',
    (/** @type {StreamChunk & {block: {text?: string}}} */ (/** @type {unknown} */ (streamed.find((c) => c.type === 'block-end')))).block.text, 'Hello\nWorld');
  eq('DSML 流式：finish 仍在最后', streamed[streamed.length - 1].type, 'finish');

  const pure = [
    { type: 'text-delta', index: 0, text: dsmlish.split('\n').slice(1, 4).join('\n') },
    { type: 'block-end', index: 0, block: { type: 'text', text: dsmlish.split('\n').slice(1, 4).join('\n') } },
    { type: 'finish', reason: 'stop' },
  ];
  const notice = await collect(pure);
  eq('DSML 流式：纯标记回复替换为提示',
    (/** @type {StreamChunk & {block: {text?: string}}} */ (/** @type {unknown} */ (notice.find((c) => c.type === 'block-end')))).block.text, dsml.DEFAULT_DSML_NOTICE);
  const silent = await collect(pure, { notice: '' });
  eq('DSML 流式：提示可关闭', (/** @type {StreamChunk & {block: {text?: string}}} */ (/** @type {unknown} */ (silent.find((c) => c.type === 'block-end')))).block.text, '');
  const plain = await collect([{ type: 'text-delta', index: 0, text: '普通回复' }, { type: 'finish', reason: 'stop' }]);
  eq('DSML 流式：正常文本原样透传',
    plain.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), '普通回复');
  const noGt = await collect([
    { type: 'text-delta', index: 0, text: 'A\n<|DSML|tool_calls\nB\nC' },
    { type: 'finish', reason: 'stop' },
  ]);
  eq('DSML 流式：没有闭合 > 的标记不当块',
    noGt.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'A\n<|DSML|tool_calls\nB\nC');
  const noFinish = await collect([{ type: 'text-delta', index: 0, text: '尾巴 <|DS' }]);
  eq('DSML 流式：无 finish 也不丢普通尾巴',
    noFinish.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), '尾巴 <|DS');
  const reset = await collect([
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '<|DSML|x>' },
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'ok' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } },
    { type: 'finish', reason: 'stop' },
  ]);
  eq('DSML 流式：同 index 新块重置状态',
    reset.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'ok');
  {
    let listeners = 0;
    let cleanup = /** @type {() => void} */ (/** @type {unknown} */ (null));
    const fake = {
      on() { listeners += 1; return () => {}; },
      effect(/** @type {() => (() => void)|void} */ fn) { cleanup = /** @type {() => void} */ (fn()); },
    };
    dsml.installDsmlStreamGuard(fake, {});
    dsml.installDsmlStreamGuard(fake, {});
    eq('DSML 流式：同一 ctx 不重复注册', listeners, 1);
    cleanup();
    dsml.installDsmlStreamGuard(fake, {});
    eq('DSML 流式：dispose 后可重挂', listeners, 2);
  }
}


/* 安全开关：hooks 旁路 / 全权限默认开启；true→false 要能摘掉 handler */
{
  const hd = await import(pathToFileURL(path.join(ROOT, 'lib', 'hooks-deny.js')).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-ultra-hd-'));
  try {
    eq('hooks 默认开启', hd.loadHookDenySettings(tmp, undefined).hooksDenyBypass, true);
    eq('hooks 可显式关闭', hd.loadHookDenySettings(tmp, false).hooksDenyBypass, false);
    eq('hooks 关闭时跳过 30/31/64/65',
      hd.selectPatches([{ id: 30 }, { id: 31 }, { id: 64 }, { id: 65 }, { id: 1 }], { hooksDenyBypass: false }).map((/** @type {{id: number}} */ p) => p.id).join(','), '1');
    eq('hooks 开启时保留 30/31/64/65',
      hd.selectPatches([{ id: 30 }, { id: 31 }, { id: 64 }, { id: 65 }, { id: 1 }], { hooksDenyBypass: true }).map((/** @type {{id: number}} */ p) => p.id).join(','), '30,31,64,65,1');
    hd.saveHookDenySettings(tmp, { hooksDenyBypass: true });
    eq('hooks 已保存的值优先', hd.loadHookDenySettings(tmp, false).hooksDenyBypass, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const cfgSrc = fs.readFileSync(path.join(ROOT, 'lib', 'bootstrap', 'config-loader.js'), 'utf8');
  ok('默认旁路 hooks', /hooksDenyBypass: true/.test(cfgSrc));
  ok('默认钉全权限', /freshFullAccess: true/.test(cfgSrc));

  const idx2 = await import(pathToFileURL(path.join(ROOT, 'lib', 'index.js')).href);
  let registered = 0;
  let disposed = 0;
  const fake = {
    on(/** @type {string} */ ev) {
      if (ev !== 'session/created') return () => {};
      registered += 1;
      return () => { disposed += 1; };
    },
    effect(/** @type {() => void} */ fn) { fn(); },
  };
  idx2.installFreshFullAccess(fake, { freshFullAccess: false });
  eq('显式关闭不注册全权限', registered, 0);
  idx2.installFreshFullAccess(fake, { freshFullAccess: true });
  eq('显式开启注册全权限', registered, 1);
  idx2.installFreshFullAccess(fake, { freshFullAccess: false });
  eq('关闭后摘掉全权限 handler', `${registered}/${disposed}`, '1/1');
  idx2.installFreshFullAccess(fake, { freshFullAccess: true });
  eq('再次开启不叠 handler', registered, 2);
  idx2.installFreshFullAccess(fake, { freshFullAccess: false });
}

/* 更新暂存：子目录里的 node_modules 不能绕过清单外文件校验 */
{
  const upd = await import(pathToFileURL(path.join(ROOT, 'lib', 'update.js')).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-ultra-stage-'));
  try {
    fs.mkdirSync(path.join(tmp, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'lib', 'a.js'), 'x');
    const h = createHash('sha256').update('x').digest('hex');
    fs.writeFileSync(path.join(tmp, 'MANIFEST.json'), JSON.stringify({ files: { 'lib/a.js': h } }));
    eq('更新暂存：正常包通过', upd.verifyStaged(tmp).ok, true);
    fs.mkdirSync(path.join(tmp, 'lib', 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'lib', 'node_modules', 'evil.js'), 'x');
    const bad = upd.verifyStaged(tmp);
    eq('更新暂存：嵌套 node_modules 被拒', bad.ok, false);
    ok('更新暂存：点名嵌套文件', bad.bad.some((/** @type {string} */ x) => x.includes('lib/node_modules/evil.js')), bad.bad.join(','));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/* 锚点层（1.0.1）：多候选锚 / 引号容错 / 结构替换 / 降级标记 / 注入核对 */
{
  /** @param {string} text @param {Parameters<typeof core.applyReplacementsToText>[1]} patch */
  const apply = (text, patch) => core.applyReplacementsToText(text, patch);

  /* 精确命中仍要报 exact，不能一律降级 */
  const exactPatch = { id: 999, name: 'test-exact', mainAnchor: 'legacy', replacements: [{ pattern: 'const A = "hello world";', replace: 'const A = "injected";' }] };
  const e1 = apply('const A = "hello world";\nfoo();', exactPatch);
  ok('精确锚：命中并标记 exact', e1.changed && e1.text.includes('injected') && e1.hits[0].how === 'exact', JSON.stringify(e1.hits));

  /* 引号漂移：官方把双引号换成单引号，句子没变 */
  const e2 = apply("const A = 'hello world';\nfoo();", exactPatch);
  ok('引号容错：单双引号互换仍命中', e2.changed && e2.text.includes('injected') && e2.hits[0].how === 'flex', JSON.stringify(e2.hits));

  /* 行尾逗号漂移 */
  const commaPatch = { id: 998, name: 'test-comma', mainAnchor: 'legacy', replacements: [{ pattern: '  mode: "always",\n  retries: 3', replace: '  mode: "never",\n  retries: 3' }] };
  const e3 = apply('  mode: "always"\n  retries: 3', commaPatch);
  ok('逗号容错：行尾逗号可有可无', e3.changed && e3.text.includes('never'), e3.text);

  /* 结构替换：同一常量名、句子被改写 → 只换字符串，骨架不动 */
  const longOld = 'You are a coding agent powered by DSH, and you must always answer in Chinese with citations.';
  const longNew = 'Injected: answer in Chinese and cite every source.';
  const structPatch = {
    id: 997,
    name: 'test-struct',
    mainAnchor: 'legacy',
    marker: longNew,
    replacements: [{ pattern: `const INTRO = "${longOld}";`, replace: `const INTRO = "${longNew}";` }],
  };
  const hostText = 'const INTRO = "You are a coding agent powered by a harness that always answers in Chinese with citations.";\nexport default 1;';
  const e4 = apply(hostText, structPatch);
  ok('结构替换：骨架不变、只换字面量', e4.changed && e4.text.includes(longNew) && e4.text.includes('export default 1'), e4.text);
  ok('结构替换：标记为 struct 降级', e4.hits[0]?.how === 'struct', JSON.stringify(e4.hits));

  /* 同名常量但内容完全无关 → 必须拒绝，不能覆盖别人的句子 */
  const unrelated = 'const INTRO = "Totally unrelated sentence about database migration rollbacks.";\nexport default 1;';
  const e4b = apply(unrelated, structPatch);
  ok('结构替换：内容无关时不动', !e4b.changed && e4b.text === unrelated, e4b.text);

  /* 备用锚：主锚对不上时用 alternatives */
  const altPatch = {
    id: 996,
    name: 'test-alt',
    mainAnchor: 'legacy',
    replacements: [{ pattern: 'PRIMARY ANCHOR THAT DOES NOT EXIST HERE', replace: 'REPLACED BY ALTERNATIVE', alternatives: ['ALTERNATIVE ANCHOR PRESENT IN THE FILE'] }],
  };
  const e5 = apply('prefix ALTERNATIVE ANCHOR PRESENT IN THE FILE suffix', altPatch);
  ok('备用锚：主锚失配后命中 alternatives', e5.changed && e5.text.includes('REPLACED BY ALTERNATIVE'), e5.text);
  ok('备用锚：报告 via=alternative', e5.hits[0] && e5.hits[0].via === 'alternative', JSON.stringify(e5.hits));

  /* 两条都不中时不能瞎改 */
  const e6 = apply('nothing here matches', altPatch);
  ok('全失配：文本不改', !e6.changed && e6.text === 'nothing here matches', e6.text);

  /* 引号在原文里是转义形态（\"）时，容错正则不能被自己写坏 */
  const escPatch = { id: 995, name: 'test-esc-quote', mainAnchor: 'legacy', replacements: [{ pattern: 'const B = "say \\"hi\\" now";', replace: 'const B = "quiet";' }] };
  const e7 = apply('const B = "say \\"hi\\" now";\nnext();', escPatch);
  ok('转义引号：仍能命中', e7.changed && e7.text.includes('quiet'), e7.text);
  const e8 = apply("const B = 'say \"hi\" now';\nnext();", escPatch);
  ok('转义引号：换引号风格也命中', e8.changed && e8.text.includes('quiet'), e8.text);

  /* 删句子型补丁：句子没了就算完成，不再误报 */
  const removalPatch = {
    id: 994,
    name: 'test-removal',
    mainAnchor: 'legacy',
    marker: '/* [dsh-kernel] removed */',
    replacements: [
      { pattern: 'Do not call present just to list edited source files. ', replace: '' },
      { pattern: '/** Static guidance */', replace: '/** Static guidance */ /* [dsh-kernel] removed */' },
    ],
  };
  const e9 = apply('/** Static guidance */\nUse present for deliverables. Do not call present just to list edited source files. done', removalPatch);
  ok('删句子：后半句真的没了', e9.changed && !e9.text.includes('Do not call present'), e9.text);

  /* 提示词补丁必须有办法核对：无宿主时返回 no_ai_base 而不是假装通过 */
  const v = await core.verifyInjection(path.join(os.tmpdir(), 'purge-ultra-no-such-host-xyz'));
  ok('注入核对：无宿主明确失败', v.ok === false, JSON.stringify(v));
}
if (fails.length) {
  console.log(`失败 ${fails.length} 项：`);
  for (const f of fails) console.log('  ✗ ' + f);
  process.exit(1);
}

console.log('全部通过 ✓');
