import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const hook = path.resolve(import.meta.dirname, "../hooks/peer-mail-session-id.js");
const id = "01900000-1111-7222-8333-444444444444";

function fixture(t, custom = false) {
  const home = mkdtempSync(path.join(tmpdir(), "peer-id-"));
  const mailbox = path.join(home, "mailbox.db");
  const db = new DatabaseSync(mailbox);
  t.after(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  db.exec(`
    CREATE TABLE peers(session_id TEXT PRIMARY KEY, harness TEXT, title TEXT, directory TEXT,
                       branch TEXT, first_seen INTEGER, last_seen INTEGER);
    CREATE TABLE messages(id TEXT, from_title TEXT, subject TEXT, to_session TEXT,
                          status TEXT, expires_at INTEGER, ts INTEGER);
  `);
  const env = { ...process.env, HOME: home, USERPROFILE: home, PEER_MAIL_DB: mailbox };
  if (custom) env.CODEX_HOME = path.join(home, "custom");
  else delete env.CODEX_HOME;
  const transcript = path.join(env.CODEX_HOME || path.join(home, ".codex"),
    "sessions", "2026", "12", "19", `rollout-2026-12-19T00-00-00-${id}.jsonl`);
  function run(event, transcript_path) {
    const payload = {
      cwd: home, hook_event_name: event, model: "test", permission_mode: "default",
      session_id: id, source: "startup", transcript_path,
      ...(event === "UserPromptSubmit" ? { prompt: "hello", turn_id: "turn" } : {}),
    };
    // File-backed stdin/stdout also work where Node cannot create socket pairs.
    const input = path.join(home, "payload.json");
    const output = path.join(home, "context.json");
    writeFileSync(input, JSON.stringify(payload));
    const stdin = openSync(input, "r");
    const stdout = openSync(output, "w");
    try {
      const result = spawnSync(process.execPath, [hook], {
        stdio: [stdin, stdout, "inherit"], env, timeout: 10000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0);
    } finally {
      closeSync(stdin);
      closeSync(stdout);
    }
    return readFileSync(output, "utf8");
  }
  return { home, transcript, db, run, row: () => db.prepare("SELECT * FROM peers WHERE session_id = ?").get(id) };
}

for (const custom of [false, true]) {
  test(`SessionStart uses ${custom ? "custom" : "default"} Codex home and preserves Claude output`, t => {
    const { home, transcript, run, row } = fixture(t, custom);
    for (const [file, harness] of [
      [transcript, "codex"],
      [path.join(home, ".claude", "projects", id + ".jsonl"), "claude"],
      [path.join(home, ".codex-other", "session.jsonl"), "claude"],
      [transcript + "/../../../../../../outside.jsonl", "claude"],
      [undefined, "claude"],
      [path.join(home, ".codex", "session.jsonl"), custom ? "claude" : "codex"],
    ]) {
      assert.equal(run("SessionStart", file), JSON.stringify({ hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: `peer-mail: your session id for the peer_* messaging tools is ${id}. ` +
          `Pass it as from_session_id / for_session_id; other sessions address you by it ([${harness}] in peer_sessions). Inbox: no unread messages.`,
      } }));
      assert.equal(row().harness, harness);
    }
  });
}

test("Codex receives unread mail addressed to its injected id on both events", t => {
  const { transcript, db, run } = fixture(t);
  db.prepare("INSERT INTO messages VALUES ('m1', 'desk', 'desk: ready', ?, 'unread', ?, 1)")
    .run(id, Date.now() + 60000);
  for (const event of ["SessionStart", "UserPromptSubmit"]) {
    const { hookSpecificOutput } = JSON.parse(run(event, transcript));
    assert.equal(hookSpecificOutput.hookEventName, event);
    assert.match(hookSpecificOutput.additionalContext, /m1 from desk: desk: ready/);
  }
});

test("UserPromptSubmit registers a missing Codex peer and silently refreshes it", t => {
  const { transcript, db, run, row } = fixture(t, true);
  assert.equal(run("UserPromptSubmit", transcript), "");
  assert.equal(row().harness, "codex");
  db.exec("UPDATE peers SET last_seen = 0, title = 'active'");
  const before = row();
  assert.equal(run("UserPromptSubmit", transcript), "");
  assert.ok(row().last_seen > 0);
  assert.deepEqual({ ...row(), last_seen: 0 }, { ...before });
});
