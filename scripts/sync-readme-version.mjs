#!/usr/bin/env node
/**
 * sync-readme-version.mjs —— 把两个 README 里写死的版本号同步到当前 package.json 版本。
 *
 * 只改三类固定位置，不碰 baseline / 宿主版本等其他数字：
 *   1. 标题徽章：Version x.y.z
 *   2. 兼容说明：use **x.y.z** (this release) / 用 **x.y.z**（本版）
 *   3. 一键安装深链接：?version=x.y.z
 *
 * 每个文件必须正好命中 3 处，否则抛错（说明 README 结构变了，需要人工看）。
 * 内容没有实际变化时不写文件，重复跑安全（幂等）。
 */
import fs from "node:fs";
import path from "node:path";

const README_FILES = ["README.md", "README.zh-CN.md"];
const EXPECTED_HITS = 3;

/** @param {string} version @returns {Array<[RegExp, (...args: (string | number)[]) => string]>} */
function rulesFor(version) {
  return [
    [/(Version\s+)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/g, (m, p1) => `${p1}${version}`],
    [/(use \*\*)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(\*\* \(this release\))/g, (m, p1, p2) => `${p1}${version}${p2}`],
    [/(用 \*\*)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(\*\*（本版）)/g, (m, p1, p2) => `${p1}${version}${p2}`],
    [/([?&]version=)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/g, (m, p1) => `${p1}${version}`],
  ];
}

/**
 * 同步 README 中固定位置的版本号。
 * @param {string} root 仓库根目录
 * @param {string} version package.json 中的版本号
 * @returns {string[]} 被改写的 README 相对路径
 */
export function syncReadmeVersion(root, version) {
  const ver = String(version);
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:-[0-9A-Za-z.-]+)?$/.test(ver)) {
    throw new Error(`版本号格式应为 x.y.z 或 x.y.z-suffix，收到：${ver}`);
  }

  const rules = rulesFor(ver);
  /** @type {string[]} */
  const changed = [];

  for (const rel of README_FILES) {
    const fp = path.join(root, rel);
    const original = fs.readFileSync(fp, "utf8");
    let text = original;
    let hits = 0;

    for (const [rx, build] of rules) {
      text = text.replace(rx, (...args) => {
        hits += 1;
        return build(...args);
      });
    }

    if (hits !== EXPECTED_HITS) {
      throw new Error(`${rel}: 预期同步 ${EXPECTED_HITS} 处版本号，实际命中 ${hits}，请人工检查 README 结构`);
    }
    if (text !== original) {
      fs.writeFileSync(fp, text);
      changed.push(rel);
    }
  }

  return changed;
}
