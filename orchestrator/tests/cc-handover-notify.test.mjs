// cc-handover-notify: warn at 95 / final at 99, once per threshold per weekly
// window, state-before-launch, exact systemd-run argv, prompt actions and the
// no-actions fallback. Temp ORCH_HOME and fakes only: never a real
// notification, unit or terminal.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  handoverNotifyTick,
  promptNotify,
  statusInfo,
  thresholds,
  formatResets,
  windowKey,
  countOpenStreams,
  defaultListStreams,
  launcherArgv,
  launcherPath,
  statePath,
  logPath,
  STREAMS_TIMEOUT_MS,
  MOVE_TIMEOUT_MS,
} from "../bin/cc-handover-notify.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "cc-handover-notify.mjs");
const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true });
});
const home = () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-hnotify-"));
  CLEAN.push(h);
  return h;
};
const W1 = "2026-12-07T00:00:00.000Z";
const W2 = "2026-12-14T00:00:00.000Z";
const W3 = "2026-12-21T00:00:00.000Z";
const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const EPOCH = Math.floor(NOW / 1000);
const ENV_KEYS = ["ORCH_HOME", "ORCH_NO_NOTIFY", "FROOD_CC_HANDOVER_WARN", "FROOD_CC_HANDOVER_FINAL", "ORCH_PACE_BIN"];

function withHome(h, env, fn) {
  const keys = [...ENV_KEYS, ...Object.keys(env || {})];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, { ORCH_HOME: h, ...(env || {}) });
  try {
    return fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const pace = (weekly, resets = W1) => ({ state: "on", weekly, weekly_resets_at: resets });
const rowsOf = (...states) => states.map((state, i) => ({ name: `s${i}`, state }));

function collector({ throwOn = null } = {}) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (throwOn === true || (typeof throwOn === "string" && String(cmd).includes(throwOn))) throw new Error("boom");
    return { stdout: "", status: 0 };
  };
  return { calls, fn };
}

function tick(h, { weekly, resets, rows, spawn, env, now = NOW, readPace } = {}) {
  return withHome(h, env, () =>
    handoverNotifyTick({
      readPace: readPace ?? (() => pace(weekly, resets)),
      ...(rows === undefined ? {} : { listStreams: () => rows }),
      ...(spawn === undefined ? {} : { spawnSync: spawn }),
      now: () => now,
    }),
  );
}

const stateOf = (h) => withHome(h, undefined, () => JSON.parse(fs.readFileSync(statePath(), "utf8")));
const stateExists = (h) => withHome(h, undefined, () => fs.existsSync(statePath()));

test("below warn fires nothing and writes no state", () => {
  const h = home();
  const { calls, fn } = collector();
  const r = tick(h, { weekly: 90, rows: rowsOf("pending"), spawn: fn });
  assert.deepEqual(r, { fired: null });
  assert.equal(calls.length, 0);
  assert.equal(stateExists(h), false);
});

test("95 fires warn once; a second tick in the same window does nothing", () => {
  const h = home();
  const { calls, fn } = collector();
  const r1 = tick(h, { weekly: 95, rows: rowsOf("pending"), spawn: fn });
  assert.equal(r1.fired, 95);
  assert.equal(r1.streams, 1);
  assert.equal(calls.length, 1);
  const st = stateOf(h);
  assert.ok(st[W1] && typeof st[W1]["95"] === "string");
  const r2 = tick(h, { weekly: 95, rows: rowsOf("pending"), spawn: fn });
  assert.deepEqual(r2.fired, null);
  assert.equal(calls.length, 1);
});

test("99 after 95 fires final once, then stays silent", () => {
  const h = home();
  const { calls, fn } = collector();
  assert.equal(tick(h, { weekly: 95, rows: rowsOf("pending"), spawn: fn }).fired, 95);
  const r2 = tick(h, { weekly: 99, rows: rowsOf("pending", "done", "parked"), spawn: fn });
  assert.equal(r2.fired, 99);
  assert.equal(r2.streams, 1);
  assert.equal(calls.length, 2);
  const r3 = tick(h, { weekly: 99, rows: rowsOf("pending"), spawn: fn });
  assert.equal(r3.fired, null);
  assert.equal(calls.length, 2);
});

test("90 straight to 99 sends one final and marks warn fired too", () => {
  const h = home();
  const { calls, fn } = collector();
  const r = tick(h, { weekly: 99, rows: rowsOf("pending"), spawn: fn });
  assert.equal(r.fired, 99);
  assert.equal(calls.length, 1);
  const st = stateOf(h);
  assert.ok(typeof st[W1]["99"] === "string");
  assert.ok(typeof st[W1]["95"] === "string");
  assert.equal(tick(h, { weekly: 96, rows: rowsOf("pending"), spawn: fn }).fired, null);
  assert.equal(calls.length, 1);
});

test("a new weekly_resets_at re-arms both thresholds; old windows prune to one", () => {
  const h = home();
  const { calls, fn } = collector();
  assert.equal(tick(h, { weekly: 95, resets: W1, rows: [], spawn: fn }).fired, 95);
  assert.equal(tick(h, { weekly: 95, resets: W2, rows: [], spawn: fn }).fired, 95);
  assert.equal(tick(h, { weekly: 99, resets: W2, rows: [], spawn: fn }).fired, 99);
  let st = stateOf(h);
  assert.deepEqual(Object.keys(st), [W1, W2]);
  assert.equal(tick(h, { weekly: 95, resets: W3, rows: [], spawn: fn }).fired, 95);
  st = stateOf(h);
  assert.deepEqual(Object.keys(st), [W2, W3]);
  assert.equal(calls.length, 4);
});
test("sub-second resets jitter stays in one window; --resets keeps the real ISO", () => {
  const h = home();
  const { calls, fn } = collector();
  const a = "2026-12-07T15:59:59.800Z";
  const b = "2026-12-07T16:00:00.100Z";
  const r1 = tick(h, { weekly: 96, resets: a, rows: rowsOf("pending"), spawn: fn });
  assert.equal(r1.fired, 95);
  assert.equal(calls.length, 1);
  const r2 = tick(h, { weekly: 96, resets: b, rows: rowsOf("pending"), spawn: fn });
  assert.equal(r2.fired, null);
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(stateOf(h)), ["2026-12-07T16:00:00.000Z"]);
  const i = calls[0].args.indexOf("--resets");
  assert.ok(i >= 0);
  assert.equal(calls[0].args[i + 1], a);
  const s = withHome(h, undefined, () => statusInfo({ readPace: () => pace(96, b) }));
  assert.ok(s.fired["95"], "status reads the same rounded window");
});

test("windowKey rounds to the minute; unparsable resets fires nothing", () => {
  assert.equal(windowKey("2026-12-07T15:59:59.800Z"), "2026-12-07T16:00:00.000Z");
  assert.equal(windowKey("2026-12-07T16:00:00.100Z"), "2026-12-07T16:00:00.000Z");
  assert.equal(windowKey(W1), W1);
  assert.ok(Number.isNaN(windowKey("not-a-date")));
  const h = home();
  const { calls, fn } = collector();
  assert.deepEqual(tick(h, { weekly: 99, resets: "not-a-date", rows: [], spawn: fn }), { fired: null });
  assert.equal(calls.length, 0);
  assert.equal(stateExists(h), false);
});

test("the tick bounds its reads (5 s pace, 5 s handoff list)", () => {
  const h = home();
  let paceOpts;
  let listTimeout;
  const spawn = (cmd, args, opts) => {
    if (args.some((x) => String(x).endsWith("handoff.mjs"))) {
      listTimeout = opts.timeout;
      return { stdout: "[]", status: 0 };
    }
    return { stdout: "", status: 0 };
  };
  const r = withHome(h, undefined, () =>
    handoverNotifyTick({ readPace: (o) => (paceOpts = o, pace(96)), spawnSync: spawn, now: () => NOW }),
  );
  assert.equal(r.fired, 95);
  assert.deepEqual(paceOpts, { timeoutMs: 5000 });
  assert.equal(listTimeout, 5000);
  assert.equal(STREAMS_TIMEOUT_MS, 5000);
});

test("env overrides thresholds, including invalid values", () => {
  const h = home();
  const { calls, fn } = collector();
  const r = tick(h, { weekly: 85, rows: [], spawn: fn, env: { FROOD_CC_HANDOVER_WARN: "80" } });
  assert.equal(r.fired, 80);
  assert.equal(calls.length, 1);
  // Invalid values fall back to the defaults (95/99).
  for (const bad of ["nope", "0", "101", ""]) {
    const h2 = home();
    const c2 = collector();
    const r2 = tick(h2, { weekly: 90, rows: [], spawn: c2.fn, env: { FROOD_CC_HANDOVER_WARN: bad } });
    assert.equal(r2.fired, null, bad);
    assert.equal(c2.calls.length, 0, bad);
    assert.equal(stateExists(h2), false, bad);
  }
  const h3 = home();
  const c3 = collector();
  assert.equal(
    tick(h3, { weekly: 99, rows: [], spawn: c3.fn, env: { FROOD_CC_HANDOVER_FINAL: "150" } }).fired,
    99,
  );
  const h4 = home();
  const c4 = collector();
  assert.equal(
    tick(h4, { weekly: 90, rows: [], spawn: c4.fn, env: { FROOD_CC_HANDOVER_FINAL: "0" } }).fired,
    null,
  );
});

test("thresholds(): parses 1..100, falls back on anything else", () => {
  assert.deepEqual(thresholds({}), { warn: 95, final: 99 });
  assert.deepEqual(thresholds({ FROOD_CC_HANDOVER_WARN: "80", FROOD_CC_HANDOVER_FINAL: "90" }), { warn: 80, final: 90 });
  assert.deepEqual(thresholds({ FROOD_CC_HANDOVER_WARN: "0" }), { warn: 95, final: 99 });
  assert.deepEqual(thresholds({ FROOD_CC_HANDOVER_FINAL: "101" }), { warn: 95, final: 99 });
  assert.deepEqual(thresholds({ FROOD_CC_HANDOVER_WARN: "NaN" }), { warn: 95, final: 99 });
});

test("ORCH_NO_NOTIFY=1 writes no state and launches nothing", () => {
  const h = home();
  const { calls, fn } = collector();
  const r = tick(h, { weekly: 99, rows: rowsOf("pending"), spawn: fn, env: { ORCH_NO_NOTIFY: "1" } });
  assert.deepEqual(r, { fired: null });
  assert.equal(calls.length, 0);
  assert.equal(stateExists(h), false);
});

test("unknown pace fires nothing and writes no state", () => {
  for (const [name, readPace] of [
    ["throw", () => { throw new Error("nope"); }],
    ["unknown", () => ({ state: "unknown", reason: "x" })],
    ["non-numeric", () => pace("high")],
    ["missing resets", () => ({ state: "on", weekly: 99 })],
    ["empty resets", () => ({ state: "on", weekly: 99, weekly_resets_at: "" })],
  ]) {
    const h = home();
    const { calls, fn } = collector();
    const r = tick(h, { rows: rowsOf("pending"), spawn: fn, readPace });
    assert.deepEqual(r, { fired: null }, name);
    assert.equal(calls.length, 0, name);
    assert.equal(stateExists(h), false, name);
  }
});

test("a non-numeric weekly (null) is not a number: the tick fires nothing and writes no state", () => {
  const h = home();
  const { calls, fn } = collector();
  const r = tick(h, { weekly: null, resets: W1, rows: rowsOf("pending"), spawn: fn });
  assert.deepEqual(r, { fired: null });
  assert.equal(calls.length, 0);
  assert.equal(stateExists(h), false);
});

test("state is written before the launch: a throwing launch does not re-fire", () => {
  const h = home();
  const bad = collector({ throwOn: "systemd-run" });
  const r1 = tick(h, { weekly: 95, rows: rowsOf("pending"), spawn: bad.fn });
  assert.equal(r1.fired, 95);
  assert.equal(bad.calls.length, 1);
  assert.ok(stateOf(h)[W1]["95"]);
  const good = collector();
  const r2 = tick(h, { weekly: 95, rows: rowsOf("pending"), spawn: good.fn });
  assert.equal(r2.fired, null);
  assert.equal(good.calls.length, 0);
});

test("systemd-run argv is exact", () => {
  const h = home();
  const { calls, fn } = collector();
  const r = tick(h, { weekly: 99, resets: W1, rows: rowsOf("pending", "consumed", "done", "parked", "stale"), spawn: fn });
  assert.equal(r.fired, 99);
  assert.equal(r.streams, 3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "systemd-run");
  assert.deepEqual(calls[0].args, [
    "--user",
    `--unit=frood-handover-notify-99-${EPOCH}`,
    "--collect",
    "--property=RuntimeMaxSec=21600",
    "--",
    process.execPath,
    BIN,
    "prompt",
    "--threshold", "99",
    "--weekly", "99",
    "--resets", W1,
    "--streams", "3",
  ]);
  assert.equal(calls[0].opts.timeout, 10_000);
});

test("a failing stream count reads as 0 open streams", () => {
  const h = home();
  const bad = collector({ throwOn: true });
  const r = withHome(h, undefined, () =>
    handoverNotifyTick({ readPace: () => pace(96), spawnSync: bad.fn, now: () => NOW }),
  );
  assert.equal(r.fired, 95);
  assert.equal(r.streams, 0);
  assert.equal(bad.calls.length, 2); // handoff list --json, then systemd-run
  assert.equal(bad.calls[0].cmd, process.execPath);
  assert.ok(bad.calls[0].args.some((a) => String(a).endsWith("handoff.mjs")));
  const i = bad.calls[1].args.indexOf("--streams");
  assert.ok(i >= 0);
  assert.equal(bad.calls[1].args[i + 1], "0");
});

test("countOpenStreams: only done/parked are excluded", () => {
  assert.equal(countOpenStreams(rowsOf("pending", "consumed", "stale", "done", "parked", "corrupt")), 4);
  assert.equal(countOpenStreams([]), 0);
  assert.equal(countOpenStreams(null), 0);
  assert.equal(countOpenStreams("nope"), 0);
});

test("defaultListStreams: unparsable output reads as []", () => {
  assert.deepEqual(defaultListStreams({ spawnSync: () => ({ stdout: "junk{", status: 0 }) }), []);
  assert.deepEqual(
    defaultListStreams({ spawnSync: () => ({ stdout: JSON.stringify(rowsOf("pending", "done")), status: 0 }) }),
    rowsOf("pending", "done"),
  );
});
function promptRun({ caps = "('actions', 'body', 'body-hyperlinks')", printed = "" } = {}) {
  const log = [];
  const fn = (cmd, args) => {
    log.push({ cmd, args });
    if (cmd === "gdbus") return { stdout: caps, status: 0 };
    return { stdout: printed, status: 0 };
  };
  return { log, fn };
}

const promptOpts = { threshold: "95", weekly: "95", resets: W1, streams: "2" };
const expectedBody = () => `Weekly 95% — resets ${formatResets(W1)}. 2 open stream(s).`;

test("prompt with actions: the notify-send --wait argv is exact (normal)", () => {
  const h = home();
  const { log, fn } = promptRun({ printed: "later" });
  const detached = [];
  const r = withHome(h, undefined, () =>
    promptNotify(promptOpts, { spawnSync: fn, spawnDetached: () => detached.push(launcherArgv()) }),
  );
  assert.deepEqual(r, { notified: true, action: "later" });
  assert.deepEqual(detached, []);
  assert.equal(log.length, 2);
  assert.equal(log[0].cmd, "gdbus");
  assert.ok(log[0].args.join(" ").includes("GetCapabilities"));
  assert.deepEqual(log[1], {
    cmd: "notify-send",
    args: ["-a", "Frood", "-u", "normal", "-A", "move=Move sessions to terminal", "-A", "later=Not now", "--wait", "Claude weekly 95%", expectedBody()],
  });
});

test("prompt with actions: final warning is critical", () => {
  const h = home();
  const { log, fn } = promptRun({ printed: "" });
  const detached = [];
  const r = withHome(h, undefined, () =>
    promptNotify({ ...promptOpts, threshold: "99", weekly: "99" }, { spawnSync: fn, spawnDetached: () => detached.push(1) }),
  );
  assert.deepEqual(r, { notified: true, action: "dismissed" });
  assert.deepEqual(detached, []);
  assert.deepEqual(log[1].args.slice(0, 4), ["-a", "Frood", "-u", "critical"]);
  assert.equal(log[1].args[log[1].args.length - 2], "Final warning: weekly 99%");
});

test("prompt: the move action starts the launcher in its own scope; later/empty spawn nothing", () => {
  const h = home();
  for (const printed of ["move", "later", ""]) {
    const { fn } = promptRun({ printed });
    const r = withHome(h, undefined, () => promptNotify(promptOpts, { spawnSync: fn }));
    assert.deepEqual(r, { notified: true, action: printed === "move" ? "move" : printed || "dismissed" });
  }
  // re-run "move" on a fresh home: gdbus reports actions support, notify-send prints "move",
  // then assert the exact systemd-run scope argv (no detached spawn)
  const mh = home();
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (cmd === "gdbus") return { stdout: "('actions', 'body', 'body-hyperlinks')", status: 0 };
    if (cmd === "notify-send") return { stdout: "move", status: 0 };
    return { stdout: "", status: 0 };
  };
  withHome(mh, undefined, () => promptNotify(promptOpts, { spawnSync: spawn }));
  const move = calls.find((c) => c.cmd === "systemd-run");
  assert.ok(move, "move must call systemd-run, not spawn the launcher detached");
  assert.equal(move.args[0], "--user");
  assert.ok(move.args.includes("--scope"));
  assert.ok(move.args.includes("--collect"));
  const unit = move.args.find((a) => String(a).startsWith("--unit="));
  assert.ok(unit, "--unit=<name> present");
  assert.match(String(unit), /^--unit=frood-handover-move-\d+$/);
  assert.ok(move.args.includes("--"));
  const py = move.args.indexOf("python3");
  assert.ok(py >= 0);
  assert.ok(String(move.args[py + 1]).endsWith("frood-cc-launcher.py"));
  assert.equal(move.args[py + 2], "handover");
  assert.equal(move.opts.stdio, "ignore");
  assert.equal(move.opts.timeout, MOVE_TIMEOUT_MS);
  assert.deepEqual(launcherArgv()[0], "python3");
  assert.deepEqual(launcherArgv()[2], "handover");
  assert.ok(launcherPath().endsWith("frood-cc-launcher.py"));
});

test("prompt without actions: fallback body ends with the command, plus a log line", () => {
  const h = home();
  for (const caps of ["('body',)", ""]) {
    const { log, fn } = promptRun({ caps });
    const r = withHome(h, undefined, () => promptNotify(promptOpts, { spawnSync: fn }));
    assert.deepEqual(r, { notified: true, action: "fallback" });
    const send = log.find((c) => c.cmd === "notify-send");
    assert.ok(send, "notify-send called");
    assert.ok(!send.args.includes("--wait"), "no --wait without actions");
    const said = send.args.join("\n");
    assert.match(said, new RegExp(`Run: python3 .*frood-cc-launcher\\.py handover$`));
    assert.ok(said.includes(expectedBody()));
  }
  const lines = withHome(h, undefined, () => fs.readFileSync(logPath(), "utf8"));
  assert.match(lines, /notification actions unsupported/);
});

test("prompt: a failing gdbus falls back, a failing notify-send notifies nothing", () => {
  const h = home();
  const throwing = () => { throw new Error("no bus"); };
  const r1 = withHome(h, undefined, () => promptNotify(promptOpts, { spawnSync: throwing }));
  assert.deepEqual(r1, { notified: true, action: "fallback" });
  const failSend = (cmd) => {
    if (cmd === "gdbus") return { stdout: "('actions',)", status: 0 };
    throw new Error("no display");
  };
  const r2 = withHome(h, undefined, () => promptNotify(promptOpts, { spawnSync: failSend }));
  assert.deepEqual(r2, { notified: false, action: null });
});

test("prompt honours ORCH_NO_NOTIFY=1", () => {
  const h = home();
  const { log, fn } = promptRun({ printed: "move" });
  let detached = 0;
  const r = withHome(h, { ORCH_NO_NOTIFY: "1" }, () =>
    promptNotify(promptOpts, { spawnSync: fn, spawnDetached: () => { detached++; } }),
  );
  assert.deepEqual(r, { notified: false, action: null });
  assert.equal(log.length, 0);
  assert.equal(detached, 0);
});

test("statusInfo: thresholds, weekly, resets and this window's fires (read-only)", () => {
  const h = home();
  withHome(h, undefined, () => {
    fs.mkdirSync(path.join(h, ".config", "orchestrator"), { recursive: true });
    fs.writeFileSync(statePath(), JSON.stringify({ [W1]: { 95: "2026-12-01T11:00:00.000Z" }, ["old"]: { 95: "x" } }));
  });
  const before = withHome(h, undefined, () => fs.readFileSync(statePath(), "utf8"));
  const s = withHome(h, undefined, () => statusInfo({ readPace: () => pace(96) }));
  assert.equal(s.warn, 95);
  assert.equal(s.final, 99);
  assert.equal(s.weekly, 96);
  assert.equal(s.resets, W1);
  assert.deepEqual(s.fired, { 95: "2026-12-01T11:00:00.000Z" });
  assert.equal(withHome(h, undefined, () => fs.readFileSync(statePath(), "utf8")), before);
  const u = withHome(h, undefined, () => statusInfo({ readPace: () => ({ state: "unknown" }) }));
  assert.equal(u.weekly, null);
  assert.equal(u.resets, null);
  assert.deepEqual(u.fired, {});
});

test("statusInfo: a null weekly prints unknown, not 0 (typeof check)", () => {
  const h = home();
  withHome(h, undefined, () => {
    fs.mkdirSync(path.join(h, ".config", "orchestrator"), { recursive: true });
    fs.writeFileSync(statePath(), JSON.stringify({ [W1]: { 95: "2026-12-01T11:00:00.000Z" } }));
  });
  const s = withHome(h, undefined, () =>
    statusInfo({ readPace: () => ({ state: "on", weekly: null, weekly_resets_at: W1 }) }),
  );
  assert.equal(s.weekly, null);
  assert.equal(s.resets, W1);
  assert.deepEqual(s.fired, { 95: "2026-12-01T11:00:00.000Z" });
});

// ---- CLI end to end (stub notify-send/gdbus/python3 on PATH: never the real ones) ----

function stubBin({ printed = "", caps = "('actions', 'body')" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-hnotify-stub-"));
  CLEAN.push(dir);
  const notifyLog = path.join(dir, "notify.log");
  const pyLog = path.join(dir, "python.log");
  const moveLog = path.join(dir, "move.log");
  fs.writeFileSync(path.join(dir, "notify-send"), `#!/bin/sh\necho "notify-send $@" >> "${notifyLog}"\nprintf '%s' "${printed}"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "gdbus"), `#!/bin/sh\nprintf '%s' "${caps}"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "python3"), `#!/bin/sh\necho "python3 $@" >> "${pyLog}"\n`, { mode: 0o755 });
  // systemd-run is stubbed on PATH: the real unit is never started in tests.
  fs.writeFileSync(path.join(dir, "systemd-run"), `#!/bin/sh\necho "systemd-run $@" >> "${moveLog}"\nexit 0\n`, { mode: 0o755 });
  return { dir, notifyLog, pyLog, moveLog };
}

function cliEnv(h, stub, extra = {}) {
  const env = { ...process.env };
  for (const k of [...ENV_KEYS, "ORCH_LAUNCH_CMD", "CC_SIDECAR", "ORCH_CC_PROJECTS"]) delete env[k];
  Object.assign(env, { ORCH_HOME: h, PATH: `${stub.dir}${path.delimiter}${process.env.PATH}`, ...extra });
  return env;
}

test("CLI prompt: move clicks through to the launcher handover (own scope: real systemd-run and real python3 never run)", () => {
  const h = home();
  const stub = stubBin({ printed: "move" });
  const r = spawnSync(process.execPath, [BIN, "prompt", "--threshold", "99", "--weekly", "99", "--resets", W1, "--streams", "1"], {
    env: cliEnv(h, stub),
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(r.status, 0, r.stderr);
  const said = fs.readFileSync(stub.notifyLog, "utf8");
  assert.match(said, /--wait/);
  assert.match(said, /-A move=Move sessions to terminal/);
  assert.match(said, /Final warning: weekly 99%/);
  const moved = fs.readFileSync(stub.moveLog, "utf8");
  assert.match(moved, /systemd-run --user --scope --collect --unit=frood-handover-move-\d+ -- python3 .*frood-cc-launcher\.py handover/);
  assert.ok(!fs.existsSync(stub.pyLog), "no real python3 (launcher) is spawned");
});

test("CLI prompt without actions: plain notice plus log line, no launcher", () => {
  const h = home();
  const stub = stubBin({ caps: "('body',)" });
  const r = spawnSync(process.execPath, [BIN, "prompt", "--threshold", "95", "--weekly", "95", "--resets", W1, "--streams", "0"], {
    env: cliEnv(h, stub),
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(r.status, 0, r.stderr);
  const said = fs.readFileSync(stub.notifyLog, "utf8");
  assert.ok(!said.includes("--wait"));
  assert.match(said, /Run: python3 .*frood-cc-launcher\.py handover/);
  assert.ok(!fs.existsSync(stub.pyLog), "launcher must not start");
  assert.match(fs.readFileSync(path.join(h, ".config", "orchestrator", "cc-handover-notify.log"), "utf8"), /actions unsupported/);
});

test("CLI status prints thresholds, weekly and fires; usage exits 2", () => {
  const h = home();
  const stub = stubBin();
  const paceBin = path.join(h, "pace-stub.mjs");
  fs.writeFileSync(paceBin, `console.log(JSON.stringify(${JSON.stringify({ state: "on", weekly: 96, weekly_resets_at: W1 })}));\n`);
  fs.mkdirSync(path.join(h, ".config", "orchestrator"), { recursive: true });
  fs.writeFileSync(
    path.join(h, ".config", "orchestrator", "cc-handover-notify.json"),
    JSON.stringify({ [W1]: { 95: "2026-12-01T11:00:00.000Z" } }),
  );
  const r = spawnSync(process.execPath, [BIN, "status"], {
    env: cliEnv(h, stub, { ORCH_PACE_BIN: paceBin }),
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /warn=95 final=99/);
  assert.match(r.stdout, new RegExp(`weekly=96 resets=${W1.replace(/[.:]/g, (c) => `\\${c}`)}`));
  assert.match(r.stdout, /fired: 95 at 2026-12-01T11:00:00\.000Z/);
  const bad = spawnSync(process.execPath, [BIN], { env: cliEnv(h, stub), encoding: "utf8", timeout: 15_000 });
  assert.equal(bad.status, 2);
});

test("CLI status prints weekly=unknown for a null weekly pace", () => {
  const h = home();
  const stub = stubBin();
  const paceBin = path.join(h, "pace-stub.mjs");
  fs.writeFileSync(paceBin, `console.log(JSON.stringify(${JSON.stringify({ state: "on", weekly: null, weekly_resets_at: W1 })}));\n`);
  fs.mkdirSync(path.join(h, ".config", "orchestrator"), { recursive: true });
  fs.writeFileSync(
    path.join(h, ".config", "orchestrator", "cc-handover-notify.json"),
    JSON.stringify({ [W1]: { 95: "2026-12-01T11:00:00.000Z" } }),
  );
  const r = spawnSync(process.execPath, [BIN, "status"], {
    env: cliEnv(h, stub, { ORCH_PACE_BIN: paceBin }),
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /warn=95 final=99/);
  assert.match(r.stdout, new RegExp(`weekly=unknown resets=${W1.replace(/[.:]/g, (c) => `\\${c}`)}`));
  assert.match(r.stdout, /fired: 95 at 2026-12-01T11:00:00\.000Z/);
});
