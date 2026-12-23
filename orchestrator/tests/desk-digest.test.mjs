// Pass bars 1-7 for the so-digest ticket (notice, digest, now classification; digest queue/flush;
// notice out of the prompt listing). Each test uses a scratch ORCH_HOME and a temp mailbox only.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
const require = createRequire(import.meta.url);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "desk.mjs");
const {
  mailClass,
  dpage,
  flushDigestQueue,
  notifyHeldSession,
  setDigestEnabled,
  wakeHolder,
} = await import("../bin/desk.mjs");

const CLEAN = [];
after(() => {
  setDigestEnabled(false); // never leak the daemon flag into another test file (one shared process)
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});

function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-digest-"));
  CLEAN.push(h);
  return h;
}
const sdir = (h) => path.join(h, ".config", "orchestrator", "streams");
function mkStream(h, name = "m6a", held_by = "cc", held_session = "ses_holder", held_parent = null) {
  fs.mkdirSync(sdir(h), { recursive: true });
  fs.writeFileSync(
    path.join(sdir(h), `${name}.json`),
    JSON.stringify({
      name, repo: "", plan: "", status: "active", held_by, held_session,
      held_at: new Date().toISOString(), held_parent, next: "", done: "", waiting: "",
      written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null,
    }),
  );
}
const mailboxPath = (h) => path.join(h, ".local", "share", "opencode-peer-mail", "mailbox.db");
function mkMailbox(h) {
  const file = mailboxPath(h);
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
const allMail = (file) => {
  if (!fs.existsSync(file)) return [];
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT to_session, subject, body FROM messages ORDER BY ts, rowid").all();
  } finally {
    db.close();
  }
};
// Run fn with ORCH_HOME (= h) and ORCH_NOW_MS (= now) set; restore afterwards.
function inHome(h, now, fn) {
  const saved = { ORCH_HOME: process.env.ORCH_HOME, ORCH_NOW_MS: process.env.ORCH_NOW_MS, ORCH_DIGEST_MIN: process.env.ORCH_DIGEST_MIN };
  process.env.ORCH_HOME = h;
  if (now !== undefined) process.env.ORCH_NOW_MS = String(now);
  if (process.env.ORCH_DIGEST_MIN === undefined) process.env.ORCH_DIGEST_MIN = "15";
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  if (path.resolve(require("../bin/handoff.mjs").orchRoot()) === path.resolve(os.homedir())) {
    restore();
    throw new Error("orchRoot resolved to the real home — refusing");
  }
  let out;
  try {
    out = fn();
  } catch (e) {
    restore();
    throw e;
  }
  if (out && typeof out.then === "function") {
    return (async () => {
      try { return await out; } finally { restore(); }
    })();
  }
  restore();
  return out;
}
const queueFile = (h) => path.join(h, ".config", "orchestrator", "desk-daemon", "digest-queue.jsonl");
const readQueue = (h) => {
  const f = queueFile(h);
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
};
// Restore process.env to `saved`, also deleting keys a test added (spread keeps only set keys).
const restoreEnv = (saved) => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
};

// ---------------------------------------------------------------- mailClass

test("mailClass: digest allow-list (EGM B)", () => {
  const digest = [
    "hold-stalled t1 behind t2 (no event for 6 h)", "ESCALATE queued 8 h, still held",
    "ESCALATE worker-timeout /x/out.md", "ESCALATE worker-error /x/out.md",
    "ESCALATE worker-unknown /x/out.md", "ESCALATE worker-timeout /x/out.md",
    "ESCALATE run-dead /x/out.md", "ESCALATE board-round /x/out.md",
    "ESCALATE critic-invalid /x/out.md", "ESCALATE critic-spawn-failed /x/out.md",
    "ESCALATE critic-failed /x/out.md", "ESCALATE critic-slot-taken /x/out.md",
    "ESCALATE critic-prompt-failed /x/out.md", "ESCALATE findings-hashed /x/out.md",
    "ESCALATE verdict-failed /x/out.md", "ESCALATE scope-findings-failed /x/out.md",
    "ESCALATE resume-unparseable /x/out.md", "ESCALATE resume-spawn-failed /x/out.md",
    "ESCALATE step-failed /x/out.md", "ESCALATE no-ticket /x/out.md",
    "ESCALATE no-session /x/out.md", "ESCALATE review-unlinked /x/out.md",
    "ESCALATE unknown-event /x/out.md", "ESCALATE agent-cc-critic /x/out.md",
    "worker-timeout /x/out.md", "critic-failed /x/out.md", "run-dead /x/out.md",
  ];
  for (const r of digest) assert.equal(mailClass(r), "digest", r);
  const now = [
    "queued-extra t1", "hold-stalled-extra t1",
    "ESCALATE question /x/out.md", "ESCALATE senior /x/findings.md",
    "ESCALATE owner-signoff /x/findings.md", "ESCALATE rounds-exhausted /x/out.md",
    "ESCALATE worktree-escape /x/out.md", "ESCALATE unreviewed-merge t9",
    "ESCALATE scope-check-failed /x/out.md", "ESCALATE merge /x/t.json abc",
    "ESCALATE merge-guarded ops/** /x/out.md", "ESCALATE merge-train t9 /x",
    "ESCALATE merge-check FAIL /x", "ESCALATE merge-failed /x",
    "ESCALATE push-failed cannot push", "ESCALATE push-skipped-branch feat/x",
    "ESCALATE shipped-failed board refused", "ESCALATE step2 merge-failed detail",
    "ESCALATE step2 install-failed detail", "ESCALATE step2 install-check-failed detail",
    "ESCALATE step2 wt-finish-failed detail", "totally-unknown-reason /x",
    "merge /x/t.json abc", "senior /x/findings.md",
  ];
  for (const r of now) assert.equal(mailClass(r), "now", r);
});

for (const reason of ["hold-stalled t1 behind b1 (no event for 6 h)", "queued 8 h, still held after 7 tries: HELD t1 egm is pending"]) {
  test(`orphan digest delivers ${reason.split(" ")[0]} to the desk watcher exactly once`, () => {
    const h = home();
    mkStream(h, "unheld", null, null);
    mkMailbox(h);
    const lock = path.join(h, ".config", "orchestrator", "desk-watch.lock");
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, "owner"), JSON.stringify({
      pid: process.pid, session: "ses_watcher", by: "oc", at: new Date().toISOString(),
    }));
    const saved = { ...process.env };
    try {
      delete process.env.ORCH_NO_NOTIFY;
      delete process.env.ORCH_TEST_ALLOW_NOTIFY;
      process.env.ORCH_DESKTOP_NOTIFY = "1"; // the desk-watcher fallback is opt-in
      process.env.ORCH_DIGEST_MIN = "15";
      setDigestEnabled(true);
      const now = Date.now();
      const key = reason.startsWith("queued") ? "queue-t1-100" : "queue-t1-100:hold-b1";
      inHome(h, now, () => {
        dpage("unheld", key, reason);
        assert.equal(readQueue(h).length, 1);
        flushDigestQueue();
        assert.equal(allMail(mailboxPath(h)).length, 0);
      });
      inHome(h, now + 15 * 60000, () => {
        flushDigestQueue();
        dpage("unheld", key, reason);
        flushDigestQueue(true);
      });
      const mail = mailTo(mailboxPath(h), "ses_watcher");
      assert.equal(mail.length, 1);
      assert.match(mail[0].subject, /^desk: digest/);
      assert.ok(mail[0].body.includes(`unheld/${key}: ${reason}`));
      assert.equal(readQueue(h).length, 0);
    } finally {
      setDigestEnabled(false);
      restoreEnv(saved);
    }
  });
}

// ---------------------------------------------------------------- EGM I: ORCH_DIGEST_MIN parsing

test("digest min: ORCH_DIGEST_MIN=0 flushes every tick (no age gate)", async () => {
  const h = home();
  mkStream(h);
  mkMailbox(h);
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ORCH_DIGEST_MIN: "0", ORCH_NO_NOTIFY: "1" });
    setDigestEnabled(true);
    await inHome(h, Date.now(), () => dpage("m6a", `run:m6a/worker-r1:done`, `ESCALATE worker-timeout /x/out.md`));
    assert.equal(readQueue(h).length, 1, "one item queued");
    await inHome(h, Date.now(), () => flushDigestQueue());
    const mail = mailTo(mailboxPath(h), "ses_holder");
    assert.equal(mail.length, 1, "flushed at once when ORCH_DIGEST_MIN=0");
    assert.match(mail[0].subject, /^desk: digest — 1 escalation\(s\) on m6a$/);
    assert.equal(readQueue(h).length, 0, "queue drained");
  } finally {
    setDigestEnabled(false);
    restoreEnv(saved);
  }
});

test("digest min: an invalid ORCH_DIGEST_MIN falls back to 15", async () => {
  const h = home();
  mkStream(h);
  mkMailbox(h);
  const base = Date.now();
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ORCH_DIGEST_MIN: "not-a-number", ORCH_NO_NOTIFY: "1" });
    setDigestEnabled(true);
    for (let i = 0; i < 6; i++) {
      await inHome(h, base + i * 60_000, () => dpage("m6a", `run:m6a/worker-r${i + 1}:done`, `ESCALATE worker-timeout /x/out${i}.md`));
    }
    assert.equal(readQueue(h).length, 6, "six items queued");
    // Same moment as the oldest item: age 0 < 15 → nothing flushed.
    await inHome(h, base, () => flushDigestQueue());
    assert.equal(mailTo(mailboxPath(h), "ses_holder").length, 0, "nothing flushed before 15 min with the fallback");
    assert.equal(readQueue(h).length, 6, "queue still holds all 6");
  } finally {
    setDigestEnabled(false);
    restoreEnv(saved);
  }
});

// ---------------------------------------------------------------- regression: a notice mail never drains the queue

test("notice mail does not drain the queued digest (EGM item 3, now-only)", async () => {
  const h = home();
  mkStream(h, "m6a", "cc", "ses_holder");
  mkMailbox(h);
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ORCH_DIGEST_MIN: "15", ORCH_NO_NOTIFY: "1" });
    setDigestEnabled(true);
    // Two digest-class escalations are queued, not mailed.
    await inHome(h, Date.now(), () => dpage("m6a", `run:m6a/worker-r1:done`, `ESCALATE worker-timeout /x/out.md`));
    await inHome(h, Date.now() + 60_000, () => dpage("m6a", `run:m6a/worker-r2:done`, `ESCALATE run-dead /x/out.md`));
    assert.equal(readQueue(h).length, 2, "two digest items queued");
    assert.equal(mailTo(mailboxPath(h), "ses_holder").length, 0, "nothing mailed yet");
    // A desk-finished merge on the same stream is a notice; it must NOT drain the queue.
    await inHome(h, undefined, () => wakeHolder("m6a", "verdict:m6a/worker-r1", `ESCALATE merge /x/t.json ${sha}`, { outcome: "merged", line: `merged ${sha}` }));
    const mail = mailTo(mailboxPath(h), "ses_holder");
    assert.equal(mail.length, 1, "exactly one notice mail");
    assert.match(mail[0].subject, /^notice: desk: /, "the merged completion is a notice");
    assert.equal(readQueue(h).length, 2, "the queue is untouched by a notice mail");
    assert.ok(readQueue(h).some((i) => i.reason.includes("worker-timeout")), "worker-timeout still queued");
    assert.ok(readQueue(h).some((i) => i.reason.includes("run-dead")), "run-dead still queued");
    assert.ok(!mail[0].body.includes("ESCALATE worker-timeout"), "no queued escalation leaked into the notice body");
    assert.ok(!mail[0].body.includes("/x/out.md"), "no queued out path leaked into the notice body");
    assert.ok(!/Also pending/.test(mail[0].body), "no 'Also pending' digest block leaked into the notice body");
  } finally {
    setDigestEnabled(false);
    restoreEnv(saved);
  }
});

// ---------------------------------------------------------------- pass bar 1: 6 digest items -> 1 mail after 15 min

test("digest: six escalations within 10 min give 0 mails, then exactly 1 mail listing all 6", async () => {
  const h = home();
  mkStream(h);
  mkMailbox(h);
  const base = Date.now();
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ORCH_DIGEST_MIN: "15", ORCH_NO_NOTIFY: "1" });
    setDigestEnabled(true); // daemon path: digest-class reasons queue (EGM F)
    for (let i = 0; i < 6; i++) {
      await inHome(h, base + i * 60_000, () => dpage("m6a", `run:m6a/worker-r${i + 1}:done`, `ESCALATE worker-timeout /x/out${i}.md`));
    }
    assert.equal(mailTo(mailboxPath(h), "ses_holder").length, 0, "no mail before the oldest is 15 min old");
    assert.equal(readQueue(h).length, 6, "six items queued");
    // Advance past 15 min for the oldest item (at base).
    await inHome(h, base + 16 * 60_000, () => flushDigestQueue());
    const mail = mailTo(mailboxPath(h), "ses_holder");
    assert.equal(mail.length, 1, "exactly one digest mail");
    assert.match(mail[0].subject, /^desk: digest — 6 escalation\(s\) on m6a$/);
    for (let i = 0; i < 6; i++) {
      assert.match(mail[0].body, new RegExp(`m6a/run:m6a/worker-r${i + 1}:done: ESCALATE worker-timeout /x/out${i}\\.md`));
      // `--by` is the stream's own held_by re-read at flush (EGM H).
      assert.match(mail[0].body, new RegExp(`node .*desk\\.mjs step m6a run:m6a/worker-r${i + 1}:done --by cc`));
      assert.match(mail[0].body, new RegExp(`node .*desk\\.mjs resolve m6a run:m6a/worker-r${i + 1}:done --note`));
    }
    assert.equal(readQueue(h).length, 0, "queue drained after the send");
  } finally {
    setDigestEnabled(false);
    restoreEnv(saved);
  }
});

// ---------------------------------------------------------------- pass bar 2: question flushes queued digest under Also pending

test("digest: a question mails at once with queued items under Also pending, then the queue is empty", async () => {
  const h = home();
  mkStream(h);
  mkMailbox(h);
  const base = Date.now();
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ORCH_DIGEST_MIN: "15", ORCH_NO_NOTIFY: "1" });
    setDigestEnabled(true); // daemon path: digest-class reasons queue (EGM F)
    for (let i = 0; i < 3; i++) {
      await inHome(h, base + i * 60_000, () => dpage("m6a", `run:m6a/worker-r${i + 1}:done`, `ESCALATE run-dead /x/out${i}.md`));
    }
    assert.equal(readQueue(h).length, 3, "three digest items queued");
    // A question is now-class: mails at once and flushes this recipient's queue under Also pending.
    await inHome(h, base + 5 * 60_000, () => dpage("m6a", `run:m6a/question-r1:done`, `ESCALATE question /x/question.md`));
    const mail = mailTo(mailboxPath(h), "ses_holder");
    assert.equal(mail.length, 1, "exactly one mail (question + pending, not two)");
    assert.match(mail[0].subject, /^desk: ESCALATE question /);
    assert.match(mail[0].body, /ESCALATE question \/x\/question\.md/);
    assert.match(mail[0].body, /Also pending:/);
    for (let i = 0; i < 3; i++) {
      assert.match(mail[0].body, new RegExp(`m6a/run:m6a/worker-r${i + 1}:done: ESCALATE run-dead /x/out${i}\\.md`));
    }
    assert.equal(readQueue(h).length, 0, "queue empty after the question flushed it");
  } finally {
    setDigestEnabled(false);
    restoreEnv(saved);
  }
});

// ---------------------------------------------------------------- r4 finding #1: a failed queue write must not claim `queued`

test("queue write failure: the mail goes at once and out.queued stays false", async () => {
  const h = home();
  mkStream(h);
  mkMailbox(h);
  // Make the queue path a directory: writeDigestQueue's tmp+rename then throws (rename onto a dir).
  fs.mkdirSync(queueFile(h), { recursive: true });
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
    setDigestEnabled(true); // daemon path: digest-class reasons queue (EGM F)
    const info = {};
    const mailed = await inHome(h, Date.now(), () =>
      notifyHeldSession("m6a", "run:m6a/worker-r1:done", "ESCALATE worker-timeout /x/out.md", "digest", info));
    assert.equal(mailed, true, "fail open: the escalation was mailed at once");
    assert.notEqual(info.queued, true, "queued is set only after the queue write lands (r4 finding #1)");
    const mail = mailTo(mailboxPath(h), "ses_holder");
    assert.equal(mail.length, 1, "one mail sent immediately");
    assert.match(mail[0].subject, /^desk: ESCALATE worker-timeout/);
  } finally {
    setDigestEnabled(false);
    restoreEnv(saved);
  }
});

// ---------------------------------------------------------------- pass bar 3: notice vs now for merge completions

test("wakeHolder: desk-finished merge is notice for a cc holder, `desk:` for an oc one; waiting-for-you keeps desk:", () => {
  const h = home();
  mkStream(h, "m6a", "cc", "ses_holder_cc"); // Claude Code holder: notice relay applies (EGM D)
  mkStream(h, "m6o", "oc", "ses_holder_oc"); // OpenCode holder: no notice relay, today's subject
  mkMailbox(h);
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ORCH_DAEMON_DRY_RUN: "1", ORCH_NO_NOTIFY: "1" });
    inHome(h, undefined, () => {
      // A merge the desk made itself (outcome merged): notice subject on the cc holder only.
      wakeHolder("m6a", "verdict:m6a/worker-r1", `ESCALATE merge /x/t.json ${sha}`, { outcome: "merged", line: `merged ${sha}` });
      wakeHolder("m6o", "verdict:m6o/worker-r1", `ESCALATE merge /x/t.json ${sha}`, { outcome: "merged", line: `merged ${sha}` });
      // A merge waiting for the holder (outcome merge): now, old subject.
      wakeHolder("m6a", "verdict:m6a/worker-r2", `ESCALATE merge /x/t.json ${sha}`, { outcome: "merge", line: `merge m6a/worker-r2` });
    });
    const cc = mailTo(mailboxPath(h), "ses_holder_cc");
    assert.equal(cc.length, 2);
    assert.match(cc[0].subject, /^notice: desk: /, "a cc holder's desk-finished merge is a notice (EGM C)");
    assert.match(cc[0].subject, /nothing left to do/);
    assert.match(cc[1].subject, /^desk: /, "waiting-for-you keeps today's subject");
    assert.match(cc[1].subject, /waiting for you/);
    const oc = mailTo(mailboxPath(h), "ses_holder_oc");
    assert.equal(oc.length, 1);
    assert.doesNotMatch(oc[0].subject, /^notice:/, "an oc holder never gets a notice subject (EGM D)");
    assert.match(oc[0].subject, /^desk: /);
    assert.match(oc[0].subject, /nothing left to do/);
  } finally {
    restoreEnv(saved);
  }
});

// ---------------------------------------------------------------- pass bar 4: nested stream copies

test("nested: digest parent copy is queued (never notice), question parent copy is desk: at once", async () => {
  const h = home();
  mkStream(h, "m6a", "cc", "ses_child", "ses_parent"); // child held by cc, parent is ses_parent
  mkStream(h, "parent", "cc", "ses_parent"); // parent stream exists so heldByOfSession resolves it
  mkMailbox(h);
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ORCH_DIGEST_MIN: "15", ORCH_NO_NOTIFY: "1" });
    setDigestEnabled(true); // daemon path: digest-class reasons queue (EGM F)
    // Digest-class nested: queue child + parent copy, never mail a notice.
    await inHome(h, undefined, () => dpage("m6a", `run:m6a/worker-r1:done`, `ESCALATE worker-timeout /x/out.md`));
    assert.equal(mailTo(mailboxPath(h), "ses_child").length, 0, "no immediate mail for digest");
    assert.equal(mailTo(mailboxPath(h), "ses_parent").length, 0, "no notice mail to the parent");
    const q = readQueue(h);
    assert.equal(q.length, 2, "child and parent items queued");
    assert.equal(q.find((i) => !i.parent).stream, "m6a");
    assert.equal(q.find((i) => i.parent).stream, "m6a");
    assert.ok(q.find((i) => i.parent), "parent copy is queued");
    // Question nested: parent mailed at once as desk: [nested m6a] (now, never notice).
    await inHome(h, undefined, () => notifyHeldSession("m6a", `run:m6a/question-r1:done`, `ESCALATE question /x/q.md`, "now"));
    const parentMail = mailTo(mailboxPath(h), "ses_parent");
    assert.equal(parentMail.length, 1, "the nested parent is mailed once");
    assert.match(parentMail[0].subject, /^desk: \[nested m6a\] /);
    assert.doesNotMatch(parentMail[0].subject, /notice:/);
    const childMail = mailTo(mailboxPath(h), "ses_child");
    assert.equal(childMail.length, 1);
    assert.match(childMail[0].subject, /^desk: ESCALATE question /);
  } finally {
    setDigestEnabled(false);
    restoreEnv(saved);
  }
});

// ---------------------------------------------------------------- pass bar 5: resolved key dropped before flush

test("digest: an item whose key is resolved before the flush is not mailed", async () => {
  const h = home();
  mkStream(h);
  mkMailbox(h);
  const base = Date.now();
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ORCH_DIGEST_MIN: "15", ORCH_NO_NOTIFY: "1" });
    setDigestEnabled(true); // daemon path: digest-class reasons queue (EGM F)
    await inHome(h, base, () => dpage("m6a", `run:m6a/worker-r1:done`, `ESCALATE worker-timeout /x/out.md`));
    await inHome(h, base, () => dpage("m6a", `run:m6a/worker-r2:done`, `ESCALATE run-dead /x/out.md`));
    assert.equal(readQueue(h).length, 2);
    // Resolve the first key before the flush.
    await inHome(h, base, () => {
      const { appendAck } = require("../bin/handoff.mjs");
      appendAck("m6a", `run:m6a/worker-r1:done`, `ESCALATE worker-timeout /x/out.md`, { resolved: true });
    });
    await inHome(h, base + 16 * 60_000, () => flushDigestQueue());
    const mail = mailTo(mailboxPath(h), "ses_holder");
    assert.equal(mail.length, 1, "exactly one mail");
    assert.match(mail[0].body, /worker-r2:done: ESCALATE run-dead/, "the resolved key is not in the digest");
    assert.doesNotMatch(mail[0].body, /worker-r1:done/, "the resolved key is dropped");
    assert.equal(readQueue(h).length, 0, "queue drained");
  } finally {
    setDigestEnabled(false);
    restoreEnv(saved);
  }
});

// ---------------------------------------------------------------- pass bar 7: replay of 2026-11-29 sequence

test("replay: the 2026-11-29 so-desk-1b sequence gives one mail per now item, one digest for the rest, no notice", async () => {
  const h = home();
  mkStream(h);
  mkMailbox(h);
  const base = Date.now();
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ORCH_DIGEST_MIN: "15", ORCH_NO_NOTIFY: "1" });
    setDigestEnabled(true); // daemon path: digest-class reasons queue (EGM F)
    // t+0: worker-timeout (digest) — recorded exactly as today, queued instead of mailed.
    await inHome(h, base, () => dpage("m6a", `run:m6a/worker-r1:done`, `ESCALATE worker-timeout /x/out.md`));
    assert.equal(mailTo(mailboxPath(h), "ses_holder").length, 0, "the digest item mails nothing yet");
    // t+15m: the daemon tick flushes it — the real sequence spread its four escalations over
    // ~40 minutes with the daemon ticking throughout, so the digest lands before the question.
    await inHome(h, base + 15 * 60_000, () => flushDigestQueue());
    assert.equal(readQueue(h).length, 0, "the tick drained the queue");
    // t+16m question, t+18m senior, t+20m merge: one `now` mail each, at once.
    await inHome(h, base + 16 * 60_000, () => dpage("m6a", `run:m6a/question-r1:done`, `ESCALATE question /x/q.md`));
    await inHome(h, base + 18 * 60_000, () => dpage("m6a", `run:m6a/verdict-r1`, `ESCALATE senior /x/findings.md`));
    await inHome(h, base + 20 * 60_000, () => dpage("m6a", `run:m6a/verdict-r2`, `ESCALATE merge /x/t.json 0123456789ab`));
    const mail = allMail(mailboxPath(h));
    const digests = mail.filter((m) => m.subject.startsWith("desk: digest"));
    assert.equal(digests.length, 1, "one digest for the rest");
    assert.match(digests[0].body, /worker-r1:done: ESCALATE worker-timeout/);
    const nowMails = mail.filter((m) => m.subject.startsWith("desk: ") && !m.subject.startsWith("desk: digest"));
    assert.equal(nowMails.length, 3, `one mail per now item: ${JSON.stringify(nowMails.map((m) => m.subject))}`);
    assert.ok(nowMails.some((m) => m.subject.includes("ESCALATE question")));
    assert.ok(nowMails.some((m) => m.subject.includes("ESCALATE senior")));
    assert.ok(nowMails.some((m) => m.subject.includes("ESCALATE merge")));
    // No notice subject anywhere: `notice:` is only ever a desk-finished completion (EGM C).
    assert.ok(!mail.some((m) => m.subject.startsWith("notice:")), "no notice wakes anyone here");
    assert.equal(readQueue(h).length, 0, "the queue stays drained");
  } finally {
    setDigestEnabled(false);
    restoreEnv(saved);
  }
});

// ---------------------------------------------------------------- EGM M: senior mails at once, on the daemon path

test("senior is now-class: on the daemon path it mails at once and queues nothing", async () => {
  const h = home();
  mkStream(h);
  mkMailbox(h);
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ORCH_DIGEST_MIN: "15", ORCH_NO_NOTIFY: "1" });
    setDigestEnabled(true);
    await inHome(h, Date.now(), () => dpage("m6a", `run:m6a/verdict-r1`, `ESCALATE senior /x/findings.md`));
    const mail = mailTo(mailboxPath(h), "ses_holder");
    assert.equal(mail.length, 1, "senior mails immediately");
    assert.match(mail[0].subject, /^desk: ESCALATE senior /);
    assert.equal(readQueue(h).length, 0, "nothing queued for a now-class reason");
  } finally {
    setDigestEnabled(false);
    restoreEnv(saved);
  }
});

// ---------------------------------------------------------------- EGM F: interactive (flag off) mails at once

test("interactive (flag off): a digest-class reason mails at once exactly as today", async () => {
  const h = home();
  mkStream(h);
  mkMailbox(h);
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ORCH_DIGEST_MIN: "15", ORCH_NO_NOTIFY: "1" });
    setDigestEnabled(false);
    await inHome(h, Date.now(), () => dpage("m6a", `run:m6a/worker-r1:done`, `ESCALATE worker-timeout /x/out.md`));
    const mail = mailTo(mailboxPath(h), "ses_holder");
    assert.equal(mail.length, 1, "the interactive path still mails at once");
    assert.match(mail[0].subject, /^desk: ESCALATE worker-timeout /);
    assert.equal(fs.existsSync(queueFile(h)), false, "no queue file is written when the flag is off");
  } finally {
    restoreEnv(saved);
  }
});

// ---------------------------------------------------------------- EGM M: a push-failed merge sends no notice

test("a push-failed merge pages push-failed and never a notice (wakeHolder stands down)", async () => {
  const h = home();
  mkStream(h, "m6a", "cc", "ses_holder");
  mkMailbox(h);
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const key = `run:m6a/worker-r1:done`;
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ORCH_NO_NOTIFY: "1" });
    await inHome(h, undefined, () => dpage("m6a", key, `push-failed cannot push`));
    // shipAndPush reports the failure, then the completion wake-up reaches the same key.
    await inHome(h, undefined, () => wakeHolder("m6a", key, `ESCALATE merge /x/t.json ${sha}`, { outcome: "merged-push-failed", line: `merged ${sha}` }));
    const mail = mailTo(mailboxPath(h), "ses_holder");
    assert.equal(mail.length, 1, "only the push-failed page");
    assert.match(mail[0].subject, /^desk: push-failed/);
    assert.ok(!mail.some((m) => m.subject.startsWith("notice:")), "no notice for a paged failure (EGM C)");
  } finally {
    restoreEnv(saved);
  }
});

// ---------------------------------------------------------------- EGM J: dry run keeps the queue in memory

test("dry run: no queue file is written and the flush only logs what it would send", async () => {
  const h = home();
  mkStream(h);
  mkMailbox(h);
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ORCH_DAEMON_DRY_RUN: "1", ORCH_DIGEST_MIN: "15", ORCH_NO_NOTIFY: "1" });
    setDigestEnabled(true);
    await inHome(h, Date.now(), () => dpage("m6a", `run:m6a/worker-r1:done`, `ESCALATE worker-timeout /x/out.md`));
    assert.equal(fs.existsSync(queueFile(h)), false, "the queue is memory-only under ORCH_DAEMON_DRY_RUN=1");
    const lines = [];
    const origLog = console.log;
    console.log = (...a) => lines.push(a.join(" "));
    try {
      await inHome(h, Date.now() + 16 * 60_000, () => flushDigestQueue());
    } finally {
      console.log = origLog;
    }
    assert.ok(
      lines.some((l) => l === "daemon: DRY would send digest to ses_holder (1 items)"),
      `the dry flush logs its intent: ${JSON.stringify(lines)}`,
    );
    assert.equal(mailTo(mailboxPath(h), "ses_holder").length, 0, "a dry flush sends nothing");
    assert.equal(fs.existsSync(queueFile(h)), false, "still no queue file");
  } finally {
    setDigestEnabled(false);
    restoreEnv(saved);
  }
});

// ---------------------------------------------------------------- EGM E: the nested parent's copy of a notice

function mkPeer(h, session, harness) {
  const file = mailboxPath(h);
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.prepare(`INSERT INTO peers (session_id, harness, title, directory, branch, first_seen, last_seen)
      VALUES (?, ?, '', '', '', ?, ?) ON CONFLICT(session_id) DO UPDATE SET harness = excluded.harness`)
      .run(session, harness, Date.now(), Date.now());
  } finally {
    db.close();
  }
}

test("nested: a notice parent copy is `notice: desk: [nested …]` only when the parent is a cc peer", () => {
  const h = home();
  // Distinct stream+key ids from every other test here: a dry wake-up is once per process.
  mkStream(h, "n6a", "cc", "ses_child", "ses_parent_cc");
  mkStream(h, "n6p", "cc", "ses_child", "ses_parent_oc");
  mkMailbox(h);
  mkPeer(h, "ses_parent_cc", "claude");
  mkPeer(h, "ses_parent_oc", "opencode");
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ORCH_DAEMON_DRY_RUN: "1", ORCH_NO_NOTIFY: "1" });
    inHome(h, undefined, () => {
      wakeHolder("n6a", "verdict:n6a/worker-r1", `ESCALATE merge /x/t.json ${sha}`, { outcome: "merged", line: `merged ${sha}` });
      wakeHolder("n6p", "verdict:n6p/worker-r1", `ESCALATE merge /x/t.json ${sha}`, { outcome: "merged", line: `merged ${sha}` });
    });
    const ccParent = mailTo(mailboxPath(h), "ses_parent_cc");
    assert.equal(ccParent.length, 1, "the cc parent is copied");
    assert.match(ccParent[0].subject, /^notice: desk: \[nested n6a\] /, "the cc parent copy is a notice (EGM E)");
    const ocParent = mailTo(mailboxPath(h), "ses_parent_oc");
    assert.equal(ocParent.length, 1, "the oc parent is copied");
    assert.doesNotMatch(ocParent[0].subject, /^notice:/, "an oc parent keeps today's subject (EGM D)");
    assert.match(ocParent[0].subject, /^desk: \[nested n6p\] /);
  } finally {
    restoreEnv(saved);
  }
});

// ---------------------------------------------------------------- EGM F: the daemon's first tick flushes the queue

const cli = (h, args, extraEnv = {}) =>
  spawnSync(process.execPath, [BIN, ...args], {
    env: { ...process.env, ORCH_HOME: h, ...extraEnv },
    encoding: "utf8",
    timeout: 60_000,
  });

test("a daemon start flushes a pre-existing queue on its first tick", async () => {
  const h = home();
  mkStream(h);
  mkMailbox(h);
  // A queue left by an earlier daemon run: one item, already 30 minutes old.
  fs.mkdirSync(path.dirname(queueFile(h)), { recursive: true });
  fs.writeFileSync(
    queueFile(h),
    JSON.stringify({ at: Date.now() - 30 * 60_000, stream: "m6a", key: "run:m6a/worker-r1:done", reason: "ESCALATE worker-timeout /x/out.md", parent: false }) + "\n",
  );
  const started = cli(h, ["daemon", "start", "--interval", "1"], { ORCH_NO_NOTIFY: "1" });
  assert.equal(started.status, 0, started.stderr);
  const ownerFile = path.join(h, ".config", "orchestrator", "desk-watch.lock", "owner");
  try {
    const deadline = Date.now() + 25_000;
    let digest = [];
    while (Date.now() < deadline) {
      digest = mailTo(mailboxPath(h), "ses_holder").filter((m) => m.subject.startsWith("desk: digest"));
      if (digest.length) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(digest.length, 1, "the first tick flushed the pre-existing queue");
    assert.match(digest[0].subject, /^desk: digest — 1 escalation\(s\) on m6a$/);
    assert.match(digest[0].body, /worker-r1:done: ESCALATE worker-timeout \/x\/out\.md/);
  } finally {
    const stopped = cli(h, ["daemon", "stop"], { ORCH_NO_NOTIFY: "1" });
    if (stopped.status !== 0) {
      // Fallback for a stop that failed: end the daemon we started, by the pid its own owner file names.
      try {
        const owner = JSON.parse(fs.readFileSync(ownerFile, "utf8"));
        if (owner && owner.kind === "daemon" && Number.isInteger(owner.pid)) process.kill(owner.pid, "SIGTERM");
      } catch {}
    }
  }
  assert.equal(readQueue(h).length, 0, "the queue was drained");
});
