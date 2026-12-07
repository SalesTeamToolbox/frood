// desk-hermetic: every desk test that spawns a process or calls desk code must use a scratch
// ORCH_HOME (and ORCH_NO_NOTIFY=1) and must never write under the real home.
//
// Exported helper used by the other in-scope desk test files:
//   realHomeEscalationGuard() -> { before, after }
//     `before` snapshots the real home's escalations.jsonl rows that could only come from a test
//     leak (rows naming a /tmp path, or whose stream has no stream file under the real home).
//     `after` asserts those rows are byte-identical. Live-desk rows for real streams are
//     excluded so the guard does not flake on concurrent live-daemon activity.
//
// The guard resolves the real home from os.userInfo().homedir, not process.env.HOME, because
// tests swap ORCH_HOME and process.env.HOME would not follow.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { check, goResetProbeTick } from "../bin/desk-check.mjs";
import { cmdResolve, dpage, readDaemonState, sweepDriven } from "../bin/desk.mjs";
import { appendAck, appendEvent, orchRoot } from "../bin/handoff.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESK_CHECK = path.join(HERE, "..", "bin", "desk-check.mjs");
const REAL_HOME = os.userInfo().homedir;
const REAL_ESC = path.join(REAL_HOME, ".config", "orchestrator", "desk-daemon", "escalations.jsonl");
const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true });
});

// Rows that could only have come from a test leak: rows whose reason/key names a path under the
// OS temp dir, or whose stream has no stream file under the real home. Live-desk rows for real
// streams (which have stream files under the real home) are excluded so the guard does not flake
// on concurrent live-daemon activity appending its own rows.
function realEscTmpRows() {
  if (!fs.existsSync(REAL_ESC)) return [];
  return fs.readFileSync(REAL_ESC, "utf8").split("\n").filter(Boolean).filter((l) => {
    try {
      const e = JSON.parse(l);
      const s = String(e.reason ?? "") + String(e.key ?? "");
      if (s.includes(os.tmpdir())) return true;
      const stream = String(e.stream ?? "");
      if (stream && !fs.existsSync(path.join(REAL_HOME, ".config", "orchestrator", "streams", `${stream}.json`))) return true;
    } catch {}
    return false;
  });
}

export function realHomeEscalationGuard() {
  let before = null;
  return {
    before: () => { before = realEscTmpRows(); },
    after: () => {
      assert.deepEqual(
        realEscTmpRows(),
        before,
        "real-home escalations.jsonl gained tmp-named or streamless rows during desk tests — an ORCH_HOME leak",
      );
    },
  };
}
// This file's own guard: snapshot before its tests, assert byte-identical (filtered) after.
const guard = realHomeEscalationGuard();
before(guard.before);
after(guard.after);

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

test("check() under a scratch ORCH_HOME writes nothing under the real home", () => {
  const h = home();
  mkStream(h);
  inHome(h, () => appendEvent("m6a", {
    key: "run:m6a/worker-r1:done", kind: "run-done", run: "m6a/worker-r1",
    out: "/x/m6a/worker-r1.md", agent: "worker", exit: 0, outcome: "done", at: new Date().toISOString(),
  }));
  const r = inHome(h, () => check());
  assert.equal(r.code, 1, "pending event with no watcher pages under scratch home");
});

test("goResetProbeTick under a scratch ORCH_HOME writes nothing under the real home", () => {
  const h = home();
  const statePath = path.join(h, ".config", "orchestrator", "go-reset-probe.json");
  const MON = Date.UTC(2026, 10, 30, 0, 0, 0);
  inHome(h, () => {
    const r = goResetProbeTick({ now: MON + 60_000, limits: {}, statePath });
    assert.deepEqual(r, { ran: false, boundary: MON });
  });
});

test("cmdResolve under a scratch ORCH_HOME writes nothing under the real home", () => {
  const h = home();
  mkStream(h);
  const code = inHome(h, () => cmdResolve({ args: ["m6a", "run:nothing:done"], note: "whatever" }));
  assert.equal(code, 2, "unknown key refused under scratch home");
});

test("sweepDriven under a scratch ORCH_HOME writes nothing under the real home", async () => {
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
});

test("dpage refuses an escalation row for a stream with no stream file under orchRoot", () => {
  const h = home();
  // mkStream is NOT called: stream m6a has no stream file under the scratch home's streams dir.
  // dpage must refuse the row and log one line instead of writing under the real home.
  inHome(h, () => {
    dpage("m6a", "run:m6a/worker-r1:done", "ESCALATE test-no-stream-file /x/out.md");
  });
});

test("the desk-check CLI under a scratch ORCH_HOME writes nothing under the real home", () => {
  const h = home();
  mkStream(h);
  const r = cli(h, []);
  assert.ok(r.status === 0 || r.status === 1, `desk-check CLI exits 0/1 under scratch home, got ${r.status}`);
});
