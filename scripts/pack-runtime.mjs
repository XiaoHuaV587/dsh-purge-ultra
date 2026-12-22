#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/pack-runtime.mjs");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
if (!args.includes("--runtime")) args.push("--runtime");
const result = spawnSync(process.execPath, [path.join(HERE, "pack-release.mjs"), ...args], {
  stdio: "inherit",
  cwd: path.resolve(HERE, ".."),
});
process.exit(result.status ?? 1);
