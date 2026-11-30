#!/usr/bin/env node
/**
 * peer-mail identity + inbox hook (Claude Code SessionStart + UserPromptSubmit).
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
 * Never breaks a prompt: any failure exits 0 with no output.
 */
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

// A subject is a notice when it starts with `notice:` — case-insensitive, optional leading
// whitespace. Mirrors peer-mail-wake.js's NOTICE_PREFIX so both hooks agree on what is a notice.
const NOTICE_WHERE = "LTRIM(subject, ' '||char(9)||char(10)||char(13)) NOT LIKE 'notice:%'";
const NOTICE_LIKE = "LTRIM(subject, ' '||char(9)||char(10)||char(13)) LIKE 'notice:%'";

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

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (raw += d));
process.stdin.on("end", () => {
  try {
    const payload = JSON.parse(raw || "{}");
    const event = payload && typeof payload === "object" ? payload.hook_event_name : null;
    const id = payload && typeof payload.session_id === "string" ? payload.session_id : null;
    if (typeof id !== "string" || !id) process.exit(0);

    if (event === "UserPromptSubmit") {
      const ctx = noticeFor(id);
      if (ctx) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: ctx } }));
      process.exit(0);
      return;
    }

    // SessionStart: id line, then unread non-notice mail, plus a single notices count line when
    // any notices were skipped (printed here, never at UserPromptSubmit).
    let ctx =
      `peer-mail: your session id for the peer_* messaging tools is ${id}. ` +
      `Pass it as from_session_id / for_session_id; other sessions address you by it ([claude] in peer_sessions).`;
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
