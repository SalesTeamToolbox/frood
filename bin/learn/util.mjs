// ---------------------------------------------------------------------------
// Shared small utilities for bin/learn/*.mjs
// ---------------------------------------------------------------------------

import path from "path";

// Coerce a timestamp string to epoch ms, or null when it is not a valid time.
// Moved here from bin/frood-learn.mjs:1591 (one definition, imported back).
export function isoToMs(s) {
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d.getTime();
}

// Coerce a since/until bound (ISO string or epoch ms) to epoch ms, or null for
// "no bound". Invalid input -> null (no filter).
export function msBound(v) {
  if (v == null) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  return isoToMs(v);
}

// The run directories a stream's events wrote to: every event's `out` sits in
// its ticket's run dir, wherever that repo lives. Used by the board-integrity
// and receipts readers (moved from bin/frood-learn.mjs with them).
export function streamRunDirs(events) {
  const dirs = new Set();
  for (const e of events || []) {
    if (e && e.out) dirs.add(path.dirname(e.out));
  }
  return [...dirs];
}
