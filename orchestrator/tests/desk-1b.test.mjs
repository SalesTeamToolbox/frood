// Pass bars 1-3 for so-desk-1b: timeout resume, doMerge ship+push (shipAndPush direct), degraded mode.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { orchRoot, appendAck, appendEvent } from "../bin/handoff.mjs";

// desk.mjs reads ORCH_OC_WORKER once, at module load. Point it at a script that does not exist so an
// in-process test that regresses into a real spawn fails locally instead of launching a real oc-worker.
const SAVED_OC_WORKER = process.env.ORCH_OC_WORKER;
process.env.ORCH_OC_WORKER = path.join(os.tmpdir(), `orch-no-oc-worker-1b-${process.pid}.mjs`);
const { decideStep, shipAndPush } = await import("../bin/desk.mjs");
if (SAVED_OC_WORKER === undefined) delete process.env.ORCH_OC_WORKER;
else process.env.ORCH_OC_WORKER = SAVED_OC_WORKER;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});

const REAL_HOME = os.homedir();

function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-desk1b-"));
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
  const saved = { ORCH_HOME: process.env.ORCH_HOME, ORCH_NOW_MS: process.env.ORCH_NOW_MS, ORCH_BOARD_BIN: process.env.ORCH_BOARD_BIN, ORCH_DAEMON_DRY_RUN: process.env.ORCH_DAEMON_DRY_RUN, ORCH_NO_NOTIFY: process.env.ORCH_NO_NOTIFY };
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

// A real git repo: `main` at `base`, then a `feat` branch with one more commit.
function gitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-desk1b-git-"));
  CLEAN.push(dir);
  const g = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  g("init", "-b", "main");
  g("config", "user.email", "desk1b@example.test");
  g("config", "user.name", "desk1b");
  g("config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  g("add", "a.txt");
  g("commit", "-m", "base");
  const base = g("rev-parse", "HEAD");
  g("checkout", "-b", "feat");
  return { dir, g, base, head: () => g("rev-parse", "HEAD") };
}

// A board root: adapter.json plus a ticket file at a given stage. Not a git repo by itself.
function boardRoot({ slug, owner = "s1", baseSha, stage = "working", rounds = [], signoffs = [] }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-desk1b-board-"));
  CLEAN.push(root);
  fs.mkdirSync(path.join(root, ".opencode", "board", "tickets"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".opencode", "board", "adapter.json"),
    JSON.stringify({ base: "main", guarded_paths: [], egm_paths: [] }, null, 2) + "\n",
  );
  const ticket = { id: slug, stage, base_sha: baseSha, assignment: { owner }, signoffs, rounds };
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

const evQ = (run, out, ticketPath, agent = "worker-nvidia") => ({ key: `run:${run}:queued`, kind: "queued", run, out, pid: 1, pid_start: null, agent, ticket: ticketPath });
const evD = (run, out, over = {}) => ({ key: `run:${run}:done`, kind: "run-done", run, out, agent: "worker-nvidia", exit: 0, outcome: "done", session: "ses_1", ...over });

// ---------------------------------------------------------------- pass bar 1: timeout resume

test("timeout resume: first timeout resumes on the same session without --timeout-min 60", () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const repo = gitRepo();
  const slug = "t9";
  const board = boardRoot({ slug, baseSha: repo.base });
  const { runDir, ticketPath } = deskTicket(h, stream, slug, { worktree: repo.dir, repo: board, base: "main" });
  const out = path.join(runDir, "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  const events = new Map();
  events.set(evQ(`${slug}/worker-r1`, out, ticketPath).key, evQ(`${slug}/worker-r1`, out, ticketPath));
  events.set(evD(`${slug}/worker-r1`, out, { exit: "timeout", outcome: "timeout" }).key, evD(`${slug}/worker-r1`, out, { exit: "timeout", outcome: "timeout" }));
  const lines = [];
  const { action, ticket: t } = decideStep(stream, `run:${slug}/worker-r1:done`, events, lines);
  assert.equal(t, slug);
  assert.match(action, /^ACTION resume-worker node .* --role worker --dir /);
  assert.match(action, /--out .*worker-r2\.md/);
  // desk.mjs (post-2026-11-21): resumes on the same session with the default --timeout-min;
  // no --timeout-min 60 is appended, and there is no total recovery budget.
  assert.match(action, new RegExp(`--session ses_1 --stream ${stream}$`));
  assert.ok(!action.includes("--timeout-min"), "no --timeout-min 60 appended to resume-worker");
});

test("timeout resume: second timed-out receipt resumes worker-r3 instead of escalating", () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const repo = gitRepo();
  const slug = "t9";
  const board = boardRoot({ slug, baseSha: repo.base });
  const { runDir, ticketPath } = deskTicket(h, stream, slug, { worktree: repo.dir, repo: board, base: "main" });
  const out1 = path.join(runDir, "worker-r1.md");
  const out2 = path.join(runDir, "worker-r2.md");
  fs.writeFileSync(out1, "done\n");
  fs.writeFileSync(out2, "done\n");
  const events = new Map();
  events.set(evQ(`${slug}/worker-r1`, out1, ticketPath).key, evQ(`${slug}/worker-r1`, out1, ticketPath));
  events.set(evD(`${slug}/worker-r1`, out1, { exit: "timeout", outcome: "timeout" }).key, evD(`${slug}/worker-r1`, out1, { exit: "timeout", outcome: "timeout" }));
  events.set(evQ(`${slug}/worker-r2`, out2, ticketPath).key, evQ(`${slug}/worker-r2`, out2, ticketPath));
  events.set(evD(`${slug}/worker-r2`, out2, { exit: "timeout", outcome: "timeout" }).key, evD(`${slug}/worker-r2`, out2, { exit: "timeout", outcome: "timeout" }));
  const lines = [];
  const { action } = decideStep(stream, `run:${slug}/worker-r2:done`, events, lines);
  // desk.mjs (post-2026-11-21): retryable Nvidia timeouts never escalate on a second timeout;
  // they keep resuming on the same session until slots run out (worker-r3 here).
  assert.match(action, /^ACTION resume-worker node .* --role worker --dir /);
  assert.match(action, /--out .*worker-r3\.md/);
  assert.match(action, new RegExp(`--session ses_1 --stream ${stream}$`));
  assert.ok(!action.includes("--timeout-min"), "second timeout still resumes, no --timeout-min 60");
});

test("timeout resume: stalled exit also counts as a timeout", () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const repo = gitRepo();
  const slug = "t9";
  const board = boardRoot({ slug, baseSha: repo.base });
  const { runDir, ticketPath } = deskTicket(h, stream, slug, { worktree: repo.dir, repo: board, base: "main" });
  const out = path.join(runDir, "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  const events = new Map();
  events.set(evQ(`${slug}/worker-r1`, out, ticketPath).key, evQ(`${slug}/worker-r1`, out, ticketPath));
  events.set(evD(`${slug}/worker-r1`, out, { exit: "stalled", outcome: "timeout" }).key, evD(`${slug}/worker-r1`, out, { exit: "stalled", outcome: "timeout" }));
  const lines = [];
  const { action } = decideStep(stream, `run:${slug}/worker-r1:done`, events, lines);
  // desk.mjs (post-2026-11-21): a stalled exit counts as a timeout and resumes on the same
  // session; no --timeout-min 60 is appended.
  assert.match(action, /^ACTION resume-worker node .* --role worker --dir /);
  assert.match(action, new RegExp(`--session ses_1 --stream ${stream}$`));
  assert.ok(!action.includes("--timeout-min"), "stalled exit resumes without --timeout-min 60");
});

test("non-timeout worker error keeps today's escalation line", () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const repo = gitRepo();
  const slug = "t9";
  const board = boardRoot({ slug, baseSha: repo.base });
  const { runDir, ticketPath } = deskTicket(h, stream, slug, { worktree: repo.dir, repo: board, base: "main" });
  const out = path.join(runDir, "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  const events = new Map();
  events.set(evQ(`${slug}/worker-r1`, out, ticketPath, "worker").key, evQ(`${slug}/worker-r1`, out, ticketPath, "worker"));
  events.set(evD(`${slug}/worker-r1`, out, { exit: 1, outcome: "error", agent: "worker" }).key, evD(`${slug}/worker-r1`, out, { exit: 1, outcome: "error", agent: "worker" }));
  const lines = [];
  const { action } = decideStep(stream, `run:${slug}/worker-r1:done`, events, lines);
  assert.equal(action, `ESCALATE worker-error ${out}`);
});

test("paid worker with a session still escalates (no auto-resume)", () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const repo = gitRepo();
  const slug = "t9";
  const board = boardRoot({ slug, baseSha: repo.base });
  const { runDir, ticketPath } = deskTicket(h, stream, slug, { worktree: repo.dir, repo: board, base: "main" });
  const out = path.join(runDir, "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  const events = new Map();
  events.set(evQ(`${slug}/worker-r1`, out, ticketPath, "worker").key, evQ(`${slug}/worker-r1`, out, ticketPath, "worker"));
  events.set(evD(`${slug}/worker-r1`, out, { exit: "timeout", outcome: "timeout", agent: "worker" }).key, evD(`${slug}/worker-r1`, out, { exit: "timeout", outcome: "timeout", agent: "worker" }));
  const lines = [];
  const { action } = decideStep(stream, `run:${slug}/worker-r1:done`, events, lines);
  assert.equal(action, `ESCALATE worker-timeout ${out}`);
});

// ---------------------------------------------------------------- pass bar 2: shipAndPush directly

function makeShipFixture(h) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-desk1b-ship-"));
  CLEAN.push(root);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-b", "main"], { encoding: "utf8" });
  execFileSync("git", ["-C", repo, "config", "user.email", "ship@example.test"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "ship"]);
  execFileSync("git", ["-C", repo, "config", "commit.gpgsign", "false"]);
  const bare = path.join(root, "origin.git");
  execFileSync("git", ["init", "--bare", "-b", "main", bare], { encoding: "utf8", timeout: 20000 });
  execFileSync("git", ["-C", repo, "remote", "add", "origin", bare]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  execFileSync("git", ["-C", repo, "add", "a.txt"]);
  execFileSync("git", ["-C", repo, "commit", "-m", "base"]);
  fs.mkdirSync(path.join(repo, ".opencode", "board", "tickets"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".opencode", "board", "adapter.json"), JSON.stringify({ base: "main", guarded_paths: [], egm_paths: [] }, null, 2) + "\n");
  const slug = "ship-ticket";
  const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const ticket = { id: slug, stage: "ready", base_sha: head, assignment: { owner: "s1" }, signoffs: [{ by: "senior", reviewed_sha: head, invalidated_by: null }], rounds: [] };
  fs.writeFileSync(path.join(repo, ".opencode", "board", "tickets", `${slug}.json`), JSON.stringify(ticket, null, 2) + "\n");
  return { root, repo, slug, head, bare };
}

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

function writeAutoPush(h, on) {
  const dir = path.join(h, ".config", "orchestrator");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ auto_push: on }), null);
}

test("shipAndPush: auto_push true -> stub board sees shipped, origin gets the merge sha", async () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const f = makeShipFixture(h);
  const { stub, log, calls } = boardStub(f.repo);
  let result;
  await inHome(h, undefined, () => {
    process.env.ORCH_BOARD_BIN = stub;
    process.env.ORCH_BOARD_STUB_LOG = log;
    writeAutoPush(h, true);
    return (result = shipAndPush({ ticket: f.slug, repo: f.repo, branch: "main" }, f.head, stream, `run:${f.slug}/worker-r1:done`));
  });
  const c = calls();
  assert.equal(c.length, 1, `expected one board call, got ${c.length}: ${JSON.stringify(c)}`);
  assert.deepEqual(c[0], ["shipped", f.slug, "--sha", f.head], "board called with shipped <slug> --sha <sha>");
  const originHead = execFileSync("git", ["-C", f.bare, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  assert.equal(originHead, f.head, "origin has the merge sha");
});

test("shipAndPush: auto_push false -> origin unchanged, no page", async () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const f = makeShipFixture(h);
  const { stub, calls } = boardStub(f.repo);
  await inHome(h, undefined, () => {
    process.env.ORCH_BOARD_BIN = stub;
    writeAutoPush(h, false);
    return shipAndPush({ ticket: f.slug, repo: f.repo, branch: "main" }, f.head, stream, `run:${f.slug}/worker-r1:done`);
  });
  // Origin is an empty bare repo: main ref must not exist.
  let originHasMain = false;
  try {
    execFileSync("git", ["-C", f.bare, "rev-parse", "--verify", "refs/heads/main"], { encoding: "utf8" });
    originHasMain = true;
  } catch {}
  assert.equal(originHasMain, false, "origin has no main ref when auto_push is false");
  const escFile = path.join(h, ".config", "orchestrator", "desk-daemon", "escalations.jsonl");
  assert.equal(fs.existsSync(escFile), false, "no escalation recorded when auto_push is false");
});

test("shipAndPush: push fails (origin removed) -> page push-failed, main keeps the merge", async () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const f = makeShipFixture(h);
  const { stub, calls } = boardStub(f.repo);
  execFileSync("git", ["-C", f.repo, "remote", "remove", "origin"], { encoding: "utf8" });
  await inHome(h, undefined, () => {
    process.env.ORCH_BOARD_BIN = stub;
    writeAutoPush(h, true);
    process.env.ORCH_NO_NOTIFY = "1";
    return shipAndPush({ ticket: f.slug, repo: f.repo, branch: "main" }, f.head, stream, `run:${f.slug}/worker-r1:done`);
  });
  const escFile = path.join(h, ".config", "orchestrator", "desk-daemon", "escalations.jsonl");
  assert.ok(fs.existsSync(escFile), "escalation recorded for push failure");
  const esc = fs.readFileSync(escFile, "utf8");
  assert.match(esc, /push-failed/, "escalation names push-failed");
  assert.equal(execFileSync("git", ["-C", f.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), f.head, "main keeps the merge");
});

test("shipAndPush: HEAD on another branch -> push-skipped-branch, origin unchanged", async () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const f = makeShipFixture(h);
  const { stub, calls } = boardStub(f.repo);
  execFileSync("git", ["-C", f.repo, "checkout", "-b", "feat/ship"], { encoding: "utf8" });
  await inHome(h, undefined, () => {
    process.env.ORCH_BOARD_BIN = stub;
    writeAutoPush(h, true);
    process.env.ORCH_NO_NOTIFY = "1";
    return shipAndPush({ ticket: f.slug, repo: f.repo, branch: "feat/ship" }, f.head, stream, `run:${f.slug}/worker-r1:done`);
  });
  const escFile = path.join(h, ".config", "orchestrator", "desk-daemon", "escalations.jsonl");
  assert.ok(fs.existsSync(escFile), "escalation recorded for push-skipped-branch");
  const esc = fs.readFileSync(escFile, "utf8");
  assert.match(esc, /push-skipped-branch feat\/ship/, "escalation names push-skipped-branch with the branch");
  // Origin is an empty bare repo: main ref must not exist.
  let originHasMain = false;
  try {
    execFileSync("git", ["-C", f.bare, "rev-parse", "--verify", "refs/heads/main"], { encoding: "utf8" });
    originHasMain = true;
  } catch {}
  assert.equal(originHasMain, false, "origin unchanged when branch is not the base");
});

test("shipAndPush: board ticket not ready -> skipped without a page", async () => {
  const h = home();
  const stream = "s1";
  mkStream(h, stream);
  const f = makeShipFixture(h);
  const tpath = path.join(f.repo, ".opencode", "board", "tickets", `${f.slug}.json`);
  const t = JSON.parse(fs.readFileSync(tpath, "utf8"));
  t.stage = "working";
  fs.writeFileSync(tpath, JSON.stringify(t, null, 2) + "\n");
  const { stub, calls } = boardStub(f.repo);
  await inHome(h, undefined, () => {
    process.env.ORCH_BOARD_BIN = stub;
    writeAutoPush(h, true);
    return shipAndPush({ ticket: f.slug, repo: f.repo, branch: "main" }, f.head, stream, `run:${f.slug}/worker-r1:done`);
  });
  assert.equal(calls().length, 0, "no board shipped call when stage is not ready");
  const escFile = path.join(h, ".config", "orchestrator", "desk-daemon", "escalations.jsonl");
  assert.equal(fs.existsSync(escFile), false, "no page when board stage is not ready");
});

// ---------------------------------------------------------------- pass bar 3: degraded mode

test("degraded mode: driveOnce on orphaned stream runs APPROVED daemon merge action", async () => {
  const h = home();
  const stream = "s1b-degraded"; // own stream/slug: wakeHolder's dry-run Set is process-wide under --test-isolation=none
  mkStream(h, stream);
  const repo = gitRepo();
  const slug = "t1b-degraded";
  const board = boardRoot({ slug, baseSha: repo.base, stage: "working" });
  const { runDir, ticketPath } = deskTicket(h, stream, slug, { worktree: repo.dir, repo: board, base: "main" });
  // driver=daemon ticket: the desk must still act on it while the stream is orphaned.
  const t = JSON.parse(fs.readFileSync(ticketPath, "utf8"));
  t.driver = "daemon";
  fs.writeFileSync(ticketPath, JSON.stringify(t));
  const out = path.join(runDir, "worker-r1.md");
  fs.writeFileSync(out, "done\n");
  const head = repo.head();
  const findings = path.join(runDir, "findings-r1.md");
  fs.writeFileSync(findings, `VERDICT: APPROVED\nTESTS: ok\nBLAST RADIUS:\nTOKEN SURFACE:\n- ok\n`);
  // orphan the stream: held_session silent past ORCH_ORPHAN_MIN (default 60 min).
  const heldSessionId = "ses_gone0000000000000001";
  const now = Date.now();
  const ptrPath = path.join(sdir(h), `${stream}.json`);
  const ptr = JSON.parse(fs.readFileSync(ptrPath, "utf8"));
  Object.assign(ptr, {
    held_by: "oc",
    held_session: heldSessionId,
    held_at: new Date(now - 90 * 60_000).toISOString(),
  });
  fs.writeFileSync(ptrPath, JSON.stringify(ptr));
  // open escalation so the verdict event is unhandled and the stream counts as orphaned.
  inHome(h, undefined, () => {
    appendEvent(stream, evQ(`${slug}/worker-r1`, out, ticketPath, "worker"));
    appendEvent(stream, evD(`${slug}/worker-r1`, out, { agent: "worker" }));
    appendEvent(stream, { key: `verdict:${slug}/worker-r1`, kind: "verdict", run: `${slug}/worker-r1`, effective: "APPROVED", findings, reviewed_sha: head, guardedCheck: "ok", guarded: null, guardedSigned: false });
    appendAck(stream, `run:${slug}/worker-r1:done`, `ESCALATE merge ${ticketPath} ${head}`, { ticket: slug });
  });

  const { driveOnce } = await import("../bin/desk.mjs");
  const ctx = { interval: 30, lastPoll: null, printed: new Set() };
  const savedEnv = { ORCH_DAEMON_DRY_RUN: process.env.ORCH_DAEMON_DRY_RUN, ORCH_NOW_MS: process.env.ORCH_NOW_MS };
  await inHome(h, now + 90 * 60_000, async () => {
    process.env.ORCH_DAEMON_DRY_RUN = "1";
    process.env.ORCH_NOW_MS = String(now + 90 * 60_000);
    let handled;
    try {
      handled = await driveOnce(ctx);
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    const merge = handled.find((x) => x.key === `verdict:${slug}/worker-r1`);
    assert.ok(merge, "driveOnce handled the verdict event");
    assert.equal(merge.outcome, "merge", "orphaned daemon ticket gets merge action (dry run), not paged");
  });

  // noticeText names the held session id from the real stream file (no store row -> holder null).
  await inHome(h, now + 90 * 60_000, async () => {
    const { noticeText } = await import("../bin/orphan-notice.mjs");
    const text = noticeText(stream, [{ key: `run:${slug}/worker-r1:done`, reason: "ESCALATE merge " + ticketPath }], null);
    assert.match(text, new RegExp(`orchestrator ${heldSessionId} is gone`), "page text names the held session id when gone");
  });
});
