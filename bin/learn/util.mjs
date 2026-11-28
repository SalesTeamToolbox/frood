// ---------------------------------------------------------------------------
// Shared small utilities for bin/learn/*.mjs
// ---------------------------------------------------------------------------

// Coerce a timestamp string to epoch ms, or null when it is not a valid time.
// Moved here from bin/frood-learn.mjs:1591 (one definition, imported back).
export function isoToMs(s) {
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d.getTime();
}
