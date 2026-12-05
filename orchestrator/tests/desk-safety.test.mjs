import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
// desk.mjs reads ORCH_OC_WORKER once, at module load. Point it at a script that does not exist while this file
// imports desk.mjs, so an in-process test that regresses into a real spawn fails locally instead of launching
// a real detached oc-worker run.
const SAVED_OC_WORKER = process.env.ORCH_OC_WORKER;
process.env.ORCH_OC_WORKER = path.join(os.tmpdir(), `orch-no-oc-worker-safety-${process.pid}.mjs`);
const { handleEvent, sessionDriven, wakeHolder } = await import("../bin/desk.mjs");
if (SAVED_OC_WORKER === undefined) delete process.env.ORCH_OC_WORKER;
else process.env.ORCH_OC_WORKER = SAVED_OC_WORKER;
import { appendEvent, appendAck, orchRoot, readAckLines } from "../bin/handoff.mjs";
import { gate } from "../bin/verdict-gate.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "desk.mjs");
const require = createRequire(import.meta.url);
const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});
const REAL_HOME = os.homedir();

function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-safety-"));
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
function inHome(h, now, fn) {
  const saved = { ORCH_HOME: process.env.ORCH_HOME, ORCH_NOW_MS: process.env.ORCH_NOW_MS };
  process.env.ORCH_HOME = h;
  if (now !== undefined) process.env.ORCH_NOW_MS = String(now);
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  if (path.resolve(orchRoot()) === path.resolve(REAL_HOME)) {
    restore();
    throw new Error("orchRoot resolved to the real home — refusing");
  }
  let out;
  try {
    out = fn();
  } catch (e) {
    restore();
    throw e;
  }
  if (out && typeof out.then === "function") {
    return (async () => {
      try {
        return await out;
      } finally {
        restore();
      }
    })();
  }
  restore();
  return out;
}
const cli = (h, args, extraEnv = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd: h, env: { ...process.env, ORCH_HOME: h, WORKER_SLOTS: "3", ORCH_NO_PACE: "1", ...extraEnv }, encoding: "utf8", timeout: 60000 });
const cliLines = (h, args, extraEnv = {}) => {
  const r = cli(h, args, extraEnv);
  return { ...r, lines: r.stdout.split("\n").filter(Boolean) };
};
const eventsOf = (h, name = "s1") =>
  fs.readFileSync(path.join(sdir(h), `${name}.events.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

// ---------------------------------------------------------------- fixtures

// A real git repo: `main` at `base`, then a `feat` branch with one more commit.
function gitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-safety-git-"));
  CLEAN.push(dir);
  const g = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  g("init", "-b", "main");
  g("config", "user.email", "safety@example.test");
  g("config", "user.name", "safety");
  g("config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  g("add", "a.txt");
  g("commit", "-m", "base");
  const base = g("rev-parse", "HEAD");
  g("checkout", "-b", "feat");
  return { dir, g, base, head: () => g("rev-parse", "HEAD") };
}

// A board root for a desk ticket: adapter.json plus one ticket file. The ticket carries no `rounds` key
// unless the caller passes some, so boardRounds() reads it as "no board" by default.
function boardRoot({ slug, owner = "s1", baseSha, worktree = null, scope = null, stage = "working", rounds = undefined, signoffs = [], guarded = ["ops/**"], egm = [], max_rounds, extensions }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-safety-board-"));
  CLEAN.push(root);
  fs.mkdirSync(path.join(root, ".opencode", "board", "tickets"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".opencode", "board", "adapter.json"),
    JSON.stringify({ base: "main", guarded_paths: guarded, egm_paths: egm }, null, 2) + "\n",
  );
  const ticket = { id: slug, stage, base_sha: baseSha, assignment: { owner }, signoffs };
  if (rounds !== undefined) ticket.rounds = rounds;
  if (worktree) ticket.worktree = worktree;
  if (scope) ticket.scope = scope;
  if (max_rounds !== undefined) ticket.max_rounds = max_rounds;
  if (extensions !== undefined) ticket.extensions = extensions;
  fs.writeFileSync(path.join(root, ".opencode", "board", "tickets", `${slug}.json`), JSON.stringify(ticket, null, 2) + "\n");
  return root;
}

// A desk ticket.json in a fresh run dir + home stream.
function deskTicket(h, stream, slug, { worktree, repo, base = "main" }) {
  const runDir = path.join(h, "reports", slug);
  fs.mkdirSync(runDir, { recursive: true });
  const t = {
    ticket: slug,
    worktree,
    branch: `feat/${slug}`,
    base,
    mandate: path.join(runDir, "mandate.md"),
    report: path.join(runDir, "report.md"),
    max_rounds: 3,
    senior_trigger: null,
    repo,
    merge: "ff",
  };
  fs.writeFileSync(t.mandate, "mandate\n");
  fs.writeFileSync(t.report, "report\n");
  fs.writeFileSync(path.join(runDir, "ticket.json"), JSON.stringify(t));
  return { runDir, ticket: t, ticketPath: path.join(runDir, "ticket.json") };
}

const FINDINGS = `VERDICT: APPROVED
TESTS: npm test -> 200 pass
BLAST RADIUS:
- bin/x.mjs:1 - unchanged
TOKEN SURFACE:
- ok — no token surface
1. [minor] none.
SENIOR_REVIEW: not-needed - small
`;

// A reviewed worker run: queued + done events, worker receipt, and APPROVED findings + critic receipt.
function reviewedRun(h, stream, slug, runDir, outName = "worker-r1.md", findingsName = "findings-r1.md") {
  const out = path.join(runDir, outName);
  fs.writeFileSync(out, "done\n");
  const findings = path.join(runDir, findingsName);
  fs.writeFileSync(findings, FINDINGS);
  fs.writeFileSync(
    `${out}.receipt.json`,
    JSON.stringify({ agent: "worker", model: "opencode-go/mimo-v2.6-flash", session: "ses_1", exit: 0, out, first_line: "RESULT: DONE", verdict: "RESULT: DONE" }),
  );
  fs.writeFileSync(`${findings}.receipt.json`, JSON.stringify({ agent: "critic", model: "commandcode/claude-haiku-5-5", session: "ses_2", exit: 0, first_line: "VERDICT: APPROVED" }));
  const ticketPath = path.join(runDir, "ticket.json");
  inHome(h, undefined, () => {
    appendEvent(stream, { key: `run:${slug}/${path.basename(out, ".md")}:queued`, kind: "queued", run: `${slug}/${path.basename(out, ".md")}`, out, pid: 1, pid_start: null, agent: "worker", ticket: ticketPath });
    appendEvent(stream, { key: `run:${slug}/${path.basename(out, ".md")}:done`, kind: "run-done", run: `${slug}/${path.basename(out, ".md")}`, out, agent: "worker", exit: 0, outcome: "done", session: "ses_1", at: new Date().toISOString() });
  });
  return { out, findings, run: `${slug}/${path.basename(out, ".md")}` };
}

// A board.mjs stub: logs its argv as one JSON line per call, exits with ORCH_BOARD_STUB_EXIT (default 0),
// and prints ORCH_BOARD_STUB_STDERR on failure.
function boardStub(runDir) {
  const stub = path.join(runDir, "board-stub.mjs");
  const log = path.join(runDir, "board-stub.log");
  fs.writeFileSync(
    stub,
    `import fs from "node:fs";\n` +
      `const log = process.env.ORCH_BOARD_STUB_LOG;\n` +
      `if (log) fs.appendFileSync(log, JSON.stringify(process.argv.slice(2)) + "\\n");\n` +
      `const code = Number(process.env.ORCH_BOARD_STUB_EXIT ?? 0);\n` +
      `if (code !== 0) console.error(process.env.ORCH_BOARD_STUB_STDERR ?? "board: stub refused");\n` +
      `process.exit(code);\n`,
  );
  return { stub, log, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []) };
}

function mkMailbox(h) {
  const file = path.join(h, ".local", "share", "opencode-peer-mail", "mailbox.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE messages (
      id TEXT PRIMARY KEY, ts INTEGER NOT NULL, from_session TEXT NOT NULL,
      from_title TEXT NOT NULL DEFAULT '', from_branch TEXT NOT NULL DEFAULT '', to_session TEXT NOT NULL,
      subject TEXT NOT NULL, body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread','read','acked')),
      expires_at INTEGER NOT NULL);`);
    db.exec(`CREATE TABLE peers (
      session_id TEXT PRIMARY KEY, harness TEXT NOT NULL DEFAULT 'claude', title TEXT NOT NULL DEFAULT '',
      directory TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '',
      first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);`);
  } finally {
    db.close();
  }
  return file;
}
const mailTo = (file, to) => {
  if (!fs.existsSync(file)) return [];
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT subject, body FROM messages WHERE to_session = ? ORDER BY ts, rowid").all(to);
  } finally {
    db.close();
  }
};
const HOLDER = "ses_holder0000000000000000";

// ---------------------------------------------------------------- pass bar 1: one board round per verdict

test("board round: an APPROVED verdict records exactly one board.mjs round; a second sight records none", () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const repo = gitRepo();
  const slug = "t9";
  const board = boardRoot({ slug, baseSha: repo.base });
  const { runDir } = deskTicket(h, stream, slug, { worktree: repo.dir, repo: board });
  const { run, findings } = reviewedRun(h, stream, slug, runDir);
  const { stub, calls } = boardStub(runDir);
  const env = { ORCH_BOARD_BIN: stub, ORCH_BOARD_STUB_LOG: path.join(runDir, "board-stub.log") };

  const first = cliLines(h, ["verdict", stream, run, "--findings", findings], env);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(first.lines, [`KEY verdict:${run}`]);
  const sha = repo.head();
  assert.deepEqual(calls(), [[
    "round", slug, "--owner", "s1",
    "--worker-receipt", `${path.join(runDir, "worker-r1.md")}.receipt.json`,
    "--findings", findings,
    "--reviewed-sha", sha,
    "--critic-receipt", `${findings}.receipt.json`,
    "--repo", board,
  ]], "exactly one board round with the right flags");
  // The verdict event carries the guarded-diff fields for the step that follows.
  const ev = eventsOf(h, stream).find((e) => e.key === `verdict:${run}`);
  assert.equal(ev.guarded, null);
  assert.equal(ev.guardedCheck, "ok", "a.txt touches no guarded path");
  assert.equal(ev.guardedSigned, false);

  // A second sight of the same verdict makes no second call.
  const second = cliLines(h, ["verdict", stream, run, "--findings", findings], env);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(second.lines, [`KEY verdict:${run}`]);
  assert.equal(calls().length, 1, "no second board round call");

  // And the step that follows merges at the reviewed sha.
  const step = cliLines(h, ["step", stream, `verdict:${run}`]);
  assert.match(step.lines[0], new RegExp(`^ESCALATE merge \\S+ticket\\.json ${sha}$`), step.stderr);
});

// ---------------------------------------------------------------- pass bar 3: guarded diffs never merge unsigned

// A repo whose feat branch touches a guarded path, with a board ticket over it.
function guardedFixture(h, stream, slug, { guarded = ["ops/**"], signoffs = [] } = {}) {
  const repo = gitRepo();
  const wt = repo.dir;
  fs.mkdirSync(path.join(wt, "ops"), { recursive: true });
  fs.writeFileSync(path.join(wt, "ops", "x.sh"), "#!/bin/sh\nexit 0\n");
  repo.g("add", "ops/x.sh");
  repo.g("commit", "-m", "touch a guarded path");
  const head = repo.head();
  const board = boardRoot({ slug, baseSha: repo.base, signoffs, guarded });
  const { runDir } = deskTicket(h, stream, slug, { worktree: wt, repo: board });
  const { run, findings } = reviewedRun(h, stream, slug, runDir);
  const { stub } = boardStub(runDir);
  const env = { ORCH_BOARD_BIN: stub };
  return { repo, board, runDir, run, findings, head, env };
}

test("guarded diff without a senior signoff escalates senior (guarded: ops/x.sh)", () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const f = guardedFixture(h, stream, "t9");
  const v = cliLines(h, ["verdict", stream, f.run, "--findings", f.findings], f.env);
  assert.equal(v.status, 0, v.stderr);
  const ev = eventsOf(h, stream).find((e) => e.key === `verdict:${f.run}`);
  assert.equal(ev.guarded, "ops/x.sh", "the guarded check names the first matched path");
  assert.equal(ev.guardedCheck, "ok");
  assert.equal(ev.guardedSigned, false);
  const step = cliLines(h, ["step", stream, `verdict:${f.run}`]);
  assert.equal(step.lines[0], `ESCALATE senior ${f.findings} (guarded: ops/x.sh)`);
});

test("guarded diff with a live senior signoff at the sha merges", () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const repo = gitRepo();
  const wt = repo.dir;
  fs.mkdirSync(path.join(wt, "ops"), { recursive: true });
  fs.writeFileSync(path.join(wt, "ops", "x.sh"), "#!/bin/sh\nexit 0\n");
  repo.g("add", "ops/x.sh");
  repo.g("commit", "-m", "touch a guarded path");
  const head = repo.head();
  const board = boardRoot({
    slug: "t9",
    baseSha: repo.base,
    signoffs: [{ by: "senior", model: "commandcode/claude-opus-4-6", free: false, reviewed_sha: head, at: new Date().toISOString(), invalidated_by: null }],
  });
  const { runDir } = deskTicket(h, stream, "t9", { worktree: wt, repo: board });
  const { run, findings } = reviewedRun(h, stream, "t9", runDir);
  const { stub } = boardStub(runDir);
  const v = cliLines(h, ["verdict", stream, run, "--findings", findings], { ORCH_BOARD_BIN: stub });
  assert.equal(v.status, 0, v.stderr);
  const ev = eventsOf(h, stream).find((e) => e.key === `verdict:${run}`);
  assert.equal(ev.guarded, "ops/x.sh");
  assert.equal(ev.guardedSigned, true, "the live senior signoff at the sha covers the guarded diff");
  const step = cliLines(h, ["step", stream, `verdict:${run}`]);
  assert.match(step.lines[0], new RegExp(`^ESCALATE merge \\S+ticket\\.json ${head}$`), step.stderr);
});

test("non-guarded diff merges", () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  // a.txt only: the default guarded_paths ["ops/**"] do not match.
  const repo = gitRepo();
  const slug = "t9";
  const board = boardRoot({ slug, baseSha: repo.base });
  const { runDir } = deskTicket(h, stream, slug, { worktree: repo.dir, repo: board });
  const { run, findings } = reviewedRun(h, stream, slug, runDir);
  const { stub } = boardStub(runDir);
  const v = cliLines(h, ["verdict", stream, run, "--findings", findings], { ORCH_BOARD_BIN: stub });
  assert.equal(v.status, 0, v.stderr);
  const step = cliLines(h, ["step", stream, `verdict:${run}`]);
  assert.match(step.lines[0], new RegExp(`^ESCALATE merge \\S+ticket\\.json ${repo.head()}$`), step.stderr);
});

test("unreadable adapter fails closed: ESCALATE senior (guarded-check unavailable)", () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const repo = gitRepo();
  const slug = "t9";
  const board = boardRoot({ slug, baseSha: repo.base });
  fs.rmSync(path.join(board, ".opencode", "board", "adapter.json"));
  const { runDir } = deskTicket(h, stream, slug, { worktree: repo.dir, repo: board });
  const { run, findings } = reviewedRun(h, stream, slug, runDir);
  const { stub } = boardStub(runDir);
  const v = cliLines(h, ["verdict", stream, run, "--findings", findings], { ORCH_BOARD_BIN: stub });
  assert.equal(v.status, 0, v.stderr);
  const ev = eventsOf(h, stream).find((e) => e.key === `verdict:${run}`);
  assert.equal(ev.guardedCheck, "unavailable");
  const step = cliLines(h, ["step", stream, `verdict:${run}`]);
  assert.equal(step.lines[0], `ESCALATE senior ${findings} (guarded-check unavailable)`);
});

// ---------------------------------------------------------------- pass bar 2: a refused round escalates, never retries

test("board refusal: a non-zero board round becomes ESCALATE board-round, with no merge or resume", () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const repo = gitRepo();
  const slug = "t9";
  const board = boardRoot({ slug, baseSha: repo.base });
  const { runDir } = deskTicket(h, stream, slug, { worktree: repo.dir, repo: board });
  const { run, findings } = reviewedRun(h, stream, slug, runDir);
  const { stub, calls } = boardStub(runDir);
  const env = {
    ORCH_BOARD_BIN: stub,
    ORCH_BOARD_STUB_LOG: path.join(runDir, "board-stub.log"),
    ORCH_BOARD_STUB_EXIT: "1",
    ORCH_BOARD_STUB_STDERR: "board: 3 counted rounds already — a 4th round is refused",
  };

  const v = cliLines(h, ["verdict", stream, run, "--findings", findings], env);
  assert.equal(v.status, 0, v.stderr);
  const stored = eventsOf(h, stream).find((e) => e.key === `verdict:${run}`);
  assert.equal(stored.boardRound, "board: 3 counted rounds already — a 4th round is refused");

  const step = cliLines(h, ["step", stream, `verdict:${run}`]);
  assert.equal(step.lines[0], "ESCALATE board-round board: 3 counted rounds already — a 4th round is refused");
  // Never retry a refused round: the stored decision replays, no new board call.
  const again = cliLines(h, ["step", stream, `verdict:${run}`]);
  assert.equal(again.lines[0], step.lines[0]);
  assert.equal(calls().length, 1, "the refused round is never retried");
});

// EGM C: the real board.mjs at the round cap blocks the ticket and still exits 0 — the desk reads the
// stage back and escalates `board-round <reason>: <note>`, with no further action on that event.
test("board cap: the real board.mjs blocks at 3 counted rounds; the desk escalates board-round", () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const FIX = path.join(HERE, "fixtures", "board");
  // The board repo is itself a git repo (claim requires the worktree inside it); the ticket's worktree is
  // a real git worktree, exactly like board.test.mjs mk().
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-safety-cap-"));
  CLEAN.push(root);
  const g = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  g("init", "-b", "main");
  g("config", "user.email", "safety@example.test");
  g("config", "user.name", "safety");
  g("config", "commit.gpgsign", "false");
  fs.mkdirSync(path.join(root, ".opencode", "board"), { recursive: true });
  fs.writeFileSync(path.join(root, ".opencode", "board", "adapter.json"), JSON.stringify({ base: "main", branch_prefix: "feat/", gates: [["node", "-e", "0"]], guarded_paths: [], egm_paths: [], stale_minutes: 45 }));
  fs.writeFileSync(path.join(root, "README.md"), "cap repo\n");
  g("add", "README.md", ".opencode/board/adapter.json");
  g("commit", "-m", "init");
  const wt = path.join(root, "wt");
  g("worktree", "add", "-b", "feat/t9", wt);
  const wg = (...args) => execFileSync("git", ["-C", wt, ...args], { encoding: "utf8" }).trim();
  fs.mkdirSync(path.join(wt, "bin"), { recursive: true });
  fs.writeFileSync(path.join(wt, "bin", "work.mjs"), "export const n = 1;\n");
  wg("add", "bin/work.mjs");
  wg("commit", "-m", "ticket work");
  const head = wg("rev-parse", "HEAD");
  const board = (...args) => spawnSync(process.execPath, [path.join(HERE, "..", "bin", "board.mjs"), ...args], { cwd: root, env: { ...process.env, ORCH_HOME: path.join(root, "orch-home") }, encoding: "utf8", timeout: 60000 });
  const mandate = path.join(root, "mandate.md");
  fs.copyFileSync(path.join(FIX, "mandate.md"), mandate);
  const inputs = path.join(root, "inputs");
  fs.mkdirSync(inputs, { recursive: true });
  const cp = (rel) => {
    const dst = path.join(inputs, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(FIX, rel), dst);
    return dst;
  };
  const workerReceipt = cp("receipts/worker-done.json");
  const criticReceipt = cp("receipts/critic-paid.json");
  const approved = fs.readFileSync(path.join(FIX, "findings/approved.md"), "utf8");
  const findingsFor = (n) => {
    const dst = path.join(inputs, `approved-r${n}.md`);
    fs.writeFileSync(dst, approved.replace("TESTS:", `TESTS: round ${n}`));
    return dst;
  };
  assert.equal(board("create", "t9", "--mandate", mandate, "--scope", "bin/**").status, 0);
  assert.equal(board("egm", "t9", "waive", "--reason", "no persisted format, no public interface", "--by", "rick").status, 0);
  assert.equal(board("claim", "t9", "--owner", "s1", "--harness", "claude", "--worktree", wt).status, 0);
  for (const n of [1, 2, 3]) {
    const r = board("round", "t9", "--owner", "s1", "--worker-receipt", workerReceipt, "--findings", findingsFor(n), "--critic-receipt", criticReceipt, "--reviewed-sha", head);
    assert.equal(r.status, 0, r.stderr);
  }
  // New work after the third round: the desk verdict reviews a fresh head, so the board sees a 4th review
  // (not the already-counted sha) and the cap blocks the ticket.
  fs.writeFileSync(path.join(wt, "bin", "more.mjs"), "export const m = 2;\n");
  wg("add", "bin/more.mjs");
  wg("commit", "-m", "more work");
  const head2 = wg("rev-parse", "HEAD");
  assert.notEqual(head2, head);
  // The desk verdict reviews the same head with new findings: the 4th round blocks the ticket (exit 0).
  const slug = "t9";
  const { runDir } = deskTicket(h, stream, slug, { worktree: wt, repo: root, base: "main" });
  const { run, findings } = reviewedRun(h, stream, slug, runDir);
  fs.writeFileSync(findings, approved.replace("TESTS:", "TESTS: desk round"));

  const v = cliLines(h, ["verdict", stream, run, "--findings", findings]);
  assert.equal(v.status, 0, v.stderr);
  const after = JSON.parse(fs.readFileSync(path.join(root, ".opencode", "board", "tickets", `${slug}.json`), "utf8"));
  assert.equal(after.stage, "blocked", "the 4th round blocked the ticket");
  assert.equal(after.blocked.reason, "rounds_exhausted");
  assert.equal(after.rounds.length, 3, "the refused 4th round is not recorded");
  const stored = eventsOf(h, stream).find((e) => e.key === `verdict:${run}`);
  assert.match(stored.boardRound, /^rounds_exhausted: 3 counted rounds already/, JSON.stringify(stored.boardRound));

  const step = cliLines(h, ["step", stream, `verdict:${run}`]);
  assert.match(step.lines[0], /^ESCALATE board-round rounds_exhausted: /);
});

// ---------------------------------------------------------------- desk (f): board cap is the authority, not ticket.json max_rounds

// Three counted rounds already recorded on the board ticket (lap 3). The desk's ticket.json still says
// max_rounds: 3, but the board ticket's cap (max_rounds or extensions) decides.
// - board max_rounds: 4 → cap 4 → lap 3 < 4 → verdict records round 4, no rounds-exhausted
// - board one extension (+1) → cap 4 → lap 3 < 4 → verdict records round 4, no rounds-exhausted
// - board neither → cap 3 → lap 3 >= 3 → verdict refuses with rounds-exhausted
function capBoardTicket(root, slug, wt, { max_rounds, extensions } = {}) {
  const g = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  g("init", "-b", "main");
  g("config", "user.email", "safety@example.test");
  g("config", "user.name", "safety");
  g("config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(root, "README.md"), "cap repo\n");
  g("add", "README.md");
  g("commit", "-m", "init");
  const baseSha = g("rev-parse", "main");
  const now = new Date().toISOString();
  const rounds = [1, 2, 3].map((n) => ({
    n,
    at: now,
    counted: true,
    worker: { outcome: "done", agent: "worker", model: "opencode-go/mimo-v2.6-flash", receipt_sha256: "0".repeat(64) },
    critic: { source: "receipt", alias: "critic", model: "commandcode/claude-haiku-5-5", free: false, free_source: "model:commandcode/claude-haiku-5-5", critic_verdict: "APPROVED", effective: "APPROVED", reasons: [], findings_sha256: "0".repeat(64), receipt_sha256: "0".repeat(64) },
    reviewed_sha: `00000000000000000000000000000000000000${n}`,
    cost: 0,
    senior_needed: false,
  }));
  fs.writeFileSync(
    path.join(root, ".opencode", "board", "tickets", `${slug}.json`),
    JSON.stringify({
      schema: 1,
      id: slug,
      title: slug,
      stage: "working",
      epoch: 0,
      mandate_path: "/tmp/orch-safety-cap/mandate.md",
      scope: ["bin/**"],
      blast_radius: [{ caller: "bin/x.mjs", expect: "unchanged" }],
      egm: { required: false, triggers: [], status: "waived", reason: null, report_path: null, report_sha256: null, by: null, at: null },
      worktree: wt,
      base_sha: baseSha,
      assignment: { owner: "s1" },
      rounds,
      signoffs: [],
      gates: [],
      history: [{ at: now, cmd: "create", from: null, to: "working", by: "s1", note: null }],
      senior: { required: false, reasons: [] },
      blocked: null,
      closed: null,
      created: now,
      updated: now,
      max_rounds,
      extensions,
    }, null, 2) + "\n",
  );
}

test("desk cap (f): board max_rounds: 4 or one extension does not escalate at lap 3; neither does", () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const FIX = path.join(HERE, "fixtures", "board");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-safety-cap-f-"));
  CLEAN.push(root);
  const g = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  g("init", "-b", "main");
  g("config", "user.email", "safety@example.test");
  g("config", "user.name", "safety");
  g("config", "commit.gpgsign", "false");
  fs.mkdirSync(path.join(root, ".opencode", "board"), { recursive: true });
  fs.writeFileSync(path.join(root, ".opencode", "board", "adapter.json"), JSON.stringify({ base: "main", branch_prefix: "feat/", gates: [["node", "-e", "0"]], guarded_paths: [], egm_paths: [], stale_minutes: 45 }));
  fs.writeFileSync(path.join(root, "README.md"), "cap repo\n");
  g("add", "README.md", ".opencode/board/adapter.json");
  g("commit", "-m", "init");
  const wt = path.join(root, "wt");
  g("worktree", "add", "-b", "feat/t9", wt);
  const wg = (...args) => execFileSync("git", ["-C", wt, ...args], { encoding: "utf8" }).trim();
  fs.mkdirSync(path.join(wt, "bin"), { recursive: true });
  fs.writeFileSync(path.join(wt, "bin", "work.mjs"), "export const n = 1;\n");
  wg("add", "bin/work.mjs");
  wg("commit", "-m", "ticket work");
  const head = wg("rev-parse", "HEAD");
  const baseSha = g("rev-parse", "main");
  const approved = fs.readFileSync(path.join(FIX, "findings/approved.md"), "utf8");

  const scenarios = [
    { label: "max_rounds: 4", max_rounds: 4, extensions: undefined, expectEscalate: false },
    { label: "one extension (+1)", max_rounds: undefined, extensions: [{ rounds: 1, by: "human", note: "owner approved the extra round in chat", at: new Date().toISOString(), after_round: 3, lap: 0 }], expectEscalate: false },
    { label: "neither", max_rounds: undefined, extensions: undefined, expectEscalate: true },
  ];

  for (const sc of scenarios) {
    const slug = `t9-${sc.label.replace(/[^a-z0-9-]/g, "-")}`;
    const boardRoot2 = fs.mkdtempSync(path.join(os.tmpdir(), "orch-safety-board-f-"));
    CLEAN.push(boardRoot2);
    fs.mkdirSync(path.join(boardRoot2, ".opencode", "board", "tickets"), { recursive: true });
    fs.writeFileSync(path.join(boardRoot2, ".opencode", "board", "adapter.json"), JSON.stringify({ base: "main", branch_prefix: "feat/", gates: [["node", "-e", "0"]], guarded_paths: [], egm_paths: [], stale_minutes: 45 }));
    capBoardTicket(boardRoot2, slug, wt, { max_rounds: sc.max_rounds, extensions: sc.extensions });
    const { runDir } = deskTicket(h, stream, slug, { worktree: wt, repo: boardRoot2, base: "main" });
    const { run, findings } = reviewedRun(h, stream, slug, runDir);
    fs.writeFileSync(findings, approved.replace("TESTS:", `TESTS: ${sc.label}`));

    const v = cliLines(h, ["verdict", stream, run, "--findings", findings]);
    assert.equal(v.status, 0, `${sc.label}: verdict status: ${v.stderr}`);
    const stored = eventsOf(h, stream).find((e) => e.key === `verdict:${run}`);
    if (sc.expectEscalate) {
      assert.match(stored.boardRound, /^rounds_exhausted: /, `${sc.label}: verdict should refuse with rounds-exhausted`);
      const step = cliLines(h, ["step", stream, `verdict:${run}`]);
      assert.match(step.lines[0], /^ESCALATE board-round rounds_exhausted: /, `${sc.label}: step should escalate`);
    } else {
      // board cap (4) permits round 4: recordVerdictRound succeeds (boardRound null/absent — not a refusal),
      // and the 4th round is recorded on the board ticket, which is not blocked.
      assert.ok(!stored.boardRound || !/^rounds_exhausted/.test(String(stored.boardRound)), `${sc.label}: verdict should record round 4, not refuse; got ${stored.boardRound}`);
      const after = JSON.parse(fs.readFileSync(path.join(boardRoot2, ".opencode", "board", "tickets", `${slug}.json`), "utf8"));
      assert.equal(after.rounds.length, 4, `${sc.label}: round 4 recorded on the board ticket`);
      assert.equal(after.stage, "working", `${sc.label}: ticket stays working after round 4`);
    }
  }
});

// ---------------------------------------------------------------- pass bar 4: doMerge never merges a guarded diff

const evQ = (run, out, ticketPath, agent = "worker") => ({ key: `run:${run}:queued`, kind: "queued", run, out, pid: 1, pid_start: null, agent, ticket: ticketPath });
const evD = (run, out, over = {}) => ({ key: `run:${run}:done`, kind: "run-done", run, out, agent: "worker", exit: 0, outcome: "done", session: "ses_1", ...over });

test("doMerge refuses a guarded unsigned diff with merge-guarded; main is unchanged", async () => {
  const saved = { ORCH_DAEMON_DRY_RUN: process.env.ORCH_DAEMON_DRY_RUN, ORCH_NO_NOTIFY: process.env.ORCH_NO_NOTIFY };
  delete process.env.ORCH_DAEMON_DRY_RUN;
  process.env.ORCH_NO_NOTIFY = "1";
  try {
    const h = home();
    const stream = "s1";
    mkStream(h, stream);
    const repo = gitRepo();
    const wt = repo.dir;
    fs.mkdirSync(path.join(wt, "ops"), { recursive: true });
    fs.writeFileSync(path.join(wt, "ops", "x.sh"), "#!/bin/sh\nexit 0\n");
    repo.g("add", "ops/x.sh");
    repo.g("commit", "-m", "touch a guarded path");
    const head = repo.head();
    const mainBefore = repo.g("rev-parse", "main");
    const board = boardRoot({ slug: "t9", baseSha: repo.base, guarded: ["ops/**"] });
    const { runDir, ticketPath } = deskTicket(h, stream, "t9", { worktree: wt, repo: board, base: "main" });
    const out = path.join(runDir, "worker-r1.md");
    fs.writeFileSync(out, "done\n");
    // The verdict was recorded clean (guarded-clean fields); the guarded commit is the TOCTOU race doMerge
    // re-checks with fresh disk state.
    const findings = path.join(runDir, "findings-r1.md");
    fs.writeFileSync(findings, FINDINGS);
    inHome(h, undefined, () => {
      appendEvent(stream, evQ("t9/worker-r1", out, ticketPath));
      appendEvent(stream, evD("t9/worker-r1", out));
      appendEvent(stream, { key: "verdict:t9/worker-r1", kind: "verdict", run: "t9/worker-r1", effective: "APPROVED", senior: false, findings, reviewed_sha: head, guardedCheck: "ok", guarded: null, guardedSigned: false });
    });
    const r = await inHome(h, undefined, () => handleEvent(stream, "verdict:t9/worker-r1", undefined));
    assert.equal(r.outcome, "paged", JSON.stringify(r));
    const esc = fs.readFileSync(path.join(h, ".config", "orchestrator", "desk-daemon", "escalations.jsonl"), "utf8");
    assert.match(esc, /merge-guarded ops\/x\.sh/, "the guarded diff pages merge-guarded instead of merging");
    assert.equal(repo.head(), head, "no merge commit landed on the branch");
    assert.equal(repo.g("rev-parse", "main"), mainBefore, "main is unchanged");
  } finally {
    for (const k of ["ORCH_DAEMON_DRY_RUN", "ORCH_NO_NOTIFY"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

// ---------------------------------------------------------------- finding 1: renames do not hide guarded paths

test("guarded file renamed out of its guarded path still escalates senior", () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const repo = gitRepo();
  const wt = repo.dir;
  // ops/x.sh is IN the base (committed on main), then leaves by rename on feat: with rename detection the
  // diff would name only lib/x.sh and read clean; --no-renames lists the old path too, so the guard fires.
  fs.mkdirSync(path.join(wt, "ops"), { recursive: true });
  repo.g("checkout", "-q", "main");
  fs.writeFileSync(path.join(wt, "ops", "x.sh"), "#!/bin/sh\nexit 0\n");
  repo.g("add", "ops/x.sh");
  repo.g("commit", "-m", "guarded file on main");
  const newBase = repo.g("rev-parse", "HEAD");
  repo.g("checkout", "-q", "feat");
  repo.g("merge", "-q", "main");
  fs.mkdirSync(path.join(wt, "lib"), { recursive: true });
  repo.g("mv", "ops/x.sh", "lib/x.sh");
  repo.g("commit", "-m", "rename the guarded file away");
  const head = repo.head();
  const board = boardRoot({ slug: "t9", baseSha: newBase, guarded: ["ops/**"] });
  const { runDir } = deskTicket(h, stream, "t9", { worktree: wt, repo: board });
  const { run, findings } = reviewedRun(h, stream, "t9", runDir);
  const { stub } = boardStub(runDir);
  const v = cliLines(h, ["verdict", stream, run, "--findings", findings], { ORCH_BOARD_BIN: stub });
  assert.equal(v.status, 0, v.stderr);
  const ev = eventsOf(h, stream).find((e) => e.key === `verdict:${run}`);
  assert.equal(ev.guarded, "ops/x.sh", "the rename's old path still matches guarded_paths");
  assert.equal(ev.guardedCheck, "ok");
  const step = cliLines(h, ["step", stream, `verdict:${run}`]);
  assert.equal(step.lines[0], `ESCALATE senior ${findings} (guarded: ops/x.sh)`);
});

// ---------------------------------------------------------------- finding 3: a clean guard reaches the merge chain

test("doMerge lets a guarded-clean ff diff past the guard to the merge chain", async () => {
  const saved = { ORCH_DAEMON_DRY_RUN: process.env.ORCH_DAEMON_DRY_RUN, ORCH_NO_NOTIFY: process.env.ORCH_NO_NOTIFY };
  delete process.env.ORCH_DAEMON_DRY_RUN;
  process.env.ORCH_NO_NOTIFY = "1";
  try {
    const h = home();
    const stream = "s1";
    mkStream(h, stream);
    const repo = gitRepo();
    const wt = repo.dir;
    fs.appendFileSync(path.join(wt, "a.txt"), "more\n");
    repo.g("add", "a.txt");
    repo.g("commit", "-m", "non-guarded work");
    const head = repo.head();
    const board = boardRoot({ slug: "t9", baseSha: repo.base, guarded: ["ops/**"] });
    const { runDir, ticketPath } = deskTicket(h, stream, "t9", { worktree: wt, repo: board, base: "main" });
    const out = path.join(runDir, "worker-r1.md");
    fs.writeFileSync(out, "done\n");
    const findings = path.join(runDir, "findings-r1.md");
    fs.writeFileSync(findings, FINDINGS);
    inHome(h, undefined, () => {
      appendEvent(stream, evQ("t9/worker-r1", out, ticketPath));
      appendEvent(stream, evD("t9/worker-r1", out));
      appendEvent(stream, { key: "verdict:t9/worker-r1", kind: "verdict", run: "t9/worker-r1", effective: "APPROVED", senior: false, findings, reviewed_sha: head, guardedCheck: "ok", guarded: null, guardedSigned: false });
    });
    const r = await inHome(h, undefined, () => handleEvent(stream, "verdict:t9/worker-r1", undefined));
    assert.equal(r.outcome, "paged", JSON.stringify(r));
    const esc = fs.readFileSync(path.join(h, ".config", "orchestrator", "desk-daemon", "escalations.jsonl"), "utf8");
    assert.match(esc, /merge-train/, "the clean diff passes the guard and reaches the merge chain");
    assert.doesNotMatch(esc, /merge-guarded/, "a clean diff never pages merge-guarded");
  } finally {
    for (const k of ["ORCH_DAEMON_DRY_RUN", "ORCH_NO_NOTIFY"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

// ---------------------------------------------------------------- pass bar 6: the wake text states what ran

test("wakeHolder: merged says the sha; a pending merge waits for you, never has-not-merged", () => {
  const saved = { ORCH_DAEMON_DRY_RUN: process.env.ORCH_DAEMON_DRY_RUN, ORCH_NO_NOTIFY: process.env.ORCH_NO_NOTIFY };
  Object.assign(process.env, { ORCH_DAEMON_DRY_RUN: "1", ORCH_NO_NOTIFY: "1" });
  try {
    const h = home();
    const stream = "s1";
    mkStream(h, stream);
    const f = path.join(sdir(h), `${stream}.json`);
    const o = JSON.parse(fs.readFileSync(f, "utf8"));
    Object.assign(o, { held_by: "oc", held_session: HOLDER, held_at: new Date().toISOString() });
    fs.writeFileSync(f, JSON.stringify(o));
    const mailbox = mkMailbox(h);
    const sha = "0123456789abcdef0123456789abcdef01234567";
    inHome(h, undefined, () => {
      // Dry/session-driven path: the desk has not merged — it waits for the holder.
      wakeHolder(stream, "verdict:t9/worker-r1", `ESCALATE merge /x/t.json ${sha}`, { outcome: "merge", line: "merge t9/worker-r1" });
      // A merge the daemon made itself: reported as done, with the sha.
      wakeHolder(stream, "verdict:t9/worker-r2", `ESCALATE merge /x/t.json ${sha}`, { outcome: "merged", line: `merged ${sha}` });
    });
    const mail = mailTo(mailbox, HOLDER);
    assert.equal(mail.length, 2);
    assert.match(mail[0].subject, /approved and ready to merge at 0123456789ab/);
    assert.match(mail[0].subject, /waiting for you/);
    assert.match(mail[1].subject, new RegExp(sha));
    for (const m of mail) {
      assert.doesNotMatch(m.subject, /has not merged/, "never has-not-merged");
      assert.doesNotMatch(m.body, /has not merged/, "never has-not-merged");
    }
  } finally {
    for (const k of ["ORCH_DAEMON_DRY_RUN", "ORCH_NO_NOTIFY"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

// ---------------------------------------------------------------- mandate 1d: receipt-source rounds keep the run desk-driven

test("sessionDriven stays false for a desk-recorded receipt-source round, true for a native round", () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const board = boardRoot({
    slug: "t9",
    baseSha: "abc",
    rounds: [{ n: 1, counted: true, reviewed_sha: "abc", critic: { source: "receipt", findings_sha256: "h" } }],
  });
  const { ticketPath } = deskTicket(h, stream, "t9", { worktree: path.join(h, "wt"), repo: board });
  const driven = inHome(h, undefined, () => sessionDriven(stream, ticketPath));
  assert.equal(driven.driven, false, "a round the desk recorded (critic.source receipt) keeps the run desk-driven");
  // Control: the same round from a native critic is session-driven.
  const t = JSON.parse(fs.readFileSync(path.join(board, ".opencode", "board", "tickets", "t9.json"), "utf8"));
  t.rounds[0].critic.source = "native";
  fs.writeFileSync(path.join(board, ".opencode", "board", "tickets", "t9.json"), JSON.stringify(t));
  const native = inHome(h, undefined, () => sessionDriven(stream, ticketPath));
  assert.equal(native.driven, true, "a native-critic round stays session-driven");
});

// ---------------------------------------------------------------- finding 4: dry runs log the round, spawn nothing

test("dry verdict logs board-round and spawns no board round", () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const repo = gitRepo();
  const slug = "t9";
  const board = boardRoot({ slug, baseSha: repo.base });
  const { runDir } = deskTicket(h, stream, slug, { worktree: repo.dir, repo: board });
  const { run, findings } = reviewedRun(h, stream, slug, runDir);
  const { stub, calls } = boardStub(runDir);
  const env = { ORCH_BOARD_BIN: stub, ORCH_BOARD_STUB_LOG: path.join(runDir, "board-stub.log"), ORCH_DAEMON_DRY_RUN: "1" };
  const v = cliLines(h, ["verdict", stream, run, "--findings", findings], env);
  assert.equal(v.status, 0, v.stderr);
  assert.deepEqual(v.lines, [`KEY verdict:${run}`]);
  assert.equal(calls().length, 0, "a rehearsal spawns no board round");
  assert.match(v.stderr, new RegExp(`board-round ${slug} ${repo.head()}`), "the rehearsal logs the round it would record");
  const ev = eventsOf(h, stream).find((e) => e.key === `verdict:${run}`);
  assert.equal(ev.boardRound, undefined, "nothing refused, nothing stored");
  assert.equal(ev.guardedCheck, "ok");
});

test("dry verdictFlow logs only a recordable linked verdict", async () => {
  const saved = { ORCH_DAEMON_DRY_RUN: process.env.ORCH_DAEMON_DRY_RUN, ORCH_NO_NOTIFY: process.env.ORCH_NO_NOTIFY };
  Object.assign(process.env, { ORCH_DAEMON_DRY_RUN: "1", ORCH_NO_NOTIFY: "1" });
  const realErr = console.error;
  const logged = [];
  console.error = (m, ...rest) => {
    logged.push(String(m));
  };
  // A linked critic verdict with valid findings, an INVALID one, and an unlinked one, on separate homes.
  const linked = ({ findingsText }) => {
    const h = home();
    const stream = "s1";
    mkStream(h, stream);
    const repo = gitRepo();
    const slug = "t9";
    const board = boardRoot({ slug, baseSha: repo.base });
    const { runDir, ticketPath } = deskTicket(h, stream, slug, { worktree: repo.dir, repo: board });
    const out = path.join(runDir, "worker-r1.md");
    fs.writeFileSync(out, "done\n");
    const findings = path.join(runDir, "findings-r1.md");
    fs.writeFileSync(findings, findingsText);
    inHome(h, undefined, () => {
      appendEvent(stream, evQ("t9/worker-r1", out, ticketPath));
      appendEvent(stream, evD("t9/worker-r1", out));
      appendAck(stream, "run:t9/worker-r1:done", `ACTION critic ${ticketPath} ${out} ${findings} 1`, { ticket: slug });
      appendEvent(stream, evQ("t9/findings-r1", findings, ticketPath, "critic"));
      appendEvent(stream, { key: "run:t9/findings-r1:done", kind: "run-done", run: "t9/findings-r1", out: findings, agent: "critic", exit: 0, outcome: "done", session: "ses_2", at: new Date().toISOString() });
    });
    return { h, stream, sha: repo.head() };
  };
  try {
    const ok = linked({ findingsText: FINDINGS });
    logged.length = 0;
    const r = await inHome(ok.h, undefined, () => handleEvent(ok.stream, "run:t9/findings-r1:done", undefined));
    assert.equal(r.outcome, "verdict", JSON.stringify(r));
    assert.deepEqual(logged, [`board-round t9 ${ok.sha}`], "the recordable verdict rehearses its round");

    const invalid = linked({ findingsText: "VERDICT: APPROVED\nTESTS: x\n" });
    logged.length = 0;
    const ri = await inHome(invalid.h, undefined, () => handleEvent(invalid.stream, "run:t9/findings-r1:done", undefined));
    assert.equal(ri.outcome, "verdict", JSON.stringify(ri));
    assert.deepEqual(logged, [], "an INVALID findings file rehearses no round");

    // Unlinked: the same valid findings, but no ACTION critic ack names the worker run.
    const lone = (() => {
      const h = home();
      const stream = "s1";
      mkStream(h, stream);
      const repo = gitRepo();
      const slug = "t9";
      const board = boardRoot({ slug, baseSha: repo.base });
      const { runDir, ticketPath } = deskTicket(h, stream, slug, { worktree: repo.dir, repo: board });
      const findings = path.join(runDir, "findings-r1.md");
      fs.writeFileSync(findings, FINDINGS);
      inHome(h, undefined, () => {
        appendEvent(stream, evQ("t9/findings-r1", findings, ticketPath, "critic"));
        appendEvent(stream, { key: "run:t9/findings-r1:done", kind: "run-done", run: "t9/findings-r1", out: findings, agent: "critic", exit: 0, outcome: "done", session: "ses_2", at: new Date().toISOString() });
      });
      return { h, stream };
    })();
    logged.length = 0;
    const ru = await inHome(lone.h, undefined, () => handleEvent(lone.stream, "run:t9/findings-r1:done", undefined));
    assert.equal(ru.outcome, "verdict", JSON.stringify(ru));
    assert.deepEqual(logged, [], "an unlinked critic rehearses no round");
  } finally {
    console.error = realErr;
    for (const k of ["ORCH_DAEMON_DRY_RUN", "ORCH_NO_NOTIFY"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});
