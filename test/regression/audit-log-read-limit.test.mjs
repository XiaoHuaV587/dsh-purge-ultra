import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { auditPath, formatAudit, readAudit } from "../../lib/audit-log.js";

test("非记录 JSON 不占轮转日志的限额，也不阻断格式化", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "purge-audit-read-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = auditPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + ".1", '{"target":"older"}\nfalse\n');
  fs.writeFileSync(file, '{"target":"newer"}\nnull\n42\n[]\n"invalid"\n');
  const rows = readAudit(home, 2);
  assert.deepEqual(rows.map((row) => row.target), ["older", "newer"]);
  assert.equal(formatAudit(rows).length, 2);
  assert.deepEqual(readAudit(home, 0.5), [{ target: "newer" }]);
});
