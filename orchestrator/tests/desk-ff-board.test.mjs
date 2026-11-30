// desk ff merge needs a ready board ticket: the board gate in doMerge, the step2 page-detail
// fix, and the frood-desk.md merge-step line. Hermetic: temp git repos, temp ORCH_HOME, the real
// board.mjs for verify (cwd = the fixture repo), and stub install.mjs / wt-finish.mjs scripts via
// ORCH_DESK_BIN_DIR. Never the real home. Every spawned child carries a timeout.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// desk.mjs reads ORCH_OC_WORKER once, at module load. Point it at a script that does not exist so an
// in-process test that regresses into a real spawn fails locally instead of launching a real oc-worker.
const SAVED_OC_WORKER = process.env.ORCH_OC_WORKER;
process.env.ORCH_OC_WORKER = path.join(os.tmpdir(), `orch-no-oc-worker-ffboard-${process.pid}.mjs`);
const { handleEvent } = await import("../bin/desk.mjs");
if (SAVED_OC_WORKER === undefined) delete process.env.ORCH_OC_WORKER;
else process.env.ORCH_OC_WORKER = SAVED_OC_WORKER;
import { appendEvent, orchRoot } from "../bin/handoff.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});

// Stub merge-chain scripts, written at runtime into a temp bin dir (like desk-safety's boardStub):
// install.mjs logs its argv and exits ORCH_INSTALL_STUB_EXIT (default 0); wt-finish.mjs logs its
// argv and exits 0, unless ORCH_WT_FINISH_FAIL=1 (prints ORCH_WT_FINISH_FAIL_LINE on STDOUT, exit 1 —
// wt-finish reports its FAIL line on stdout, never stderr) or ORCH_WT_FINISH_STDERR=1 (one FAIL line
// on stderr AND one on stdout, exit 1 — pins step2's first-nonempty order).
function stubBin() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ffboard-bin-"));
  CLEAN.push(dir);
  fs.writeFileSync(path.join(dir, "install.mjs"), `import fs from "node:fs";
const log = process.env.ORCH_STUB_BIN_LOG;
if (log) fs.appendFileSync(log, JSON.stringify(["install", ...process.argv.slice(2)]) + "\\n");
process.exit(Number(process.env.ORCH_INSTALL_STUB_EXIT ?? 0));
`);
  fs.writeFileSync(path.join(dir, "wt-finish.mjs"), `import fs from "node:fs";
const log = process.env.ORCH_STUB_BIN_LOG;
if (log) fs.appendFileSync(log, JSON.stringify(["wt-finish", ...process.argv.slice(2)]) + "\\n");
if (process.env.ORCH_WT_FINISH_FAIL === "1") {
  console.log(process.env.ORCH_WT_FINISH_FAIL_LINE ?? "FAIL worktree-busy stub marker");
  process.exit(1);
}
if (process.env.ORCH_WT_FINISH_STDERR === "1") {
  console.error("FAIL wt-stderr-marker held by pid 4242");
  console.log("FAIL wt-stdout-marker");
  process.exit(1);
}
process.exit(0);
`);
  return dir;
}

const REAL_HOME = os.homedir();
const GIT_TIMEOUT_MS = 30000;

function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ffboard-"));
  CLEAN.push(h);
  return h;
}
const sdir = (h) => path.join(h, ".config", "orchestrator", "streams");
function mkStream(h, name = "s1") {
  fs.mkdirSync(sdir(h), { recursive: true });
  fs.writeFileSync(
    path.join(sdir(h), `${name}.json`),
    JSON.stringify({ name, repo: "", plan: "", status: "active", next: "", done: "", waiting: "", written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null }),
  );
}
const escFile = (h) => path.join(h, ".config", "orchestrator", "desk-daemon", "escalations.jsonl");
const escText = (h) => (fs.existsSync(escFile(h)) ? fs.readFileSync(escFile(h), "utf8") : "");

// extra: env overrides for the run (undefined deletes the key). Restores everything after.
function inHome(h, extra, fn) {
  const keys = ["ORCH_HOME", "ORCH_NOW_MS", "ORCH_BOARD_BIN", "ORCH_DESK_BIN_DIR", "ORCH_DESK_REPO_ROOT",
    "ORCH_DAEMON_DRY_RUN", "ORCH_NO_NOTIFY", "ORCH_STUB_BIN_LOG", "ORCH_WT_FINISH_FAIL",
    "ORCH_WT_FINISH_FAIL_LINE", "ORCH_WT_FINISH_STDERR", "ORCH_INSTALL_STUB_EXIT"];
  const saved = {};
  for (const k of keys) saved[k] = process.env[k];
  process.env.ORCH_HOME = h;
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  if (path.resolve(orchRoot()) === path.resolve(REAL_HOME)) {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    throw new Error("orchRoot resolved to the real home — refusing");
  }
  let out;
  try {
    out = fn();
  } catch (e) {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    throw e;
  }
  if (out && typeof out.then === "function") {
    return (async () => {
      try {
        return await out;
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    })();
  }
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return out;
}

// A real git repo where `main` is behind `feat/<slug>` by one commit (ff possible), plus a linked
// worktree checked out at the feat head (the merge-check worktree) and an adapter in the repo.
// board false writes no .opencode/ at all. The board ticket itself is written separately, so tests
// can sign the landing sha they only learn from the returned fixture.
function ffRepo({ slug, board = true }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ffboard-git-"));
  CLEAN.push(root);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const g = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout: GIT_TIMEOUT_MS }).trim();
  g("init", "-b", "main");
  g("config", "user.email", "ffboard@example.test");
  g("config", "user.name", "ffboard");
  g("config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  g("add", "a.txt");
  g("commit", "-m", "base");
  const base = g("rev-parse", "HEAD");
  const branch = `feat/${slug}`;
  g("checkout", "-qb", branch);
  fs.appendFileSync(path.join(repo, "a.txt"), "work\n");
  g("add", "a.txt");
  g("commit", "-m", "ticket work");
  const head = g("rev-parse", "HEAD");
  g("checkout", "-q", "main");
  const wt = path.join(root, "wt");
  execFileSync("git", ["-C", repo, "worktree", "add", wt, branch], { encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (board) {
    fs.mkdirSync(path.join(repo, ".opencode", "board", "tickets"), { recursive: true });
    // Schema-valid per board.mjs ADAPTER_RULES (verify reads the adapter too); the gates never run here.
    fs.writeFileSync(
      path.join(repo, ".opencode", "board", "adapter.json"),
      JSON.stringify({ base: "main", branch_prefix: "feat/", gates: [["true"]], egm_paths: [], guarded_paths: [], stale_minutes: 60 }, null, 2) + "\n",
    );
  }
  const mainRev = () => execFileSync("git", ["-C", repo, "rev-parse", "main"], { encoding: "utf8", timeout: GIT_TIMEOUT_MS }).trim();
  return { root, repo, wt, branch, base, head, mainRev };
}

// The board ticket for a fixture repo: stage + an optional signoff/round at signoffSha.
// Schema-valid per board.mjs TICKET_RULES (verify reads the file through readTicket, which
// validates it), with the desk ticket's worktree/base wired in.
function writeBoardTicket(repo, slug, { stage, signoffSha = null, owner = "s1", base, worktree }) {
  const signoffs = signoffSha ? [{ by: "critic", reviewed_sha: signoffSha, invalidated_by: null }] : [];
  const rounds = signoffSha ? [{ n: 1, counted: true, reviewed_sha: signoffSha }] : [];
  const at = new Date().toISOString();
  const t = {
    schema: 1,
    id: slug,
    title: slug,
    stage,
    epoch: 0,
    mandate_path: path.join(repo, "mandate.md"),
    scope: ["a.txt"],
    blast_radius: [{ caller: "a.txt", expect: "unchanged" }],
    egm: { required: false, triggers: [], status: "approved", reason: null, report_path: null, report_sha256: null, by: null, at: null },
    worktree: worktree ?? null,
    base_sha: base,
    assignment: { owner },
    rounds,
    senior: { required: false, reasons: [] },
    signoffs,
    gates: [],
    blocked: null,
    closed: null,
    history: [],
    created: at,
    updated: at,
  };
  const tpath = path.join(repo, ".opencode", "board", "tickets", `${slug}.json`);
  fs.writeFileSync(tpath, JSON.stringify(t, null, 2) + "\n");
  return tpath;
}

const FINDINGS = `VERDICT: APPROVED
TESTS: ok
BLAST RADIUS:
- bin/x.mjs:1 - unchanged
TOKEN SURFACE:
- ok — no token surface
1. [minor] none.
SENIOR_REVIEW: not-needed - small
`;

// A desk ticket.json in a fresh run dir plus the queued/done/verdict events handleEvent steps on.
function mergeRun(h, stream, slug, { worktree, repo, reviewedSha }) {
  const runDir = path.join(h, "reports", slug);
  fs.mkdirSync(runDir, { recursive: true });
  const t = {
    ticket: slug,
    worktree,
    branch: `feat/${slug}`,
    base: "main",
    mandate: path.join(runDir, "mandate.md"),
    report: path.join(runDir, "report.md"),
    max_rounds: 3,
    senior_trigger: null,
    repo,
    merge: "ff",
  };
  fs.writeFileSync(t.mandate, "mandate\n");
  fs.writeFileSync(t.report, "report\n");
  const ticketPath = path.join(runDir, "ticket.json");
  fs.writeFileSync(ticketPath, JSON.stringify(t));
  const out = path.join(runDir, "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  const findings = path.join(runDir, "findings-r1.md");
  fs.writeFileSync(findings, FINDINGS);
  const run = `${slug}/worker-r1`;
  inHome(h, undefined, () => {
    appendEvent(stream, { key: `run:${run}:queued`, kind: "queued", run, out, pid: 1, pid_start: null, agent: "worker", ticket: ticketPath });
    appendEvent(stream, { key: `run:${run}:done`, kind: "run-done", run, out, agent: "worker", exit: 0, outcome: "done", session: "ses_1" });
    appendEvent(stream, { key: `verdict:${run}`, kind: "verdict", run, effective: "APPROVED", senior: false, findings, reviewed_sha: reviewedSha, guardedCheck: "ok", guarded: null, guardedSigned: false });
  });
  return { runDir, ticketPath, run, key: `verdict:${run}` };
}

// The merge-chain env: fixture repo counts as the desk repo, a runtime stub bin dir stands in for
// the checkout's bin/, no notify, live mode, and no ORCH_BOARD_BIN so the real board.mjs verifies
// (cwd = the fixture repo).
const mergeEnv = (repo, extra = {}) => ({
  ORCH_DESK_REPO_ROOT: repo,
  ORCH_DESK_BIN_DIR: stubBin(),
  ORCH_NO_NOTIFY: "1",
  ORCH_BOARD_BIN: undefined,
  ORCH_DAEMON_DRY_RUN: undefined,
  ...extra,
});

function writeAutoPush(h, on) {
  const dir = path.join(h, ".config", "orchestrator");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ auto_push: on }));
}

// ---------------------------------------------------------------- (a) working board ticket: no merge, paged, worktree stays

test("board working -> merge-needs-board working, main unchanged, worktree still present", async () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const f = ffRepo({ slug: "t-ff-a" });
  writeBoardTicket(f.repo, "t-ff-a", { stage: "working", base: f.base, worktree: f.wt });
  const { ticketPath, key } = mergeRun(h, stream, "t-ff-a", { worktree: f.wt, repo: f.repo, reviewedSha: f.head });
  const r = await inHome(h, mergeEnv(f.repo), () => handleEvent(stream, key, undefined));
  assert.equal(r.outcome, "paged", JSON.stringify(r));
  assert.match(escText(h), /merge-needs-board working/, "the page names the board stage");
  assert.match(escText(h), new RegExp(`merge-needs-board working t-ff-a/worker-r1`), "the page names the run");
  assert.match(escText(h), /board\.mjs signoff t-ff-a --by critic --owner s1/, "the page names the signoff command");
  assert.match(escText(h), /board\.mjs gates t-ff-a --owner s1/, "the page names the gates command");
  assert.match(escText(h), /board\.mjs ready t-ff-a --owner s1/, "the page names the ready command");
  assert.equal(f.mainRev(), f.base, "main is unchanged: nothing merged");
  assert.ok(fs.existsSync(f.wt), "the worktree stays for signoff/gates/ready");
  assert.ok(!fs.existsSync(path.join(h, "stub-bin.log")), "install never ran");
  const t = JSON.parse(fs.readFileSync(path.join(f.repo, ".opencode", "board", "tickets", "t-ff-a.json"), "utf8"));
  assert.equal(t.stage, "working", "the board ticket is untouched");
});

// ---------------------------------------------------------------- (b) ready + signoff at the sha: the ff merge happens

test("board ready with signoff at the sha -> ff merge lands", async () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const f = ffRepo({ slug: "t-ff-b" });
  const tpath = writeBoardTicket(f.repo, "t-ff-b", { stage: "ready", signoffSha: f.head, base: f.base, worktree: f.wt });
  const { ticketPath, key } = mergeRun(h, stream, "t-ff-b", { worktree: f.wt, repo: f.repo, reviewedSha: f.head });
  const stubLog = path.join(h, "stub-bin.log");
  writeAutoPush(h, false); // merged, not pushed: the origin remote is this test's business, not the merge's
  const r = await inHome(h, mergeEnv(f.repo, { ORCH_STUB_BIN_LOG: stubLog }), () => handleEvent(stream, key, undefined));
  assert.equal(r.outcome, "merged", JSON.stringify(r));
  assert.ok(r.line.startsWith(`merged ${f.head}`), `merged line names the sha: ${r.line}`);
  assert.equal(f.mainRev(), f.head, "main fast-forwarded to the reviewed sha");
  const calls = fs.readFileSync(stubLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(calls[0], ["install"], "install ran after the merge");
  assert.deepEqual(calls[1], ["install", "--check"], "install --check ran after install");
  assert.deepEqual(calls[2], ["wt-finish", f.wt, "--delete-branch"], "wt-finish ran last");
  const after = JSON.parse(fs.readFileSync(tpath, "utf8"));
  assert.equal(after.stage, "shipped", "the merge shipped the ready board ticket");
  assert.equal(escText(h), "", "no page on the merge path");
});

// ---------------------------------------------------------------- (c) ready but signed at another sha: paged, no merge

test("board ready with signoff at another sha -> merge-needs-board ready, main unchanged", async () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const f = ffRepo({ slug: "t-ff-c" });
  writeBoardTicket(f.repo, "t-ff-c", { stage: "ready", signoffSha: f.base, base: f.base, worktree: f.wt });
  const { ticketPath, key } = mergeRun(h, stream, "t-ff-c", { worktree: f.wt, repo: f.repo, reviewedSha: f.head });
  const r = await inHome(h, mergeEnv(f.repo), () => handleEvent(stream, key, undefined));
  assert.equal(r.outcome, "paged", JSON.stringify(r));
  assert.match(escText(h), /merge-needs-board ready/, "the page names the board stage even when it is ready");
  assert.equal(f.mainRev(), f.base, "main is unchanged: nothing merged");
  assert.ok(fs.existsSync(f.wt), "the worktree stays");
});

// ---------------------------------------------------------------- (d) no board file: the gate is skipped, today's outcome stands

test("no board file -> no board gate, guarded fail-closed as before, main unchanged", async () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const f = ffRepo({ slug: "t-ff-d", board: false });
  const { ticketPath, key } = mergeRun(h, stream, "t-ff-d", { worktree: f.wt, repo: f.repo, reviewedSha: f.head });
  const r = await inHome(h, mergeEnv(f.repo), () => handleEvent(stream, key, undefined));
  assert.equal(r.outcome, "paged", JSON.stringify(r));
  assert.match(escText(h), /merge-guarded check-unavailable/, "without board data the guarded re-check still fails closed");
  assert.doesNotMatch(escText(h), /merge-needs-board/, "the board gate never fires without a board file");
  assert.equal(f.mainRev(), f.base, "main is unchanged: nothing merged");
});

// ---------------------------------------------------------------- (e) wt-finish FAIL on stdout reaches the page

test("failing wt-finish prints its FAIL line on stdout -> the page carries it", async () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const f = ffRepo({ slug: "t-ff-e" });
  writeBoardTicket(f.repo, "t-ff-e", { stage: "ready", signoffSha: f.head, base: f.base, worktree: f.wt });
  const { ticketPath, key } = mergeRun(h, stream, "t-ff-e", { worktree: f.wt, repo: f.repo, reviewedSha: f.head });
  const stubLog = path.join(h, "stub-bin.log");
  writeAutoPush(h, false);
  const r = await inHome(h, mergeEnv(f.repo, {
    ORCH_STUB_BIN_LOG: stubLog,
    ORCH_WT_FINISH_FAIL: "1",
    ORCH_WT_FINISH_FAIL_LINE: "FAIL worktree-busy held by pid 4242 (stub)",
  }), () => handleEvent(stream, key, undefined));
  assert.equal(r.outcome, "paged", JSON.stringify(r));
  assert.match(escText(h), /wt-finish-failed FAIL worktree-busy held by pid 4242 \(stub\)/,
    "the page carries wt-finish's stdout FAIL line instead of an empty detail");
  assert.equal(f.mainRev(), f.head, "the merge itself landed before wt-finish failed");
  const calls = fs.readFileSync(stubLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(calls.slice(0, 2), [["install"], ["install", "--check"]], "install ran before wt-finish");
  assert.ok(fs.existsSync(f.wt), "the worktree stays: wt-finish never removed it");
});

// ---------------------------------------------------------------- step2 reads the first non-empty of stderr/stdout

test("step2 prefers stderr: a stderr FAIL line wins over a stdout one", async () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const f = ffRepo({ slug: "t-ff-f" });
  writeBoardTicket(f.repo, "t-ff-f", { stage: "ready", signoffSha: f.head, base: f.base, worktree: f.wt });
  const { ticketPath, key } = mergeRun(h, stream, "t-ff-f", { worktree: f.wt, repo: f.repo, reviewedSha: f.head });
  writeAutoPush(h, false);
  const r = await inHome(h, mergeEnv(f.repo, { ORCH_WT_FINISH_STDERR: "1" }), () => handleEvent(stream, key, undefined));
  assert.equal(r.outcome, "paged", JSON.stringify(r));
  assert.match(escText(h), /wt-finish-failed FAIL wt-stderr-marker/, "stderr wins");
  assert.doesNotMatch(escText(h), /wt-stdout-marker/, "stdout loses when stderr is non-empty");
});

// ---------------------------------------------------------------- the command text names board.mjs verify in the merge steps

test("frood-desk.md merge steps require board.mjs verify before git merge --ff-only", () => {
  const md = fs.readFileSync(path.join(HERE, "..", "commands", "frood-desk.md"), "utf8");
  const mergeAt = md.indexOf("ESCALATE merge");
  const seniorAt = md.indexOf("ESCALATE senior", mergeAt);
  assert.ok(mergeAt !== -1 && seniorAt !== -1 && seniorAt > mergeAt, "the merge steps sit between ESCALATE merge and ESCALATE senior");
  const section = md.slice(mergeAt, seniorAt);
  assert.match(section, /board\.mjs verify/, "the merge steps name board.mjs verify");
  assert.ok(section.indexOf("board.mjs verify") < section.indexOf("git merge --ff-only"),
    "verify comes before the ff-merge in the merge steps");
  assert.match(section, /signoff.*gates.*ready/s, "the merge steps name the signoff -> gates -> ready path");
});
