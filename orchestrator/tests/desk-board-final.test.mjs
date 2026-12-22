import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendEvent } from "../bin/handoff.mjs";

const at = () => new Date().toISOString();

function fixture(t, scenario) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "desk-board-final-"));
  t.after(() => fs.rmSync(h, { recursive: true, force: true, maxRetries: 5 }));
  const worktree = path.join(h, "wt");
  const runDir = path.join(h, "reports", "t1");
  const board = path.join(h, ".opencode", "board", "tickets");
  const streams = path.join(h, ".config", "orchestrator", "streams");
  for (const dir of [worktree, runDir, board, streams]) fs.mkdirSync(dir, { recursive: true });
  const g = (...args) => execFileSync("git", ["-C", worktree, "-c", "user.name=desk", "-c", "user.email=desk@example.com", ...args],
    { encoding: "utf8", timeout: 10000 }).trim();
  g("init", "-q", "-b", "main");
  g("commit", "--allow-empty", "-m", "reviewed");
  const reviewed_sha = g("rev-parse", "HEAD");
  if (scenario === "unreadable") fs.renameSync(path.join(worktree, ".git", "HEAD"), path.join(worktree, ".git", "HEAD.saved"));
  const ready = scenario === "ready";
  fs.writeFileSync(path.join(board, "t1.json"), JSON.stringify({
    id: "t1", stage: ready ? "ready" : "working", rounds: [], reopens: [],
    signoffs: ready ? [] : [{ reviewed_sha, invalidated_by: null }],
  }));
  fs.writeFileSync(path.join(streams, "m6a.json"), JSON.stringify({
    name: "m6a", repo: "", plan: "", status: "active", next: "n", done: "", waiting: "", written_at: at(), written_by: "", consumed_at: null, done_at: null,
  }));
  const mandate = path.join(runDir, "mandate.md");
  const report = path.join(runDir, "report.md");
  fs.writeFileSync(mandate, "mandate\n");
  fs.writeFileSync(report, "report\n");
  fs.writeFileSync(path.join(runDir, "ticket.json"), JSON.stringify({
    ticket: "t1", repo: h, worktree, branch: "main", base: "HEAD", mandate, report, max_rounds: 3, senior_trigger: null, merge: "ff",
  }));
  return { h, runDir, reviewed_sha, g };
}

for (const scenario of ["critic", "resume", "ready", "unreadable"]) {
  test(`board-final: ${scenario}`, async (t) => {
    const { h, runDir, reviewed_sha, g } = fixture(t, scenario);
    const action = scenario === "resume" ? "resume" : "critic";
    const out = path.join(runDir, "worker-r1.md");
    const findings = path.join(runDir, "findings-r1.md");
    const run = "t1/worker-r1";
    const key = action === "critic" ? `run:${run}:done` : `verdict:${run}`;
    fs.writeFileSync(out, "done\n");
    const stub = path.join(h, "stub-oc-worker.mjs");
    const argvLog = path.join(h, "argv.log");
    const handoff = path.resolve(import.meta.dirname, "../bin/handoff.mjs");
    fs.writeFileSync(stub, `import fs from "node:fs";
import path from "node:path";
import { appendEvent } from ${JSON.stringify(handoff)};
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + "\\n");
const out = args[args.indexOf("--out") + 1];
const run = "t1/" + path.basename(out, ".md");
appendEvent(args[args.indexOf("--stream") + 1], { key: "run:" + run + ":queued", kind: "queued", run, out, at: new Date().toISOString() });
`);
    const env = { ORCH_HOME: h, ORCH_OC_WORKER: stub, ORCH_AWAIT_QUEUED_MS: "5000", ORCH_NO_NOTIFY: "1", ORCH_DAEMON_DRY_RUN: "0" };
    const keys = Object.keys(env);
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    t.after(() => {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });
    Object.assign(process.env, env);
    const desk = await import(`../bin/desk.mjs?moved=${scenario}`);
    const logs = [];
    t.mock.method(console, "log", (line) => logs.push(line));
    const worker = { run, out, agent: "worker", at: at() };
    appendEvent("m6a", { ...worker, key: `run:${run}:queued`, kind: "queued", ticket: path.join(runDir, "ticket.json"), pid: process.pid });
    appendEvent("m6a", { ...worker, key: `run:${run}:done`, kind: "run-done", session: "ses_W1", exit: 0, outcome: "done" });
    if (action === "resume") {
      appendEvent("m6a", { key, kind: "verdict", run, at: at(), effective: "CHANGES_REQUESTED", senior: false, findings, reviewed_sha });
    }
    const handle = () => desk.handleEvent("m6a", key);
    for (let i = 0; i < 2; i++) assert.equal((await handle()).outcome, "board-final");
    const why = scenario === "ready" ? "board t1 is ready"
      : scenario === "unreadable" ? "board t1 has a signoff (HEAD unreadable)"
      : `board t1 has a signoff at ${reviewed_sha}`;
    assert.deepEqual(logs.filter((line) => line.startsWith("daemon: board-final")), [
      `daemon: board-final m6a ${key}: ${why}`,
    ]);
    assert.ok(!fs.existsSync(argvLog));
    if (scenario === "ready" || scenario === "unreadable") return;
    g("commit", "--allow-empty", "-m", "post-signoff fix");
    const head = g("rev-parse", "HEAD");
    const result = await handle();
    assert.equal(result.outcome, action, JSON.stringify(result));
    assert.ok(logs.some((line) => line.includes(reviewed_sha) && line.includes(head)));
    const args = JSON.parse(fs.readFileSync(argvLog, "utf8"));
    assert.equal(args[args.indexOf("--out") + 1], action === "critic" ? findings : path.join(runDir, "worker-r2.md"));
    if (action === "resume") assert.equal(args[args.indexOf("--session") + 1], "ses_W1");
  });
}
