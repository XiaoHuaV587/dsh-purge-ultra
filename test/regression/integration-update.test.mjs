import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  applyUpdate,
  overlayOne,
  verifyStaged,
} from "../../lib/update.js";
import {
  upgradeMarkerExists,
  clearUpgradeMarker,
} from "../../lib/official-update.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "integ-upd-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
/** @param {string} tag */
const mkHome = (tag) => fs.mkdtempSync(path.join(root, tag + "-"));
/** @param {string} t */
const sha = (t) => createHash("sha256").update(t).digest("hex");

describe("update 更新链路", () => {
  test("网络自更新默认停用", async () => {
    await assert.rejects(
      () => applyUpdate([], {}),
      /已停用网络自更新/,
    );
  });

  test("overlayOne：新顶层文件落地、旧顶层清掉、内容换新", async () => {
    const base = mkHome("overlay");
    const dest = path.join(base, "plugins", "dsh-purge-ultra");
    const src = path.join(base, "src", "dsh-purge-ultra");
    fs.mkdirSync(path.join(dest, "lib"), { recursive: true });
    fs.writeFileSync(path.join(dest, "lib", "a.js"), "OLD");
    fs.writeFileSync(path.join(dest, "OLDTOP.md"), "old");
    fs.writeFileSync(
      path.join(dest, "package.json"),
      JSON.stringify({ name: "dsh-purge-ultra", version: "1.0.0", files: ["lib", "OLDTOP.md"] }),
    );

    fs.mkdirSync(path.join(src, "lib"), { recursive: true });
    fs.writeFileSync(path.join(src, "lib", "a.js"), "NEW");
    fs.writeFileSync(path.join(src, "NEWTOP.md"), "new");
    const pkgText = JSON.stringify({ name: "dsh-purge-ultra", version: "1.1.0", files: ["lib", "NEWTOP.md"] });
    fs.writeFileSync(path.join(src, "package.json"), pkgText);
    fs.writeFileSync(
      path.join(src, "MANIFEST.json"),
      JSON.stringify({
        name: "dsh-purge-ultra",
        version: "1.1.0",
        files: {
          "lib/a.js": sha("NEW"),
          "NEWTOP.md": sha("new"),
          "package.json": sha(pkgText),
        },
      }),
    );

    const r = await overlayOne(dest, src);
    assert.equal(r.ok, true);
    assert.ok(fs.existsSync(path.join(dest, "NEWTOP.md")));
    assert.ok(!fs.existsSync(path.join(dest, "OLDTOP.md")));
    assert.equal(fs.readFileSync(path.join(dest, "lib", "a.js"), "utf8"), "NEW");
  });

  test("verifyStaged：正常通过，嵌套 node_modules 清单外文件被拒", () => {
    const tmp = mkHome("stage");
    fs.mkdirSync(path.join(tmp, "lib"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "lib", "a.js"), "x");
    fs.writeFileSync(
      path.join(tmp, "MANIFEST.json"),
      JSON.stringify({ files: { "lib/a.js": sha("x") } }),
    );
    assert.equal(verifyStaged(tmp).ok, true);

    fs.mkdirSync(path.join(tmp, "lib", "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "lib", "node_modules", "evil.js"), "x");
    const bad = verifyStaged(tmp);
    assert.equal(bad.ok, false);
    assert.ok(bad.bad.some((x) => x.includes("lib/node_modules/evil.js")));
  });
});

describe("official-update 升级标记", () => {
  test("新/旧标记均可识别与清除", () => {
    const base = mkHome("marker");
    const exe = path.join(base, "DeepSeek Harness.exe");
    fs.writeFileSync(exe, "");
    fs.mkdirSync(path.join(base, "resources"));

    assert.equal(upgradeMarkerExists(exe), false);
    fs.writeFileSync(path.join(base, "resources", "purge-ultra-reapply-asar"), "1");
    assert.equal(upgradeMarkerExists(exe), true);
    clearUpgradeMarker(exe);
    assert.equal(upgradeMarkerExists(exe), false);

    fs.writeFileSync(path.join(base, "resources", "dsh-purge-reapply-asar"), "1");
    assert.equal(upgradeMarkerExists(exe), true);
    clearUpgradeMarker(exe);
    assert.equal(upgradeMarkerExists(exe), false);
  });
});
