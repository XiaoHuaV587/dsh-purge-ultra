import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const core = await import(pathToFileURL(path.join(ROOT, "lib", "core.js")).href);

/** @typedef {{offset?:string,size?:number,files?:Record<string,AsarNode>}} AsarNode */
/** @param {string} asarPath @param {Record<string,string>} fileMap */
function writeAsar(asarPath, fileMap) {
  const header = /** @type {{files:Record<string,AsarNode>}} */ ({ files: {} });
  /** @type {Buffer[]} */
  const chunks = [];
  let offset = 0;
  for (const [rel, value] of Object.entries(fileMap)) {
    const body = Buffer.from(value, "utf8");
    const parts = rel.split("/");
    let node = header.files;
    for (const part of parts.slice(0, -1)) {
      node[part] ||= { files: {} };
      node = /** @type {Record<string,AsarNode>} */ (/** @type {AsarNode} */ (node[part]).files);
    }
    node[/** @type {string} */ (parts.at(-1))] = { offset: String(offset), size: body.length };
    chunks.push(body);
    offset += body.length;
  }
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const preamble = Buffer.alloc(16);
  preamble.writeUInt32LE(4, 0);
  preamble.writeUInt32LE(8 + json.length, 4);
  preamble.writeUInt32LE(json.length, 8);
  preamble.writeUInt32LE(json.length, 12);
  fs.writeFileSync(asarPath, Buffer.concat([preamble, json, ...chunks]));
}

test("discovery handoff survives into extraction, injection, verification, and asar swap", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pu-sealed-discovery-"));
  const install = path.join(tmp, "DeepSeek Harness");
  const resources = path.join(install, "resources");
  const app = path.join(resources, "app");
  const asar = path.join(resources, "app.asar");
  const exe = path.join(install, "DeepSeek Harness.exe");
  const home = path.join(tmp, ".dsh");
  const oldHome = process.env.DSH_HOME;
  const oldBase = process.env.DSH_BASE;
  const oldSurface = process.env.DSH_SURFACE;
  const oldResources = /** @type {NodeJS.Process & {resourcesPath?:string}} */ (process).resourcesPath;
  try {
    fs.mkdirSync(resources, { recursive: true });
    fs.writeFileSync(exe, "isolated fixture");
    process.env.DSH_HOME = home;
    delete process.env.DSH_BASE;
    process.env.DSH_SURFACE = "web";
    delete /** @type {NodeJS.Process & {resourcesPath?:string}} */ (process).resourcesPath;

    const patch = /** @type {Array<{id:number,replacements:Array<{pattern:string}>}>} */ (core.ALL_PATCHES).find((item) => item.id === 1);
    assert.ok(patch, "fixture patch must exist");
    writeAsar(asar, {
      "dsh/node_modules/@deepseek-ai/dsh-agent-instructions/lib/index.js": `${patch.replacements[0].pattern}\n`,
    });

    // Represents a handoff already resolved by the discover-enabled lookup.
    const discovered = { exe, asar, swapAsar: true };
    const located = await core.resolveOfficialAiBase(null, { forApply: true, handoff: discovered });
    assert.equal(located.extracted, true);
    assert.equal(located.handoff.exe, exe);
    assert.equal(located.handoff.asar, asar);
    assert.equal(fs.existsSync(path.join(app, "dsh", "node_modules", "@deepseek-ai", "dsh-agent-instructions", "lib", "index.js")), true);

    const applied = await core.applyPatches(located.aiBase, [patch]);
    assert.equal(applied[0].status, "applied");
    const verified = await core.verifyInjection(located.aiBase, [patch]);
    assert.equal(verified.ok, true);
    assert.deepEqual(verified.missing, []);

    const swapped = core.scheduleSealedDesktopRestart(located.handoff);
    assert.equal(swapped.renamed, true);
    assert.equal(fs.existsSync(asar), false);
    assert.equal(fs.existsSync(`${asar}.bak`), true);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
    if (oldBase === undefined) delete process.env.DSH_BASE; else process.env.DSH_BASE = oldBase;
    if (oldSurface === undefined) delete process.env.DSH_SURFACE; else process.env.DSH_SURFACE = oldSurface;
    if (oldResources === undefined) delete /** @type {NodeJS.Process & {resourcesPath?:string}} */ (process).resourcesPath; else /** @type {NodeJS.Process & {resourcesPath?:string}} */ (process).resourcesPath = oldResources;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
