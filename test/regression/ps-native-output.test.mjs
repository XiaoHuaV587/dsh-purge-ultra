import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const { parsePsRows } = await import(
  pathToFileURL(path.join(ROOT, "lib", "ps-process.js")).href
);

test("POSIX 原生 ps 输出能被共享进程表解析器可靠读取", { skip: process.platform === "win32" }, () => {
  let output = "";
  let variant = "";
  try {
    output = execFileSync(
      "ps",
      ["-Ao", "pid=,comm=,ucomm=,command="],
      { encoding: "utf8", timeout: 8000 },
    );
    variant = "pid,comm,ucomm,command";
  } catch {
    output = execFileSync(
      "ps",
      ["-Ao", "pid=,command="],
      { encoding: "utf8", timeout: 8000 },
    );
    variant = "pid,command";
  }

  const parsed = parsePsRows(output);
  assert.ok(parsed.reliable, `ps 输出不可靠：${variant}`);
  assert.ok(parsed.readable, `ps 输出为空：${variant}`);
  assert.ok(parsed.rows.length > 0, `ps 没有解析出 PID 行：${variant}`);
  for (const row of parsed.rows) {
    assert.ok(Number.isInteger(row.pid) && row.pid > 0, `PID 非法：${JSON.stringify(row)}`);
  }
});
