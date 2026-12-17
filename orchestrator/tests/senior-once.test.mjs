// One senior pass per ticket (owner rule 2026-12-11): the desk's mirror of board.mjs `ready` carry-over.
import test from "node:test";
import assert from "node:assert/strict";
import { seniorPassCarries } from "../bin/desk.mjs";

const PAT = ["ops/**"];
const pass = { verdict: "CHANGES_REQUESTED", reviewed_sha: "a1", reasons: ["guarded path: ops/release.sh"], at: "2026-12-11T10:00:00.000Z" };
const rounds = [{ counted: true, reviewed_sha: "b2", at: "2026-12-11T10:30:00.000Z", critic: { effective: "APPROVED", free: false } }];
const critic = (sha, at, extra = {}) => ({ by: "critic", free: false, reviewed_sha: sha, at, invalidated_by: null, ...extra });

test("a paid critic signoff after the pass, on a diff the pass covered, carries the senior", () => {
  const t = { rounds, senior_passes: [pass], signoffs: [critic("b2", "2026-12-11T11:00:00.000Z")] };
  assert.equal(seniorPassCarries(t, "b2", ["ops/release.sh", "bin/x.mjs"], PAT), true);
});

test("no carry: no pass, a free critic, a critic before the pass, another sha, or a guarded path the senior never saw", () => {
  const later = "2026-12-11T11:00:00.000Z";
  assert.equal(seniorPassCarries({ signoffs: [critic("b2", later)] }, "b2", ["ops/release.sh"], PAT), false);
  assert.equal(seniorPassCarries({ rounds, senior_passes: [pass], signoffs: [critic("b2", later, { free: true })] }, "b2", ["ops/release.sh"], PAT), false);
  assert.equal(seniorPassCarries({ rounds, senior_passes: [pass], signoffs: [critic("b2", "2026-12-11T09:00:00.000Z")] }, "b2", ["ops/release.sh"], PAT), false);
  assert.equal(seniorPassCarries({ rounds, senior_passes: [pass], signoffs: [critic("b2", later)] }, "c3", ["ops/release.sh"], PAT), false);
  assert.equal(seniorPassCarries({ rounds, senior_passes: [pass], signoffs: [critic("b2", later)] }, "b2", ["ops/release.sh", "ops/deploy.sh"], PAT), false);
});

test("a recorded carry cannot replace a live review", () => {
  assert.equal(seniorPassCarries({ senior: { carried: { sha: "b2" } }, signoffs: [] }, "b2", ["ops/deploy.sh"], PAT), false);
  const t = { senior_passes: [pass], signoffs: [critic("b2", "2026-12-11T11:00:00.000Z")] };
  assert.equal(seniorPassCarries(t, "b2", ["ops/release.sh"], PAT), false);
  t.rounds = [{ ...rounds[0], at: "2026-12-11T09:00:00.000Z" }];
  assert.equal(seniorPassCarries(t, "b2", ["ops/release.sh"], PAT), false);
  assert.equal(seniorPassCarries(null, "b2", [], PAT), false);
});
