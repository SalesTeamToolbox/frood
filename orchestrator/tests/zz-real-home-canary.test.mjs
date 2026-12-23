import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { assertSafeDeskWrite } from "../bin/desk.mjs";

test("the runner and child processes use a sandbox home", () => {
  assert.equal(process.env.ORCH_TEST_RUN, "1");
  assert.ok(process.env.ORCH_REAL_HOME);
  assert.notEqual(os.homedir(), process.env.ORCH_REAL_HOME);
  // Compare in the child so this also works where subprocess pipes are disabled.
  execFileSync(process.execPath, [
    "-e", `
      const home = require("node:os").homedir();
      require("node:assert/strict").equal(home, process.argv[1]);
      console.log(home);
    `, os.homedir(),
  ], { stdio: "inherit", timeout: 10_000 });
});

test("desk rejects real queue and daemon paths before any filesystem access", () => {
  const real = process.env.ORCH_REAL_HOME;
  for (const name of ["start-queue.json", "state.json"]) {
    const file = path.join(real, ".config", "orchestrator", "desk-daemon", name);
    assert.throws(() => assertSafeDeskWrite(file), {
      message: `refusing to write real orchestrator state from a test run: ${file}`,
    });
  }
  assert.doesNotThrow(() => assertSafeDeskWrite(path.join(real + "-other", "state.json")));
});
