// ---------------------------------------------------------------------------
// OpenCode readers — moved from bin/frood-learn.mjs (bodies unchanged except
// path resolution, which is now lazy via paths.opencodeDb(), and the direct
// sqlite3 spawns, which now go through sqlite.dbQuery).
// Also exports the sweep `events()` generator (M1b, plan § Schemas).
// ---------------------------------------------------------------------------

import fs from "fs";
import path from "path";
import { dbQuery } from "./sqlite.mjs";
import { opencodeDb } from "./paths.mjs";
import { isoToMs, msBound } from "./util.mjs";

// Existence of opencode.db is checked once per run (the check ran on every
// OpenCode child before, printing "not found" once per child). The db itself is
// never copied: it is shared by every OpenCode session and would leak other
// sessions' transcripts.
let openCodeDbChecked = null;
function openCodeDbAvailable() {
  if (openCodeDbChecked === null) {
    openCodeDbChecked = fs.existsSync(opencodeDb());
    if (!openCodeDbChecked) console.error(`OpenCode database not found at ${opencodeDb()}`);
  }
  return openCodeDbChecked;
}

export function readOpenCodeSession(sessionId) {
  if (!openCodeDbAvailable()) return null;

  const dbPath = opencodeDb();

  // Get session info - use JSON output mode
  const sessionQuery = `
    SELECT json_group_array(json_object(
      'id', id,
      'title', title,
      'time_created', time_created,
      'time_updated', time_updated
    )) FROM session_v2 WHERE id = '${sessionId.replace(/'/g, "''")}'
  `;
  const sessionResult = dbQuery(dbPath, sessionQuery);
  if (!sessionResult || !sessionResult.length) {
    return null;
  }
  const session = sessionResult[0];

  // Get messages - use JSON output to avoid pipe separator issues
  const messagesQuery = `
    SELECT json_group_array(json_object(
      'type', type,
      'data', data,
      'time_created', time_created
    )) FROM session_message WHERE session_id = '${sessionId.replace(/'/g, "''")}' ORDER BY seq
  `;
  const messagesResult = dbQuery(dbPath, messagesQuery);
  if (!messagesResult || !messagesResult.length) {
    session.messages = [];
    return session;
  }
  session.messages = messagesResult.map((m) => ({
    type: m.type,
    data: JSON.parse(m.data),
    time_created: m.time_created,
  }));

  return session;
}

// First session_message at/after fromMs; returns its time_created (ms) or null.
export function sessionFirstMessageAtOrAfter(sessionId, fromMs) {
  const dbPath = opencodeDb();
  const safe = sessionId.replace(/'/g, "''");
  const sql = `SELECT json_group_array(json_object('time_created', time_created)) FROM session_message WHERE session_id = '${safe}' AND time_created >= ${fromMs} ORDER BY seq LIMIT 1`;
  const rows = dbQuery(dbPath, sql);
  if (!rows || !rows.length) return null;
  return Number(rows[0].time_created);
}

// Tool session_part rows for a session in (fromMs, toMs]; parsed data.
export function sessionToolParts(sessionId, fromMs, toMs) {
  const dbPath = opencodeDb();
  const safe = sessionId.replace(/'/g, "''");
  const upper = toMs ? `AND time_updated <= ${toMs}` : "";
  const sql = `SELECT json_group_array(json_object('message_id', message_id, 'ordinal', ordinal, 'data', data, 'time_created', time_created, 'time_updated', time_updated)) FROM session_part WHERE session_id = '${safe}' AND type = 'tool' AND time_updated > ${fromMs} ${upper} ORDER BY time_updated`;
  const rows = dbQuery(dbPath, sql);
  if (!rows || !rows.length) return [];
  return rows.map((r) => {
    let data = null;
    try { data = JSON.parse(r.data); } catch {}
    return { message_id: r.message_id, ordinal: r.ordinal, time_created: r.time_created, time_updated: r.time_updated, data };
  });
}

// Tool names whose session_part data names a peer-mail tool call.
const PEER_TOOL_SUFFIXES = ["peer_send", "peer_inbox", "peer_ack"];

// Time-window sweep over OpenCode sessions. Yields Event rows exactly per the
// plan schema (§ Schemas):
//   {at, source:"oc", session, harness:"opencode", repo, stream:null, kind, data, ref:{db, table, id}}
// `data` never carries message text or tool inputs (privacy).
// Bounds `time_created`/`time_updated` on the session_message_time_created_idx
// index with LIMIT 200000; never throws; a missing db yields nothing.
export function* events({ since = null, until = null } = {}) {
  const dbPath = opencodeDb();
  const sinceMs = msBound(since);
  const untilMs = msBound(until);

  const inWindow = (atMs) => {
    if (sinceMs != null && atMs < sinceMs) return false;
    if (untilMs != null && atMs > untilMs) return false;
    return true;
  };

  // session_message rows (bounded on time_created) joined to session_v2 for the
  // session's directory -> repo. user messages -> prompt rows.
  try {
    let sql = `SELECT json_group_array(json_object('id', m.id, 'session_id', m.session_id, 'type', m.type, 'data', m.data, 'time_created', m.time_created, 'directory', v.directory))
FROM session_message m JOIN session_v2 v ON v.id = m.session_id`;
    const conds = [];
    if (sinceMs != null) conds.push(`m.time_created >= ${sinceMs}`);
    if (untilMs != null) conds.push(`m.time_created <= ${untilMs}`);
    if (conds.length) sql += " WHERE " + conds.join(" AND ");
    sql += " ORDER BY m.time_created LIMIT 200000";
    const rows = dbQuery(dbPath, sql);
    if (rows) {
      for (const row of rows) {
        const atMs = Number(row.time_created);
        if (!inWindow(atMs)) continue;
        if (row.type !== "user") continue;
        yield {
          at: new Date(atMs).toISOString(),
          source: "oc",
          session: row.session_id,
          harness: "opencode",
          repo: row.directory || null,
          stream: null,
          kind: "prompt",
          data: {},
          ref: { db: dbPath, table: "session_message", id: String(row.id) },
        };
      }
    }
  } catch {}

  // session_part tool rows (bounded on time_updated) joined to session_v2.
  // tool_call rows, or peer_send/peer_inbox/peer_ack when the tool name ends
  // with those.
  try {
    let sql = `SELECT json_group_array(json_object('message_id', p.message_id, 'session_id', p.session_id, 'ordinal', p.ordinal, 'type', p.type, 'data', p.data, 'time_created', p.time_created, 'time_updated', p.time_updated, 'directory', v.directory))
FROM session_part p JOIN session_v2 v ON v.id = p.session_id`;
    const conds = ["p.type = 'tool'"];
    if (sinceMs != null) conds.push(`p.time_updated >= ${sinceMs}`);
    if (untilMs != null) conds.push(`p.time_updated <= ${untilMs}`);
    sql += " WHERE " + conds.join(" AND ");
    sql += " ORDER BY p.time_updated LIMIT 200000";
    const rows = dbQuery(dbPath, sql);
    if (rows) {
      for (const row of rows) {
        const atMs = Number(row.time_updated);
        if (!inWindow(atMs)) continue;
        let data = null;
        try { data = JSON.parse(row.data); } catch {}
        const name = data && typeof data === "object" && typeof data.name === "string" ? data.name : null;
        let kind = "tool_call";
        for (const suffix of PEER_TOOL_SUFFIXES) {
          if (name && name.endsWith(suffix)) { kind = suffix; break; }
        }
        yield {
          at: new Date(atMs).toISOString(),
          source: "oc",
          session: row.session_id,
          harness: "opencode",
          repo: row.directory || null,
          stream: null,
          kind,
          data: { name },
          ref: { db: dbPath, table: "session_part", id: `${row.message_id}:${row.ordinal}` },
        };
      }
    }
  } catch {}
}
