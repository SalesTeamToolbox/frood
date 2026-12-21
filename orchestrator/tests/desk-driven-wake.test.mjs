// desk-driven-wake: a session-driven ACTION critic / resume-worker wakes the holder once,
// re-mails at ORCH_DRIVEN_NUDGE_MIN and pages the owner at ORCH_DRIVEN_ORPHAN_MIN.
// Scratch ORCH_HOME + temp mailbox only; never the real peer-mail DB or the live desk state.
// Every child process is bounded (spawnSync timeout / waitWithTimeout); kills target only
// pids this file started.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);

// desk.mjs reads ORCH_OC_WORKER once at load: point it at a missing file so a regressed spawn
// fails locally instead of launching a real oc-worker run (same trick as desk.test.mjs).
const SAVED_OC_WORKER = process.env.ORCH_OC_WORKER;
process.env.ORCH_OC_WORKER = path.join(os.tmpdir(), `orch-no-oc-worker-${process.pid}.mjs`);
const { driveOnce, handleEvent, readDaemonState, cmdResolve } = await import("../bin/desk.mjs");
if (SAVED_OC_WORKER === undefined) delete process.env.ORCH_OC_WORKER;
else process.env.ORCH_OC_WORKER = SAVED_OC_WORKER;
import { appendAck, appendEvent, orchRoot, readAckLines } from "../bin/handoff.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DISPATCH_BIN = path.join(HERE, "..", "bin", "dispatch.mjs");
const HOOK = path.join(HERE, "..", "hooks", "peer-mail-wake.js");
const CLEAN = [];
const REAL_HOME = os.homedir();
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});
// Shared hermetic guard: snapshot the real home's escalations.jsonl rows that could only come
// from a test leak (rows naming a /tmp path, or whose stream has no stream file under the real
// home) before this file's tests, and assert they are byte-identical after. Live-desk rows for
// real streams are excluded so the guard does not flake on concurrent live-daemon activity.
const drivenRealEscFile = path.join(os.homedir(), ".config", "orchestrator", "desk-daemon", "escalations.jsonl");
let drivenRealEscBefore = null;
function drivenRealEscTmpRows() {
  return (fs.existsSync(drivenRealEscFile) ? fs.readFileSync(drivenRealEscFile, "utf8") : "")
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
before(() => { drivenRealEscBefore = drivenRealEscTmpRows(); });
after(() => {
  assert.deepEqual(drivenRealEscTmpRows(), drivenRealEscBefore, "real-home escalations.jsonl gained tmp-named or streamless rows — an ORCH_HOME leak");
});

function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-driven-"));
  CLEAN.push(h);
  return h;
}
const sdir = (h) => path.join(h, ".config", "orchestrator", "streams");
function mkStream(h, name = "m6a", over = {}) {
  fs.mkdirSync(sdir(h), { recursive: true });
  fs.writeFileSync(
    path.join(sdir(h), `${name}.json`),
    JSON.stringify({
      name, repo: "", plan: "", status: "active", next: "", done: "", waiting: "",
      written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null, ...over,
    }),
  );
}
function mkTicket(h, slug = "t1", over = {}) {
  const runDir = path.join(h, "reports", slug);
  fs.mkdirSync(runDir, { recursive: true });
  const t = {
    ticket: slug, worktree: path.join(h, "wt", slug), branch: `feat/${slug}`, base: "HEAD",
    mandate: path.join(runDir, "mandate.md"), report: path.join(runDir, "report.md"),
    max_rounds: 3, senior_trigger: null, repo: "", merge: "ff", ...over,
  };
  fs.writeFileSync(path.join(runDir, "ticket.json"), JSON.stringify(t));
  fs.writeFileSync(t.mandate, "mandate\n");
  fs.writeFileSync(t.report, "report\n");
  fs.mkdirSync(t.worktree, { recursive: true });
  fs.writeFileSync(path.join(t.worktree, ".git"), "gitdir: placeholder\n");
  return t;
}
// The mailbox fixture uses the REAL schema (body + expires_at NOT NULL, the status CHECK)
// because the desk inserts a full row; a temp ORCH_HOME owns the file.
function mkMailbox(h) {
  const file = path.join(h, ".local", "share", "opencode-peer-mail", "mailbox.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { DatabaseSync } = require("node:sqlite");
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
// Make the stream's oc holder session "live": an opencode.db session_v2 row for held_session
// (holderSession returns { alive: true } once the row exists with a finite time_updated).
function mkOCDb(h, sessionId = HOLDER, t = Date.now()) {
  const dbFile = path.join(h, ".local", "share", "opencode", "opencode.db");
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbFile);
  try {
    db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_updated INTEGER NOT NULL)`);
    db.prepare("INSERT INTO session_v2 (id, time_updated) VALUES (?, ?)").run(sessionId, t);
  } finally {
    db.close();
  }
  return dbFile;
}
const mailTo = (file, to) => {
  if (!fs.existsSync(file)) return [];
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT subject, body FROM messages WHERE to_session = ? ORDER BY ts, rowid").all(to);
  } finally {
    db.close();
  }
};
// Restore process.env to `saved`, also deleting keys a test added.
const restoreEnv = (saved) => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
};
// Run fn with ORCH_HOME (= h) and a fake clock (ORCH_NOW_MS = now), restoring only those
// two keys afterwards — everything else in the environment is left alone.
function inHome(h, now, fn) {
  const savedHome = process.env.ORCH_HOME;
  const savedNow = process.env.ORCH_NOW_MS;
  process.env.ORCH_HOME = h;
  if (now !== undefined) process.env.ORCH_NOW_MS = String(now);
  if (path.resolve(orchRoot()) === path.resolve(REAL_HOME)) {
    if (savedHome === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = savedHome;
    if (savedNow === undefined) delete process.env.ORCH_NOW_MS;
    else process.env.ORCH_NOW_MS = savedNow;
    throw new Error("orchRoot resolved to the real home — refusing");
  }
  const restore = () => {
    if (savedHome === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = savedHome;
    if (savedNow === undefined) delete process.env.ORCH_NOW_MS;
    else process.env.ORCH_NOW_MS = savedNow;
  };
  let out;
  try {
    out = fn();
  } catch (e) {
    restore();
    throw e;
  }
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

const HOLDER = "ses_holder0000000000000000";
const PARENT = "ses_parent0000000000000000";
const at = (ms) => new Date(ms).toISOString();
const evQ = (run, out, ticket, ms, agent = "worker") => ({
  key: `run:${run}:queued`, kind: "queued", run, out, agent, ticket,
  pid: process.pid, pid_start: null, at: at(ms),
});
const evDone = (run, out, ms, over = {}) => ({
  key: `run:${run}:done`, kind: "run-done", run, out, agent: "worker",
  exit: 0, outcome: "done", session: "ses_W1", at: at(ms), ...over,
});
const ddFile = (h) => path.join(h, ".config", "orchestrator", "desk-daemon", "state.json");
const ddState = (h) => JSON.parse(fs.readFileSync(ddFile(h), "utf8"));
const escRows = (h) => {
  const f = path.join(h, ".config", "orchestrator", "desk-daemon", "escalations.jsonl");
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
};

// ---------------------------------------------------------------- wake: once per key, with ACTION/RESULT/report

test("driven wake: a session-driven ACTION critic mails the holder once with the action, result and report", async () => {
  const h = home();
  const T0 = Date.now() + 5 * 60_000; // future base: real file mtimes stay older than the wake
  mkStream(h, "m6a", { held_by: "oc", held_session: HOLDER, held_at: at(T0 - 60_000) });
  const t = mkTicket(h, "t1", { driver: "session" });
  const out = path.join(h, "reports", "t1", "worker-r1.md");
  fs.writeFileSync(out, "did the thing\nRESULT: DONE\n");
  const mailbox = mkMailbox(h);
  inHome(h, T0, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(h, "reports", "t1", "ticket.json"), T0));
    appendEvent("m6a", evDone("t1/worker-r1", out, T0));
  });
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    const first = await inHome(h, T0, () => handleEvent("m6a", "run:t1/worker-r1:done", undefined));
    assert.equal(first.outcome, "session-driven", JSON.stringify(first));
    assert.match(first.line, /^ACTION critic \S+ \S+ \S+findings-r1\.md 1$/);
    const mail = mailTo(mailbox, HOLDER);
    assert.equal(mail.length, 1, "exactly one wake-up mail");
    assert.equal(mail[0].subject, "desk: t1/worker-r1 finished — your move");
    assert.ok(mail[0].body.includes(first.line), "the body has the exact ACTION line to run");
    assert.match(mail[0].body, /^RESULT: DONE$/m, "the body has the worker's RESULT line");
    assert.ok(mail[0].body.includes(`Report: ${t.report}`), "the body has the report path");
    // The ledger survives a daemon restart: pagedIds + the driven timer entry are on disk.
    const st = inHome(h, T0, () => readDaemonState());
    assert.ok(st.pagedIds.includes("m6a\0run:t1/worker-r1:done"), JSON.stringify(st.pagedIds));
    assert.ok(st.driven["m6a\0run:t1/worker-r1:done"], "the driven timer entry persists");
    const second = await inHome(h, T0, () => handleEvent("m6a", "run:t1/worker-r1:done", undefined));
    assert.equal(second.outcome, "paged", JSON.stringify(second));
    assert.equal(mailTo(mailbox, HOLDER).length, 1, "a replay never re-mails");
  } finally {
    restoreEnv(saved);
  }
});

test("driven wake: a session-driven ACTION resume-worker wakes the holder and the nested parent", async () => {
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  mkStream(h, "m6a", { held_by: "cc", held_session: HOLDER, held_parent: PARENT, held_at: at(T0 - 60_000) });
  const t = mkTicket(h, "t1", { driver: "session" });
  const out = path.join(h, "reports", "t1", "worker-r2.md");
  fs.writeFileSync(out, "second attempt\nRESULT: DONE\n");
  const mailbox = mkMailbox(h);
  inHome(h, T0, () => {
    appendEvent("m6a", evQ("t1/worker-r1", path.join(h, "reports", "t1", "worker-r1.md"), path.join(h, "reports", "t1", "ticket.json"), T0));
    appendEvent("m6a", evDone("t1/worker-r1", path.join(h, "reports", "t1", "worker-r1.md"), T0));
    appendEvent("m6a", evVerdictLike("t1/worker-r1", out, T0));
    appendAck("m6a", "verdict:t1/worker-r1", `ACTION resume-worker node oc-worker --agent worker --dir ${t.worktree} --out ${out} --session ses_W1 --stream m6a`, { ticket: "t1" });
  });
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    const r = await inHome(h, T0, () => handleEvent("m6a", "verdict:t1/worker-r1", undefined));
    assert.equal(r.outcome, "session-driven", JSON.stringify(r));
    assert.match(r.line, /^ACTION resume-worker /);
    const child = mailTo(mailbox, HOLDER);
    assert.equal(child.length, 1, "the holder is mailed once");
    assert.equal(child[0].subject, "desk: t1/worker-r1 finished — your move");
    assert.ok(child[0].body.includes(r.line), "the body has the exact ACTION line to run");
    assert.match(child[0].body, /^RESULT: DONE$/m);
    const parent = mailTo(mailbox, PARENT);
    assert.equal(parent.length, 1, "the nested parent gets its copy");
    assert.equal(parent[0].subject, "desk: [nested m6a] t1/worker-r1 finished — your move");
    assert.ok(parent[0].body.includes(r.line), "the parent copy carries the same body");
  } finally {
    restoreEnv(saved);
  }
});

// A CHANGES_REQUESTED desk verdict (no sessions involved): the verdict event the resume acks.
const evVerdictLike = (run, findings, ms) => ({
  key: `verdict:${run}`, kind: "verdict", run, at: at(ms),
  effective: "CHANGES_REQUESTED", senior: false, findings, reviewed_sha: "abc1234",
});

test("driven wake: a non-session-driven run gets its critic from the desk and no your-move mail", async () => {
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  mkStream(h, "m6a", { held_by: "oc", held_session: HOLDER, held_at: at(T0 - 60_000) });
  mkTicket(h, "t1"); // no driver: the desk drives this run itself
  const out = path.join(h, "reports", "t1", "worker-r1.md");
  fs.writeFileSync(out, "did the thing\nRESULT: DONE\n");
  const mailbox = mkMailbox(h);
  inHome(h, T0, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(h, "reports", "t1", "ticket.json"), T0));
    appendEvent("m6a", evDone("t1/worker-r1", out, T0));
  });
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_DAEMON_DRY_RUN: "1", ORCH_NO_NOTIFY: "1" });
  try {
    const r = await inHome(h, T0, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(r.length, 1);
    assert.equal(r[0].outcome, "critic", JSON.stringify(r));
    assert.equal(mailTo(mailbox, HOLDER).length, 0, "the desk runs the critic itself: no holder wake");
  } finally {
    restoreEnv(saved);
  }
});

test("driven wake: a session-driven ESCALATE merge still wakes once via COMPLETION_RE, never twice", async () => {
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  mkStream(h, "m6a", { held_by: "oc", held_session: HOLDER, held_at: at(T0 - 60_000) });
  mkTicket(h, "t1", { driver: "session" });
  const out = path.join(h, "reports", "t1", "worker-r1.md");
  const findings = path.join(h, "reports", "t1", "findings-r1.md");
  fs.writeFileSync(out, "did the thing\nRESULT: DONE\n");
  fs.writeFileSync(findings, "VERDICT: APPROVED\nBLAST RADIUS:\n- none\nTOKEN SURFACE:\n- ok\n");
  const mailbox = mkMailbox(h);
  const sha = "0123456789abcdef0123456789abcdef01234567";
  inHome(h, T0, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(h, "reports", "t1", "ticket.json"), T0));
    appendEvent("m6a", evDone("t1/worker-r1", out, T0));
    appendEvent("m6a", {
      key: "verdict:t1/worker-r1", kind: "verdict", run: "t1/worker-r1", at: at(T0),
      effective: "APPROVED", senior: false, findings, reviewed_sha: sha,
      guardedCheck: "ok", guarded: null, guardedSigned: false,
    });
  });
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_DAEMON_DRY_RUN: "1", ORCH_NO_NOTIFY: "1" });
  try {
    const r = await inHome(h, T0, () => handleEvent("m6a", "verdict:t1/worker-r1", undefined));
    assert.equal(r.outcome, "session-driven", JSON.stringify(r));
    assert.match(r.line, /^ESCALATE merge /);
    const mail = mailTo(mailbox, HOLDER);
    assert.equal(mail.length, 1, "the COMPLETION_RE wake-up still fires exactly once");
    assert.match(mail[0].subject, /waiting for you/);
    assert.ok(!mail.some((m) => m.subject.includes("finished — your move")), "no driven ACTION mail for a merge");
    // Dry mode persists no ledger: readDaemonState falls back to the empty shape.
    assert.deepEqual(inHome(h, T0, () => readDaemonState()).driven ?? {}, {}, "no driven timer for a merge decision");
  } finally {
    restoreEnv(saved);
  }
});

test("driven wake: a dry-run rehearsal writes no durable pagedIds/driven, armed run unchanged", async () => {
  // ORCH_DAEMON_DRY_RUN=1: wakeDrivenHolder uses an in-process once-only set and writes no
  // durable pagedIds/driven, so the armed run's first wake is not swallowed. A unique stream
  // name keeps this test's wakeId out of the module-level `wokenDrivenThisProcess` set that any
  // earlier test in the same process may have filled.
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  const stream = "m6a-dry";
  const run = "t1-dry/worker-r1";
  mkStream(h, stream, { held_by: "oc", held_session: HOLDER, held_at: at(T0 - 60_000) });
  const t = mkTicket(h, "t1-dry", { driver: "session" });
  const out = path.join(h, "reports", "t1-dry", "worker-r1.md");
  fs.writeFileSync(out, "did the thing\nRESULT: DONE\n");
  const mailbox = mkMailbox(h);
  inHome(h, T0, () => {
    appendEvent(stream, evQ(run, out, path.join(h, "reports", "t1-dry", "ticket.json"), T0));
    appendEvent(stream, evDone(run, out, T0));
  });
  const id = `${stream}\0run:${run}:done`;
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_DAEMON_DRY_RUN: "1" });
  try {
    const r = await inHome(h, T0, () => handleEvent(stream, `run:${run}:done`, undefined));
    assert.equal(r.outcome, "session-driven", JSON.stringify(r));
    assert.equal(mailTo(mailbox, HOLDER).length, 1, "the rehearsal still mails the holder once");
    const st = inHome(h, T0, () => readDaemonState());
    assert.equal(st.pagedIds.length, 0, "no durable pagedIds mark from a rehearsal");
    assert.deepEqual(st.driven ?? {}, {}, "no durable driven timer from a rehearsal");
    const r2 = await inHome(h, T0, () => handleEvent(stream, `run:${run}:done`, undefined));
    assert.equal(mailTo(mailbox, HOLDER).length, 1, "once-only in the rehearsal process: no second mail");
    // Armed run (live): wasPaged is false because the rehearsal wrote no ledger — the first wake fires.
    delete process.env.ORCH_DAEMON_DRY_RUN;
    const r3 = await inHome(h, T0, () => handleEvent(stream, `run:${run}:done`, undefined));
    assert.equal(r3.outcome, "session-driven", JSON.stringify(r3));
    assert.equal(mailTo(mailbox, HOLDER).length, 2, "the armed run's first wake fires, not swallowed");
    const st3 = inHome(h, T0, () => readDaemonState());
    assert.ok(st3.pagedIds.includes(id), "the armed run marks pagedIds");
    assert.ok(st3.driven[id], "the armed run's driven timer entry persists");
  } finally {
    restoreEnv(saved);
  }
});

test("driven sweep: a dry-run tick writes no durable nudge/orphan/driven", async () => {
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  mkStream(h, "m6a", { held_by: "oc", held_session: HOLDER, held_at: at(T0 - 60_000) });
  const mailbox = mkMailbox(h);
  await wakeAt(h, T0, mailbox); // live wake: driven timer entry on disk
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_DAEMON_DRY_RUN: "1" });
  try {
    await inHome(h, T0 + 35 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    const st = ddState(h);
    const key = Object.keys(st.driven).find((k) => k.endsWith("run:t1/worker-r1:done"));
    assert.ok(st.driven[key], "the driven timer entry from the live wake is untouched");
    assert.equal(st.driven[key]?.nudge, null, "no nudge stamp from a dry sweep");
    assert.equal(st.driven[key]?.orphan, null, "no orphan stamp from a dry sweep");
    assert.equal(escRows(h).length, 0, "no driven-stall escalation row from a dry sweep");
  } finally {
    restoreEnv(saved);
  }
});

test("driven sweep: a dry-run tick nudges once per wake, not every tick", async () => {
  // Finding 1: under ORCH_DAEMON_DRY_RUN=1 the nudge branch is not durable-gated, so without the
  // in-process once-only set every tick past ORCH_DRIVEN_NUDGE_MIN re-sends the nudge mail. A
  // rehearsal nudges once per wake and persists nothing.
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  mkStream(h, "m6a", { held_by: "oc", held_session: HOLDER, held_at: at(T0 - 60_000) });
  const mailbox = mkMailbox(h);
  await wakeAt(h, T0, mailbox); // live wake: driven timer on disk
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_DAEMON_DRY_RUN: "1" });
  try {
    // First dry tick past the nudge bound: one dry-run nudge.
    await inHome(h, T0 + 16 * 60_000, () => {
      return driveOnce({ lastPoll: null, printed: new Set() }, {});
    });
    const after = mailTo(mailbox, HOLDER);
    assert.equal(after.length, 2, "wake + exactly one dry-run nudge");
    // Second dry tick past the nudge bound: still one nudge (in-process once-only, nothing persisted).
    await inHome(h, T0 + 25 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(mailTo(mailbox, HOLDER).length, 2, "no second dry-run nudge on the next tick");
    const st = ddState(h);
    const key = Object.keys(st.driven).find((k) => k.endsWith("run:t1/worker-r1:done"));
    assert.ok(st.driven[key], "driven timer entry untouched by dry run");
    assert.equal(st.driven[key]?.nudge, null, "no nudge stamp persisted by a dry sweep");
    assert.equal(escRows(h).length, 0, "no driven-stall row from a dry sweep");
  } finally {
    restoreEnv(saved);
  }
});

test("driven sweep: at most one driven-stall row per wake across ticks", async () => {
  // Finding 2: once orphan is stamped for the driven id, a later tick must not append a second
  // driven-stall row (the holder never acts, so the stall stays open).
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  mkStream(h, "m6a", { held_by: "oc", held_session: HOLDER, held_at: at(T0 - 60_000) });
  // No opencode.db session row → holder is not live → the orphan page path fires.
  const mailbox = mkMailbox(h);
  await wakeAt(h, T0, mailbox);
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    await inHome(h, T0 + 35 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {})); // first orphan tick
    assert.equal(escRows(h).length, 1, "one driven-stall escalation row on the first orphan tick");
    assert.match(escRows(h)[0].reason, /^driven-stall t1\/worker-r1 idle 35m — \/frood-next m6a$/);
    const st1 = ddState(h);
    const key = Object.keys(st1.driven).find((k) => k.endsWith("run:t1/worker-r1:done"));
    assert.ok(st1.driven[key]?.orphan, "driven orphan stamped on the page tick");
    assert.equal(mailTo(mailbox, HOLDER).length, 2, "wake + nudge only, no holder re-mail for the orphan page");
    await inHome(h, T0 + 50 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {})); // second orphan tick
    assert.equal(escRows(h).length, 1, "no second driven-stall row on the next tick");
    const st2 = ddState(h);
    const key2 = Object.keys(st2.driven).find((k) => k.endsWith("run:t1/worker-r1:done"));
    assert.ok(st2.driven[key2]?.orphan, "driven orphan stamp persists");
  } finally {
    restoreEnv(saved);
  }
});

test("driven sweep: a driven-stall row is recorded once even when pageOrphanOrParent returns false", async () => {
  // Finding 2, paged=false path: the stream is already orphan-paged via the regular orphan path
  // (orphan:<stream>:<held_at> in state.orphaned), so pageOrphanOrParent returns false. sweepDriven
  // must still append exactly one driven-stall row and stamp the driven orphan, then never repeat.
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  const heldAt = at(T0 - 60_000);
  mkStream(h, "m6a", { held_by: "oc", held_session: HOLDER, held_at: heldAt });
  // Pre-seed the orphan ledger so pageOrphanOrParent reports this stream already paged.
  const stFile = path.join(h, ".config", "orchestrator", "desk-daemon", "state.json");
  fs.mkdirSync(path.dirname(stFile), { recursive: true });
  fs.writeFileSync(stFile, JSON.stringify({ retries: {}, paged: [], pagedIds: [], errors: {}, orphaned: [`orphan:m6a:${heldAt}`], driven: {} }));
  const mailbox = mkMailbox(h);
  await wakeAt(h, T0, mailbox);
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    await inHome(h, T0 + 35 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(escRows(h).length, 1, "one driven-stall row even though pageOrphanOrParent returned false");
    assert.match(escRows(h)[0].reason, /^driven-stall t1\/worker-r1 idle 35m — \/frood-next m6a$/);
    const st1 = ddState(h);
    const key = Object.keys(st1.driven).find((k) => k.endsWith("run:t1/worker-r1:done"));
    assert.ok(st1.driven[key]?.orphan, "driven orphan stamped when pageOrphanOrParent returned false");
    await inHome(h, T0 + 50 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(escRows(h).length, 1, "no second driven-stall row on the next tick");
  } finally {
    restoreEnv(saved);
  }
});

// ---------------------------------------------------------------- nudge at 10m, orphan page at 30m (fake clock)

async function wakeAt(h, T0, mailbox, holder = HOLDER) {
  const t = mkTicket(h, "t1", { driver: "session" });
  const out = path.join(h, "reports", "t1", "worker-r1.md");
  fs.writeFileSync(out, "did the thing\nRESULT: DONE\n");
  inHome(h, T0, () => {
    appendEvent("m6a", evQ("t1/worker-r1", out, path.join(h, "reports", "t1", "ticket.json"), T0));
    appendEvent("m6a", evDone("t1/worker-r1", out, T0));
  });
  const r = await inHome(h, T0, () => handleEvent("m6a", "run:t1/worker-r1:done", undefined));
  assert.equal(r.outcome, "session-driven", JSON.stringify(r));
  assert.equal(mailTo(mailbox, holder).length, 1, "the wake mail went out at T0");
  return t;
}

test("driven timers: the holder is re-mailed once at 10m and the owner paged at 30m", async () => {
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  mkStream(h, "m6a", { held_by: "oc", held_session: HOLDER, held_at: at(T0 - 60_000) });
  const mailbox = mkMailbox(h);
  await wakeAt(h, T0, mailbox);
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" }); // orphan page logs instead of spawning
  try {
    // +16m: past ORCH_DRIVEN_NUDGE_MIN (default 10), before the orphan bound.
    await inHome(h, T0 + 16 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    const nudged = mailTo(mailbox, HOLDER);
    assert.equal(nudged.length, 2, "exactly one nudge mail");
    // The nudge carries a distinct subject (the first wake keeps "desk: … finished — your move").
    assert.equal(nudged[1].subject, "desk: still waiting — t1/worker-r1 finished (10m)");
    assert.match(nudged[1].body, /still waiting: t1\/worker-r1 on m6a is still open \(16m since the run finished\)\./);
    assert.ok(nudged[1].body.includes("ACTION critic "), "the nudge repeats the ACTION line");
    // +35m: past ORCH_DRIVEN_ORPHAN_MIN (default 30). The holder session is not live
    // (no session store in the scratch home), so the owner path pages once.
    await inHome(h, T0 + 35 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(mailTo(mailbox, HOLDER).length, 2, "the orphan page does not re-mail the holder");
    const rows = escRows(h);
    assert.equal(rows.length, 1, "one driven-stall escalation row");
    assert.match(rows[0].reason, /^driven-stall t1\/worker-r1 idle 35m — \/frood-next m6a$/);
    const st = ddState(h);
    assert.ok(st.orphaned.some((id) => id.startsWith("orphan:m6a:")), `owner paged once per claim: ${JSON.stringify(st.orphaned)}`);
    const timerKey = Object.keys(st.driven).find((k) => k.endsWith("run:t1/worker-r1:done"));
    assert.ok(st.driven[timerKey]?.orphan, "the orphan attempt is recorded");
    // One more tick: neither the nudge nor the page repeats.
    await inHome(h, T0 + 50 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(mailTo(mailbox, HOLDER).length, 2, "no second nudge");
    assert.equal(escRows(h).length, 1, "no second orphan page");
  } finally {
    restoreEnv(saved);
  }
});

test("driven timers: nothing pages once the session resolves the decision", async () => {
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  mkStream(h, "m6a", { held_by: "oc", held_session: HOLDER, held_at: at(T0 - 60_000) });
  const mailbox = mkMailbox(h);
  await wakeAt(h, T0, mailbox);
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    inHome(h, T0 + 5 * 60_000, () => {
      appendAck("m6a", "run:t1/worker-r1:done", "RESOLVED ran the critic, findings linked", { resolved: true, ticket: "t1" });
    });
    await inHome(h, T0 + 16 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    await inHome(h, T0 + 35 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(mailTo(mailbox, HOLDER).length, 1, "no nudge after the resolve");
    assert.equal(escRows(h).length, 0, "no orphan page after the resolve");
    assert.deepEqual(ddState(h).driven ?? {}, {}, "the timer entry is dropped");
  } finally {
    restoreEnv(saved);
  }
});

test("driven timers: nothing pages once a new run is queued", async () => {
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  mkStream(h, "m6a", { held_by: "oc", held_session: HOLDER, held_at: at(T0 - 60_000) });
  const mailbox = mkMailbox(h);
  await wakeAt(h, T0, mailbox);
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    // The session acted: a fresh worker run is queued after the wake.
    inHome(h, T0 + 5 * 60_000, () => {
      appendEvent("m6a", evQ("t1/worker-r2", path.join(h, "reports", "t1", "worker-r2.md"), path.join(h, "reports", "t1", "ticket.json"), T0 + 5 * 60_000));
    });
    await inHome(h, T0 + 16 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    await inHome(h, T0 + 35 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(mailTo(mailbox, HOLDER).length, 1, "no nudge after the new run");
    assert.equal(escRows(h).length, 0, "no orphan page after the new run");
    assert.deepEqual(ddState(h).driven ?? {}, {}, "the timer entry is dropped");
  } finally {
    restoreEnv(saved);
  }
});

test("driven timers: nudge and orphan on the same tick stamp both, no re-nudge later", async () => {
  // Regression for sweepDriven re-reading state after pageOrphanOrParent: when a tick crosses
  // both the nudge and the orphan bound at once, entry.nudge must survive the orphan page and
  // only one driven-stall row may be appended.
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  mkStream(h, "m6a", { held_by: "oc", held_session: HOLDER, held_at: at(T0 - 60_000) });
  const mailbox = mkMailbox(h);
  await wakeAt(h, T0, mailbox); // driven timer anchored at T0, nudge/ornphan unstamped
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    // Jump past both bounds: nudge (10m) and orphan (30m) fire on this one tick.
    await inHome(h, T0 + 35 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    const mails = mailTo(mailbox, HOLDER);
    assert.equal(mails.length, 2, "wake + exactly one nudge, never two still-waiting mails");
    assert.equal(mails[1].subject, "desk: still waiting — t1/worker-r1 finished (10m)");
    assert.match(mails[1].body, /still waiting: t1\/worker-r1 on m6a is still open \(35m since the run finished\)\./);
    const rows = escRows(h);
    assert.equal(rows.length, 1, "one driven-stall escalation row");
    assert.match(rows[0].reason, /^driven-stall t1\/worker-r1 idle 35m — \/frood-next m6a$/);
    const st = ddState(h);
    const key = Object.keys(st.driven).find((k) => k.endsWith("run:t1/worker-r1:done"));
    assert.ok(st.driven[key]?.nudge, "the nudge stamp survives the orphan page");
    assert.ok(st.driven[key]?.orphan, "the orphan stamp is recorded on the page tick");
    // One more tick: neither the nudge nor the page repeats.
    await inHome(h, T0 + 50 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(mailTo(mailbox, HOLDER).length, 2, "no re-nudge on the next tick");
    assert.equal(escRows(h).length, 1, "no second driven-stall row");
    const st2 = ddState(h);
    const key2 = Object.keys(st2.driven).find((k) => k.endsWith("run:t1/worker-r1:done"));
    assert.ok(st2.driven[key2]?.nudge && st2.driven[key2]?.orphan, "both stamps survive a later tick");
  } finally {
    restoreEnv(saved);
  }
});

test("driven timers: a live holder who has not touched the stream gets the owner paged at 30m", async () => {
  // streamTouchedSince branch: holder.alive but nothing written to the stream since the wake → page.
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  mkStream(h, "m6a", { held_by: "oc", held_session: HOLDER, held_at: at(T0 - 60_000) });
  mkOCDb(h, HOLDER, T0 - 60_000); // the holder session is live
  const mailbox = mkMailbox(h);
  await wakeAt(h, T0, mailbox);
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    await inHome(h, T0 + 16 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {})); // nudge
    assert.equal(mailTo(mailbox, HOLDER).length, 2, "one nudge at 16m");
    await inHome(h, T0 + 35 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {})); // orphan tick
    assert.equal(mailTo(mailbox, HOLDER).length, 2, "the live holder is not re-mailed; the owner is paged instead");
    const rows = escRows(h);
    assert.equal(rows.length, 1, "one driven-stall escalation row (live holder, untouched stream)");
    assert.match(rows[0].reason, /^driven-stall t1\/worker-r1 idle 35m — \/frood-next m6a$/);
    const st = ddState(h);
    const key = Object.keys(st.driven).find((k) => k.endsWith("run:t1/worker-r1:done"));
    assert.ok(st.driven[key]?.nudge, "nudge stamped");
    assert.ok(st.driven[key]?.orphan, "orphan stamped for the untouched live holder");
  } finally {
    restoreEnv(saved);
  }
});

test("driven timers: a live holder who touched the stream after the wake is not paged", async () => {
  // streamTouchedSince branch: holder.alive and the stream was touched since the wake → no page.
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  mkStream(h, "m6a", { held_by: "oc", held_session: HOLDER, held_at: at(T0 - 60_000) });
  mkOCDb(h, HOLDER, T0 - 60_000); // the holder session is live
  const mailbox = mkMailbox(h);
  await wakeAt(h, T0, mailbox);
  // The session acted: a stream write after the wake (no new run queued).
  const streamFile = path.join(sdir(h), "m6a.json");
  inHome(h, T0 + 5 * 60_000, () => {
    const s = JSON.parse(fs.readFileSync(streamFile, "utf8"));
    s.written_at = at(T0 + 5 * 60_000);
    fs.writeFileSync(streamFile, JSON.stringify(s));
  });
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    await inHome(h, T0 + 16 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {})); // nudge
    assert.equal(mailTo(mailbox, HOLDER).length, 2, "one nudge at 16m");
    await inHome(h, T0 + 35 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {})); // orphan tick
    assert.equal(mailTo(mailbox, HOLDER).length, 2, "no page mail: the holder is live and on it");
    assert.equal(escRows(h).length, 0, "no driven-stall escalation row (stream touched)");
    const st = ddState(h);
    const key = Object.keys(st.driven).find((k) => k.endsWith("run:t1/worker-r1:done"));
    assert.ok(st.driven[key], "the driven timer entry still exists");
    assert.equal(st.driven[key]?.orphan, null, "no orphan stamp for a touched stream");
  } finally {
    restoreEnv(saved);
  }
});

// ---------------------------------------------------------------- dispatch status: waiting-session

function mkBoardRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "orch-driven-board-"));
  CLEAN.push(repo);
  assert.equal(spawnSync("git", ["-C", repo, "init", "-q", "-b", "main"]).status, 0);
  fs.mkdirSync(path.join(repo, ".opencode", "board", "tickets"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".opencode", "board", "adapter.json"), JSON.stringify({ base: "main", gates: [["true"]] }));
  return repo;
}
function boardTicket(repo, id, stage = "working") {
  fs.writeFileSync(
    path.join(repo, ".opencode", "board", "tickets", `${id}.json`),
    JSON.stringify({ schema: 1, id, stage, mandate_path: path.join(repo, `${id}.mandate.md`), scope: [], blast_radius: [], assignment: null }),
  );
}
// A stalled stream: last run done, newest unresolved ack is a session-driven ACTION.
function seedStall(oh, stream, slug, driven, doneAgoMs) {
  fs.mkdirSync(path.join(oh, ".config", "orchestrator", "streams"), { recursive: true });
  fs.writeFileSync(
    path.join(oh, ".config", "orchestrator", "streams", `${stream}.json`),
    JSON.stringify({ name: stream, repo: "", plan: "", status: "active", held_by: "oc", held_session: HOLDER, held_at: new Date().toISOString(), next: "", done: "", waiting: "", written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null }),
  );
  const runDir = path.join(oh, "reports", slug);
  fs.mkdirSync(runDir, { recursive: true });
  const tp = path.join(runDir, "ticket.json");
  fs.writeFileSync(tp, JSON.stringify({ ticket: slug, worktree: path.join(oh, "wt", slug), branch: `feat/${slug}`, base: "HEAD", mandate: path.join(runDir, "mandate.md"), report: path.join(runDir, "report.md"), ...(driven ? { driver: "session" } : {}) }));
  const out = path.join(runDir, "worker-r1.md");
  fs.writeFileSync(out, "did the thing\nRESULT: DONE\n");
  const doneAt = new Date(Date.now() - doneAgoMs).toISOString();
  const saved = process.env.ORCH_HOME;
  process.env.ORCH_HOME = oh;
  try {
    appendEvent(stream, { key: `run:${slug}/worker-r1:queued`, kind: "queued", run: `${slug}/worker-r1`, out, agent: "worker", ticket: tp, pid: 1, pid_start: null, at: doneAt });
    appendEvent(stream, { key: `run:${slug}/worker-r1:done`, kind: "run-done", run: `${slug}/worker-r1`, out, agent: "worker", exit: 0, outcome: "done", session: "ses_W1", at: doneAt });
    appendAck(stream, `run:${slug}/worker-r1:done`, `ACTION critic ${tp} ${out} ${path.join(runDir, "findings-r1.md")} 1`, { ticket: slug });
  } finally {
    if (saved === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = saved;
  }
}

test("dispatch status: a done run with an unresolved session-driven action shows waiting-session", () => {
  const repo = mkBoardRepo();
  boardTicket(repo, "t1");
  boardTicket(repo, "t2");
  const oh = home();
  const lockRoot = fs.mkdtempSync(path.join(os.tmpdir(), "orch-driven-lock-"));
  CLEAN.push(lockRoot);
  seedStall(oh, "t1", "t1", true, 35 * 60_000); // driven stall, finished 35m ago
  seedStall(oh, "t2", "t2", false, 35 * 60_000); // same shape, desk-driven: no stall
  const env = { ...process.env, ORCH_HOME: oh, SUITE_LOCK_ROOT: lockRoot };
  const text = spawnSync(process.execPath, [DISPATCH_BIN, "status", "--repo", repo], { encoding: "utf8", env, timeout: 60000 });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /waiting-session 35m/, `the stall is visible at a glance:\n${text.stdout}`);
  const json = spawnSync(process.execPath, [DISPATCH_BIN, "status", "--repo", repo, "--json"], { encoding: "utf8", env, timeout: 60000 });
  assert.equal(json.status, 0, json.stderr);
  const d = JSON.parse(json.stdout);
  const byId = Object.fromEntries(d.tickets.map((t) => [t.id, t]));
  assert.equal(byId.t1.run, null, "no live run on the stalled ticket");
  assert.equal(byId.t1.waiting_session.run, "t1/worker-r1");
  assert.equal(byId.t1.waiting_session.key, "run:t1/worker-r1:done");
  assert.ok(byId.t1.waiting_session.age_s > 30 * 60, "stall age since the run finished");
  assert.ok(!("waiting_session" in byId.t2), "a desk-driven decision is not a stall");
});

// ---------------------------------------------------------------- peer-mail-wake: a desk: subject wakes (dry-run fixture)

function pmMailbox(file, rows) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE messages (
      id TEXT PRIMARY KEY, ts INTEGER, from_session TEXT, from_title TEXT, from_branch TEXT,
      to_session TEXT, subject TEXT, status TEXT, expires_at INTEGER);`);
    const ins = db.prepare("INSERT INTO messages (id, ts, from_session, from_title, from_branch, to_session, subject, status, expires_at) VALUES (?,?,?,?,?,?,?,?,?)");
    const now = Date.now();
    for (const r of rows) ins.run(r.id, r.ts ?? now, "desk-daemon", "desk", "main", r.to, r.subject, "unread", now + 7 * 24 * 60 * 60 * 1000);
  } finally {
    db.close();
  }
}
const waitWithTimeout = (promise, ms, msg) => {
  let timer;
  const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(msg || "timeout")), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};
function startHook(over, stdin) {
  // The suite may itself run under `claude -p` (CLAUDE_CODE_SESSION_ATTENDED=0). The hook this
  // test exercises exits at once in that case, so delete the variable unless a test sets it —
  // mirroring envFor in peer-mail-wake.test.mjs.
  const env = {
    ...process.env,
    ...(over.orchHome ? { ORCH_HOME: over.orchHome } : {}),
    ...(over.mailbox ? { PEER_MAIL_DB: over.mailbox } : {}),
    PEER_WAKE_POLL_MS: String(over.pollMs ?? 50),
    PEER_WAKE_MAX_MIN: String(over.maxMin ?? 1),
  };
  delete env.CLAUDE_CODE_SESSION_ATTENDED;
  if (over.attended !== undefined) env.CLAUDE_CODE_SESSION_ATTENDED = String(over.attended);
  const ps = spawn(process.execPath, [HOOK], { env });
  if (stdin !== undefined) ps.stdin.write(stdin);
  ps.stdin.end();
  let stderr = "", stdout = "";
  ps.stderr.on("data", (d) => (stderr += d));
  ps.stdout.on("data", (d) => (stdout += d));
  const wait = new Promise((resolve) => ps.on("close", (code, signal) => resolve({ code, signal, stderr, stdout })));
  return { ps, kill: () => { try { ps.kill("SIGTERM"); } catch {} }, wait };
}

test("peer-mail-wake: a desk: finished — your move mail wakes the session (dry-run fixture)", async () => {
  const d = home();
  const mbox = path.join(d, "m.db");
  const SESSION = "ses_wake0000000000000000001";
  pmMailbox(mbox, [{ id: "msg_w1", to: SESSION, subject: "desk: t1/worker-r1 finished — your move" }]);
  const { ps, wait } = startHook({ orchHome: d, mailbox: mbox }, JSON.stringify({ session_id: SESSION }));
  const r = await waitWithTimeout(wait, 5000, "wake hook did not exit 2").catch((e) => {
    try { ps.kill("SIGTERM"); } catch {}
    throw e;
  });
  assert.equal(r.code, 2, `expected exit 2, got ${r.code} (${r.signal})`);
  assert.match(r.stderr, /msg_w1/, "the wake names the message id");
  assert.match(r.stderr, /finished — your move/, "the wake shows the desk subject");
  assert.match(r.stderr, /peer_read/, "the wake points at peer_read");
});

test("peer-mail-wake: a notice: subject stays quiet (control)", async () => {
  const d = home();
  const mbox = path.join(d, "m.db");
  const SESSION = "ses_wake0000000000000000002";
  pmMailbox(mbox, [{ id: "msg_n1", to: SESSION, subject: "notice: desk: t1/worker-r1 finished" }]);
  const { kill, wait } = startHook({ orchHome: d, mailbox: mbox }, JSON.stringify({ session_id: SESSION }));
  let woke = false;
  try {
    await waitWithTimeout(wait, 700, "stayed-alive probe");
    woke = true;
  } catch { /* stayed alive: good */ }
  assert.equal(woke, false, "a notice subject must not wake");
  kill();
  const res = await waitWithTimeout(wait, 3000, "hook did not exit after kill");
  assert.equal(res.code, 0, `killed hook exited ${res.code} (${res.signal})`);
});

test("peer-mail-wake: a desk: still waiting nudge mail wakes the session (non-notice subject)", async () => {
  // Item 3: the nudge subject is `desk: still waiting …`, so peer-mail-wake.js relays it (exit 2)
  // just like the first wake — only `notice:` subjects stay quiet.
  const d = home();
  const mbox = path.join(d, "m.db");
  const SESSION = "ses_wake0000000000000000003";
  pmMailbox(mbox, [{ id: "msg_n2", to: SESSION, subject: "desk: still waiting — t1/worker-r1 finished (10m)" }]);
  const { ps, wait } = startHook({ orchHome: d, mailbox: mbox }, JSON.stringify({ session_id: SESSION }));
  const r = await waitWithTimeout(wait, 5000, "wake hook did not exit 2").catch((e) => {
    try { ps.kill("SIGTERM"); } catch {}
    throw e;
  });
  assert.equal(r.code, 2, `expected exit 2, got ${r.code} (${r.signal})`);
  assert.match(r.stderr, /msg_n2/, "the wake names the message id");
  assert.match(r.stderr, /still waiting/, "the wake shows the nudge subject");
  assert.match(r.stderr, /peer_read/, "the wake points at peer_read");
});

// ---------------------------------------------------------------- resolve: session-driven ACTION keys

test("cmdResolve: a session-driven ACTION critic key resolves, clears its driven timer, and the next tick is silent", async () => {
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  mkStream(h, "m6a", { held_by: "oc", held_session: HOLDER, held_at: at(T0 - 60_000) });
  const mailbox = mkMailbox(h);
  await wakeAt(h, T0, mailbox); // wake mail + driven timer entry exist
  const key = "run:t1/worker-r1:done";
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    const code = inHome(h, T0, () => cmdResolve({ args: ["m6a", key], note: "ran the critic, findings linked" }));
    assert.equal(code, 0, "resolve a driven ACTION key exits 0");
    const acks = inHome(h, T0, () => readAckLines("m6a"));
    assert.ok(acks.some((l) => l.key === key && l.resolved && String(l.action ?? "").startsWith("RESOLVED")), "a resolved RESOLVED ack was written");
    assert.deepEqual(ddState(h).driven ?? {}, {}, "the driven timer entry is cleared");
    // The next daemon tick (16m past the wake, past the nudge bound) sends no nudge and no page.
    await inHome(h, T0 + 16 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(mailTo(mailbox, HOLDER).length, 1, "no nudge mail after the resolve");
    assert.equal(escRows(h).length, 0, "no driven-stall escalation row after the resolve");
    assert.deepEqual(ddState(h).driven ?? {}, {}, "the timer stays cleared on the next tick");
  } finally {
    restoreEnv(saved);
  }
});

test("cmdResolve restart: a fresh sweep over the same state.json does not replay a resolved driven key", async () => {
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  mkStream(h, "m6a", { held_by: "oc", held_session: HOLDER, held_at: at(T0 - 60_000) });
  const mailbox = mkMailbox(h);
  await wakeAt(h, T0, mailbox); // wake mail + driven timer entry exist
  const key = "run:t1/worker-r1:done";
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    const code = inHome(h, T0, () => cmdResolve({ args: ["m6a", key], note: "handled" }));
    assert.equal(code, 0, "resolve a driven ACTION key exits 0");
    assert.deepEqual(ddState(h).driven ?? {}, {}, "resolve cleared the driven timer");
    // Simulate a daemon restart: a brand-new sweep (fresh read of state.json) well past the
    // orphan bound must not re-wake, nudge or page the resolved key.
    await inHome(h, T0 + 50 * 60_000, () => driveOnce({ lastPoll: null, printed: new Set() }, {}));
    assert.equal(mailTo(mailbox, HOLDER).length, 1, "no re-wake or nudge after a restart");
    assert.equal(escRows(h).length, 0, "no driven-stall page after a restart");
    assert.deepEqual(ddState(h).driven ?? {}, {}, "no driven timer resurrected");
  } finally {
    restoreEnv(saved);
  }
});

test("cmdResolve: a key with nothing at all still exits 2 `no escalation`", () => {
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  mkStream(h, "m6a", { held_by: "oc", held_session: HOLDER, held_at: at(T0 - 60_000) });
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
  try {
    const code = inHome(h, T0, () => cmdResolve({ args: ["m6a", "run:nothing:done"], note: "whatever" }));
    assert.equal(code, 2, "an unknown key is refused");
  } finally {
    restoreEnv(saved);
  }
});
