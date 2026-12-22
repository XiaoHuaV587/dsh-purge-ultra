#!/usr/bin/env node
/*
 * E-04 第一阶段只读盘点（任务书 7.2–7.6）：
 *   备份清单 / 文件哈希 / 批次↔补丁映射线索 / 宿主文件 vs 备份比对 /
 *   插件历史版本目录 / 回滚批次可用性 / 官方安装包痕迹。
 * 硬约束：只读生产状态；不重建索引、不覆盖文件、不删历史；
 * 结果只写入独立证据目录。生产索引重建与回滚演练属第三阶段隔离动作，须单独审批。
 */
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/e04-inventory.mjs");
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';

const home = process.env.USERPROFILE || os.homedir();
const bu = path.join(home, '.dsh', 'purge-ultra');
const evidence = 'C:\\Users\\小华\\purge-ultra-backup\\fix-evidence-20261209';
const installRoot = 'D:\\DSH-023\\resources\\app';
const currentAiBase = path.join(installRoot, 'dsh', 'node_modules', '@deepseek-ai');

/** @param {string} p @returns {string|null} */
const sha256 = (p) => {
  try { const h = crypto.createHash('sha256'); h.update(fs.readFileSync(p)); return h.digest('hex').toUpperCase(); }
  catch { return null; }
};
/** @param {string} p */
const normKey = (p) => path.normalize(String(p || '')).replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
/** @param {string} p */
const fileInfo = (p) => {
  if (!p || !fs.existsSync(p)) return null;
  const s = fs.statSync(p);
  return { size: s.size, sha256: sha256(p) };
};

/* ── 1. 备份索引：hosts 分类（Temp 污染根 / 真实宿主根）、条目、bak 存活 ── */
const idxPath = path.join(bu, 'backup-index.json');
const idxRaw = fs.readFileSync(idxPath, 'utf8');
const idx = /** @type {{hosts?:Record<string,Record<string,unknown>>}} */ (JSON.parse(idxRaw));
const currentKey = normKey(currentAiBase);
/** @type {Record<string,unknown>[]} */
const hostsOut = [];
let tempEntries = 0, realEntries = 0, emptyHosts = 0, currentListed = false;

for (const [rawKey, host] of Object.entries(idx.hosts || {})) {
  const nk = normKey(rawKey);
  const isTemp = nk.includes('/temp/');
  const isDev = !isTemp && nk.includes('/dsh-purge-ultra/dsh-go-work/');
  const kind = isTemp ? 'temp' : isDev ? 'dev-workspace' : 'real';
  const hostRecord = /** @type {Record<string,unknown>} */ (host || {});
  const rec = hostRecord.entries && typeof hostRecord.entries === 'object' ? /** @type {Record<string,unknown>} */ (hostRecord.entries) : hostRecord;
  const entries = /** @type {Record<string,unknown>} */ ({});
  let bakMissing = 0;
  for (const [target, e] of Object.entries(rec || {})) {
    if (target === 'updatedAt' || target === 'entries' || target === 'hostVersion') continue;
    const entry = /** @type {{bak?:string,at?:string,centralizedAt?:string}|null} */ (e);
    const bakExists = Boolean(entry && entry.bak && fs.existsSync(entry.bak));
    if (!bakExists) bakMissing += 1;
    entries[target] = { bak: entry && entry.bak || null, at: entry && entry.at || null, centralizedAt: (entry && entry.centralizedAt) || null, bakExists };
  }
  const n = Object.keys(entries).length;
  if (n === 0) emptyHosts += 1;
  if (kind === 'temp') tempEntries += n; else realEntries += n;
  if (normKey(rawKey) === currentKey) currentListed = true;
  hostsOut.push({
    rawKey, kind, isTemp,
    hostVersion: (host && host.hostVersion) || '',
    updatedAt: (host && host.updatedAt) || '',
    entries: n, bakMissing,
    sampleTarget: Object.keys(entries)[0] || null,
  });
}

/* ── 2. 集中备份 backups/0.2.3-alpha.2：扁平名还原 rel，与当前宿主文件 SHA 比对 ── */
const centralDir = path.join(bu, 'backups', '0.2.3-alpha.2');
const baks = [];
const seenRel = new Map();
if (fs.existsSync(centralDir)) {
  for (const f of fs.readdirSync(centralDir)) {
    const fp = path.join(centralDir, f);
    if (!fs.statSync(fp).isFile()) continue;
    const flat = f.replace(/\.bak$/, '');
    const rel = flat.split('__').join('/');
    const relSegments = flat.split('__');
    /* rel 来源：exportHostBackups 优先相对 aiBase；越出 aiBase 才退回 installRoot。
       扁平后按前缀还原：dsh/node_modules/** 与 lib/** 属于 installRoot，
       其余属于 aiBase（@deepseek-ai/<包>/...）。 */
    let target, relBase;
    if (rel.startsWith('dsh/node_modules/')) { target = path.join(installRoot, rel); relBase = 'installRoot'; }
    else if (rel.startsWith('lib/')) { target = path.join(installRoot, rel); relBase = 'installRoot'; }
    else { target = path.join(currentAiBase, rel); relBase = 'aiBase'; }
    const backup = /** @type {{size:number,sha256:string|null}} */ (fileInfo(fp));
    const current = fileInfo(target);
    let status;
    if (!current) status = 'current-missing';
    else if (current.sha256 === backup.sha256) status = 'same-as-current';
    else status = 'differs-from-current';
    const collision = seenRel.has(rel);
    seenRel.set(rel, true);
    baks.push({ backupFile: f, rel, relBase, segments: relSegments, target, backup, current, status, flatNameCollision: collision });
  }
}

/* ── 3. backup-history 批次：来源目标、大小、Temp 判定、批次内文件哈希 ── */
const histDir = path.join(bu, 'backup-history');
const batches = [];
if (fs.existsSync(histDir)) {
  for (const d of fs.readdirSync(histDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const dp = path.join(histDir, d.name);
    const ij = path.join(dp, 'index.json');
    let raw = /** @type {{entries?:Record<string,unknown>,hostVersion?:string}} */ ({});
    try { raw = /** @type {typeof raw} */ (JSON.parse(fs.readFileSync(ij, 'utf8'))); } catch { raw = {}; }
    const entries = raw.entries && typeof raw.entries === 'object' ? raw.entries : /** @type {Record<string,unknown>} */ (raw);
    const targets = Object.entries(entries)
      .filter(([k]) => k !== 'hostVersion' && k !== 'at')
      .map(([t, e]) => {
        const entry = /** @type {{file?:string,at?:string,size?:number}|null} */ (e);
        return { target: t, bak: (entry && entry.file) || null, at: (entry && entry.at) || null, size: (entry && entry.size) ?? null, isTemp: /[\\/]Temp[\\/]/.test(t) };
      });
    const files = [];
    for (const f of fs.readdirSync(dp)) {
      if (f === 'index.json') continue;
      files.push({ file: f, ...fileInfo(path.join(dp, f)) });
    }
    batches.push({
      batch: d.name,
      hostVersion: raw.hostVersion || '',
      tempTargets: targets.filter((x) => x.isTemp).length,
      realTargets: targets.filter((x) => !x.isTemp).length,
      targets, files,
    });
  }
}

/* ── 4. applied-hashes：补丁记录结构与条数（批次↔补丁映射线索） ── */
const appliedHashes = (() => {
  try {
    const ah = JSON.parse(fs.readFileSync(path.join(bu, 'applied-hashes.json'), 'utf8'));
    const hosts = /** @type {Record<string,Record<string,unknown>>} */ (ah.hosts && typeof ah.hosts === 'object' ? ah.hosts : {});
    const hkeys = Object.keys(hosts);
    const perHost = hkeys.map((k) => {
      const h = hosts[k] || {};
      const entries = h.entries && typeof h.entries === 'object' ? h.entries : h;
      const fileKeys = Object.keys(entries).filter((x) => x !== 'hostVersion' && x !== 'updatedAt');
      return { host: k, hostVersion: h.hostVersion || '', fileEntries: fileKeys.length, sample: fileKeys[0] || null };
    });
    return { topKeys: Object.keys(ah), hostCount: hkeys.length, perHost, sample: hkeys[0] ? JSON.stringify(hosts[hkeys[0]]).slice(0, 320) : null };
  } catch (e) { return { note: String(e) }; }
})();

/* ── 5. 官方安装包痕迹（只读记录路径/大小；SHA 校验与解包比对属第三阶段隔离动作） ── */
const installerSearchRoots = [path.join(home, 'Downloads'), 'D:\\'];
/** @param {string} name */
const findInstaller = (name) => {
  for (const r of installerSearchRoots) {
    const p = path.join(r, name);
    if (fs.existsSync(p)) { const s = fs.statSync(p); return { path: p, size: s.size, mtime: new Date(s.mtimeMs).toISOString() }; }
  }
  return null;
};
const installers = ['deepseek-harness-0.2.3-alpha.2-win-x64.exe', 'deepseek-harness-0.2.2-rc.5-win-x64.exe']
  .map((f) => { const loc = findInstaller(f); return { file: f, present: Boolean(loc), ...(loc || {}) }; });

/* ── 6. 插件历史版本目录（完整性未经官方包校验，仅记录目录事实） ── */
const pluginsDir = path.join(home, '.dsh', 'plugins');
const plugins = [];
/** @param {string} dir @param {{files:number,bytes:number}} acc */
const walk = (dir, acc) => {
  for (const x of fs.readdirSync(dir, { withFileTypes: true })) {
    const xp = path.join(dir, x.name);
    if (x.isDirectory()) walk(xp, acc);
    else { acc.files += 1; acc.bytes += fs.statSync(xp).size; }
  }
};
for (const d of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
  if (!d.isDirectory()) continue;
  const dirP = path.join(pluginsDir, d.name);
  let version = '';
  try { version = JSON.parse(fs.readFileSync(path.join(dirP, 'package.json'), 'utf8')).version || ''; } catch { /* 旧目录无包清单 */ }
  const acc = { files: 0, bytes: 0 };
  try { walk(dirP, acc); } catch { /* 忽略 */ }
  plugins.push({ dir: d.name, version, files: acc.files, bytes: acc.bytes, mtime: new Date(fs.statSync(dirP).mtimeMs).toISOString() });
}

const report = {
  generatedAt: new Date().toISOString(),
  scope: 'E-04 stage-1 READ-ONLY inventory; no production index rewritten, no file overwritten, no history deleted',
  host: { installRoot, aiBase: currentAiBase, aiBaseListedInIndex: currentListed },
  productionIndex: { path: idxPath, size: idxRaw.length, sha256: sha256(idxPath), hosts: hostsOut.length, emptyHosts, tempEntries, realEntries },
  indexHosts: hostsOut,
  centralBackups: {
    dir: centralDir,
    count: baks.length,
    byStatus: baks.reduce((m, b) => { m[b.status] = (m[b.status] || 0) + 1; return m; }, /** @type {Record<string,number>} */ ({})),
    flatNameCollisions: baks.filter((b) => b.flatNameCollision).map((b) => b.rel),
    entries: baks,
  },
  historyBatches: batches,
  appliedHashes,
  installers,
  plugins,
  rollbackAvailability: {
    undoDirPresent: fs.existsSync(path.join(bu, 'undo')),
    note: 'history 批次全部指向 Temp fixture 目标即视为污染批次；真实宿主回滚源 = 集中备份 .bak + 索引兄弟 .bak，原始态可信度须以隔离解包官方安装包 SHA 比对为准（第三阶段）。',
  },
};

fs.mkdirSync(evidence, { recursive: true });
const out = path.join(evidence, 'e04-inventory.json');
fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n', 'utf8');

console.log('=== E-04 inventory summary ===');
console.log('index sha256      :', report.productionIndex.sha256);
console.log('hosts             :', report.productionIndex.hosts, '| empty:', emptyHosts, '| tempEntries:', tempEntries, '| realEntries:', realEntries, '| currentAiBase listed:', currentListed);
console.log('central backups   :', baks.length, JSON.stringify(report.centralBackups.byStatus));
console.log('flat collisions   :', report.centralBackups.flatNameCollisions.length);
console.log('history batches   :', batches.length, batches.map((b) => `${b.batch}(temp=${b.tempTargets},real=${b.realTargets})`).join(' '));
console.log('applied-hashes    :', appliedHashes.hostCount ?? 0, 'hosts');
console.log('installers        :', installers.map((i) => `${i.file}:${i.present ? 'present ' + i.size + 'B' : 'absent'}`).join(' | '));
console.log('plugins           :', plugins.map((p) => `${p.dir}@${p.version || '?'}(${p.files}f)`).join(' | '));
console.log('undo dir present  :', report.rollbackAvailability.undoDirPresent);
console.log('written           :', out);
