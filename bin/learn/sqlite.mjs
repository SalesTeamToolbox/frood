// ---------------------------------------------------------------------------
// Read-only sqlite access for bin/learn/*.mjs.
// ---------------------------------------------------------------------------

import fs from "fs";
import { spawnSync } from "child_process";
import path from "path";

// Percent-encode `?` and `#` (but not `/`) so a HOME containing either yields a
// valid file: URI instead of a broken one that sqlite3 silently fails on.
function encodeDbPath(dbPath) {
  return path.resolve(dbPath).replace(/\?/g, "%3F").replace(/#/g, "%23");
}

// Query a sqlite database read-only and return the parsed JSON array, or null
// (missing db, non-zero exit, unparsable output, or an oversized result — never
// throws).
//
// `sqlite3 -readonly -cmd ".timeout 5000" "file:<abs path>?mode=ro" <sql>`:
// -readonly  : the db file is never written (no -wal/-shm side effects),
// mode=ro    : the URI opens it read-only even if permissions allow write,
// -cmd .timeout : wait up to 5 s for a lock instead of failing immediately.
// maxBuffer 256 MiB: a wide time window can return aggregates far above Node's
// 1 MiB default, which otherwise turns into status 1 (ENOBUFS) and a silent
// null — the exact "real rows silently skipped" class this helper must avoid.
// Never immutable=1: we want to see writes committed by other processes.
// The exact spawn dbQuery makes, as [cmd, argv, opts] (pure; tests inspect it).
export function dbQueryArgs(dbPath, sql) {
  return [
    "sqlite3",
    ["-readonly", "-cmd", ".timeout 5000", `file:${encodeDbPath(dbPath)}?mode=ro`, sql],
    { encoding: "utf8", timeout: 30000, maxBuffer: 256 * 1024 * 1024 },
  ];
}

export function dbQuery(dbPath, sql) {
  if (!fs.existsSync(dbPath)) return null;
  const result = spawnSync(...dbQueryArgs(dbPath, sql));
  if (result.status !== 0) return null;
  const out = result.stdout.trim();
  if (!out || out === "[]") return null;
  try { return JSON.parse(out); } catch { return null; }
}
