// desk start queue: enqueue/dequeue/queue, sweepStartQueue state machine, notify targeting,
// queueMergeFor, doMerge merge-train guard. Temp ORCH_HOME, fake ticket-start via
// ORCH_TICKET_START_BIN, ORCH_NOW_MS clock, ORCH_NO_NOTIFY=1. Every spawn carries a timeout.
import nodeTest, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// desk.mjs reads ORCH_OC_WORKER once at module load: point it at a missing script so a regressed
// real spawn fails locally instead of launching a detached oc-worker.
const SAVED_OC_WORKER = process.env.ORCH_OC_WORKER;
process.env.ORCH_OC_WORKER = path.join(os.tmpdir(), `orch-no-oc-worker-d2b-${process.pid}.mjs`);
const {
  main,
  sweepStartQueue,
  queueMergeFor,
  notifyHeldSession,
  withQueueLock,
  readStartQueue,
  writeStartQueue,
  handleEvent,
  dpage,
  sweepZombies,
  sweepForeignErrors,
} = await import("../bin/desk.mjs");
if (SAVED_OC_WORKER === undefined) delete process.env.ORCH_OC_WORKER;
else process.env.ORCH_OC_WORKER = SAVED_OC_WORKER;

import { appendEvent, appendAck, orchRoot, readStream } from "../bin/handoff.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "desk.mjs");
const FAKE_START = path.join(HERE, "fixtures", "fake-ticket-start.mjs");
const require = createRequire(import.meta.url);
const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});
const REAL_HOME = os.homedir();
// Tests share process.env under --test-isolation=none. Keep the fake and the fixture
// home in place through child result handling, even if an assertion throws mid-start.
const ctxs = [];
const PINNED = ["ORCH_HOME", "ORCH_NO_NOTIFY", "ORCH_NOW_MS", "ORCH_TICKET_START_BIN",
  "ORCH_START_BACKOFF_CAP_S", "ORCH_HOLD_STALL_H",
  "FAKE_START_CTRL", "FAKE_START_ARGV_LOG"];
const test = (name, fn) => nodeTest(name, async (t) => {
  const saved = Object.fromEntries(PINNED.map((k) => [k, process.env[k]]));
  process.env.ORCH_TICKET_START_BIN = FAKE_START;
  try { return await fn(t); } finally {
    await Promise.allSettled(ctxs.map((c) => c.pendingStart));
    ctxs.length = 0;
    for (const k of PINNED) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});

// ----------------------------------------------------------------------- fixtures / helpers

function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-d2b-"));
  CLEAN.push(h);
  return h;
}
const sdir = (h) => path.join(h, ".config", "orchestrator", "streams");
function mkStream(h, name = "s1") {
  fs.mkdirSync(sdir(h), { recursive: true });
  fs.writeFileSync(path.join(sdir(h), `${name}.json`), JSON.stringify({
    name, repo: "", plan: "", status: "active", next: "", done: "", waiting: "",
    written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null,
  }));
}
const qfile = (h) => path.join(h, ".config", "orchestrator", "desk-daemon", "start-queue.json");
const qread = (h) => JSON.parse(fs.readFileSync(qfile(h), "utf8"));
const escFile = (h) => path.join(h, ".config", "orchestrator", "desk-daemon", "escalations.jsonl");
const escText = (h) => (fs.existsSync(escFile(h)) ? fs.readFileSync(escFile(h), "utf8") : "");
const escLines = (h) => escText(h).split("\n").filter(Boolean);
const argvLog = (h) => path.join(h, "start-argv.log");
const startCtrl = (h, c) => {
  const f = path.join(h, "start-ctrl.json");
  fs.writeFileSync(f, JSON.stringify(c));
  return f;
};
function setStart(h, { exit = 0, stderr = "", stdout = "", sleep = 0, byTicket } = {}) {
  process.env.FAKE_START_CTRL = startCtrl(h, { exit, stderr, stdout, sleep, byTicket });
  process.env.FAKE_START_ARGV_LOG = argvLog(h);
}
const argvCalls = (h) => {
  const f = argvLog(h);
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
};
function inHome(h, fn, now) {
  // ORCH_HOME and ORCH_NO_NOTIFY are not restored here: they stay on h until the test ends (see the
  // test() wrapper), so a start that finishes later still writes into h.
  const saved = { ORCH_NOW_MS: process.env.ORCH_NOW_MS,
    FAKE_START_CTRL: process.env.FAKE_START_CTRL, FAKE_START_ARGV_LOG: process.env.FAKE_START_ARGV_LOG };
  process.env.ORCH_HOME = h;
  if (now !== undefined) process.env.ORCH_NOW_MS = String(now);
  // ORCH_NOW_MS is left as the caller left it (advance() may have set it); restoring it below
  // puts back whatever was there before inHome was called.
  process.env.ORCH_NO_NOTIFY = "1";
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  };
  if (path.resolve(orchRoot()) === path.resolve(REAL_HOME)) {
    restore();
    throw new Error("orchRoot resolved to the real home — refusing");
  }
  let out;
  try { out = fn(); } catch (e) { restore(); throw e; }
  if (out && typeof out.then === "function") {
    return (async () => { try { return await out; } finally { restore(); } })();
  }
  restore();
  return out;
}
const cli = (h, args, extraEnv = {}) => spawnSync(process.execPath, [BIN, ...args], {
  env: { ...process.env, ORCH_HOME: h, ORCH_NO_NOTIFY: "1", ...extraEnv },
  encoding: "utf8", timeout: 60000,
});
const cliLines = (h, args, extraEnv) => { const r = cli(h, args, extraEnv); return { ...r, lines: r.stdout.split("\n").filter(Boolean) }; };
function ctx() {
  const c = { lastPoll: null, printed: new Set() };
  ctxs.push(c);
  return c;
}
// Wait for the fake start to have logged at least `n` argv calls: the child appends its argv
// asynchronously after spawn, so poll briefly instead of racing it.
const waitForArgv = async (h, n = 1, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (argvCalls(h).length >= n) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`expected >= ${n} argv calls, got ${argvCalls(h).length}`);
};
// Wait for the async start spawned by sweepStartQueue to finish (child exit handled on pendingStart).
const awaitStart = (c) => c.pendingStart ? c.pendingStart : Promise.resolve();
const advance = (ms) => { process.env.ORCH_NOW_MS = String(Number(process.env.ORCH_NOW_MS || Date.now()) + ms); };

// Build a `waiting` row with explicit timestamps (all ms). `next_try_at` unset/null means the
// last_try_at cadence path decides due-ness; a past `next_try_at` makes a held row due again.
function waitRow(ticket, repo, {
  enqueued_at, last_try_at, next_try_at, fails = 0, hold = null, merge = "train",
  notify = null, role = "worker-strong", stream = "s1",
} = {}) {
  return {
    ticket, repo, stream, role, merge, notify,
    enqueued_at, state: "waiting", hold, last_try_at, attempt: null,
    pid: null, started_at: null, run_dir: null, error: null, escalated: [], done_at: null,
    next_try_at, fails,
  };
}

function mkRunDir(h, slug = "t1", merge = "ff") {
  const runDir = path.join(h, "reports", slug);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "ticket.json"), JSON.stringify({
    ticket: slug, worktree: "", branch: `feat/${slug}`, base: "HEAD",
    mandate: path.join(runDir, "mandate.md"), report: path.join(runDir, "report.md"),
    max_rounds: 3, senior_trigger: null, repo: "", merge,
  }));
  fs.writeFileSync(path.join(runDir, "mandate.md"), "mandate\n");
  fs.writeFileSync(path.join(runDir, "report.md"), "report\n");
  return runDir;
}
function startJson(runDir, ticket = "t1") {
  return JSON.stringify({ ticket, branch: `feat/${ticket}`, base: "HEAD", run_dir: runDir });
}
function mkBoardTicket(repo, slug, { stage = "queued", baseSha = "HEAD", owner = "ses_owner", mandatePath } = {}) {
  const tdir = path.join(repo, ".opencode", "board", "tickets");
  fs.mkdirSync(tdir, { recursive: true });
  const t = { id: slug, stage, base_sha: baseSha, assignment: { owner } };
  if (mandatePath) t.mandate_path = mandatePath;
  fs.writeFileSync(path.join(tdir, `${slug}.json`), JSON.stringify(t));
  return t;
}
function mkAdapter(repo, { base = "main", guarded = [], egm = [] } = {}) {
  const dir = path.join(repo, ".opencode", "board");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "adapter.json"), JSON.stringify({ base, guarded_paths: guarded, egm_paths: egm }));
}
function gitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-d2b-git-"));
  CLEAN.push(dir);
  const g = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  g("init", "-b", "main");
  g("config", "user.email", "d2b@example.test");
  g("config", "user.name", "d2b");
  g("config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  g("add", "a.txt");
  g("commit", "-m", "base");
  return { dir, g, head: () => g("rev-parse", "HEAD") };
}
function mkMailbox(h) {
  const file = path.join(h, ".local", "share", "opencode-peer-mail", "mailbox.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE messages (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, from_session TEXT NOT NULL,
      from_title TEXT NOT NULL DEFAULT '', from_branch TEXT NOT NULL DEFAULT '', to_session TEXT NOT NULL,
      subject TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unread',
      expires_at INTEGER NOT NULL)`);
    db.exec(`CREATE TABLE peers (session_id TEXT PRIMARY KEY, harness TEXT NOT NULL DEFAULT 'claude', title TEXT NOT NULL DEFAULT '',
      directory TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '', first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL)`);
  } finally { db.close(); }
  return file;
}
const mailTo = (file, to) => {
  if (!fs.existsSync(file)) return [];
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare("SELECT subject, body FROM messages WHERE to_session = ? ORDER BY ts, rowid").all(to); }
  finally { db.close(); }
};

// ----------------------------------------------------------------------- parse + enqueue

test("parse: new enqueue flags accepted, unknown flag -> exit 2", () => {
  const h = home();
  mkStream(h);
  // NOTE: --repo requires a real board file. Use a scratch git repo for the repo.
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1");
  const out = cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir, "--role", "worker",
    "--merge", "ff", "--notify", "ses_1"]);
  assert.equal(out.status, 0, JSON.stringify(out));
  assert.equal(out.lines[0], "QUEUED t1");
  // bad flag
  const bad = cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir, "--nope"]);
  assert.equal(bad.status, 2);
  // bad role
  const badRole = cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir, "--role", "nope"]);
  assert.equal(badRole.status, 2);
  // bad merge
  const badMerge = cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir, "--merge", "nope"]);
  assert.equal(badMerge.status, 2);
  // bad notify
  const badNotify = cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir, "--notify", "bad session!"]);
  assert.equal(badNotify.status, 2);
});

test("enqueue: unknown stream / missing board file / bad notify -> exit 2", () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1");
  assert.equal(cliLines(h, ["enqueue", "t1", "--stream", "nope", "--repo", r.dir]).status, 2);
  assert.equal(cliLines(h, ["enqueue", "ghost", "--stream", "s1", "--repo", r.dir]).status, 2);
  assert.equal(cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir, "--notify", "x y"]).status, 2);
});

test("enqueue: duplicate -> QUEUED (already), re-enqueue after failed -> new row", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1");
  mkBoardTicket(r.dir, "t2");
  mkStream(h, "s1");
  // t1: start succeeds → row becomes started → duplicate enqueue returns (already)
  setStart(h, { exit: 0, stdout: startJson(mkRunDir(h, "t1")) });
  const c1 = ctx();
  await inHome(h, () => {
    cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir]);
    return sweepStartQueue(c1);
  });
  await c1.pendingStart;
  const second = inHome(h, () => cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir]));
  assert.equal(second.status, 0, JSON.stringify(second));
  assert.equal(second.lines[0], "QUEUED t1 (already)");
  assert.equal(qread(h).rows.length, 1, "duplicate does not append");
  // t2: start fails → row becomes failed → re-enqueue creates a new row
  setStart(h, { exit: 4, stderr: "EXISTS t2 worktree" });
  const c2 = ctx();
  await inHome(h, () => {
    cliLines(h, ["enqueue", "t2", "--stream", "s1", "--repo", r.dir]);
    return sweepStartQueue(c2);
  });
  await c2.pendingStart;
  assert.equal(qread(h).rows.find((r2) => r2.ticket === "t2").state, "failed");
  advance(121000);
  const re = inHome(h, () => cliLines(h, ["enqueue", "t2", "--stream", "s1", "--repo", r.dir]));
  assert.equal(re.status, 0, JSON.stringify(re));
  assert.equal(re.lines[0], "QUEUED t2");
  assert.equal(qread(h).rows.length, 3, "re-enqueue after failed appends a new row (t1 + 2 t2 rows)");
});

test("dequeue: waiting / started (refused) / none", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1");
  mkBoardTicket(r.dir, "t2");
  mkStream(h, "s1");
  setStart(h, { exit: 0, stdout: startJson(mkRunDir(h, "t1")) });
  inHome(h, () => cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir]));
  const d = inHome(h, () => cliLines(h, ["dequeue", "t1"]));
  assert.equal(d.status, 0, JSON.stringify(d));
  assert.equal(d.lines[0], "DEQUEUED t1");
  assert.equal(qread(h).rows[0].state, "cancelled");
  // none
  const none = inHome(h, () => cliLines(h, ["dequeue", "t1"]));
  assert.equal(none.status, 1);
  assert.equal(none.stderr.trim(), "NOT QUEUED t1");
  // started cannot be dequeued
  inHome(h, () => cliLines(h, ["enqueue", "t2", "--stream", "s1", "--repo", r.dir]));
  setStart(h, { exit: 0, stdout: startJson(mkRunDir(h, "t2")) });
  advance(121000);
  const c2 = ctx();
  await inHome(h, () => sweepStartQueue(c2));
  await c2.pendingStart;
  assert.equal(qread(h).rows.find((r2) => r2.ticket === "t2").state, "started");
  const refused = inHome(h, () => cliLines(h, ["dequeue", "t2"]));
  assert.equal(refused.status, 1);
  assert.equal(refused.stderr.trim(), "DEQUEUE REFUSED t2 started");
});

// ----------------------------------------------------------------------- queue + status

test("queue: text and --json shape", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1");
  mkBoardTicket(r.dir, "t2");
  mkStream(h, "s1");
  setStart(h, { exit: 3, stderr: "HELD t1 held by dispatch" });
  const c = ctx();
  await inHome(h, () => {
    cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir]);
    return sweepStartQueue(c);
  });
  await c.pendingStart;
  const q = cliLines(h, ["queue"]);
  assert.equal(q.status, 0);
  assert.match(q.lines[0], /^t1  waiting  HELD t1 held by dispatch  \d+m$/);
  const qj = cliLines(h, ["queue", "--json"]);
  assert.equal(qj.status, 0);
  const parsed = JSON.parse(qj.stdout);
  assert.equal(parsed.schema, 1);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].ticket, "t1");
  assert.equal(parsed.rows[0].state, "waiting");
  // empty
  const h2 = home();
  mkStream(h2);
  const empty = cliLines(h2, ["queue"]);
  assert.equal(empty.lines[0], "queue empty");
});

test("status: queue line when non-empty", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1");
  mkStream(h, "s1");
  setStart(h, { exit: 0, stdout: startJson(mkRunDir(h, "t1")) });
  const c = ctx();
  await inHome(h, () => {
    cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir]);
    return sweepStartQueue(c);
  });
  await c.pendingStart;
  advance(121000);
  const st = cliLines(h, ["status"]);
  assert.equal(st.status, 0);
  assert.match(st.stdout, /queue: 0 waiting, 1 started, 0 failed/);
});

// ----------------------------------------------------------------------- held -> waiting, silent

test("held (exit 3): stays waiting with hold, no mail, no escalation", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1");
  mkStream(h, "s1");
  const mailbox = mkMailbox(h);
  setStart(h, { exit: 3, stderr: "HELD t1 held by dispatch — waiting on train" });
  const c = ctx();
  await inHome(h, () => {
    cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir, "--notify", "ses_owner"]);
    return sweepStartQueue(c);
  });
  await c.pendingStart;
  const row = qread(h).rows[0];
  assert.equal(row.state, "waiting");
  assert.match(row.hold, /held by dispatch/);
  assert.equal(escLines(h).length, 0, "no escalation line while held");
  assert.equal(mailTo(mailbox, "ses_owner").length, 0, "no mail while held");
});

// ----------------------------------------------------------------------- held -> go, exactly once, across ticks + restart

test("held -> go starts exactly once across two ticks", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkStream(h, "s1");
  const runDir = mkRunDir(h, "t1");
  // tick 1: held
  setStart(h, { exit: 3, stderr: "HELD t1 held by dispatch" });
  const c1 = ctx();
  await inHome(h, () => {
    cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir, "--notify", "ses_owner"]);
    return sweepStartQueue(c1);
  });
  await awaitStart(c1);
  assert.equal(argvCalls(h).length, 1, "one spawn on held tick");
  assert.equal(qread(h).rows[0].state, "waiting");
  // tick 2: go (advance past the cadence)
  advance(241000); // a held row backs off: startEveryS * 2 = 240 s before its next try
  setStart(h, { exit: 0, stdout: startJson(runDir) });
  const c2 = ctx();
  await inHome(h, () => sweepStartQueue(c2));
  await awaitStart(c2);
  console.error("DEBUG held-go argv:", JSON.stringify(argvCalls(h)));
  assert.equal(argvCalls(h).length, 2, "second spawn on go tick");
  assert.equal(qread(h).rows[0].state, "started");
  assert.equal(qread(h).rows[0].run_dir, runDir);
});

test("held -> go across a simulated restart (fresh ctx, same ORCH_HOME)", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkStream(h, "s1");
  const runDir = mkRunDir(h, "t1");
  setStart(h, { exit: 0, stdout: startJson(runDir) });
  const c1 = ctx();
  await inHome(h, () => {
    cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir]);
    return sweepStartQueue(c1);
  });
  await awaitStart(c1);
  assert.equal(argvCalls(h).length, 1);
  assert.equal(qread(h).rows[0].state, "started");
  // "restart": fresh ctx, same queue file on disk
  const c2 = ctx();
  await inHome(h, () => sweepStartQueue(c2));
  await awaitStart(c2);
  assert.equal(argvCalls(h).length, 1, "no re-spawn after restart");
  assert.equal(qread(h).rows[0].state, "started");
});

// ----------------------------------------------------------------------- one start per tick, oldest first, none while starting

test("one start per tick, oldest first", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkBoardTicket(r.dir, "t2", { stage: "queued" });
  mkStream(h, "s1");
  const runDir1 = mkRunDir(h, "t1");
  const runDir2 = mkRunDir(h, "t2");
  setStart(h, { exit: 0, stdout: startJson(runDir1, "t1") });
  const c1 = ctx();
  await inHome(h, () => {
    cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir]);
    cliLines(h, ["enqueue", "t2", "--stream", "s1", "--repo", r.dir]);
    return sweepStartQueue(c1);
  });
  await awaitStart(c1);
  assert.equal(argvCalls(h).length, 1, "one start per tick");
  assert.equal(argvCalls(h)[0][0], "t1", "oldest first");
  assert.equal(qread(h).rows.find((r2) => r2.ticket === "t1").state, "started");
  assert.equal(qread(h).rows.find((r2) => r2.ticket === "t2").state, "waiting");
  // tick 2: t2 starts
  advance(121000);
  setStart(h, { exit: 0, stdout: startJson(runDir2, "t2") });
  const c2 = ctx();
  await inHome(h, () => sweepStartQueue(c2));
  await awaitStart(c2);
  assert.equal(argvCalls(h).length, 2);
  assert.equal(qread(h).rows.find((r2) => r2.ticket === "t2").state, "started");
});

test("none while a row is starting; CLI enqueue succeeds while pendingStart pending", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkBoardTicket(r.dir, "t2", { stage: "queued" });
  mkBoardTicket(r.dir, "t3", { stage: "queued" });
  mkStream(h, "s1");
  const runDir1 = mkRunDir(h, "t1");
  // slow fake start: still in flight when we re-sweep
  setStart(h, { exit: 0, stdout: startJson(runDir1, "t1"), sleep: 3000 });
  const c = ctx();
  await inHome(h, () => {
    cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir]);
    cliLines(h, ["enqueue", "t2", "--stream", "s1", "--repo", r.dir]);
    return sweepStartQueue(c);
  });
  assert.equal(qread(h).rows.find((r2) => r2.ticket === "t1").state, "starting");
  // re-sweep while starting: nothing starts
  await inHome(h, () => sweepStartQueue(c));
  await waitForArgv(h, 1);
  assert.equal(argvCalls(h).length, 1, "no second start while one is in flight");
  assert.equal(qread(h).rows.find((r2) => r2.ticket === "t2").state, "waiting");
  // CLI enqueue still works while a start is pending (lock not held across the child)
  const enq = inHome(h, () => cliLines(h, ["enqueue", "t3", "--stream", "s1", "--repo", r.dir, "--merge", "ff"]));
  assert.equal(enq.status, 0, JSON.stringify(enq));
  assert.equal(enq.lines[0], "QUEUED t3");
  // wait for t1 to finish, then sweep: t2 starts (oldest waiting)
  await c.pendingStart;
  assert.equal(qread(h).rows.find((r2) => r2.ticket === "t1").state, "started");
  advance(121000);
  setStart(h, { exit: 0, stdout: startJson(mkRunDir(h, "t2"), "t2") });
  const c2 = ctx();
  await inHome(h, () => sweepStartQueue(c2));
  await awaitStart(c2);
  assert.equal(qread(h).rows.find((r2) => r2.ticket === "t2").state, "started");
});

// ----------------------------------------------------------------------- least-recently-tried ordering

test("least-recently-tried first: a never-tried newer row starts ahead of held older rows", async () => {
  const h = home();
  const r = gitRepo();
  ["t1","t2","t3","t4","t5"].forEach((t) => mkBoardTicket(r.dir, t, { stage: "queued" }));
  mkStream(h, "s1");
  const now = Date.now();
  const runDir5 = mkRunDir(h, "t5");
  const rows = [
    waitRow("t1", r.dir, { enqueued_at: now - 300000, last_try_at: now - 200000, fails: 1, hold: "held by dispatch" }),
    waitRow("t2", r.dir, { enqueued_at: now - 290000, last_try_at: now - 210000, fails: 1, hold: "held by dispatch" }),
    waitRow("t3", r.dir, { enqueued_at: now - 280000, last_try_at: now - 220000, fails: 1, hold: "held by dispatch" }),
    waitRow("t4", r.dir, { enqueued_at: now - 270000, last_try_at: now - 230000, fails: 1, hold: "held by dispatch" }),
    waitRow("t5", r.dir, { enqueued_at: now - 100000, last_try_at: null, fails: 0, hold: null }),
  ];
  // t1-t4 held; the never-tried t5 succeeds
  setStart(h, { exit: 3, stderr: "HELD held by dispatch", byTicket: {
    t5: { exit: 0, stdout: startJson(runDir5, "t5") },
  } });
  const c = ctx();
  await inHome(h, async () => {
    writeStartQueue({ schema: 1, rows });
    await sweepStartQueue(c);
    await c.pendingStart; // child writes the queue while ORCH_HOME is still h
  }, now);
  assert.equal(argvCalls(h).length, 1, "exactly one start on the first tick");
  assert.equal(argvCalls(h)[0][0], "t5", "never-tried newer row attempted first");
  const state = (t) => qread(h).rows.find((r2) => r2.ticket === t).state;
  assert.equal(state("t5"), "started", "t5 started");
  for (const t of ["t1", "t2", "t3", "t4"]) {
    assert.equal(state(t), "waiting", `${t} still waiting, not starved by older held rows`);
  }
});

test("all held: least recently tried goes first even when enqueued later", async () => {
  const h = home();
  const r = gitRepo();
  mkStream(h);
  const now = Date.now();
  const held = { fails: 1, hold: "held by dispatch", next_try_at: now - 1 };
  const rows = [
    waitRow("t1", r.dir, { ...held, enqueued_at: now - 900000, last_try_at: now - 300000 }),
    waitRow("t2", r.dir, { ...held, enqueued_at: now - 800000, last_try_at: now - 400000 }),
  ];
  for (const row of rows) mkBoardTicket(r.dir, row.ticket);
  setStart(h, { exit: 3, stderr: "HELD held by dispatch" });
  await inHome(h, async () => {
    writeStartQueue({ schema: 1, rows });
    const c = ctx();
    await sweepStartQueue(c);
    await c.pendingStart;
  }, now);
  assert.deepEqual(argvCalls(h).map(([ticket]) => ticket), ["t2"]);
});

test("all held: each due row gets one turn before any retry", async () => {
  const h = home();
  const r = gitRepo();
  mkStream(h);
  let now = Date.now();
  const tickets = ["t1", "t2", "t3", "t4", "t5"];
  const rows = tickets.map((ticket, i) => {
    mkBoardTicket(r.dir, ticket);
    return waitRow(ticket, r.dir, {
      enqueued_at: now - 900000 + i * 10000, last_try_at: now - 300000 - i * 10000,
      next_try_at: now - 1, fails: 1, hold: "held by dispatch",
    });
  });
  setStart(h, { exit: 3, stderr: "HELD held by dispatch" });
  inHome(h, () => writeStartQueue({ schema: 1, rows }));
  for (let tick = 0; tick < tickets.length; tick++) {
    await inHome(h, async () => {
      const c = ctx();
      await sweepStartQueue(c);
      await c.pendingStart;
    }, now);
    assert.equal(argvCalls(h).length, tick + 1, "exactly one start per tick");
    const waiting = qread(h).rows;
    for (const row of waiting) assert.equal(row.state, "waiting", row.ticket);
    // Make all rows eligible again so backoff alone cannot force rotation.
    now = Math.max(...waiting.map((row) => row.next_try_at)) + 1;
  }
  assert.deepEqual(argvCalls(h).map(([ticket]) => ticket), tickets.reverse());
});

test("two never-tried free rows: older enqueued_at starts first", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkBoardTicket(r.dir, "t2", { stage: "queued" });
  mkStream(h, "s1");
  const now = Date.now();
  const runDir1 = mkRunDir(h, "t1");
  const rows = [
    waitRow("t1", r.dir, { enqueued_at: now - 200000, last_try_at: null, fails: 0, hold: null }),
    waitRow("t2", r.dir, { enqueued_at: now - 100000, last_try_at: null, fails: 0, hold: null }),
  ];
  setStart(h, { exit: 0, stdout: startJson(runDir1, "t1") });
  const c = ctx();
  await inHome(h, async () => {
    writeStartQueue({ schema: 1, rows });
    await sweepStartQueue(c);
    await c.pendingStart; // child writes the queue while ORCH_HOME is still h
  }, now);
  assert.equal(argvCalls(h).length, 1, "one start per tick");
  assert.equal(argvCalls(h)[0][0], "t1", "older enqueued_at starts first among never-tried equals");
  assert.equal(qread(h).rows.find((r2) => r2.ticket === "t1").state, "started");
  assert.equal(qread(h).rows.find((r2) => r2.ticket === "t2").state, "waiting");
});

test("a row tried within startEveryS is skipped (not due); never-tried row starts instead", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkBoardTicket(r.dir, "t2", { stage: "queued" });
  mkStream(h, "s1");
  const now = Date.now();
  const runDir2 = mkRunDir(h, "t2");
  const rows = [
    waitRow("t1", r.dir, { enqueued_at: now - 200000, last_try_at: now - 60000, fails: 0, hold: null }), // within startEveryS
    waitRow("t2", r.dir, { enqueued_at: now - 100000, last_try_at: null, fails: 0, hold: null }),        // never tried
  ];
  setStart(h, { exit: 0, stdout: startJson(runDir2, "t2") });
  const c = ctx();
  await inHome(h, async () => {
    writeStartQueue({ schema: 1, rows });
    await sweepStartQueue(c);
    await c.pendingStart; // child writes the queue while ORCH_HOME is still h
  }, now);
  assert.equal(argvCalls(h).length, 1, "one start per tick");
  assert.equal(argvCalls(h)[0][0], "t2", "never-tried row starts; recently-tried row skipped");
  assert.equal(qread(h).rows.find((r2) => r2.ticket === "t2").state, "started");
  assert.equal(qread(h).rows.find((r2) => r2.ticket === "t1").state, "waiting", "t1 not attempted within startEveryS");
});

// ----------------------------------------------------------------------- argv: owner

test("argv: --owner <notify> with notify, --owner desk-daemon without", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued", owner: "ses_owner" });
  mkBoardTicket(r.dir, "t2", { stage: "queued", owner: "desk-daemon" });
  mkStream(h, "s1");
  const runDir1 = mkRunDir(h, "t1");
  const runDir2 = mkRunDir(h, "t2");
  setStart(h, { exit: 0, stdout: startJson(runDir1, "t1") });
  const c1 = ctx();
  await inHome(h, () => {
    cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir, "--notify", "ses_owner"]);
    return sweepStartQueue(c1);
  });
  await awaitStart(c1);
  assert.match(JSON.stringify(argvCalls(h)), /--owner","ses_owner/, "notify passed as owner");
  setStart(h, { exit: 0, stdout: startJson(runDir2, "t2") });
  advance(121000);
  const c2 = ctx();
  await inHome(h, () => {
    cliLines(h, ["enqueue", "t2", "--stream", "s1", "--repo", r.dir]);
    return sweepStartQueue(c2);
  });
  await awaitStart(c2);
  assert.match(JSON.stringify(argvCalls(h)), /--owner","desk-daemon/, "default owner desk-daemon");
});

// ----------------------------------------------------------------------- exit 4 / 5 / 1 / timeout -> failed + one escalation

function failedCase(name, start, expectedErrFrag) {
  test(`exit ${start.exit}: failed + exactly one escalation line + key in escalated (${name})`, async () => {
    const h = home();
    const r = gitRepo();
    mkBoardTicket(r.dir, "t1", { stage: "queued" });
    mkStream(h, "s1");
    const runDir = mkRunDir(h, "t1");
    setStart(h, { exit: start.exit, stderr: start.stderr, stdout: start.stdout, sleep: start.sleep });
    const c = ctx();
    await inHome(h, () => {
      cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir, "--notify", "ses_owner"]);
      return sweepStartQueue(c);
    });
    await c.pendingStart; // wait for the child exit handler to write the result
    const row = qread(h).rows[0];
    assert.equal(row.state, "failed");
    assert.match(row.error, new RegExp(expectedErrFrag), `error: ${row.error}`);
    assert.equal(escLines(h).length, 1, "exactly one escalation line");
    const esc = JSON.parse(escLines(h)[0]);
    assert.equal(esc.key, `queue-t1-${row.enqueued_at}`);
    assert.equal(row.escalated.length, 1);
    assert.equal(row.escalated[0], esc.key);
  });
}
failedCase("exit 4", { exit: 4, stderr: "EXISTS t1 worktree" }, "EXISTS t1 worktree");
failedCase("exit 5", { exit: 5, stderr: "FAILED t1 claim: board claim failed" }, "board claim failed");
failedCase("exit 1", { exit: 1, stderr: "FAILED t1 worker: boom" }, "boom");

test("timeout -> failed + one escalation", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkStream(h, "s1");
  process.env.ORCH_START_TIMEOUT_S = "1";
  try {
    const runDir = mkRunDir(h, "t1");
    setStart(h, { exit: 0, stdout: startJson(runDir, "t1"), sleep: 2000 });
    const c = ctx();
    await inHome(h, () => {
      cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir]);
      return sweepStartQueue(c);
    });
    await c.pendingStart; // waits for SIGTERM + exit
    const row = qread(h).rows[0];
    assert.equal(row.state, "failed");
    assert.match(row.error, /timeout after 1 s/);
    assert.equal(escLines(h).length, 1);
    assert.equal(row.escalated.length, 1);
  } finally {
    delete process.env.ORCH_START_TIMEOUT_S;
  }
});

// ----------------------------------------------------------------------- merge rewrite

test("merge rewrite: default train, --merge ff leaves ff", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkBoardTicket(r.dir, "t2", { stage: "queued" });
  mkStream(h, "s1");
  const runDir1 = mkRunDir(h, "t1", "ff");
  const runDir2 = mkRunDir(h, "t2", "ff");
  // default (no --merge) -> row.merge "train" -> ticket.json rewritten to train
  setStart(h, { exit: 0, stdout: startJson(runDir1, "t1") });
  const c1 = ctx();
  await inHome(h, () => {
    cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir]);
    return sweepStartQueue(c1);
  });
  await awaitStart(c1);
  assert.equal(qread(h).rows[0].state, "started");
  assert.equal(JSON.parse(fs.readFileSync(path.join(runDir1, "ticket.json"), "utf8")).merge, "train");
  // --merge ff -> stays ff
  setStart(h, { exit: 0, stdout: startJson(runDir2, "t2") });
  advance(121000);
  const c2 = ctx();
  await inHome(h, () => {
    cliLines(h, ["enqueue", "t2", "--stream", "s1", "--repo", r.dir, "--merge", "ff"]);
    return sweepStartQueue(c2);
  });
  await awaitStart(c2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(runDir2, "ticket.json"), "utf8")).merge, "ff");
});

test("merge rewrite: missing ticket.json -> failed", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkStream(h, "s1");
  const runDir = mkRunDir(h, "t1");
  fs.rmSync(path.join(runDir, "ticket.json"), { force: true }); // missing after start
  setStart(h, { exit: 0, stdout: startJson(runDir, "t1") });
  const c = ctx();
  await inHome(h, () => {
    cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir]);
    return sweepStartQueue(c);
  });
  await c.pendingStart;
  const row = qread(h).rows[0];
  assert.equal(row.state, "failed");
  assert.equal(row.error, "ticket.json missing after start");
  assert.equal(escLines(h).length, 1);
});

test("merge rewrite: unparsable ticket.json -> renamed aside, failed, one escalation", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkStream(h, "s1");
  const runDir = mkRunDir(h, "t1");
  fs.writeFileSync(path.join(runDir, "ticket.json"), "{ not valid json");
  setStart(h, { exit: 0, stdout: startJson(runDir, "t1") });
  const c = ctx();
  await inHome(h, () => {
    cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir]);
    return sweepStartQueue(c);
  });
  await c.pendingStart;
  const row = qread(h).rows[0];
  assert.equal(row.state, "failed");
  assert.match(row.error, /merge rewrite failed/);
  assert.ok(fs.existsSync(path.join(runDir, "ticket.json.merge-rewrite-failed")), "renamed aside");
  assert.equal(escLines(h).length, 1);
  assert.equal(row.escalated.length, 1);
});

// ----------------------------------------------------------------------- reconcile

test("reconcile: adopt -> started (all three conditions)", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "working", owner: "ses_owner", mandatePath: path.join(mkRunDir(h, "t1"), "mandate.md") });
  mkStream(h, "s1");
  const runDir = path.join(h, "reports", "t1");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "ticket.json"), JSON.stringify({ ticket: "t1", merge: "ff" }));
  // build a starting row manually
  const q = { schema: 1, rows: [{
    ticket: "t1", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: "ses_owner",
    enqueued_at: Date.now() - 2000, state: "starting", hold: null, last_try_at: Date.now() - 2000,
    attempt: "attempt_x", pid: null, started_at: null, run_dir: null, error: null, escalated: [], done_at: null,
  }] };
  const c = ctx();
  await inHome(h, () => {
    writeStartQueue(q);
    return sweepStartQueue(c);
  });
  const row = qread(h).rows[0];
  assert.equal(row.state, "started", `adopt: ${JSON.stringify(row)}`);
  assert.equal(row.error, "adopted after restart");
  assert.equal(JSON.parse(fs.readFileSync(path.join(runDir, "ticket.json"), "utf8")).merge, "train");
});

test("reconcile: adopt whose merge rewrite fails -> failed + one escalation, not started", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "working", owner: "ses_owner", mandatePath: path.join(mkRunDir(h, "t1"), "mandate.md") });
  mkStream(h, "s1");
  const runDir = path.join(h, "reports", "t1");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "ticket.json"), JSON.stringify({ ticket: "t1", merge: "ff" }));
  // build a starting row manually
  const q = { schema: 1, rows: [{
    ticket: "t1", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: "ses_owner",
    enqueued_at: Date.now() - 2000, state: "starting", hold: null, last_try_at: Date.now() - 2000,
    attempt: "attempt_x", pid: null, started_at: null, run_dir: null, error: null, escalated: [], done_at: null,
  }] };
  // read-only run dir: the merge rewrite (atomicWrite into runDir/ticket.json) cannot land
  fs.chmodSync(runDir, 0o555);
  try {
    const c = ctx();
    await inHome(h, () => {
      writeStartQueue(q);
      return sweepStartQueue(c);
    });
    const row = qread(h).rows[0];
    assert.equal(row.state, "failed", `adopt-with-failed-rewrite: ${JSON.stringify(row)}`);
    assert.match(row.error, /merge rewrite failed on adopt/);
    assert.equal(escLines(h).length, 1, "exactly one escalation line");
    assert.equal(row.escalated.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(runDir, "ticket.json"), "utf8")).merge, "ff", "ticket.json untouched");
  } finally {
    fs.chmodSync(runDir, 0o755);
  }
});

test("reconcile: partial start (worktree dir only) -> failed + escalation", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "working", owner: "ses_owner" });
  mkStream(h, "s1");
  // worktree dir exists, but no ticket.json and owner mismatch
  fs.mkdirSync(path.join(r.dir, ".claude", "worktrees", "t1"), { recursive: true });
  const q = { schema: 1, rows: [{
    ticket: "t1", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: "ses_owner",
    enqueued_at: Date.now() - 2000, state: "starting", hold: null, last_try_at: Date.now() - 2000,
    attempt: "attempt_y", pid: 999999, started_at: null, run_dir: null, error: null, escalated: [], done_at: null,
  }] };
  const c = ctx();
  await inHome(h, () => {
    writeStartQueue(q);
    return sweepStartQueue(c);
  });
  const row = qread(h).rows[0];
  assert.equal(row.state, "failed");
  assert.match(row.error, /partial start/);
  assert.equal(escLines(h).length, 1);
});

test("reconcile: no worktree -> waiting (retry)", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "working", owner: "ses_owner" });
  mkStream(h, "s1");
  const q = { schema: 1, rows: [{
    ticket: "t1", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: null,
    enqueued_at: Date.now() - 2000, state: "starting", hold: null, last_try_at: Date.now() - 2000,
    attempt: "attempt_z", pid: null, started_at: null, run_dir: null, error: null, escalated: [], done_at: null,
  }] };
  // the reconciled row is eligible again in the same tick: its retry is held by dispatch
  setStart(h, { exit: 3, stderr: "HELD t1 held by dispatch" });
  const c = ctx();
  await inHome(h, () => {
    writeStartQueue(q);
    return sweepStartQueue(c);
  });
  await awaitStart(c);
  const row = qread(h).rows[0];
  assert.equal(row.state, "waiting");
  assert.equal(escLines(h).length, 0);
});

test("reconcile: live-but-stale pid is reconciled", async () => {
  const h = home();
  const r = gitRepo();
  const runDir = path.join(h, "reports", "t1");
  mkBoardTicket(r.dir, "t1", { stage: "working", owner: "desk-daemon", mandatePath: path.join(runDir, "mandate.md") });
  mkStream(h, "s1");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "ticket.json"), JSON.stringify({ ticket: "t1", merge: "ff" }));
  // pid = our own pid (alive), but last_try_at very old -> stale -> reconcile
  const q = { schema: 1, rows: [{
    ticket: "t1", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: null,
    enqueued_at: Date.now() - 2000, state: "starting", hold: null, last_try_at: Date.now() - 200_000,
    attempt: "attempt_w", pid: process.pid, started_at: null, run_dir: null, error: null, escalated: [], done_at: null,
  }] };
  const c = ctx();
  await inHome(h, () => {
    writeStartQueue(q);
    return sweepStartQueue(c);
  });
  const row = qread(h).rows[0];
  assert.equal(row.state, "started", `stale pid adopted: ${JSON.stringify(row)}`);
});

// ----------------------------------------------------------------------- waiting row lifecycle

test("waiting: board file deleted -> failed + escalation", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkStream(h, "s1");
  const q = { schema: 1, rows: [{
    ticket: "t1", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: "ses_owner",
    enqueued_at: Date.now(), state: "waiting", hold: null, last_try_at: null, attempt: null,
    pid: null, started_at: null, run_dir: null, error: null, escalated: [], done_at: null,
  }] };
  const c = ctx();
  await inHome(h, () => {
    writeStartQueue(q);
    fs.rmSync(path.join(r.dir, ".opencode", "board", "tickets", "t1.json"), { force: true });
    return sweepStartQueue(c);
  });
  const row = qread(h).rows[0];
  assert.equal(row.state, "failed");
  assert.equal(row.error, "board ticket missing");
  assert.equal(escLines(h).length, 1);
});

test("waiting: stage working -> cancelled silently", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "working" });
  mkStream(h, "s1");
  const q = { schema: 1, rows: [{
    ticket: "t1", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: "ses_owner",
    enqueued_at: Date.now(), state: "waiting", hold: null, last_try_at: null, attempt: null,
    pid: null, started_at: null, run_dir: null, error: null, escalated: [], done_at: null,
  }] };
  const c = ctx();
  await inHome(h, () => {
    writeStartQueue(q);
    return sweepStartQueue(c);
  });
  const row = qread(h).rows[0];
  assert.equal(row.state, "cancelled");
  assert.match(row.error, /superseded: stage working/);
  assert.equal(escLines(h).length, 0, "cancelled is silent");
});

test("waiting: older than STALE_H -> one escalation, still waiting", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkStream(h, "s1");
  const enq = Date.now() - 25 * 3600 * 1000; // 25 h ago (> 24 h default)
  const q = { schema: 1, rows: [{
    ticket: "t1", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: "ses_owner",
    enqueued_at: enq, state: "waiting", hold: "held by dispatch", last_try_at: null, attempt: null,
    pid: null, started_at: null, run_dir: null, error: null, escalated: [], done_at: null,
  }] };
  const c = ctx();
  process.env.ORCH_START_STALE_H = "24";
  setStart(h, { exit: 3, stderr: "HELD t1 held by dispatch" }); // the same tick retries it: still held
  try {
    await inHome(h, () => {
      writeStartQueue(q);
      return sweepStartQueue(c);
    });
    await awaitStart(c);
    const row = qread(h).rows[0];
    assert.equal(row.state, "waiting", "still waiting after stale escalation");
    assert.equal(escLines(h).length, 1, "one stale escalation");
    assert.match(escLines(h)[0], /queued 25 h, still held/);
    assert.equal(row.escalated.length, 1);
    // second sweep: no second escalation (key already in escalated)
    await inHome(h, () => sweepStartQueue(ctx()));
    assert.equal(escLines(h).length, 1, "no duplicate stale escalation");
  } finally {
    delete process.env.ORCH_START_STALE_H;
  }
});

test("started row: board shipped -> done", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "shipped" });
  mkStream(h, "s1");
  const q = { schema: 1, rows: [{
    ticket: "t1", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: "ses_owner",
    enqueued_at: Date.now(), state: "started", hold: null, last_try_at: null, attempt: null,
    pid: null, started_at: Date.now(), run_dir: "/x/t1", error: null, escalated: [], done_at: null,
  }] };
  const c = ctx();
  await inHome(h, () => {
    writeStartQueue(q);
    return sweepStartQueue(c);
  });
  const row = qread(h).rows[0];
  assert.equal(row.state, "done");
  assert.ok(row.done_at);
});

// ----------------------------------------------------------------------- notify targeting

test("notify: held stream with a different notify -> both mailed", () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkStream(h, "s1");
  const mailbox = mkMailbox(h);
  // stream held by ses_holder; row has a different notify
  fs.writeFileSync(path.join(sdir(h), "s1.json"), JSON.stringify({
    name: "s1", repo: "", plan: "", status: "active", held_by: "oc", held_session: "ses_holder",
    held_at: new Date().toISOString(), written_at: new Date().toISOString(), written_by: "",
  }));
  const q = { schema: 1, rows: [{
    ticket: "t1", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: "ses_owner",
    enqueued_at: Date.now(), state: "started", hold: null, last_try_at: null, attempt: "a",
    pid: null, started_at: Date.now(), run_dir: "/x/t1", error: null, escalated: [], done_at: null,
  }] };
  inHome(h, () => {
    writeStartQueue(q);
    notifyHeldSession("s1", "run:t1/worker-r1:done", "ESCALATE merge t1 sha");
  });
  const holder = mailTo(mailbox, "ses_holder");
  const notify = mailTo(mailbox, "ses_owner");
  assert.equal(holder.length, 1, "holder mailed");
  assert.equal(notify.length, 1, "notify mailed too (not suppressed by held_session)");
});

test("notify: unheld stream -> notify mailed AND today's orphan path still runs", () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkStream(h, "s1");
  const mailbox = mkMailbox(h);
  // unheld stream, row with notify
  const q = { schema: 1, rows: [{
    ticket: "t1", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: "ses_owner",
    enqueued_at: Date.now(), state: "starting", hold: null, last_try_at: Date.now(), attempt: "a",
    pid: process.pid, started_at: null, run_dir: null, error: null, escalated: [], done_at: null,
  }] };
  inHome(h, () => {
    writeStartQueue(q);
    dpage("s1", "run:t1/worker-r1:done", "ESCALATE merge t1 sha");
  });
  assert.equal(mailTo(mailbox, "ses_owner").length, 1, "notify mailed on unheld stream");
  // orphan path still runs (desktop notice refused under tmp -> logged)
});

test("notify: two started rows -> both mailed once", () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkStream(h, "s1");
  const mailbox = mkMailbox(h);
  const q = { schema: 1, rows: [
    { ticket: "t1", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: "ses_a",
      enqueued_at: Date.now(), state: "started", hold: null, last_try_at: null, attempt: "a",
      pid: null, started_at: Date.now(), run_dir: "/x/t1", error: null, escalated: [], done_at: null },
    { ticket: "t2", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: "ses_b",
      enqueued_at: Date.now(), state: "started", hold: null, last_try_at: null, attempt: "b",
      pid: null, started_at: Date.now(), run_dir: "/x/t2", error: null, escalated: [], done_at: null },
  ] };
  inHome(h, () => {
    writeStartQueue(q);
    notifyHeldSession("s1", "some-key", "ESCALATE senior findings");
  });
  const a = mailTo(mailbox, "ses_a");
  const b = mailTo(mailbox, "ses_b");
  assert.equal(a.length, 1, "ses_a mailed once");
  assert.equal(b.length, 1, "ses_b mailed once");
  // second dpage same key -> no second notify mail (dedupe via escalated ledger)
  inHome(h, () => notifyHeldSession("s1", "some-key", "ESCALATE senior findings"));
  assert.equal(mailTo(mailbox, "ses_a").length, 1, "no second mail to ses_a");
  assert.equal(mailTo(mailbox, "ses_b").length, 1, "no second mail to ses_b");
});

test("notify: waiting/failed/done row's notify not mailed for a run key", () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkStream(h, "s1");
  const mailbox = mkMailbox(h);
  const q = { schema: 1, rows: [
    { ticket: "t1", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: "ses_wait",
      enqueued_at: Date.now(), state: "waiting", hold: null, last_try_at: null, attempt: null,
      pid: null, started_at: null, run_dir: null, error: null, escalated: [], done_at: null },
    { ticket: "t2", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: "ses_fail",
      enqueued_at: Date.now(), state: "failed", hold: null, last_try_at: null, attempt: null,
      pid: null, started_at: null, run_dir: null, error: "x", escalated: [], done_at: null },
    { ticket: "t3", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: "ses_done",
      enqueued_at: Date.now(), state: "done", hold: null, last_try_at: null, attempt: null,
      pid: null, started_at: Date.now(), run_dir: "/x", error: null, escalated: [], done_at: Date.now() },
  ] };
  inHome(h, () => {
    writeStartQueue(q);
    notifyHeldSession("s1", "run:t1/worker-r1:done", "ESCALATE merge t1 sha");
  });
  assert.equal(mailTo(mailbox, "ses_wait").length, 0, "waiting notify not mailed for run key");
  assert.equal(mailTo(mailbox, "ses_fail").length, 0, "failed notify not mailed for run key");
  assert.equal(mailTo(mailbox, "ses_done").length, 0, "done notify not mailed for run key");
});

test("notify: digest-class reason -> notify mailed now; notify unset -> today's behaviour", () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkStream(h, "s1");
  const mailbox = mkMailbox(h);
  const q = { schema: 1, rows: [{
    ticket: "t1", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: "ses_owner",
    enqueued_at: Date.now(), state: "started", hold: null, last_try_at: null, attempt: "a",
    pid: null, started_at: Date.now(), run_dir: "/x/t1", error: null, escalated: [], done_at: null,
  }] };
  inHome(h, () => {
    writeStartQueue(q);
    // digest-class reason (worker-*) mails notify now
    notifyHeldSession("s1", "run:t1/worker-r1:done", "ESCALATE worker-error out");
  });
  assert.equal(mailTo(mailbox, "ses_owner").length, 1, "digest-class mails notify now");
  // notify unset -> no mail
  const h2 = home();
  mkStream(h2, "s1");
  const q2 = { schema: 1, rows: [{
    ticket: "t1", repo: r.dir, stream: "s1", role: "worker-strong", merge: "train", notify: null,
    enqueued_at: Date.now(), state: "started", hold: null, last_try_at: null, attempt: "a",
    pid: null, started_at: Date.now(), run_dir: "/x/t1", error: null, escalated: [], done_at: null,
  }] };
  // write queue into h2's daemon dir
  const dd = path.join(h2, ".config", "orchestrator", "desk-daemon");
  fs.mkdirSync(dd, { recursive: true });
  fs.writeFileSync(path.join(dd, "start-queue.json"), JSON.stringify(q2));
  inHome(h2, () => notifyHeldSession("s1", "run:t1/worker-r1:done", "ESCALATE merge t1 sha"));
  const mb2 = path.join(h2, ".local", "share", "opencode-peer-mail", "mailbox.db");
  assert.equal(mailTo(mb2, "ses_owner").length, 0, "no notify -> no mail, today's path");
});

// ----------------------------------------------------------------------- DRY_RUN

test("DRY_RUN: no spawn, no state change, DRY start log line", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkStream(h, "s1");
  const runDir = mkRunDir(h, "t1");
  process.env.ORCH_DAEMON_DRY_RUN = "1";
  try {
    setStart(h, { exit: 0, stdout: startJson(runDir, "t1") });
    let logged = "";
    const orig = console.log;
    console.log = (m) => { logged += m + "\n"; };
    try {
      await inHome(h, () => {
        cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir]);
        return sweepStartQueue(ctx());
      });
    } finally { console.log = orig; }
    assert.match(logged, /DRY start t1 \(s1\)/, "DRY start log line");
    assert.equal(argvCalls(h).length, 0, "no spawn in DRY_RUN");
    assert.equal(qread(h).rows[0].state, "waiting", "no state change in DRY_RUN");
    assert.equal(escLines(h).length, 0, "no escalation in DRY_RUN");
  } finally {
    delete process.env.ORCH_DAEMON_DRY_RUN;
  }
});

// ----------------------------------------------------------------------- two writers: stale attempt discarded

test("two writers: a stale attempt's result is discarded", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkStream(h, "s1");
  const runDir = mkRunDir(h, "t1");
  // slow start so the child is still running when another writer bumps the attempt
  setStart(h, { exit: 0, stdout: startJson(runDir, "t1"), sleep: 1500 });
  const c = ctx();
  await inHome(h, () => {
    cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir]);
    return sweepStartQueue(c);
  });
  const rowA = qread(h).rows[0];
  assert.equal(rowA.state, "starting");
  const attemptA = rowA.attempt;
  // Another writer re-claims the same ticket: bumps the attempt (row stays starting)
  inHome(h, () => withQueueLock(() => {
    const q2 = readStartQueue();
    q2.rows[0].attempt = "stale-attempt-b";
    writeStartQueue(q2);
  }));
  // The first child's result carries attemptA which no longer matches -> discarded
  await c.pendingStart;
  const rowB = qread(h).rows[0];
  assert.equal(rowB.attempt, "stale-attempt-b", "other writer's attempt kept");
  assert.equal(rowB.state, "starting", "stale result discarded: row still starting");
  assert.equal(escLines(h).length, 0, "no escalation from discarded stale result");
});

// ----------------------------------------------------------------------- queueMergeFor

test("queueMergeFor: absent file, no row, ff row, train row, row without merge, corrupt file", () => {
  const h = home();
  inHome(h, () => {
    // absent file
    assert.equal(queueMergeFor("t1"), null, "absent file -> null");
    // no row
    writeStartQueue({ schema: 1, rows: [] });
    assert.equal(queueMergeFor("t1"), null, "no row -> null");
    // ff row
    writeStartQueue({ schema: 1, rows: [{ ticket: "t1", merge: "ff" }] });
    assert.equal(queueMergeFor("t1"), "ff", "ff row -> ff");
    // train row
    writeStartQueue({ schema: 1, rows: [{ ticket: "t1", merge: "train" }] });
    assert.equal(queueMergeFor("t1"), "train", "train row -> train");
    // row without merge
    writeStartQueue({ schema: 1, rows: [{ ticket: "t1" }] });
    assert.equal(queueMergeFor("t1"), "train", "missing merge -> train");
    // corrupt file
    fs.writeFileSync(qfile(h), "{ not json");
    assert.equal(queueMergeFor("t1"), "train", "corrupt -> train (fail closed)");
    // parses but is not a queue
    fs.writeFileSync(qfile(h), "null");
    assert.equal(queueMergeFor("t1"), "train", "null -> train (fail closed)");
    fs.writeFileSync(qfile(h), "{}");
    assert.equal(queueMergeFor("t1"), "train", "no rows array -> train (fail closed)");
  });
});

// ----------------------------------------------------------------------- doMerge via handleEvent

// Fixture: git repo (main with one commit) + adapter + board ticket inside it + a reviewed run in the stream.
// ORCH_DESK_REPO_ROOT points at the repo so isDeskRepo() is true. Returns {h, repo, head, runDir, out, findings}.
function setupDoMerge(h) {
  const repo = gitRepo();
  mkStream(h, "s1");
  mkAdapter(repo.dir, { base: "main" });
  mkBoardTicket(repo.dir, "t9", { stage: "working", baseSha: repo.head() });
  // commit board files so the tree is clean for merge-check
  execFileSync("git", ["-C", repo.dir, "add", "-A"], { encoding: "utf8" });
  execFileSync("git", ["-C", repo.dir, "commit", "-q", "-m", "board"], { encoding: "utf8" });
  const head = repo.head();
  const runDir = path.join(h, "reports", "t9");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "ticket.json"), JSON.stringify({
    ticket: "t9", worktree: repo.dir, branch: "feat/t9", base: "main",
    mandate: path.join(runDir, "mandate.md"), report: path.join(runDir, "report.md"),
    repo: repo.dir, merge: "ff",
  }));
  fs.writeFileSync(path.join(runDir, "mandate.md"), "m\n");
  fs.writeFileSync(path.join(runDir, "report.md"), "r\n");
  const findings = path.join(runDir, "findings-r1.md");
  fs.writeFileSync(findings, "VERDICT: APPROVED\nTESTS: ok\nBLAST RADIUS: -\nTOKEN SURFACE: -\n1. none.\n");
  fs.writeFileSync(`${findings}.receipt.json`, JSON.stringify({ agent: "critic", exit: 0 }));
  const out = path.join(runDir, "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  fs.writeFileSync(`${out}.receipt.json`, JSON.stringify({ agent: "worker", exit: 0, session: "ses_1" }));
  inHome(h, () => {
    appendEvent("s1", { key: "run:t9/worker-r1:queued", kind: "queued", run: "t9/worker-r1", out, agent: "worker", ticket: path.join(runDir, "ticket.json"), pid: 1, pid_start: null, at: new Date().toISOString() });
    appendEvent("s1", { key: "run:t9/worker-r1:done", kind: "run-done", run: "t9/worker-r1", out, agent: "worker", exit: 0, outcome: "done", session: "ses_1", at: new Date().toISOString() });
    appendEvent("s1", { key: "verdict:t9/worker-r1", kind: "verdict", run: "t9/worker-r1", effective: "APPROVED", senior: false, findings, reviewed_sha: head, guardedCheck: "ok", guarded: null, guardedSigned: false });
  });
  return { h, repo, head, runDir, out, findings };
}

test("doMerge: no queue row -> NOT a merge-train page (reaches board gate)", async () => {
  const h = home();
  const { repo, head } = setupDoMerge(h);
  process.env.ORCH_DESK_REPO_ROOT = repo.dir;
  // board verify fails -> merge-needs-board, never merge-train, never git merge
  const boardStub = path.join(h, "board-stub.mjs");
  fs.writeFileSync(boardStub, `process.exit(1);`);
  process.env.ORCH_BOARD_BIN = boardStub;
  try {
    const res = await inHome(h, () => handleEvent("s1", "verdict:t9/worker-r1", undefined));
    assert.equal(res.outcome, "paged");
    const esc = escText(h);
    assert.match(esc, /merge-needs-board/, "board gate reached when no queue row");
    assert(!esc.includes("merge-train"), "no queue row -> not a merge-train page");
    assert.equal(execFileSync("git", ["-C", repo.dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), head, "main unchanged");
  } finally {
    delete process.env.ORCH_DESK_REPO_ROOT;
    delete process.env.ORCH_BOARD_BIN;
  }
});

test("doMerge: train queue row -> merge-train page, main sha unchanged", async () => {
  const h = home();
  const { repo, head, runDir } = setupDoMerge(h);
  process.env.ORCH_DESK_REPO_ROOT = repo.dir;
  try {
    // write a started train row directly (simulates a queue-started run whose ticket.json still says ff)
    writeStartQueue({ schema: 1, rows: [{
      ticket: "t9", repo: repo.dir, stream: "s1", role: "worker-strong", merge: "train", notify: null,
      enqueued_at: Date.now(), state: "started", hold: null, last_try_at: null, attempt: null,
      pid: null, started_at: Date.now(), run_dir: runDir, error: null, escalated: [], done_at: null,
    }] });
  } finally {
    delete process.env.ORCH_DESK_REPO_ROOT;
  }
  const res = await inHome(h, () => handleEvent("s1", "verdict:t9/worker-r1", undefined));
  assert.equal(res.outcome, "paged");
  const esc = escText(h);
  assert.match(esc, /merge-train/, "train row -> merge-train page");
  assert.equal(execFileSync("git", ["-C", repo.dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), head, "main unchanged");
});

// ticket-start.test.mjs covers the real EGM check. Exercise its HELD response via the fake.
test("contract: EGM pending keeps the queued ticket waiting", async () => {
  process.env.ORCH_START_BACKOFF_CAP_S = "240";
  const h = home();
  mkBoardTicket(h, "t1");
  mkStream(h);
  setStart(h, { exit: 3, stderr: "HELD t1 egm is pending" });
  await inHome(h, async () => {
    assert.equal(await main(["enqueue", "t1", "--stream", "s1", "--repo", h]), 0);
  });
  // The wrapper must still pin the fake after inHome returns.
  assert.equal(process.env.ORCH_TICKET_START_BIN, FAKE_START);
  const c = ctx();
  await sweepStartQueue(c);
  await c.pendingStart;
  assert.equal(argvCalls(h).length, 1);
  const [row] = qread(h).rows;
  assert.equal(row.state, "waiting");
  assert.match(row.hold, /egm is pending/);
  assert.match(JSON.parse(escLines(h)[0]).reason, /^queued 0 h, still held after 1 tries: HELD t1 egm is pending$/);
});

// ----------------------------------------------------------------------- backoff, zombie sweep, foreign errored runs

test("backoff: a younger row is attempted while an older HELD row is in backoff", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkBoardTicket(r.dir, "t2", { stage: "queued" });
  mkStream(h, "s1");
  setStart(h, { exit: 3, stderr: "HELD held by dispatch" });
  const c1 = ctx();
  await inHome(h, () => {
    cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir]);
    advance(0);
    return sweepStartQueue(c1);
  });
  await awaitStart(c1);
  // enqueue t2 after t1 so it is the younger row
  await inHome(h, () => cliLines(h, ["enqueue", "t2", "--stream", "s1", "--repo", r.dir]));
  advance(121000); // past the old fixed 120 s cadence, inside t1's 240 s backoff
  const c2 = ctx();
  await inHome(h, () => sweepStartQueue(c2));
  await awaitStart(c2);
  const tickets = argvCalls(h).map((a) => a[0]);
  assert.deepEqual(tickets, ["t1", "t2"], "t2 got its turn while t1 was backing off");
  const rows = qread(h).rows;
  assert.equal(rows.find((x) => x.ticket === "t1").fails, 1);
  assert.ok(rows.find((x) => x.ticket === "t1").next_try_at > Number(process.env.ORCH_NOW_MS));
});

test("backoff: moving overlaps stay quiet past stale age, then page once per silent blocker", async (t) => {
  const h = home();
  const mailbox = mkMailbox(h);
  const dir = path.join(h, "repo");
  const hour = 3600000;
  const now = Date.parse("2026-12-19T01:00:00Z");
  process.env.ORCH_START_BACKOFF_CAP_S = "240";
  delete process.env.ORCH_HOLD_STALL_H;
  mkBoardTicket(dir, "t1");
  mkBoardTicket(dir, "older");
  mkStream(h);
  const reason = "HELD t1 held — waiting on b1, b2, older (in flight: b1: both edit f; b2: both edit g older queued: older: both edit h)";
  setStart(h, { exit: 3, stderr: reason });
  const log = t.mock.method(console, "log", () => {});
  await inHome(h, async () => {
    const rows = [
      waitRow("t1", dir, { enqueued_at: now - 23 * hour, last_try_at: null, notify: "ses_owner" }),
      waitRow("older", dir, { enqueued_at: now, next_try_at: now + 12 * hour }),
    ];
    for (const id of ["b1", "b2"]) {
      mkStream(h, id);
      mkBoardTicket(dir, id, { stage: "working" });
      rows.push({ ...waitRow(id, dir, { stream: id, enqueued_at: now }), state: "started" });
      fs.writeFileSync(path.join(sdir(h), id + ".events.jsonl"),
        JSON.stringify({ key: "progress", at: new Date(now).toISOString() }) + "\n");
    }
    writeStartQueue({ schema: 1, rows });
    const tick = async () => {
      const c = ctx();
      await sweepStartQueue(c);
      await awaitStart(c);
    };
    await tick();
    advance(hour);
    await tick();
    assert.deepEqual(escLines(h), []);
    assert.equal(log.mock.calls.filter(c => c.arguments[0] === "daemon: t1 held behind b1, b2, older (moving)").length, 1);
    const queueLine = async () => {
      const index = log.mock.calls.length;
      assert.equal(await main(["queue"]), 0);
      return log.mock.calls[index].arguments[0];
    };
    assert.ok((await queueLine()).includes(reason + " (moving)"));
    advance(5 * hour);
    assert.ok((await queueLine()).includes(reason + " (stalled: b1)"));
    await tick();
    advance(hour);
    await tick();
    const pages = escLines(h).map(line => JSON.parse(line));
    assert.deepEqual(pages.map(p => p.reason), [
      "hold-stalled t1 behind b1 (no event for 6 h)",
      "hold-stalled t1 behind b2 (no event for 6 h)",
    ]);
    assert.equal(mailTo(mailbox, "ses_owner").length, 2);
  }, now);
});

test("backoff: overlap groups distinguish older queued work from dependencies and undated streams", async () => {
  const h = home();
  mkStream(h);
  mkBoardTicket(h, "t1");
  process.env.ORCH_START_BACKOFF_CAP_S = "240";
  process.env.ORCH_HOLD_STALL_H = "1";
  await inHome(h, async () => {
    assert.equal(await main(["enqueue", "t1", "--stream", "s1", "--repo", h]), 0);
    const retry = async (why) => {
      setStart(h, { exit: 3, stderr: "HELD t1 held — waiting on " + why });
      advance(3600000);
      const c = ctx();
      await sweepStartQueue(c);
      await awaitStart(c);
    };
    await retry("older (older queued: older: both edit f)");
    await retry("busy (in flight: busy: both edit f)");
    assert.deepEqual(escLines(h), []);
    await retry("busy (in flight: busy: both edit f)");
    await retry("dep, busy (in flight: busy: both edit f)");
    assert.deepEqual(escLines(h).map(line => JSON.parse(line).reason), [
      "hold-stalled t1 behind busy (no event for 1 h)",
      "queued 4 h, still held after 4 tries: HELD t1 held — waiting on dep, busy (in flight: busy: both edit f)",
    ]);
  }, Date.parse("2026-12-19T01:00:00Z"));
});

test("backoff: a HELD row escalates once when its backoff reaches the cap", async () => {
  const h = home();
  const r = gitRepo();
  mkBoardTicket(r.dir, "t1", { stage: "queued" });
  mkStream(h, "s1");
  setStart(h, { exit: 3, stderr: "HELD held by dispatch" });
  process.env.ORCH_START_BACKOFF_CAP_S = "500"; // 120 -> 240 -> 480 -> cap
  try {
    await inHome(h, () => cliLines(h, ["enqueue", "t1", "--stream", "s1", "--repo", r.dir]));
    for (let i = 0; i < 4; i++) {
      advance(600000);
      const c = ctx();
      await inHome(h, () => sweepStartQueue(c));
      await awaitStart(c);
    }
  } finally { delete process.env.ORCH_START_BACKOFF_CAP_S; }
  const row = qread(h).rows[0];
  assert.equal(row.state, "waiting", "never dropped");
  assert.equal(row.fails, 4);
  const esc = escLines(h).filter((l) => /still held after/.test(l));
  assert.equal(esc.length, 1, "escalated exactly once");
});

test("zombie sweep: throttled board watch blocks a dead run and pages the holder once", async () => {
  const h = home();
  const r = gitRepo();
  const tf = mkBoardTicket(r.dir, "z1", { stage: "working" }) && path.join(r.dir, ".opencode", "board", "tickets", "z1.json");
  mkStream(h, "s1");
  const mailbox = mkMailbox(h);
  fs.writeFileSync(path.join(sdir(h), "s1.json"), JSON.stringify({
    name: "s1", repo: r.dir, plan: "", status: "active", held_by: "oc", held_session: "ses_holder",
    held_at: new Date().toISOString(), written_at: new Date().toISOString(), written_by: "",
  }));
  fs.writeFileSync(path.join(sdir(h), "s1.events.jsonl"), JSON.stringify({ key: "run:worker-r1:queued", kind: "queued", run: "worker-r1", ticket: path.join(h, "reports", "z1", "ticket.json"), out: "/x/o" }) + "\n");
  const log = path.join(h, "board-argv.log");
  const env = { ORCH_BOARD_BIN: path.join(HERE, "fixtures", "stub-board-watch.mjs"), STUB_BOARD_LOG: log, STUB_BOARD_BLOCK: tf, ORCH_SWEEP_EVERY_S: "300" };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    const c = ctx();
    const first = inHome(h, () => sweepZombies(c, 1_000_000));
    assert.equal(first.length, 1);
    assert.equal(first[0].ticket, "z1");
    const again = inHome(h, () => sweepZombies(c, 1_000_000 + 10_000)); // inside the throttle: no board call
    assert.equal(again.length, 0);
    inHome(h, () => sweepZombies(c, 1_000_000 + 400_000)); // past the throttle: nothing working, nothing paged
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  const calls = fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(calls.length, 1, "one watch call (second tick throttled, third had no working ticket)");
  assert.equal(calls[0][0], "watch");
  assert.equal(JSON.parse(fs.readFileSync(tf, "utf8")).stage, "blocked");
  const mails = mailTo(mailbox, "ses_holder");
  assert.equal(mails.length, 1, "holder paged exactly once");
  assert.match(mails[0].subject, /worker-zombie z1 blocked/);
});

test("foreign-held errored run-done pages its holder once, never acts as it", async () => {
  const h = home();
  mkStream(h, "s1");
  const mailbox = mkMailbox(h);
  fs.writeFileSync(path.join(sdir(h), "s1.json"), JSON.stringify({
    name: "s1", repo: "", plan: "", status: "active", held_by: "oc", held_session: "ses_holder",
    held_at: new Date().toISOString(), written_at: new Date().toISOString(), written_by: "",
  }));
  const ev = (o) => JSON.stringify(o) + "\n";
  fs.writeFileSync(path.join(sdir(h), "s1.events.jsonl"),
    ev({ key: "run:worker-r1:queued", kind: "queued", run: "worker-r1", out: "/x/o", agent: "worker" }) +
    ev({ key: "run:worker-r1:done", kind: "run-done", run: "worker-r1", agent: "worker", outcome: "error", out: "/x/o" }));
  const paged = inHome(h, () => [...sweepForeignErrors("cc"), ...sweepForeignErrors("cc")]);
  assert.deepEqual(paged, ["s1/run:worker-r1:done", "s1/run:worker-r1:done"].slice(0, paged.length));
  assert.equal(mailTo(mailbox, "ses_holder").length, 1, "holder mailed once (second sweep deduped)");
  assert.equal(inHome(h, () => sweepForeignErrors("oc")).length, 0, "own harness: left to the normal loop");
});

// Read only. The live daemon and owner may change legitimate rows during the run.
nodeTest("home queue contains no fixture repositories", () => {
  let queue;
  try {
    queue = JSON.parse(fs.readFileSync(qfile(REAL_HOME), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return;
    throw err;
  }
  for (const { repo } of queue.rows) {
    if (typeof repo !== "string" || !repo) continue;
    const relative = path.relative(os.tmpdir(), repo);
    const underTemp = relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
    assert.ok(!underTemp && !repo.includes("orch-d2b-"), "fixture repository leaked into home queue");
  }
});
