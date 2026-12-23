import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { decideStep, driveOnce, handleEvent, pendingEscalations, sweepOrphans, sweepZombies, sweepForeignErrors } from "../bin/desk.mjs";
import { appendAck, appendEvent, orchRoot, pruneStream, readAckLines, readEvents, unhandled } from "../bin/handoff.mjs";
import { processStart } from "../bin/proc-tree.mjs";
import { sweepRepage, readDaemonState, writeStartQueue, notifyHeldSession } from "../bin/desk.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "desk.mjs");
const CLEAN = [];
const REAL_HOME = os.homedir();
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});
// Shared hermetic guard: snapshot the real home's escalations.jsonl rows that could only come
// from a test leak (rows naming a /tmp path, or whose stream has no stream file under the real
// home) before this file's tests, and assert they are byte-identical after. Live-desk rows for
// real streams are excluded so the guard does not flake on concurrent live-daemon activity.
const daemonRealEscFile = path.join(os.homedir(), ".config", "orchestrator", "desk-daemon", "escalations.jsonl");
let daemonRealEscBefore = null;
function daemonRealEscTmpRows() {
  return (fs.existsSync(daemonRealEscFile) ? fs.readFileSync(daemonRealEscFile, "utf8") : "")
    .split("\n")
    .filter(Boolean)
    .filter((l) => {
      try {
        const e = JSON.parse(l);
        const s = String(e.reason ?? "") + String(e.key ?? "");
        if (s.includes(os.tmpdir())) return true;
        const stream = String(e.stream ?? "");
        if (stream && !fs.existsSync(path.join(os.homedir(), ".config", "orchestrator", "streams", `${stream}.json`))) return true;
      } catch {}
      return false;
    });
}
before(() => { daemonRealEscBefore = daemonRealEscTmpRows(); });
after(() => {
  assert.deepEqual(daemonRealEscTmpRows(), daemonRealEscBefore, "real-home escalations.jsonl gained tmp-named or streamless rows — an ORCH_HOME leak");
});

function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-daemon-"));
  CLEAN.push(h);
  return h;
}
const sdir = (h) => path.join(h, ".config", "orchestrator", "streams");
function mkStream(h, name = "m6a") {
  fs.mkdirSync(sdir(h), { recursive: true });
  fs.writeFileSync(
    path.join(sdir(h), `${name}.json`),
    JSON.stringify({ name, repo: "", plan: "", status: "active", next: "n", done: "", waiting: "", written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null }),
  );
}
function inHome(h, fn) {
  const saved = process.env.ORCH_HOME;
  process.env.ORCH_HOME = h;
  if (path.resolve(orchRoot()) === path.resolve(REAL_HOME)) {
    if (saved === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = saved;
    throw new Error("orchRoot resolved to the real home — refusing");
  }
  const restore = () => {
    if (saved === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = saved;
  };
  let out;
  try {
    out = fn();
  } catch (e) {
    restore();
    throw e;
  }
  // An async body keeps the env for the WHOLE body: the restore runs only once the returned promise settles.
  if (out && typeof out.then === "function") {
    return (async () => {
      try {
        return await out;
      } finally {
        restore();
      }
    })();
  }
  restore();
  return out;
}
const lockDirOf = (h) => path.join(h, ".config", "orchestrator", "desk-watch.lock");
const cli = (h, args, extraEnv = {}) => spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, ORCH_HOME: h, ...extraEnv }, encoding: "utf8" });
const DRY = { ORCH_DAEMON_DRY_RUN: "1", ORCH_NO_NOTIFY: "1" };
const at = () => new Date().toISOString();

function mkTicket(h, slug = "t1", over = {}) {
  const runDir = path.join(h, "reports", slug);
  fs.mkdirSync(runDir, { recursive: true });
  const t = { ticket: slug, worktree: path.join(h, "wt", slug), branch: `feat/${slug}`, base: "HEAD", mandate: path.join(runDir, "mandate.md"), report: path.join(runDir, "report.md"), max_rounds: 3, senior_trigger: null, repo: "", merge: "ff", ...over };
  fs.writeFileSync(path.join(runDir, "ticket.json"), JSON.stringify(t));
  fs.writeFileSync(t.mandate, "mandate\n");
  fs.writeFileSync(t.report, "report\n");
  fs.mkdirSync(t.worktree, { recursive: true });
  if (!fs.existsSync(path.join(t.worktree, ".git"))) fs.writeFileSync(path.join(t.worktree, ".git"), "gitdir: placeholder\n"); // open ticket, like desk.test.mjs mkTicket
  return t;
}
const gitRepo = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-dgit-"));
  CLEAN.push(dir);
  const g = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  g("init", "-b", "main");
  g("config", "user.email", "daemon@example.com");
  g("config", "user.name", "daemon");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  g("add", "a.txt");
  g("commit", "-m", "base");
  return { dir, head: g("rev-parse", "HEAD") };
};
const evQ = (run, out, ticket, agent = "worker") => ({ key: `run:${run}:queued`, kind: "queued", run, out, agent, ticket, pid: process.pid, pid_start: processStart(process.pid), at: at() });
const evDone = (run, out, agent = "worker", over = {}) => ({ key: `run:${run}:done`, kind: "run-done", run, out, agent, exit: 0, outcome: "done", at: at(), ...over });
const daemonState = (h) => JSON.parse(fs.readFileSync(path.join(h, ".config", "orchestrator", "desk-daemon", "state.json"), "utf8"));
const escLines = (h) => fs.readFileSync(path.join(h, ".config", "orchestrator", "desk-daemon", "escalations.jsonl"), "utf8").split("\n").filter(Boolean);

test("driveOnce (dry): a worker run-done becomes ACTION critic, then critic-inflight once queued", async () => {
  const h = home();
  mkStream(h);
  const t = mkTicket(h);
  const out = path.join(h, "reports", "t1", "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(h, "reports", "t1", "ticket.json")));
    appendEvent("m6a", evDone("t1/worker-r1", out));
  });
  const dry = { ORCH_DAEMON_DRY_RUN: "1", ORCH_NO_NOTIFY: "1" };
  const saved = { ...process.env };
  Object.assign(process.env, dry);
  try {
    const first = await inHome(h, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(first.length, 1);
    assert.equal(first[0].outcome, "critic");
    assert.match(first[0].line, /^critic r1/);
    // The critic run is now queued (oc-worker dispatched): re-stepping the same key must not spawn a second one.
    const findings = path.join(h, "reports", "t1", "findings-r1.md");
    inHome(h, () => appendEvent("m6a", evQ("t1/findings-r1", findings, path.join(h, "reports", "t1", "ticket.json"), "critic")));
    const second = await inHome(h, () => handleEvent("m6a", "run:t1/worker-r1:done", undefined));
    assert.equal(second.outcome, "critic-inflight");
  } finally {
    for (const k of Object.keys(dry)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test("driveOnce (dry): a blocked_question pages exactly once", async () => {
  const h = home();
  mkStream(h);
  const t = mkTicket(h);
  const out = path.join(h, "reports", "t1", "worker-r1.md");
  fs.writeFileSync(out, "blocked\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(h, "reports", "t1", "ticket.json")));
    appendEvent("m6a", evDone("t1/worker-r1", out, "worker", { outcome: "blocked_question" }));
  });
  const saved = { ...process.env };
  Object.assign(process.env, DRY);
  try {
    const first = await inHome(h, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(first[0].outcome, "paged");
    assert.equal(escLines(h).length, 1);
    assert.match(escLines(h)[0], /blocked_question|question/);
    const second = await inHome(h, () => handleEvent("m6a", "run:t1/worker-r1:done", undefined));
    assert.equal(second.outcome, "paged", "replay of a paged key never re-pages");
    assert.equal(escLines(h).length, 1, "exactly once");
    assert.deepEqual(daemonState(h).paged, ["run:t1/worker-r1:done"]);
  } finally {
    for (const k of Object.keys(DRY)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test("driveOnce: a finished critic run becomes a verdict and its run-done leaves unhandled", async () => {
  const h = home();
  mkStream(h);
  const repo = gitRepo();
  const t = mkTicket(h, "t1", { worktree: repo.dir, base: "main" });
  const findings = path.join(h, "reports", "t1", "findings-r1.md");
  fs.writeFileSync(findings, "VERDICT: APPROVED\nTESTS: none\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/critic-r1", findings, path.join(h, "reports", "t1", "ticket.json"), "critic"));
    appendEvent("m6a", evDone("t1/critic-r1", findings, "critic"));
  });
  const saved = { ORCH_NO_NOTIFY: process.env.ORCH_NO_NOTIFY };
  process.env.ORCH_NO_NOTIFY = "1";
  try {
    const r = await inHome(h, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(r.length, 1);
    assert.equal(r[0].outcome, "verdict", JSON.stringify(r));
    const keys = inHome(h, () => readEvents("m6a").map((e) => e.key));
    assert.ok(keys.includes("verdict:t1/critic-r1"), "verdict event appended");
    const acks = inHome(h, () => readAckLines("m6a"));
    assert.ok(acks.some((l) => l.key === "run:t1/critic-r1:done" && l.resolved), "run-done resolved-acked");
    const un = inHome(h, () => unhandled("m6a"));
    assert.ok(!un.some((e) => e.key === "run:t1/critic-r1:done"), "handled run-done leaves unhandled");
  } finally {
    if (saved.ORCH_NO_NOTIFY === undefined) delete process.env.ORCH_NO_NOTIFY;
    else process.env.ORCH_NO_NOTIFY = saved.ORCH_NO_NOTIFY;
  }
});

for (const revision of [false, true]) {
  test(`resume attachment: ${revision ? "revision" : "timeout"} uses only a working board owner`, () => {
    const h = home();
    const t = mkTicket(h, "t1", { repo: h });
    const dir = path.dirname(t.report);
    const tp = path.join(dir, "ticket.json");
    const run = "t1/worker-r1";
    const out = path.join(dir, "worker-r1.md");
    const queued = evQ(run, out, tp, "worker-free");
    const done = evDone(run, out, "worker-free", {
      session: "ses_worker", ...(revision ? {} : { exit: "timeout", outcome: "timeout" }),
    });
    const verdict = { key: `verdict:${run}`, kind: "verdict", effective: "CHANGES_REQUESTED", findings: path.join(dir, "findings-r1.md") };
    const events = new Map((revision ? [queued, done, verdict] : [queued, done]).map(e => [e.key, e]));
    const key = revision ? verdict.key : done.key;
    const resume = () => decideStep("m6a", key, events, []).action;
    const plain = resume();
    assert.match(plain, revision ? /^ACTION resume-worker .* --agent worker-free / : /^ACTION resume-worker .* --role worker /);
    assert.doesNotMatch(plain, / --(ticket|owner)\b/);
    const file = path.join(h, ".opencode", "board", "tickets", "t1.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const board = (stage, owner) => fs.writeFileSync(file, JSON.stringify({ stage, assignment: { owner }, rounds: [] }));
    board("queued", "old-owner");
    assert.equal(resume(), plain);
    board("working", null);
    assert.equal(resume(), plain);
    for (const owner of ["desk owner", " ", "desk\nowner", "desk;echo", "$(echo owner)", "desk'owner", "--agent"]) {
      board("working", owner);
      assert.equal(resume(), "ESCALATE resume-unsupported-owner t1");
    }
    board("working", "desk-owner");
    const action = resume();
    assert.match(action, / --ticket t1 --owner desk-owner /);

    // A refused attach writes queued then run-done before exiting 7, without a session.
    const next = path.join(dir, "worker-r2.md");
    const q = evQ("t1/worker-r2", next, tp, "worker-free");
    const failure = evDone(q.run, next, q.agent, { exit: "error", outcome: "error", session: null });
    events.set(q.key, q);
    events.set(failure.key, failure);
    const ack = { key, ticket: "t1", action };
    assert.equal(decideStep("m6a", failure.key, events, [ack]).action, `ESCALATE resume-spawn-failed ${next}`);
    assert.equal(decideStep("m6a", failure.key, events, []).action, `ESCALATE worker-error ${next}`);
  });
}

test("driveOnce (dry): a timed-out worker-nvidia run resumes on a fresh out with the mandate prompt", async () => {
  const h = home();
  mkStream(h);
  const t = mkTicket(h);
  const out = path.join(h, "reports", "t1", "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(h, "reports", "t1", "ticket.json"), "worker-nvidia"));
    appendEvent("m6a", evDone("t1/worker-r1", out, "worker-nvidia", { outcome: "timeout", session: "ses_nvidia" }));
  });
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_DAEMON_DRY_RUN: "1", ORCH_NO_NOTIFY: "1" });
  try {
    const first = await inHome(h, async () => await driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(first.length, 1);
    assert.equal(first[0].outcome, "resume", JSON.stringify(first));
    // nextOutTaken checks worker-r<nr+1>.md, so the fresh slot is worker-r2.md (never the timed-out run's own out).
    assert.match(first[0].line, /--out .*worker-r2\.md/, "resume names the fresh next out");
    assert.match(first[0].line, /--prompt .*mandate\.md/, "resume restates the task from the Mandate");
    assert.ok(!first[0].line.includes("worker-prompt-r1"), "prompt is the Mandate, never the unwritten worker-prompt-r1.md");
    assert.ok(!first[0].line.includes("--fallback"), "no hand-typed paid-first fallback");
  } finally {
    for (const k of Object.keys({ ORCH_DAEMON_DRY_RUN: 1, ORCH_NO_NOTIFY: 1 })) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test("daemon start refuses a live session lock; takes a stale one; stop clears it", () => {
  const h = home();
  mkStream(h);
  fs.mkdirSync(lockDirOf(h), { recursive: true });
  const ownerFile = path.join(lockDirOf(h), "owner");
  // live session owner: this very process
  fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, pid_start: processStart(process.pid), at: at(), token: "live", by: "oc" }));
  const refused = cli(h, ["daemon", "start", "--interval", "1"], DRY);
  assert.equal(refused.status, 3, refused.stderr);
  assert.match(refused.stderr, /desk-watch: running as pid/);
  // stale owner: a recycled pid record (alive pid, wrong start) with an old heartbeat
  fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, pid_start: "2020-01-01T00:00:00.000Z", at: "2020-01-01T00:00:00.000Z", token: "stale" }));
  const started = cli(h, ["daemon", "start", "--interval", "1"], DRY);
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stdout, /daemon started pid=\d+ log=/);
  const owner = JSON.parse(fs.readFileSync(ownerFile, "utf8"));
  assert.equal(owner.kind, "daemon");
  assert.notEqual(owner.pid, process.pid);
  // a second start refuses the live daemon
  const second = cli(h, ["daemon", "start", "--interval", "1"], DRY);
  assert.equal(second.status, 3);
  const daemonPid = owner.pid;
  assert.ok(daemonPid > 0);
  const stopped = cli(h, ["daemon", "stop"]);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.match(stopped.stdout, new RegExp(`daemon: stopped pid ${daemonPid}`));
  assert.ok(!fs.existsSync(lockDirOf(h)), "stop releases the lock");
  assert.equal(cli(h, ["daemon", "stop"]).status, 0, "stop on no lock is 0");
});

// A live dummy owner (one `sleep` this test started): _run --wait-lock stays up and logs one
// waiting line; after that one pid dies it takes the lock within a bounded time; SIGTERM exits 0.
test("daemon _run --wait-lock waits behind a live owner, then takes over when it exits", { skip: process.platform === "win32" ? "POSIX sleep stub" : false, timeout: 90000 }, async () => {
  const h = home();
  mkStream(h);
  const dummy = spawn("sleep", ["120"]);
  const dummyPid = dummy.pid;
  const ownerFile = path.join(lockDirOf(h), "owner");
  fs.mkdirSync(lockDirOf(h), { recursive: true });
  // --interval 30: the dummy's heartbeat stays fresh for 90s, so takeLock keeps refusing (code 3)
  // and the waiter never takes the lock early via the stale-owner rule.
  fs.writeFileSync(ownerFile, JSON.stringify({ pid: dummyPid, pid_start: processStart(dummyPid), at: at(), token: "live", by: "oc" }));
  const logFile = path.join(h, "wait.log");
  const logFd = fs.openSync(logFile, "a");
  const child = spawn(process.execPath, [BIN, "daemon", "_run", "--wait-lock", "--interval", "30", "--by", "cc"], {
    env: { ...process.env, ORCH_HOME: h, ORCH_DAEMON_WAIT_POLL_S: "1", ORCH_DAEMON_DRY_RUN: "1", ORCH_NO_NOTIFY: "1" },
    stdio: ["ignore", "ignore", logFd],
  });
  const exited = new Promise((res) => child.once("exit", (code, signal) => res({ code, signal })));
  try {
    await new Promise((r) => setTimeout(r, 2500)); // two short polls at 1s
    assert.equal(child.exitCode, null, "still running while the owner is live");
    try {
      process.kill(child.pid, 0);
    } catch {
      assert.fail("wait-lock child died while the owner was live");
    }
    const waiting = fs.readFileSync(logFile, "utf8").split("\n").filter((l) => l.includes("waiting to take over"));
    assert.equal(waiting.length, 1, "exactly one waiting line");
    assert.match(waiting[0], new RegExp(`lock held by pid ${dummyPid} \\(by oc\\)`));
    dummy.kill("SIGKILL"); // the one pid this test started
    await new Promise((res) => dummy.once("exit", res));
    const end = Date.now() + 15000;
    let owner = null;
    while (Date.now() < end) {
      try {
        owner = JSON.parse(fs.readFileSync(ownerFile, "utf8"));
      } catch {}
      if (owner?.pid === child.pid && owner?.kind === "daemon") break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(owner?.pid, child.pid, "took the lock after the owner exited");
    assert.equal(fs.readFileSync(logFile, "utf8").split("\n").filter((l) => l.includes("waiting to take over")).length, 1, "still one waiting line");
    child.kill("SIGTERM");
    const done = await Promise.race([exited, new Promise((r) => setTimeout(() => r(null), 8000))]);
    assert.ok(done, "SIGTERM exited the daemon promptly");
    assert.equal(done.code, 0);
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {}
    try {
      dummy.kill("SIGKILL");
    } catch {}
    fs.closeSync(logFd);
  }
});

// SIGTERM while waiting (before any takeover) exits 0 at once — well under the 30s poll.
test("daemon _run --wait-lock exits 0 promptly on SIGTERM while waiting", { skip: process.platform === "win32" ? "POSIX sleep stub" : false, timeout: 60000 }, async () => {
  const h = home();
  mkStream(h);
  const dummy = spawn("sleep", ["120"]);
  fs.mkdirSync(lockDirOf(h), { recursive: true });
  fs.writeFileSync(path.join(lockDirOf(h), "owner"), JSON.stringify({ pid: dummy.pid, pid_start: processStart(dummy.pid), at: at(), token: "live", by: "oc" }));
  const logFile = path.join(h, "wait-sig.log");
  const logFd = fs.openSync(logFile, "a");
  const child = spawn(process.execPath, [BIN, "daemon", "_run", "--wait-lock", "--interval", "30", "--by", "cc"], {
    env: { ...process.env, ORCH_HOME: h, ORCH_DAEMON_WAIT_POLL_S: "30", ORCH_DAEMON_DRY_RUN: "1", ORCH_NO_NOTIFY: "1" },
    stdio: ["ignore", "ignore", logFd],
  });
  const exited = new Promise((res) => child.once("exit", (code) => res(code)));
  try {
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      try {
        if (fs.readFileSync(logFile, "utf8").includes("waiting to take over")) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(fs.readFileSync(logFile, "utf8").includes("waiting to take over"), "the waiter logged its line");
    const t0 = Date.now();
    child.kill("SIGTERM");
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r(null), 8000))]);
    assert.equal(code, 0, "SIGTERM while waiting exits 0");
    assert.ok(Date.now() - t0 < 8000, "promptly, not after sleeping out the 30s poll");
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {}
    try {
      dummy.kill("SIGKILL");
    } catch {}
    fs.closeSync(logFd);
  }
});

// Without --wait-lock, _run behaves exactly as today: exit 3 on a live owner.
test("daemon _run without --wait-lock still exits 3 on a live owner", { skip: process.platform === "win32" ? "POSIX sleep stub" : false } , () => {
  const h = home();
  mkStream(h);
  const dummy = spawn("sleep", ["120"]);
  try {
    fs.mkdirSync(lockDirOf(h), { recursive: true });
    fs.writeFileSync(path.join(lockDirOf(h), "owner"), JSON.stringify({ pid: dummy.pid, pid_start: processStart(dummy.pid), at: at(), token: "live", by: "oc" }));
    const r = spawnSync(process.execPath, [BIN, "daemon", "_run", "--interval", "30", "--by", "cc"], {
      env: { ...process.env, ORCH_HOME: h, ORCH_NO_NOTIFY: "1" },
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stderr, /desk-watch: running as pid/);
  } finally {
    try {
      dummy.kill("SIGKILL");
    } catch {}
  }
});

// `daemon start --wait-lock` against a live dummy owner: the child waits behind it and the parent
// reports the owner pid at the timeout, exiting 0 without taking the lock.
test("daemon start --wait-lock waits behind a live owner and names it", { skip: process.platform === "win32" ? "POSIX sleep stub" : false, timeout: 30000 }, () => {
  const h = home();
  mkStream(h);
  const dummy = spawn("sleep", ["120"]);
  const dummyPid = dummy.pid;
  try {
    fs.mkdirSync(lockDirOf(h), { recursive: true });
    fs.writeFileSync(path.join(lockDirOf(h), "owner"), JSON.stringify({ pid: dummyPid, pid_start: processStart(dummyPid), at: at(), token: "live", by: "oc" }));
    const r = cli(h, ["daemon", "start", "--interval", "1", "--wait-lock"], { ...DRY, ORCH_DAEMON_START_WAIT_MS: "300", ORCH_DAEMON_WAIT_POLL_S: "1" });
    assert.equal(r.status, 0, r.stderr);
    const m = r.stdout.match(/daemon waiting for lock pid=(\d+) owner=(\d+) log=/);
    assert.ok(m, `expected "daemon waiting for lock pid=<child> owner=<pid> log=..." got: ${r.stdout}`);
    assert.equal(m[2], String(dummyPid), "owner is the dummy pid");
    const childPid = Number(m[1]);
    assert.ok(childPid > 0 && childPid !== dummyPid, "names a distinct child pid");
    // the waiter is still up; stop it (its pid only, never by name)
    try { process.kill(childPid, "SIGKILL"); } catch {}
  } finally {
    try { dummy.kill("SIGKILL"); } catch {}
  }
});

// A child that is alive at the timeout but has not logged the waiting line (still slow to boot)
// is reported as "daemon still starting" with a log tail, exit 0 — distinct from waiting for a lock.
test("daemon start --wait-lock reports a slow-to-boot child as still starting", { skip: process.platform === "win32" ? "POSIX sleep stub" : false, timeout: 30000 }, () => {
  const h = home();
  mkStream(h);
  // Busy-loop at node startup so the child is still booting when the parent's timeout fires.
  const slowBoot = path.join(os.tmpdir(), `orch-slow-boot-${process.pid}-${Date.now()}.mjs`);
  fs.writeFileSync(slowBoot, "const s=Date.now();while(Date.now()-s<350){}\n");
  try {
    const r = cli(h, ["daemon", "start", "--interval", "1", "--wait-lock"], { ...DRY, ORCH_DAEMON_START_WAIT_MS: "50", ORCH_DAEMON_WAIT_POLL_S: "1", NODE_OPTIONS: `--require ${slowBoot}` });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /daemon still starting pid=(\d+) log=/);
    const childPid = Number(r.stdout.match(/daemon still starting pid=(\d+) log=/)[1]);
    assert.ok(childPid > 0, "names the child pid");
    try { process.kill(childPid, "SIGKILL"); } catch {}
  } finally {
    try { fs.unlinkSync(slowBoot); } catch {}
  }
});

// Without --wait-lock, `daemon start` keeps today's output and exit code against a live owner.
test("daemon start without --wait-lock against a live owner keeps exit 3", { skip: process.platform === "win32" ? "POSIX sleep stub" : false }, () => {
  const h = home();
  mkStream(h);
  const dummy = spawn("sleep", ["120"]);
  const dummyPid = dummy.pid;
  try {
    fs.mkdirSync(lockDirOf(h), { recursive: true });
    fs.writeFileSync(path.join(lockDirOf(h), "owner"), JSON.stringify({ pid: dummyPid, pid_start: processStart(dummyPid), at: at(), token: "live", by: "oc" }));
    const r = cli(h, ["daemon", "start", "--interval", "1"], DRY);
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stderr, /desk-watch: running as pid/);
  } finally {
    try { dummy.kill("SIGKILL"); } catch {}
  }
});

test("daemon status names a daemon owner and pending escalations", () => {
  const h = home();
  mkStream(h);
  fs.mkdirSync(lockDirOf(h), { recursive: true });
  fs.writeFileSync(
    path.join(lockDirOf(h), "owner"),
    JSON.stringify({ pid: process.pid, pid_start: processStart(process.pid), at: at(), token: "d", kind: "daemon", log: "/tmp/daemon.log" }),
  );
  const ddir = path.join(h, ".config", "orchestrator", "desk-daemon");
  fs.mkdirSync(ddir, { recursive: true });
  fs.writeFileSync(path.join(ddir, "escalations.jsonl"), JSON.stringify({ at: at(), stream: "m6a", key: "run:t1/worker-r1:done", reason: "worker-blocked /x" }) + "\n");
  const r = cli(h, ["daemon", "status"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /watch live pid=\d+ \(daemon\) heartbeat \ds ago \(start verified\) log=\/tmp\/daemon\.log/);
  assert.match(r.stdout, /escalations pending: 1/);
  assert.match(r.stdout, /run:t1\/worker-r1:done worker-blocked/);
});

test("desk-check does not page on an unresolved ESCALATE with zero unhandled events", async () => {
  const h = home();
  mkStream(h);
  inHome(h, () => appendAck("m6a", "run:t1/worker-r1:done", "ESCALATE worker-blocked /x/out.md", { ticket: "t1" }));
  const r = await inHome(h, async () => (await import("../bin/desk-check.mjs")).check());
  assert.deepEqual(r, { code: 0 });
});

// A stub notify-send on PATH records desktop pages; ORCH_NO_NOTIFY is cleared so notifyDesktop really runs.
async function pagedDesktop(h, held) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "orch-notify-"));
  CLEAN.push(bin);
  const log = path.join(bin, "pages.log");
  fs.writeFileSync(path.join(bin, "notify-send"), `#!/bin/sh\necho "$@" >> "${log}"\n`, { mode: 0o755 });
  mkStream(h);
  if (held) {
    const sp = path.join(sdir(h), "m6a.json");
    const patch = held === "done" ? { status: "done" } : { held_by: "cc" };
    fs.writeFileSync(sp, JSON.stringify({ ...JSON.parse(fs.readFileSync(sp, "utf8")), ...patch }));
  }
  mkTicket(h);
  const tp = path.join(h, "reports", "t1", "ticket.json");
  const tj = JSON.parse(fs.readFileSync(tp, "utf8"));
  delete tj.worktree;
  fs.writeFileSync(tp, JSON.stringify(tj));
  const findings = path.join(h, "reports", "t1", "findings-r1.md");
  fs.writeFileSync(findings, "VERDICT: CHANGES_REQUESTED\nTESTS: none\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/findings-r1", findings, tp, "critic"));
    appendEvent("m6a", evDone("t1/findings-r1", findings, "critic", { outcome: "error" }));
  });
  const saved = { ...process.env };
  delete process.env.ORCH_NO_NOTIFY;
  // This helper asserts the real desktop page path from a temp ORCH_HOME: opt in past the tmp-home guard.
  process.env.ORCH_DESKTOP_NOTIFY = "1";
  process.env.ORCH_TEST_ALLOW_NOTIFY = "1";
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;
  const errs = [];
  const origErr = console.error;
  console.error = (...a) => errs.push(a.join(" "));
  try {
    // a done stream is not polled (its escalations come from a direct step), so hand the event over explicitly
    if (held === "done") await inHome(h, async () => await handleEvent("m6a", "run:t1/findings-r1:done", undefined));
    else await inHome(h, async () => await driveOnce({ lastPoll: null, printed: new Set() }, {}));
  } finally {
    console.error = origErr;
    process.env.PATH = saved.PATH;
    if (saved.ORCH_NO_NOTIFY !== undefined) process.env.ORCH_NO_NOTIFY = saved.ORCH_NO_NOTIFY;
    if (saved.ORCH_DESKTOP_NOTIFY === undefined) delete process.env.ORCH_DESKTOP_NOTIFY;
    else process.env.ORCH_DESKTOP_NOTIFY = saved.ORCH_DESKTOP_NOTIFY;
    if (saved.ORCH_TEST_ALLOW_NOTIFY === undefined) delete process.env.ORCH_TEST_ALLOW_NOTIFY;
    else process.env.ORCH_TEST_ALLOW_NOTIFY = saved.ORCH_TEST_ALLOW_NOTIFY;
  }
  // an orphan notice is a detached helper: wait (briefly) for it to reach the stub when one is expected
  if (held !== true) for (let i = 0; i < 100 && !fs.existsSync(log); i++) await new Promise((r) => setTimeout(r, 50));
  return { pages: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "", errs };
}

test("escalation on a held stream with no reachable session leaves the desktop quiet", async () => {
  const { pages, errs } = await pagedDesktop(home(), true);
  assert.equal(pages, "");
  assert.ok(errs.some((e) => /escalation left for holder cc \(no reachable session\)/.test(e)), errs.join("\n"));
});

test("escalation on an unheld stream pages the desktop", async () => {
  const { pages } = await pagedDesktop(home(), false);
  assert.match(pages, /orchestrator desk/);
  // The notice cuts each reason at 110 chars (orphan-notice.mjs:37), so pin the escalation kind at the start of the reason, not a phrase whose position depends on the tmp path length.
  assert.match(pages, /verdict-failed/);
  assert.match(pages, /Open in CC \(Claude Code\)/);
});

test("escalation on a done stream gets a plain desktop page with no resolve action", async () => {
  const { pages } = await pagedDesktop(home(), "done");
  assert.match(pages, /orchestrator desk/);
  assert.match(pages, /lacks worktree/);
  assert.doesNotMatch(pages, /Open in CC \(Claude Code\)/);
});

test("driveOnce: a verdict that cannot run pages exactly once, naming the fix", async () => {
  const h = home();
  mkStream(h);
  mkTicket(h);
  // Ticket without worktree, like the live m3-pipeline ticket: verdict cannot run.
  const tp = path.join(h, "reports", "t1", "ticket.json");
  const tj = JSON.parse(fs.readFileSync(tp, "utf8"));
  delete tj.worktree;
  fs.writeFileSync(tp, JSON.stringify(tj));
  const findings = path.join(h, "reports", "t1", "findings-r1.md");
  fs.writeFileSync(findings, "VERDICT: CHANGES_REQUESTED\nTESTS: none\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/findings-r1", findings, tp, "critic"));
    appendEvent("m6a", evDone("t1/findings-r1", findings, "critic", { outcome: "error" }));
  });
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  // Daemon ctx persists across polls: reuse it, like daemonRun does.
  const ctx = { lastPoll: null, printed: new Set() };
  try {
    const first = await inHome(h, async () => await driveOnce(ctx, {}));
    assert.equal(first.length, 1);
    assert.equal(first[0].outcome, "paged");
    assert.equal(escLines(h).length, 1);
    assert.match(escLines(h)[0], /lacks worktree/);
    const second = await inHome(h, async () => await driveOnce(ctx, {}));
    assert.equal(second.length, 0, "acked nothing new, verdict already recorded as paged");
    assert.equal(escLines(h).length, 1, "a stuck key never re-pages, on any path");
    assert.deepEqual(daemonState(h).paged, ["run:t1/findings-r1:done"]);
  } finally {
    for (const k of Object.keys({ ORCH_NO_NOTIFY: 1, ORCH_AWAIT_QUEUED_MS: 1 })) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test("verdict names the exact ticket problem", () => {
  const h = home();
  mkStream(h);
  mkTicket(h);
  const findings = path.join(h, "reports", "t1", "findings-r1.md");
  fs.writeFileSync(findings, "VERDICT: APPROVED\n");
  // Never queued at all.
  let r = cli(h, ["verdict", "m6a", "t1/nope", "--findings", findings]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no run t1\/nope/);
  inHome(h, () => appendEvent("m6a", evQ("t1/findings-r1", findings, path.join(h, "reports", "t1", "ticket.json"), "critic")));
  // Ticket without worktree.
  const tp = path.join(h, "reports", "t1", "ticket.json");
  const tj = JSON.parse(fs.readFileSync(tp, "utf8"));
  delete tj.worktree;
  fs.writeFileSync(tp, JSON.stringify(tj));
  r = cli(h, ["verdict", "m6a", "t1/findings-r1", "--findings", findings]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /lacks worktree/);
});

test("doCritic pages critic-spawn-failed when the spawn never queues (and retries on the next poll)", async () => {
  const h = home();
  mkStream(h);
  const t = mkTicket(h);
  const out = path.join(h, "reports", "t1", "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(h, "reports", "t1", "ticket.json")));
    appendEvent("m6a", evDone("t1/worker-r1", out));
  });
  // Point the ticket worktree at a path whose spawn instantly dies: oc-worker exits
  // before writing its queued event, so nothing ever appears. Keep the .git marker
  // so the ticket still reads as open (closedTicket treats a missing .git as merged).
  const tp = path.join(h, "reports", "t1", "ticket.json");
  const tj = JSON.parse(fs.readFileSync(tp, "utf8"));
  tj.worktree = path.join(h, "wt", "gone");
  fs.mkdirSync(tj.worktree, { recursive: true });
  fs.writeFileSync(path.join(tj.worktree, ".git"), "gitdir: placeholder\n");
  fs.writeFileSync(tp, JSON.stringify(tj));
  // The spawn must die before it queues. A findings file that already exists does that: oc-worker --stream refuses a
  // used --out (exit 2) before writing the queued event. (Before --stream was passed, every spawn "never queued".)
  fs.writeFileSync(path.join(h, "reports", "t1", "findings-r1.md"), "stale\n");
  // step now skips a taken findings slot, so the stale slot reaches doCritic only through a stored decision (a replay).
  inHome(h, () => appendAck("m6a", "run:t1/worker-r1:done", `ACTION critic ${tp} ${out} ${path.join(h, "reports", "t1", "findings-r1.md")} 1`, { ticket: "t1" }));
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1", ORCH_AWAIT_QUEUED_MS: "1500" });
  // Short-circuit the 30s watch: patch awaitQueued via a dead OC_WORKER is overkill;
  // instead drive handleEvent with a stubbed spawn by pointing OC_WORKER at /bin/false
  // through a wrapper is complex — so assert the page path via a missing out dir:
  // remove the run dir so the prompt write fails? No — mkdirSync recreates it.
  // Simplest deterministic trigger: delete the ticket file → readTicket null → no-ticket page.
  // That path already exists; the NEW path needs a spawn that dies. Use ORCH_NO_DASH-free
  // real spawn of `node -e process.exit(1)` by temporarily replacing OC_WORKER? OC_WORKER is
  // a module const. Instead: run the real flow — oc-worker with a bad agent fails fast
  // with no queued event, which is exactly the production shape.
  try {
    const r = await inHome(h, async () => await handleEvent("m6a", "run:t1/worker-r1:done", undefined));
    assert.equal(r.outcome, "paged");
    const lines = escLines(h);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /critic-spawn-failed/);
    // The page is once-only: a second poll does not re-page the same key.
    const r2 = await inHome(h, async () => await handleEvent("m6a", "run:t1/worker-r1:done", undefined));
    assert.equal(r2.outcome, "paged");
    assert.equal(escLines(h).length, 1, "exactly once");
  } finally {
    for (const k of Object.keys({ ORCH_NO_NOTIFY: 1, ORCH_AWAIT_QUEUED_MS: 1 })) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

// Subscription-first (the default): the -alt retry heads with the subscription critic of the OTHER family than
// the writer, and never repeats the agent that just failed.
for (const [writer, head] of [["cc-worker", "codex-critic"], ["codex-worker", "cc-critic"]]) {
  test(`subscription-first critic -alt retry after a ${writer} writer heads with ${head}`, { skip: process.platform === "win32" ? "POSIX stub" : false }, async () => {
    const h = home();
    mkStream(h);
    mkTicket(h);
    const runDir = path.join(h, "reports", "t1");
    const out = path.join(runDir, "worker-r1.md");
    fs.writeFileSync(out, "done\n");
    const argvLog = path.join(h, "argv.log");
    const stub = path.join(h, "stub-oc-worker.mjs");
    fs.writeFileSync(stub, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
    inHome(h, () => {
      appendEvent("m6a", evQ("t1/worker-r1", out, path.join(runDir, "ticket.json"), writer));
      appendEvent("m6a", evDone("t1/worker-r1", out, writer));
    });
    const keys = ["ORCH_NO_NOTIFY", "ORCH_AWAIT_QUEUED_MS", "ORCH_OC_WORKER", "ORCH_SUBSCRIPTION_FIRST"];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    Object.assign(process.env, { ORCH_NO_NOTIFY: "1", ORCH_AWAIT_QUEUED_MS: "300", ORCH_OC_WORKER: stub, ORCH_SUBSCRIPTION_FIRST: "1" });
    const desk = await import(`../bin/desk.mjs?subfirst=${writer}-${Date.now()}`);
    const waitArgv = async (n) => {
      for (let i = 0; i < 50; i++) {
        try {
          const lines = fs.readFileSync(argvLog, "utf8").trim().split("\n");
          if (lines.length >= n) return lines.map((l) => JSON.parse(l));
        } catch {}
        await new Promise((r) => setTimeout(r, 50));
      }
      return [];
    };
    try {
      await inHome(h, async () => await desk.handleEvent("m6a", "run:t1/worker-r1:done", undefined));
      const [critic] = await waitArgv(1);
      assert.equal(critic[critic.indexOf("--writer") + 1], writer, JSON.stringify(critic));
      // The critic (the cross-family head) ran and failed with no verdict.
      const findings = path.join(runDir, "findings-r1.md");
      fs.writeFileSync(findings, "no verdict here\n");
      inHome(h, () => {
        appendEvent("m6a", evQ("t1/findings-r1", findings, path.join(runDir, "ticket.json"), head));
        appendEvent("m6a", evDone("t1/findings-r1", findings, head));
      });
      await inHome(h, async () => await desk.handleEvent("m6a", "run:t1/findings-r1:done", undefined));
      const alt = (await waitArgv(2))[1];
      assert.ok(alt, "the critic retry was spawned");
      const chain = [alt[alt.indexOf("--agent") + 1], ...alt[alt.indexOf("--fallback") + 1].split(",")];
      assert.ok(!chain.includes(head), `the failed ${head} is not retried: ${chain}`);
      const other = head === "cc-critic" ? "codex-critic" : "cc-critic";
      assert.equal(chain[0], other, `the other subscription critic heads the retry: ${chain}`);
      assert.equal(alt[alt.indexOf("--out") + 1], path.join(runDir, "findings-r1-alt.md"));
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });
}

// The daemon's critic spawns must carry --stream, or oc-worker writes no queued/run-done event and the desk pages
// critic-spawn-failed for a running critic and never sees its verdict (findings 7, plan-desk-daemon-errors).
test("doCritic and the critic retry spawn oc-worker with --stream <stream>", { skip: process.platform === "win32" ? "POSIX stub" : false }, async () => {
  const h = home();
  mkStream(h);
  mkTicket(h);
  const runDir = path.join(h, "reports", "t1");
  const out = path.join(runDir, "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  const argvLog = path.join(h, "argv.log");
  const stub = path.join(h, "stub-oc-worker.mjs");
  fs.writeFileSync(stub, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(runDir, "ticket.json")));
    appendEvent("m6a", evDone("t1/worker-r1", out));
  });
  // These assert the OpenCode retry chain, so they run under the rollback switch. The subscription-first critic
  // dispatch is in desk-cc-critic.test.mjs, and the subscription-first -alt retry in the test after these.
  const keys = ["ORCH_NO_NOTIFY", "ORCH_AWAIT_QUEUED_MS", "ORCH_OC_WORKER", "ORCH_SUBSCRIPTION_FIRST"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1", ORCH_AWAIT_QUEUED_MS: "300", ORCH_OC_WORKER: stub, ORCH_SUBSCRIPTION_FIRST: "0" });
  const desk = await import(`../bin/desk.mjs?stub=${Date.now()}`); // re-read OC_WORKER with the stub in place
  const waitArgv = async (n) => {
    for (let i = 0; i < 50; i++) {
      try {
        const lines = fs.readFileSync(argvLog, "utf8").trim().split("\n");
        if (lines.length >= n) return lines.map((l) => JSON.parse(l));
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    return [];
  };
  try {
    await inHome(h, async () => await desk.handleEvent("m6a", "run:t1/worker-r1:done", undefined));
    const [critic] = await waitArgv(1);
    assert.ok(critic, "the critic was spawned");
    assert.equal(critic[critic.indexOf("--role") + 1], "critic", JSON.stringify(critic));
    assert.ok(!critic.includes("--agent"), "no hand-typed --agent: " + JSON.stringify(critic));
    assert.ok(!critic.includes("--fallback"), "no hand-typed --fallback: " + JSON.stringify(critic));
    assert.equal(critic[critic.indexOf("--stream") + 1], "m6a", JSON.stringify(critic));
    // The stub never queues: awaitQueued timed out and doCritic paged critic-spawn-failed once.
    const firstCriticRows = escLines(h).filter((l) => l.includes("critic-spawn-failed"));
    assert.equal(firstCriticRows.length, 1, `expected one critic-spawn-failed row after the first spawn, got ${escLines(h).length}`);
    // The critic ran and failed (no VERDICT in its out): the retry uses CHAINS.critic minus `critic` -> critic-go first.
    const findings = path.join(runDir, "findings-r1.md");
    fs.writeFileSync(findings, "no verdict here\n");
    inHome(h, () => {
      appendEvent("m6a", evQ("t1/findings-r1", findings, path.join(runDir, "ticket.json"), "critic"));
      appendEvent("m6a", evDone("t1/findings-r1", findings, "critic"));
    });
    await inHome(h, async () => await desk.handleEvent("m6a", "run:t1/findings-r1:done", undefined));
    const all = await waitArgv(2);
    const alt = all[1];
    assert.ok(alt, "the critic retry was spawned");
    assert.equal(alt[alt.indexOf("--agent") + 1], "critic-go");
    assert.equal(alt[alt.indexOf("--fallback") + 1], "critic-free,critic-qwen4-free,critic-nvidia");
    assert.equal(alt[alt.indexOf("--out") + 1], path.join(runDir, "findings-r1-alt.md"));
    assert.equal(alt[alt.indexOf("--stream") + 1], "m6a", JSON.stringify(alt));
    // The retry spawn also never queued: a second critic-spawn-failed row lands in this scratch home.
    const allCriticRows = escLines(h).filter((l) => l.includes("critic-spawn-failed"));
    assert.equal(allCriticRows.length, 2, `expected two critic-spawn-failed rows total, got ${escLines(h).length}`);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

// A failed `critic-nvidia` run retries with CHAINS.critic minus critic-nvidia: critic first, then
// critic-go,critic-free,critic-qwen4-free (critic-free now runs ahead of the Nvidia agents in the chain itself).
test("critic retry after a failed critic-nvidia run spawns critic first", { skip: process.platform === "win32" ? "POSIX stub" : false }, async () => {
  const h = home();
  mkStream(h);
  mkTicket(h);
  const runDir = path.join(h, "reports", "t1");
  const tp = path.join(runDir, "ticket.json");
  const findings = path.join(runDir, "findings-r1.md");
  fs.writeFileSync(findings, "no verdict here\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/findings-r1", findings, tp, "critic-nvidia"));
    appendEvent("m6a", evDone("t1/findings-r1", findings, "critic-nvidia"));
  });
  const argvLog = path.join(h, "argv.log");
  const stub = path.join(h, "stub-oc-worker.mjs");
  fs.writeFileSync(stub, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
  // These assert the OpenCode retry chain, so they run under the rollback switch. The subscription-first critic
  // dispatch is in desk-cc-critic.test.mjs, and the subscription-first -alt retry in the test after these.
  const keys = ["ORCH_NO_NOTIFY", "ORCH_AWAIT_QUEUED_MS", "ORCH_OC_WORKER", "ORCH_SUBSCRIPTION_FIRST"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1", ORCH_AWAIT_QUEUED_MS: "300", ORCH_OC_WORKER: stub, ORCH_SUBSCRIPTION_FIRST: "0" });
  const desk = await import(`../bin/desk.mjs?nvidia=${Date.now()}`);
  const waitArgv = async (n) => {
    for (let i = 0; i < 50; i++) {
      try {
        const lines = fs.readFileSync(argvLog, "utf8").trim().split("\n");
        if (lines.length >= n) return lines.map((l) => JSON.parse(l));
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    return [];
  };
  try {
    await inHome(h, async () => await desk.handleEvent("m6a", "run:t1/findings-r1:done", undefined));
    const [retry] = await waitArgv(1);
    assert.ok(retry, "the critic retry was spawned");
    assert.equal(retry[retry.indexOf("--agent") + 1], "critic");
    assert.equal(retry[retry.indexOf("--fallback") + 1], "critic-go,critic-free,critic-qwen4-free");
    assert.equal(retry[retry.indexOf("--out") + 1], path.join(runDir, "findings-r1-alt.md"));
    assert.equal(retry[retry.indexOf("--stream") + 1], "m6a", JSON.stringify(retry));
    // The retry spawn never queued: exactly one critic-spawn-failed row lands in this scratch home.
    const retryRows = escLines(h).filter((l) => l.includes("critic-spawn-failed"));
    assert.equal(retryRows.length, 1, `expected one critic-spawn-failed row after the retry, got ${escLines(h).length}`);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

// A failed critic is retried once as critic-alt. The retry's run is a stream event of its own, so the failed critic's
// run-done must not page critic-failed on the next sweep while the -alt critic is still running.
test("critic-alt retry: one spawn, no critic-failed page across polls, and the failed run-done is settled", { skip: process.platform === "win32" ? "POSIX stub" : false }, async () => {
  const h = home();
  mkStream(h);
  mkTicket(h);
  const runDir = path.join(h, "reports", "t1");
  const tp = path.join(runDir, "ticket.json");
  const findings = path.join(runDir, "findings-r1.md");
  fs.writeFileSync(findings, "critic crashed, no verdict\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/findings-r1", findings, tp, "critic"));
    appendEvent("m6a", evDone("t1/findings-r1", findings, "critic"));
  });
  // The stub queues its run like oc-worker --stream does, so awaitQueued sees it.
  const argvLog = path.join(h, "argv.log");
  const stub = path.join(h, "stub-oc-worker.mjs");
  const handoff = path.resolve(import.meta.dirname, "..", "bin", "handoff.mjs");
  fs.writeFileSync(
    stub,
    `import fs from "node:fs"; import path from "node:path"; import { appendEvent } from ${JSON.stringify(handoff)};
const a = process.argv.slice(2); fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(a) + "\\n");
const out = a[a.indexOf("--out") + 1], stream = a[a.indexOf("--stream") + 1];
const run = "t1/" + path.basename(out, ".md");
appendEvent(stream, { key: "run:" + run + ":queued", kind: "queued", run, out, agent: "critic-alt", ticket: ${JSON.stringify(tp)}, pid: process.pid, at: new Date().toISOString() });
`,
  );
  const keys = ["ORCH_NO_NOTIFY", "ORCH_AWAIT_QUEUED_MS", "ORCH_OC_WORKER"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1", ORCH_AWAIT_QUEUED_MS: "5000", ORCH_OC_WORKER: stub });
  const desk = await import(`../bin/desk.mjs?alt=${Date.now()}`);
  const ctx = { lastPoll: null, printed: new Set() };
  try {
    const first = await inHome(h, async () => await desk.driveOnce(ctx, {}));
    assert.ok(first.some((r) => r.outcome === "critic-retry"), JSON.stringify(first));
    await inHome(h, async () => await desk.driveOnce(ctx, {}));
    await inHome(h, async () => await desk.driveOnce(ctx, {}));
    const spawns = fs.readFileSync(argvLog, "utf8").trim().split("\n");
    assert.equal(spawns.length, 1, "exactly one critic-alt spawn");
    const esc = fs.existsSync(path.join(h, ".config", "orchestrator", "desk-daemon", "escalations.jsonl")) ? escLines(h) : [];
    assert.deepEqual(esc.filter((l) => /critic-failed/.test(l)), [], "no critic-failed page while the -alt critic runs");
    const un = inHome(h, () => unhandled("m6a"));
    assert.ok(!un.some((e) => e.key === "run:t1/findings-r1:done"), "the retried run-done is settled");
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

// An -alt critic's CHANGES_REQUESTED must still resume the worker it reviewed (the ACTION critic ack names
// findings-r<N>.md, the -alt verdict names findings-r<N>-alt.md).
test("step: an -alt critic's CHANGES_REQUESTED verdict resumes the reviewed worker, not review-unlinked", () => {
  const h = home();
  mkStream(h);
  mkTicket(h);
  const runDir = path.join(h, "reports", "t1");
  const tp = path.join(runDir, "ticket.json");
  const out = path.join(runDir, "worker-r1.md");
  const findings = path.join(runDir, "findings-r1.md");
  const alt = path.join(runDir, "findings-r1-alt.md");
  fs.writeFileSync(out, "done\n");
  fs.writeFileSync(alt, "VERDICT: CHANGES_REQUESTED\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, tp, "worker"));
    appendEvent("m6a", evDone("t1/worker-r1", out, "worker", { session: "ses_W1" }));
    appendAck("m6a", "run:t1/worker-r1:done", `ACTION critic ${tp} ${out} ${findings} 1`, { ticket: "t1" });
    appendEvent("m6a", evQ("t1/findings-r1-alt", alt, tp, "critic-alt"));
    appendEvent("m6a", evDone("t1/findings-r1-alt", alt, "critic-alt"));
    appendEvent("m6a", { key: "verdict:t1/findings-r1-alt", kind: "verdict", run: "t1/findings-r1-alt", at: at(), effective: "CHANGES_REQUESTED", senior: false, findings: alt, reviewed_sha: "abc1234" });
  });
  const r = cli(h, ["step", "m6a", "verdict:t1/findings-r1-alt", "--by", "cc"], { ORCH_NO_NOTIFY: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ACTION resume-worker .*--session ses_W1/m, r.stdout);
  assert.doesNotMatch(r.stdout, /review-unlinked/);
});

// Round r3 (finding r2#3): the timeout auto-resume list must cover the qwen4 worker hop. The decision is
// provider-keyed (agentModel -> nvidia/*), so a future Nvidia worker sibling needs no edit here; install the
// agent in the scratch home so its pinned model resolves, and resume on the same session.
test("step: a timed-out worker-qwen4-free run resumes on the same session (Nvidia worker hop)", () => {
  const h = home();
  mkStream(h);
  mkTicket(h);
  const agentsDir = path.join(h, ".config", "opencode", "agents");
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.writeFileSync(path.join(agentsDir, "worker-qwen4-free.md"), "---\nmode: subagent\nmodel: nvidia/qwen/qwen4-35b-a3b\n---\nx\n");
  const runDir = path.join(h, "reports", "t1");
  const tp = path.join(runDir, "ticket.json");
  const out = path.join(runDir, "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, tp, "worker-qwen4-free"));
    appendEvent("m6a", evDone("t1/worker-r1", out, "worker-qwen4-free", { exit: "timeout", outcome: "timeout", session: "ses_9" }));
  });
  const r = cli(h, ["step", "m6a", "run:t1/worker-r1:done", "--by", "cc"], { ORCH_NO_NOTIFY: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ACTION resume-worker .*--role worker .*--session ses_9/m, r.stdout);
});

test("driveOnce (dry or stubbed): a critic whose run already has a verdict pages critic-slot-taken", async () => {
  const h = home();
  mkStream(h);
  mkTicket(h);
  const runDir = path.join(h, "reports", "t1");
  const tp = path.join(runDir, "ticket.json");
  const out = path.join(runDir, "worker-r2.md");
  const findings = path.join(runDir, "findings-r2.md");
  fs.writeFileSync(out, "done\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r2", out, tp));
    appendEvent("m6a", evDone("t1/worker-r2", out));
    appendEvent("m6a", evQ("t1/findings-r2", findings, tp, "critic"));
    appendEvent("m6a", evDone("t1/findings-r2", findings, "critic"));
    appendEvent("m6a", { key: "verdict:t1/findings-r2", kind: "verdict", run: "t1/findings-r2", effective: "APPROVED", senior: false, reviewed_sha: "abc", at: at() });
    // The stored decision names a slot whose critic already ran and was judged.
    appendAck("m6a", "run:t1/worker-r2:done", `ACTION critic ${tp} ${out} ${findings} 2`, { ticket: "t1" });
  });
  const saved = { ...process.env };
  Object.assign(process.env, DRY);
  try {
    const r = await inHome(h, () => handleEvent("m6a", "run:t1/worker-r2:done", undefined));
    assert.equal(r.outcome, "paged");
    assert.match(escLines(h)[0], /critic-slot-taken/);
  } finally {
    for (const k of Object.keys(DRY)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

// ---------------------------------------------------------------- nested escalations (desk-nested-escalations)

import { createRequire as _createRequire } from "node:module";
const _require = _createRequire(import.meta.url);

// Full-schema mailbox fixture (like desk.test.mjs mkMailbox): desk.mjs inserts a complete row.
function mkMailbox(h) {
  const file = path.join(h, ".local", "share", "opencode-peer-mail", "mailbox.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { DatabaseSync } = _require("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE messages (
      id TEXT PRIMARY KEY, ts INTEGER NOT NULL, from_session TEXT NOT NULL,
      from_title TEXT NOT NULL DEFAULT '', from_branch TEXT NOT NULL DEFAULT '', to_session TEXT NOT NULL,
      subject TEXT NOT NULL, body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread','read','acked')),
      expires_at INTEGER NOT NULL);`);
    db.exec(`CREATE TABLE peers (
      session_id TEXT PRIMARY KEY, harness TEXT NOT NULL DEFAULT 'claude', title TEXT NOT NULL DEFAULT '',
      directory TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '',
      first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);`);
  } finally {
    db.close();
  }
  return file;
}
const mkPeers2 = (h, rows) => {
  const file = path.join(h, ".local", "share", "opencode-peer-mail", "mailbox.db");
  const { DatabaseSync } = _require("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    for (const [id, agoMin] of Object.entries(rows))
      db.prepare("INSERT INTO peers (session_id, harness, title, directory, branch, first_seen, last_seen) VALUES (?, 'claude', '', '', '', ?, ?)").run(id, Date.now(), Date.now() - agoMin * 60_000);
  } finally {
    db.close();
  }
};
const mailTo = (file, to) => {
  if (!fs.existsSync(file)) return [];
  const { DatabaseSync } = _require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT subject, body FROM messages WHERE to_session = ? ORDER BY ts, rowid").all(to);
  } finally {
    db.close();
  }
};
const allMail = (file) => {
  if (!fs.existsSync(file)) return [];
  const { DatabaseSync } = _require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT to_session, subject FROM messages ORDER BY ts, rowid").all();
  } finally {
    db.close();
  }
};
// A stream held by a nested child session with a live parent: the child is long silent, the parent was just seen.
function nestedHeld(h, name = "m6a", { childAgo = 200, parentAgo = 2, parent = "ses_parent" } = {}) {
  mkStream(h, name);
  mkMailbox(h);
  const sp = path.join(sdir(h), `${name}.json`);
  const old = isoAgo(childAgo);
  fs.writeFileSync(sp, JSON.stringify({ ...JSON.parse(fs.readFileSync(sp, "utf8")), held_by: "cc", held_session: "ses_child", held_at: old, held_parent: parent, written_at: old }));
  mkPeers2(h, { "ses_child": childAgo, [parent]: parentAgo });
}
const isoAgo = (min) => new Date(Date.now() - min * 60_000).toISOString();
const openEsc = (h, name, key = "run:t1/worker-r1:done", reason = "senior /f") =>
  inHome(h, () => appendAck(name, key, `ESCALATE ${reason}`));

test("nested: an escalation mails both the holder and its parent, with the resolve line", async () => {
  const h = home();
  mkStream(h);
  const sp = path.join(sdir(h), "m6a.json");
  fs.writeFileSync(sp, JSON.stringify({ ...JSON.parse(fs.readFileSync(sp, "utf8")), held_by: "cc", held_session: "ses_child", held_at: at(), held_parent: "ses_parent" }));
  const mailbox = mkMailbox(h);
  mkPeers2(h, { "ses_child": 200, "ses_parent": 2 });
  mkTicket(h);
  const out = path.join(h, "reports", "t1", "worker-r1.md");
  fs.writeFileSync(out, "blocked\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(h, "reports", "t1", "ticket.json")));
    appendEvent("m6a", evDone("t1/worker-r1", out, "worker", { outcome: "blocked_question" }));
  });
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    const r = await inHome(h, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(r.length, 1);
    assert.equal(r[0].outcome, "paged");
    const child = mailTo(mailbox, "ses_child");
    assert.equal(child.length, 1, "the holder is mailed as today");
    assert.match(child[0].subject, /^desk: /);
    assert.doesNotMatch(child[0].subject, /nested/);
    const parent = mailTo(mailbox, "ses_parent");
    assert.equal(parent.length, 1, "the nested parent is mailed alongside");
    assert.match(parent[0].subject, /^desk: \[nested m6a\] /);
    for (const m of [...child, ...parent]) {
      assert.match(m.body, /Stream: m6a/);
      assert.match(m.body, /Event: run:t1\/worker-r1:done/);
      assert.match(m.body, /After you handle it: node .* resolve m6a run:t1\/worker-r1:done --note/);
    }
  } finally {
    for (const k of ["ORCH_NO_NOTIFY"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test("nested: an idle holder with a live parent mails the parent once and never orphan-pages", () => {
  const h = home();
  nestedHeld(h);
  const mailbox = path.join(h, ".local", "share", "opencode-peer-mail", "mailbox.db");
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    openEsc(h, "m6a");
    assert.deepEqual(inHome(h, () => sweepOrphans()), ["m6a"]);
    const state = daemonState(h);
    assert.ok(state.orphaned.some((id) => id.startsWith("parent:m6a:")), "a parent: entry records the wake-up");
    assert.ok(!state.orphaned.some((id) => id.startsWith("orphan:")), "no owner page: no orphan: entry");
    const parent = mailTo(mailbox, "ses_parent");
    assert.equal(parent.length, 1);
    assert.match(parent[0].subject, /child session idle with 1 open escalation\(s\)/);
    assert.match(parent[0].body, /run:t1\/worker-r1:done: node .* resolve m6a run:t1\/worker-r1:done --note/);
    assert.deepEqual(mailTo(mailbox, "ses_child"), [], "the sweep mails nobody else");
    assert.deepEqual(inHome(h, () => sweepOrphans()), [], "second poll: already woken");
    assert.equal(mailTo(mailbox, "ses_parent").length, 1, "exactly once per claim");
  } finally {
    for (const k of ["ORCH_NO_NOTIFY"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test("nested: an idle holder with no parent still orphan-pages; a live holder stays quiet", () => {
  const h = home();
  mkStream(h);
  mkMailbox(h);
  const sp = path.join(sdir(h), "m6a.json");
  const old = isoAgo(200);
  fs.writeFileSync(sp, JSON.stringify({ ...JSON.parse(fs.readFileSync(sp, "utf8")), held_by: "cc", held_session: "ses_child", held_at: old, written_at: old }));
  mkPeers2(h, { "ses_child": 200 });
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    openEsc(h, "m6a");
    assert.deepEqual(inHome(h, () => sweepOrphans()), ["m6a"]);
    assert.ok(daemonState(h).orphaned.some((id) => id.startsWith("orphan:m6a:")), "the owner is paged as today");
  } finally {
    for (const k of ["ORCH_NO_NOTIFY"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

// Exercise the default 24-hour window even when the invoking session disables
// parent wakes. A zero window makes a just-written timestamp race the next ms.
function defaultParentWakeWindow(t) {
  const saved = process.env.PEER_WAKE_MAX_MIN;
  delete process.env.PEER_WAKE_MAX_MIN;
  t.after(() => {
    if (saved === undefined) delete process.env.PEER_WAKE_MAX_MIN;
    else process.env.PEER_WAKE_MAX_MIN = saved;
  });
}

test("nested: a live-pid parent idle 3 h gets the parent mail and no orphan page", t => {
  defaultParentWakeWindow(t);
  const h = home();
  nestedHeld(h, "m6a", { parent: "local_awake3" });
  const mailbox = path.join(h, ".local", "share", "opencode-peer-mail", "mailbox.db");
  const dir = path.join(h, ".claude", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ hostSessionId: "local_awake3", sessionId: "ses_awake3", status: "idle", statusUpdatedAt: Date.now() - 180 * 60_000 }));
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    openEsc(h, "m6a");
    assert.deepEqual(inHome(h, () => sweepOrphans()), ["m6a"]);
    const state = daemonState(h);
    assert.ok(state.orphaned.some((id) => id.startsWith("parent:m6a:")), "the parent is woken");
    assert.ok(!state.orphaned.some((id) => id.startsWith("orphan:")), "no owner page");
    const parent = mailTo(mailbox, "ses_awake3");
    assert.equal(parent.length, 1, "the live parent is mailed");
    assert.match(parent[0].subject, /\[nested m6a\]/);
  } finally {
    for (const k of ["ORCH_NO_NOTIFY"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test("nested: a parent idle 25 h (past the wake window) does not suppress the orphan page", t => {
  defaultParentWakeWindow(t);
  const h = home();
  const mailbox = path.join(h, ".local", "share", "opencode-peer-mail", "mailbox.db");
  const dir = path.join(h, ".claude", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ hostSessionId: "local_sleepy", sessionId: "ses_sleepy", status: "idle", statusUpdatedAt: Date.now() - 25 * 60 * 60_000 }));
  nestedHeld(h, "m6a", { parent: "local_sleepy", parentAgo: 2 });
  // no peer row for ses_sleepy: its only sign of life is the old session file
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    openEsc(h, "m6a");
    assert.deepEqual(inHome(h, () => sweepOrphans()), ["m6a"]);
    const state = daemonState(h);
    assert.ok(state.orphaned.some((id) => id.startsWith("orphan:m6a:")), "the owner is paged");
    assert.ok(!state.orphaned.some((id) => id.startsWith("parent:")), "no parent entry");
    assert.deepEqual(allMail(mailbox), [], "nobody is mailed");
  } finally {
    for (const k of ["ORCH_NO_NOTIFY"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test("nested: a failed parent send falls through to the orphan page and writes no parent: entry", t => {
  defaultParentWakeWindow(t);
  const h = home();
  nestedHeld(h, "m6a", { parent: "ghost-parent" });
  // no mailbox at all: every send fails — but the parent still reads as live via its session file
  fs.rmSync(path.join(h, ".local", "share", "opencode-peer-mail", "mailbox.db"));
  const sessDir = path.join(h, ".claude", "sessions");
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, `${process.pid}.json`), JSON.stringify({ sessionId: "ghost-parent", status: "idle", statusUpdatedAt: Date.now() }));
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  const errs = [];
  const origErr = console.error;
  console.error = (...a) => errs.push(a.join(" "));
  try {
    openEsc(h, "m6a");
    assert.deepEqual(inHome(h, () => sweepOrphans()), ["m6a"]);
    const state = daemonState(h);
    assert.ok(state.orphaned.some((id) => id.startsWith("orphan:m6a:")), "the owner is paged");
    assert.ok(!state.orphaned.some((id) => id.startsWith("parent:")), "a failed send writes no parent: entry");
    assert.ok(errs.some((e) => /cannot send peer-mail to ghost-parent/.test(e)));
  } finally {
    console.error = origErr;
    for (const k of ["ORCH_NO_NOTIFY"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test("nested: a dry run sends nothing and writes no ledger across two polls", () => {
  const h = home();
  nestedHeld(h);
  const mailbox = path.join(h, ".local", "share", "opencode-peer-mail", "mailbox.db");
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1", ORCH_DAEMON_DRY_RUN: "1" });
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    openEsc(h, "m6a");
    assert.deepEqual(inHome(h, () => sweepOrphans()), [], "dry run never pages");
    assert.deepEqual(inHome(h, () => sweepOrphans()), [], "nor on the second poll");
    assert.ok(!fs.existsSync(path.join(h, ".config", "orchestrator", "desk-daemon", "state.json")), "no ledger write");
    assert.deepEqual(allMail(mailbox), [], "no mail");
    assert.equal(logs.filter((l) => /DRY would wake parent of m6a/.test(l)).length, 1, "one dry line per process");
  } finally {
    console.log = origLog;
    for (const k of ["ORCH_NO_NOTIFY", "ORCH_DAEMON_DRY_RUN"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

function mkPrunableStream(h, name) {
  mkStream(h, name);
  const file = path.join(sdir(h), name + ".json");
  const done_at = new Date(Date.now() - 15 * 86400_000).toISOString();
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), status: "done", done_at }));
}

function seedPages(h, rows) {
  const dir = path.join(h, ".config", "orchestrator", "desk-daemon");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "escalations.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  return dir;
}

test("pendingEscalations ignores child session records only at the key prefix", () => {
  const h = home();
  mkStream(h);
  const live = { stream: "m6a", key: "run:child:1" };
  seedPages(h, [{ stream: "m6a", key: "child:1" }, live]);
  assert.deepEqual(inHome(h, pendingEscalations), [live]);
});

test("pendingEscalations derives an empty repo from the plan and keeps working tickets", () => {
  const h = home();
  mkStream(h);
  const board = path.join(h, ".opencode", "board");
  fs.mkdirSync(path.join(board, "tickets"), { recursive: true });
  fs.writeFileSync(path.join(board, "adapter.json"), "{}");
  const plan = path.join(h, ".opencode", "plan.md");
  fs.writeFileSync(plan, "");
  const pointer = path.join(sdir(h), "m6a.json");
  fs.writeFileSync(pointer, JSON.stringify({ ...JSON.parse(fs.readFileSync(pointer)), plan }));
  const rows = ["shipped", "working"].map((stage) => {
    fs.writeFileSync(path.join(board, "tickets", stage + ".json"), JSON.stringify({ stage }));
    return { stream: "m6a", key: "run:" + stage + "/worker" };
  });
  mkPrunableStream(h, "gone");
  const live = { stream: "m6a", key: "live" };
  seedPages(h, [...rows, live, { stream: "m6a", key: "acked" }, { stream: "m6a", key: "child:1" }, { stream: "gone", key: "old" }]);
  inHome(h, () => {
    appendAck("m6a", "acked", "RESOLVED", { resolved: true });
    pruneStream("gone");
    assert.deepEqual(pendingEscalations(), [rows[1], live]);
  });
});

test("unreadable pointer and missing pointer keep pages and orphan history without a tombstone", () => {
  const h = home();
  mkPrunableStream(h, "gone");
  fs.writeFileSync(path.join(sdir(h), "broken.json"), "{");
  const rows = ["broken", "missing", "gone"].map((stream) => ({ stream, key: "live" }));
  const dir = seedPages(h, rows);
  const orphaned = rows.map(({ stream }) => "orphan:" + stream + ":unheld");
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ orphaned }));
  inHome(h, () => {
    pruneStream("gone");
    assert.deepEqual(pendingEscalations(), rows.slice(0, 2));
    sweepOrphans();
    assert.deepEqual(daemonState(h).orphaned, orphaned.slice(0, 2));
  });
});

test("failed tombstone write leaves the pointer, acks and pending page intact", () => {
  const h = home();
  mkPrunableStream(h, "m6a");
  fs.writeFileSync(path.join(sdir(h), ".pruned"), "blocked");
  const rows = [{ stream: "m6a", key: "live" }];
  seedPages(h, rows);
  inHome(h, () => {
    appendAck("m6a", "other");
    assert.throws(() => pruneStream("m6a"), /EEXIST|ENOTDIR/);
    assert.ok(fs.existsSync(path.join(sdir(h), "m6a.json")));
    assert.equal(readAckLines("m6a").length, 1);
    assert.deepEqual(pendingEscalations(), rows);
  });
});

test("pendingEscalations drops a closed/shipped board ticket's escalation", () => {
  const h = home();
  mkStream(h);
  const boardRepo = path.join(h, "boardrepo");
  fs.mkdirSync(path.join(boardRepo, ".opencode", "board", "tickets"), { recursive: true });
  fs.writeFileSync(path.join(boardRepo, ".opencode", "board", "tickets", "t1.json"), JSON.stringify({ id: "t1", stage: "shipped" }));
  const sp = path.join(sdir(h), "m6a.json");
  fs.writeFileSync(sp, JSON.stringify({ ...JSON.parse(fs.readFileSync(sp, "utf8")), repo: boardRepo }));
  const ddir = path.join(h, ".config", "orchestrator", "desk-daemon");
  fs.mkdirSync(ddir, { recursive: true });
  fs.writeFileSync(path.join(ddir, "escalations.jsonl"), JSON.stringify({ at: at(), stream: "m6a", key: "run:t1/worker-r1:done", reason: "senior /f" }) + "\n");
  const r = cli(h, ["daemon", "status"], { ORCH_NO_NOTIFY: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /escalations pending: 0/);
  // an open ticket's row still shows
  fs.writeFileSync(path.join(ddir, "escalations.jsonl"), JSON.stringify({ at: at(), stream: "m6a", key: "run:t9/worker-r1:done", reason: "blocked /x" }) + "\n");
  const r2 = cli(h, ["daemon", "status"], { ORCH_NO_NOTIFY: "1" });
  assert.match(r2.stdout, /escalations pending: 1/);
  assert.match(r2.stdout, /run:t9\/worker-r1:done blocked/);
});

// ---------------------------------------------------------------- verdict grace: merge-needs-board waits out the grace

test("grace: APPROVED verdict + board ready within grace -> no escalation record; past grace -> exactly one escalation, one peer send; board ready resolves it", async () => {
  const h = home();
  mkStream(h);
  // A real git repo: main behind feat/t1 by one commit, plus an adapter and a board ticket t1 (stage "working").
  // The branch is created only inside the worktree (never checked out in `repo`), so `git worktree add` works.
  const groot = path.join(h, "trepo");
  const repo = path.join(groot, "repo");
  const wt = path.join(groot, "wt");
  fs.mkdirSync(repo, { recursive: true });
  const g = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout: 30000 }).trim();
  const gw = (...args) => execFileSync("git", ["-C", wt, ...args], { encoding: "utf8", timeout: 30000 }).trim();
  g("init", "-b", "main");
  g("config", "user.email", "grace@example.test");
  g("config", "user.name", "grace");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  g("add", "a.txt");
  g("commit", "-q", "-m", "base");
  const baseSha = g("rev-parse", "HEAD");
  execFileSync("git", ["-C", repo, "worktree", "add", wt, "-b", "feat/t1"], { encoding: "utf8", timeout: 30000 });
  fs.appendFileSync(path.join(wt, "a.txt"), "work\n");
  gw("add", "a.txt");
  gw("commit", "-q", "-m", "ticket work");
  const featSha = gw("rev-parse", "HEAD");
  fs.mkdirSync(path.join(repo, ".opencode", "board", "tickets"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".opencode", "board", "adapter.json"), JSON.stringify({ base: "main", guarded_paths: [], egm_paths: [] }));
  fs.writeFileSync(path.join(repo, ".opencode", "board", "tickets", "t1.json"), JSON.stringify({ id: "t1", stage: "working", base_sha: baseSha, assignment: { owner: "s1" } }));
  const boardRepo = repo;
  const sp = path.join(sdir(h), "m6a.json");
  fs.writeFileSync(sp, JSON.stringify({ ...JSON.parse(fs.readFileSync(sp, "utf8")), repo: boardRepo, held_by: "oc", held_session: "ses_holder", held_at: new Date().toISOString() }));
  const mailbox = mkMailbox(h);
  mkPeers2(h, { "ses_holder": 2 }); // holder is live: not orphaned, so dpage mails instead of orphan-paging
  // ticket + an APPROVED verdict run
  const runDir = path.join(h, "reports", "t1");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "ticket.json"), JSON.stringify({ ticket: "t1", worktree: wt, branch: "feat/t1", base: "main", mandate: path.join(runDir, "mandate.md"), report: path.join(runDir, "report.md"), repo: boardRepo, merge: "ff" }));
  fs.writeFileSync(path.join(runDir, "mandate.md"), "mandate\n");
  fs.writeFileSync(path.join(runDir, "report.md"), "report\n");
  const out = path.join(runDir, "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  const findings = path.join(runDir, "findings-r1.md");
  fs.writeFileSync(findings, "VERDICT: APPROVED\nTESTS: ok\n");
  const T0 = Date.UTC(2026, 11, 18, 12, 0, 0);
  const verdictAt = new Date(T0).toISOString();
  const key = "verdict:t1/worker-r1";
  const ticketPath = path.join(runDir, "ticket.json");
  // Stub board verify so it always fails -> the board gate pages merge-needs-board (guarded check passes).
  const boardStub = path.join(h, "board-stub.mjs");
  fs.writeFileSync(boardStub, `process.exit(1);\n`);
  inHome(h, () => {
    appendEvent("m6a", { key: "run:t1/worker-r1:queued", kind: "queued", run: "t1/worker-r1", out, agent: "worker", ticket: ticketPath, pid: 1, pid_start: null, at: verdictAt });
    appendEvent("m6a", { key: "run:t1/worker-r1:done", kind: "run-done", run: "t1/worker-r1", out, agent: "worker", exit: 0, outcome: "done", session: "ses_holder", at: verdictAt });
    // run-done is decided (critic ACTION already recorded) so only the verdict key is unhandled;
    // stepping it would otherwise spawn a real critic and race `ORCH_OC_WORKER` set by other test files.
    appendAck("m6a", "run:t1/worker-r1:done", `ACTION critic ${ticketPath} ${out} ${findings} 1`, { ticket: "t1", resolved: true });
    appendEvent("m6a", { key, kind: "verdict", run: "t1/worker-r1", effective: "APPROVED", senior: false, findings, reviewed_sha: featSha, guardedCheck: "ok", guarded: null, guardedSigned: false, at: verdictAt });
  });
  const saved = { ORCH_NOW_MS: process.env.ORCH_NOW_MS, ORCH_MERGE_GRACE_MIN: process.env.ORCH_MERGE_GRACE_MIN, ORCH_NO_NOTIFY: process.env.ORCH_NO_NOTIFY, ORCH_BOARD_BIN: process.env.ORCH_BOARD_BIN, ORCH_DESK_REPO_ROOT: process.env.ORCH_DESK_REPO_ROOT };
  process.env.ORCH_NO_NOTIFY = "1";
  process.env.ORCH_MERGE_GRACE_MIN = "10"; // default grace, 10 min
  process.env.ORCH_BOARD_BIN = boardStub;
  process.env.ORCH_DESK_REPO_ROOT = repo;
  const escRows = (h) => { try { return escLines(h); } catch { return []; } };
  try {
    // Within grace: T0 + 5 min -> outcome "waiting", no escalation record, no peer mail.
    process.env.ORCH_NOW_MS = String(T0 + 5 * 60_000);
    const first = await inHome(h, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.ok(first.some((r) => r.outcome === "waiting"), `event should wait within grace, got ${JSON.stringify(first)}`);
    assert.ok(!first.some((r) => r.outcome === "paged"), "no page within grace");
    assert.equal(escRows(h).length, 0, "no escalation record within grace");
    assert.deepEqual(mailTo(mailbox, "ses_holder"), [], "no peer mail within grace");

    // Past grace: T0 + 11 min -> exactly one page, one escalation record, one peer send to the held session.
    process.env.ORCH_NOW_MS = String(T0 + 11 * 60_000);
    const second = await inHome(h, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(second.filter((r) => r.outcome === "paged").length, 1, "exactly one page after grace");
    const esc = escLines(h);
    assert.equal(esc.length, 1, "exactly one escalation record after grace");
    assert.match(esc[0], /merge-needs-board/, "the escalation is merge-needs-board");
    const mail = mailTo(mailbox, "ses_holder");
    assert.equal(mail.length, 1, "exactly one peer send to the held session");
    assert.match(mail[0].subject, /^desk: /);

    // Replay at the same time: once-only, no second escalation record and no second mail.
    await inHome(h, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(escRows(h).length, 1, "no second escalation record on replay");
    assert.deepEqual(mailTo(mailbox, "ses_holder"), [mail[0]], "no second peer send");

    // Auto-resolve: flip the board ticket to "ready" -> sweepMergeBoardReady resolves the key.
    fs.writeFileSync(path.join(boardRepo, ".opencode", "board", "tickets", "t1.json"), JSON.stringify({ id: "t1", stage: "ready", base_sha: baseSha, assignment: { owner: "s1" } }));
    await inHome(h, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    const acks = inHome(h, () => readAckLines("m6a"));
    assert.ok(acks.some((l) => l.key === key && l.resolved), "the escalation key is resolved-acked when the board reaches ready");
    assert.equal(escRows(h).length, 1, "the escalation record stays (resolved, not removed)");
  } finally {
    for (const k of ["ORCH_NOW_MS", "ORCH_MERGE_GRACE_MIN", "ORCH_NO_NOTIFY", "ORCH_BOARD_BIN", "ORCH_DESK_REPO_ROOT"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

// ---------------------------------------------------------------- session-driven guard (desk-live-guard)

const mkBoardTicket = (h, slug, over = {}) => {
  const repo = path.join(h, "boardrepo");
  fs.mkdirSync(path.join(repo, ".opencode", "board", "tickets"), { recursive: true });
  const t = { id: slug, stage: "working", rounds: [], signoffs: [], reopens: [], ...over };
  fs.writeFileSync(path.join(repo, ".opencode", "board", "tickets", `${slug}.json`), JSON.stringify(t));
  return repo;
};
const withDriver = (h, slug, driver) => {
  const tp = path.join(h, "reports", slug, "ticket.json");
  fs.writeFileSync(tp, JSON.stringify({ ...JSON.parse(fs.readFileSync(tp, "utf8")), driver }));
};

test("signoff reminders mail both holder and queue target, retaining the original resolve key", t => {
  const h = home();
  const saved = { ...process.env };
  const env = { ORCH_SIGNOFF_REPAGE_H: "1", ORCH_NO_NOTIFY: "1", ORCH_DAEMON_DRY_RUN: "0",
    FROOD_REPORTS_ROOT: path.join(h, "reports"), ORCH_NOW_MS: String(Date.now()) };
  t.after(() => restoreEnv(saved, Object.keys(env)));
  Object.assign(process.env, env);
  inHome(h, () => {
    const repo = mkBoardTicket(h, "task", { assignment: { owner: "team" } });
    const mailbox = mkMailbox(h);
    mkStream(h);
    const stream = "m6a", key = "verdict:task/worker-r1", sha = "d".repeat(40);
    fs.writeFileSync(path.join(sdir(h), stream + ".json"), JSON.stringify({
      name: stream, repo, status: "active", held_by: "cc", held_session: "holder", held_at: at(), written_at: at(),
    }));
    appendEvent(stream, { kind: "verdict", key, reviewed_sha: sha });
    const dir = path.join(h, ".config/orchestrator/desk-daemon");
    fs.mkdirSync(dir, { recursive: true });
    writeStartQueue({ schema: 1, rows: [{ stream, repo, ticket: "task", state: "started", notify: "observer" }] });
    const reason = "senior /findings";
    const start = +env.ORCH_NOW_MS;
    fs.writeFileSync(path.join(dir, "escalations.jsonl"), JSON.stringify({
      stream, key, reason, at: new Date(start).toISOString(),
    }) + "\n");
    notifyHeldSession(stream, key, reason, "now");
    for (let i = 1; i <= 5; i++) {
      process.env.ORCH_NOW_MS = String(start + i * 3600000 + 1);
      sweepRepage();
      sweepRepage();
      for (const target of ["holder", "observer"]) {
        const mail = mailTo(mailbox, target);
        assert.equal(mail.length, 1 + Math.min(i, 4), target);
        assert.ok(mail.at(-1).body.includes(sha));
        assert.ok(mail.at(-1).body.includes("resolve m6a " + key + " --note"));
      }
    }
  });
});

test("signoff re-pages bypass orphan dedupe, respect open tickets, interval and cap", t => {
  const h = home();
  const saved = { ...process.env };
  t.after(() => restoreEnv(saved, ["ORCH_NOW_MS", "ORCH_SIGNOFF_REPAGE_H", "ORCH_NO_NOTIFY",
    "ORCH_TEST_ALLOW_NOTIFY", "FROOD_REPORTS_ROOT", "ORCH_DAEMON_DRY_RUN", "ORCH_DESKTOP_NOTIFY"]));
  Object.assign(process.env, { ORCH_DESKTOP_NOTIFY: "1", ORCH_SIGNOFF_REPAGE_H: "1", ORCH_NO_NOTIFY: "0", ORCH_TEST_ALLOW_NOTIFY: "0",
    FROOD_REPORTS_ROOT: path.join(h, "reports"), ORCH_DAEMON_DRY_RUN: "0" });
  const log = t.mock.method(console, "log", () => {});
  inHome(h, () => {
    const dir = path.join(h, ".config", "orchestrator", "desk-daemon");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ orphaned: ["m6a"] }));
    mkStream(h);
    const now = Date.now(), sha = "e".repeat(40);
    const rows = ["open", "other", "resolved", "signed", "ready", "shipped", "senior"].map(slug => {
      const repo = mkBoardTicket(h, slug, { assignment: { owner: "team" },
        stage: ["ready", "shipped"].includes(slug) ? slug : "review",
        signoffs: slug === "signed" ? [{ by: "human", at: new Date(now + 20).toISOString() }] : [] });
      const run = slug + "/worker-r1", key = "verdict:" + run;
      appendEvent("m6a", { kind: "queued", key: "run:" + run + ":queued", ticket: path.join(h, "reports", slug, "ticket.json") });
      mkTicket(h, slug, { repo });
      appendEvent("m6a", { kind: "verdict", key, reviewed_sha: sha });
      if (slug === "resolved") appendAck("m6a", key, "done", { resolved: true });
      return { stream: "m6a", key, at: new Date(now).toISOString(),
        reason: slug === "other" ? "question" : slug === "senior" ? "senior" : "owner-signoff" };
    });
    const file = path.join(dir, "escalations.jsonl");
    const original = rows.map(r => JSON.stringify(r)).join("\n") + "\n";
    fs.writeFileSync(file, original);
    for (let i = 0; i <= 5; i++) {
      process.env.ORCH_NOW_MS = String(now + i * 3600000 + 1);
      sweepRepage();
      sweepRepage();
      assert.equal(log.mock.callCount(), 2 * Math.min(i, 4));
    }
    assert.match(log.mock.calls[0].arguments[0], new RegExp(sha + " .*board.mjs signoff open --by human --owner team"));
    assert.deepEqual(Object.values(readDaemonState().repage).map(r => r.count), [4, 4]);
    assert.equal(fs.readFileSync(file, "utf8"), original);
  });
});
test("with desktop notices off, an unreachable sign-off reminder waits for the repo seat in full", t => {
  const h = home();
  const saved = { ...process.env };
  t.after(() => restoreEnv(saved, ["ORCH_NOW_MS", "ORCH_SIGNOFF_REPAGE_H", "FROOD_REPORTS_ROOT",
    "ORCH_DAEMON_DRY_RUN", "ORCH_DESKTOP_NOTIFY"]));
  Object.assign(process.env, { ORCH_SIGNOFF_REPAGE_H: "1", ORCH_DAEMON_DRY_RUN: "0", ORCH_DESKTOP_NOTIFY: "0",
    FROOD_REPORTS_ROOT: path.join(h, "reports") });
  t.mock.method(console, "log", () => {});
  inHome(h, () => {
    const dir = path.join(h, ".config", "orchestrator", "desk-daemon");
    fs.mkdirSync(dir, { recursive: true });
    mkStream(h);
    const now = Date.now(), sha = "f".repeat(40), owner = "team-" + "o".repeat(80);
    const repo = mkBoardTicket(h, "task", { assignment: { owner } });
    mkTicket(h, "task", { repo });
    const key = "verdict:task/worker-r1";
    appendEvent("m6a", { kind: "queued", key: "run:task/worker-r1:queued", ticket: path.join(h, "reports", "task", "ticket.json") });
    appendEvent("m6a", { kind: "verdict", key, reviewed_sha: sha });
    fs.writeFileSync(path.join(dir, "escalations.jsonl"),
      JSON.stringify({ stream: "m6a", key, reason: "owner-signoff", at: new Date(now).toISOString() }) + "\n");
    const queue = () => fs.readFileSync(path.join(dir, "digest-queue.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    for (let i = 1; i <= 2; i++) {
      process.env.ORCH_NOW_MS = String(now + i * 3600000 + 1);
      sweepRepage();
      assert.equal(queue().length, 1, "the newest reminder replaces the unsent one");
      assert.equal(queue()[0].at, now + i * 3600000 + 1);
    }
    assert.equal(queue()[0].full, true);
    assert.ok(queue()[0].seat);
    assert.match(queue()[0].reason, new RegExp(`${sha} .*board.mjs signoff task --by human --owner ${owner}$`));
  });
});
const restoreEnv = (saved, keys) => {
  for (const k of keys) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
};

test("session-driven (driver=session): a worker run-done is not dispatched to a critic", async () => {
  const h = home();
  mkStream(h);
  mkTicket(h);
  withDriver(h, "t1", "session");
  const out = path.join(h, "reports", "t1", "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(h, "reports", "t1", "ticket.json")));
    appendEvent("m6a", evDone("t1/worker-r1", out));
  });
  const saved = { ...process.env };
  Object.assign(process.env, DRY);
  try {
    const first = await inHome(h, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(first.length, 1);
    assert.equal(first[0].outcome, "session-driven", JSON.stringify(first));
    assert.match(first[0].detail, /driver=session/);
    // No spawn, no page, no ack: no findings file, no escalation, and the decision ack stays unresolved
    assert.ok(!fs.existsSync(path.join(h, "reports", "t1", "findings-r1.md")), "no critic findings written");
    assert.ok(!fs.existsSync(path.join(h, "reports", "t1", "critic-prompt-r1.md")), "no critic prompt written");
    const lines = inHome(h, () => readAckLines("m6a"));
    assert.ok(lines.some((l) => l.key === "run:t1/worker-r1:done" && !l.resolved), "the decision stays for when the session lets go");
    assert.ok(!lines.some((l) => l.key === "run:t1/worker-r1:done" && l.resolved), "nothing resolved");
    assert.ok(!fs.existsSync(path.join(h, ".config", "orchestrator", "desk-daemon", "escalations.jsonl")), "no page");
  } finally {
    restoreEnv(saved, Object.keys(DRY));
  }
});

test("session-driven (driver=session): a CHANGES_REQUESTED verdict is neither resumed nor merged", async () => {
  const h = home();
  mkStream(h);
  mkTicket(h);
  withDriver(h, "t1", "session");
  const runDir = path.join(h, "reports", "t1");
  const out = path.join(runDir, "worker-r1.md");
  const findings = path.join(runDir, "findings-r1.md");
  fs.writeFileSync(out, "done\n");
  fs.writeFileSync(findings, "VERDICT: CHANGES_REQUESTED\nBLAST RADIUS:\n- x\nTOKEN SURFACE:\n- ok — no token surface\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(runDir, "ticket.json")));
    appendEvent("m6a", evDone("t1/worker-r1", out, "worker", { session: "ses_W1" }));
    appendEvent("m6a", { key: "verdict:t1/worker-r1", kind: "verdict", run: "t1/worker-r1", at: at(), effective: "CHANGES_REQUESTED", senior: false, findings, reviewed_sha: "abc1234" });
  });
  const saved = { ...process.env };
  Object.assign(process.env, DRY);
  try {
    const handled = await inHome(h, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(handled.length, 2);
    for (const row of handled) assert.equal(row.outcome, "session-driven", JSON.stringify(handled));
    assert.ok(!fs.existsSync(path.join(runDir, "worker-r2.md")), "no resume out");
    assert.ok(!fs.existsSync(path.join(h, ".config", "orchestrator", "desk-daemon", "escalations.jsonl")), "no page");
  } finally {
    restoreEnv(saved, Object.keys(DRY));
  }
});

test("session-driven (driver=session): an APPROVED verdict is session-driven, not merged", async () => {
  const h = home();
  mkStream(h);
  mkTicket(h);
  withDriver(h, "t1", "session");
  const runDir = path.join(h, "reports", "t1");
  const out = path.join(runDir, "worker-r1.md");
  const findings = path.join(runDir, "findings-r1.md");
  fs.writeFileSync(out, "done\n");
  fs.writeFileSync(findings, "VERDICT: APPROVED\nBLAST RADIUS:\n- none\nTOKEN SURFACE:\n- ok — no token surface\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(runDir, "ticket.json")));
    appendEvent("m6a", evDone("t1/worker-r1", out, "worker", { session: "ses_W1" }));
    appendEvent("m6a", { key: "verdict:t1/worker-r1", kind: "verdict", run: "t1/worker-r1", at: at(), effective: "APPROVED", senior: false, findings, reviewed_sha: "abc1234", guardedCheck: "ok", guarded: null, guardedSigned: false });
  });
  const argvLog = path.join(h, "argv.log");
  const stub = path.join(h, "stub-oc-worker.mjs");
  fs.writeFileSync(stub, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
  const keys = ["ORCH_NO_NOTIFY", "ORCH_AWAIT_QUEUED_MS", "ORCH_OC_WORKER"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1", ORCH_AWAIT_QUEUED_MS: "300", ORCH_OC_WORKER: stub });
  const desk = await import(`../bin/desk.mjs?sessionmerge=${Date.now()}`);
  try {
    const r = await inHome(h, async () => await desk.handleEvent("m6a", "verdict:t1/worker-r1", undefined));
    assert.equal(r.outcome, "session-driven", JSON.stringify(r));
    assert.match(String(r.detail ?? ""), /driver=session/);
    // No spawn, no merge of the branch, and the event left unhandled: the merge decision stays unresolved.
    assert.ok(!fs.existsSync(argvLog), "no oc-worker spawn");
    assert.ok(!fs.existsSync(path.join(runDir, "worker-r2.md")), "no resume out");
    assert.ok(!fs.existsSync(path.join(h, ".config", "orchestrator", "desk-daemon", "escalations.jsonl")), "no page");
    const lines = inHome(h, () => readAckLines("m6a"));
    assert.ok(lines.some((l) => l.key === "verdict:t1/worker-r1" && !l.resolved), "the merge decision stays for the session");
  } finally {
    restoreEnv(saved, keys);
  }
});

test("session-driven (native-critic round): no desk critic and no sweepVerdicts verdict", async () => {
  const h = home();
  mkStream(h);
  const runDir = path.join(h, "reports", "t1");
  fs.mkdirSync(runDir, { recursive: true });
  const findings = path.join(runDir, "findings-r1.md");
  const content = "VERDICT: APPROVED\nBLAST RADIUS:\n- none\nTOKEN SURFACE:\n- ok — no token surface\n";
  fs.writeFileSync(findings, content);
  const sha = crypto.createHash("sha256").update(content).digest("hex");
  const repo = mkBoardTicket(h, "t1", {
    rounds: [{
      n: 1, at: at(), counted: true, worker: { outcome: "done" },
      critic: { source: "native", alias: "sonnet", model: "sonnet", free: false, free_source: "native:sonnet", critic_verdict: "APPROVED", effective: "APPROVED", reasons: [], findings_sha256: sha, receipt_sha256: null },
      reviewed_sha: "abc", cost: 0, senior_needed: false,
    }],
  });
  mkTicket(h, "t1", { repo }); // no driver field: the native round alone drives the guard
  const out = path.join(runDir, "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(runDir, "ticket.json"), "worker"));
    appendEvent("m6a", evDone("t1/worker-r1", out, "worker"));
    appendEvent("m6a", evQ("t1/findings-r1", findings, path.join(runDir, "ticket.json"), "critic"));
    appendEvent("m6a", evDone("t1/findings-r1", findings, "critic"));
  });
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" }); // not dry: prove no spawn happens even live
  try {
    const handled = await inHome(h, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    const byKey = Object.fromEntries(handled.map((r) => [r.key, r.outcome]));
    assert.equal(byKey["run:t1/worker-r1:done"], "session-driven", JSON.stringify(handled));
    assert.equal(byKey["run:t1/findings-r1:done"], "session-driven", JSON.stringify(handled));
    assert.ok(!fs.existsSync(path.join(runDir, "findings-r2.md")), "no desk critic findings");
    assert.ok(!fs.existsSync(path.join(runDir, "critic-prompt-r2.md")), "no desk critic prompt");
    const keys = inHome(h, () => readEvents("m6a").map((e) => e.key));
    assert.ok(!keys.some((k) => k.startsWith("verdict:t1/findings-r1")), "no sweepVerdicts verdict");
  } finally {
    restoreEnv(saved, ["ORCH_NO_NOTIFY"]);
  }
});

test("session-driven (fenced native round): source=scope with fenced_source=native is session-driven", async () => {
  const h = home();
  mkStream(h);
  const runDir = path.join(h, "reports", "t1");
  fs.mkdirSync(runDir, { recursive: true });
  const findings = path.join(runDir, "findings-r1.md");
  const content = "VERDICT: APPROVED\nBLAST RADIUS:\n- none\n";
  fs.writeFileSync(findings, content);
  const sha = crypto.createHash("sha256").update(content).digest("hex");
  const repo = mkBoardTicket(h, "t1", {
    rounds: [{
      n: 1, at: at(), counted: true, worker: { outcome: "done" },
      critic: { source: "scope", fenced_source: "native", alias: "sonnet", model: "sonnet", free: false, free_source: "scope-check", critic_verdict: "APPROVED", effective: "CHANGES_REQUESTED", reasons: [], findings_sha256: sha, receipt_sha256: null },
      reviewed_sha: "abc", cost: 0, senior_needed: false,
    }],
  });
  mkTicket(h, "t1", { repo }); // no driver field: the fenced native round alone drives the guard
  const out = path.join(runDir, "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(runDir, "ticket.json"), "worker"));
    appendEvent("m6a", evDone("t1/worker-r1", out, "worker"));
  });
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" }); // not dry: prove no spawn happens even live
  try {
    const handled = await inHome(h, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    const byKey = Object.fromEntries(handled.map((r) => [r.key, r.outcome]));
    assert.equal(byKey["run:t1/worker-r1:done"], "session-driven", JSON.stringify(handled));
    assert.ok(!fs.existsSync(path.join(runDir, "findings-r2.md")), "no desk critic findings");
    assert.ok(!fs.existsSync(path.join(runDir, "critic-prompt-r2.md")), "no desk critic prompt");
    const keys = inHome(h, () => readEvents("m6a").map((e) => e.key));
    assert.ok(!keys.some((k) => k.startsWith("verdict:t1/findings-r1")), "no sweepVerdicts verdict");
  } finally {
    restoreEnv(saved, ["ORCH_NO_NOTIFY"]);
  }
});

test("held --by cc with a live held_session is still desk-driven (no driver, no native round)", async () => {
  const h = home();
  mkStream(h);
  const sp = path.join(sdir(h), "m6a.json");
  fs.writeFileSync(sp, JSON.stringify({ ...JSON.parse(fs.readFileSync(sp, "utf8")), held_by: "cc", held_session: "ses_live" }));
  mkTicket(h); // repo "" and no driver field: the claim alone must not stop the desk
  const out = path.join(h, "reports", "t1", "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(h, "reports", "t1", "ticket.json")));
    appendEvent("m6a", evDone("t1/worker-r1", out));
  });
  const saved = { ...process.env };
  Object.assign(process.env, DRY);
  try {
    const first = await inHome(h, () => driveOnce({ lastPoll: null, printed: new Set() }, { by: "cc" }));
    assert.equal(first.length, 1);
    assert.equal(first[0].outcome, "critic", JSON.stringify(first));
    assert.match(first[0].line, /^critic r1/);
  } finally {
    restoreEnv(saved, Object.keys(DRY));
  }
});

test("unheld stream with a live assignment.session is still desk-driven", async () => {
  const h = home();
  mkStream(h);
  const repo = mkBoardTicket(h, "t1", { assignment: { session: "ses_live", owner: "o" } });
  mkTicket(h, "t1", { repo }); // no driver field, no rounds: assignment.session must not stop the desk
  const out = path.join(h, "reports", "t1", "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(h, "reports", "t1", "ticket.json")));
    appendEvent("m6a", evDone("t1/worker-r1", out));
  });
  const saved = { ...process.env };
  Object.assign(process.env, DRY);
  try {
    const first = await inHome(h, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(first.length, 1);
    assert.equal(first[0].outcome, "critic", JSON.stringify(first));
  } finally {
    restoreEnv(saved, Object.keys(DRY));
  }
});

test("doCritic refuses a findings path the board already hashed", async () => {
  const h = home();
  mkStream(h);
  const runDir = path.join(h, "reports", "t1");
  fs.mkdirSync(runDir, { recursive: true });
  const findings = path.join(runDir, "findings-r1.md");
  const content = "VERDICT: APPROVED\nBLAST RADIUS:\n- none\nTOKEN SURFACE:\n- ok — no token surface\n";
  fs.writeFileSync(findings, content);
  const sha = crypto.createHash("sha256").update(content).digest("hex");
  const repo = mkBoardTicket(h, "t1", {
    rounds: [{
      n: 1, at: at(), counted: true, worker: { outcome: "done" },
      critic: { source: "receipt", alias: "critic", model: "m", free: true, free_source: "agent:critic", critic_verdict: "APPROVED", effective: "APPROVED", reasons: [], findings_sha256: sha, receipt_sha256: null },
      reviewed_sha: "abc", cost: 0, senior_needed: false,
    }],
  });
  mkTicket(h, "t1", { repo });
  const out = path.join(runDir, "worker-r1.md");
  const tp = path.join(runDir, "ticket.json");
  fs.writeFileSync(out, "done\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, tp));
    appendEvent("m6a", evDone("t1/worker-r1", out));
    // A stored r1 decision replays against a file the board has since hashed (the 2026-11-27
    // shape: the session recorded the round itself, and the desk's replay must not overwrite it).
    appendAck("m6a", "run:t1/worker-r1:done", `ACTION critic ${tp} ${out} ${findings} 1`, { ticket: "t1" });
  });
  const saved = { ...process.env };
  Object.assign(process.env, DRY);
  try {
    // A stored decision replays through handleEvent (a stored ack leaves `unhandled`, so driveOnce
    // would not re-emit it — the replay shape is a direct handleEvent, like the spawn-failed test).
    const r = await inHome(h, () => handleEvent("m6a", "run:t1/worker-r1:done", undefined));
    assert.equal(r.outcome, "findings-hashed", JSON.stringify(r));
    assert.equal(fs.readFileSync(findings, "utf8"), content, "the hashed file is unchanged");
    assert.ok(!fs.existsSync(path.join(runDir, "critic-prompt-r1.md")), "no critic prompt written");
    assert.equal(escLines(h).length, 1);
    assert.match(escLines(h)[0], /findings-hashed/);
    const r2 = await inHome(h, () => handleEvent("m6a", "run:t1/worker-r1:done", undefined));
    assert.equal(r2.outcome, "paged", "a replay of a paged key never re-pages");
    assert.equal(escLines(h).length, 1, "page is once-only");
  } finally {
    restoreEnv(saved, Object.keys(DRY));
  }
});

test("critic -alt retry refuses a board-hashed -alt target", { skip: process.platform === "win32" ? "POSIX stub" : false }, async () => {
  const h = home();
  mkStream(h);
  const runDir = path.join(h, "reports", "t1");
  fs.mkdirSync(runDir, { recursive: true });
  const tp = path.join(runDir, "ticket.json");
  const findings = path.join(runDir, "findings-r1.md");
  fs.writeFileSync(findings, "critic crashed, no verdict\n");
  const alt = path.join(runDir, "findings-r1-alt.md");
  const altContent = "VERDICT: APPROVED\nBLAST RADIUS:\n- none\nTOKEN SURFACE:\n- ok — no token surface\n";
  fs.writeFileSync(alt, altContent);
  const sha = crypto.createHash("sha256").update(altContent).digest("hex");
  const repo = mkBoardTicket(h, "t1", {
    rounds: [{
      n: 1, at: at(), counted: true, worker: { outcome: "done" },
      critic: { source: "receipt", alias: "critic", model: "m", free: true, free_source: "agent:critic", critic_verdict: "APPROVED", effective: "APPROVED", reasons: [], findings_sha256: sha, receipt_sha256: null },
      reviewed_sha: "abc", cost: 0, senior_needed: false,
    }],
  });
  mkTicket(h, "t1", { repo });
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/findings-r1", findings, tp, "critic"));
    appendEvent("m6a", evDone("t1/findings-r1", findings, "critic"));
  });
  const argvLog = path.join(h, "argv.log");
  const stub = path.join(h, "stub-oc-worker.mjs");
  fs.writeFileSync(stub, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
  const keys = ["ORCH_NO_NOTIFY", "ORCH_AWAIT_QUEUED_MS", "ORCH_OC_WORKER"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1", ORCH_AWAIT_QUEUED_MS: "300", ORCH_OC_WORKER: stub });
  const desk = await import(`../bin/desk.mjs?hashedalt=${Date.now()}`);
  try {
    const r = await inHome(h, async () => await desk.handleEvent("m6a", "run:t1/findings-r1:done", undefined));
    assert.equal(r.outcome, "findings-hashed", JSON.stringify(r));
    assert.ok(!fs.existsSync(argvLog), "no retry spawned");
    assert.equal(escLines(h).length, 1);
    assert.match(escLines(h)[0], /findings-hashed/);
  } finally {
    restoreEnv(saved, keys);
  }
});

test("findings-hashed: a round naming the findings path refuses even after the file was overwritten", async () => {
  const h = home();
  mkStream(h);
  const runDir = path.join(h, "reports", "t1");
  fs.mkdirSync(runDir, { recursive: true });
  const findings = path.join(runDir, "findings-r1.md");
  const original = "VERDICT: APPROVED\nBLAST RADIUS:\n- none\n";
  const overwritten = "VERDICT: CHANGES_REQUESTED\nBLAST RADIUS:\n- x\n";
  fs.writeFileSync(findings, overwritten); // the file was overwritten once after the board hashed it
  const sha = crypto.createHash("sha256").update(original).digest("hex"); // recorded sha no longer matches
  const repo = mkBoardTicket(h, "t1", {
    rounds: [{
      n: 1, at: at(), counted: true, worker: { outcome: "done" },
      critic: { source: "receipt", alias: "critic", model: "m", free: true, free_source: "agent:critic", critic_verdict: "APPROVED", effective: "APPROVED", reasons: [], findings_sha256: sha, receipt_sha256: null },
      reviewed_sha: "abc", cost: 0, senior_needed: false,
      findings, // board.mjs cmdRound records the absolute findings path
    }],
  });
  mkTicket(h, "t1", { repo });
  const out = path.join(runDir, "worker-r1.md");
  const tp = path.join(runDir, "ticket.json");
  fs.writeFileSync(out, "done\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, tp));
    appendEvent("m6a", evDone("t1/worker-r1", out));
    // A stored r1 decision replays against a findings file the board recorded by path.
    appendAck("m6a", "run:t1/worker-r1:done", `ACTION critic ${tp} ${out} ${findings} 1`, { ticket: "t1" });
  });
  const saved = { ...process.env };
  Object.assign(process.env, DRY);
  try {
    const r = await inHome(h, () => handleEvent("m6a", "run:t1/worker-r1:done", undefined));
    assert.equal(r.outcome, "findings-hashed", JSON.stringify(r));
    assert.equal(fs.readFileSync(findings, "utf8"), overwritten, "the overwritten file is not rewritten");
    assert.ok(!fs.existsSync(path.join(runDir, "critic-prompt-r1.md")), "no critic prompt written");
    assert.equal(escLines(h).length, 1);
    assert.match(escLines(h)[0], /findings-hashed/);
  } finally {
    restoreEnv(saved, Object.keys(DRY));
  }
});

test("old-shape round: source=scope with no fenced_source and no findings is neither session-driven nor findings-hashed", async () => {
  const h = home();
  mkStream(h);
  const runDir = path.join(h, "reports", "t1");
  fs.mkdirSync(runDir, { recursive: true });
  const findings = path.join(runDir, "findings-r1.md");
  fs.writeFileSync(findings, "VERDICT: APPROVED\nBLAST RADIUS:\n- none\n");
  const repo = mkBoardTicket(h, "t1", {
    rounds: [{
      n: 1, at: at(), counted: true, worker: { outcome: "done" },
      critic: { source: "scope", alias: null, model: null, free: false, free_source: "scope-check", critic_verdict: "APPROVED", effective: "CHANGES_REQUESTED", reasons: [], findings_sha256: "0".repeat(64), receipt_sha256: null },
      reviewed_sha: "abc", cost: 0, senior_needed: false,
    }],
  });
  mkTicket(h, "t1", { repo });
  const out = path.join(runDir, "worker-r1.md");
  const tp = path.join(runDir, "ticket.json");
  fs.writeFileSync(out, "done\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, tp));
    appendEvent("m6a", evDone("t1/worker-r1", out));
    appendAck("m6a", "run:t1/worker-r1:done", `ACTION critic ${tp} ${out} ${findings} 1`, { ticket: "t1" });
  });
  const saved = { ...process.env };
  Object.assign(process.env, DRY);
  try {
    const r = await inHome(h, () => handleEvent("m6a", "run:t1/worker-r1:done", undefined));
    assert.equal(r.outcome, "critic", JSON.stringify(r));
    assert.match(String(r.line ?? ""), /^critic r1/, "the desk still drives the critic as today");
    assert.equal(fs.readFileSync(findings, "utf8"), "VERDICT: APPROVED\nBLAST RADIUS:\n- none\n", "no findings-hashed write");
  } finally {
    restoreEnv(saved, Object.keys(DRY));
  }
});

for (const [name, board] of [
  ["ready", { stage: "ready" }],
  ["shipped", { stage: "shipped" }],
  ["signed-off", { stage: "working", signoffs: [{ by: "human", model: null, free: false, free_source: null, reviewed_sha: "abc1234", at: "2026-11-27T00:00:00.000Z", invalidated_by: null }] }],
]) {
  test(`doResume on a ${name} ticket does nothing (board-final)`, async () => {
    const h = home();
    mkStream(h);
    const repo = mkBoardTicket(h, "t1", board);
    mkTicket(h, "t1", { repo });
    const runDir = path.join(h, "reports", "t1");
    const out = path.join(runDir, "worker-r1.md");
    const findings = path.join(runDir, "findings-r1.md");
    fs.writeFileSync(out, "done\n");
    inHome(h, () => {
      appendEvent("m6a", evQ("t1/worker-r1", out, path.join(runDir, "ticket.json")));
      appendEvent("m6a", evDone("t1/worker-r1", out, "worker", { session: "ses_W1" }));
      appendEvent("m6a", { key: "verdict:t1/worker-r1", kind: "verdict", run: "t1/worker-r1", at: at(), effective: "CHANGES_REQUESTED", senior: false, findings, reviewed_sha: "abc1234" });
    });
    // Not dry: prove no spawn happens even live. The stub records any spawn that slips through.
    const argvLog = path.join(h, "argv.log");
    const stub = path.join(h, "stub-oc-worker.mjs");
    fs.writeFileSync(stub, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
    const keys = ["ORCH_NO_NOTIFY", "ORCH_AWAIT_QUEUED_MS", "ORCH_OC_WORKER"];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    Object.assign(process.env, { ORCH_NO_NOTIFY: "1", ORCH_AWAIT_QUEUED_MS: "300", ORCH_OC_WORKER: stub });
    const desk = await import(`../bin/desk.mjs?final-${name}=${Date.now()}`);
    try {
      const handled = await inHome(h, async () => await desk.driveOnce({ lastPoll: null, printed: new Set() }, {}));
      assert.ok(handled.length >= 1, JSON.stringify(handled));
      for (const row of handled) assert.equal(row.outcome, "board-final", JSON.stringify(handled));
      assert.ok(!fs.existsSync(argvLog), "no worker resumed, no critic spawned");
      assert.ok(!fs.existsSync(path.join(runDir, "worker-r2.md")), "no resume out written");
      assert.ok(!fs.existsSync(path.join(h, ".config", "orchestrator", "desk-daemon", "escalations.jsonl")), "no page");
    } finally {
      restoreEnv(saved, keys);
    }
  });
}

test("doCritic on a ready ticket is board-final", async () => {
  const h = home();
  mkStream(h);
  const repo = mkBoardTicket(h, "t1", { stage: "ready" });
  mkTicket(h, "t1", { repo });
  const runDir = path.join(h, "reports", "t1");
  const out = path.join(runDir, "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  inHome(h, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(runDir, "ticket.json")));
    appendEvent("m6a", evDone("t1/worker-r1", out));
  });
  const argvLog = path.join(h, "argv.log");
  const stub = path.join(h, "stub-oc-worker.mjs");
  fs.writeFileSync(stub, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
  const keys = ["ORCH_NO_NOTIFY", "ORCH_AWAIT_QUEUED_MS", "ORCH_OC_WORKER"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1", ORCH_AWAIT_QUEUED_MS: "300", ORCH_OC_WORKER: stub });
  const desk = await import(`../bin/desk.mjs?criticfinal=${Date.now()}`);
  try {
    const r = await inHome(h, async () => await desk.handleEvent("m6a", "run:t1/worker-r1:done", undefined));
    assert.equal(r.outcome, "board-final", JSON.stringify(r));
    assert.ok(!fs.existsSync(argvLog), "no critic spawn");
    assert.ok(!fs.existsSync(path.join(runDir, "critic-prompt-r1.md")), "no critic prompt written");
    assert.ok(!fs.existsSync(path.join(h, ".config", "orchestrator", "desk-daemon", "escalations.jsonl")), "no page");
  } finally {
    restoreEnv(saved, keys);
  }
});

// ---------------------------------------------------------------- daemon tick: throttled zombie sweep (bar b)

test("daemon tick: throttled zombie sweep runs at most once per ORCH_SWEEP_EVERY_S across driveOnce ticks", async () => {
  const h = home();
  const repo = path.join(h, "boardrepo");
  fs.mkdirSync(path.join(repo, ".opencode", "board", "tickets"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".opencode", "board", "tickets", "z1.json"), JSON.stringify({ id: "z1", stage: "working", rounds: [], signoffs: [], reopens: [] }));
  const tf = path.join(repo, ".opencode", "board", "tickets", "z1.json");
  mkStream(h, "s1");
  fs.writeFileSync(path.join(sdir(h), "s1.json"), JSON.stringify({
    name: "s1", repo, plan: "", status: "active", held_by: null, held_session: null,
    held_at: null, written_at: new Date().toISOString(), written_by: "",
  }));
  const log = path.join(h, "board-argv.log");
  const env = { ORCH_BOARD_BIN: path.join(HERE, "fixtures", "stub-board-watch.mjs"), STUB_BOARD_LOG: log, STUB_BOARD_BLOCK: tf, ORCH_SWEEP_EVERY_S: "1" };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    const ctx = { lastPoll: null, printed: new Set() };
    await inHome(h, () => driveOnce(ctx, {})); // first tick: sweep runs, board watch once, z1 blocked
    let calls = fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length;
    assert.equal(calls, 1, "first tick runs board watch exactly once");
    await inHome(h, () => driveOnce(ctx, {})); // second tick inside the 1s window: throttled, no board call
    calls = fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length;
    assert.equal(calls, 1, "second tick within the window does not re-sweep");
    assert.equal(JSON.parse(fs.readFileSync(tf, "utf8")).stage, "blocked", "z1 went working -> blocked");
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("errored run-done on a desk-held stream escalates and pages the holder once (decideStep path)", async () => {
  const h = home();
  mkStream(h, "s1");
  fs.writeFileSync(path.join(sdir(h), "s1.json"), JSON.stringify({
    name: "s1", repo: "", plan: "", status: "active", held_by: "cc", held_session: "ses_holder",
    held_at: new Date().toISOString(), written_at: new Date().toISOString(), written_by: "",
  }));
  const mailbox = mkMailbox(h);
  const runDir = path.join(h, "reports", "t1");
  fs.mkdirSync(runDir, { recursive: true });
  const out = path.join(runDir, "worker-r1.md");
  fs.writeFileSync(out, "no commit, no report\n");
  const tp = path.join(runDir, "ticket.json");
  const mandate = path.join(runDir, "mandate.md");
  const report = path.join(runDir, "report.md");
  fs.writeFileSync(mandate, "mandate\n");
  fs.writeFileSync(report, "report\n");
  fs.writeFileSync(tp, JSON.stringify({ ticket: "t1", worktree: "", branch: "feat/t1", base: "HEAD", mandate, report, max_rounds: 3, senior_trigger: null, repo: "", merge: "ff" }));
  inHome(h, () => {
    appendEvent("s1", evQ("t1/worker-r1", out, tp));
    appendEvent("s1", evDone("t1/worker-r1", out, "worker", { outcome: "error", exit: 1 }));
  });
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    const ctx = { lastPoll: null, printed: new Set() };
    const first = await inHome(h, () => driveOnce(ctx, {}, { by: "cc" }));
    assert.equal(first.length, 1, "one event handled", JSON.stringify(first));
    assert.equal(first[0].outcome, "paged", "errored run-done is paged, not silent");
    assert.equal(escLines(h).length, 1, "one escalation row");
    assert.match(escLines(h)[0], /worker-error/);
    const mails = mailTo(mailbox, "ses_holder");
    assert.equal(mails.length, 1, "holder paged exactly once");
    assert.match(mails[0].subject, /worker-error/);
    const second = await inHome(h, () => driveOnce(ctx, {}, { by: "cc" })); // same ctx: printed set suppresses the replay
    assert.equal(second.length, 0, "no re-handling on the second tick");
    assert.equal(escLines(h).length, 1, "escalation once across ticks");
    assert.equal(mailTo(mailbox, "ses_holder").length, 1, "page once across ticks");
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  }
});

test("foreign-held errored run-done pages its holder once per run across daemon ticks (sweepForeignErrors)", async () => {
  const h = home();
  mkStream(h, "s1");
  fs.writeFileSync(path.join(sdir(h), "s1.json"), JSON.stringify({
    name: "s1", repo: "", plan: "", status: "active", held_by: "oc", held_session: "ses_holder",
    held_at: new Date().toISOString(), written_at: new Date().toISOString(), written_by: "",
  }));
  const mailbox = mkMailbox(h);
  const runDir = path.join(h, "reports", "t1");
  fs.mkdirSync(runDir, { recursive: true });
  const out = path.join(runDir, "worker-r1.md");
  fs.writeFileSync(out, "no commit, no report\n");
  const tp = path.join(runDir, "ticket.json");
  fs.writeFileSync(tp, JSON.stringify({ ticket: "t1", worktree: "", branch: "feat/t1", base: "HEAD", mandate: path.join(runDir, "mandate.md"), report: path.join(runDir, "report.md"), max_rounds: 3, senior_trigger: null, repo: "", merge: "ff" }));
  fs.writeFileSync(path.join(runDir, "mandate.md"), "mandate\n");
  fs.writeFileSync(path.join(runDir, "report.md"), "report\n");
  inHome(h, () => {
    appendEvent("s1", evQ("t1/worker-r1", out, tp));
    appendEvent("s1", evDone("t1/worker-r1", out, "worker", { outcome: "error", out: "/x/o" }));
  });
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    const ctx = { lastPoll: null, printed: new Set() };
    await inHome(h, () => driveOnce(ctx, {}, { by: "cc" })); // tick 1: sweepForeignErrors pages the holder once
    await inHome(h, () => driveOnce(ctx, {}, { by: "cc" })); // tick 2: same event still unhandled, must not re-page
    const mails = mailTo(mailbox, "ses_holder");
    assert.equal(mails.length, 1, "foreign holder paged once per run, not every tick");
    assert.match(mails[0].subject, /worker-error/);
    const esc = escLines(h).filter((l) => /worker-error/.test(l));
    assert.equal(esc.length, 1, "one escalation row");
    // the daemon's own harness (by=oc) leaves a stream held by oc to the normal loop
    assert.equal(inHome(h, () => sweepForeignErrors("oc")).length, 0);
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  }
});
