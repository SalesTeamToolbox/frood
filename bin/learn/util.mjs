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

// ---------------------------------------------------------------------------
// Opt-in per-phase trace for sweep performance tuning.
//
// With LEARN_PERF_TRACE=1 each call prints one stderr line:
//   perf: <phase> rss=<MB> heapUsed=<MB> rows=<n> ms=<n>
// Numbers only, never row content. Off by default (no output change).
// ms is relative to module load (process start for the CLI).
// ---------------------------------------------------------------------------
const SWEEP_TRACE = process.env.LEARN_PERF_TRACE === "1";
const SWEEP_T0 = Date.now();

export function sweepTrace(phase, rows) {
  if (!SWEEP_TRACE) return;
  const m = process.memoryUsage();
  console.error(
    `perf: ${phase} rss=${Math.round(m.rss / 1048576)} heapUsed=${Math.round(m.heapUsed / 1048576)} rows=${rows == null ? "-" : rows} ms=${Date.now() - SWEEP_T0}`
  );
}
