// Child process for desk-pool-profile critic-retry tests.
// Runs handleEvent in an isolated process with ORCH_HOME set to a temp dir,
// so no desk.mjs module state or real-home writes leak into the parent test process.
// Reads ORCH_HOME, POOL_PROFILE, RUN_DIR, PLAN, OUT_FILE from env; writes the
// handleEvent result as JSON to OUT_FILE.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESK = path.join(HERE, "..", "..", "bin", "desk.mjs");

// Point oc-worker spawns at a stub so desk.mjs module load doesn't resolve a real worker.
process.env.ORCH_OC_WORKER = path.join(os.tmpdir(), `orch-no-oc-worker-${process.pid}.mjs`);

const h = process.env.ORCH_HOME;
const poolProfile = process.env.POOL_PROFILE;
const runDir = process.env.RUN_DIR;
const plan = process.env.PLAN;
const outFile = process.env.OUT_FILE;

if (!h || !poolProfile || !runDir || !plan || !outFile) {
  process.exit(2);
}

// Write stream pointer s1.json under ORCH_HOME.
const streamsDir = path.join(h, ".config", "orchestrator", "streams");
fs.mkdirSync(streamsDir, { recursive: true });
fs.writeFileSync(path.join(streamsDir, "s1.json"), JSON.stringify({
  name: "s1", repo: "", plan, status: "active", next: "N", done: "", waiting: "",
  written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null,
  pool_profile: poolProfile,
}) + "\n");

// Write ticket.json under runDir.
fs.mkdirSync(runDir, { recursive: true });
fs.writeFileSync(path.join(runDir, "ticket.json"), JSON.stringify({
  ticket: "t1", worktree: h, branch: "b1", base: "abc", mandate: plan,
  report: path.join(runDir, "report.md")
}) + "\n");

const findings = path.join(runDir, "findings-r1.md"); // never written → no VERDICT → retry path

// Write events under ORCH_HOME (never the real home).
const eventsFile = path.join(streamsDir, "s1.events.jsonl");
const agent = poolProfile === "bogus" ? "critic" : "cc-critic";
const queued = { key: "run:critic-r1:queued", kind: "queued", run: "critic-r1", out: findings, agent, ticket: path.join(runDir, "ticket.json") };
const done = { key: "run:critic-r1:done", kind: "run-done", run: "critic-r1", out: findings, agent, exit: 1, outcome: "error", session: "ses_c" };
fs.appendFileSync(eventsFile, JSON.stringify(queued) + "\n");
fs.appendFileSync(eventsFile, JSON.stringify(done) + "\n");

const { handleEvent } = await import(DESK);
const result = await handleEvent("s1", "run:critic-r1:done", undefined);
fs.writeFileSync(outFile, JSON.stringify(result) + "\n");
