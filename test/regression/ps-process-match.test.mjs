import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const { parsePsRow, parsePsRows, rowMatchesHost } = await import(
  pathToFileURL(path.join(ROOT, "lib", "ps-process.js")).href
);

test("ps 行兼容 pid/comm/ucomm/command 和旧版 pid/command 两种字段", () => {
  assert.deepEqual(parsePsRow("1234 Electron electron /Applications/DSH/Contents/MacOS/DSH --foo"), {
    pid: 1234,
    comm: "Electron",
    ucomm: "electron",
    command: "/Applications/DSH/Contents/MacOS/DSH --foo",
  });
  assert.deepEqual(parsePsRow("5678 /usr/bin/dsh-desktop --bar"), {
    pid: 5678,
    comm: "",
    ucomm: "",
    command: "/usr/bin/dsh-desktop --bar",
  });
  assert.equal(parsePsRow(""), null);
});

test("进程匹配兼容 command、realpath、comm 和 ucomm，但排除 CLI 宿主", () => {
  const exe = "/Applications/DSH.app/Contents/MacOS/DSH";
  const exeReal = "/Applications/DSH.app/Contents/MacOS/DSH";
  assert.equal(rowMatchesHost({ pid: 1, command: `${exe} --gpu`, comm: "DSH", ucomm: "dsh" }, exe, exeReal), true);
  assert.equal(rowMatchesHost({ pid: 2, command: "/tmp/DSH --render", comm: "DSH", ucomm: "DSH" }, exe, exeReal), false);
  assert.equal(rowMatchesHost({ pid: 3, command: "", comm: "DSH", ucomm: "DSH" }, exe, exeReal), true);
  assert.equal(rowMatchesHost({ pid: 4, command: `${exe} /dsh-desktop-host/lib/cli.js`, comm: "DSH", ucomm: "DSH" }, exe, exeReal), false);
  assert.equal(rowMatchesHost({ pid: 5, command: "/usr/bin/other", comm: "other", ucomm: "other" }, exe, exeReal), false);
});

test("整段 ps 输出：空输出、畸形行和部分坏行都按不可靠处理", () => {
  assert.deepEqual(parsePsRows(""), { rows: [], reliable: true, readable: false });
  assert.deepEqual(parsePsRows("not-a-pid row"), { rows: [], reliable: false, readable: false });
  const partial = parsePsRows(["1234 /usr/bin/other", "not-a-pid row"].join("\n"));
  assert.equal(partial.reliable, false);
  assert.equal(partial.readable, false);

  const valid = parsePsRows(["1234 /usr/bin/other", "5678 /usr/bin/second"].join("\n"));
  assert.equal(valid.reliable, true);
  assert.equal(valid.readable, true);
  assert.equal(valid.rows.length, 2);
});
