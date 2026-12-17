import test from "node:test";
import assert from "node:assert/strict";
import { workerOutcome } from "../bin/outcome.mjs";

// workerOutcome: timeout/stalled with `landed` counts as done; everything else unchanged.

test("workerOutcome: timeout with landed -> done", () => {
  assert.equal(workerOutcome({ exit: "timeout", landed: { head_before: "a", head_after: "b" } }), "done");
});

test("workerOutcome: stalled with landed -> done", () => {
  assert.equal(workerOutcome({ exit: "stalled", landed: { head_before: "a", head_after: "b" } }), "done");
});

test("workerOutcome: timeout without landed stays timeout", () => {
  assert.equal(workerOutcome({ exit: "timeout" }), "timeout");
  assert.equal(workerOutcome({ exit: "timeout", landed: undefined }), "timeout");
});

test("workerOutcome: landed does not change non-timeout exits", () => {
  assert.equal(workerOutcome({ exit: 0, landed: { head_before: "a", head_after: "b" }, verdict: "RESULT: DONE", out: "/tmp/x.md" }), "done");
  assert.equal(workerOutcome({ exit: 5, landed: { head_before: "a", head_after: "b" } }), "error");
  assert.equal(workerOutcome({ exit: "no-healthy-pool", landed: { head_before: "a", head_after: "b" } }), "no_pool");
});

test("workerOutcome: existing outcomes unchanged", () => {
  assert.equal(workerOutcome({ exit: 0, verdict: "RESULT: DONE", out: "/tmp/x.md" }), "done");
  assert.equal(workerOutcome({ exit: 0, first_line: "RESULT: BLOCKED: question", out: "/tmp/x.md" }), "blocked_question");
  assert.equal(workerOutcome({ exit: 0, out: null }), "no_output");
  assert.equal(workerOutcome({ exit: "stalled" }), "timeout");
  assert.equal(workerOutcome({ exit: "timeout" }), "timeout");
});

test("workerOutcome: a lone cc reader's cc-slot-timeout is no_pool, like no-healthy-pool (cc-pacing-v2-a3b)", () => {
  assert.equal(workerOutcome({ exit: "cc-slot-timeout" }), "no_pool");
});

test("workerOutcome: critic verdicts map to done / changes_requested instead of error", () => {
  assert.equal(workerOutcome({ exit: 0, verdict: "VERDICT: APPROVED", first_line: "VERDICT: APPROVED", out: "/x" }), "done");
  assert.equal(workerOutcome({ exit: 0, verdict: "", first_line: "VERDICT: APPROVED", out: "/x" }), "done");
  assert.equal(workerOutcome({ exit: 0, verdict: "VERDICT: APPROVED", first_line: "", out: "/x" }), "done");
  assert.equal(workerOutcome({ exit: 0, verdict: "VERDICT: CHANGES_REQUESTED", first_line: "VERDICT: CHANGES_REQUESTED", out: "/x" }), "changes_requested");
  assert.equal(workerOutcome({ exit: 0, verdict: "VERDICT: CHANGES_REQUESTED", first_line: "", out: "/x" }), "changes_requested");
  assert.equal(workerOutcome({ exit: 0, verdict: "", first_line: "VERDICT: CHANGES_REQUESTED", out: "/x" }), "changes_requested");
  // A non-VERDICT critic-style receipt still falls through to error.
  assert.equal(workerOutcome({ exit: 0, verdict: "APPROVED", out: "/x" }), "error");
  assert.equal(workerOutcome({ exit: 0, first_line: "RESULT: BLOCKED: timeout after 3 min", out: "/x" }), "blocked");
});

test("workerOutcome: a VERDICT line never maps to done/changes_requested on a non-zero exit (escape fence)", () => {
  // The worktree fence rejects an escaped run with a non-zero exit even when the captured
  // output carries a VERDICT line: the exit === 0 gate must hold, like the RESULT: DONE rule.
  assert.equal(workerOutcome({ exit: 5, verdict: "VERDICT: APPROVED", first_line: "VERDICT: APPROVED", out: "/x" }), "error");
  assert.equal(workerOutcome({ exit: 5, first_line: "VERDICT: APPROVED", out: "/x" }), "error");
  assert.equal(workerOutcome({ exit: 5, verdict: "VERDICT: CHANGES_REQUESTED", out: "/x" }), "error");
  assert.equal(workerOutcome({ exit: "timeout", first_line: "VERDICT: APPROVED", out: "/x" }), "timeout");
});
