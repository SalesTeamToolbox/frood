// The descoped-notice guard: an ORCH_HOME under os.tmpdir() is a test fixture, so desk.mjs's two desktop
// paths (orphanPage's detached notice, notifyDesktop's plain notify-send) must refuse to notify. A real home
// is never under tmp; this is what stopped a full test run from paging the owner's desktop. The guard is
// covered with its opt-in (ORCH_TEST_ALLOW_NOTIFY=1) absent, and the same path is shown working with it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dpage, notifyRefusedUnderTmp } from "../bin/desk.mjs";

const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true });
});
const mkdtemp = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  CLEAN.push(d);
  return d;
};
const iso = (agoMin = 0) => new Date(Date.now() - agoMin * 60_000).toISOString();
const sdir = (h) => path.join(h, ".config", "orchestrator", "streams");

function mkStream(h, name, over = {}) {
  fs.mkdirSync(sdir(h), { recursive: true });
  const at = iso();
  const ptr = { name, repo: "", plan: "", status: "active", next: "n", done: "", waiting: "", written_at: at, written_by: "", consumed_at: null, done_at: null, held_by: null, held_session: null, held_at: null, ...over };
  fs.writeFileSync(path.join(sdir(h), `${name}.json`), JSON.stringify(ptr));
}

// Stub notify-send on PATH and record every invocation (the detached orphan-notice resolves it through PATH).
function stubNotify() {
  const bin = mkdtemp("orch-notifyguard-bin-");
  const log = path.join(bin, "pages.log");
  fs.writeFileSync(path.join(bin, "notify-send"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\n`, { mode: 0o755 });
  return { bin, log, reads: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []) };
}

// Run fn with a temp ORCH_HOME, notify-send stubbed on PATH and ORCH_NO_NOTIFY cleared, restored afterwards.
// `allow` sets ORCH_TEST_ALLOW_NOTIFY=1, the guard's explicit test opt-in.
function withEnv(h, st, allow, fn) {
  const keys = ["ORCH_HOME", "ORCH_NO_NOTIFY", "ORCH_DESKTOP_NOTIFY", "ORCH_TEST_ALLOW_NOTIFY", "ORCH_DAEMON_DRY_RUN", "PATH"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.ORCH_DESKTOP_NOTIFY = "1";
  delete process.env.ORCH_NO_NOTIFY;
  delete process.env.ORCH_DAEMON_DRY_RUN;
  if (allow) process.env.ORCH_TEST_ALLOW_NOTIFY = "1";
  else delete process.env.ORCH_TEST_ALLOW_NOTIFY;
  process.env.ORCH_HOME = h;
  process.env.PATH = `${st.bin}${path.delimiter}${saved.PATH ?? ""}`;
  try {
    return fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

async function waitForPage(st, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (st.reads().length > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

// dpage -> orphanPage: an unheld stream with an open escalation, from a temp ORCH_HOME.
test("notifyRefusedUnderTmp: an ORCH_HOME under tmp is refused; a path outside it is not", () => {
  const h = mkdtemp("orch-notifyguard-home-");
  const saved = process.env.ORCH_HOME;
  try {
    process.env.ORCH_HOME = h;
    delete process.env.ORCH_TEST_ALLOW_NOTIFY;
    assert.equal(notifyRefusedUnderTmp(), true);
    process.env.ORCH_TEST_ALLOW_NOTIFY = "1";
    assert.equal(notifyRefusedUnderTmp(), false, "the test opt-in disables the guard");
  } finally {
    delete process.env.ORCH_TEST_ALLOW_NOTIFY;
    if (saved === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = saved;
  }
});

test("orphanPage (via dpage): a temp ORCH_HOME launches no desktop notice", async () => {
  const h = mkdtemp("orch-notifyguard-orphan-");
  mkStream(h, "ng");
  const st = stubNotify();
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    withEnv(h, st, false, () => dpage("ng", "run:t1/worker-r1:done", "ESCALATE scope-loop bin/x.mjs /x/findings-r2.md"));
  } finally {
    console.log = origLog;
  }
  await new Promise((r) => setTimeout(r, 300)); // a detached notice would need a moment to reach the stub
  assert.deepEqual(st.reads(), [], "notify-send is never invoked from a temp ORCH_HOME");
  assert.ok(logs.some((l) => /desktop notice refused \(ORCH_HOME under tmp\)/.test(l)), `one refusal line: ${JSON.stringify(logs)}`);
});

test("notifyDesktop (via dpage on a done stream): a temp ORCH_HOME refuses notify-send", async () => {
  const h = mkdtemp("orch-notifyguard-done-");
  mkStream(h, "ng-done", { status: "done" });
  const st = stubNotify();
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    withEnv(h, st, false, () => dpage("ng-done", "run:t1/worker-r1:done", "critic-failed /x/findings-r2.md"));
  } finally {
    console.log = origLog;
  }
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(st.reads(), [], "notify-send is never invoked from a temp ORCH_HOME");
  assert.ok(logs.some((l) => /notify-send refused \(ORCH_HOME under tmp\)/.test(l)), `one refusal line: ${JSON.stringify(logs)}`);
});

// The opt-in is what the existing notice-path tests use; with it, the same call does reach the stub.
test("orphanPage (via dpage): ORCH_TEST_ALLOW_NOTIFY lets the stubbed notice through", async () => {
  const h = mkdtemp("orch-notifyguard-allow-");
  mkStream(h, "ng-allow");
  const st = stubNotify();
  withEnv(h, st, true, () => dpage("ng-allow", "run:t1/worker-r1:done", "ESCALATE senior /x/run:t1/worker-r1:done"));
  await waitForPage(st);
  assert.ok(st.reads().length > 0, "the opt-in path still pages through notify-send (the stub records it)");
});

// A stream whose only escalation belongs to a shipped ticket is not orphaned: no page at all, even opted in.
test("orphanPage (via dpage): a shipped ticket's escalation pages nobody", async () => {
  const h = mkdtemp("orch-notifyguard-shipped-");
  mkStream(h, "ng-shipped", { repo: h });
  const d = path.join(h, ".opencode", "board", "tickets");
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "t1.json"), JSON.stringify({ id: "t1", stage: "shipped" }));
  const dir = path.join(h, ".config", "orchestrator", "desk-daemon");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "escalations.jsonl"), JSON.stringify({ stream: "ng-shipped", key: "verdict:t1/worker-r1:done", reason: "r" }) + "\n");
  const st = stubNotify();
  withEnv(h, st, true, () => dpage("ng-shipped", "run:t1/worker-r1:done", "ESCALATE senior /x/run:t1/worker-r1:done"));
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(st.reads(), [], "a shipped ticket's escalation makes no page");
});
