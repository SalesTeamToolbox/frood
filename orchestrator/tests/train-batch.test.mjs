import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const BIN = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "bin", "train-batch.mjs");
const DISPATCH = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "bin", "dispatch.mjs");

// ---------------------------------------------------------------------------
// Fixture builders (patterns follow merged-gate.test.mjs; nothing is exported).
// Every test sets HOME, ORCH_HOME, SUITE_LOCK_ROOT and FROOD_REPORTS_ROOT to temp
// dirs, so no test touches the real box-wide lock, board or receipts.
// ---------------------------------------------------------------------------

function git(repo, args, opts = {}) {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout: 60000, ...opts });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r;
}

// A throwaway git repo on branch `main` with one initial commit.
function makeRepo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "train-batch-")));
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.name", "t"]);
  git(root, ["config", "user.email", "t@t"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(root, "base.txt"), "base\n");
  git(root, ["add", "base.txt"]);
  git(root, ["commit", "-q", "-m", "init"]);
  return root;
}

// The stub ops/train.sh every fixture commits on its base: it passes unless
// $TB_STUB_DIR/<ticket> holds an exit code (1 = red, 4 = busy), and always
// writes the ticket's own receipt with the batch head.
const STUB_TRAIN = `#!/bin/bash
ticket="\${1:?usage}"
code=0
if [ -n "\${TB_STUB_DIR:-}" ] && [ -f "$TB_STUB_DIR/$ticket" ]; then
  code="$(cat "$TB_STUB_DIR/$ticket")"
fi
mkdir -p "$FROOD_REPORTS_ROOT/$ticket"
if [ "$code" = 0 ]; then st=pass; else st=fail; fi
printf 'status: %s\\nlocal_head_sha: %s\\n' "$st" "$(git rev-parse HEAD)" > "$FROOD_REPORTS_ROOT/$ticket/receipt.md"
exit "$code"
`;

// Commit the gate scripts, the fixture adapter.json and the stub ops/train.sh
// on the fixture base before tickets branch. gatesExtra are appended after the
// counting gate. atlas=true commits a trivially green tests/test_atlas.py.
function commitBase(root, { gatesExtra = [], atlas = false } = {}) {
  const adapter = {
    base: "main",
    branch_prefix: "feat/",
    gates: [["sh", "-c", "echo gate >> \"$TB_COUNT\""], ...gatesExtra],
    egm_paths: [],
    guarded_paths: [],
    stale_minutes: 45,
    max_parallel: { build: 1, train: 1 },
  };
  fs.mkdirSync(path.join(root, ".opencode", "board", "tickets"), { recursive: true });
  fs.writeFileSync(path.join(root, ".opencode", "board", "adapter.json"), JSON.stringify(adapter));
  fs.mkdirSync(path.join(root, "ops"), { recursive: true });
  fs.writeFileSync(path.join(root, "ops", "train.sh"), STUB_TRAIN);
  fs.chmodSync(path.join(root, "ops", "train.sh"), 0o755);
  if (atlas) {
    fs.mkdirSync(path.join(root, "tests"), { recursive: true });
    // The atlas fixture records the HOME it was run with, so a test can pin the real-home
    // rule: the atlas pytest step must see the ACCOUNT's home (where the user
    // site-packages and pytest live), never the redirected temp HOME.
    fs.writeFileSync(
      path.join(root, "tests", "test_atlas.py"),
      [
        "import os",
        "",
        "def test_ok():",
        "    assert True",
        "",
        "def test_records_home():",
        "    p = os.environ.get('TB_ATLAS_HOME_FILE')",
        "    if p:",
        "        with open(p, 'w', encoding='utf-8') as f:",
        "            f.write(os.environ.get('HOME', ''))",
        "",
      ].join("\n"),
    );
  }
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "base"]);
}

// Branch from main HEAD, commit files, return the tip sha. Back on main after.
// Stages ONLY the given files: a `git add -A` here would sweep untracked board
// tickets into the branch commit, and checking out main would then delete them.
function branchTip(root, name, files) {
  git(root, ["checkout", "-q", "-b", name, "main"]);
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  git(root, ["add", "--", ...Object.keys(files)]);
  git(root, ["commit", "-q", "-m", name]);
  const sha = git(root, ["rev-parse", "HEAD"]).stdout.trim();
  git(root, ["checkout", "-q", "main"]);
  try { git(root, ["branch", "-q", "-D", name]); } catch {}
  return sha;
}

// A board ticket in the shape dispatch.test.mjs:26-46 uses, plus the fields board.mjs
// validateTicket requires (blast_radius must be non-empty there). Tickets stay untracked,
// like real board tickets.
function writeTicket(root, id, sha, created) {
  const now = new Date().toISOString();
  const mandate = path.join(root, `${id}.mandate.md`);
  fs.writeFileSync(mandate, `# ${id}\n`);
  const ticket = {
    schema: 1, id, title: `ticket ${id}`, stage: "ready", epoch: 0,
    mandate_path: mandate, scope: [],
    blast_radius: [{ caller: "x in y", expect: "unchanged" }],
    egm: { required: false, status: "waived", triggers: [] },
    worktree: null, base_sha: null, assignment: null, blocked: null, rounds: [],
    signoffs: [{ by: "critic", reviewed_sha: sha, invalidated_by: null, at: now }],
    gates: [], history: [], senior: { required: false, reasons: [] },
    created, updated: now,
  };
  fs.writeFileSync(path.join(root, ".opencode", "board", "tickets", `${id}.json`), JSON.stringify(ticket));
}

function stageOf(root, id) {
  return JSON.parse(fs.readFileSync(path.join(root, ".opencode", "board", "tickets", `${id}.json`), "utf8")).stage;
}

function headSha(root) {
  return git(root, ["rev-parse", "HEAD"]).stdout.trim();
}

function mainSubjects(root) {
  return git(root, ["log", "--format=%s", "main"]).stdout.trim().split("\n");
}

function worktreeCount(root) {
  return git(root, ["worktree", "list"]).stdout.trim().split("\n").filter(Boolean).length;
}

function trainsEntries(root) {
  try {
    return fs.readdirSync(path.join(root, ".opencode", "board", "trains")).filter((n) => !n.startsWith("."));
  } catch {
    return [];
  }
}

function scratchDirs(home) {
  const d = path.join(home, ".config", "orchestrator", "train-batch");
  try {
    return fs.readdirSync(d).filter((e) => e.startsWith("wt-"));
  } catch {
    return [];
  }
}

function batchReceipts(reports) {
  const d = path.join(reports, "train-batch");
  const out = [];
  try {
    for (const e of fs.readdirSync(d)) {
      const p = path.join(d, e, "receipt.md");
      try { if (fs.statSync(p).isFile()) out.push(p); } catch {}
    }
  } catch {}
  return out;
}

function runCount(receiptPath) {
  const text = fs.readFileSync(receiptPath, "utf8");
  return text.split("\n").filter((l) => /^run \d+:/.test(l)).length;
}

// Fresh temp dirs for every run: HOME, ORCH_HOME, SUITE_LOCK_ROOT, FROOD_REPORTS_ROOT,
// plus the gate counter file and the stub-train state dir (both absolute temp paths
// outside the tree).
function makeEnv(extra = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-home-")));
  const reports = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-reports-")));
  const lock = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-lock-")));
  const stub = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-stub-")));
  const count = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-count-"))), "count");
  // Never inherit the caller's lock posture: an inherited FROOD_SUITE_LOCK_HELD=1 (a train
  // running this file as a ticket's pinned test exports it) would send every batch down the
  // caller-holds-the-lock skip path, and an inherited SUITE_LOCK=0 would run suites unlocked.
  // Only the "inherited suite lock" test opts back in via `extra`.
  const env = { ...process.env };
  delete env.FROOD_SUITE_LOCK_HELD;
  delete env.SUITE_LOCK;
  // The atlas fixture writes the HOME it was run with to this file, so a test can pin the
  // real-home rule (the atlas step must see the account's home, not this temp home).
  const atlasHome = path.join(home, "atlas-home.txt");
  Object.assign(env, {
    HOME: home, ORCH_HOME: home, SUITE_LOCK_ROOT: lock,
    FROOD_REPORTS_ROOT: reports, TB_STUB_DIR: stub, TB_COUNT: count,
    TB_ATLAS_HOME_FILE: atlasHome,
    TRAIN_BATCH_TIMEOUT_S: "60",
    ...extra,
  });
  return { env, home, reports, lock, stub, count, atlasHome };
}

function cleanupDirs(...dirs) {
  for (const d of dirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
}

// Run the CLI with a timeout on the child; returns {status, stdout, stderr}.
function batch(env, repo, args, timeoutMs = 120000) {
  return spawnSync(process.execPath, [BIN, "--repo", repo, ...args], {
    encoding: "utf8", timeout: timeoutMs, env,
  });
}

const gateRuns = (ctx) => {
  try { return fs.readFileSync(ctx.count, "utf8").trim().split("\n").filter(Boolean).length; } catch { return 0; }
};
const stubFail = (ctx, id, code = "1") => fs.writeFileSync(path.join(ctx.stub, id), `${code}\n`);

// Add a bare `origin` remote and return its dir.
function addOrigin(root) {
  const bare = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-origin-")));
  git(root, ["init", "-q", "--bare", bare]);
  git(root, ["remote", "add", "origin", bare]);
  return bare;
}

function originSha(bare) {
  const r = spawnSync("git", ["--git-dir", bare, "rev-parse", "main"], { encoding: "utf8", timeout: 60000 });
  if (r.status !== 0) return null;
  return r.stdout.trim();
}

// ---------------------------------------------------------------------------
// pass bar 1: three green tickets ⇒ exactly one gate run, three merge commits in
// created order whose second parents are the three signed-off shas, three shipped,
// one push to the bare origin.
// ---------------------------------------------------------------------------

test("three green tickets: one gate run, three ordered merges, three shipped, one push", () => {
  const root = makeRepo();
  const ctx = makeEnv();
  const bare = addOrigin(root);
  try {
    commitBase(root, { atlas: true });
    const t = (id, f, day) => {
      const sha = branchTip(root, `br-${id}`, { [`${id}.txt`]: `${f}\n` });
      writeTicket(root, id, sha, `2026-11-2${day}T00:00:00Z`);
      return sha;
    };
    const shaA = t("t-a", "a", "5");
    const shaB = t("t-b", "b", "6");
    const shaC = t("t-c", "c", "7");
    const r = batch(ctx.env, root, []);
    assert.equal(r.status, 0, `exit 0, got ${r.status}: ${r.stdout}\n${r.stderr}`);
    assert.equal(gateRuns(ctx), 1, "exactly one gate run");
    const subjects = mainSubjects(root).filter((s) => s.startsWith("Merge "));
    assert.deepEqual(subjects.slice(0, 3), ["Merge t-c: ticket t-c", "Merge t-b: ticket t-b", "Merge t-a: ticket t-a"]);
    for (const [id, sha] of [["t-a", shaA], ["t-b", shaB], ["t-c", shaC]]) {
      const merge = git(root, ["log", "--format=%H", "--grep", `Merge ${id}:`, "main"]).stdout.trim().split("\n")[0];
      assert.equal(git(root, ["rev-parse", `${merge}^2`]).stdout.trim(), sha, `${id} second parent is the signed sha`);
      assert.equal(stageOf(root, id), "shipped", `${id} shipped`);
    }
    assert.equal(originSha(bare), headSha(root), "bare origin has the landed head");
    assert.deepEqual(trainsEntries(root), [], "batch marker removed");
    assert.equal(worktreeCount(root), 1, "scratch worktree removed");
    assert.deepEqual(scratchDirs(ctx.home), [], "no scratch dirs left");
    const receipts = batchReceipts(ctx.reports);
    assert.equal(receipts.length, 1, "one batch receipt");
    assert.equal(runCount(receipts[0]), 1, "exactly one run");
    const body = fs.readFileSync(receipts[0], "utf8");
    assert.ok(body.includes("[pytest tests/test_atlas.py] exit=0"), "atlas step ran green");
    assert.ok(body.includes("atlas: ran"), "receipt reports atlas ran");
    // The atlas pytest step must run with the ACCOUNT's real home: python resolves the
    // user site-packages (where pytest is installed) from HOME, so a redirected HOME would
    // hide pytest and fail the step for a reason unrelated to the code under test.
    const seenHome = fs.existsSync(ctx.atlasHome) ? fs.readFileSync(ctx.atlasHome, "utf8").trim() : "";
    assert.notEqual(seenHome, ctx.home, `atlas step saw the redirected HOME ${ctx.home}`);
    assert.equal(seenHome, os.userInfo().homedir, "atlas step saw the account's real home");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count), bare);
  }
});

// ---------------------------------------------------------------------------
// pass bar 2 (EGM A+B): one red ticket of three, at each position — it is found,
// the other two land and are shipped, the red one stays `ready` with a failed.json
// entry, the total is <= 4 runs, exit 1.
// ---------------------------------------------------------------------------

for (const [name, red] of [["red-first", "t-a"], ["red-middle", "t-b"], ["red-last", "t-c"]]) {
  test(`red ticket ${name}: isolated, others land, stays ready, <= 4 runs`, () => {
    const root = makeRepo();
    const ctx = makeEnv();
    addOrigin(root);
    try {
      commitBase(root);
      const shas = {};
      const mk = (id, day) => {
        shas[id] = branchTip(root, `br-${id}`, { [`${id}.txt`]: `${id}\n` });
        writeTicket(root, id, shas[id], `2026-11-2${day}T00:00:00Z`);
      };
      mk("t-a", "5"); mk("t-b", "6"); mk("t-c", "7");
      stubFail(ctx, red);
      const r = batch(ctx.env, root, ["--no-push"]);
      assert.equal(r.status, 1, `exit 1, got ${r.status}: ${r.stdout}\n${r.stderr}`);
      assert.ok(r.stdout.includes(`FAILED ${red} train.sh ${red}`), `FAILED names ${red}: ${r.stdout}`);
      for (const id of ["t-a", "t-b", "t-c"]) {
        if (id === red) {
          assert.equal(stageOf(root, id), "ready", `${id} stays ready`);
        } else {
          assert.equal(stageOf(root, id), "shipped", `${id} shipped`);
        }
      }
      const failed = JSON.parse(fs.readFileSync(path.join(ctx.reports, "train-batch", "failed.json"), "utf8"));
      assert.equal(failed[red], shas[red], "failed.json records {id: reviewed_sha}");
      const receipts = batchReceipts(ctx.reports);
      assert.equal(receipts.length, 1);
      assert.ok(runCount(receipts[0]) <= 4, `total runs <= 4, got ${runCount(receipts[0])}`);
      assert.equal(gateRuns(ctx), runCount(receipts[0]), "one gate run per run");
      assert.deepEqual(trainsEntries(root), [], "batch marker removed");
      assert.equal(worktreeCount(root), 1, "no scratch worktree left");
    } finally {
      cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count));
    }
  });
}

// ---------------------------------------------------------------------------
// pass bar 3: a conflicting ticket is dropped and named CONFLICT, stays `ready`;
// the rest lands; exit 1.
// ---------------------------------------------------------------------------

test("conflicting ticket dropped, named CONFLICT, stays ready; the rest lands", () => {
  const root = makeRepo();
  const ctx = makeEnv();
  try {
    commitBase(root);
    fs.writeFileSync(path.join(root, "shared.txt"), "line1\n");
    git(root, ["add", "shared.txt"]);
    git(root, ["commit", "-q", "-m", "shared"]);
    const shaA = branchTip(root, "br-a", { "shared.txt": "A wins\n" });
    const shaB = branchTip(root, "br-b", { "shared.txt": "B wins\n" });
    writeTicket(root, "t-a", shaA, "2026-11-25T00:00:00Z");
    writeTicket(root, "t-b", shaB, "2026-11-26T00:00:00Z");
    const r = batch(ctx.env, root, ["--no-push"]);
    assert.equal(r.status, 1, `exit 1, got ${r.status}: ${r.stdout}\n${r.stderr}`);
    assert.ok(r.stdout.includes("CONFLICT t-b shared.txt"), `CONFLICT named: ${r.stdout}`);
    assert.equal(stageOf(root, "t-b"), "ready", "conflicting ticket stays ready");
    assert.equal(stageOf(root, "t-a"), "shipped", "clean ticket shipped");
    assert.deepEqual(trainsEntries(root), [], "batch marker removed");
    assert.equal(worktreeCount(root), 1, "no scratch worktree left");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count));
  }
});

// ---------------------------------------------------------------------------
// pass bar 4: one ready ticket ⇒ one run, one merge, shipped, push.
// ---------------------------------------------------------------------------

test("one ready ticket: one run, one merge, shipped, pushed", () => {
  const root = makeRepo();
  const ctx = makeEnv();
  const bare = addOrigin(root);
  try {
    commitBase(root);
    const sha = branchTip(root, "br-only", { "only.txt": "only\n" });
    writeTicket(root, "t-only", sha, "2026-11-25T00:00:00Z");
    const r = batch(ctx.env, root, ["--json"]);
    assert.equal(r.status, 0, `exit 0, got ${r.status}: ${r.stdout}\n${r.stderr}`);
    const onlySummary = JSON.parse(r.stdout);
    assert.equal(onlySummary.atlas, "skipped", "--json carries atlas: skipped");
    assert.equal(onlySummary.runs.length, 1);
    assert.equal(onlySummary.runs[0].atlas, "skipped", "per-run --json carries atlas: skipped");
    assert.equal(stageOf(root, "t-only"), "shipped");
    assert.equal(originSha(bare), headSha(root), "pushed to the bare origin");
    assert.equal(gateRuns(ctx), 1, "one gate run");
    const receipts = batchReceipts(ctx.reports);
    assert.equal(receipts.length, 1);
    assert.equal(runCount(receipts[0]), 1, "exactly one run");
    const onlyBody = fs.readFileSync(receipts[0], "utf8");
    assert.ok(onlyBody.includes("atlas: skipped"), "receipt reports atlas skipped when absent");
    const merges = git(root, ["log", "--format=%s", "--grep", "Merge t-only:", "main"]).stdout.trim();
    assert.ok(merges.length > 0, "one merge commit on main");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count), bare);
  }
});

// ---------------------------------------------------------------------------
// pass bar 5: main moves between selection and landing ⇒ exit 5, main has only
// the moved commit, no ticket shipped.
// ---------------------------------------------------------------------------

test("main moves during the run: exit 5, only the moved commit, nothing shipped", () => {
  const root = makeRepo();
  const ctx = makeEnv({ TRAIN_BATCH_TEST_MOVE_MAIN: "1" });
  try {
    commitBase(root);
    const sha = branchTip(root, "br-move", { "move.txt": "m\n" });
    writeTicket(root, "t-move", sha, "2026-11-25T00:00:00Z");
    const before = headSha(root);
    const r = batch(ctx.env, root, ["--no-push"]);
    assert.equal(r.status, 5, `exit 5, got ${r.status}: ${r.stdout}\n${r.stderr}`);
    assert.ok(/main moved/.test(r.stdout + r.stderr), `names main moved: ${r.stdout}`);
    assert.equal(stageOf(root, "t-move"), "ready", "nothing shipped");
    assert.deepEqual(mainSubjects(root).slice(0, 1), ["test: main moved during batch"], "only the moved commit");
    assert.notEqual(headSha(root), before);
    assert.deepEqual(trainsEntries(root), [], "batch marker removed");
    assert.equal(worktreeCount(root), 1, "no scratch worktree left");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count));
  }
});

// ---------------------------------------------------------------------------
// pass bar 6: a live train marker ⇒ exit 3, nothing created; while a batch runs,
// `dispatch.mjs cap --kind train` refuses; after exit (also after SIGTERM ⇒ 143)
// the batch marker and the scratch worktree are gone.
// ---------------------------------------------------------------------------

function liveMarker(root, ticket) {
  const dir = path.join(root, ".opencode", "board", "trains");
  fs.mkdirSync(dir, { recursive: true });
  let starttime = null;
  try {
    const stat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
    const parts = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
    starttime = Number(parts[19]);
  } catch {}
  fs.writeFileSync(path.join(dir, `${ticket}.json`),
    JSON.stringify({ ticket, pid: process.pid, starttime, started: new Date().toISOString(), host: "test" }));
}

test("live train marker: exit 3, nothing created", () => {
  const root = makeRepo();
  const ctx = makeEnv();
  try {
    commitBase(root);
    const sha = branchTip(root, "br-live", { "live.txt": "l\n" });
    writeTicket(root, "t-live", sha, "2026-11-25T00:00:00Z");
    liveMarker(root, "t-other");
    const before = headSha(root);
    const r = batch(ctx.env, root, []);
    assert.equal(r.status, 3, `exit 3, got ${r.status}: ${r.stdout}\n${r.stderr}`);
    assert.deepEqual(trainsEntries(root), ["t-other.json"], "only the foreign marker remains");
    assert.deepEqual(scratchDirs(ctx.home), [], "no scratch dir created");
    assert.equal(worktreeCount(root), 1, "no scratch worktree");
    assert.equal(headSha(root), before, "main untouched");
    assert.equal(stageOf(root, "t-live"), "ready", "ticket untouched");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count));
  }
});

// While a batch runs (gate sleeps), `dispatch.mjs cap --kind train --exclude <t>`
// exits 1; after the green exit the marker and scratch are gone.
test("while a batch runs, dispatch cap and a second batch refuse; afterwards all clean", async () => {
  const root = makeRepo();
  const ctx = makeEnv();
  try {
    commitBase(root, { gatesExtra: [["sleep", "15"]] });
    const sha = branchTip(root, "br-slow", { "slow.txt": "s\n" });
    writeTicket(root, "t-slow", sha, "2026-11-25T00:00:00Z");
    const child = spawn(process.execPath, [BIN, "--repo", root, "--no-push"], {
      encoding: "utf8", env: ctx.env, timeout: 120000,
    });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    const done = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code, signal) => resolve({ code, signal }));
    });
    // Wait for the batch marker (up to 60 s), then cap must refuse.
    let marker = null;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const entries = trainsEntries(root).filter((n) => n.startsWith("batch-"));
      if (entries.length > 0) { marker = entries[0]; break; }
      if (child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(marker, `batch marker appeared while running (out: ${out}, err: ${err})`);
    const cap = spawnSync(process.execPath, [DISPATCH, "cap", "--kind", "train", "--exclude", "t-slow", "--repo", root],
      { encoding: "utf8", timeout: 60000, env: ctx.env });
    const second = batch(ctx.env, root, ["--no-push"]);
    const remaining = trainsEntries(root);
    const end = await done;
    assert.equal(cap.status, 1, `cap refuses during a batch: ${cap.stdout}\n${cap.stderr}`);
    assert.equal(second.status, 3, second.stderr);
    assert.deepEqual(remaining, [marker]);
    assert.equal(end.code, 0, `batch exits 0 (out: ${out}, err: ${err})`);
    assert.deepEqual(trainsEntries(root), [], "batch marker removed");
    assert.equal(worktreeCount(root), 1, "scratch worktree removed");
    assert.deepEqual(scratchDirs(ctx.home), [], "no scratch dirs left");
    assert.equal(stageOf(root, "t-slow"), "shipped");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count));
  }
}, { timeout: 180000 });

// SIGTERM mid-run ⇒ 143, and the batch marker plus the scratch worktree are gone.
test("SIGTERM mid-run: exit 143, marker and scratch gone", async () => {
  const root = makeRepo();
  const ctx = makeEnv();
  try {
    commitBase(root, { gatesExtra: [["sleep", "30"]] });
    const sha = branchTip(root, "br-term", { "term.txt": "t\n" });
    writeTicket(root, "t-term", sha, "2026-11-25T00:00:00Z");
    const child = spawn(process.execPath, [BIN, "--repo", root, "--no-push"], {
      encoding: "utf8", env: ctx.env,
    });
    const done = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code, signal) => resolve({ code, signal }));
    });
    let marker = null;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const entries = trainsEntries(root).filter((n) => n.startsWith("batch-"));
      if (entries.length > 0) { marker = entries[0]; break; }
      if (child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(marker, "batch marker appeared before SIGTERM");
    child.kill("SIGTERM");
    const end = await Promise.race([
      done,
      new Promise((_, rej) => setTimeout(() => { try { child.kill("SIGKILL"); } catch {} rej(new Error("batch did not die in 60 s")); }, 60000)),
    ]);
    assert.equal(end.code, 143, `exit 143, got ${end.code} signal ${end.signal}`);
    assert.deepEqual(trainsEntries(root), [], "batch marker removed");
    assert.equal(worktreeCount(root), 1, "scratch worktree removed");
    assert.deepEqual(scratchDirs(ctx.home), [], "no scratch dirs left");
    assert.equal(stageOf(root, "t-term"), "ready", "ticket untouched");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count));
  }
}, { timeout: 120000 });

// Senior r7 BLOCKER: GNU `timeout` leads a new process group for the gate suite, so a
// group kill aimed at the phase script's group used to miss it — the suite kept running
// unlocked while cleanup removed the scratch tree under it. The gate script records its
// own pid and sleeps; SIGTERM goes to train-batch only, after the pid file exists.
// Assert the gate pid itself is dead (ESRCH), the lock is released, and nothing remains.
test("SIGTERM kills the gate suite too: exit 143, gate dead, lock released, tree clean", async () => {
  const root = makeRepo();
  const ctx = makeEnv();
  const pidFile = path.join(ctx.stub, "gate.pid");
  ctx.env.TB_PIDFILE = pidFile;
  try {
    commitBase(root, { gatesExtra: [["sh", "-c", 'echo $$ > "$TB_PIDFILE"; sleep 30']] });
    const sha = branchTip(root, "br-kill", { "kill.txt": "k\n" });
    writeTicket(root, "t-kill", sha, "2026-11-25T00:00:00Z");
    const child = spawn(process.execPath, [BIN, "--repo", root, "--no-push"], {
      encoding: "utf8", env: ctx.env,
    });
    const done = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code, signal) => resolve({ code, signal }));
    });
    // Wait for the gate to record its pid (up to 60 s), then SIGTERM train-batch only.
    let gatePid = null;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      try {
        const text = fs.readFileSync(pidFile, "utf8").trim();
        if (/^\d+$/.test(text)) { gatePid = Number(text); break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(gatePid, "gate recorded its pid before SIGTERM");
    child.kill("SIGTERM");
    const end = await Promise.race([
      done,
      new Promise((_, rej) => setTimeout(() => { try { child.kill("SIGKILL"); } catch {} rej(new Error("train-batch did not exit in 120 s")); }, 120000)),
    ]);
    assert.equal(end.code, 143, `exit 143, got ${end.code} signal ${end.signal}`);
    // The gate pid is dead (ESRCH), polled up to 15 s.
    const deadBy = Date.now() + 15000;
    let dead = false;
    while (Date.now() < deadBy) {
      try { process.kill(gatePid, 0); } catch (e) { if (e.code === "ESRCH") { dead = true; break; } }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(dead, `gate pid ${gatePid} still alive 15 s after SIGTERM`);
    assert.ok(!fs.existsSync(path.join(ctx.lock, "held")), "suite lock released");
    assert.deepEqual(trainsEntries(root), [], "batch marker removed");
    assert.equal(worktreeCount(root), 1, "scratch worktree removed");
    assert.deepEqual(scratchDirs(ctx.home), [], "no scratch dirs left");
    assert.equal(stageOf(root, "t-kill"), "ready", "ticket untouched");
  } finally {
    // Belt and suspenders: never leave the gate behind if an assertion fired first.
    try {
      const text = fs.readFileSync(pidFile, "utf8").trim();
      if (/^\d+$/.test(text)) { try { process.kill(Number(text), "SIGKILL"); } catch {} }
    } catch {}
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count));
  }
}, { timeout: 180000 });

// ---------------------------------------------------------------------------
// pass bar 7: --dry-run lists tickets/shas in order and creates nothing;
// --no-push lands but does not push.
// ---------------------------------------------------------------------------

test("--dry-run lists tickets and shas in order, creates nothing", () => {
  const root = makeRepo();
  const ctx = makeEnv();
  try {
    commitBase(root);
    const shaA = branchTip(root, "br-da", { "da.txt": "a\n" });
    const shaB = branchTip(root, "br-db", { "db.txt": "b\n" });
    writeTicket(root, "t-da", shaA, "2026-11-26T00:00:00Z");
    writeTicket(root, "t-db", shaB, "2026-11-25T00:00:00Z");
    const before = headSha(root);
    const r = batch(ctx.env, root, ["--dry-run"]);
    assert.equal(r.status, 0, `exit 0, got ${r.status}: ${r.stdout}\n${r.stderr}`);
    // Created order: t-db (11-25) before t-da (11-26).
    assert.deepEqual(r.stdout.trim().split("\n").filter((l) => l.startsWith("PLAN ")),
      [`PLAN t-db ${shaB}`, `PLAN t-da ${shaA}`]);
    assert.deepEqual(trainsEntries(root), [], "no marker created");
    assert.deepEqual(scratchDirs(ctx.home), [], "no scratch dir created");
    assert.equal(worktreeCount(root), 1, "no scratch worktree");
    assert.equal(headSha(root), before, "main untouched");
    assert.equal(gateRuns(ctx), 0, "no gate ran");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count));
  }
});

test("--no-push lands but does not push", () => {
  const root = makeRepo();
  const ctx = makeEnv();
  const bare = addOrigin(root);
  try {
    commitBase(root);
    const sha = branchTip(root, "br-np", { "np.txt": "n\n" });
    writeTicket(root, "t-np", sha, "2026-11-25T00:00:00Z");
    assert.equal(originSha(bare), null, "bare origin starts empty");
    const r = batch(ctx.env, root, ["--no-push"]);
    assert.equal(r.status, 0, `exit 0, got ${r.status}: ${r.stdout}\n${r.stderr}`);
    assert.equal(stageOf(root, "t-np"), "shipped");
    assert.notEqual(headSha(root), null);
    assert.ok(mainSubjects(root)[0].startsWith("Merge t-np:"), "merge landed on main");
    assert.equal(originSha(bare), null, "origin untouched");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count), bare);
  }
});

// ---------------------------------------------------------------------------
// EGM D: a hook-blocked merge stops with exit 1, not CONFLICT.
// ---------------------------------------------------------------------------

test("hook-blocked merge stops with exit 1, not CONFLICT", () => {
  const root = makeRepo();
  const ctx = makeEnv();
  try {
    commitBase(root);
    const sha = branchTip(root, "br-hook", { "hook.txt": "h\n" });
    writeTicket(root, "t-hook", sha, "2026-11-25T00:00:00Z");
    const hook = path.join(root, ".git", "hooks", "pre-merge-commit");
    fs.writeFileSync(hook, "#!/bin/sh\necho hook says no >&2\nexit 1\n");
    fs.chmodSync(hook, 0o755);
    const before = headSha(root);
    const r = batch(ctx.env, root, ["--no-push"]);
    assert.equal(r.status, 1, `exit 1, got ${r.status}: ${r.stdout}\n${r.stderr}`);
    assert.ok(!r.stdout.includes("CONFLICT"), `no CONFLICT line: ${r.stdout}`);
    assert.ok((r.stdout + r.stderr).includes("hook says no"), `git stderr verbatim: ${r.stdout}\n${r.stderr}`);
    assert.equal(stageOf(root, "t-hook"), "ready", "ticket untouched");
    assert.equal(headSha(root), before, "main untouched");
    assert.deepEqual(trainsEntries(root), [], "batch marker removed");
    assert.equal(worktreeCount(root), 1, "scratch worktree removed");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count));
  }
});

// ---------------------------------------------------------------------------
// EGM E: an overlapping dirty file gives exit 5, with nothing landed.
// ---------------------------------------------------------------------------

test("overlapping dirty file: exit 5, nothing landed", () => {
  const root = makeRepo();
  const ctx = makeEnv();
  try {
    commitBase(root);
    const sha = branchTip(root, "br-dirty", { "dirty.txt": "from ticket\n" });
    writeTicket(root, "t-dirty", sha, "2026-11-25T00:00:00Z");
    // Uncommitted local edit of the same path the ticket touches.
    fs.writeFileSync(path.join(root, "dirty.txt"), "local edit\n");
    const before = headSha(root);
    const r = batch(ctx.env, root, ["--no-push"]);
    assert.equal(r.status, 5, `exit 5, got ${r.status}: ${r.stdout}\n${r.stderr}`);
    assert.ok(/dirty overlap/.test(r.stdout + r.stderr), `names the overlap: ${r.stdout}`);
    assert.equal(headSha(root), before, "main untouched");
    assert.equal(stageOf(root, "t-dirty"), "ready", "nothing shipped");
    assert.deepEqual(trainsEntries(root), [], "batch marker removed");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count));
  }
});

// ---------------------------------------------------------------------------
// EGM F: a push to a rejecting origin gives exit 6, with the tickets shipped.
// ---------------------------------------------------------------------------

test("push to a rejecting origin: exit 6, tickets stay shipped", () => {
  const root = makeRepo();
  const ctx = makeEnv();
  const bare = addOrigin(root);
  try {
    commitBase(root);
    const sha = branchTip(root, "br-rej", { "rej.txt": "r\n" });
    writeTicket(root, "t-rej", sha, "2026-11-25T00:00:00Z");
    // Pin the bare repo's hooksPath to its own hooks dir: the system gitconfig points
    // core.hooksPath at the public-guard dir (which has no pre-receive), so a bare-repo
    // pre-receive hook would never be consulted without this.
    spawnSync("git", ["--git-dir", bare, "config", "core.hooksPath", path.join(bare, "hooks")],
      { encoding: "utf8", timeout: 60000 });
    const hook = path.join(bare, "hooks", "pre-receive");
    fs.writeFileSync(hook, "#!/bin/sh\necho origin says no >&2\nexit 1\n");
    fs.chmodSync(hook, 0o755);
    const r = batch(ctx.env, root, []);
    assert.equal(r.status, 6, `exit 6, got ${r.status}: ${r.stdout}\n${r.stderr}`);
    assert.ok((r.stdout + r.stderr).includes("PUSH FAILED"), `PUSH FAILED named: ${r.stdout}`);
    assert.ok((r.stdout + r.stderr).includes("origin says no"), `stderr verbatim: ${r.stderr}`);
    assert.equal(stageOf(root, "t-rej"), "shipped", "tickets stay shipped");
    assert.ok(mainSubjects(root)[0].startsWith("Merge t-rej:"), "commits already on main");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count), bare);
  }
});

// ---------------------------------------------------------------------------
// Critic round 3 (major): a signoff invalidated mid-run must land nothing. A gate script
// invalidates t-vb's signoff during the test phase; the landing-time verify refuses it,
// so the batch lands nothing (exit 5) — neither the refused ticket nor the good one —
// and both stay `ready`.
// ---------------------------------------------------------------------------

test("signoff invalidated mid-run: exit 5, nothing landed, both stay ready", () => {
  const root = makeRepo();
  const ctx = makeEnv({ TB_MAIN: root });
  try {
    const invalidate = path.join(ctx.stub, "invalidate.cjs");
    ctx.env.TB_INVALIDATE = invalidate;
    fs.writeFileSync(invalidate, `const fs = require("fs"), path = require("path");
const p = path.join(process.env.TB_MAIN, ".opencode", "board", "tickets", "t-vb.json");
const t = JSON.parse(fs.readFileSync(p, "utf8"));
t.signoffs[t.signoffs.length - 1].invalidated_by = "test-invalidation";
t.updated = new Date().toISOString();
fs.writeFileSync(p, JSON.stringify(t));
`);
    commitBase(root, { gatesExtra: [["sh", "-c", 'node "$TB_INVALIDATE"']] });
    const shaA = branchTip(root, "br-va", { "va.txt": "a\n" });
    const shaB = branchTip(root, "br-vb", { "vb.txt": "b\n" });
    writeTicket(root, "t-va", shaA, "2026-11-25T00:00:00Z");
    writeTicket(root, "t-vb", shaB, "2026-11-26T00:00:00Z");
    const before = headSha(root);
    const r = batch(ctx.env, root, ["--no-push"]);
    assert.equal(r.status, 5, `exit 5, got ${r.status}: ${r.stdout}\n${r.stderr}`);
    assert.ok(r.stdout.includes("UNVERIFIED t-vb"), `UNVERIFIED named: ${r.stdout}`);
    assert.ok(/unverified at landing/.test(r.stdout + r.stderr), `names the refusal: ${r.stdout}`);
    assert.ok(!r.stdout.includes("SHIPPED"), `nothing shipped: ${r.stdout}`);
    assert.ok(!r.stdout.includes("LANDED"), `nothing landed: ${r.stdout}`);
    assert.equal(headSha(root), before, "main has no merges");
    assert.equal(stageOf(root, "t-va"), "ready", "good ticket stays ready");
    assert.equal(stageOf(root, "t-vb"), "ready", "refused ticket stays ready");
    assert.deepEqual(trainsEntries(root), [], "batch marker removed");
    assert.equal(worktreeCount(root), 1, "no scratch worktree left");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count));
  }
});


// ---------------------------------------------------------------------------
// EGM B: a failed sha is skipped on the next run; --retry-failed retries it;
// a new signoff (new sha) is retried automatically.
// ---------------------------------------------------------------------------

test("failed sha skipped next run; --retry-failed retries; new sha auto-retries", () => {
  const root = makeRepo();
  const ctx = makeEnv();
  try {
    commitBase(root);
    const sha = branchTip(root, "br-flaky", { "flaky.txt": "f\n" });
    writeTicket(root, "t-flaky", sha, "2026-11-25T00:00:00Z");
    stubFail(ctx, "t-flaky");
    const r1 = batch(ctx.env, root, ["--no-push"]);
    assert.equal(r1.status, 1, `first run exit 1: ${r1.stdout}`);
    assert.ok(r1.stdout.includes("FAILED t-flaky"), `FAILED line: ${r1.stdout}`);
    // Second run: skipped, nothing to do.
    const r2 = batch(ctx.env, root, ["--no-push"]);
    assert.equal(r2.status, 0, `second run exit 0: ${r2.stdout}\n${r2.stderr}`);
    assert.ok(r2.stdout.includes(`SKIP t-flaky failed at ${sha}`), `SKIP line: ${r2.stdout}`);
    assert.ok(r2.stdout.includes("train-batch: nothing ready"), `nothing ready: ${r2.stdout}`);
    // --retry-failed retries the same sha and fails again.
    const r3 = batch(ctx.env, root, ["--no-push", "--retry-failed"]);
    assert.equal(r3.status, 1, `retry exit 1: ${r3.stdout}`);
    assert.ok(r3.stdout.includes("FAILED t-flaky"), `FAILED again: ${r3.stdout}`);
    // A new signoff (new sha) is retried automatically, without the flag.
    const sha2 = branchTip(root, "br-flaky2", { "flaky.txt": "f2\n" });
    writeTicket(root, "t-flaky", sha2, "2026-11-25T00:00:00Z");
    const r4 = batch(ctx.env, root, ["--no-push"]);
    assert.equal(r4.status, 1, `new-sha run exit 1: ${r4.stdout}`);
    assert.ok(r4.stdout.includes("FAILED t-flaky"), `FAILED on new sha: ${r4.stdout}`);
    assert.ok(!r4.stdout.includes("SKIP"), `not skipped: ${r4.stdout}`);
    assert.equal(stageOf(root, "t-flaky"), "ready", "still ready throughout");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count));
  }
});

// ---------------------------------------------------------------------------
// Finding r5-3a: an inherited FROOD_SUITE_LOCK_HELD=1 skips acquire AND release.
// The batch lands green, says so on stderr, and never touches the lock dir.
// ---------------------------------------------------------------------------

test("inherited suite lock: skipped, green run, lock dir untouched", () => {
  const root = makeRepo();
  const ctx = makeEnv({ FROOD_SUITE_LOCK_HELD: "1" });
  try {
    commitBase(root);
    const sha = branchTip(root, "br-held", { "held.txt": "h\n" });
    writeTicket(root, "t-held", sha, "2026-11-25T00:00:00Z");
    const r = batch(ctx.env, root, ["--no-push"]);
    assert.equal(r.status, 0, `exit 0, got ${r.status}: ${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes("skipping acquire and release"), `says it skipped: ${r.stderr}`);
    assert.equal(stageOf(root, "t-held"), "shipped");
    assert.ok(!fs.existsSync(path.join(ctx.lock, "history.jsonl")), "no lock action taken");
    assert.deepEqual(trainsEntries(root), [], "batch marker removed");
    assert.equal(worktreeCount(root), 1, "no scratch worktree left");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count));
  }
});

// ---------------------------------------------------------------------------
// Finding r5-3b: a failed suite_lock_acquire runs no tests — batch red with gate
// `suite-lock`, exit 1, nothing shipped, no failed.json, per-ticket receipts absent.
// SUITE_LOCK_ROOT as an existing file makes acquire fail fast with rc 2.
// ---------------------------------------------------------------------------

test("suite lock unavailable: no tests run, red with gate suite-lock, exit 1", () => {
  const root = makeRepo();
  const ctx = makeEnv();
  try {
    commitBase(root);
    const sha = branchTip(root, "br-nolock", { "nolock.txt": "n\n" });
    writeTicket(root, "t-nolock", sha, "2026-11-25T00:00:00Z");
    const lockFile = path.join(ctx.lock, "not-a-dir");
    fs.writeFileSync(lockFile, "x\n");
    ctx.env.SUITE_LOCK_ROOT = lockFile;
    const before = headSha(root);
    const r = batch(ctx.env, root, ["--no-push"]);
    assert.equal(r.status, 1, `exit 1, got ${r.status}: ${r.stdout}\n${r.stderr}`);
    assert.ok(r.stdout.includes("train-batch: suite lock unavailable"), `human line: ${r.stdout}`);
    assert.equal(gateRuns(ctx), 0, "no gate ran");
    assert.equal(stageOf(root, "t-nolock"), "ready", "nothing shipped");
    assert.equal(headSha(root), before, "main untouched");
    assert.ok(!fs.existsSync(path.join(ctx.reports, "t-nolock", "receipt.md")), "ticket train.sh never ran");
    assert.ok(!fs.existsSync(path.join(ctx.reports, "train-batch", "failed.json")), "no failed.json entry");
    const receipts = batchReceipts(ctx.reports);
    assert.equal(receipts.length, 1, "one batch receipt");
    const body = fs.readFileSync(receipts[0], "utf8");
    assert.ok(body.includes("[suite-lock] exit=2"), `suite-lock step recorded: ${body}`);
    assert.deepEqual(trainsEntries(root), [], "batch marker removed");
    assert.equal(worktreeCount(root), 1, "no scratch worktree left");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count));
  }
});

// ---------------------------------------------------------------------------
// Finding r6-2: a dirty overlap in a serial single stops the fallback with exit 5.
// t-ovr is red so the batch falls back to serial; the gate dirties main's
// overlap.txt (a file t-ov's merge adds) on its 2nd invocation — the t-ov single's
// run — so t-ov's landing refuses with exit 5, nothing lands, both stay `ready`.
// ---------------------------------------------------------------------------

test("serial dirty overlap: exit 5, nothing landed, both stay ready", () => {
  const root = makeRepo();
  const ctx = makeEnv({ TB_MAIN: root });
  try {
    commitBase(root, { gatesExtra: [["sh", "-c", 'n=$(wc -l < "$TB_COUNT"); if [ "$n" = "2" ]; then echo dirty > "$TB_MAIN/overlap.txt"; fi']] });
    const shaO = branchTip(root, "br-ov", { "overlap.txt": "ticket\n", "ov.txt": "o\n" });
    const shaR = branchTip(root, "br-ovr", { "ovr.txt": "r\n" });
    writeTicket(root, "t-ov", shaO, "2026-11-25T00:00:00Z");
    writeTicket(root, "t-ovr", shaR, "2026-11-26T00:00:00Z");
    stubFail(ctx, "t-ovr");
    const before = headSha(root);
    const r = batch(ctx.env, root, ["--no-push"]);
    assert.equal(r.status, 5, `exit 5, got ${r.status}: ${r.stdout}\n${r.stderr}`);
    assert.ok(/dirty overlap/.test(r.stdout + r.stderr), `names the overlap: ${r.stdout}`);
    assert.ok(!r.stdout.includes("SHIPPED"), `nothing shipped: ${r.stdout}`);
    assert.equal(headSha(root), before, "main has no merges");
    assert.equal(stageOf(root, "t-ov"), "ready", "t-ov stays ready");
    assert.equal(stageOf(root, "t-ovr"), "ready", "t-ovr stays ready");
    assert.equal(gateRuns(ctx), 2, "batch run plus one serial single");
    const receipts = batchReceipts(ctx.reports);
    assert.equal(receipts.length, 1, "one batch receipt");
    assert.ok(fs.readFileSync(receipts[0], "utf8").includes("status: refused"), "receipt refused");
    assert.deepEqual(trainsEntries(root), [], "batch marker removed");
    assert.equal(worktreeCount(root), 1, "no scratch worktree left");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count));
  }
});

// ---------------------------------------------------------------------------
// Finding r6-3: a `shipped` refusal after earlier tickets shipped still reports
// them as landed. t-sb is grabbed (stage working) between the ff-merge and the
// shipped loop, so t-sa ships, t-sb is refused, exit 5 — and the receipt/`--json`
// say `landed: t-sa`, matching the board.
// ---------------------------------------------------------------------------

test("shipped refused mid-loop: exit 5, earlier ticket reported landed", () => {
  const root = makeRepo();
  const ctx = makeEnv({ TRAIN_BATCH_TEST_BREAK_SHIPPED: "t-sb" });
  try {
    commitBase(root);
    const shaA = branchTip(root, "br-sa", { "sa.txt": "a\n" });
    const shaB = branchTip(root, "br-sb", { "sb.txt": "b\n" });
    writeTicket(root, "t-sa", shaA, "2026-11-25T00:00:00Z");
    writeTicket(root, "t-sb", shaB, "2026-11-26T00:00:00Z");
    const r = batch(ctx.env, root, ["--no-push", "--json"]);
    assert.equal(r.status, 5, `exit 5, got ${r.status}: ${r.stdout}\n${r.stderr}`);
    const summary = JSON.parse(r.stdout);
    assert.deepEqual(summary.tickets.landed, ["t-sa"], "landed matches the board");
    assert.equal(summary.status, "shipped-refused");
    assert.ok(r.stderr.includes("SHIPPED t-sa"), `t-sa shipped: ${r.stderr}`);
    assert.ok(/shipped refused: t-sb/.test(r.stderr), `refusal named: ${r.stderr}`);
    assert.equal(stageOf(root, "t-sa"), "shipped", "board says t-sa shipped");
    assert.equal(stageOf(root, "t-sb"), "working", "t-sb left to its session");
    const merges = mainSubjects(root).filter((s) => s.startsWith("Merge "));
    assert.deepEqual(merges, ["Merge t-sb: ticket t-sb", "Merge t-sa: ticket t-sa"], "commits already on main");
    const receipts = batchReceipts(ctx.reports);
    assert.equal(receipts.length, 1, "one batch receipt");
    assert.ok(fs.readFileSync(receipts[0], "utf8").includes("landed: t-sa"), "receipt reports t-sa landed");
    assert.deepEqual(trainsEntries(root), [], "batch marker removed");
    assert.equal(worktreeCount(root), 1, "no scratch worktree left");
  } finally {
    cleanupDirs(root, ctx.home, ctx.reports, ctx.lock, ctx.stub, path.dirname(ctx.count));
  }
});
