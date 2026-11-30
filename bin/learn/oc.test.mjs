// bin/learn/oc.mjs unit tests — synthetic fixture HOME and opencode.db only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { readOpenCodeSession, sessionFirstMessageAtOrAfter, sessionToolParts, events } from "./oc.mjs";

function makeTmpHome() {
  return mkdtempSync(path.join(tmpdir(), "learn-oc-test-"));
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

function writeOcDb(home, sql) {
  const dbDir = path.join(home, ".local", "share", "opencode");
  fs.mkdirSync(dbDir, { recursive: true });
  const db = path.join(dbDir, "opencode.db");
  const result = spawnSync("sqlite3", [db], { input: Array.isArray(sql) ? sql.join("\n") : sql, text: true, timeout: 30000 });
  assert.equal(result.status, 0, `sqlite3 build failed: ${result.stderr}`);
  return db;
}

function sessionMessageSql(sessionId, rows) {
  // rows: [messageId, type, dataObj, time_created]
  const ins = rows.map((r, i) => `('${sessionId}','${r[1]}','${JSON.stringify(r[2])}',${i + 1},${r[3]},${r[3]})`).join(",");
  return `INSERT INTO session_message(session_id, type, data, seq, time_created, time_updated) VALUES ${ins};`;
}

test("readOpenCodeSession reads a session and its messages from a fixture db", () => {
  const home = makeTmpHome();
  try {
    const db = writeOcDb(home, [
      "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, time_created INTEGER, time_updated INTEGER, directory TEXT);",
      "CREATE TABLE session_message (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, type TEXT, data TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER);",
      "INSERT INTO session_v2 VALUES ('ses_1','Fixture session',1700000000000,1700000300000,'/synth/repo');",
      sessionMessageSql("ses_1", [
        ["m1", "user", { text: "fix it" }, 1700000100000],
        ["m2", "assistant", { text: "done" }, 1700000200000],
      ]),
    ]);
    const session = withEnv("HOME", home, () => readOpenCodeSession("ses_1"));
    assert.ok(session);
    assert.equal(session.id, "ses_1");
    assert.equal(session.title, "Fixture session");
    assert.equal(session.messages.length, 2);
    assert.equal(session.messages[0].type, "user");
    assert.equal(session.messages[0].data.text, "fix it");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("readOpenCodeSession returns null for a missing db", () => {
  const home = makeTmpHome();
  try { assert.equal(withEnv("HOME", home, () => readOpenCodeSession("ses_1")), null); }
  finally { rmSync(home, { recursive: true, force: true }); }
});

test("readOpenCodeSession returns null for an unknown session", () => {
  const home = makeTmpHome();
  try {
    writeOcDb(home, "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, time_created INTEGER, time_updated INTEGER, directory TEXT);");
    assert.equal(withEnv("HOME", home, () => readOpenCodeSession("nope")), null);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("sessionFirstMessageAtOrAfter and sessionToolParts", () => {
  const home = makeTmpHome();
  try {
    const data = JSON.stringify({ type: "tool", id: "call-1", name: "shell", state: { status: "completed", input: { command: "git commit" }, time: { created: 1700000100000, completed: 1700000200000 } } });
    writeOcDb(home, [
      "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, time_created INTEGER, time_updated INTEGER, directory TEXT);",
      "CREATE TABLE session_message (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, type TEXT, data TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER);",
      "CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, PRIMARY KEY(message_id, ordinal));",
      "INSERT INTO session_v2 VALUES ('ses_2','t',1700000000000,1700000300000,'/r');",
      sessionMessageSql("ses_2", [["m1", "user", { text: "hi" }, 1700000050000]]),
      `INSERT INTO session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES('m1','ses_2',1,'tool','c1',1700000100000,1700000100000,'${data}');`,
    ]);
    const first = withEnv("HOME", home, () => sessionFirstMessageAtOrAfter("ses_2", 1700000000000));
    assert.equal(first, 1700000050000);
    const none = withEnv("HOME", home, () => sessionFirstMessageAtOrAfter("ses_2", 1700000100000));
    assert.equal(none, null);
    const parts = withEnv("HOME", home, () => sessionToolParts("ses_2", 0, null));
    assert.equal(parts.length, 1);
    assert.equal(parts[0].data.name, "shell");
    const windowed = withEnv("HOME", home, () => sessionToolParts("ses_2", 1700000150000, null));
    assert.deepEqual(windowed, []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("oc events() emits prompt and tool_call rows with refs", () => {
  const home = makeTmpHome();
  try {
    const partData = JSON.stringify({ type: "tool", id: "call-1", name: "peer_send", state: { status: "completed" } });
    writeOcDb(home, [
      "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, time_created INTEGER, time_updated INTEGER, directory TEXT);",
      "CREATE TABLE session_message (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, type TEXT, data TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER);",
      "CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, PRIMARY KEY(message_id, ordinal));",
      "INSERT INTO session_v2 VALUES ('ses_3','t',1700000000000,1700000300000,'/synth/repo');",
      sessionMessageSql("ses_3", [["m1", "user", { text: "prompt text" }, 1700000100000]]),
      `INSERT INTO session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES('m1','ses_3',1,'tool','c1',1700000100000,1700000150000,'${partData}');`,
    ]);
    const rows = withEnv("HOME", home, () => Array.from(events()));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].kind, "prompt");
    assert.equal(rows[0].source, "oc");
    assert.equal(rows[0].harness, "opencode");
    assert.equal(rows[0].session, "ses_3");
    assert.equal(rows[0].repo, "/synth/repo");
    assert.deepEqual(rows[0].data, {});
    assert.equal(rows[0].ref.table, "session_message");
    assert.equal(rows[0].ref.db, path.join(home, ".local", "share", "opencode", "opencode.db"));
    assert.equal(rows[1].kind, "peer_send");
    assert.deepEqual(rows[1].data, { name: "peer_send" });
    assert.equal(rows[1].ref.table, "session_part");
    assert.equal(rows[1].ref.id, "m1:1");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("oc events() emits every kind: prompt, tool_call, peer_send, peer_inbox, peer_ack", () => {
  const home = makeTmpHome();
  try {
    const partData = (name) => JSON.stringify({ type: "tool", id: "call-" + name, name, state: { status: "completed" } });
    writeOcDb(home, [
      "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, time_created INTEGER, time_updated INTEGER, directory TEXT);",
      "CREATE TABLE session_message (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, type TEXT, data TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER);",
      "CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, PRIMARY KEY(message_id, ordinal));",
      "INSERT INTO session_v2 VALUES ('ses_5','t',1700000000000,1700000300000,'/synth/repo');",
      sessionMessageSql("ses_5", [["m1", "user", { text: "prompt text" }, 1700000100000]]),
      `INSERT INTO session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES('m1','ses_5',1,'tool','c1',1700000100000,1700000150000,'${partData("Write")}');`,
      `INSERT INTO session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES('m1','ses_5',2,'tool','c2',1700000110000,1700000160000,'${partData("peer_inbox")}');`,
      `INSERT INTO session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES('m1','ses_5',3,'tool','c3',1700000120000,1700000170000,'${partData("peer_ack")}');`,
    ]);
    const rows = withEnv("HOME", home, () => Array.from(events()));
    assert.equal(rows.length, 4);
    assert.deepEqual(rows.map((r) => r.kind), ["prompt", "tool_call", "peer_inbox", "peer_ack"]);
    assert.deepEqual(rows[1].data, { name: "Write" });
    assert.deepEqual(rows[2].data, { name: "peer_inbox" });
    assert.deepEqual(rows[3].data, { name: "peer_ack" });
    assert.equal(rows[0].ref.table, "session_message");
    assert.equal(rows[1].ref.table, "session_part");
    assert.equal(rows[2].ref.table, "session_part");
    assert.equal(rows[3].ref.table, "session_part");
    for (const r of rows) {
      assert.equal(r.source, "oc");
      assert.equal(r.harness, "opencode");
      assert.equal(r.session, "ses_5");
      assert.equal(r.ref.db, path.join(home, ".local", "share", "opencode", "opencode.db"));
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("oc events() parts query survives a malformed data row (good rows still returned)", () => {
  const home = makeTmpHome();
  try {
    const goodPart = JSON.stringify({ type: "tool", id: "call-1", name: "bash", state: { status: "completed" } });
    writeOcDb(home, [
      "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, time_created INTEGER, time_updated INTEGER, directory TEXT);",
      "CREATE TABLE session_message (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, type TEXT, data TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER);",
      "CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, PRIMARY KEY(message_id, ordinal));",
      "INSERT INTO session_v2 VALUES ('ses_6','t',1700000000000,1700000300000,'/synth/repo');",
      sessionMessageSql("ses_6", [["m1", "user", { text: "prompt text" }, 1700000100000]]),
      // good tool row
      `INSERT INTO session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES('m1','ses_6',1,'tool','c1',1700000100000,1700000150000,'${goodPart}');`,
      // malformed data row in the middle
      `INSERT INTO session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES('m1','ses_6',2,'tool','c2',1700000110000,1700000160000,'not-json{');`,
      // another good peer row after the bad one
      `INSERT INTO session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES('m1','ses_6',3,'tool','c3',1700000120000,1700000170000,'${JSON.stringify({ type: "tool", id: "call-3", name: "peer_send", state: { status: "completed" } })}');`,
    ]);
    const rows = withEnv("HOME", home, () => Array.from(events()));
    // prompt + 3 session_part rows; the malformed row yields a null name but is not dropped
    const parts = rows.filter((r) => r.ref.table === "session_part");
    assert.equal(parts.length, 3);
    assert.deepEqual(parts.map((r) => r.data.name), ["bash", null, "peer_send"]);
    // malformed row surfaces as a tool_call with null name
    const malformed = rows.find((r) => r.data && r.data.name === null);
    assert.ok(malformed, "malformed row should surface as a tool_call with null name");
    assert.equal(malformed.kind, "tool_call");
    assert.equal(malformed.session, "ses_6");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("oc events() skips the db before querying it (skip predicate)", () => {
  const home = makeTmpHome();
  try {
    const db = writeOcDb(home, [
      "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, time_created INTEGER, time_updated INTEGER, directory TEXT);",
      "CREATE TABLE session_message (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, type TEXT, data TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER);",
      "INSERT INTO session_v2 VALUES ('ses_7','t',1700000000000,1700000300000,'/r');",
      sessionMessageSql("ses_7", [["m1", "user", { text: "p" }, 1700000100000]]),
    ]);
    const all = withEnv("HOME", home, () => Array.from(events()));
    assert.equal(all.length, 1);
    // A valid db yields rows, but skip(dbPath) gates before any query is run.
    const skipped = withEnv("HOME", home, () => Array.from(events({ skip: (p) => p === db })));
    assert.deepEqual(skipped, []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("oc events() window filter and missing source", () => {
  const home = makeTmpHome();
  try {
    writeOcDb(home, [
      "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, time_created INTEGER, time_updated INTEGER, directory TEXT);",
      "CREATE TABLE session_message (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, type TEXT, data TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER);",
      "CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, PRIMARY KEY(message_id, ordinal));",
      "INSERT INTO session_v2 VALUES ('ses_4','t',1700000000000,1700000300000,'/r');",
      sessionMessageSql("ses_4", [["m1", "user", { text: "p" }, 1700000100000]]),
    ]);
    const before = fs.statSync(path.join(home, ".local", "share", "opencode")).mtimeMs;
    const late = withEnv("HOME", home, () => Array.from(events({ since: 1700000200000 })));
    assert.deepEqual(late, []);
    const all = withEnv("HOME", home, () => Array.from(events()));
    assert.equal(all.length, 1);
    // read-only: fixture mtimes untouched
    assert.equal(fs.statSync(path.join(home, ".local", "share", "opencode")).mtimeMs, before);
    // missing source dir -> nothing, no throw
    const gone = makeTmpHome();
    try { assert.deepEqual(withEnv("HOME", gone, () => Array.from(events())), []); }
    finally { rmSync(gone, { recursive: true, force: true }); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});
