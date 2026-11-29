import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { suiteLockState, liveTestChild } from "../bin/oc-worker.mjs";
import { installFixtureGuard } from "./fixtures/fixture-guard.mjs";

// Every fixture child carries this process's suite marker; the guard reaps strays after the suite.
installFixtureGuard();

// No test here may start the real systemd inhibitor.
process.env.ORCH_NO_INHIBIT = "1";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "oc-worker.mjs");
const FAKE = path.join(HERE, "fixtures", "fake-opencode.mjs");

const CLEAN = [];
const SAVED_SUITE_LOCK_ROOT = process.env.SUITE_LOCK_ROOT;
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
  if (SAVED_SUITE_LOCK_ROOT === undefined) delete process.env.SUITE_LOCK_ROOT;
  else process.env.SUITE_LOCK_ROOT = SAVED_SUITE_LOCK_ROOT;
});

function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ocw-idle-"));
  CLEAN.push(d);
  return d;
}

function writeOwner(root, label, pid) {
  fs.mkdirSync(path.join(root, "held"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "held", "owner"),
    `${label}\npid ${pid}, since 2026-11-29T00:00:00Z\ntoken abc123\n`,
  );
}

function writeTicket(root, pid) {
  fs.mkdirSync(path.join(root, "queue"), { recursive: true });
  fs.writeFileSync(path.join(root, "queue", `${Date.now()}000000-${pid}`), "fake suite run\n");
}

// ---------------------------------------------------------------- suiteLockState

test("suiteLockState: held (owner pid in set, holder label returned)", () => {
  const root = tmp();
  writeOwner(root, "my pinned suite", 12345);
  assert.deepEqual(suiteLockState(new Set([999, 12345]), { root }), {
    state: "held",
    pid: 12345,
    holder: "my pinned suite",
  });
  // Array input works too.
  assert.deepEqual(suiteLockState([12345], { root }), {
    state: "held",
    pid: 12345,
    holder: "my pinned suite",
  });
});

test("suiteLockState: a long holder label is trimmed to 80 chars", () => {
  const root = tmp();
  writeOwner(root, "x".repeat(200), 12345);
  const r = suiteLockState([12345], { root });
  assert.equal(r.state, "held");
  assert.equal(r.holder.length, 80);
});

test("suiteLockState: waiting (queue name pid in set, holder or the fallback)", () => {
  const root = tmp();
  writeTicket(root, 4242);
  // Nobody holds the lock: the holder reads as the about-to-start fallback.
  assert.deepEqual(suiteLockState([4242], { root }), {
    state: "waiting",
    pid: 4242,
    holder: "nothing (about to start)",
  });
  // Someone else holds it: the waiting entry names the holder's label.
  writeOwner(root, "holder suite", 7777);
  assert.deepEqual(suiteLockState([4242], { root }), {
    state: "waiting",
    pid: 4242,
    holder: "holder suite",
  });
});

test("suiteLockState: held wins over waiting", () => {
  const root = tmp();
  writeOwner(root, "holder suite", 7777);
  writeTicket(root, 7777);
  writeTicket(root, 4242);
  assert.deepEqual(suiteLockState([7777, 4242], { root }), {
    state: "held",
    pid: 7777,
    holder: "holder suite",
  });
});

test("suiteLockState: null when pids are not in the set, the dir is empty/missing, or the owner is garbage", () => {
  const root = tmp();
  writeTicket(root, 111);
  // A pid that is neither the holder nor a waiter.
  assert.equal(suiteLockState([222], { root }), null);
  // No pids at all.
  assert.equal(suiteLockState([], { root }), null);
  assert.equal(suiteLockState(new Set(), { root }), null);
  // An empty lock dir (nothing held, nobody queued).
  assert.equal(suiteLockState([111], { root: tmp() }), null);
  // A missing lock dir.
  assert.equal(suiteLockState([111], { root: path.join(root, "nope") }), null);
  // A garbage owner file (no `pid N` line) names nobody: the queued pid still decides.
  fs.mkdirSync(path.join(root, "held"), { recursive: true });
  fs.writeFileSync(path.join(root, "held", "owner"), "garbage without a pid line\nmore garbage\n");
  assert.equal(suiteLockState([222], { root }), null);
  const w = suiteLockState([111], { root });
  assert.equal(w.state, "waiting");
  assert.equal(w.pid, 111);
});

test("suiteLockState: never throws, honours SUITE_LOCK_ROOT when no root is passed", () => {
  assert.equal(suiteLockState(null), null);
  assert.equal(suiteLockState(undefined), null);
  const root = tmp();
  writeTicket(root, 555);
  process.env.SUITE_LOCK_ROOT = root;
  try {
    assert.deepEqual(suiteLockState([555]), {
      state: "waiting",
      pid: 555,
      holder: "nothing (about to start)",
    });
  } finally {
    if (SAVED_SUITE_LOCK_ROOT === undefined) delete process.env.SUITE_LOCK_ROOT;
    else process.env.SUITE_LOCK_ROOT = SAVED_SUITE_LOCK_ROOT;
  }
});

// ---------------------------------------------------------------- liveTestChild

const ALIVE_YES = () => true;

function cpuReader(readings) {
  return (pid) => (readings.has(pid) ? readings.get(pid) : null);
}

test("liveTestChild: advancing CPU returns the test child, flat CPU returns null", () => {
  const tracked = [
    { pid: 101, ppid: 100, cmd: "npm test", start: "x" },
    { pid: 102, ppid: 100, cmd: "sleep 60", start: "x" },
  ];
  const readings = new Map([[101, 10], [102, 50]]);
  const prev = new Map();
  const opts = () => ({ cpuOf: cpuReader(readings), prev, alive: ALIVE_YES });
  // The first sample only records the baseline: no evidence of liveness yet.
  assert.equal(liveTestChild(tracked, opts()), null);
  // Flat totals: nothing advanced.
  assert.equal(liveTestChild(tracked, opts()), null);
  // The test child's CPU advanced; the sleeper's did not matter (non-test cmd).
  readings.set(101, 12);
  const found = liveTestChild(tracked, opts());
  assert.equal(found.pid, 101);
});

test("liveTestChild: a non-test command is never live, even with advancing CPU", () => {
  const tracked = [{ pid: 201, ppid: 200, cmd: "sleep 60", start: "x" }];
  const readings = new Map([[201, 1]]);
  const prev = new Map();
  const opts = () => ({ cpuOf: cpuReader(readings), prev, alive: ALIVE_YES });
  assert.equal(liveTestChild(tracked, opts()), null);
  readings.set(201, 99);
  assert.equal(liveTestChild(tracked, opts()), null);
});

test("liveTestChild: an advancing descendant makes the test parent live (subtree sum)", () => {
  const tracked = [
    { pid: 301, ppid: 300, cmd: "make check", start: "x" },
    { pid: 302, ppid: 301, cmd: "compile helper", start: "x" },
  ];
  const readings = new Map([[301, 10], [302, 5]]);
  const prev = new Map();
  const opts = () => ({ cpuOf: cpuReader(readings), prev, alive: ALIVE_YES });
  assert.equal(liveTestChild(tracked, opts()), null); // baseline
  readings.set(302, 9); // only the helper advanced
  const found = liveTestChild(tracked, opts());
  assert.equal(found.pid, 301);
});

test("liveTestChild: matches every runner pattern, rejects non-runners; null CPU never exempts", () => {
  const cmds = [
    "make check",
    "make test",
    "pytest tests/",
    "node --test",
    "npx vitest run",
    "npm test",
    "npm run test",
    "node affected-tests.mjs --run",
    "ops/train.sh",
    "verify-commit.sh",
  ];
  for (const cmd of cmds) {
    const prev = new Map();
    const readings = new Map([[401, 1]]);
    const tracked = [{ pid: 401, ppid: 400, cmd, start: "x" }];
    const opts = () => ({ cpuOf: cpuReader(readings), prev, alive: ALIVE_YES });
    assert.equal(liveTestChild(tracked, opts()), null, `${cmd}: baseline`);
    readings.set(401, 2);
    const found = liveTestChild(tracked, opts());
    assert.ok(found && found.pid === 401, `${cmd}: advancing CPU must be live`);
  }
  for (const cmd of ["sleep 60", "node server.mjs", "npm run build", "make build", "node --check x.mjs"]) {
    const prev = new Map();
    const readings = new Map([[402, 1]]);
    const tracked = [{ pid: 402, ppid: 400, cmd, start: "x" }];
    const opts = () => ({ cpuOf: cpuReader(readings), prev, alive: ALIVE_YES });
    assert.equal(liveTestChild(tracked, opts()), null, `${cmd}: baseline`);
    readings.set(402, 2);
    assert.equal(liveTestChild(tracked, opts()), null, `${cmd}: must never be live`);
  }
  // Off Linux (or an unreadable /proc): cpuOf null everywhere, never live.
  const prev = new Map();
  assert.equal(
    liveTestChild([{ pid: 403, ppid: 400, cmd: "npm test", start: "x" }], {
      cpuOf: () => null,
      prev,
      alive: ALIVE_YES,
    }),
    null,
  );
});

// ---------------------------------------------------------------- end to end: the fake holds or queues for the lock

function runLockWait({ ticket, timeoutMin, lockRoot }) {
  const dir = tmp();
  const prompt = path.join(dir, "mandate.md");
  fs.writeFileSync(prompt, "Run the queued suite.");
  const argsFile = path.join(dir, "args.json");
  const out = path.join(dir, "out", "worker-r1.md");
  const env = {
    ...process.env,
    OPENCODE_BIN: FAKE,
    ORCH_NO_PROCTREE: "",
    ORCH_PROCTREE_MS: "300",
    ORCH_NO_INHIBIT: "1",
    ORCH_HOME: dir,
    FAKE_OC_ARGS_FILE: argsFile,
    FAKE_OC_MODE: "lock-wait",
    FAKE_OC_MAX_MS: "60000",
    SUITE_LOCK_ROOT: lockRoot,
    ORCH_RESUME_WAIT_MS: "0",
  };
  if (ticket) env.FAKE_OC_LOCK_TICKET = "1";
  const r = spawnSync(
    process.execPath,
    [BIN, "--agent", "critic", "--dir", dir, "--prompt", prompt, "--out", out,
      "--slots", "2", "--idle-min", "0.02", "--resume", "0", "--timeout-min", String(timeoutMin), "--grace-min", "0"],
    { env, encoding: "utf8", timeout: 90000 },
  );
  return { ...r, dir, out };
}

test("end to end: a silent tree queued for the suite lock is NOT stalled (dies at --timeout-min)", () => {
  const lockRoot = tmp();
  const r = runLockWait({ ticket: true, timeoutMin: 0.15, lockRoot });
  // The sleeper really wrote a queue ticket for its own pid.
  const queue = fs.existsSync(path.join(lockRoot, "queue")) ? fs.readdirSync(path.join(lockRoot, "queue")) : [];
  assert.ok(queue.length >= 1, `the sleeper must leave a queue ticket: ${r.stderr}`);
  const receipt = JSON.parse(r.stdout.trim());
  assert.equal(receipt.exit, "timeout", `an exempt run still dies at its deadline: ${r.stdout} ${r.stderr}`);
  assert.equal(r.status, 4);
  assert.deepEqual(receipt.resumed, []);
  assert.match(r.stderr, /waiting on suite lock \(holder:/);
  assert.match(r.stderr, /holder: nothing \(about to start\)/);
});

test("end to end: the same silent tree with no lock entry IS stalled (status 4)", () => {
  const lockRoot = tmp();
  const r = runLockWait({ ticket: false, timeoutMin: 0.3, lockRoot });
  assert.equal(r.status, 4, r.stdout + r.stderr);
  const receipt = JSON.parse(r.stdout.trim());
  assert.equal(receipt.exit, "stalled");
  assert.doesNotMatch(r.stderr, /waiting on suite lock \(holder:/);
});
