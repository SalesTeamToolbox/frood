#!/usr/bin/env node
/**
 * peer-mail identity + inbox hook (Claude Code and Codex SessionStart + UserPromptSubmit).
 * Managed in the Frood repo's orchestrator/ directory ({{ORCH_REPO}}/hooks) — edit there, then install.
 *
 * A Claude Code session has no env var with its id, so this hook reads the hook payload's
 * session_id (== the transcript filename, which is how peer-mail addresses this session) and
 * injects it as `peer-mail id`. It also opens the mailbox READ-ONLY and lists unread subjects,
 * so mail is seen at start without relying on the model remembering to poll.
 *
 * SessionStart lists unread mail whose subject is not a `notice:` (those are relayed to
 * `notices.jsonl` by peer-mail-wake.js and never wake), and appends a single
 * `(+N notices in notices.jsonl)` line when any notices were skipped. UserPromptSubmit lists
 * unread non-notice mail only and never prints the notices count line.
 *
 * The session is also registered so other sessions can address it. On SessionStart the hook
 * opens the mailbox READ-WRITE and upserts the `peers` row with the same semantics as
 * opencode-peer-mail `registerPeer` — first_seen kept, last_seen = now, harness from transcript_path,
 * directory = payload cwd else the existing row's directory (kept when cwd is missing),
 * branch = `git -C <cwd> rev-parse --abbrev-ref HEAD` (2 s timeout, else the existing row's
 * branch else ""), title kept when an existing row has one, else "". The db and the `peers`
 * never created by this hook: a missing db or missing table means no write. On UserPromptSubmit
 * the hook refreshes last_seen for the id, inserting the row if it is missing, so a session
 * that started before this change ships becomes addressable on its next prompt. Registration
 * never changes the hook's output.
 *
 * Never breaks a prompt: the registration write path is inside try/catch and the hook always
 * exits 0. Total extra work stays under 3 s worst case: the git wait (≤ 2 s) and the db busy
 * wait (≤ 2 s) would otherwise stack, so both are clamped to what is left of WRITE_BUDGET_MS.
 */
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

// A subject is a notice when it starts with `notice:` — case-insensitive, optional leading
// whitespace. Mirrors peer-mail-wake.js's NOTICE_PREFIX so both hooks agree on what is a notice.
const NOTICE_WHERE = "LTRIM(subject, ' '||char(9)||char(10)||char(13)) NOT LIKE 'notice:%'";
const NOTICE_LIKE = "LTRIM(subject, ' '||char(9)||char(10)||char(13)) LIKE 'notice:%'";

const DB_BUSY_TIMEOUT_MS = 2000;
const GIT_TIMEOUT_MS = 2000;
const WRITE_BUDGET_MS = 2500; // wall-clock cap on everything the registration path adds

/** A wait inside the write path, clamped to what is left of the write budget. */
function busyFor(deadline) {
  return Math.max(0, Math.min(DB_BUSY_TIMEOUT_MS, deadline - Date.now()));
}

function harnessFor(transcript) {
  if (typeof transcript !== "string" || !transcript) return "claude";
  const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const relative = path.relative(home, transcript);
  return relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)
    ? "codex" : "claude";
}

function mailboxDb() {
  return (process.env.PEER_MAIL_DB || "").trim() ||
    path.join(os.homedir(), ".local", "share", "opencode-peer-mail", "mailbox.db");
}

function openReadOnly() {
  if (!fs.existsSync(mailboxDb())) return null;
  process.emitWarning = () => {}; // node:sqlite prints an ExperimentalWarning otherwise
  const { DatabaseSync } = require("node:sqlite");
  return new DatabaseSync(mailboxDb(), { readOnly: true });
}

// Unread non-notice messages addressed to this session (notices are excluded before the LIMIT).
function unreadFor(id) {
  const db = openReadOnly();
  if (!db) return [];
  try {
    return db
      .prepare(
        `SELECT id, from_title, subject FROM messages WHERE to_session = ? AND status = 'unread' AND expires_at > ? AND ${NOTICE_WHERE} ORDER BY ts DESC LIMIT 6`,
      )
      .all(id, Date.now());
  } finally {
    db.close();
  }
}

// Count of unread notice messages addressed to this session.
function noticeCount(id) {
  const db = openReadOnly();
  if (!db) return 0;
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n FROM messages WHERE to_session = ? AND status = 'unread' AND expires_at > ? AND ${NOTICE_LIKE}`,
      )
      .get(id, Date.now());
    return Number((row && row.n) ?? 0);
  } catch {
    return 0;
  } finally {
    db.close();
  }
}

function noticeFor(id) {
  try {
    const rows = unreadFor(id);
    if (!rows.length) return null;
    let ctx = `peer-mail: ${rows.length >= 6 ? "6+" : rows.length} unread message(s) — read with peer_read { for_session_id, id }:`;
    for (const r of rows) ctx += `\n- ${r.id} from ${r.from_title || "?"}: ${r.subject}`;
    return ctx;
  } catch {
    return null;
  }
}

function gitBranch(cwd, deadline) {
  if (typeof cwd !== "string" || !cwd) return "";
  const budget = Math.min(GIT_TIMEOUT_MS, deadline - Date.now());
  if (budget <= 0) return "";
  try {
    const { execFileSync } = require("node:child_process");
    return String(
      execFileSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], {
        encoding: "utf8",
        timeout: budget,
        windowsHide: true,
        // a non-git cwd must print nothing to the hook's stderr
        stdio: ["ignore", "pipe", "ignore"],
      }),
    ).trim() || "";
  } catch {
    return "";
  }
}

/** Open the mailbox read-write only when it already exists and has a `peers` table, then run `fn`.
 * Never creates the db or the table; every error is swallowed so a prompt is never delayed. */
function withPeersDb(fn) {
  const dbPath = mailboxDb();
  if (!fs.existsSync(dbPath)) return; // missing db: no write, and never create it
  process.emitWarning = () => {}; // node:sqlite prints an ExperimentalWarning otherwise
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath); // read-write
  const deadline = Date.now() + WRITE_BUDGET_MS;
  try {
    db.exec(`PRAGMA busy_timeout = ${busyFor(deadline)};`);
    const hasPeers = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'peers'")
      .get();
    if (!hasPeers) return; // table missing: no write, never create it
    fn(db, deadline);
  } catch {
    // never break a prompt: swallow every write-path error
  } finally {
    db.close();
  }
}

/** Build a peers row for `id` (registerPeer semantics): first_seen and title are kept from an
 * existing row; directory and branch fall back to the existing row's values when the new ones
 * are empty (cwd missing or git fails), so an earlier `peer_register` or SessionStart is not
 * overwritten by a later hook run with no cwd. */
function buildPeerRow(db, id, cwd, harness, deadline) {
  const now = Date.now();
  const existing = db.prepare("SELECT * FROM peers WHERE session_id = ?").get(id);
  const directory = (typeof cwd === "string" && cwd) || existing?.directory || "";
  const newBranch = directory ? gitBranch(directory, deadline) : "";
  const branch = newBranch || existing?.branch || "";
  return {
    session_id: id,
    harness,
    title: existing && existing.title ? existing.title : "",
    directory,
    branch,
    first_seen: existing ? existing.first_seen : now,
    last_seen: now,
  };
}

/** Write a full peers row (insert, or upsert refreshing last_seen on conflict). */
function writePeerRow(db, deadline, row) {
  db.exec(`PRAGMA busy_timeout = ${busyFor(deadline)};`);
  db.prepare(
    `INSERT INTO peers (session_id, harness, title, directory, branch, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       harness = excluded.harness, title = excluded.title,
       directory = excluded.directory, branch = excluded.branch,
       last_seen = excluded.last_seen`,
  ).run(row.session_id, row.harness, row.title, row.directory, row.branch, row.first_seen, row.last_seen);
}

/** Upsert a peer row (SessionStart): registerPeer semantics — first_seen kept, last_seen refreshed. */
function upsertPeer(id, cwd, harness) {
  withPeersDb((db, deadline) => {
    writePeerRow(db, deadline, buildPeerRow(db, id, cwd, harness, deadline));
  });
}

/** Refresh last_seen for an id; insert the full row when it is missing (same fields as SessionStart).
 * An existing row is touched only on last_seen. */
function refreshPeer(id, cwd, harness) {
  withPeersDb((db, deadline) => {
    const existing = db.prepare("SELECT * FROM peers WHERE session_id = ?").get(id);
    if (existing) {
      db.exec(`PRAGMA busy_timeout = ${busyFor(deadline)};`);
      db.prepare("UPDATE peers SET last_seen = ? WHERE session_id = ?").run(Date.now(), id);
      return;
    }
    writePeerRow(db, deadline, buildPeerRow(db, id, cwd, harness, deadline));
  });
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (raw += d));
process.stdin.on("end", () => {
  try {
    const payload = JSON.parse(raw || "{}");
    const event = payload && typeof payload === "object" ? payload.hook_event_name : null;
    const id = payload && typeof payload.session_id === "string" ? payload.session_id : null;
    if (typeof id !== "string" || !id) process.exit(0);
    const cwd = typeof payload.cwd === "string" ? payload.cwd : "";
    const harness = harnessFor(payload.transcript_path);

    if (event === "UserPromptSubmit") {
      try {
        refreshPeer(id, cwd, harness);
      } catch {
        // never break a prompt
      }
      const ctx = noticeFor(id);
      if (ctx) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: ctx } }));
      process.exit(0);
      return;
    }

    // SessionStart: register presence (never changes output), then the id line, unread
    // non-notice mail, plus a single notices count line when any notices were skipped
    // (printed here, never at UserPromptSubmit).
    try {
      upsertPeer(id, cwd, harness);
    } catch {
      // never break session start
    }
    let ctx =
      `peer-mail: your session id for the peer_* messaging tools is ${id}. ` +
      `Pass it as from_session_id / for_session_id; other sessions address you by it ([${harness}] in peer_sessions).`;
    try {
      const rows = unreadFor(id);
      const notices = noticeCount(id);
      if (rows.length) {
        ctx += ` You have ${rows.length >= 6 ? "6+" : rows.length} unread message(s) — read with peer_read { for_session_id, id }:` +
          rows.map((r) => `\n- ${r.id} from ${r.from_title || "?"}: ${r.subject}`).join("");
      } else ctx += " Inbox: no unread messages.";
      if (notices > 0) ctx += `\n(+${notices} notices in notices.jsonl)`;
    } catch {
      ctx += " (Could not read the mailbox — check peer_inbox.)";
    }
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ctx } }));
  } catch {
    // never break session start or a prompt
  }
  process.exit(0);
});
