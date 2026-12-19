// bin/learn/peer.mjs unit tests — synthetic fixture mailbox.db only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { peers, readPeerMailMessages, peerLatencyAndInbox, events } from "./peer.mjs";

function makeTmpHome() {
  return mkdtempSync(path.join(tmpdir(), "learn-peer-test-"));
}

function withEnv(key, value, fn) {
  const prev = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
}

function writeMailbox(home, sql) {
  const dbDir = path.join(home, ".local", "share", "opencode-peer-mail");
  fs.mkdirSync(dbDir, { recursive: true });
  const db = path.join(dbDir, "mailbox.db");
  const result = spawnSync("sqlite3", [db], { input: Array.isArray(sql) ? sql.join("\n") : sql, text: true, timeout: 30000 });
  assert.equal(result.status, 0, `sqlite3 build failed: ${result.stderr}`);
  return db;
}

test("peers() returns peers rows", () => {
  const home = makeTmpHome();
  try {
    const db = writeMailbox(home, [
      "CREATE TABLE peers (session_id TEXT PRIMARY KEY, harness TEXT NOT NULL DEFAULT 'claude', title TEXT NOT NULL DEFAULT '', directory TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '', first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);",
      "INSERT INTO peers VALUES ('ses_a','claude','A','/dir/a','main',1,2),('ses_b','opencode','B','/dir/b','side',3,4);",
    ]);
    const got = withEnv("HOME", home, () => peers());
    assert.deepEqual(got, [
      { session_id: "ses_a", harness: "claude", title: "A", directory: "/dir/a", branch: "main", first_seen: 1, last_seen: 2 },
      { session_id: "ses_b", harness: "opencode", title: "B", directory: "/dir/b", branch: "side", first_seen: 3, last_seen: 4 },
    ]);
    // missing mailbox -> [] not a throw
    const gone = makeTmpHome();
    try { assert.deepEqual(withEnv("HOME", gone, () => peers()), []); }
    finally { rmSync(gone, { recursive: true, force: true }); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("readPeerMailMessages resolves harness and drops subject/body", () => {
  const home = makeTmpHome();
  try {
    const db = writeMailbox(home, [
      "CREATE TABLE messages (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, from_session TEXT NOT NULL, from_title TEXT NOT NULL DEFAULT '', from_branch TEXT NOT NULL DEFAULT '', to_session TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unread', expires_at INTEGER NOT NULL);",
      "CREATE TABLE peers (session_id TEXT PRIMARY KEY, harness TEXT NOT NULL DEFAULT 'claude', title TEXT NOT NULL DEFAULT '', directory TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '', first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);",
      "INSERT INTO peers VALUES ('ses_a','claude','A','/d','b',1,2);",
      "INSERT INTO messages VALUES ('msg1',1700000100000,'ses_a','t','br','ses_b','subject text','body text','read',0);",
    ]);
    const got = withEnv("HOME", home, () => readPeerMailMessages());
    assert.equal(got.length, 1);
    assert.equal(got[0].id, "msg1");
    assert.equal(got[0].from_session, "ses_a");
    assert.equal(got[0].to_session, "ses_b");
    assert.equal(got[0].status, "read");
    assert.equal(got[0].harness, "claude-code"); // claude -> claude-code
    assert.equal(got[0].subject, undefined);
    assert.equal(got[0].body, undefined);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("peer events() yields peer_send rows, never subject/body", () => {
  const home = makeTmpHome();
  try {
    const db = writeMailbox(home, [
      "CREATE TABLE messages (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, from_session TEXT NOT NULL, from_title TEXT NOT NULL DEFAULT '', from_branch TEXT NOT NULL DEFAULT '', to_session TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unread', expires_at INTEGER NOT NULL);",
      "CREATE TABLE peers (session_id TEXT PRIMARY KEY, harness TEXT NOT NULL DEFAULT 'claude', title TEXT NOT NULL DEFAULT '', directory TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '', first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);",
      "INSERT INTO peers VALUES ('ses_a','claude','A','/d','b',1,2);",
      "INSERT INTO messages VALUES ('msg1',1700000100000,'ses_a','t','br','ses_b','subj','bod','unread',0),('msg2',1700000200000,'ses_a','t','br','ses_c','subj2','bod2','acked',0);",
    ]);
    const rows = withEnv("HOME", home, () => Array.from(events()));
    assert.equal(rows.length, 2);
    for (const r of rows) {
      assert.equal(r.source, "peer");
      assert.equal(r.kind, "peer_send");
      assert.equal(r.stream, null);
      assert.equal(r.repo, null);
      assert.equal(r.ref.table, "messages");
      assert.equal(r.ref.db, path.join(home, ".local", "share", "opencode-peer-mail", "mailbox.db"));
      assert.equal(r.data.subject, undefined);
      assert.equal(r.data.body, undefined);
    }
    assert.deepEqual(rows[0].data, { to: "ses_b", status: "unread" });
    assert.equal(rows[0].session, "ses_a");
    assert.equal(rows[0].harness, "claude-code");
    assert.deepEqual(rows[1].data, { to: "ses_c", status: "acked" });
    assert.equal(rows[1].harness, "claude-code");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("peer events() window filter, unmapped harness kept as-is, missing source", () => {
  const home = makeTmpHome();
  try {
    const db = writeMailbox(home, [
      "CREATE TABLE messages (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, from_session TEXT NOT NULL, from_title TEXT NOT NULL DEFAULT '', from_branch TEXT NOT NULL DEFAULT '', to_session TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unread', expires_at INTEGER NOT NULL);",
      "CREATE TABLE peers (session_id TEXT PRIMARY KEY, harness TEXT NOT NULL DEFAULT 'claude', title TEXT NOT NULL DEFAULT '', directory TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '', first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);",
      "INSERT INTO peers VALUES ('ses_a','claude','A','/d','b',1,2),('ses_b','opencode','B','/d','b',1,2);",
      "INSERT INTO messages VALUES ('msg1',1700000100000,'ses_a','t','br','ses_b','s','b','unread',0),('msg2',1700000200000,'ses_b','t','br','ses_c','s','b','read',0);",
    ]);
    const windowed = withEnv("HOME", home, () => Array.from(events({ since: 1700000150000, until: 1700000250000 })));
    assert.deepEqual(windowed.map((r) => r.ref.id), ["msg2"]);
    assert.equal(windowed[0].harness, "opencode"); // not claude -> kept as-is
    // no peer row -> harness null
    const db2 = writeMailbox(home, [
      "DROP TABLE IF EXISTS messages; DROP TABLE IF EXISTS peers;",
      "CREATE TABLE messages (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, from_session TEXT NOT NULL, from_title TEXT NOT NULL DEFAULT '', from_branch TEXT NOT NULL DEFAULT '', to_session TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unread', expires_at INTEGER NOT NULL);",
      "CREATE TABLE peers (session_id TEXT PRIMARY KEY, harness TEXT NOT NULL DEFAULT 'claude', title TEXT NOT NULL DEFAULT '', directory TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '', first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);",
      "INSERT INTO messages VALUES ('msg3',1700000100000,'ses_z','t','br','ses_b','s','b','unread',0);",
    ]);
    const orphan = withEnv("HOME", home, () => Array.from(events()));
    assert.equal(orphan.length, 1);
    assert.equal(orphan[0].harness, null);
    // missing mailbox -> nothing, no throw
    const gone = makeTmpHome();
    try { assert.deepEqual(withEnv("HOME", gone, () => Array.from(events())), []); }
    finally { rmSync(gone, { recursive: true, force: true }); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("peerLatencyAndInbox: reports inbox counts; latency cannot be derived without an ack timestamp", () => {
  const msgs = [
    { ts: 1000, status: "acked" },
    { ts: 2000, status: "acked" },
    { ts: 3000, status: "unread" },
    { ts: 4000, status: "read" },
  ];
  const { latencies, unread, readUnacked, acked } = peerLatencyAndInbox(msgs);
  assert.deepEqual(latencies, []); // no ack timestamp source: nothing derivable yet
  assert.equal(unread, 1);
  assert.equal(readUnacked, 1);
  assert.equal(acked, 2);
});

test("peerLatencyAndInbox: empty input yields empty latencies and zero counts", () => {
  const { latencies, unread, readUnacked, acked } = peerLatencyAndInbox([]);
  assert.deepEqual(latencies, []);
  assert.equal(unread, 0);
  assert.equal(readUnacked, 0);
  assert.equal(acked, 0);
});

test("peer events() skips the mailbox before querying it (skip predicate)", () => {
  const home = makeTmpHome();
  try {
    const db = writeMailbox(home, [
      "CREATE TABLE messages (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, from_session TEXT NOT NULL, from_title TEXT NOT NULL DEFAULT '', from_branch TEXT NOT NULL DEFAULT '', to_session TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unread', expires_at INTEGER NOT NULL);",
      "CREATE TABLE peers (session_id TEXT PRIMARY KEY, harness TEXT NOT NULL DEFAULT 'claude', title TEXT NOT NULL DEFAULT '', directory TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '', first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);",
      "INSERT INTO peers VALUES ('ses_a','claude','A','/d','b',1,2);",
      "INSERT INTO messages VALUES ('msg1',1700000100000,'ses_a','t','br','ses_b','s','b','unread',0);",
    ]);
    const all = withEnv("HOME", home, () => Array.from(events()));
    assert.equal(all.length, 1);
    // A valid mailbox yields rows, but skip(dbPath) gates before any query is run.
    const skipped = withEnv("HOME", home, () => Array.from(events({ skip: (p) => p === db })));
    assert.deepEqual(skipped, []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("peer events() binds mailboxDb at call time, not at first next()", () => {
  const a = makeTmpHome();
  const b = makeTmpHome();
  try {
    const msgSql = (id, ts, from, to, status) =>
      `INSERT INTO messages VALUES ('${id}',${ts},'${from}','t','br','${to}','s','b','${status}',0);`;
    const schema = [
      "CREATE TABLE messages (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, from_session TEXT NOT NULL, from_title TEXT NOT NULL DEFAULT '', from_branch TEXT NOT NULL DEFAULT '', to_session TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unread', expires_at INTEGER NOT NULL);",
      "CREATE TABLE peers (session_id TEXT PRIMARY KEY, harness TEXT NOT NULL DEFAULT 'claude', title TEXT NOT NULL DEFAULT '', directory TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '', first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);",
      "INSERT INTO peers VALUES ('ses_a','claude','A','/d','b',1,2),('ses_x','claude','X','/d','b',1,2);",
    ];
    writeMailbox(a, [...schema, msgSql("msg-a", 1700000100000, "ses_a", "ses_b", "unread")]);
    writeMailbox(b, [...schema, msgSql("msg-b", 1700000200000, "ses_x", "ses_c", "read")]);
    // Call events() while HOME == a (binds dbPath to a's mailbox), then switch HOME to b
    // and iterate: must still read a's msg-a, never b's msg-b.
    let iter;
    withEnv("HOME", a, () => { iter = events(); });
    const rows = withEnv("HOME", b, () => Array.from(iter));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ref.id, "msg-a");
    assert.equal(rows[0].session, "ses_a");
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});
