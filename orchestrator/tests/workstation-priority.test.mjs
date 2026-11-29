import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { runPass, writePassLog, realSetPriority, spikeSample, readProc, ticksOf, redactEntry, parseMemThreshold, readMemTotal, readClaudeScopes, largestScope, topProcsByRss, memoryGuardCheck, doMemoryGuard } from "../ops/workstation/agent-priority.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKSTATION = path.join(HERE, "..", "ops", "workstation");

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ws-priority-"));
}

const ME = process.getuid();
// A uid that is never the current uid, for "another user" cases.
const OTHER_UID = process.getuid() + 1;

// /proc/<pid>/stat: field 19 is nice. f[18] = field 19 (nice), f[17] = field 18 (priority).
function makeStat(pid, comm, ppid, nice) {
  const f = [];
  f[0] = String(pid); // 1 pid
  f[1] = `(${comm})`; // 2 comm
  f[2] = "S"; // 3 state
  f[3] = String(ppid); // 4 ppid
  for (let i = 4; i <= 17; i++) f[i] = "0"; // fields 5..18
  f[18] = String(nice); // 19 nice
  for (let i = 19; i < 40; i++) f[i] = "0";
  return f.join(" ");
}

function writeProc(root, pid, { ppid = 1, comm, argv, exe, nice, uid = ME, tasks = {} }) {
  const dir = path.join(root, String(pid));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "stat"), makeStat(pid, comm, ppid, nice));
  fs.writeFileSync(path.join(dir, "cmdline"), argv.join("\0") + "\0");
  if (exe) fs.symlinkSync(exe, path.join(dir, "exe"));
  fs.writeFileSync(path.join(dir, "status"), `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
  const taskDir = path.join(dir, "task");
  fs.mkdirSync(taskDir, { recursive: true });
  for (const [tid, tnice] of Object.entries(tasks)) {
    if (tnice === undefined) continue; // missing stat -> vanished task
    fs.mkdirSync(path.join(taskDir, String(tid)), { recursive: true });
    fs.writeFileSync(path.join(taskDir, String(tid), "stat"), makeStat(tid, comm, pid, tnice));
  }
}

test("runPass renices only agent tree threads to 10, never lowers, skips non-agent/foreign/desktop", () => {
  const root = tmp();
  const calls = [];
  function setPriority(tid, value) {
    calls.push([tid, value]);
    assert.equal(value, 10, "setPriority must only ever be called with 10");
  }

  // root claude + child node with 3 tasks (0, 0, 12) + grandchild node
  writeProc(root, 1000, {
    comm: "claude",
    argv: ["claude"],
    exe: "/home/user/.config/Claude/claude-code/claude",
    nice: 0,
    tasks: { 1000: 0 },
  });
  writeProc(root, 1001, {
    comm: "node",
    argv: ["node", "vitest"],
    exe: "/usr/bin/node",
    nice: 0,
    ppid: 1000,
    tasks: { 1001: 0, 1002: 0, 1003: 12 },
  });
  writeProc(root, 1002, {
    comm: "node",
    argv: ["node"],
    exe: "/usr/bin/node",
    nice: 5,
    ppid: 1001,
    tasks: { 1002: 5 },
  });
  // bash -c "grep opencode-ai" must not match through its arguments
  writeProc(root, 2000, {
    comm: "bash",
    argv: ['bash', '-c', 'grep opencode-ai'],
    exe: "/usr/bin/bash",
    nice: 0,
    tasks: { 2000: 0 },
  });
  // node … opencode-ai must match via argv[1]
  writeProc(root, 3000, {
    comm: "node",
    argv: ["node", "/app/opencode-ai"],
    exe: "/usr/bin/node",
    nice: 0,
    tasks: { 3000: 0 },
  });
  // /usr/lib/claude-desktop/claude must not match (desktop exclusion)
  writeProc(root, 4000, {
    comm: "claude",
    argv: ["claude"],
    exe: "/usr/lib/claude-desktop/claude",
    nice: 0,
    tasks: { 4000: 0 },
  });
  // non-matching tree
  writeProc(root, 5000, {
    comm: "foo",
    argv: ["foo"],
    exe: "/usr/bin/foo",
    nice: 0,
    tasks: { 5000: 0 },
  });
  // foreign-uid process
  writeProc(root, 6000, {
    comm: "node",
    argv: ["node"],
    exe: "/usr/bin/node",
    nice: 0,
    uid: OTHER_UID,
    tasks: { 6000: 0 },
  });
  writeProc(root, 6001, {
    comm: "node",
    argv: ["node"],
    exe: "/usr/bin/node",
    nice: 0,
    uid: OTHER_UID,
    ppid: 6000,
    tasks: { 6001: 0 },
  });
  // vanished task stat missing
  writeProc(root, 8000, {
    comm: "claude",
    argv: ["claude"],
    exe: "/home/user/.config/Claude/claude-code/claude",
    nice: 0,
    tasks: { 8000: 0, 8001: undefined },
  });

  const res = runPass({ procRoot: root, setPriority, uid: ME });

  assert.equal(res.roots, 3, "three agent roots: claude(1000), node opencode-ai(3000) and claude(8000)");
  assert.equal(res.paused, false);

  const lowered = calls.map((c) => c[0]).sort((a, b) => a - b);
  // expected tids: 1000 (claude task), 1001+1002 (child node tasks at 0), 1002's task at 5,
  // 3000 (node opencode-ai task), 8000 (root with a vanished sibling task)
  assert.deepEqual(lowered, [1000, 1001, 1002, 1002, 3000, 8000]);
  assert.equal(calls.filter((c) => c[0] === 1003).length, 0, "task already at 12 must not be lowered");
  assert.equal(calls.filter((c) => c[0] === 2000).length, 0, "bash grep must not be touched");
  assert.equal(calls.filter((c) => c[0] === 4000).length, 0, "desktop claude must not be touched");
  assert.equal(calls.filter((c) => c[0] === 5000).length, 0, "non-matching tree must not be touched");
  assert.equal(calls.filter((c) => c[0] === 6000).length, 0, "foreign-uid process must not be touched");
  assert.equal(calls.filter((c) => c[0] === 6001).length, 0, "foreign-uid child must not be touched");
  assert.equal(calls.filter((c) => c[0] === 8001).length, 0, "vanished task must be skipped");
  // all values are 10
  assert.ok(calls.every((c) => c[1] === 10), "every setPriority call uses 10");
});

test("runPass does nothing when the pause file exists", () => {
  const state = tmp();
  fs.writeFileSync(path.join(state, "priority-guard.off"), "");
  const root = tmp();
  writeProc(root, 1000, { comm: "claude", argv: ["claude"], exe: "/home/user/.config/Claude/claude-code/claude", nice: 0, tasks: { 1000: 0 } });
  const calls = [];
  process.env.FROOD_WS_STATE = state;
  try {
    const res = runPass({ procRoot: root, setPriority: (t, v) => calls.push([t, v]), uid: ME });
    assert.equal(res.paused, true);
    assert.equal(res.lowered, 0);
    assert.deepEqual(calls, []);
  } finally {
    delete process.env.FROOD_WS_STATE;
  }
});

test("runPass never throws on a proc root it cannot read", () => {
  const calls = [];
  const res = runPass({ procRoot: "/definitely/does/not/exist", setPriority: (t, v) => calls.push([t, v]), uid: ME });
  assert.equal(res.lowered, 0);
  assert.deepEqual(calls, []);
});

test("readProc: ticks and rssKiB from stat/status fields", () => {
  const root = tmp();
  // stat field 14=utime=1234 (rest[11]), field 15=stime=5678 (rest[12]) -> ticks=6912; status VmRSS: 20480 kB -> 20 MiB
  const dir = path.join(root, "777");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "stat"), `777 (foo) S 1 2 3 4 5 6 7 8 9 10 1234 5678 9 10 11 12 0 0 0 0 0 0 0 0 0 0 0`);
  fs.writeFileSync(path.join(dir, "cmdline"), "foo\0");
  fs.writeFileSync(path.join(dir, "status"), `Uid:\t1000\t1000\t1000\t1000\nVmRSS:\t20480 kB\n`);
  const p = readProc(root, "777");
  assert.ok(p, "readProc should return a proc entry");
  assert.equal(p.ticks, 6912, "ticks = utime+stime = 1234+5678");
  assert.equal(p.rssKiB, 20480, "rssKiB from VmRSS");
  assert.equal(Math.round(p.rssKiB / 1024), 20, "20480 KiB -> 20 MiB");
});

test("ticksOf: pid -> number map from procs", () => {
  const procs = makeProcs([
    procEntry(1000, { ticks: 100 }),
    procEntry(1001, { ticks: 200 }),
  ]);
  const m = ticksOf(procs);
  assert.equal(m.get(1000), 100);
  assert.equal(m.get(1001), 200);
  assert.equal(m.get(9999), undefined);
});

// ----------------------------------------------------------- argv regex anchoring

test("argv regex: claude-code-foo path does NOT match", () => {
  const root = tmp();
  const calls = [];
  // exe is node, argv[1] contains claude-code-foo (not a path segment match)
  writeProc(root, 1000, {
    comm: "node",
    argv: ["node", "/work/claude-code-foo/x.js"],
    exe: "/usr/bin/node",
    nice: 0,
    tasks: { 1000: 0 },
  });
  const res = runPass({ procRoot: root, setPriority: (t, v) => calls.push([t, v]), uid: ME });
  assert.equal(res.roots, 0, "claude-code-foo path must not be an agent root");
  assert.deepEqual(calls, []);
});

test("argv regex: @anthropic-ai/claude-code/cli.js matches", () => {
  const root = tmp();
  const calls = [];
  writeProc(root, 1000, {
    comm: "node",
    argv: ["node", "/x/node_modules/@anthropic-ai/claude-code/cli.js"],
    exe: "/usr/bin/node",
    nice: 0,
    tasks: { 1000: 0 },
  });
  const res = runPass({ procRoot: root, setPriority: (t, v) => calls.push([t, v]), uid: ME });
  assert.equal(res.roots, 1, "@anthropic-ai/claude-code/cli.js must be an agent root");
  assert.equal(calls.length, 1);
});

test("argv regex: raider does not match aider", () => {
  const root = tmp();
  const calls = [];
  writeProc(root, 1000, {
    comm: "node",
    argv: ["node", "/usr/bin/raider"],
    exe: "/usr/bin/node",
    nice: 0,
    tasks: { 1000: 0 },
  });
  const res = runPass({ procRoot: root, setPriority: (t, v) => calls.push([t, v]), uid: ME });
  assert.equal(res.roots, 0, "raider must not match aider");
  assert.deepEqual(calls, []);
});

test("argv regex: aider matches exactly", () => {
  const root = tmp();
  const calls = [];
  writeProc(root, 1000, {
    comm: "node",
    argv: ["node", "aider"],
    exe: "/usr/bin/node",
    nice: 0,
    tasks: { 1000: 0 },
  });
  const res = runPass({ procRoot: root, setPriority: (t, v) => calls.push([t, v]), uid: ME });
  assert.equal(res.roots, 1, "aider must match as an agent root");
});

// ----------------------------------------------------------- negative nice

test("runPass raises a negative nice to 10, setter called once", () => {
  const root = tmp();
  const calls = [];
  function setPriority(tid, value) {
    calls.push([tid, value]);
    assert.equal(value, 10);
  }
  writeProc(root, 1000, {
    comm: "claude",
    argv: ["claude"],
    exe: "/home/user/.config/Claude/claude-code/claude",
    nice: 0,
    tasks: { 1000: -5 },
  });
  const res = runPass({ procRoot: root, setPriority, uid: ME });
  assert.equal(res.lowered, 1);
  assert.deepEqual(calls, [[1000, 10]]);
});

// ----------------------------------------------------------- desktop path whose name is not claude

test("runPass: desktop exe with non-claude name is not touched", () => {
  const root = tmp();
  const calls = [];
  // exe under /usr/lib/electron* but name is "foo", not claude -> not a root
  writeProc(root, 1000, {
    comm: "foo",
    argv: ["foo"],
    exe: "/usr/lib/electron/foo",
    nice: 0,
    tasks: { 1000: 0 },
  });
  const res = runPass({ procRoot: root, setPriority: (t, v) => calls.push([t, v]), uid: ME });
  assert.equal(res.roots, 0, "desktop exe named foo must not be an agent root");
  assert.deepEqual(calls, []);
});

// ----------------------------------------------------------- ESRCH / EPERM setter

test("runPass: ESRCH-throwing setter is skipped, not counted as eperm", () => {
  const root = tmp();
  const calls = [];
  function setPriority(tid, value) {
    calls.push([tid, value]);
    const e = new Error("no such process");
    e.code = "ESRCH";
    throw e;
  }
  writeProc(root, 1000, {
    comm: "claude",
    argv: ["claude"],
    exe: "/home/user/.config/Claude/claude-code/claude",
    nice: 0,
    tasks: { 1000: 0 },
  });
  const res = runPass({ procRoot: root, setPriority, uid: ME });
  assert.equal(res.lowered, 0);
  assert.equal(res.eperm, 0);
  assert.equal(res.errors, 0);
  assert.equal(calls.length, 1);
});

test("runPass: EPERM-throwing setter is counted as eperm", () => {
  const root = tmp();
  const calls = [];
  function setPriority(tid, value) {
    calls.push([tid, value]);
    const e = new Error("permission denied");
    e.code = "EPERM";
    throw e;
  }
  writeProc(root, 1000, {
    comm: "claude",
    argv: ["claude"],
    exe: "/home/user/.config/Claude/claude-code/claude",
    nice: 0,
    tasks: { 1000: 0 },
  });
  const res = runPass({ procRoot: root, setPriority, uid: ME });
  assert.equal(res.lowered, 0);
  assert.equal(res.eperm, 1);
  assert.equal(res.errors, 0);
  assert.equal(calls.length, 1);
});

// ----------------------------------------------------------- --once CLI output

function runOnceCLI(procRoot, extraEnv = {}) {
  return spawnSync(process.execPath, [path.join(WORKSTATION, "agent-priority.mjs"), "--once"], {
    env: { ...process.env, FROOD_WS_STATE: tmp(), ORCH_PROC_ROOT: procRoot, ...extraEnv },
    encoding: "utf8",
    timeout: 10000,
  });
}

test("runOnceCLI defaults FROOD_WS_STATE to an isolated temp dir", () => {
  const root = tmp();
  writeProc(root, 1000, {
    comm: "foo",
    argv: ["foo"],
    exe: "/usr/bin/foo",
    nice: 0,
    uid: OTHER_UID,
    tasks: { 1000: 0 },
  });
  // A pause file in the (fake) HOME default state dir must NOT pause the run:
  // the helper injects its own FROOD_WS_STATE, so a real pause file can never
  // affect a test.
  const fakeHome = tmp();
  const defaultState = path.join(fakeHome, ".local", "state", "frood-workstation");
  fs.mkdirSync(defaultState, { recursive: true });
  fs.writeFileSync(path.join(defaultState, "priority-guard.off"), "");
  // No FROOD_WS_STATE passed: the helper must isolate state so the pause file
  // above (standing in for a real one) is never seen.
  const res = runOnceCLI(root, { HOME: fakeHome });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /lowered 0 eperm 0 errors 0 roots 0/);
  assert.doesNotMatch(res.stdout, /paused/);
});

test("runPass: Node ERR_SYSTEM_ERROR shape with info.code ESRCH is skipped", () => {
  const state = tmp();
  const root = tmp();
  const calls = [];
  function setPriority(tid, value) {
    calls.push([tid, value]);
    const e = new Error("no such process");
    e.code = "ERR_SYSTEM_ERROR";
    e.info = { code: "ESRCH" };
    throw e;
  }
  writeProc(root, 1000, {
    comm: "claude",
    argv: ["claude"],
    exe: "/home/user/.config/Claude/claude-code/claude",
    nice: 0,
    tasks: { 1000: 0 },
  });
  process.env.FROOD_WS_STATE = state;
  try {
    const res = runPass({ procRoot: root, setPriority, uid: ME });
    assert.equal(res.lowered, 0);
    assert.equal(res.eperm, 0);
    assert.equal(res.errors, 0);
    assert.equal(calls.length, 1);
  } finally {
    delete process.env.FROOD_WS_STATE;
  }
});

test("runPass: Node ERR_SYSTEM_ERROR shape with info.code EPERM is counted as eperm", () => {
  const state = tmp();
  const root = tmp();
  const calls = [];
  function setPriority(tid, value) {
    calls.push([tid, value]);
    const e = new Error("operation not permitted");
    e.code = "ERR_SYSTEM_ERROR";
    e.info = { code: "EPERM" };
    throw e;
  }
  writeProc(root, 1000, {
    comm: "claude",
    argv: ["claude"],
    exe: "/home/user/.config/Claude/claude-code/claude",
    nice: 0,
    tasks: { 1000: 0 },
  });
  process.env.FROOD_WS_STATE = state;
  try {
    const res = runPass({ procRoot: root, setPriority, uid: ME });
    assert.equal(res.lowered, 0);
    assert.equal(res.eperm, 1);
    assert.equal(res.errors, 0);
    assert.equal(calls.length, 1);
  } finally {
    delete process.env.FROOD_WS_STATE;
  }
});

test("realSetPriority on a pid that cannot exist throws with mapped code ESRCH", () => {
  // pid_max itself is never a valid pid, so this never touches a real process.
  const pidMax = Number(fs.readFileSync("/proc/sys/kernel/pid_max", "utf8").trim());
  assert.ok(Number.isInteger(pidMax) && pidMax > 0, "pid_max must be a positive integer");
  assert.throws(
    () => realSetPriority(pidMax, 10),
    (err) => (err?.info?.code ?? err?.code) === "ESRCH",
    "expected ESRCH for a pid that cannot exist",
  );
});

test("--once CLI: no agent roots -> lowered 0 eperm 0 roots 0", () => {
  const root = tmp();
  // Only foreign-uid and non-agent processes
  writeProc(root, 1000, {
    comm: "foo",
    argv: ["foo"],
    exe: "/usr/bin/foo",
    nice: 0,
    uid: OTHER_UID,
    tasks: { 1000: 0 },
  });
  const res = runOnceCLI(root);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /lowered 0 eperm 0 errors 0 roots 0/);
});

test("--once CLI: all pids outside uid -> nothing lowered", () => {
  const root = tmp();
  writeProc(root, 1000, {
    comm: "claude",
    argv: ["claude"],
    exe: "/home/user/.config/Claude/claude-code/claude",
    nice: 0,
    uid: OTHER_UID,
    tasks: { 1000: 0 },
  });
  const res = runOnceCLI(root);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /lowered 0 eperm 0 errors 0 roots 0/);
});

test("--once CLI: vanished pids are skipped silently", () => {
  const root = tmp();
  writeProc(root, 1000, {
    comm: "claude",
    argv: ["claude"],
    exe: "/home/user/.config/Claude/claude-code/claude",
    nice: 0,
    tasks: { 1000: 0 },
  });
  // Remove the stat file for pid 1000 so it "vanishes" between gatherSnapshot and readProc
  fs.rmSync(path.join(root, "1000", "stat"));
  const res = runOnceCLI(root);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /lowered 0 eperm 0 errors 0 roots 0/);
});

// ----------------------------------------------------------- FROOD_WS_STATE pause via --once

test("--once CLI: pause file prints paused and exits 0", () => {
  const state = tmp();
  fs.writeFileSync(path.join(state, "priority-guard.off"), "");
  const root = tmp();
  writeProc(root, 1000, {
    comm: "claude",
    argv: ["claude"],
    exe: "/home/user/.config/Claude/claude-code/claude",
    nice: 0,
    tasks: { 1000: 0 },
  });
  const res = runOnceCLI(root, { FROOD_WS_STATE: state });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /paused/);
});

// ----------------------------------------------------------- log rotation over 512 KB

test("runPass: log rotates when over 512 KB", () => {
  const state = tmp();
  const lf = path.join(state, "priority-guard.log");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(lf, "x".repeat(600 * 1024));
  // Directly exercise writePassLog via doPass-equivalent: runPass with a lowered tid
  // then writePassLog (doPass calls writePassLog only when something changed).
  const root = tmp();
  writeProc(root, 1000, {
    comm: "claude",
    argv: ["claude"],
    exe: "/home/user/.config/Claude/claude-code/claude",
    nice: 0,
    tasks: { 1000: 0 },
  });
  const calls = [];
  process.env.FROOD_WS_STATE = state;
  try {
    const res = runPass({ procRoot: root, setPriority: (t, v) => calls.push([t, v]), uid: ME, log: (l) => console.log(l) });
    assert.ok(res.lowered > 0, "should have lowered something to trigger log write");
    // writePassLog is called by doPass (not runPass directly); call it here to test rotation
    writePassLog(res.lowered, res.eperm, res.errors, res.roots);
    // .log.1 should exist (rotated)
    assert.ok(fs.existsSync(lf + ".1"), "rotated log .log.1 should exist");
    // Current log should be small (just this pass's line)
    const curSize = fs.statSync(lf).size;
    assert.ok(curSize < 512 * 1024, `current log ${curSize} bytes should be under 512 KB`);
  } finally {
    delete process.env.FROOD_WS_STATE;
  }
});

// ----------------------------------------------------------- signal + pause-transition (ws-guard-followups)

// Poll `fn` every 50 ms up to `capMs`; throw (failing the test) past the cap.
// Assertions never rest on a fixed sleep: a slow box just polls longer.
async function waitFor(fn, capMs, what) {
  const deadline = Date.now() + capMs;
  for (;;) {
    if (fn()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function spawnLoop(extraEnv = {}, startPaused = false) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "ws-prio-state-"));
  const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ws-prio-proc-"));
  if (startPaused) fs.writeFileSync(path.join(state, "priority-guard.off"), "");
  const child = spawn(process.execPath, [path.join(WORKSTATION, "agent-priority.mjs")], {
    env: { ...process.env, FROOD_WS_STATE: state, ORCH_PROC_ROOT: procRoot, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  const done = () => child.exitCode !== null || child.signalCode !== null;
  const cleanup = () => {
    try {
      if (!done() && child.pid) process.kill(child.pid, "SIGKILL");
    } catch {}
    fs.rmSync(state, { recursive: true, force: true });
    fs.rmSync(procRoot, { recursive: true, force: true });
  };
  return { child, state, text: () => out, done, cleanup };
}

test("loop: SIGTERM exits 0 within 2 s on the default 15 s interval", { timeout: 30_000 }, async () => {
  const { child, text, done, cleanup } = spawnLoop();
  try {
    await new Promise((r) => setTimeout(r, 300)); // let the first pass run
    child.kill("SIGTERM"); // the loop's own pid only
    await waitFor(done, 2000, "exit within 2 s of SIGTERM");
    assert.equal(child.exitCode, 0, `SIGTERM exits 0, not ${child.exitCode} (output: ${text()})`);
  } finally {
    cleanup();
  }
});

test("loop: pause prints exactly once, resume exactly once on unpause", { timeout: 30_000 }, async () => {
  const { child, state, text, done, cleanup } = spawnLoop({ FROOD_WS_INTERVAL_MS: "100" }, true);
  // Pause before the first pass: the daemon starts paused and must say so once.
  try {
    await new Promise((r) => setTimeout(r, 500)); // several 100 ms passes, all paused
    fs.rmSync(path.join(state, "priority-guard.off"));
    await new Promise((r) => setTimeout(r, 300)); // several passes, all resumed
    child.kill("SIGTERM"); // the loop's own pid only
    await waitFor(done, 2000, "exit after SIGTERM");
    assert.equal(child.exitCode, 0);
    const lines = text().split("\n").map((l) => l.trim());
    assert.deepEqual(lines.filter((l) => l === "paused").length, 1, `exactly one paused line: ${JSON.stringify(text())}`);
    assert.deepEqual(lines.filter((l) => l === "resumed").length, 1, `exactly one resumed line: ${JSON.stringify(text())}`);
    assert.ok(text().indexOf("paused") < text().indexOf("resumed"), "paused comes before resumed");
  } finally {
    cleanup();
  }
});

// ----------------------------------------------------------- spikeSample unit tests

function procEntry(pid, { comm, argv, exe, ppid = 1, ticks, rssKiB }) {
  return { pid, ppid, comm, argv: argv || [], exe: exe || "", nice: 0, uid: ME, ticks, rssKiB };
}

function makeProcs(entries) {
  const m = new Map();
  for (const e of entries) m.set(e.pid, e);
  return m;
}

test("spikeSample: under threshold returns null", () => {
  const procs = makeProcs([
    procEntry(1000, { comm: "foo", argv: ["foo"], ticks: 1000 }),
  ]);
  const prev = new Map([[1000, 500]]);
  const s = spikeSample({
    procs, prevTicks: prev, elapsedMs: 1000,
    loadavgText: "1.00 2.00 3.00", psiCpuText: "some avg10=1.00", nproc: 10,
  });
  assert.equal(s, null);
});

test("spikeSample: over load1 returns top sorted by cpu", () => {
  const procs = makeProcs([
    procEntry(1000, { comm: "a", argv: ["a"], ticks: 2000 }),
    procEntry(1001, { comm: "b", argv: ["b"], ticks: 3000 }),
    procEntry(1002, { comm: "c", argv: ["c"], ticks: 1000 }),
  ]);
  const prev = new Map([[1000, 1000], [1001, 1000], [1002, 500]]);
  const s = spikeSample({
    procs, prevTicks: prev, elapsedMs: 1000,
    loadavgText: "10.00 5.00 2.00", psiCpuText: "some avg10=1.00", nproc: 10,
  });
  assert.ok(s, "should be spiking under load1");
  assert.equal(s.load1, 10);
  assert.equal(s.load5, 5);
  assert.equal(s.top.length, 3);
  // b: (3000-1000)/100/1*100 = 2000%; a: (2000-1000)/100/1*100 = 1000%; c: (1000-500)/100/1*100 = 500%
  assert.equal(s.top[0].pid, 1001);
  assert.equal(s.top[1].pid, 1000);
  assert.equal(s.top[2].pid, 1002);
  assert.ok(s.top[0].cpu > s.top[1].cpu);
  assert.ok(s.top[1].cpu > s.top[2].cpu);
});

test("spikeSample: PSI avg10 alone triggers it", () => {
  const procs = makeProcs([
    procEntry(1000, { comm: "foo", argv: ["foo"], ticks: 2000 }),
  ]);
  const prev = new Map([[1000, 1000]]);
  // load1 well below threshold, but PSI some avg10 = 25 >= 20
  const s = spikeSample({
    procs, prevTicks: prev, elapsedMs: 1000,
    loadavgText: "0.50 0.50 0.50", psiCpuText: "some avg10=25.00", nproc: 10,
  });
  assert.ok(s, "PSI avg10 alone should trigger");
  assert.equal(s.cpuSomeAvg10, 25);
});

test("spikeSample: agentRoot resolves through ppid chain", () => {
  // 1000 is an agent root (claude), 1001 is its child (node), 1002 is 1001's child
  const procs = makeProcs([
    procEntry(1000, { comm: "claude", argv: ["claude"], exe: "/home/user/.config/Claude/claude-code/claude", ticks: 1000 }),
    procEntry(1001, { comm: "node", argv: ["node", "vitest"], exe: "/usr/bin/node", ppid: 1000, ticks: 2000 }),
    procEntry(1002, { comm: "node", argv: ["node", "worker"], exe: "/usr/bin/node", ppid: 1001, ticks: 3000 }),
  ]);
  const prev = new Map([[1000, 500], [1001, 500], [1002, 500]]);
  const s = spikeSample({
    procs, prevTicks: prev, elapsedMs: 1000,
    loadavgText: "10.00 5.00 2.00", psiCpuText: "some avg10=1.00", nproc: 10,
  });
  assert.ok(s);
  const top1002 = s.top.find((e) => e.pid === 1002);
  assert.ok(top1002, "pid 1002 should be in top");
  assert.deepEqual(top1002.agentRoot, { pid: 1000, comm: "claude" });
});

test("spikeSample: agentRoot is null when no ancestor is an agent root", () => {
  const procs = makeProcs([
    procEntry(1000, { comm: "foo", argv: ["foo"], exe: "/usr/bin/foo", ticks: 2000 }),
  ]);
  const prev = new Map([[1000, 1000]]);
  const s = spikeSample({
    procs, prevTicks: prev, elapsedMs: 1000,
    loadavgText: "10.00 5.00 2.00", psiCpuText: "some avg10=1.00", nproc: 10,
  });
  assert.ok(s);
  assert.equal(s.top[0].agentRoot, null);
});

test("spikeSample: cmd cap holds at 160 chars", () => {
  const longArgv = ["node", "x".repeat(200)];
  const procs = makeProcs([
    procEntry(1000, { comm: "node", argv: longArgv, exe: "/usr/bin/node", ticks: 2000 }),
  ]);
  const prev = new Map([[1000, 1000]]);
  const s = spikeSample({
    procs, prevTicks: prev, elapsedMs: 1000,
    loadavgText: "10.00 5.00 2.00", psiCpuText: "some avg10=1.00", nproc: 10,
  });
  assert.ok(s);
  assert.ok(s.top[0].cmd.length <= 160, `cmd should be capped at 160, got ${s.top[0].cmd.length}`);
  assert.ok(s.top[0].cmd.endsWith("x".repeat(200).slice(0, 160 - 5)), "cmd should contain the long arg (capped)");
});

test("spikeSample: no previous ticks returns null (first pass)", () => {
  const procs = makeProcs([
    procEntry(1000, { comm: "foo", argv: ["foo"], ticks: 2000 }),
  ]);
  const s = spikeSample({
    procs, prevTicks: null, elapsedMs: 1000,
    loadavgText: "10.00 5.00 2.00", psiCpuText: "some avg10=1.00", nproc: 10,
  });
  assert.equal(s, null, "first pass with no prevTicks returns null");
});

test("spikeSample: rssKiB converts to rssMiB", () => {
  const procs = makeProcs([
    procEntry(1000, { comm: "foo", argv: ["foo"], ticks: 2000, rssKiB: 102400 }),
  ]);
  const prev = new Map([[1000, 1000]]);
  const s = spikeSample({
    procs, prevTicks: prev, elapsedMs: 1000,
    loadavgText: "10.00 5.00 2.00", psiCpuText: "some avg10=1.00", nproc: 10,
  });
  assert.ok(s);
  assert.equal(s.top[0].rssMiB, 100, "102400 KiB -> 100 MiB");
});

test("spikeSample: null rssKiB yields null rssMiB", () => {
  const procs = makeProcs([
    procEntry(1000, { comm: "foo", argv: ["foo"], ticks: 2000, rssKiB: null }),
  ]);
  const prev = new Map([[1000, 1000]]);
  const s = spikeSample({
    procs, prevTicks: prev, elapsedMs: 1000,
    loadavgText: "10.00 5.00 2.00", psiCpuText: "some avg10=1.00", nproc: 10,
  });
  assert.ok(s);
  assert.equal(s.top[0].rssMiB, null);
});

// ----------------------------------------------------------- redactEntry (privacy)

const FAKE_HOME = "/tmp/fakehome";

function redact({ argv, cwd, agentRoot = null }) {
  return redactEntry({ argv, cwd, agentRoot }, FAKE_HOME);
}

test("redactEntry: vault path in argv on a non-agent proc -> cmd/repo null, vault true", () => {
  const r = redact({ argv: ["bash", "-c", "cd /tmp/fakehome/Vault/secret && ls"], cwd: "/tmp/fakehome/Vault/secret" });
  assert.equal(r.cmd, null);
  assert.equal(r.repo, null);
  assert.equal(r.vault, true);
});

test("redactEntry: vault cwd with relative argv -> null", () => {
  const r = redact({ argv: ["ls"], cwd: "/tmp/fakehome/.vault/work" });
  assert.equal(r.cmd, null);
  assert.equal(r.repo, null);
  assert.equal(r.vault, true);
});

test("redactEntry: vault path in argv INSIDE an agent tree -> null", () => {
  const r = redact({ argv: ["node", "/tmp/fakehome/Vault/tool/run.js"], cwd: "/tmp/fakehome/projects/myapp", agentRoot: { pid: 1, comm: "claude" } });
  assert.equal(r.cmd, null);
  assert.equal(r.repo, null);
  assert.equal(r.vault, true);
});

test("redactEntry: non-agent proc with cwd outside projects -> cmd/repo null, comm kept", () => {
  const r = redact({ argv: ["sleep", "100"], cwd: "/tmp" });
  assert.equal(r.cmd, null);
  assert.equal(r.repo, null);
  assert.equal(r.vault, false);
});

test("redactEntry: agent proc under projects -> cmd and repo kept", () => {
  const r = redact({ argv: ["node", "vitest"], cwd: "/tmp/fakehome/projects/myapp", agentRoot: { pid: 1, comm: "claude" } });
  assert.equal(r.cmd, "node vitest");
  assert.equal(r.repo, "/tmp/fakehome/projects/myapp");
  assert.equal(r.vault, false);
});

test("redactEntry: agent root but cwd outside projects and no vault -> cmd kept, repo null", () => {
  const r = redact({ argv: ["node", "worker"], cwd: "/tmp", agentRoot: { pid: 1, comm: "claude" } });
  assert.equal(r.cmd, "node worker");
  assert.equal(r.repo, null);
  assert.equal(r.vault, false);
});

test("redactEntry: non-agent proc under projects -> cmd kept, repo kept", () => {
  const r = redact({ argv: ["make", "test"], cwd: "/tmp/fakehome/projects/foo" });
  assert.equal(r.cmd, "make test");
  assert.equal(r.repo, "/tmp/fakehome/projects/foo");
  assert.equal(r.vault, false);
});

test("redactEntry: realpath of cwd under vault redacts even if cwd string does not", () => {
  // /tmp/fakehome/projects/foo is a symlink to /tmp/fakehome/Vault: cwd string has no vault,
  // but realpath does. Agent root null, but under projects -> keep=true, redact=true.
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "redact-home-"));
  fs.mkdirSync(`${tmpHome}/projects`, { recursive: true });
  fs.mkdirSync(`${tmpHome}/Vault`, { recursive: true });
  fs.symlinkSync(`${tmpHome}/Vault`, `${tmpHome}/projects/foo`);
  const r = redactEntry({ argv: ["ls"], cwd: `${tmpHome}/projects/foo`, agentRoot: null }, tmpHome);
  assert.equal(r.cmd, null);
  assert.equal(r.repo, null);
  assert.equal(r.vault, true);
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("redactEntry: relative vault paths in argv are redacted even when cmd would be kept", () => {
  for (const argv of [
    ["viewer", "../../Vault/private/doc.pdf"],
    ["cat", "Vault/p/doc.txt"],
    ["tool", "--file=../.vault/key"],
    ["less", "../../../fakehome/vault/notes"],
  ]) {
    const r = redact({ argv, cwd: "/tmp/fakehome/projects/foo/sub", agentRoot: { pid: 1, comm: "claude" } });
    assert.equal(r.cmd, null, argv.join(" "));
    assert.equal(r.repo, null, argv.join(" "));
    assert.equal(r.vault, true, argv.join(" "));
  }
});

test("redactEntry: a word merely containing 'vault' is not redacted", () => {
  const r = redact({ argv: ["node", "vaultwarden-sync.mjs"], cwd: "/tmp/fakehome/projects/foo", agentRoot: { pid: 1, comm: "claude" } });
  assert.equal(r.vault, false);
  assert.equal(r.repo, "/tmp/fakehome/projects/foo");
});

// ----------------------------------------------------------- memory guard

function fakeCgroup(scopes) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ws-memcg-"));
  const dir = path.join(root, `user.slice/user-${ME}.slice/user@${ME}.service/app.slice`);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, bytes] of Object.entries(scopes)) {
    const sd = path.join(dir, name);
    fs.mkdirSync(sd, { recursive: true });
    if (bytes !== null) fs.writeFileSync(path.join(sd, "memory.current"), `${bytes}\n`);
  }
  return root;
}

function memProcs() {
  // pid -> rssKiB; 1001 is the largest.
  return makeProcs([
    procEntry(1000, { comm: "claude", ticks: 10, rssKiB: 10240 }),
    procEntry(1001, { comm: "node", ticks: 10, rssKiB: 204800 }),
    procEntry(1002, { comm: "bash", ticks: 10, rssKiB: 1024 }),
    procEntry(1003, { comm: "sleep", ticks: 10, rssKiB: 512 }),
    procEntry(1004, { comm: "foo", ticks: 10, rssKiB: 256 }),
    procEntry(1005, { comm: "gone", ticks: 10, rssKiB: null }),
    procEntry(1006, { comm: "tiny", ticks: 10, rssKiB: 128 }),
  ]);
}

// Save/restore the four env vars the memory guard reads.
function withMemEnv(vars, fn) {
  const keys = ["FROOD_CGROUP_ROOT", "FROOD_MEM_WARN", "FROOD_MEMINFO", "FROOD_WS_STATE"];
  const saved = {};
  for (const k of keys) saved[k] = process.env[k];
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, vars);
  try {
    fn();
  } finally {
    for (const k of keys) delete process.env[k];
    for (const [k, v] of Object.entries(saved)) {
      if (v !== undefined) process.env[k] = v;
    }
  }
}

function memLines(stateDir) {
  const lf = path.join(stateDir, "memory-guard.log");
  if (!fs.existsSync(lf)) return [];
  return fs.readFileSync(lf, "utf8").split("\n").filter((l) => l.trim() !== "");
}

test("parseMemThreshold: percent, bytes, invalid, empty, no-total", () => {
  assert.equal(parseMemThreshold("50%", 1000), 500);
  assert.equal(parseMemThreshold("70%", 32519252 * 1024), Math.floor(32519252 * 1024 * 0.7));
  assert.equal(parseMemThreshold("123", 1000), 123);
  assert.equal(parseMemThreshold("  99  ", 1000), 99);
  assert.equal(parseMemThreshold("abc", 1000), 700, "invalid falls back to 70%");
  assert.equal(parseMemThreshold("", 1000), 700, "empty falls back to 70%");
  assert.equal(parseMemThreshold(undefined, 1000), 700, "unset falls back to 70%");
  assert.equal(parseMemThreshold("123", null), 123, "explicit bytes need no total");
  assert.equal(parseMemThreshold("50%", null), null, "percent without a total cannot evaluate");
  assert.equal(parseMemThreshold("abc", null), null, "invalid without a total cannot evaluate");
});

test("readMemTotal: parses MemTotal kB, null on garbage", () => {
  assert.equal(readMemTotal("MemTotal:       32519252 kB\nMemFree: 123 kB\n"), 32519252 * 1024);
  assert.equal(readMemTotal("garbage"), null);
  assert.equal(readMemTotal(""), null);
});

test("readClaudeScopes: two scopes summed, missing file skipped, others ignored", () => {
  const root = fakeCgroup({
    "app-com.anthropic.Claude-1.scope": 100000000,
    "app-com.anthropic.Claude-2.scope": 50000000,
    "app-com.anthropic.Claude-3.scope": null, // dir exists, no memory.current
    "app-org.chromium.Chromium-9.scope": 999999999, // not a Claude scope
  });
  try {
    const { sum, scopes } = readClaudeScopes(root, ME);
    assert.equal(sum, 150000000, "only the two readable Claude scopes are summed");
    assert.equal(scopes.length, 2);
    assert.equal(largestScope(scopes).name, "app-com.anthropic.Claude-1.scope");
    assert.equal(largestScope(scopes).bytes, 100000000);
    assert.equal(largestScope([]), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("readClaudeScopes: missing cgroup root gives an empty sum", () => {
  const { sum, scopes } = readClaudeScopes("/definitely/does/not/exist", ME);
  assert.equal(sum, 0);
  assert.deepEqual(scopes, []);
});

test("topProcsByRss: sorted desc, MiB, null skipped, top 5", () => {
  const top = topProcsByRss(memProcs(), 5);
  assert.deepEqual(top, [
    "1001:node:200MiB",
    "1000:claude:10MiB",
    "1002:bash:1MiB",
    "1003:sleep:1MiB",
    "1004:foo:0MiB",
  ]);
});

test("memoryGuardCheck: transition logs, repeat within 300 s does not, later does", () => {
  const largest = { name: "app-com.anthropic.Claude-1.scope", bytes: 100 };
  const base = { sumBytes: 150, largest, top5: ["1:a:1MiB"], warnBytes: 100 };
  const state = { over: false, lastLog: 0 };
  const r0 = memoryGuardCheck({ ...base, nowSec: 0, state });
  assert.equal(r0.over, true);
  assert.ok(r0.line && r0.line.includes("sum=150"), "first over-transition logs");
  const r1 = memoryGuardCheck({ ...base, nowSec: 1, state });
  assert.equal(r1.over, true);
  assert.equal(r1.line, null, "still over 1 s later: no second line");
  const r2 = memoryGuardCheck({ ...base, nowSec: 301, state });
  assert.ok(r2.line, "still over 301 s later: second line");
  const under = memoryGuardCheck({ ...base, sumBytes: 10, nowSec: 302, state });
  assert.equal(under.over, false);
  assert.equal(under.line, null, "under never logs");
  assert.equal(state.over, false, "under clears the latched state");
  const r3 = memoryGuardCheck({ ...base, nowSec: 400, state });
  assert.ok(r3.line, "over again after under: a new transition line");
});

test("doMemoryGuard: rate-limit transitions against a fake cgroup root (t=0,1 / t=0,301)", () => {
  const root = fakeCgroup({
    "app-com.anthropic.Claude-11.scope": 100000000,
    "app-com.anthropic.Claude-22.scope": 50000000,
  });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-memstate-"));
  try {
    withMemEnv({ FROOD_CGROUP_ROOT: root, FROOD_MEM_WARN: "100000000", FROOD_WS_STATE: stateDir }, () => {
      const s1 = { over: false, lastLog: 0 };
      assert.equal(doMemoryGuard({ procs: memProcs(), nowSec: 0, state: s1 }).wrote, true);
      assert.equal(doMemoryGuard({ procs: memProcs(), nowSec: 1, state: s1 }).wrote, false);
      assert.deepEqual(memLines(stateDir).length, 1, "over at t=0 and t=1 gives 1 line");
      const line = memLines(stateDir)[0];
      assert.match(line, /sum=150000000/);
      assert.match(line, /app-com\.anthropic\.Claude-11\.scope=100000000/);
      assert.match(line, /1001:node:200MiB/);
    });
    const stateDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "ws-memstate-"));
    withMemEnv({ FROOD_CGROUP_ROOT: root, FROOD_MEM_WARN: "100000000", FROOD_WS_STATE: stateDir2 }, () => {
      const s2 = { over: false, lastLog: 0 };
      doMemoryGuard({ procs: memProcs(), nowSec: 0, state: s2 });
      doMemoryGuard({ procs: memProcs(), nowSec: 301, state: s2 });
      assert.deepEqual(memLines(stateDir2).length, 2, "over at t=0 and t=301 gives 2 lines");
    });
    fs.rmSync(stateDir2, { recursive: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("doMemoryGuard: under gives 0 lines; over, under, over gives 2", () => {
  const root = fakeCgroup({ "app-com.anthropic.Claude-11.scope": 100000000 });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-memstate-"));
  try {
    withMemEnv({ FROOD_CGROUP_ROOT: root, FROOD_MEM_WARN: "999999999999", FROOD_WS_STATE: stateDir }, () => {
      const r = doMemoryGuard({ procs: memProcs(), nowSec: 0, state: { over: false, lastLog: 0 } });
      assert.equal(r.over, false);
      assert.deepEqual(memLines(stateDir).length, 0, "under gives 0 lines");
    });
    const stateDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "ws-memstate-"));
    withMemEnv({ FROOD_CGROUP_ROOT: root, FROOD_MEM_WARN: "100", FROOD_WS_STATE: stateDir2 }, () => {
      const s = { over: false, lastLog: 0 };
      doMemoryGuard({ procs: memProcs(), nowSec: 0, state: s });
      withMemEnv({ FROOD_CGROUP_ROOT: root, FROOD_MEM_WARN: "999999999999", FROOD_WS_STATE: stateDir2 }, () => {
        doMemoryGuard({ procs: memProcs(), nowSec: 10, state: s });
      });
      withMemEnv({ FROOD_CGROUP_ROOT: root, FROOD_MEM_WARN: "100", FROOD_WS_STATE: stateDir2 }, () => {
        doMemoryGuard({ procs: memProcs(), nowSec: 20, state: s });
      });
      assert.deepEqual(memLines(stateDir2).length, 2, "over, under, over gives 2 lines");
    });
    fs.rmSync(stateDir2, { recursive: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
