// 2026-11-28 inode exhaustion: /tmp (tmpfs, 1,048,576 inodes) ran out of
// inodes while bytes were only 23% used. It held 83,049 stale test dirs:
// 35,249 Python tmpXXXXXXXX dirs from pytest runs and ~48k orchestrator
// node --test dirs (orch-ho-, orch-ocw-, orch-rh-, ws-priority-, orch-health-,
// orch-home-, ~80 more prefixes). Test helpers call
// mkdtempSync(path.join(os.tmpdir(), ...)) / tempfile.mkdtemp() and never
// remove the dir. Fixing each helper would not stop the next new test from
// leaking, so the fix goes at the run level: each run gets a private temp
// root (TMPDIR), removed when the run ends. A run killed by a signal leaves
// one dir; the next run's sweep removes roots older than 6 h.
//
// Preloaded by the `test` script in orchestrator/package.json
// (--import ./tests/support/run-tmp.mjs). Not a *.test.mjs, so the npm glob
// does not run it as a test. Node stdlib only.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SWEEP_AGE_MS = 6 * 3600_000;

// Read the real base once at load, BEFORE overriding TMPDIR below.
const base = os.tmpdir();

// Sweep roots left behind by killed runs: orch-test-run-XXXXXX older than 6 h.
try {
  const now = Date.now();
  for (const entry of fs.readdirSync(base)) {
    if (!/^orch-test-run-[A-Za-z0-9]{6}$/.test(entry)) continue;
    const p = path.join(base, entry);
    try {
      const st = fs.statSync(p);
      if (now - st.mtimeMs > SWEEP_AGE_MS) {
        fs.rmSync(p, { recursive: true, force: true });
      }
    } catch {
      // Another run, a permission, a race — ignore.
    }
  }
} catch {
  // Unreadable base — ignore.
}

export const RUN_TMP = fs.mkdtempSync(path.join(base, "orch-test-run-"));

// os.tmpdir() reads the env on every call, so test helpers and every child
// process a test spawns now create their dirs inside RUN_TMP.
process.env.TMPDIR = RUN_TMP;
process.env.TMP = RUN_TMP;
process.env.TEMP = RUN_TMP;

// Pin a scratch ORCH_HOME for the whole run when none is set. handoff.mjs
// (orchRoot: ORCH_HOME || os.homedir()) and the settings store fall back to the
// real home, so with --test-isolation=none one test's ORCH_HOME change could
// leak into another test and reach ~/.config/orchestrator (the m6a leak class,
// 2026-12-03). Tests that set their own ORCH_HOME are left unchanged.
let orchHomePin;
if (!process.env.ORCH_HOME) {
  orchHomePin = fs.mkdtempSync(path.join(RUN_TMP, "orch-home-"));
  process.env.ORCH_HOME = orchHomePin;
}

// Do NOT install SIGINT/SIGTERM handlers (they would change the test
// runner's signal behaviour); a killed run leaves one dir, which the next
// run's sweep removes after 6 h.
process.on("exit", () => {
  try {
    if (orchHomePin) fs.rmSync(orchHomePin, { recursive: true, force: true });
  } catch {}
  try {
    fs.rmSync(RUN_TMP, { recursive: true, force: true });
  } catch {}
});
