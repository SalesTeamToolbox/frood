// Shared round-cap rule: one source of truth for board.mjs and desk.mjs.
// No side effects, no I/O — safe to import from either module without running a CLI.
// A ticket's counted-round cap is its optional max_rounds (integer 1..5) or ROUND_CAP,
// plus the sum of this lap's extensions[].rounds (each extension grants 1..2 extra counted rounds).
// Laps: every reopen starts a new lap; lapIndex is the number of reopens, lapFloor is the
// after_round of the last reopen (rounds at n <= floor belong to an earlier lap).
// Each extension is stamped `lap: lapIndex(t)` at grant time; roundCap sums only the current lap's.
// EXTEND_CAP counts ALL extensions on the ticket (per ticket, not per lap), so spend stays bounded.

export const ROUND_CAP = 3; // counted rounds 1..3 are allowed; a 4th blocks the ticket (`rounds_exhausted`)
export const EXTEND_CAP = 2; // at most 2 extensions per ticket

// Index of the current lap: one per `reopen` (design). A ticket never reopened is lap 0.
export function lapIndex(t) {
  return Array.isArray(t?.reopens) ? t.reopens.length : 0;
}

// Round number where the current lap began: 0 means "from the first round".
export function lapFloor(t) {
  const reopens = Array.isArray(t?.reopens) ? t.reopens : [];
  return reopens.length ? Number(reopens[reopens.length - 1].after_round) || 0 : 0;
}

// Counted rounds in the current lap: counted: true with n > floor.
// Counted rounds never reset — `release`, `unblock`, `egm reopen` keep `rounds` (major 2).
export function lapCounted(t) {
  const floor = lapFloor(t);
  return (Array.isArray(t?.rounds) ? t.rounds : []).filter((r) => r.counted && Number(r.n) > floor).length;
}

// The ticket's cap for counted rounds in this lap: max_rounds (1..5) else ROUND_CAP,
// plus the sum of this lap's extensions[].rounds. Extensions from earlier laps do not count.
export function roundCap(t) {
  const max = Number.isInteger(t?.max_rounds) && t.max_rounds >= 1 && t.max_rounds <= 5 ? t.max_rounds : ROUND_CAP;
  const lap = lapIndex(t);
  const extra = (Array.isArray(t?.extensions) ? t.extensions : [])
    .filter((e) => Number(e.lap) === lap)
    .reduce((sum, e) => sum + (Number.isInteger(e.rounds) ? e.rounds : 0), 0);
  return max + extra;
}
