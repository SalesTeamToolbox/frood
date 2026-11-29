// ---------------------------------------------------------------------------
// Read-only sqlite access for bin/learn/*.mjs.
// ---------------------------------------------------------------------------

import { spawnSync } from "child_process";
import path from "path";

// Query a sqlite database read-only and return the parsed JSON array, or null
// (missing db, non-zero exit, or unparsable output — never throws).
//
// `sqlite3 -readonly -cmd ".timeout 5000" "file:<abs path>?mode=ro" <sql>`:
// -readonly  : the db file is never written (no -wal/-shm side effects),
// mode=ro    : the URI opens it read-only even if permissions allow write,
// -cmd .timeout : wait up to 5 s for a lock instead of failing immediately.
// The immutable URI flag is never set: we want to see writes committed by
// other processes.
export function dbQuery(dbPath, sql) {
  const result = spawnSync(
    "sqlite3",
    ["-readonly", "-cmd", ".timeout 5000", `file:${path.resolve(dbPath)}?mode=ro`, sql],
    { encoding: "utf8", timeout: 30000 },
  );
  if (result.status !== 0) return null;
  const out = result.stdout.trim();
  if (!out || out === "[]") return null;
  try { return JSON.parse(out); } catch { return null; }
}
