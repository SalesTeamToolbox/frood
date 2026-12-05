import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(HERE, "..", "hooks", "peer-mail-session-id.js");
const require = createRequire(import.meta.url);

const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});

function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "orch-peer-mail-notice-"));
  CLEAN.push(d);
  return d;
}

/** Build a mailbox.db with the real messages + peers schema from opencode-peer-mail src/store.ts. */
function makeMailbox(dbPath, rows) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  from_session TEXT NOT NULL,
  from_title TEXT NOT NULL DEFAULT '',
  from_branch TEXT NOT NULL DEFAULT '',
  to_session TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread','read','acked')),
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_to_status ON messages(to_session, status, ts);
CREATE TABLE IF NOT EXISTS peers (
  session_id TEXT PRIMARY KEY,
  harness TEXT NOT NULL DEFAULT 'claude',
  title TEXT NOT NULL DEFAULT '',
  directory TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '',
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_peers_last_seen ON peers(last_seen);
`);
    const ins = db.prepare("INSERT INTO messages (id, to_session, from_session, from_title, from_branch, subject, body, status, ts, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)");
    const now = Date.now();
    for (const r of rows) {
      ins.run(r.id, r.to_session, r.from_session ?? "orch", r.from_title ?? "orch", r.from_branch ?? "", r.subject ?? `subj ${r.id}`, r.body ?? "", r.status ?? "unread", r.ts ?? now, r.expires ?? now + 7 * 24 * 3600_000);
    }
  } finally { db.close(); }
}

/** Read a single peers row, or null. */
function peersRow(dbPath, sessionId) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT * FROM peers WHERE session_id = ?").get(sessionId) ?? null;
  } finally { db.close(); }
}

/** Expected SessionStart stdout for a session with no unread mail (byte-for-byte today's text). */
function sessionStartOut(id) {
  const ctx =
    `peer-mail: your session id for the peer_* messaging tools is ${id}. ` +
    `Pass it as from_session_id / for_session_id; other sessions address you by it ([claude] in peer_sessions). Inbox: no unread messages.`;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ctx } });
}

/** SessionStart stdout when the mailbox holds unread mail for id (byte-for-byte today's text). */
function sessionStartOutWithUnread(id, unreadRows) {
  const rows = unreadRows.slice(0, 6);
  const tail = rows.length
    ? ` You have ${rows.length >= 6 ? "6+" : rows.length} unread message(s) — read with peer_read { for_session_id, id }:` +
      rows.map((r) => `\n- ${r.id} from ${r.from_title || "?"}: ${r.subject}`).join("")
    : " Inbox: no unread messages.";
  const ctx =
    `peer-mail: your session id for the peer_* messaging tools is ${id}. ` +
    `Pass it as from_session_id / for_session_id; other sessions address you by it ([claude] in peer_sessions).` + tail;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ctx } });
}

/** Absolute path to the built opencode-peer-mail dist (a sibling of the frood project, found by
 * walking up from this test file so no home path is literal and a worktree depth cannot skew it).
 * Null when the dist has not been built anywhere along the way. */
function peerMailDistStore() {
  let dir = HERE;
  for (;;) {
    const cand = path.join(dir, "opencode-peer-mail", "dist", "store.js");
    if (fs.existsSync(cand)) return cand;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Check session S is a valid recipient: findPeer from the built opencode-peer-mail dist when present,
 * else the exact SQL lookup peer_send uses (`SELECT 1 FROM peers WHERE session_id = S`). Reports `via`. */
async function isValidRecipient(dbPath, sessionId) {
  const distStore = peerMailDistStore();
  if (distStore) {
    try {
      // dynamic import so the test does not hard-fail when dist/ has not been built
      const mod = await import(distStore);
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return { via: "dist/findPeer", ok: !!mod.findPeer(db, sessionId) };
      } finally { db.close(); }
    } catch {
      // dist present but not loadable (e.g. unbuilt deps): fall through to the SQL lookup
    }
  }
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return { via: "sql SELECT 1 FROM peers", ok: !!db.prepare("SELECT 1 FROM peers WHERE session_id = ?").get(sessionId) };
  } finally { db.close(); }
}

/** Spawn the hook with a given payload and PEER_MAIL_DB, capturing stdout/exit. */
function spawnHook(payload, dbPath) {
  const input = JSON.stringify(payload);
  const r = spawnSync(process.execPath, [HOOK], {
    input,
    env: { ...process.env, PEER_MAIL_DB: dbPath },
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
  return r;
}

function parseStdout(r) {
  const out = String(r.stdout || "").trim();
  return out.length ? JSON.parse(out) : null;
}

test("SessionStart output is unchanged (id line + unread mail)", () => {
  const db = tmpDir();
  const mdb = path.join(db, "mailbox.db");
  makeMailbox(mdb, [
    { id: "m1", to_session: "ses_cc1", from_title: "orchestrator desk", subject: "ESCALATE no-ticket", status: "unread" },
  ]);
  const r = spawnHook({ hook_event_name: "SessionStart", session_id: "ses_cc1" }, mdb);
  assert.equal(r.status, 0, r.stderr);
  const d = parseStdout(r);
  assert.ok(d, "SessionStart prints output");
  assert.equal(d.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(d.hookSpecificOutput.additionalContext, /peer-mail: your session id for the peer_\* messaging tools is ses_cc1/);
  assert.match(d.hookSpecificOutput.additionalContext, /ESCALATE no-ticket/);
});

test("SessionStart with no unread mail prints 'no unread messages'", () => {
  const db = tmpDir();
  const mdb = path.join(db, "mailbox.db");
  makeMailbox(mdb, [
    { id: "m1", to_session: "ses_cc1", from_title: "orch", subject: "read mail", status: "read" },
  ]);
  const r = spawnHook({ hook_event_name: "SessionStart", session_id: "ses_cc1" }, mdb);
  assert.equal(r.status, 0, r.stderr);
  const d = parseStdout(r);
  assert.ok(d);
  assert.match(d.hookSpecificOutput.additionalContext, /no unread messages/);
});

test("UserPromptSubmit with unread mail prints the notice with subjects", () => {
  const db = tmpDir();
  const mdb = path.join(db, "mailbox.db");
  makeMailbox(mdb, [
    { id: "m1", to_session: "ses_cc1", from_title: "orchestrator desk", subject: "ESCALATE no-ticket", status: "unread" },
    { id: "m2", to_session: "ses_cc1", from_title: "critic", subject: "CHANGES_REQUESTED on blast radius", status: "unread" },
  ]);
  const r = spawnHook({ hook_event_name: "UserPromptSubmit", session_id: "ses_cc1" }, mdb);
  assert.equal(r.status, 0, r.stderr);
  const d = parseStdout(r);
  assert.ok(d, "UserPromptSubmit prints a notice when mail is unread");
  assert.equal(d.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(d.hookSpecificOutput.additionalContext, /peer-mail: 2 unread/);
  assert.match(d.hookSpecificOutput.additionalContext, /m1 from orchestrator desk: ESCALATE no-ticket/);
  assert.match(d.hookSpecificOutput.additionalContext, /m2 from critic: CHANGES_REQUESTED on blast radius/);
});

test("SessionStart: notice rows are not listed; a (+N notices) line is appended", () => {
  const db = tmpDir();
  const mdb = path.join(db, "mailbox.db");
  makeMailbox(mdb, [
    { id: "n1", to_session: "ses_cc1", from_title: "orchestrator desk", subject: "notice: desk: merged abc by the desk", status: "unread" },
    { id: "n2", to_session: "ses_cc1", from_title: "orchestrator desk", subject: "  notice: desk: [nested s1] worker-timeout", status: "unread" },
    { id: "a1", to_session: "ses_cc1", from_title: "orchestrator desk", subject: "ESCALATE no-ticket", status: "unread" },
  ]);
  const r = spawnHook({ hook_event_name: "SessionStart", session_id: "ses_cc1" }, mdb);
  assert.equal(r.status, 0, r.stderr);
  const d = parseStdout(r);
  assert.ok(d);
  assert.match(d.hookSpecificOutput.additionalContext, /ESCALATE no-ticket/, "the action row is listed");
  assert.doesNotMatch(d.hookSpecificOutput.additionalContext, /notice:/, "notice rows are not listed");
  assert.match(d.hookSpecificOutput.additionalContext, /\(\+2 notices in notices\.jsonl\)/, "a single count line for the skipped notices");
});

test("EGM L: 6 notices newer than 1 action row still list the action row", () => {
  const db = tmpDir();
  const mdb = path.join(db, "mailbox.db");
  const rows = [];
  // Newest first: six notices would otherwise fill the LIMIT 6 and push the action row out.
  for (let i = 0; i < 6; i++) {
    rows.push({ id: `n${i}`, to_session: "ses_cc1", from_title: "orchestrator desk", subject: `notice: desk: item ${i}`, status: "unread", ts: 2000 + i });
  }
  rows.push({ id: "a1", to_session: "ses_cc1", from_title: "orchestrator desk", subject: "ESCALATE question /x/q.md", status: "unread", ts: 1000 });
  makeMailbox(mdb, rows);
  const r = spawnHook({ hook_event_name: "SessionStart", session_id: "ses_cc1" }, mdb);
  assert.equal(r.status, 0, r.stderr);
  const d = parseStdout(r);
  assert.ok(d);
  assert.match(d.hookSpecificOutput.additionalContext, /ESCALATE question \/x\/q\.md/, "the older action row is still listed");
  assert.doesNotMatch(d.hookSpecificOutput.additionalContext, /notice: desk: item/, "the notices are not listed");
  assert.match(d.hookSpecificOutput.additionalContext, /\(\+6 notices in notices\.jsonl\)/, "all six skipped notices are counted");
});

test("SessionStart: only notices prints no unread line for them", () => {
  const db = tmpDir();
  const mdb = path.join(db, "mailbox.db");
  makeMailbox(mdb, [
    { id: "n1", to_session: "ses_cc1", from_title: "orchestrator desk", subject: "notice: desk: merged abc by the desk", status: "unread" },
    { id: "n2", to_session: "ses_cc1", from_title: "orchestrator desk", subject: "notice: desk: worker-timeout", status: "unread" },
  ]);
  const r = spawnHook({ hook_event_name: "SessionStart", session_id: "ses_cc1" }, mdb);
  assert.equal(r.status, 0, r.stderr);
  const d = parseStdout(r);
  assert.ok(d);
  assert.match(d.hookSpecificOutput.additionalContext, /Inbox: no unread messages\./, "no unread line for notices only");
  assert.match(d.hookSpecificOutput.additionalContext, /\(\+2 notices in notices\.jsonl\)/, "still reports the notice count");
});

test("UserPromptSubmit: notices are excluded from the 6 and never print the count line", () => {
  const db = tmpDir();
  const mdb = path.join(db, "mailbox.db");
  makeMailbox(mdb, [
    { id: "n1", to_session: "ses_cc1", from_title: "orchestrator desk", subject: "notice: desk: merged abc by the desk", status: "unread" },
    { id: "a1", to_session: "ses_cc1", from_title: "orchestrator desk", subject: "ESCALATE no-ticket", status: "unread" },
  ]);
  const r = spawnHook({ hook_event_name: "UserPromptSubmit", session_id: "ses_cc1" }, mdb);
  assert.equal(r.status, 0, r.stderr);
  const d = parseStdout(r);
  assert.ok(d);
  assert.equal(d.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(d.hookSpecificOutput.additionalContext, /peer-mail: 1 unread/, "only the non-notice is counted");
  assert.match(d.hookSpecificOutput.additionalContext, /ESCALATE no-ticket/);
  assert.doesNotMatch(d.hookSpecificOutput.additionalContext, /notice:/);
  assert.doesNotMatch(d.hookSpecificOutput.additionalContext, /notices in notices\.jsonl/, "no count line at UserPromptSubmit");
});

test("UserPromptSubmit with no unread mail prints nothing (empty stdout)", () => {
  const db = tmpDir();
  const mdb = path.join(db, "mailbox.db");
  makeMailbox(mdb, [
    { id: "m1", to_session: "ses_cc1", from_title: "orch", subject: "read mail", status: "read" },
  ]);
  const r = spawnHook({ hook_event_name: "UserPromptSubmit", session_id: "ses_cc1" }, mdb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(String(r.stdout || "").trim(), "", "no unread mail: empty stdout");
});

test("UserPromptSubmit with all mail read prints nothing", () => {
  const db = tmpDir();
  const mdb = path.join(db, "mailbox.db");
  makeMailbox(mdb, [
    { id: "m1", to_session: "ses_cc1", from_title: "orch", subject: "read one", status: "read" },
    { id: "m2", to_session: "ses_cc1", from_title: "orch", subject: "read two", status: "read" },
  ]);
  const r = spawnHook({ hook_event_name: "UserPromptSubmit", session_id: "ses_cc1" }, mdb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(String(r.stdout || "").trim(), "", "all read: empty stdout");
});

test("missing DB: UserPromptSubmit exits 0 silently", () => {
  const db = path.join(tmpDir(), "does-not-exist.db");
  assert.ok(!fs.existsSync(db));
  const r = spawnHook({ hook_event_name: "UserPromptSubmit", session_id: "ses_cc1" }, db);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(String(r.stdout || "").trim(), "", "missing DB: empty stdout");
});

test("missing DB: SessionStart exits 0 with just the id line", () => {
  const db = path.join(tmpDir(), "does-not-exist.db");
  assert.ok(!fs.existsSync(db));
  const r = spawnHook({ hook_event_name: "SessionStart", session_id: "ses_cc1" }, db);
  assert.equal(r.status, 0, r.stderr);
  const d = parseStdout(r);
  assert.ok(d, "SessionStart still prints the id line even without a mailbox");
  assert.equal(d.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(d.hookSpecificOutput.additionalContext, /session id.*ses_cc1/);
  assert.match(d.hookSpecificOutput.additionalContext, /Inbox: no unread messages/);
});

test("no payload at all exits 0 silently", () => {
  const r = spawnHook(null, tmpDir());
  assert.equal(r.status, 0, r.stderr);
  assert.equal(String(r.stdout || "").trim(), "");
});

test("malformed payload exits 0 silently", () => {
  const r = spawnSync(process.execPath, [HOOK], {
    input: "not json at all",
    env: { ...process.env, PEER_MAIL_DB: tmpDir() },
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(String(r.stdout || "").trim(), "");
});

test("no session_id field exits 0 silently", () => {
  const r = spawnHook({ hook_event_name: "SessionStart" }, tmpDir());
  assert.equal(r.status, 0, r.stderr);
  assert.equal(String(r.stdout || "").trim(), "");
});

test("SessionStart registers a peers row; output is byte-identical", () => {
  const dir = tmpDir();
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "review"], { cwd: repo, stdio: "ignore", timeout: 10_000 });
  execFileSync("git", ["-C", repo, "config", "user.email", "t@t"], { stdio: "ignore", timeout: 10_000 });
  execFileSync("git", ["-C", repo, "config", "user.name", "t"], { stdio: "ignore", timeout: 10_000 });
  fs.writeFileSync(path.join(repo, "f"), "hi\n");
  execFileSync("git", ["-C", repo, "add", "-A"], { stdio: "ignore", timeout: 10_000 });
  execFileSync("git", ["-C", repo, "commit", "-qm", "init"], { stdio: "ignore", timeout: 10_000 });
  const branch = String(execFileSync("git", ["-C", repo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", timeout: 10_000 })).trim();
  assert.notEqual(branch, "");

  const mdb = path.join(dir, "mailbox.db");
  makeMailbox(mdb, []);
  const id = "ses_cc_register";
  const r = spawnHook({ hook_event_name: "SessionStart", session_id: id, cwd: repo }, mdb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(String(r.stdout), sessionStartOut(id), "SessionStart stdout byte-identical");

  const row = peersRow(mdb, id);
  assert.ok(row, "peers row exists");
  assert.equal(row.harness, "claude");
  assert.equal(row.directory, repo);
  assert.equal(row.branch, branch);
  assert.equal(row.first_seen, row.last_seen, "first_seen == last_seen on first registration");
});

test("SessionStart with a non-git cwd: exit 0, empty stderr, stdout byte-identical", () => {
  const dir = tmpDir();
  const nogit = path.join(dir, "nogit");
  fs.mkdirSync(nogit, { recursive: true });
  // no .git here: git rev-parse must fail silently (no stderr noise)
  const mdb = path.join(dir, "mailbox.db");
  makeMailbox(mdb, []);
  const id = "ses_cc_nogit";
  const r = spawnHook({ hook_event_name: "SessionStart", session_id: id, cwd: nogit }, mdb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(String(r.stderr || "").trim(), "", "no stderr from git in a non-git cwd");
  assert.equal(String(r.stdout), sessionStartOut(id), "SessionStart stdout byte-identical");
});

test("SessionStart with missing cwd keeps the existing directory and branch", () => {
  const dir = tmpDir();
  const mdb = path.join(dir, "mailbox.db");
  makeMailbox(mdb, []);
  const id = "ses_cc_keep";
  // seed a row as if peer_register or an earlier SessionStart set it
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(mdb);
  db.prepare(
    "INSERT INTO peers (session_id, harness, title, directory, branch, first_seen, last_seen) VALUES (?, 'claude', 'kept title', '/seed-dir', 'main', 1000, 1000)",
  ).run(id);
  db.close();

  const r = spawnHook({ hook_event_name: "SessionStart", session_id: id, cwd: "" }, mdb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(String(r.stdout), sessionStartOut(id), "SessionStart stdout byte-identical");

  const row = peersRow(mdb, id);
  assert.ok(row);
  assert.equal(row.directory, "/seed-dir", "directory kept when cwd is missing");
  assert.equal(row.branch, "main", "branch kept when cwd is missing");
  assert.equal(row.first_seen, 1000, "first_seen kept");
  assert.ok(row.last_seen > 1000, "last_seen advanced");
});

test("the registered session is a valid recipient for peer_send", async () => {
  const dir = tmpDir();
  const mdb = path.join(dir, "mailbox.db");
  makeMailbox(mdb, []);
  const id = "ses_cc_recipient";
  assert.equal(spawnHook({ hook_event_name: "SessionStart", session_id: id, cwd: dir }, mdb).status, 0);

  const { via, ok } = await isValidRecipient(mdb, id);
  // via is reported to the orchestrator run: dist/findPeer when the built peer-mail is present,
  // otherwise the exact SQL lookup peer_send uses.
  console.log(`pass bar 2 via ${via}`);
  assert.ok(["dist/findPeer", "sql SELECT 1 FROM peers"].includes(via), `via is ${via}`);
  assert.ok(ok, `session ${id} is a valid recipient (checked via ${via})`);
});

test("second SessionStart keeps first_seen, advances last_seen, keeps existing title", () => {
  const dir = tmpDir();
  const mdb = path.join(dir, "mailbox.db");
  makeMailbox(mdb, []);
  const id = "ses_cc_second";
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(mdb);
  db.prepare(
    "INSERT INTO peers (session_id, harness, title, directory, branch, first_seen, last_seen) VALUES (?, 'claude', 'kept title', '/old', 'old-branch', 1000, 1000)",
  ).run(id);
  db.close();

  const r1 = spawnHook({ hook_event_name: "SessionStart", session_id: id, cwd: dir }, mdb);
  assert.equal(r1.status, 0, r1.stderr);
  const r2 = spawnHook({ hook_event_name: "SessionStart", session_id: id, cwd: dir }, mdb);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(String(r2.stdout), sessionStartOut(id), "second SessionStart stdout byte-identical");

  const row = peersRow(mdb, id);
  assert.ok(row);
  assert.equal(row.first_seen, 1000, "first_seen kept");
  assert.ok(row.last_seen > 1000, "last_seen advanced");
  assert.equal(row.title, "kept title", "existing non-empty title kept");
  assert.equal(row.directory, dir);
});

test("UserPromptSubmit advances last_seen for a registered id and inserts when missing", () => {
  const dir = tmpDir();
  const mdb = path.join(dir, "mailbox.db");
  makeMailbox(mdb, []);
  const { DatabaseSync } = require("node:sqlite");

  // registered id: only last_seen moves, directory/branch untouched
  const id = "ses_cc_prompt";
  const db = new DatabaseSync(mdb);
  db.prepare(
    "INSERT INTO peers (session_id, harness, title, directory, branch, first_seen, last_seen) VALUES (?, 'claude', '', '/old', 'old-branch', 1000, 1000)",
  ).run(id);
  db.close();
  const r = spawnHook({ hook_event_name: "UserPromptSubmit", session_id: id, cwd: dir }, mdb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(String(r.stdout || "").trim(), "", "UserPromptSubmit stdout unchanged (empty)");
  const row = peersRow(mdb, id);
  assert.ok(row);
  assert.equal(row.first_seen, 1000, "first_seen untouched");
  assert.ok(row.last_seen > 1000, "last_seen advanced");
  assert.equal(row.directory, "/old", "directory untouched on refresh");
  assert.equal(row.branch, "old-branch", "branch untouched on refresh");

  // unregistered id: row inserted on the next prompt
  const id2 = "ses_cc_new";
  const r2 = spawnHook({ hook_event_name: "UserPromptSubmit", session_id: id2, cwd: dir }, mdb);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(String(r2.stdout || "").trim(), "", "UserPromptSubmit stdout unchanged (empty)");
  const row2 = peersRow(mdb, id2);
  assert.ok(row2, "row inserted for previously unregistered id");
  assert.equal(row2.harness, "claude");
  assert.equal(row2.directory, dir);
  assert.equal(row2.title, "");
  assert.equal(row2.first_seen, row2.last_seen);
});

test("missing db: no file created, exit 0, today's output", () => {
  const dir = tmpDir();
  const db = path.join(dir, "does-not-exist.db");
  assert.ok(!fs.existsSync(db));
  const id = "ses_cc_missing";
  const r = spawnHook({ hook_event_name: "SessionStart", session_id: id, cwd: dir }, db);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(db), "no db file created");
  assert.equal(String(r.stdout), sessionStartOut(id), "SessionStart stdout byte-identical without a mailbox");

  const r2 = spawnHook({ hook_event_name: "UserPromptSubmit", session_id: id, cwd: dir }, db);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(String(r2.stdout || "").trim(), "");
  assert.ok(!fs.existsSync(db), "still no db file created");
});

test("db without a peers table: no table created, exit 0", () => {
  const dir = tmpDir();
  const mdb = path.join(dir, "mailbox.db");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(mdb);
  db.exec(`CREATE TABLE messages (
    id TEXT PRIMARY KEY, ts INTEGER NOT NULL, from_session TEXT NOT NULL, from_title TEXT NOT NULL DEFAULT '',
    from_branch TEXT NOT NULL DEFAULT '', to_session TEXT NOT NULL, subject TEXT NOT NULL,
    body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unread', expires_at INTEGER NOT NULL)`);
  db.close();
  assert.ok(fs.existsSync(mdb));

  const id = "ses_cc_nop";
  const r = spawnHook({ hook_event_name: "SessionStart", session_id: id, cwd: dir }, mdb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(String(r.stdout), sessionStartOut(id), "SessionStart stdout byte-identical");

  const check = new DatabaseSync(mdb, { readOnly: true });
  try {
    assert.equal(check.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'peers'").get(), undefined, "no peers table created");
  } finally { check.close(); }
});

test("locked db: exit 0 within 5 s, today's output", () => {
  const dir = tmpDir();
  const mdb = path.join(dir, "mailbox.db");
  makeMailbox(mdb, [{ id: "m1", to_session: "ses_cc_locked", subject: "hold the lock" }]);
  const id = "ses_cc_locked";
  const { DatabaseSync } = require("node:sqlite");

  // another connection holds a write lock
  const lock = new DatabaseSync(mdb);
  lock.exec("BEGIN IMMEDIATE;");
  const start = Date.now();
  const r = spawnHook({ hook_event_name: "SessionStart", session_id: id, cwd: dir }, mdb);
  const elapsed = Date.now() - start;
  lock.close();
  assert.equal(peersRow(mdb, id), null, "no peers row written while the lock was held");

  // today's output given this mailbox: id line + unread listing (the held lock blocks the write,
  // but the read-only inbox listing still runs)
  const unread = new DatabaseSync(mdb, { readOnly: true });
  try {
    const rows = unread
      .prepare("SELECT id, from_title, subject FROM messages WHERE to_session = ? AND status = 'unread' AND expires_at > ? ORDER BY ts DESC LIMIT 6")
      .all(id, Date.now());
    assert.equal(String(r.stdout), sessionStartOutWithUnread(id, rows), "stdout byte-identical while locked");
  } finally { unread.close(); }

  assert.ok(elapsed < 5000, `exited within 5 s (${elapsed} ms)`);
  assert.equal(r.status, 0, r.stderr);
});

test("junk stdin and no session_id: exit 0, no output", () => {
  const r = spawnSync(process.execPath, [HOOK], {
    input: "not json at all",
    env: { ...process.env, PEER_MAIL_DB: tmpDir() },
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(String(r.stdout || "").trim(), "");

  const r2 = spawnHook({ hook_event_name: "SessionStart" }, tmpDir());
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(String(r2.stdout || "").trim(), "");
});
