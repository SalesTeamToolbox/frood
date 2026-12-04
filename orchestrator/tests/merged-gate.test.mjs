import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";

const BIN = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "bin", "merged-gate.mjs");
const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

// Make a throwaway git repo on branch `main` with one initial commit. Hooks are
// never bypassed (no --no-verify), so a blocked commit fails the test loudly.
function makeRepo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mg-repo-")));
  const git = (args, opts) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8", ...opts });
  const r0 = git(["init", "-q", "-b", "main"]);
  assert.equal(r0.status, 0, `git init failed: ${r0.stderr}`);
  git(["config", "user.name", "t"]);
  git(["config", "user.email", "t@t"]);
  fs.writeFileSync(path.join(root, "README.md"), "x\n");
  const a = git(["add", "README.md"]);
  assert.equal(a.status, 0, `git add failed: ${a.stderr}`);
  const c = git(["commit", "-q", "-m", "init"]);
  assert.equal(c.status, 0, `git commit failed: ${c.stderr}`);
  return { root, git };
}

// A separate ORCH_HOME for every test so merged-gate state never touches the real home.
function makeHome() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mg-home-")));
}

// Spawn the CLI with ORCH_HOME injected and a 60s timeout on the child.
function spawnGate(orchHome, args, extraEnv = {}) {
  const env = { ...process.env, ORCH_HOME: orchHome, ...extraEnv };
  return spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", timeout: 60000, env });
}

// Head sha of a repo.
function headSha(root, git) {
  return git(["rev-parse", "HEAD"]).stdout.trim();
}

// A stub `python` (NOT committed) whose exit status reports whether the committed
// tests/test_atlas.py contains ATLAS_OK. cwd is the scratch worktree when merged-gate runs it.
function makeStubPython() {
  const stub = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mg-stub-")));
  const binDir = path.join(stub, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "python"), "#!/bin/sh\ngrep -q ATLAS_OK tests/test_atlas.py\n");
  fs.chmodSync(path.join(binDir, "python"), 0o755);
  return stub;
}

// Link the fake repo's untracked .venv -> stub and exclude .venv from git.
function linkVenv(root, stub) {
  fs.symlinkSync(stub, path.join(root, ".venv"), "dir");
  const ex = path.join(root, ".git", "info", "exclude");
  fs.appendFileSync(ex, "\n.venv\n");
}

function cleanupDirs(...dirs) {
  for (const d of dirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
}

// Assert no scratch worktree dirs (`wt-*`) remain under the merged-gate state dir.
function assertNoScratchWorktrees(orchHome) {
  const mgDir = path.join(orchHome, ".config", "orchestrator", "merged-gate");
  let entries = [];
  try { entries = fs.readdirSync(mgDir); } catch {}
  const wt = entries.filter((e) => e.startsWith("wt-"));
  assert.equal(wt.length, 0, `expected no scratch worktrees, found: ${wt.join(", ")}`);
}

// ---------------------------------------------------------------------------
// pass: gate + atlas both green
// ---------------------------------------------------------------------------

test("pass: gate + atlas with ATLAS_OK -> PASS <sha>, exit 0, one worktree entry", (t) => {
  const repo = makeRepo();
  const home = makeHome();
  const stub = makeStubPython();
  try {
    linkVenv(repo.root, stub);
    fs.mkdirSync(path.join(repo.root, "tests"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, "tests", "test_atlas.py"), "ATLAS_OK\n");
    repo.git(["add", "tests/test_atlas.py"]);
    repo.git(["commit", "-q", "-m", "atlas ok"]);
    fs.mkdirSync(path.join(repo.root, ".opencode", "board"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".opencode", "board", "adapter.json"),
      JSON.stringify({ base: "origin/main", gates: [["node", "-e", "process.exit(0)"]] }));
    repo.git(["add", ".opencode/board/adapter.json"]);
    repo.git(["commit", "-q", "-m", "adapter"]);

    const sha = headSha(repo.root, repo.git);
    const r = spawnGate(home, ["--repo", repo.root]);
    assert.equal(r.status, 0, `expected exit 0: ${r.stderr}`);
    assert.ok(r.stdout.trim().startsWith(`PASS ${sha}`), `unexpected stdout: ${r.stdout.trim()}`);
    // git worktree list shows one entry (scratch removed)
    const wl = repo.git(["worktree", "list"]);
    assert.equal(wl.status, 0, wl.stderr);
    assert.equal(wl.stdout.trim().split(/\r?\n/).filter(Boolean).length, 1, `worktree list: ${wl.stdout}`);
    assertNoScratchWorktrees(home);
  } finally {
    cleanupDirs(repo.root, home, stub);
  }
});

// ---------------------------------------------------------------------------
// failing gate
// ---------------------------------------------------------------------------

test("failing gate -> FAIL <sha> <label>: exit <code>, boom in tail, log contains boom, no scratch left", (t) => {
  const repo = makeRepo();
  const home = makeHome();
  const stub = makeStubPython();
  try {
    linkVenv(repo.root, stub);
    fs.mkdirSync(path.join(repo.root, "tests"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, "tests", "test_atlas.py"), "ATLAS_OK\n");
    repo.git(["add", "tests/test_atlas.py"]);
    repo.git(["commit", "-q", "-m", "atlas ok"]);
    fs.mkdirSync(path.join(repo.root, ".opencode", "board"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".opencode", "board", "adapter.json"),
      JSON.stringify({ base: "origin/main", gates: [["node", "-e", "console.log('boom'); process.exit(3)"]] }));
    repo.git(["add", ".opencode/board/adapter.json"]);
    repo.git(["commit", "-q", "-m", "adapter"]);

    const sha = headSha(repo.root, repo.git);
    const r = spawnGate(home, ["--repo", repo.root]);
    assert.equal(r.status, 1, `expected exit 1: ${r.stderr}`);
    const firstLine = r.stdout.split(/\r?\n/)[0];
    assert.equal(firstLine, `FAIL ${sha} node -e console.log('boom'); process.exit(3): exit 3`, `unexpected first line: ${firstLine}`);
    assert.ok(r.stdout.includes("boom"), "boom should be in the tail");
    const mgDir = path.join(home, ".config", "orchestrator", "merged-gate");
    const logs = fs.readdirSync(mgDir).filter((e) => e.endsWith(".log"));
    assert.equal(logs.length, 1, `expected one log, got: ${logs.join(", ")}`);
    assert.ok(fs.readFileSync(path.join(mgDir, logs[0]), "utf8").includes("boom"), "log should contain boom");
    assertNoScratchWorktrees(home);
  } finally {
    cleanupDirs(repo.root, home, stub);
  }
});

// ---------------------------------------------------------------------------
// failing atlas: gate does not run (atlas first)
// ---------------------------------------------------------------------------

test("failing atlas -> FAIL naming pytest tests/test_atlas.py, gate did not run (marker absent)", (t) => {
  const repo = makeRepo();
  const home = makeHome();
  const stub = makeStubPython();
  const marker = path.join(os.tmpdir(), `mg-atlas-marker-${process.pid}-${t.id}`);
  try {
    linkVenv(repo.root, stub);
    fs.mkdirSync(path.join(repo.root, "tests"), { recursive: true });
    // committed WITHOUT ATLAS_OK -> atlas fails
    fs.writeFileSync(path.join(repo.root, "tests", "test_atlas.py"), "assert True\n");
    repo.git(["add", "tests/test_atlas.py"]);
    repo.git(["commit", "-q", "-m", "atlas missing"]);
    fs.mkdirSync(path.join(repo.root, ".opencode", "board"), { recursive: true });
    // gate writes a marker: must NOT run because atlas fails first
    fs.writeFileSync(path.join(repo.root, ".opencode", "board", "adapter.json"),
      JSON.stringify({ base: "origin/main", gates: [["sh", "-c", `touch ${marker}`]] }));
    repo.git(["add", ".opencode/board/adapter.json"]);
    repo.git(["commit", "-q", "-m", "adapter"]);

    const sha = headSha(repo.root, repo.git);
    const r = spawnGate(home, ["--repo", repo.root]);
    assert.equal(r.status, 1, `expected exit 1: ${r.stderr}`);
    const firstLine = r.stdout.split(/\r?\n/)[0];
    assert.equal(firstLine, `FAIL ${sha} pytest tests/test_atlas.py: exit 1`, `unexpected first line: ${firstLine}`);
    assert.equal(fs.existsSync(marker), false, "gate must not have run (marker absent)");
    assertNoScratchWorktrees(home);
  } finally {
    try { fs.rmSync(marker, { force: true }); } catch {}
    cleanupDirs(repo.root, home, stub);
  }
});

// ---------------------------------------------------------------------------
// committed tree, not working copy
// ---------------------------------------------------------------------------

test("committed tree: atlas WITH ATLAS_OK committed, working copy without -> PASS", (t) => {
  const repo = makeRepo();
  const home = makeHome();
  const stub = makeStubPython();
  try {
    linkVenv(repo.root, stub);
    fs.mkdirSync(path.join(repo.root, "tests"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, "tests", "test_atlas.py"), "ATLAS_OK\n");
    repo.git(["add", "tests/test_atlas.py"]);
    repo.git(["commit", "-q", "-m", "atlas ok"]);
    // rewrite working copy WITHOUT ATLAS_OK (uncommitted) -> committed tree still passes
    fs.writeFileSync(path.join(repo.root, "tests", "test_atlas.py"), "assert True\n");
    fs.mkdirSync(path.join(repo.root, ".opencode", "board"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".opencode", "board", "adapter.json"),
      JSON.stringify({ base: "origin/main", gates: [["node", "-e", "process.exit(0)"]] }));
    repo.git(["add", ".opencode/board/adapter.json"]);
    repo.git(["commit", "-q", "-m", "adapter"]);

    const sha = headSha(repo.root, repo.git);
    const r = spawnGate(home, ["--repo", repo.root]);
    assert.equal(r.status, 0, `expected exit 0: ${r.stderr}`);
    assert.ok(r.stdout.trim().startsWith(`PASS ${sha}`), `unexpected stdout: ${r.stdout.trim()}`);
    assertNoScratchWorktrees(home);
  } finally {
    cleanupDirs(repo.root, home, stub);
  }
});

test("committed tree: atlas WITHOUT ATLAS_OK committed, working copy with -> FAIL", (t) => {
  const repo = makeRepo();
  const home = makeHome();
  const stub = makeStubPython();
  try {
    linkVenv(repo.root, stub);
    fs.mkdirSync(path.join(repo.root, "tests"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, "tests", "test_atlas.py"), "assert True\n");
    repo.git(["add", "tests/test_atlas.py"]);
    repo.git(["commit", "-q", "-m", "atlas missing"]);
    // rewrite working copy WITH ATLAS_OK (uncommitted) -> committed tree still fails
    fs.writeFileSync(path.join(repo.root, "tests", "test_atlas.py"), "ATLAS_OK\n");
    fs.mkdirSync(path.join(repo.root, ".opencode", "board"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".opencode", "board", "adapter.json"),
      JSON.stringify({ base: "origin/main", gates: [["node", "-e", "process.exit(0)"]] }));
    repo.git(["add", ".opencode/board/adapter.json"]);
    const add2 = repo.git(["commit", "-q", "-m", "adapter"]);
    assert.equal(add2.status, 0, `git commit failed: ${add2.stderr}`);

    const sha = headSha(repo.root, repo.git);
    const r = spawnGate(home, ["--repo", repo.root]);
    assert.equal(r.status, 1, `expected exit 1: ${r.stderr}`);
    assert.equal(r.stdout.split(/\r?\n/)[0], `FAIL ${sha} pytest tests/test_atlas.py: exit 1`);
    assertNoScratchWorktrees(home);
  } finally {
    cleanupDirs(repo.root, home, stub);
  }
});

// ---------------------------------------------------------------------------
// timeout kills the process group
// ---------------------------------------------------------------------------

test("timeout kills the group: MERGED_GATE_TIMEOUT_S=1, sleep 4 gate -> timed out after 1s, < 20s, marker absent", (t) => {
  const repo = makeRepo();
  const home = makeHome();
  const marker = path.join(os.tmpdir(), `mg-timeout-marker-${process.pid}-${t.id}`);
  try {
    fs.mkdirSync(path.join(repo.root, ".opencode", "board"), { recursive: true });
    // Nested sh: the grandchild owns the marker write, so a present marker proves
    // only the leader was killed (group-kill failure), not the whole group.
    fs.writeFileSync(path.join(repo.root, ".opencode", "board", "adapter.json"),
      JSON.stringify({ base: "origin/main", gates: [["sh", "-c", `sh -c 'sleep 4; touch ${marker}'`]] }));
    repo.git(["add", ".opencode/board/adapter.json"]);
    repo.git(["commit", "-q", "-m", "adapter"]);

    const sha = headSha(repo.root, repo.git);
    const started = Date.now();
    const r = spawnGate(home, ["--repo", repo.root], { MERGED_GATE_TIMEOUT_S: "1" });
    const elapsed = Date.now() - started;
    assert.equal(r.status, 1, `expected exit 1: ${r.stderr}`);
    assert.ok(r.stdout.includes(`FAIL ${sha} sh -c sh -c 'sleep 4; touch ${marker}': timed out after 1s`));
    assert.ok(elapsed < 20000, `expected finish < 20s, took ${elapsed}ms`);
    assertNoScratchWorktrees(home);
    // wait 5s, then assert the marker is absent (sleep's shell was killed, not orphaned)
    return new Promise((resolve) => {
      setTimeout(() => {
        assert.equal(fs.existsSync(marker), false, "marker should be absent (group killed)");
        resolve(t);
      }, 5000);
    });
  } finally {
    try { fs.rmSync(marker, { force: true }); } catch {}
    cleanupDirs(repo.root, home);
  }
});

// ---------------------------------------------------------------------------
// timeout: TERM-ignoring gate still honours MERGED_GATE_TIMEOUT_S (finding 1)
// ---------------------------------------------------------------------------

test("timeout: TERM-ignoring gate -> timed out after 1s in < 20s, wt-* gone", (t) => {
  const repo = makeRepo();
  const home = makeHome();
  try {
    fs.mkdirSync(path.join(repo.root, ".opencode", "board"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".opencode", "board", "adapter.json"),
      JSON.stringify({ base: "origin/main", gates: [["sh", "-c", "trap '' TERM INT; while true; do sleep 1; done"]] }));
    repo.git(["add", ".opencode/board/adapter.json"]);
    repo.git(["commit", "-q", "-m", "adapter"]);

    const sha = headSha(repo.root, repo.git);
    const started = Date.now();
    // spawnGate passes timeout: 60000, so a regression fails here instead of stalling.
    const r = spawnGate(home, ["--repo", repo.root], { MERGED_GATE_TIMEOUT_S: "1" });
    const elapsed = Date.now() - started;
    assert.equal(r.status, 1, `expected exit 1: ${r.stderr}`);
    assert.ok(r.stdout.includes(`FAIL ${sha} sh -c trap '' TERM INT; while true; do sleep 1; done: timed out after 1s`),
      `unexpected stdout: ${r.stdout.trim().split(/\r?\n/)[0]}`);
    assert.ok(elapsed < 20000, `expected finish < 20s, took ${elapsed}ms`);
    assertNoScratchWorktrees(home);
  } finally {
    cleanupDirs(repo.root, home);
  }
});

// ---------------------------------------------------------------------------
// signal: SIGTERM merged-gate itself while a TERM-ignoring gate runs
// ---------------------------------------------------------------------------

test("signal: SIGTERM merged-gate while a TERM-ignoring gate runs -> exit 143, worktree gone, heartbeat stops", async (t) => {
  const repo = makeRepo();
  const home = makeHome();
  // Heartbeat the gate appends to: merged-gate must kill the whole group, so the
  // file must stop growing after merged-gate exits (an orphaned writer would grow it).
  const hb = path.join(os.tmpdir(), `mg-signal-hb-${process.pid}-${t.id}`);
  try {
    fs.mkdirSync(path.join(repo.root, ".opencode", "board"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".opencode", "board", "adapter.json"),
      JSON.stringify({ base: "origin/main", gates: [["sh", "-c", `trap '' TERM INT; while true; do echo tick >> ${hb}; sleep 0.2; done`]] }));
    repo.git(["add", ".opencode/board/adapter.json"]);
    repo.git(["commit", "-q", "-m", "adapter"]);

    const env = { ...process.env, ORCH_HOME: home, MERGED_GATE_TIMEOUT_S: "60" };
    const child = spawn(process.execPath, [BIN, "--repo", repo.root], {
      env, stdio: ["ignore", "pipe", "pipe"],
    });
    // Watchdog: async spawn has no `timeout` option, so bound it by hand — SIGKILL
    // the child if the test below ever stalls, and always SIGKILL in `finally`.
    const watchdog = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 60000);
    try {
      let stdout = "";
      child.stdout.on("data", (d) => { stdout += d.toString(); });
      // let merged-gate spawn and run the TERM-ignoring gate, then SIGTERM merged-gate itself
      await new Promise((r) => setTimeout(r, 2000));
      try { process.kill(child.pid, "SIGTERM"); } catch {}
      // Bounded exit await: resolve "timeout" instead of hanging forever.
      const status = await Promise.race([
        new Promise((resolve) => child.on("exit", (code) => resolve(code))),
        new Promise((resolve) => setTimeout(() => resolve("timeout"), 60000)),
      ]);
      assert.equal(status, 143, `expected exit 143: ${stdout}`);
      assertNoScratchWorktrees(home);
      const sizeBefore = fs.existsSync(hb) ? fs.statSync(hb).size : 0;
      assert.ok(sizeBefore > 0, "gate should have written heartbeats before SIGTERM");
      // wait, then assert the heartbeat did not grow (the gate's loop was killed, not orphaned)
      await new Promise((r) => setTimeout(r, 3000));
      assert.equal(fs.statSync(hb).size, sizeBefore, "heartbeat must not grow after merged-gate exit (group killed)");
    } finally {
      clearTimeout(watchdog);
      try { child.kill("SIGKILL"); } catch {}
    }
  } finally {
    try { fs.rmSync(hb, { force: true }); } catch {}
    cleanupDirs(repo.root, home);
  }
});

// ---------------------------------------------------------------------------
// timeout: TERM cleanup allowed to finish before SIGKILL (EGM r1)
// ---------------------------------------------------------------------------

test("timeout: TERM cleanup allowed to finish before SIGKILL -> marker exists", async (t) => {
  const repo = makeRepo();
  const home = makeHome();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mg-timeout-cleanup-"));
  const marker = path.join(os.tmpdir(), `mg-timeout-cleanup-marker-${process.pid}-${t.id}`);
  const child = path.join(tmp, "child.mjs");
  const parent = path.join(tmp, "parent.mjs");
  try {
    fs.writeFileSync(child, `
import fs from "node:fs";
process.on("SIGTERM", () => {
  setTimeout(() => { try { fs.writeFileSync("${marker}", "done"); process.exit(0); } catch {} }, 1000);
});
setTimeout(() => process.exit(0), 30000);
`);
    fs.writeFileSync(parent, `
process.on("SIGTERM", () => { process.exit(0); });
import { spawn } from "node:child_process";
spawn(process.execPath, ["${child}"], { stdio: ["ignore","pipe","pipe"] });
setTimeout(() => process.exit(0), 30000);
`);
    fs.chmodSync(parent, 0o755);
    fs.chmodSync(child, 0o755);
  } catch (e) {
    cleanupDirs(tmp);
    throw e;
  }
  try {
    fs.mkdirSync(path.join(repo.root, ".opencode", "board"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".opencode", "board", "adapter.json"),
      JSON.stringify({ base: "origin/main", gates: [["node", parent]] }));
    repo.git(["add", ".opencode/board/adapter.json"]);
    repo.git(["commit", "-q", "-m", "adapter"]);

    const sha = headSha(repo.root, repo.git);
    const r = spawnGate(home, ["--repo", repo.root], { MERGED_GATE_TIMEOUT_S: "1" });
    assert.equal(r.status, 1, `expected exit 1: ${r.stderr}`);
    assert.ok(r.stdout.includes(`FAIL ${sha} node ${parent}: timed out after 1s`));
    assert.equal(fs.existsSync(marker), true, "marker should exist (grandchild TERM cleanup finished)");
    assertNoScratchWorktrees(home);
  } finally {
    try { fs.rmSync(marker, { force: true }); } catch {}
    cleanupDirs(tmp, repo.root, home);
  }
});

// ---------------------------------------------------------------------------
// spawn error
// ---------------------------------------------------------------------------

test("spawn error: gate [definitely-not-a-binary-xyz] -> exit 1, spawn error: ENOENT", (t) => {
  const repo = makeRepo();
  const home = makeHome();
  try {
    fs.mkdirSync(path.join(repo.root, ".opencode", "board"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".opencode", "board", "adapter.json"),
      JSON.stringify({ base: "origin/main", gates: [["definitely-not-a-binary-xyz"]] }));
    repo.git(["add", ".opencode/board/adapter.json"]);
    repo.git(["commit", "-q", "-m", "adapter"]);

    const sha = headSha(repo.root, repo.git);
    const r = spawnGate(home, ["--repo", repo.root]);
    assert.equal(r.status, 1, `expected exit 1: ${r.stderr}`);
    assert.equal(r.stdout.split(/\r?\n/)[0], `FAIL ${sha} definitely-not-a-binary-xyz: spawn error: ENOENT`);
    assertNoScratchWorktrees(home);
  } finally {
    cleanupDirs(repo.root, home);
  }
});

// ---------------------------------------------------------------------------
// refusals (exit 2, nothing created)
// ---------------------------------------------------------------------------

test("refusal: unknown flag --bogus", (t) => {
  const repo = makeRepo();
  const home = makeHome();
  try {
    const r = spawnGate(home, ["--repo", repo.root, "--bogus"]);
    assert.equal(r.status, 2);
    assert.ok(r.stderr.includes("unknown flag"));
    assertNoScratchWorktrees(home);
  } finally {
    cleanupDirs(repo.root, home);
  }
});

test("refusal: --repo a plain non-git temp dir", (t) => {
  const home = makeHome();
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "mg-plain-"));
  try {
    const r = spawnGate(home, ["--repo", plain]);
    assert.equal(r.status, 2, `expected exit 2: ${r.stderr}`);
    assertNoScratchWorktrees(home);
  } finally {
    cleanupDirs(plain, home);
  }
});

test("refusal: adapter.json {not json", (t) => {
  const repo = makeRepo();
  const home = makeHome();
  try {
    fs.mkdirSync(path.join(repo.root, ".opencode", "board"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".opencode", "board", "adapter.json"), "{not json");
    const r = spawnGate(home, ["--repo", repo.root]);
    assert.equal(r.status, 2, `expected exit 2: ${r.stderr}`);
    assert.ok(r.stderr.includes("not valid JSON"));
    assertNoScratchWorktrees(home);
  } finally {
    cleanupDirs(repo.root, home);
  }
});

test("refusal: --repo a linked worktree of the fake repo", (t) => {
  const repo = makeRepo();
  const home = makeHome();
  const linked = fs.mkdtempSync(path.join(os.tmpdir(), "mg-linked-"));
  try {
    const add = repo.git(["worktree", "add", "--detach", linked, "HEAD"]);
    assert.equal(add.status, 0, add.stderr);
    const r = spawnGate(home, ["--repo", linked]);
    assert.equal(r.status, 2, `expected exit 2: ${r.stderr}`);
    assert.ok(r.stderr.includes("is a linked worktree; pass the main checkout"));
    assertNoScratchWorktrees(home);
  } finally {
    try { repo.git(["worktree", "remove", "--force", linked]); } catch {}
    cleanupDirs(repo.root, home, linked);
  }
});

test("refusal: repo on branch feature (not main)", (t) => {
  const repo = makeRepo();
  const home = makeHome();
  try {
    repo.git(["checkout", "-q", "-b", "feature"]);
    const r = spawnGate(home, ["--repo", repo.root, "--base", "main"]);
    assert.equal(r.status, 2, `expected exit 2: ${r.stderr}`);
    assert.ok(r.stderr.includes("is on feature, not main"));
    assertNoScratchWorktrees(home);
  } finally {
    cleanupDirs(repo.root, home);
  }
});

test("refusal: gates: \"make check\" (string, not array)", (t) => {
  const repo = makeRepo();
  const home = makeHome();
  try {
    fs.mkdirSync(path.join(repo.root, ".opencode", "board"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".opencode", "board", "adapter.json"),
      JSON.stringify({ base: "origin/main", gates: "make check" }));
    const r = spawnGate(home, ["--repo", repo.root]);
    assert.equal(r.status, 2, `expected exit 2: ${r.stderr}`);
    assert.ok(r.stderr.includes("must be an array of argv arrays"));
    assertNoScratchWorktrees(home);
  } finally {
    cleanupDirs(repo.root, home);
  }
});

test("refusal: gates: [[]] (empty inner array)", (t) => {
  const repo = makeRepo();
  const home = makeHome();
  try {
    fs.mkdirSync(path.join(repo.root, ".opencode", "board"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".opencode", "board", "adapter.json"),
      JSON.stringify({ base: "origin/main", gates: [[]] }));
    const r = spawnGate(home, ["--repo", repo.root]);
    assert.equal(r.status, 2, `expected exit 2: ${r.stderr}`);
    assert.ok(r.stderr.includes("must be an array of argv arrays"));
    assertNoScratchWorktrees(home);
  } finally {
    cleanupDirs(repo.root, home);
  }
});

// ---------------------------------------------------------------------------
// base resolution
// ---------------------------------------------------------------------------

test("base resolution: adapter base origin/trunk, repo on trunk -> runs; --base main overrides", (t) => {
  const repo = makeRepo();
  const home = makeHome();
  try {
    repo.git(["checkout", "-q", "-b", "trunk"]);
    fs.mkdirSync(path.join(repo.root, ".opencode", "board"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".opencode", "board", "adapter.json"),
      JSON.stringify({ base: "origin/trunk", gates: [["node", "-e", "process.exit(0)"]] }));
    repo.git(["add", ".opencode/board/adapter.json"]);
    repo.git(["commit", "-q", "-m", "adapter"]);

    const sha = headSha(repo.root, repo.git);
    const r = spawnGate(home, ["--repo", repo.root]);
    assert.equal(r.status, 0, `expected exit 0: ${r.stderr}`);
    assert.ok(r.stdout.trim().startsWith(`PASS ${sha}`), `unexpected stdout: ${r.stdout.trim()}`);

    // --base main overrides trunk -> branch mismatch -> refusal exit 2
    const r2 = spawnGate(home, ["--repo", repo.root, "--base", "main"]);
    assert.equal(r2.status, 2, `expected exit 2: ${r2.stderr}`);
    assert.ok(r2.stderr.includes("is on trunk, not main"));
    assertNoScratchWorktrees(home);
  } finally {
    cleanupDirs(repo.root, home);
  }
});

// ---------------------------------------------------------------------------
// no adapter, no atlas -> PASS (nothing to run)
// ---------------------------------------------------------------------------

test("no adapter, no atlas -> PASS <sha> (nothing to run), exit 0", (t) => {
  const repo = makeRepo();
  const home = makeHome();
  try {
    const sha = headSha(repo.root, repo.git);
    const r = spawnGate(home, ["--repo", repo.root]);
    assert.equal(r.status, 0, `expected exit 0: ${r.stderr}`);
    assert.equal(r.stdout.trim(), `PASS ${sha} (nothing to run)`, `unexpected stdout: ${r.stdout.trim()}`);
    assertNoScratchWorktrees(home);
  } finally {
    cleanupDirs(repo.root, home);
  }
});

// ---------------------------------------------------------------------------
// --json on failure
// ---------------------------------------------------------------------------

test("--json on failure has documented keys, status fail, failed = label", (t) => {
  const repo = makeRepo();
  const home = makeHome();
  try {
    fs.mkdirSync(path.join(repo.root, ".opencode", "board"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".opencode", "board", "adapter.json"),
      JSON.stringify({ base: "origin/main", gates: [["node", "-e", "process.exit(7)"]] }));
    repo.git(["add", ".opencode/board/adapter.json"]);
    repo.git(["commit", "-q", "-m", "adapter"]);

    const sha = headSha(repo.root, repo.git);
    const r = spawnGate(home, ["--repo", repo.root, "--json"]);
    assert.equal(r.status, 1, `expected exit 1: ${r.stderr}`);
    const obj = JSON.parse(r.stdout);
    assert.equal(obj.sha, sha);
    assert.equal(obj.base, "main");
    assert.equal(obj.status, "fail");
    assert.equal(obj.failed, "node -e process.exit(7)");
    assert.ok(obj.reason.includes("exit 7"));
    assert.ok(Array.isArray(obj.steps) && obj.steps.length >= 1);
    assert.equal(obj.steps[0].label, "node -e process.exit(7)");
    assert.equal(obj.steps[0].exit, 7);
    assert.equal(typeof obj.log, "string");
    assert.ok(obj.log.length > 0, "log path set");
    assert.equal(typeof obj.tail, "string");
    assertNoScratchWorktrees(home);
  } finally {
    cleanupDirs(repo.root, home);
  }
});

// ---------------------------------------------------------------------------
// atlas wiring: heading + handler exist
// ---------------------------------------------------------------------------

test("atlas: docs/ATLAS.md has the merged-tree gate section and its handler exists", (t) => {
  const atlas = fs.readFileSync(path.join(REPO_ROOT, "docs", "ATLAS.md"), "utf8").replace(/\r\n/g, "\n");
  const flatAtlas = atlas.replace(/\s+/g, " ");
  assert.ok(
    flatAtlas.includes("### merged-tree gate (before the base push)"),
    "atlas has the merged-tree gate heading",
  );
  assert.match(atlas, /handler: orchestrator\/bin\/merged-gate\.mjs/, "atlas handler names merged-gate.mjs");
  assert.ok(
    fs.existsSync(path.join(REPO_ROOT, "orchestrator", "bin", "merged-gate.mjs")),
    "handler file exists",
  );
});
