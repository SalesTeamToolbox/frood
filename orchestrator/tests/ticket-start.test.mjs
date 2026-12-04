// ticket-start: start a queued board ticket in one deterministic command.
// Scratch ORCH_HOME + temp git origin/clone; never the real home or the board lock.
// Every child is bounded (spawnSync timeout); kills target only pids this file started.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TICKET_START = path.join(HERE, "..", "bin", "ticket-start.mjs");
const FAKE_WORKER = path.join(HERE, "fixtures", "fake-oc-worker.mjs");
const CLEAN = [];
const REAL_HOME = os.homedir();
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});

const NOW = new Date().toISOString();
function git(dir, ...args) {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
}
function tryGit(dir, ...args) {
  try { return git(dir, ...args); } catch { return null; }
}
// A full, schema-valid board ticket (validateTicket requires every field).
function fullTicket({ id, stage = "queued", egmStatus = "approved", mandatePath, baseSha = null, worktree = null, senior = { required: false, reasons: [] }, scope = ["src/a.mjs"], blastRadius = [{ caller: "src/a.mjs", expect: "unchanged" }] }) {
  const at = NOW;
  return {
    schema: 1, id, title: id, stage, epoch: 0,
    mandate_path: mandatePath,
    scope,
    blast_radius: blastRadius,
    egm: { required: false, triggers: [], status: egmStatus, reason: null, report_path: null, report_sha256: null, by: null, at: null },
    worktree, base_sha: baseSha, assignment: null, blocked: null, closed: null,
    rounds: [], signoffs: [], gates: [], history: [],
    senior, created: at, updated: at,
  };
}
function writeTicket(repo, id, t) {
  const dir = path.join(repo, ".opencode", "board", "tickets");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(t, null, 2) + "\n");
}
function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ticketstart-"));
  CLEAN.push(h);
  return h;
}
function mkOrigin() {
  const origin = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ts-origin-"));
  CLEAN.push(origin);
  git(origin, "init", "-q", "-b", "main");
  git(origin, "config", "user.email", "ts@example.test");
  git(origin, "config", "user.name", "ts");
  fs.writeFileSync(path.join(origin, "a.txt"), "a\n");
  git(origin, "add", "a.txt");
  git(origin, "commit", "-q", "-m", "base");
  const base = git(origin, "rev-parse", "HEAD");
  return { origin, base };
}
function mkRepo(origin) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ts-repo-"));
  CLEAN.push(repo);
  const r = spawnSync("git", ["clone", "-q", origin, repo], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`clone failed (${r.status}): ${(r.stderr || "").trim()}`);
  git(repo, "config", "user.email", "ts@example.test");
  git(repo, "config", "user.name", "ts");
  return repo;
}
function setup({ h, repo, id, egmStatus = "approved", mandateContent = "mandate\n", adapterExtra = {} }) {
  const base = tryGit(repo, "rev-parse", "origin/main");
  fs.mkdirSync(path.join(repo, ".opencode", "board", "tickets"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".opencode", "board", "adapter.json"), JSON.stringify({
    base: "origin/main", branch_prefix: "worktree/",
    gates: [["node", "-e", "0"]],
    egm_paths: ["**/migrations/**"], guarded_paths: ["ops/**"], stale_minutes: 45,
    max_parallel: { build: "auto", train: 1 },
    ...adapterExtra,
  }, null, 2) + "\n");
  const mandatePath = path.join(h, "reports", id, "mandate.md");
  fs.mkdirSync(path.dirname(mandatePath), { recursive: true });
  fs.writeFileSync(mandatePath, mandateContent);
  writeTicket(repo, id, fullTicket({ id, egmStatus, mandatePath, baseSha: base }));
  const sdir = path.join(h, ".config", "orchestrator", "streams");
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, `${id}.json`), JSON.stringify({ name: id, repo, plan: "", status: "active", next: "", done: "", waiting: "", written_at: NOW, written_by: "", consumed_at: null, done_at: null }));
  fs.mkdirSync(path.join(repo, ".venv"), { recursive: true }); // so step d symlinks it
  return { base, mandatePath, runDir: path.dirname(mandatePath) };
}
function envFor(h, mode) {
  const e = { ...process.env, ORCH_HOME: h, ORCH_OCWORKER_BIN: FAKE_WORKER };
  if (mode === "fail") e.TS_FAKE_WORKER_MODE = "fail";
  else delete e.TS_FAKE_WORKER_MODE;
  return e;
}
function runTicketStart(h, repo, id, extra = [], mode) {
  return spawnSync(process.execPath, [TICKET_START, id, "--stream", id, "--repo", repo, ...extra], {
    encoding: "utf8", timeout: 100_000, env: envFor(h, mode),
    stdio: ["ignore", "pipe", "pipe"],
  });
}
function readBoard(repo, id) {
  return JSON.parse(fs.readFileSync(path.join(repo, ".opencode", "board", "tickets", `${id}.json`), "utf8"));
}
function runDirTicket(runDir) {
  return JSON.parse(fs.readFileSync(path.join(runDir, "ticket.json"), "utf8"));
}
function branchExists(repo, branch) {
  return Boolean(tryGit(repo, "show-ref", "--verify", `refs/heads/${branch}`));
}
function worktreePath(repo, id) {
  return path.join(repo, ".claude", "worktrees", id);
}

// ---- fixture: fake oc-worker -------------------------------------------------
// Reads TS_FAKE_WORKER_MODE at runtime ("queued" = appends a queued event, exits 0;
// "fail" = exits 1 without queued, exercising the exit-5 cleanup path).
(function ensureFake() {
  const dir = path.dirname(FAKE_WORKER);
  fs.mkdirSync(dir, { recursive: true });
  const code = `#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const args = process.argv.slice(2);
const o = {};
for (let i = 0; i < args.length; i++) { if (args[i].startsWith("--")) o[args[i].slice(2)] = args[++i]; }
const callsPath = o.out + ".calls";
try { fs.appendFileSync(callsPath, JSON.stringify({ argv: args, at: new Date().toISOString() }) + "\\n"); } catch {}
if (o.out) { try { fs.mkdirSync(path.dirname(o.out), { recursive: true }); } catch {} }
const streamDir = path.join(process.env.ORCH_HOME || os.homedir(), ".config", "orchestrator", "streams");
try { fs.mkdirSync(streamDir, { recursive: true }); } catch {}
const ev = { key: \`run:\${o.ticket}/worker-r1:queued\`, kind: "queued", run: \`\${o.ticket}/worker-r1\`, out: o.out, pid: process.pid, agent: "fake", ticket: path.join(path.dirname(o.out), "ticket.json") };
if (process.env.TS_FAKE_WORKER_MODE === "fail") { process.exit(1); }
try { fs.appendFileSync(path.join(streamDir, \`\${o.stream}.events.jsonl\`), JSON.stringify(ev) + "\\n"); } catch {}
process.exit(process.env.TS_FAKE_WORKER_MODE === "fail" ? 1 : 0);
`;
  fs.writeFileSync(FAKE_WORKER, code);
})();

test("happy path: worktree, branch, .venv link, board working + owner, ticket.json fields, fake worker called, STARTED line", (t) => {
  const h = home();
  const { origin } = mkOrigin();
  const repo = mkRepo(origin);
  const id = "ticket-happy";
  const { base, mandatePath, runDir } = setup({ h, repo, id });
  const r = runTicketStart(h, repo, id);
  assert.equal(r.status, 0, `stderr: ${r.stderr}\nstdout: ${r.stdout}`);
  const line = r.stdout.trim();
  assert.match(line, /^STARTED ticket-happy worktree\/ticket-happy [0-9a-f]+ /, `unexpected STARTED line: ${line}`);
  // worktree + branch
  assert.ok(fs.existsSync(worktreePath(repo, id)), "worktree created");
  assert.ok(branchExists(repo, `worktree/${id}`), "branch created");
  // .venv symlink
  assert.ok(fs.existsSync(path.join(worktreePath(repo, id), ".venv")), ".venv link created");
  assert.equal(fs.readlinkSync(path.join(worktreePath(repo, id), ".venv")), path.join(repo, ".venv"));
  // board: working, owned
  const bt = readBoard(repo, id);
  assert.equal(bt.stage, "working");
  assert.equal(bt.assignment.owner, "desk-daemon");
  assert.equal(bt.assignment.harness, "opencode");
  assert.equal(bt.worktree, worktreePath(repo, id));
  assert.equal(typeof bt.base_sha, "string", `base_sha is a string: ${bt.base_sha}`);
  assert.equal(bt.base_sha.length, 40, `base_sha is a full sha: ${bt.base_sha}`);
  assert.equal(bt.base_sha, base, "base_sha == origin/main");
  // ticket.json
  const tj = runDirTicket(runDir);
  assert.equal(tj.ticket, id);
  assert.equal(tj.worktree, worktreePath(repo, id));
  assert.equal(tj.branch, `worktree/${id}`);
  assert.equal(tj.base, base);
  assert.equal(tj.mandate, mandatePath);
  assert.equal(tj.report, path.join(runDir, "report.md"));
  assert.equal(tj.max_rounds, 3);
  assert.equal(tj.driver, null);
  assert.equal(tj.repo, repo);
  assert.equal(tj.merge, "ff");
  assert.equal(tj.senior_trigger, null);
  // fake worker called with exact argv
  const calls = fs.readFileSync(path.join(runDir, "worker-r1.md.calls"), "utf8").trim().split("\n").filter(Boolean);
  assert.equal(calls.length, 1, `expected one worker call, got ${calls.length}`);
  const call = JSON.parse(calls[0]).argv;
  assert.equal(call[0], "--role"); assert.equal(call[1], "worker");
  assert.equal(call[2], "--dir"); assert.equal(call[3], worktreePath(repo, id));
  assert.equal(call[4], "--prompt"); assert.equal(call[5], mandatePath);
  assert.equal(call[6], "--report"); assert.equal(call[7], path.join(runDir, "report.md"));
  assert.equal(call[8], "--out"); assert.equal(call[9], path.join(runDir, "worker-r1.md"));
  assert.equal(call[10], "--stream"); assert.equal(call[11], id);
  assert.equal(call[12], "--ticket"); assert.equal(call[13], id);
  assert.equal(call[14], "--owner"); assert.equal(call[15], "desk-daemon");
  assert.equal(call[16], "--detach");
});

test("EGM pending -> exit 3 HELD, no side effects", (t) => {
  const h = home();
  const { origin } = mkOrigin();
  const repo = mkRepo(origin);
  const id = "ticket-egm";
  setup({ h, repo, id, egmStatus: "pending" });
  const beforeWorktree = fs.existsSync(worktreePath(repo, id));
  const r = runTicketStart(h, repo, id);
  assert.equal(r.status, 3, `stderr: ${r.stderr}`);
  assert.match(r.stderr, /^HELD ticket-egm egm is pending/, `stderr: ${r.stderr}`);
  assert.equal(fs.existsSync(worktreePath(repo, id)), beforeWorktree, "no worktree created");
  assert.equal(readBoard(repo, id).stage, "queued", "stage unchanged");
});

test("dispatch held (overlapping in-flight ticket) -> exit 3 naming the hold, no side effects", (t) => {
  const h = home();
  const { origin } = mkOrigin();
  const repo = mkRepo(origin);
  const id = "ticket-held";
  // an in-flight ticket on the same file -> our ticket is held
  const otherId = "ticket-working";
  const otherMandate = path.join(h, "reports", otherId, "mandate.md");
  fs.mkdirSync(path.dirname(otherMandate), { recursive: true });
  fs.writeFileSync(otherMandate, "other\n");
  writeTicket(repo, otherId, fullTicket({ id: otherId, stage: "working", mandatePath: otherMandate }));
  setup({ h, repo, id });
  const r = runTicketStart(h, repo, id);
  assert.equal(r.status, 3, `stderr: ${r.stderr}`);
  assert.match(r.stderr, /^HELD ticket-held held/, `stderr: ${r.stderr}`);
  assert.equal(fs.existsSync(worktreePath(repo, id)), false, "no worktree created");
  assert.equal(readBoard(repo, id).stage, "queued", "not claimed");
});

test("cap reached -> exit 3 HELD cap", (t) => {
  const h = home();
  const { origin } = mkOrigin();
  const repo = mkRepo(origin);
  const id = "ticket-cap";
  // pin build cap to 1 and put one working (disjoint) ticket in flight
  const otherId = "ticket-working-cap";
  const otherMandate = path.join(h, "reports", otherId, "mandate.md");
  fs.mkdirSync(path.dirname(otherMandate), { recursive: true });
  fs.writeFileSync(otherMandate, "other\n");
  writeTicket(repo, otherId, fullTicket({ id: otherId, stage: "working", mandatePath: otherMandate, scope: ["src/z.mjs"], blastRadius: [{ caller: "src/z.mjs", expect: "unchanged" }] }));
  setup({ h, repo, id, adapterExtra: { max_parallel: { build: 1, train: 1 } } });
  const r = runTicketStart(h, repo, id);
  assert.equal(r.status, 3, `stderr: ${r.stderr}`);
  assert.match(r.stderr, /^HELD ticket-cap cap/, `stderr: ${r.stderr}`);
  assert.equal(fs.existsSync(worktreePath(repo, id)), false, "no worktree created");
  assert.equal(readBoard(repo, id).stage, "queued", "not claimed");
});

test("existing worktree -> exit 4 EXISTS unchanged", (t) => {
  const h = home();
  const { origin } = mkOrigin();
  const repo = mkRepo(origin);
  const id = "ticket-exists";
  setup({ h, repo, id });
  // pre-create the worktree dir and branch before ticket-start runs
  const wt = worktreePath(repo, id);
  fs.mkdirSync(wt, { recursive: true });
  execFileSync("git", ["-C", repo, "checkout", "-q", "-b", `worktree/${id}`, "origin/main"], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "checkout", "-q", "main"], { stdio: "ignore" });
  const before = fs.readFileSync(path.join(repo, ".opencode", "board", "tickets", `${id}.json`), "utf8");
  const r = runTicketStart(h, repo, id);
  assert.equal(r.status, 4, `stderr: ${r.stderr}`);
  assert.match(r.stderr, /^EXISTS ticket-exists worktree/, `stderr: ${r.stderr}`);
  assert.equal(fs.readFileSync(path.join(repo, ".opencode", "board", "tickets", `${id}.json`), "utf8"), before);
  assert.equal(readBoard(repo, id).stage, "queued");
  assert.equal(readBoard(repo, id).assignment, null);
});

test("existing branch (no worktree) -> exit 4 EXISTS branch, unchanged", (t) => {
  const h = home();
  const { origin } = mkOrigin();
  const repo = mkRepo(origin);
  const id = "ticket-branch-exists";
  setup({ h, repo, id });
  // pre-create the branch before ticket-start runs; no worktree dir
  const branch = `worktree/${id}`;
  execFileSync("git", ["-C", repo, "checkout", "-q", "-b", branch, "origin/main"], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "checkout", "-q", "main"], { stdio: "ignore" });
  const before = fs.readFileSync(path.join(repo, ".opencode", "board", "tickets", `${id}.json`), "utf8");
  const beforeSha = tryGit(repo, "rev-parse", branch);
  const r = runTicketStart(h, repo, id);
  assert.equal(r.status, 4, `stderr: ${r.stderr}`);
  assert.match(r.stderr, /^EXISTS ticket-branch-exists branch/, `stderr: ${r.stderr}`);
  // branch untouched (same sha), no worktree, board still queued
  assert.equal(tryGit(repo, "rev-parse", branch), beforeSha, "branch sha unchanged");
  assert.equal(fs.existsSync(worktreePath(repo, id)), false, "no worktree created");
  assert.equal(readBoard(repo, id).stage, "queued", "stage unchanged");
  assert.equal(readBoard(repo, id).assignment, null, "not claimed");
  assert.equal(fs.readFileSync(path.join(repo, ".opencode", "board", "tickets", `${id}.json`), "utf8"), before, "ticket file unchanged");
});

test("existing ticket.json with different content -> exit 4, never overwritten", (t) => {
  const h = home();
  const { origin } = mkOrigin();
  const repo = mkRepo(origin);
  const id = "ticket-tj";
  const { base, mandatePath, runDir } = setup({ h, repo, id });
  // step c must pass (no pre-existing worktree/branch); step f then meets a foreign ticket.json
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "ticket.json"), JSON.stringify({ ticket: "different" }, null, 2) + "\n");
  const r = runTicketStart(h, repo, id);
  assert.equal(r.status, 4, `stderr: ${r.stderr}`);
  assert.match(r.stderr, /^EXISTS ticket-tj ticket\.json/, `stderr: ${r.stderr}`);
  assert.equal(fs.readFileSync(path.join(runDir, "ticket.json"), "utf8"), JSON.stringify({ ticket: "different" }, null, 2) + "\n", "ticket.json not overwritten");
  // cleanup ran: worktree removed, branch removed, claim released
  assert.equal(fs.existsSync(worktreePath(repo, id)), false, "worktree removed on failure");
  assert.equal(branchExists(repo, `worktree/${id}`), false, "branch removed on failure");
  assert.equal(readBoard(repo, id).assignment, null, "claim released on failure");
});

test("fake worker exits non-zero -> exit 5 and worktree/branch/claim are gone", (t) => {
  const h = home();
  const { origin } = mkOrigin();
  const repo = mkRepo(origin);
  const id = "ticket-fail";
  const { runDir } = setup({ h, repo, id });
  const t0 = Date.now();
  const r = runTicketStart(h, repo, id, [], "fail");
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 20_000, `fail path returned in ${elapsed} ms, expected < 20 s`);
  assert.equal(r.status, 5, `stderr: ${r.stderr}`);
  assert.match(r.stderr, /^FAILED ticket-fail worker/, `stderr: ${r.stderr}`);
  assert.equal(fs.existsSync(worktreePath(repo, id)), false, "worktree removed on failure");
  assert.equal(branchExists(repo, `worktree/${id}`), false, "branch removed on failure");
  assert.equal(readBoard(repo, id).assignment, null, "claim released on failure");
  assert.equal(fs.existsSync(path.join(runDir, "ticket.json")), false, "ticket.json removed on failure");
});

test("--dry-run runs (a)-(b) and prints commands (c)-(g), changing nothing", (t) => {
  const h = home();
  const { origin } = mkOrigin();
  const repo = mkRepo(origin);
  const id = "ticket-dry";
  const { base, mandatePath, runDir } = setup({ h, repo, id });
  const r = runTicketStart(h, repo, id, ["--dry-run"]);
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  assert.match(r.stdout, /^# dry-run:/m, `stdout: ${r.stdout}`);
  assert.match(r.stdout, /git -C .* fetch origin main/m, `stdout: ${r.stdout}`);
  assert.match(r.stdout, /worktree add .* -b worktree\/ticket-dry origin\/main/m, `stdout: ${r.stdout}`);
  assert.ok(!r.stdout.includes("--force"), `no --force in dry-run: ${r.stdout}`);
  assert.match(r.stdout, /node .* claim ticket-dry --owner desk-daemon --harness opencode --worktree/m, `stdout: ${r.stdout}`);
  assert.match(r.stdout, /^STARTED ticket-dry worktree\/ticket-dry <base_sha> /m, `stdout: ${r.stdout}`);
  // nothing changed
  assert.equal(fs.existsSync(worktreePath(repo, id)), false, "no worktree");
  assert.equal(branchExists(repo, `worktree/${id}`), false, "no branch");
  assert.equal(readBoard(repo, id).stage, "queued", "not claimed");
  assert.equal(fs.existsSync(path.join(runDir, "ticket.json")), false, "no ticket.json");
});

test("--json shape", (t) => {
  const h = home();
  const { origin } = mkOrigin();
  const repo = mkRepo(origin);
  const id = "ticket-json";
  const { base, mandatePath, runDir } = setup({ h, repo, id });
  const r = runTicketStart(h, repo, id, ["--json"]);
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  const obj = JSON.parse(r.stdout.trim());
  assert.equal(obj.ticket, id);
  assert.equal(obj.branch, `worktree/${id}`);
  assert.equal(obj.base, base);
  assert.equal(obj.run_dir, runDir);
});
