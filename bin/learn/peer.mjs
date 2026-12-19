// ---------------------------------------------------------------------------
// Peer-mail mailbox reader — new (beside readPeerMailEvents, which stays in
// bin/frood-learn.mjs untouched; its callers are the old phase-1 lenses).
// Called by nothing in frood-learn (M1c will use it).
// Also exports the sweep `events()` generator (M1b, plan § Schemas).
// ---------------------------------------------------------------------------

import { dbQuery } from "./sqlite.mjs";
import { mailboxDb } from "./paths.mjs";
import { isoToMs, msBound } from "./util.mjs";

// Read the peers table: one row per known peer session (for M1c identity).
export function peers(dbPath = mailboxDb()) {
  const rows = dbQuery(dbPath, "SELECT json_group_array(json_object('session_id', session_id, 'harness', harness, 'title', title, 'directory', directory, 'branch', branch, 'first_seen', first_seen, 'last_seen', last_seen)) FROM peers");
  if (!rows) return [];
  return rows;
}

// Read the messages table, optionally windowed on ts, with harness resolved
// from peers (claude -> claude-code, else as-is). data carries only to/status
// (never subject or body).
export function readPeerMailMessages({ since = null, until = null, dbPath = mailboxDb() } = {}) {
  const sinceMs = msBound(since);
  const untilMs = msBound(until);
  const conds = [];
  if (sinceMs != null) conds.push(`m.ts >= ${sinceMs}`);
  if (untilMs != null) conds.push(`m.ts <= ${untilMs}`);
  let sql = `SELECT json_group_array(json_object('id', m.id, 'ts', m.ts, 'from_session', m.from_session, 'to_session', m.to_session, 'status', m.status, 'harness', p.harness))
FROM messages m LEFT JOIN peers p ON p.session_id = m.from_session`;
  if (conds.length) sql += " WHERE " + conds.join(" AND ");
  sql += " ORDER BY m.ts";
  const rows = dbQuery(dbPath, sql);
  if (!rows) return [];
  const out = [];
  for (const row of rows) {
    const atMs = Number(row.ts);
    if ((sinceMs != null && atMs < sinceMs) || (untilMs != null && atMs > untilMs)) continue;
    let harness = row.harness;
    if (harness === "claude") harness = "claude-code";
    out.push({
      id: row.id,
      ts: row.ts,
      at: new Date(atMs).toISOString(),
      from_session: row.from_session,
      to_session: row.to_session,
      status: row.status,
      harness,
    });
  }
  return out;
}

// Latency from send->ack timestamps plus inbox state for a set of messages.
// Today's mailbox schema carries one `ts` per message (the send) and no separate
// ack time, so send->ack latency cannot be derived; latencies stays empty and the
// caller falls back to reporting unread/read-not-acked/acked counts instead.
export function peerLatencyAndInbox(messages = []) {
  let unread = 0, readUnacked = 0, acked = 0;
  for (const m of messages) {
    switch (m.status) {
      case "unread": unread++; break;
      case "read": readUnacked++; break;
      case "acked": acked++; break;
    }
  }
  return { latencies: [], unread, readUnacked, acked };
}

// Time-window sweep over the peer-mail mailbox. messages rows with ts in the
// window -> peer_send rows:
//   {at, source:"peer", session, harness, repo:null, stream:null, kind:"peer_send",
//    data:{to, status}, ref:{db, table:"messages", id}}
// session = from_session; harness from peers.harness (claude -> claude-code,
// else as-is). data never carries subject or body.
export function* events({ since = null, until = null, dbPath = mailboxDb(), skip = () => false } = {}) {
  if (skip(dbPath)) return;
  for (const row of readPeerMailMessages({ since, until, dbPath })) {
    yield {
      at: row.at,
      source: "peer",
      session: row.from_session,
      harness: row.harness,
      repo: null,
      stream: null,
      kind: "peer_send",
      data: { to: row.to_session, status: row.status },
      ref: { db: dbPath, table: "messages", id: row.id },
    };
  }
}
