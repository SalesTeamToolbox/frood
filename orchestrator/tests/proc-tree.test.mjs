import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { watch, parseJsonLine, parsePsLine, processStart, killPid, procState, isZombie, sameStart } from "../bin/proc-tree.mjs";

// Only the smoke and takeover tests kill real processes, and only their own children.
const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const iso = (offsetS) => new Date(T0 + offsetS * 1000).toISOString();
const P = (pid, ppid, offsetS, cmd = "") => ({ pid, ppid, start: iso(offsetS), cmd });
const ME = process.pid;

function harness(samples, opts = {}) {
  const queue = [...samples];
  const killed = [];
  const trees = new Map();
  const w = watch(100, { everyMs: 0, since: T0, ...opts, sample: async () => queue.shift() ?? [], kill: async (pid, o) => (killed.push(pid), trees.set(pid, o?.tree), true) });
  return { w, killed, trees };
}

test("a tracked live child is killed by sweep", async () => {
  const { w, killed } = harness([[P(100, 1, 1), P(200, 100, 2), P(300, 200, 3)], [P(200, 100, 2), P(300, 200, 3), P(999, 1, 0, "unrelated")]]);
  await w.observe();
  assert.equal(w.tracked().length, 2);
  const res = await w.sweep();
  assert.deepEqual(killed.sort(), [200, 300]);
  assert.deepEqual(res.map((r) => r.pid).sort(), [200, 300]);
});

test("sweep never kills with /T: rule (a) and rule (c) victims are single pids", async () => {
  const { w, trees } = harness([[P(100, 1, 1), P(200, 100, 2)], [P(200, 100, 2)]]);
  await w.observe();
  await w.sweep();
  assert.equal(trees.get(200), false);
});

test("rule (c) single-pid kill: orphan of a gone tracked parent", async () => {
  const { w, trees } = harness([[P(100, 1, 1), P(200, 100, 2)], [P(400, 200, 5)]]);
  await w.observe();
  await w.sweep();
  assert.equal(trees.get(400), false);
});

test("a recycled parent pid held by an unrelated live process: its children are never killed", async () => {
  // tracked 200 exits; pid 200 is recycled for an unrelated program Z (start later), which spawns 500
  const { w, killed } = harness([[P(100, 1, 1), P(200, 100, 2)], [P(200, 1, 50, "Z"), P(500, 200, 60, "Z child")]]);
  await w.observe();
  await w.sweep();
  assert.deepEqual(killed, []);
});

test("a recycled rootPid held by an unrelated live process: its children are never killed", async () => {
  const { w, killed } = harness([[P(100, 1, 1)], [P(100, 1, 50, "Z"), P(500, 100, 60, "Z child")]]);
  await w.observe();
  await w.sweep();
  assert.deepEqual(killed, []);
});

test("sample parsing: a single JSON object row, an array, garbage; POSIX lstart", (t) => {
  startFixture(t);
  const row = { ProcessId: 5, ParentProcessId: 4, CommandLine: null, Start: "2026-01-01T00:00:00.0000000Z" };
  assert.deepEqual(parseJsonLine(JSON.stringify(row)), [{ pid: 5, ppid: 4, start: row.Start, cmd: "" }]);
  assert.equal(parseJsonLine(JSON.stringify([row, row])).length, 2);
  assert.equal(parseJsonLine("not json"), null);
  // a raw control character inside a CommandLine (PowerShell leaves some unescaped) must not lose the whole sample
  const ctl = parseJsonLine('[{"ProcessId":5,"ParentProcessId":4,"CommandLine":"a' + String.fromCharCode(26) + 'b","Start":"2026-01-01T00:00:00.0000000Z"}]');
  assert.equal(ctl[0].pid, 5);
  const ps = parsePsLine("  4242   1 Fri Nov 13 10:00:00 2026 bash -v foo");
  assert.equal(ps.pid, 4242);
  assert.equal(ps.ppid, 1);
  assert.equal(ps.cmd, "bash -v foo");
  assert.equal(ps.start, new Date("Fri Nov 13 10:00:00 2026").toISOString());
  assert.equal(parsePsLine("garbage"), null);
});

test("a reused pid with a different start is not killed", async () => {
  const { w, killed } = harness([[P(100, 1, 1), P(200, 100, 2)], [P(200, 1, 50, "someone else")]]);
  await w.observe();
  await w.sweep();
  assert.deepEqual(killed, []);
});

test("an orphan of a tracked parent that started after `since` is killed", async () => {
  // 200 was tracked, then died; 400 (ppid 200) appeared between samples
  const { w, killed } = harness([[P(100, 1, 1), P(200, 100, 2)], [P(400, 200, 5, "bash -v")]]);
  await w.observe();
  await w.sweep();
  assert.deepEqual(killed, [400]);
});

test("an orphan that started before `since` is never killed", async () => {
  const { w, killed } = harness([[P(100, 1, 1), P(200, 100, 2)], [P(400, 200, -30, "old")]]);
  await w.observe();
  await w.sweep();
  assert.deepEqual(killed, []);
});

test("an unrelated process, even with a matching command line, is never killed", async () => {
  const { w, killed } = harness([[P(100, 1, 1, "opencode run"), P(200, 100, 2)], [P(777, 1, 10, "opencode run"), P(778, 555, 10, "bash -v")]]);
  await w.observe();
  await w.sweep();
  assert.deepEqual(killed, []);
});

test("self and the ancestors of self and of the root are never killed", async () => {
  // root 100 is (bogusly) linked to its own ancestors and to us: none may become a victim
  const rows = [P(100, 7000, 1), P(7000, 7100, -100), P(7100, 1, -200), P(ME, 7100, 1), P(200, 100, 2), P(7001, 100, 3)];
  const { w, killed } = harness([rows, rows]);
  await w.observe();
  await w.sweep();
  for (const pid of [ME, 7000, 7100, 100]) assert.ok(!killed.includes(pid), `${pid} must not be killed`);
});

test("a child that predates its tracked parent (stale link) is not tracked", async () => {
  const { w } = harness([[P(100, 1, 5), P(200, 100, 2)]]);
  await w.observe();
  assert.equal(w.tracked().length, 0);
});

test("sampler failures give empty results and never throw", async () => {
  const w = watch(100, {
    everyMs: 0,
    since: T0,
    sample: async () => {
      throw new Error("no powershell");
    },
  });
  assert.deepEqual(await w.sweep(), []);
  w.stop();
  w.stop();
});

test("ORCH_NO_PROCTREE=1 disables the watcher", async () => {
  const before = process.env.ORCH_NO_PROCTREE;
  process.env.ORCH_NO_PROCTREE = "1";
  try {
    const w = watch(100, { everyMs: 0, since: T0, sample: async () => [P(100, 1, 1), P(200, 100, 2)], kill: async () => assert.fail("must not kill") });
    assert.deepEqual(await w.sweep(), []);
  } finally {
    if (before === undefined) delete process.env.ORCH_NO_PROCTREE;
    else process.env.ORCH_NO_PROCTREE = before;
  }
});

test("procState: reads the state letter after the last close paren; isZombie excludes self and the gone", () => {
  assert.equal(procState("1 (init) S 0 0 0 0 -1 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0"), "S");
  assert.equal(procState("2921010 (node-MainThread) Z 252820 2921010 252820 0 -1 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0"), "Z");
  assert.equal(procState("42 (weird (name) here) R 1 2 3"), "R"); // comm may contain parens: the LAST one counts
  assert.equal(procState(""), null);
  assert.equal(procState("no parens here"), null);
  assert.equal(procState(null), null);
  assert.equal(isZombie(process.pid), false, "the test process itself is never a zombie");
  assert.equal(isZombie(-1), false);
  assert.equal(isZombie(4000000000), false, "a pid that cannot exist is gone, not a zombie");
});

test("smoke: a grandchild orphaned by killing its parent is swept", { skip: process.env.ORCH_NO_PROCTREE === "1", timeout: 60_000 }, async () => {
  const pids = [];
  let w;
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return e.code === "EPERM";
    }
  };
  try {
    const since = Date.now() - 1000;
    const src = `const {spawn}=require("node:child_process");const g=spawn(process.execPath,["-e","setTimeout(()=>{},60000)"],{detached:true,stdio:"ignore",windowsHide:true});console.log(g.pid);setTimeout(()=>{},60000)`;
    const parent = spawn(process.execPath, ["-e", src], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    pids.push(parent.pid);
    const grand = await new Promise((res, rej) => {
      parent.stdout.once("data", (d) => res(Number(String(d).trim())));
      setTimeout(() => rej(new Error("no grandchild pid")), 15_000).unref();
    });
    pids.push(grand);
    w = watch(parent.pid, { everyMs: 300, since });
    const t = Date.now();
    while (!w.tracked().some((p) => p.pid === grand)) {
      assert.ok(Date.now() - t < 40_000, "watcher never saw the grandchild");
      await new Promise((r) => setTimeout(r, 250));
    }
    parent.kill(); // the parent only: the grandchild is now an orphan
    await new Promise((r) => parent.once("close", r));
    assert.ok(alive(grand), "grandchild should have survived its parent");
    const res = await w.sweep();
    assert.ok(
      res.some((r) => r.pid === grand),
      `sweep did not report the grandchild: ${JSON.stringify(res)}`,
    );
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(!alive(grand), "grandchild still alive after sweep");
  } finally {
    w?.stop();
    for (const pid of pids) {
      try {
        if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
        else process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
});

function clocked(samples, clock, opts = {}) {
  const queue = [...samples];
  const killed = [];
  const trees = [];
  const w = watch(100, { everyMs: 5000, autoPoll: false, since: T0, now: () => clock.t, ...opts, sample: async () => queue.shift() ?? [], kill: async (pid, o) => (killed.push(pid), trees.push(o?.tree), true) });
  return { w, killed, trees };
}

// Rule (c)'s born-while-alive window is `seen` (wall clock, from now()) converted to the ps clock by `+ skew`,
// plus one interval + 1 s. These two pin that conversion in both directions: drop the `+ skew` and each fails.
test("rule (c) with ps clock behind wall (skew -3 s): the window shrinks onto the ps clock", async () => {
  // 200 last seen alive at wall T0+10s = ps T0+7s; window ends at ps 7 + 5 + 1 = 13 s.
  const clock = { t: T0 + 10_000 };
  const { w, killed } = clocked(
    [[P(100, 1, -2.5), P(200, 100, -2)], [P(500, 200, 12.5, "born in window"), P(600, 200, 14, "born after window")]],
    clock,
    { clockSkewMs: -3000 },
  );
  await w.observe();
  clock.t = T0 + 70_000;
  await w.sweep();
  assert.deepEqual(killed, [500], "without the skew the window would end at ps 16 s and also take 600");
});

test("rule (c) with ps clock ahead of wall (skew +3 s): the window moves forward onto the ps clock", async () => {
  // 200 last seen alive at wall T0+10s = ps T0+13s; window ends at ps 13 + 5 + 1 = 19 s.
  const clock = { t: T0 + 10_000 };
  const { w, killed } = clocked(
    [[P(100, 1, 3.5), P(200, 100, 4)], [P(500, 200, 18.5, "born in window"), P(600, 200, 20, "born after window")]],
    clock,
    { clockSkewMs: 3000 },
  );
  await w.observe();
  clock.t = T0 + 70_000;
  await w.sweep();
  assert.deepEqual(killed, [500], "without the skew the window would end at ps 16 s and miss 500");
});

test("a -1.5 s skew does not widen the kill set: a run older than the shifted `since` is never tracked or killed", async () => {
  // Shifted since = ps T0-1.5s. Root and child started at ps -2.5 / -2 s: before the run, so not ours.
  const { w, killed } = harness([[P(100, 1, -2.5), P(200, 100, -2)], [P(200, 100, -2)]], { clockSkewMs: -1500, now: () => T0 });
  await w.observe();
  assert.equal(w.tracked().length, 0);
  assert.deepEqual(await w.sweep(), []);
  assert.deepEqual(killed, []);
});

test("rule (c): a child born while the parent was alive is killed; one born long after it was last seen is not", async () => {
  const clock = { t: T0 + 10_000 };
  const { w, killed } = clocked([[P(100, 1, 1), P(200, 100, 2)], [P(500, 200, 12, "born while alive"), P(600, 200, 60, "born long after")]], clock);
  await w.observe(); // 200 seen alive at T0+10s
  clock.t = T0 + 70_000;
  await w.sweep();
  assert.deepEqual(killed, [500]);
});

test("rule (c): a tracked parent never seen alive by a later sample has no trusted orphans", async () => {
  const clock = { t: T0 };
  const { w, killed } = clocked([[P(100, 1, 1)], [P(500, 200, 5)]], clock);
  await w.observe();
  await w.sweep();
  assert.deepEqual(killed, []);
});

test("a sampler whose start is ~1.5 s behind `since` tracks nothing without a skew shift (the bug)", async () => {
  // Default (injected sampler → skew 0): root's ps start is older than wall `since`, so rootStart is
  // never set and nothing is tracked — the production leak this fix closes.
  const { w } = harness(
    [[P(100, 1, -1.5), P(200, 100, -1.5)], [P(200, 100, -1.5)]],
    { now: () => T0 }
  );
  await w.observe();
  assert.equal(w.tracked().length, 0, "rootStart never set: everything older than `since`");
  assert.deepEqual(await w.sweep(), []);
});

test("an injected clock skew (~1.5 s behind `since`) still tracks and sweeps a reparented grandchild", async () => {
  // Shifting `since` onto the ps clock (skew -1500 ms) makes root's ps start pass startOk, so the
  // grandchild is tracked and swept even though its ps start reads behind wall `since`.
  const { w, killed } = harness(
    [[P(100, 1, -1.5), P(200, 100, -1.5)], [P(200, 100, -1.5)]],
    { clockSkewMs: -1500, now: () => T0 }
  );
  await w.observe();
  assert.equal(w.tracked().length, 1, "child tracked despite ps start behind `since`");
  assert.ok(w.tracked().some((p) => p.pid === 200), "grandchild present in tracked");
  const res = await w.sweep();
  assert.deepEqual(killed, [200]);
  assert.deepEqual(res.map((r) => r.pid).sort(), [200]);
});

test("sweep: a stale-ppid row (older than the tracked parent it points at) is never killed, and never with /T", async () => {
  const clock = { t: T0 + 10_000 };
  const { w, killed, trees } = clocked([[P(100, 1, 1), P(200, 100, 5)], [P(200, 100, 5), P(300, 200, 3, "stale ppid")]], clock);
  await w.observe();
  await w.sweep();
  assert.deepEqual(killed, [200]);
  assert.ok(trees.every((t) => t === false));
});

function startFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "proc-start-"));
  const root = path.join(dir, "proc");
  const saved = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, ORCH_PROC_ROOT: process.env.ORCH_PROC_ROOT };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.XDG_RUNTIME_DIR = dir;
  process.env.ORCH_PROC_ROOT = root;
  return root;
}

test("processStart: Linux freezes btime through suspend and refreshes it on reboot", { skip: process.platform !== "linux" }, (t) => {
  const root = startFixture(t);
  fs.mkdirSync(`${root}/sys/kernel/random`, { recursive: true });
  fs.mkdirSync(`${root}/4242`);
  const bootId = `${root}/sys/kernel/random/boot_id`;
  fs.writeFileSync(bootId, "boot-a\n");
  fs.writeFileSync(`${root}/stat`, `cpu 1 2 3\nbtime ${T0 / 1000}\nprocesses 42\n`);
  const hz = Number(execFileSync("getconf", ["CLK_TCK"], { timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }));
  const setTicks = (ticks) => fs.writeFileSync(`${root}/4242/stat`, `4242 (a ) b) S ${"0 ".repeat(18)}${ticks} 123\n`);
  setTicks(6 * hz - 1); // ps truncates even the last tick of a second
  assert.equal(processStart(4242), iso(5));
  fs.writeFileSync(`${root}/stat`, `btime ${T0 / 1000 + 9}\n`);
  assert.equal(processStart(4242), iso(5));
  setTicks(15 * hz);
  assert.equal(processStart(4242), iso(15), "pid reuse still changes the stamp");
  fs.writeFileSync(bootId, "boot-b\n");
  assert.equal(processStart(4242), iso(24));
});

test("watch: raw samples agree even when processStart is 2 s behind", { skip: process.platform !== "linux" }, async (t) => {
  const root = startFixture(t);
  fs.mkdirSync(`${root}/sys/kernel/random`, { recursive: true });
  fs.writeFileSync(`${root}/sys/kernel/random/boot_id`, "boot-watch");
  fs.mkdirSync(`${root}/4242`);
  fs.writeFileSync(`${root}/4242/stat`, `4242 (child) S ${"0 ".repeat(18)}0\n`);
  fs.writeFileSync(`${root}/stat`, `btime ${T0 / 1000}\n`);
  assert.equal(processStart(4242), iso(0));
  fs.writeFileSync(`${root}/stat`, `btime ${T0 / 1000 + 2}\n`);
  const child = P(4242, 100, 2);
  for (const delta of [0, 1]) {
    const { w, killed } = harness([[P(100, 1, 0), child], [P(4242, 1, 2 + delta)]]);
    await w.observe();
    await w.sweep();
    assert.deepEqual(killed, delta === 0 ? [4242] : [], "only exact sample-to-sample matches are swept");
  }
});

test("desk takeover recognizes a legacy whole-second ps owner", { skip: process.platform !== "linux", timeout: 20000 }, async (t) => {
  startFixture(t);
  delete process.env.ORCH_PROC_ROOT;
  const home = process.env.XDG_RUNTIME_DIR;
  const lock = path.join(home, ".config/orchestrator/desk-watch.lock");
  fs.mkdirSync(lock, { recursive: true });
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: "ignore", timeout: 15000 });
  const exited = new Promise((resolve) => child.once("exit", (_, signal) => resolve(signal)));
  try {
    const raw = execFileSync("ps", ["-o", "lstart=", "-p", String(child.pid)], {
      stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 2000, env: { ...process.env, LC_ALL: "C" },
    });
    const pid_start = new Date(raw.trim()).toISOString();
    assert.equal(processStart(child.pid), pid_start);
    fs.writeFileSync(path.join(lock, "owner"), JSON.stringify({ pid: child.pid, pid_start, token: "old", at: iso(0) }));
    const desk = fileURLToPath(new URL("../bin/desk.mjs", import.meta.url));
    const run = spawnSync(process.execPath, [desk, "watch", "--events", "--takeover", "--until-event", "0.1"], {
      env: { ...process.env, ORCH_HOME: home }, stdio: "ignore", timeout: 5000,
    });
    assert.equal(run.status, 4, "the replacement acquired the empty desk and timed out waiting for events");
    assert.equal(await exited, "SIGKILL");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
});

test("parsePsLine shares one epoch offset across rows and refreshes it next turn", { skip: process.platform !== "linux" }, async (t) => {
  const root = startFixture(t);
  fs.mkdirSync(`${root}/sys/kernel/random`, { recursive: true });
  fs.writeFileSync(`${root}/sys/kernel/random/boot_id`, "boot-rows");
  fs.writeFileSync(`${root}/stat`, `btime ${T0 / 1000}\n`);
  const row = (pid) => parsePsLine(`${pid} 1 Fri Nov 13 10:00:00 2026 bash`);
  const first = row(101);
  fs.writeFileSync(`${root}/stat`, `btime ${T0 / 1000 + 10}\n`);
  assert.equal(row(102).start, first.start);
  await Promise.resolve();
  assert.equal(Date.parse(row(101).start), Date.parse(first.start) - 10000);
});

test("wt-finish: a ps holder matches the frozen start after a 10 s clock step", { skip: process.platform !== "linux" }, async (t) => {
  const { listProcesses, killHolder } = await import("../bin/wt-finish.mjs");
  startFixture(t);
  delete process.env.ORCH_PROC_ROOT;
  // Keep the real ps snapshot and simulate a cache created before the clock advanced.
  const id = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const live = Number(fs.readFileSync("/proc/stat", "utf8").match(/^btime (\d+)$/m)[1]);
  fs.writeFileSync(path.join(process.env.XDG_RUNTIME_DIR, `frood-btime-${id}`), String(live - 10));
  const holder = listProcesses().find((row) => row.pid === ME);
  assert.ok(holder);
  const killed = [];
  const deps = { kill: (pid) => { killed.push(pid); return true; } };
  assert.equal(killHolder(holder, deps), true);
  const older = new Date(Date.parse(holder.start) - 10_000).toISOString();
  assert.equal(killHolder({ ...holder, start: older }, deps), false);
  assert.deepEqual(killed, [ME]);
});

test("processStart: missing procfs falls back to ps", { skip: process.platform !== "linux" }, (t) => {
  startFixture(t);
  const raw = execFileSync("ps", ["-o", "lstart=", "-p", String(ME)], {
    encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
  });
  assert.equal(processStart(ME), new Date(raw.trim()).toISOString());
});

test("processStart: this process has a start time, a pid that does not exist does not", (t) => {
  startFixture(t);
  delete process.env.ORCH_PROC_ROOT;
  const start = processStart(process.pid);
  assert.equal(processStart(process.pid), start);
  assert.match(String(start), /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/, `unexpected start time ${start}`);
  assert.equal(processStart(999999), null);
  assert.equal(processStart(0), null);
  assert.equal(processStart(-1), null);
  assert.equal(processStart("4242"), null, "a non-integer pid never reaches the command line");
});

test("sameStart: within the tolerance is the same process; beyond, null, or garbage is not", () => {
  const base = "2026-01-01T00:00:00.000Z";
  const plus = (ms) => new Date(Date.parse(base) + ms).toISOString();
  assert.equal(sameStart(base, plus(1000)), true, "starts 1 s apart are the same process");
  assert.equal(sameStart(base, plus(2000)), true, "starts 2 s apart are the same process");
  assert.equal(sameStart(plus(2000), base), true, "order does not matter");
  assert.equal(sameStart(base, plus(4000)), false, "starts 4 s apart are a different process");
  assert.equal(sameStart(null, base), false, "a null left side is not the same process");
  assert.equal(sameStart(base, null), false, "a null right side is not the same process");
  assert.equal(sameStart(base, "not-a-time"), false, "an unparseable right side is not the same process");
  assert.equal(sameStart("not-a-time", base), false, "an unparseable left side is not the same process");
  assert.equal(sameStart("", base), false, "an empty string is not parseable");
});

test("killPid always returns a Promise and a dead pid resolves false", async () => {
  const p = killPid(999999);
  assert.ok(p instanceof Promise);
  assert.equal(await p, false);
});
