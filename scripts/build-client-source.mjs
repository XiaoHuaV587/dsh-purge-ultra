#!/usr/bin/env node
import { requireMain } from "./_entry.mjs";
requireMain(import.meta.url, "scripts/build-client-source.mjs");
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readClientSource } from "./client-parts.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "lib", "redteam", "client.js");
const next = readClientSource(root);
if (process.argv.includes("--check")) {
  if (fs.readFileSync(out, "utf8") !== next) {
    console.error("✗ lib/redteam/client.js 与 lib/redteam/client/ 片段不同步");
    process.exit(1);
  }
  console.log("✓ lib/redteam/client.js 与片段同步");
} else {
  fs.writeFileSync(out, next);
  console.log("已重建 lib/redteam/client.js");
}
