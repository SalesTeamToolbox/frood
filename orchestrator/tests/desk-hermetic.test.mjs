// desk-hermetic: every desk test that spawns a process or calls desk code must use a scratch
// ORCH_HOME (and ORCH_NO_NOTIFY=1) and must never write under the real home. This guard fails
// when a desk operation writes an m6a escalation row to the real-home escalations.jsonl — the
// signature of an ORCH_HOME leak (the live desk daemon never works stream m6a). Files the live
// daemon legitimately owns under the real home (go-reset-probe.json, state.json, its own
// escalation rows) are not asserted byte-identical, so concurrent live-daemon activity cannot
// flake this guard.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { check, goResetProbeTick } from "../bin/desk-check.mjs";
import { cmdResolve, readDaemonState, sweepDriven } from "../bin/desk.mjs";
import { appendAck, appendEvent, orchRoot } from "../bin/handoff.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESK_CHECK = path.join(HERE, "..", "bin", "desk-check.mjs");
const REAL_HOME = os.homedir();
const REAL_ESC = path.join(REAL_HOME, ".config", "orchestrator", "desk-daemon", "escalations.jsonl");
const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true });
});

function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-hermetic-"));
  CLEAN.push(h);
  return h;
}
const sdir = (h) => path.join(h, ".config", "orchestrator", "streams");
function mkStream(h, name = "m6a") {
  fs.mkdirSync(sdir(h), { recursive: true });
  fs.writeFileSync(
    path.join(sdir(h), `${name}.json`),
    JSON.stringify({ name, repo: "", plan: "", status: "active", next: "", done: "", waiting: "", written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null }),
  );
}
const readEsc = () => (fs.existsSync(REAL_ESC) ? fs.readFileSync(REAL_ESC, "utf8") : null);
// An m6a escalation row under the real home is the leak signature: the live daemon never works
// stream m6a, so any m6a row there came from a test that forgot ORCH_HOME.
const realEscHasM6a = () => {
  const t = readEsc();
  if (!t) return false;
  return t.split("\n").some((l) => {
    try {
      const e = JSON.parse(l);
      return e && (e.stream === "m6a" || String(e.key ?? "").includes("m6a"));
    } catch {
      return false;
    }
  });
}
// Run fn with ORCH_HOME (= h) and an optional fake clock (ORCH_NOW_MS), restored afterwards.
// Refuses if orchRoot() would resolve to the real home.
function inHome(h, now, fn) {
  if (typeof now === "function") { fn = now; now = undefined; }
  const savedHome = process.env.ORCH_HOME;
  const savedNow = process.env.ORCH_NOW_MS;
  process.env.ORCH_HOME = h;
  if (now !== undefined) process.env.ORCH_NOW_MS = String(now);
  if (path.resolve(orchRoot()) === path.resolve(REAL_HOME)) {
    if (savedHome === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = savedHome;
    if (savedNow === undefined) delete process.env.ORCH_NOW_MS;
    else process.env.ORCH_NOW_MS = savedNow;
    throw new Error("orchRoot resolved to the real home — refusing");
  }
  const restore = () => {
    if (savedHome === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = savedHome;
    if (savedNow === undefined) delete process.env.ORCH_NOW_MS;
    else process.env.ORCH_NOW_MS = savedNow;
  };
  let out;
  try {
    out = fn();
  } catch (e) {
    restore();
    throw e;
  }
  if (out && typeof out.then === "function") {
    return (async () => {
      try { return await out; } finally { restore(); }
    })();
  }
  restore();
  return out;
}
const cli = (h, args) => spawnSync(process.execPath, [DESK_CHECK, ...args], {
  env: { ...process.env, ORCH_HOME: h, ORCH_NO_NOTIFY: "1" }, encoding: "utf8", timeout: 60000,
});

test("orchRoot honors a scratch ORCH_HOME and never resolves to the real home", () => {
  const h = home();
  inHome(h, () => {
    assert.equal(orchRoot(), h);
    assert.notEqual(path.resolve(orchRoot()), path.resolve(REAL_HOME));
  });
});

test("the real home carries no m6a escalation row before the guard runs", () => {
  assert.equal(realEscHasM6a(), false, "a pre-existing real-home m6a row would make the guard unreliable");
});

test("check() under a scratch ORCH_HOME writes nothing under the real home", () => {
  const h = home();
  mkStream(h);
  inHome(h, () => appendEvent("m6a", {
    key: "run:m6a/worker-r1:done", kind: "run-done", run: "m6a/worker-r1",
    out: "/x/m6a/worker-r1.md", agent: "worker", exit: 0, outcome: "done", at: new Date().toISOString(),
  }));
  const r = inHome(h, () => check());
  assert.equal(r.code, 1, "pending event with no watcher pages under scratch home");
  assert.equal(realEscHasM6a(), false, "check() under a scratch home must not write a real-home m6a escalation");
});

test("goResetProbeTick under a scratch ORCH_HOME writes no real-home m6a escalation", () => {
  const h = home();
  const statePath = path.join(h, ".config", "orchestrator", "go-reset-probe.json");
  const MON = Date.UTC(2026, 10, 30, 0, 0, 0);
  inHome(h, () => {
    const r = goResetProbeTick({ now: MON + 60_000, limits: {}, statePath });
    assert.deepEqual(r, { ran: false, boundary: MON });
  });
  assert.equal(realEscHasM6a(), false, "goResetProbeTick under a scratch home must not write a real-home m6a escalation");
});

test("cmdResolve under a scratch ORCH_HOME writes nothing under the real home", () => {
  const h = home();
  mkStream(h);
  const code = inHome(h, () => cmdResolve({ args: ["m6a", "run:nothing:done"], note: "whatever" }));
  assert.equal(code, 2, "unknown key refused under scratch home");
  assert.equal(realEscHasM6a(), false, "cmdResolve under a scratch home must not write a real-home m6a escalation");
});

test("sweepDriven under a scratch ORCH_HOME writes no real-home driven-stall escalation", async () => {
  const h = home();
  const T0 = Date.now() + 5 * 60_000;
  const runDir = path.join(h, "reports", "t1");
  fs.mkdirSync(runDir, { recursive: true });
  const ticketPath = path.join(runDir, "ticket.json");
  fs.writeFileSync(ticketPath, JSON.stringify({ ticket: "t1", driver: "session", worktree: path.join(h, "wt", "t1"), branch: "feat/t1", base: "HEAD", mandate: path.join(runDir, "mandate.md"), report: path.join(runDir, "report.md") }));
  fs.writeFileSync(path.join(runDir, "worker-r1.md"), "did the thing\nRESULT: DONE\n");
  mkStream(h, "m6a", { held_by: "oc", held_session: "ses_holder", held_at: new Date(T0 - 60_000).toISOString() });
  const out = path.join(runDir, "worker-r1.md");
  const findings = path.join(runDir, "findings.md");
  inHome(h, T0, () => {
    // The queued run must be older than the wake (the ack's `at` is real now, just before T0),
    // otherwise sweepDriven treats the session as re-dispatched and skips anchoring the timer.
    appendEvent("m6a", { key: "run:m6a/worker-r1:queued", kind: "queued", run: "m6a/worker-r1", out, agent: "worker", ticket: ticketPath, pid: 1, pid_start: null, at: new Date(T0 - 10 * 60_000).toISOString() });
    appendEvent("m6a", { key: "run:m6a/worker-r1:done", kind: "run-done", run: "m6a/worker-r1", out, agent: "worker", exit: 0, outcome: "done", session: "ses_W1", at: new Date(T0).toISOString() });
    appendAck("m6a", "run:m6a/worker-r1:done", `ACTION critic ${ticketPath} ${out} ${findings} 1`, { ticket: "t1" });
  });
  // Advance past the orphan bound with an unresolved driven decision: sweepDriven records the
  // driven-stall under the scratch home only.
  await inHome(h, T0 + 50 * 60_000, () => sweepDriven());
  const st = await inHome(h, T0 + 50 * 60_000, () => readDaemonState());
  const id = "m6a\0run:m6a/worker-r1:done";
  assert.ok(st.driven[id], "the driven timer lives only under the scratch home");
  assert.equal(realEscHasM6a(), false, "sweepDriven under a scratch home must not write a real-home m6a escalation");
});

test("the desk-check CLI under a scratch ORCH_HOME writes no real-home m6a escalation", () => {
  const h = home();
  mkStream(h);
  const before = realEscHasM6a();
  const r = cli(h, []);
  assert.ok(r.status === 0 || r.status === 1, `desk-check CLI exits 0/1 under scratch home, got ${r.status}`);
  assert.equal(realEscHasM6a(), before, "desk-check CLI under a scratch home must not add a real-home m6a escalation");
});
