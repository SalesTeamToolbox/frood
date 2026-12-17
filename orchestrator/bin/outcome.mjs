// Outcome words for an oc-worker receipt. board.mjs imports these from here (the copy is collapsed), plus two
// rules for the desk: model-not-allowed/unresolvable receipts and non-question BLOCKED lines.

// oc-worker receipts have no `status` field (design B1): the outcome is these rules, in this order.
export function workerStatusLine(r) {
  const v = String(r?.verdict ?? "").trim();
  if (/^RESULT:/.test(v)) return v; // the verdict wins when it is the status line
  return String(r?.first_line ?? "").trim();
}

export function workerOutcome(r) {
  if (r.exit === "timeout" || r.exit === "stalled") return r.landed ? "done" : "timeout";
  // A lone cc reader that gave up waiting for its ccread slot ran nothing either: same outcome as no healthy pool.
  if (r.exit === "no-healthy-pool" || r.exit === "cc-slot-timeout") return "no_pool";
  if (r.exit === "model-not-allowed" || r.exit === "model-unresolvable") return "not_allowed";
  // A missing `out` is as good as a null one: no final message was saved.
  if (r.exit === 0 && (r.out === null || r.out === undefined)) return "no_output";
  const line = workerStatusLine(r);
  if (r.exit === 0 && line.startsWith("RESULT: DONE")) return "done";
  if (line.startsWith("RESULT: BLOCKED: question")) return "blocked_question";
  if (line.startsWith("RESULT: BLOCKED:")) return "blocked";
  // Critic receipts carry `VERDICT: APPROVED | CHANGES_REQUESTED` as verdict and/or first_line
  // (workerStatusLine passes first_line through when the verdict is not a RESULT: line). Map them
  // to done / changes_requested instead of falling through to "error". Worker mappings (RESULT: ...)
  // are unchanged above. The exit === 0 gate mirrors the RESULT: DONE rule above: a run that exited
  // non-zero never maps to done, even when its captured output carries a VERDICT line — a
  // fence-rejected (escaped) run whose output happens to contain "VERDICT: APPROVED" must stay
  // "error" (worktree-fence e2e: --stream run-done outcome is not done when escape detected).
  const criticLine = String(r?.verdict ?? "").trim() || String(r?.first_line ?? "").trim();
  if (r.exit === 0 && criticLine.startsWith("VERDICT: APPROVED")) return "done";
  if (r.exit === 0 && criticLine.startsWith("VERDICT: CHANGES_REQUESTED")) return "changes_requested";
  return "error";
}
