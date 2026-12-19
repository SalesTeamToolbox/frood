// Tests for tests/support/run-tmp.mjs: private per-run temp root + 6 h sweep.
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const preload = path.join(here, "support", "run-tmp.mjs");

const bases = [];
function freshBase() {
  const b = fs.mkdtempSync(path.join(os.tmpdir(), "run-tmp-test-"));
  bases.push(b);
  return b;
}
after(() => {
  for (const b of bases) fs.rmSync(b, { recursive: true, force: true });
});

function runChild(base) {
  const script = [
    "import os from 'node:os';",
    "import fs from 'node:fs';",
    "const t = os.tmpdir();",
    "console.log(t);",
    "const d = fs.mkdtempSync(t + '/x-');",
    "console.log(d);",
  ].join("\n");
  return spawnSync(process.execPath, ["--import", preload, "-e", script], {
    env: { ...process.env, TMPDIR: base, TMP: base, TEMP: base },
    encoding: "utf8",
    timeout: 60000,
  });
}

describe("run-tmp preload", () => {
  it("redirects os.tmpdir() into a private root and removes it at exit", () => {
    const base = freshBase();
    const r = runChild(base);
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split("\n");
    assert.equal(lines.length, 2);
    const [printed, created] = lines;
    assert.match(path.basename(printed), /^orch-test-run-[A-Za-z0-9]{6}$/);
    assert.equal(path.dirname(printed), base);
    assert.ok(created.startsWith(printed + path.sep));
    assert.ok(!fs.existsSync(printed), "run root must be removed at exit");
  });

  it("sweeps only old matching roots", () => {
    const base = freshBase();
    const oldMatch = path.join(base, "orch-test-run-aaaaaa");
    const freshMatch = path.join(base, "orch-test-run-bbbbbb");
    const oldKeep = path.join(base, "orch-test-run-keepme-x");
    fs.mkdirSync(oldMatch);
    fs.mkdirSync(freshMatch);
    fs.mkdirSync(oldKeep);
    const sevenHoursAgo = new Date(Date.now() - 7 * 3600_000);
    fs.utimesSync(oldMatch, sevenHoursAgo, sevenHoursAgo);
    fs.utimesSync(oldKeep, sevenHoursAgo, sevenHoursAgo);
    const r = runChild(base);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(oldMatch), "old matching root must be swept");
    assert.ok(fs.existsSync(freshMatch), "fresh matching root must survive");
    assert.ok(fs.existsSync(oldKeep), "non-matching name must survive");
  });

  it("pins a scratch ORCH_HOME under the run root when none is set", () => {
    const base = freshBase();
    const childEnv = { ...process.env, TMPDIR: base, TMP: base, TEMP: base };
    delete childEnv.ORCH_HOME;
    const marker = path.join(base, "orch-home-marker");
    const script = [
      "import os from 'node:os';",
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "console.log(process.env.ORCH_HOME || '<unset>');",
      "console.log(os.homedir());",
      `assert.ok(fs.existsSync(process.env.ORCH_HOME), 'pinned ORCH_HOME must exist inside the child');`,
      `fs.writeFileSync(${JSON.stringify(marker)}, 'x');`,
    ].join("\n");
    const r = spawnSync(process.execPath, ["--import", preload, "-e", script], {
      env: childEnv,
      encoding: "utf8",
      timeout: 60000,
    });
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split("\n");
    assert.equal(lines.length, 2);
    const [orchHome, home] = lines;
    assert.ok(orchHome && orchHome !== "<unset>", "ORCH_HOME must be pinned when none was set");
    assert.notEqual(orchHome, home, "pinned ORCH_HOME must not be the real home");
    assert.ok(orchHome.startsWith(base + path.sep), "pinned ORCH_HOME must be inside the run root");
    assert.ok(fs.existsSync(marker), "the child created its marker inside ORCH_HOME");
    // run-tmp removes the scratch ORCH_HOME at process exit.
    assert.ok(!fs.existsSync(orchHome), "pinned ORCH_HOME must be removed when the run exits");
    fs.rmSync(marker, { recursive: true, force: true });
  });

  it("leaves a test-set ORCH_HOME unchanged", () => {
    const base = freshBase();
    const wanted = fs.mkdtempSync(path.join(base, "my-home-"));
    const childEnv = { ...process.env, TMPDIR: base, TMP: base, TEMP: base, ORCH_HOME: wanted };
    const script = ["console.log(process.env.ORCH_HOME);"].join("\n");
    const r = spawnSync(process.execPath, ["--import", preload, "-e", script], {
      env: childEnv,
      encoding: "utf8",
      timeout: 60000,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), wanted, "a test-set ORCH_HOME must not be overridden");
    fs.rmSync(wanted, { recursive: true, force: true });
  });
});
