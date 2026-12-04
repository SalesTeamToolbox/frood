import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// decideStep is pure (no git, no spawn): importing desk.mjs here never launches oc-worker.
// handleEvent is async and shells out to `desk.mjs step` (spawnSync with a timeout, SUB_TIMEOUT_MS).
const { decideStep, handleEvent } = await import("../bin/desk.mjs");
import { appendEvent } from "../bin/handoff.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLEAN = [];

function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-dsl-"));
  CLEAN.push(h);
  return h;
}
const sdir = (h) => path.join(h, ".config", "orchestrator", "streams");
function mkStream(h, name = "m6a") {
  fs.mkdirSync(sdir(h), { recursive: true });
  fs.writeFileSync(path.join(sdir(h), `${name}.json`), JSON.stringify({ name, status: "active" }));
}
const runDirOf = (h, ticket = "t8") => path.join(h, "reports", ticket);
function mkTicket(runDir, over = {}) {
  fs.mkdirSync(runDir, { recursive: true });
  const { closed, ...rest } = over;
  const slug = typeof rest.ticket === "string" && rest.ticket ? rest.ticket : "t8";
  let repo = rest.repo;
  if (repo === undefined) {
    repo = path.join(runDir, "board");
    fs.mkdirSync(path.join(repo, ".opencode", "board", "tickets"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".opencode", "board", "adapter.json"), JSON.stringify({ base: "main", guarded_paths: ["ops/**"], egm_paths: [] }) + "\n");
    fs.writeFileSync(path.join(repo, ".opencode", "board", "tickets", `${slug}.json`), JSON.stringify({ id: slug, stage: "working", base_sha: "0123456789abcdef0123456789abcdef01234567", assignment: { owner: "s1" }, signoffs: [] }) + "\n");
  }
  const t = {
    ticket: slug,
    worktree: runDir,
    branch: "feat/t8",
    base: "HEAD",
    mandate: path.join(runDir, "mandate.md"),
    report: path.join(runDir, "report.md"),
    max_rounds: 3,
    senior_trigger: null,
    repo,
    merge: "ff",
    ...rest,
  };
  if (!closed) {
    const dot = path.join(t.worktree, ".git");
    if (!fs.existsSync(dot)) fs.writeFileSync(dot, "gitdir: placeholder\n");
  }
  fs.writeFileSync(path.join(runDir, "ticket.json"), JSON.stringify(t));
  return t;
}
function t8Stream(name = "s1", ticket = "t8", max_rounds = 3) {
  const h = home();
  mkStream(h, name);
  const runDir = runDirOf(h, ticket);
  const t = mkTicket(runDir, { max_rounds });
  return { h, name, runDir, ticket: t };
}
// Run fn with ORCH_HOME pointing at the temp home h, restored afterwards (sync or async fn).
// ORCH_NO_NOTIFY=1 for the same window: dpage/orphanPage would otherwise launch a real desktop notice (and
// the detached orphan-notice would run notify-send) as soon as a temp stream holds an escalation — that is
// how a full test run used to page the owner.
function inHome(h, fn) {
  const saved = { ORCH_HOME: process.env.ORCH_HOME, ORCH_NOW_MS: process.env.ORCH_NOW_MS, ORCH_NO_NOTIFY: process.env.ORCH_NO_NOTIFY };
  process.env.ORCH_HOME = h;
  process.env.ORCH_NO_NOTIFY = "1";
  const out = fn();
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  if (out && typeof out.then === "function") return out.finally(restore);
  restore();
  return out;
}
const eventsOf = (h, name = "m6a") =>
  fs.readFileSync(path.join(sdir(h), `${name}.events.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const escalationsOf = (h) => {
  const file = path.join(h, ".config", "orchestrator", "desk-daemon", "escalations.jsonl");
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const evQueued = (run, runDir, over = {}) => ({
  key: `run:${run}:queued`, kind: "queued", run, out: path.join(runDir, `${run}.md`), pid: 1, pid_start: null, agent: "worker", ticket: path.join(runDir, "ticket.json"), ...over,
});
const evDone = (run, runDir, over = {}) => ({
  key: `run:${run}:done`, kind: "run-done", run, out: path.join(runDir, `${run}.md`), agent: "worker", exit: 0, outcome: "done", session: "ses_1", ...over,
});
const evVerdict = (run, runDir, over = {}) => ({
  key: `verdict:${run}`, kind: "verdict", run, effective: "CHANGES_REQUESTED", senior: false,
  findings: path.join(runDir, "findings-r1.md"), reviewed_sha: "abc", guardedCheck: "ok", guarded: null, guardedSigned: false, ...over,
});
// decideStep(stream, key, events, lines) — events as the stream's event array (insertion order), lines = acks.
const decide = (h, name, key) => {
  const events = new Map(eventsOf(h, name).map((e) => [e.key, e]));
  return decideStep(name, key, events, []).action;
};

after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});

// (a) two consecutive fence verdicts with the same path set on one ticket -> ESCALATE scope-loop
test("scope-loop: two consecutive fence verdicts with the same path set escalate instead of resuming", () => {
  const { h, name, runDir } = t8Stream("s1", "t8");
  inHome(h, () => {
    appendEvent(name, evQueued("worker-r1", runDir));
    appendEvent(name, evDone("worker-r1", runDir));
    appendEvent(name, evVerdict("worker-r1", runDir, { fenced_paths: ["bin/README.md", "bin/x.mjs"], findings: path.join(runDir, "findings-r1.md") }));
    appendEvent(name, evQueued("worker-r2", runDir));
    appendEvent(name, evDone("worker-r2", runDir));
    appendEvent(name, evVerdict("worker-r2", runDir, { fenced_paths: ["bin/README.md", "bin/x.mjs"], findings: path.join(runDir, "findings-r2.md") }));
    const line = decide(h, name, "verdict:worker-r2");
    assert.equal(line, `ESCALATE scope-loop bin/README.md,bin/x.mjs ${path.join(runDir, "findings-r2.md")}`);
  });
});

// (b) one fence verdict -> ACTION resume-worker (unchanged)
test("scope-loop: one fence verdict still resumes the worker", () => {
  const { h, name, runDir } = t8Stream("s1", "t8");
  inHome(h, () => {
    appendEvent(name, evQueued("worker-r1", runDir));
    appendEvent(name, evDone("worker-r1", runDir));
    appendEvent(name, evVerdict("worker-r1", runDir, { fenced_paths: ["bin/README.md"], findings: path.join(runDir, "findings-r1.md") }));
    const line = decide(h, name, "verdict:worker-r1");
    assert.match(line, /^ACTION resume-worker/);
  });
});

// (c) fence, then a critic CHANGES_REQUESTED verdict, then fence with the same set -> ACTION resume-worker
test("scope-loop: a critic verdict between two fence verdicts breaks the run", () => {
  const { h, name, runDir } = t8Stream("s1", "t8", 5);
  inHome(h, () => {
    appendEvent(name, evQueued("worker-r1", runDir));
    appendEvent(name, evDone("worker-r1", runDir));
    appendEvent(name, evVerdict("worker-r1", runDir, { fenced_paths: ["bin/README.md"], findings: path.join(runDir, "findings-r1.md") }));
    appendEvent(name, evQueued("worker-r2", runDir));
    appendEvent(name, evDone("worker-r2", runDir));
    appendEvent(name, evVerdict("worker-r2", runDir, { findings: path.join(runDir, "findings-r2.md") })); // critic: no fenced_paths
    appendEvent(name, evQueued("worker-r3", runDir));
    appendEvent(name, evDone("worker-r3", runDir));
    appendEvent(name, evVerdict("worker-r3", runDir, { fenced_paths: ["bin/README.md"], findings: path.join(runDir, "findings-r3.md") }));
    const line = decide(h, name, "verdict:worker-r3");
    assert.match(line, /^ACTION resume-worker/);
  });
});

// (d) two fence verdicts with different sets -> ACTION resume-worker
test("scope-loop: two fence verdicts with different path sets still resume", () => {
  const { h, name, runDir } = t8Stream("s1", "t8");
  inHome(h, () => {
    appendEvent(name, evQueued("worker-r1", runDir));
    appendEvent(name, evDone("worker-r1", runDir));
    appendEvent(name, evVerdict("worker-r1", runDir, { fenced_paths: ["bin/README.md"], findings: path.join(runDir, "findings-r1.md") }));
    appendEvent(name, evQueued("worker-r2", runDir));
    appendEvent(name, evDone("worker-r2", runDir));
    appendEvent(name, evVerdict("worker-r2", runDir, { fenced_paths: ["bin/other.md"], findings: path.join(runDir, "findings-r2.md") }));
    const line = decide(h, name, "verdict:worker-r2");
    assert.match(line, /^ACTION resume-worker/);
  });
});

// (e) two fence verdicts on two different tickets in one stream, same paths -> no scope-loop
test("scope-loop: two fence verdicts on different tickets in one stream with the same paths do not loop", () => {
  const h = home();
  mkStream(h, "m6a");
  const runDirA = runDirOf(h, "tA");
  const runDirB = runDirOf(h, "tB");
  mkTicket(runDirA, { ticket: "tA" });
  mkTicket(runDirB, { ticket: "tB" });
  inHome(h, () => {
    appendEvent("m6a", evQueued("worker-r1", runDirA));
    appendEvent("m6a", evDone("worker-r1", runDirA));
    appendEvent("m6a", evVerdict("worker-r1", runDirA, { fenced_paths: ["bin/README.md"], findings: path.join(runDirA, "findings-r1.md") }));
    appendEvent("m6a", evQueued("worker-r2", runDirB));
    appendEvent("m6a", evDone("worker-r2", runDirB));
    appendEvent("m6a", evVerdict("worker-r2", runDirB, { fenced_paths: ["bin/README.md"], findings: path.join(runDirB, "findings-r1.md") }));
    const line = decide(h, "m6a", "verdict:worker-r2");
    assert.match(line, /^ACTION resume-worker/);
  });
});

// (g) a legacy fence verdict without fenced_paths followed by a new one -> ACTION resume-worker
test("scope-loop: a legacy fence verdict without fenced_paths followed by a new one resumes", () => {
  const { h, name, runDir } = t8Stream("s1", "t8");
  inHome(h, () => {
    appendEvent(name, evQueued("worker-r1", runDir));
    appendEvent(name, evDone("worker-r1", runDir));
    appendEvent(name, evVerdict("worker-r1", runDir, { findings: path.join(runDir, "findings-r1.md") })); // legacy fence: no fenced_paths
    appendEvent(name, evQueued("worker-r2", runDir));
    appendEvent(name, evDone("worker-r2", runDir));
    appendEvent(name, evVerdict("worker-r2", runDir, { fenced_paths: ["bin/README.md"], findings: path.join(runDir, "findings-r2.md") }));
    const line = decide(h, name, "verdict:worker-r2");
    assert.match(line, /^ACTION resume-worker/);
  });
});

// Delivery: ESCALATE scope-loop is an ordinary ESCALATE — actOn sends it through dpage, which records the
// escalation (escalations.jsonl) and mails the stream holder. No new path is built; the existing step flow
// prints the line and handleEvent acts on it.
test("scope-loop: actOn pages via dpage and records the escalation", async () => {
  const { h, name, runDir } = t8Stream("s1", "t8");
  await inHome(h, async () => {
    appendEvent(name, evQueued("worker-r1", runDir));
    appendEvent(name, evDone("worker-r1", runDir));
    appendEvent(name, evVerdict("worker-r1", runDir, { fenced_paths: ["bin/README.md"], findings: path.join(runDir, "findings-r1.md") }));
    appendEvent(name, evQueued("worker-r2", runDir));
    appendEvent(name, evDone("worker-r2", runDir));
    appendEvent(name, evVerdict("worker-r2", runDir, { fenced_paths: ["bin/README.md"], findings: path.join(runDir, "findings-r2.md") }));
    const out = await handleEvent(name, "verdict:worker-r2");
    assert.equal(out.outcome, "paged", JSON.stringify(out));
    const esc = escalationsOf(h);
    assert.equal(esc.length, 1, JSON.stringify(esc));
    assert.equal(esc[0].stream, name);
    assert.equal(esc[0].key, "verdict:worker-r2");
    assert.match(esc[0].reason, /^ESCALATE scope-loop bin\/README.md/);
    // Re-paging the same event is a no-op (once-only ledger): a second handleEvent adds nothing.
    const out2 = await handleEvent(name, "verdict:worker-r2");
    assert.equal(out2.outcome, "paged");
    assert.equal(escalationsOf(h).length, 1, JSON.stringify(escalationsOf(h)));
  });
});
