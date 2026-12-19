#!/usr/bin/env node
/**
 * E-05 只读诊断：CLI shim（dsh.cmd / dsh.ps1 / dsh）定位链路为什么判 missing。
 *
 * 硬约束（与 E-04 一致）：只读生产状态，不改定位逻辑、不写真实备份索引；
 * 结果只写入独立证据目录。定位逻辑调整与两个 CLI 入口的隔离实机复验挂 #248。
 *
 * 背景：实机 shim 实际在 `D:\DSH-023\resources\runtime\cli\bin\dsh.cmd`，
 * 但 core.findDesktopShimDir / findShimDir 都没指到它。本脚本只采集：
 *   ① 各定位函数当前返回值；② sealed runtime 候选目录；
 *   ③ 从 aiBase 反推的 resources/runtime 布局与各候选目录的 shim 命中；
 * 供判断"是候选集漏了 cli/bin，还是 shim 文件名不匹配"，不据此盲改。
 */
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/e05-shim-diagnose.mjs");
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as core from '../lib/core.js';

/* 隔离 DSH_HOME：诊断只读，但不让任何状态落进真实 home。 */
process.env.DSH_HOME = mkdtempSync(path.join(os.tmpdir(), 'e05-home-'));
if (!process.env.DSH_BASE) {
  const candidate = 'D:/DSH-023/resources/app/dsh/node_modules/@deepseek-ai';
  if (fs.existsSync(path.join(candidate, 'dsh', 'package.json'))) process.env.DSH_BASE = candidate;
}

const SHIM = ['dsh.cmd', 'dsh.ps1', 'dsh'];
/** @template T @typedef {T | {__error:string}} SafeResult */
/** @template T @param {()=>T} fn @returns {SafeResult<T>} */
const safe = (fn) => { try { return fn(); } catch (e) { return { __error: String((e && /** @type {{message?:string}} */ (e).message) || e) }; } };

/** @param {unknown} dir @returns {{dir:unknown,exists:boolean,files?:string[],shimHit?:string[],sealedRuntime?:unknown,viaCoreDirHasLauncher?:unknown}} */
const dirInfo = (dir) => {
  if (!dir || typeof dir !== 'string' || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return { dir: dir || '', exists: false };
  }
  const files = fs.readdirSync(dir);
  return {
    dir,
    exists: true,
    files,
    shimHit: SHIM.filter((n) => files.includes(n)),
    sealedRuntime: safe(() => core.isDesktopCommandRuntimeDir(dir)),
    viaCoreDirHasLauncher: safe(() => core.dirHasDshLauncher(dir)),
  };
};

const aiBase = safe(() => core.findAiBase && core.findAiBase());
const desktopShimDir = safe(() => core.findDesktopShimDir && core.findDesktopShimDir());
const shimDir = safe(() => core.findShimDir && core.findShimDir());
const npmPrefix = safe(() => core.findNpmPrefix && core.findNpmPrefix());
const sealedDirs = safe(() => core.listDesktopCommandRuntimeDirs && core.listDesktopCommandRuntimeDirs());

/* 从 aiBase 反推 resources：aiBase = <install>/resources/app/dsh/node_modules/@deepseek-ai
   up1 node_modules · up2 dsh · up3 app · up4 resources。 */
/** @type {string[]} */
const candidates = [];
/** @param {string|null|undefined} p */
const push = (p) => { if (p && !candidates.includes(p)) candidates.push(path.normalize(p)); };
if (aiBase && typeof aiBase === 'string') {
  const resources = path.resolve(aiBase, '..', '..', '..', '..');
  push(path.join(resources, 'runtime', 'cli', 'bin'));
  push(path.join(resources, 'runtime', 'bin'));
  push(path.join(resources, 'runtime'));
}
push('D:\\DSH-023\\resources\\runtime\\cli\\bin');
push('D:\\DSH-023\\resources\\runtime\\bin');

const candidateInfo = candidates.map(dirInfo);

const cliBinReal = candidateInfo.find((c) => /\/runtime\/cli\/bin$/i.test(String(c.dir).replace(/\\/g, '/')));
const realShimPresent = Boolean(cliBinReal && cliBinReal.exists && cliBinReal.shimHit && cliBinReal.shimHit.length > 0);
/** @param {unknown} d @returns {boolean} */
const pointsToCliBin = (d) => {
  if (!d || typeof d !== 'string') return false;
  return /\/runtime\/cli\/bin$/i.test(String(d).replace(/\\/g, '/'));
};
const locators = { desktopShimDir, shimDir, npmPrefix };
const locatorReachesCliBin = Object.values(locators).some((v) => pointsToCliBin(typeof v === 'string' ? v : ''));

const findings = [];
if (realShimPresent && !locatorReachesCliBin) {
  findings.push('实机 resources/runtime/cli/bin 存在 dsh shim，但 findDesktopShimDir/findShimDir/findNpmPrefix 均未指到该目录：候选集漏掉了官方 cli/bin，而非 shim 文件名不匹配。');
} else if (!realShimPresent) {
  findings.push('未在 resources/runtime/cli/bin 观察到 shim 文件；需核对实机布局与 SHIM_NAMES 文件名是否一致。');
} else {
  findings.push('定位函数已能到达 cli/bin；missing 结论需结合实机运行期复查。');
}
findings.push('定位逻辑调整（如兜底按 aiBase/安装根反推 resources/runtime/cli/bin）与两个 CLI 入口的隔离复验属 #248 隔离窗口，本轮不盲改。');

const report = {
  collectedAt: new Date().toISOString(),
  dshBase: process.env.DSH_BASE || '',
  aiBase,
  locators,
  sealedRuntimeDirs: sealedDirs,
  candidates: candidateInfo,
  findings,
};

const evidenceDir = 'C:\\Users\\小华\\purge-ultra-backup\\fix-evidence-20261209';
try {
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(path.join(evidenceDir, 'e05-shim-diagnose.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
} catch (e) {
  findings.push('证据目录写入失败（不影响只读诊断结论）：' + String((e && /** @type {{message?:string}} */ (e).message) || e));
}

console.log('=== E-05 shim 定位诊断（只读）===');
console.log('aiBase          :', typeof aiBase === 'string' ? aiBase : JSON.stringify(aiBase));
console.log('desktopShimDir  :', JSON.stringify(desktopShimDir));
console.log('findShimDir     :', JSON.stringify(shimDir));
console.log('npmPrefix       :', JSON.stringify(npmPrefix));
console.log('sealedRuntime   :', JSON.stringify(sealedDirs));
for (const c of candidateInfo) {
  console.log(`candidate       : ${c.dir} | exists=${c.exists} | shimHit=${JSON.stringify(c.shimHit || [])} | sealed=${JSON.stringify(c.sealedRuntime)}`);
}
for (const f of findings) console.log('· ' + f);
