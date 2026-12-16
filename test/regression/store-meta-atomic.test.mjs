import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { atomicWrite } from "../../lib/redteam/store-meta.js";

/** @param {import("node:test").TestContext} t */
function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "store-meta-atomic-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "engagement.meta");
  fs.writeFileSync(file, "old");
  return { file, dir };
}

/** @param {import("node:test").TestContext} t @param {typeof fs.writeFileSync} fn */
function interceptWrite(t, fn) {
  t.mock.method(fs, "writeFileSync", fn);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

test("partial metadata write keeps original and removes temporary file", (t) => {
  const { file, dir } = fixture(t);
  const write = fs.writeFileSync;
  interceptWrite(t, (fd) => {
    write(fd, "partial");
    throw new Error("injected write failure");
  });
  assert.throws(() => atomicWrite(file, "replacement"), /injected write failure/);
  assert.equal(fs.readFileSync(file, "utf8"), "old");
  assert.deepEqual(fs.readdirSync(dir), ["engagement.meta"]);
});

test("overlapping metadata writers in the same clock tick publish complete values", (t) => {
  const { file, dir } = fixture(t);
  const write = fs.writeFileSync;
  t.mock.method(Date, "now", () => 10);
  interceptWrite(t, (fd, content, encoding) => {
    write(fd, content, encoding);
    if (content === "outer") {
      atomicWrite(file, "inner");
      assert.equal(fs.readFileSync(file, "utf8"), "inner");
    }
  });
  atomicWrite(file, "outer");
  assert.equal(fs.readFileSync(file, "utf8"), "outer");
  assert.deepEqual(fs.readdirSync(dir), ["engagement.meta"]);
});
