import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const { parseTarDetailLine } = await import(
  pathToFileURL(path.join(ROOT, "lib", "skills.js")).href
);

test("tar 详细列表同时兼容 GNU tar 和 bsdtar/BSD tar 元数据列", () => {
  const gnu = parseTarDetailLine(
    "-rw-r--r--  0/0  1234 2026-12-13 11:23 SKILL.md",
  );
  assert.deepEqual(gnu, { type: "-", size: 1234, name: "SKILL.md" });

  const bsdFile = parseTarDetailLine(
    "-rw-r--r--  0 root   wheel    1234 Dec 13 11:23 SKILL.md",
  );
  assert.deepEqual(bsdFile, { type: "-", size: 1234, name: "SKILL.md" });

  const bsdLink = parseTarDetailLine(
    "lrwxr-xr-x  0 root   wheel       0 Dec 13 11:23 evil.md -> /etc/passwd",
  );
  assert.equal(bsdLink.type, "l");
  assert.equal(bsdLink.size, 0);
  assert.match(bsdLink.name, /^evil\.md -> /);
});
