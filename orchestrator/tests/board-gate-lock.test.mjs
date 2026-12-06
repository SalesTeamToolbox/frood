import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { installFixtureGuard } from "./fixtures/fixture-guard.mjs";

// Gates with a lock-aware deadline: time a gate spends queued on the box-wide suite
// lock does not count toward BOARD_GATE_TIMEOUT_MS (capped by BOARD_GATE_LOCK_WAIT_MAX_MS).
installFixtureGuard();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "board.mjs");
const FIX = path.join(HERE, "fixtures", "board");

const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});

function git(cwd, ...args) {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

// Temp git repo + adapter + worktree, like board.test.mjs. Each case gets a fresh
// SUITE_LOCK_ROOT (removed after) and small gate budgets via env.
function mk(env = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-gate-lock-"));
  CLEAN.push(root);
  const lockRoot = fs.mkdtempSync(path.join(os.tmpdir(), "orch-gate-lockroot-"));
  CLEAN.push(lockRoot);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.email", "gate-lock@example.test");
  git(repo, "config", "user.name", "gate lock test");
  git(repo, "config", "commit.gpgsign", "false");
  fs.mkdirSync(path.join(repo, ".opencode", "board"), { recursive: true });
  fs.copyFileSync(path.join(FIX, "adapter.json"), path.join(repo, ".opencode", "board", "adapter.json"));
  fs.writeFileSync(path.join(repo, "README.md"), "gate lock test repo\n");
  git(repo, "add", "README.md", ".opencode/board/adapter.json");
  git(repo, "commit", "-m", "init");
  const wt = path.join(root, "wt");
  git(repo, "worktree", "add", "-b", "feat/demo", wt);
  const mandate = path.join(root, "mandate.md");
  fs.copyFileSync(path.join(FIX, "mandate.md"), mandate);
  return {
    root,
    repo,
    wt,
    mandate,
    lockRoot,
    env: {
      ...process.env,
      ORCH_HOME: path.join(root, "orch-home"),
      SUITE_LOCK_ROOT: lockRoot,
      BOARD_GATE_TIMEOUT_MS: "3000",
      BOARD_GATE_POLL_MS: "100",
      BOARD_GATE_LOCK_WAIT_MAX_MS: "2000",
      ...env,
    },
  };
}

function board(c, ...args) {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: c.repo, env: c.env, encoding: "utf8", timeout: 120_000 });
  const first = String(r.stdout || "").split("\n").find((l) => l.trim());
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, ticket: (() => { try { return JSON.parse(first); } catch { return null; } })() };
}

function workingTicket(c, id) {
  let r = board(c, "create", id, "--mandate", c.mandate, "--scope", "bin/**");
  assert.equal(r.status, 0, r.stderr);
  r = board(c, "egm", id, "waive", "--reason", "no persisted format, no public interface", "--by", "rick");
  assert.equal(r.status, 0, r.stderr);
  r = board(c, "claim", id, "--owner", "s1", "--harness", "claude", "--worktree", c.wt);
  assert.equal(r.status, 0, r.stderr);
  return r.ticket;
}

function setAdapterGates(c, gates) {
  const p = path.join(c.repo, ".opencode", "board", "adapter.json");
  const a = JSON.parse(fs.readFileSync(p, "utf8"));
  a.gates = gates;
  fs.writeFileSync(p, JSON.stringify(a, null, 2) + "\n");
}

// A gate script that queues on the suite lock like suite-lock.sh does (ticket
// `queue/<epoch-ns>-$$`), sleeps, removes its ticket and exits 0.
function queueGate(c, name) {
  const p = path.join(c.root, `${name}.sh`);
  fs.writeFileSync(p, `#!/bin/sh\nmkdir -p "$1/queue"\nT="$1/queue/$(date +%s%N)-$$"\nprintf 'test gate\\n' > "$T"\nsleep "$2"\nrm -f "$T"\nexit 0\n`);
  return p;
}

test("a gate queued on the suite lock past the budget still exits 0 and logs the wait", () => {
  // The wait cap must cover the whole queued sleep; the counted budget (3 s) alone would kill it.
  const c = mk({ BOARD_GATE_LOCK_WAIT_MAX_MS: "30000" });
  workingTicket(c, "gl-wait");
  // Sleeps 6 s (twice the 3 s budget) but holds a queue ticket the whole time.
  setAdapterGates(c, [["sh", queueGate(c, "queued"), c.lockRoot, "6"]]);
  const r = board(c, "gates", "gl-wait", "--owner", "s1");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.ticket.gates.length, 1);
  assert.equal(r.ticket.gates[0].exit, 0);
  assert.deepEqual(Object.keys(r.ticket.gates[0]).sort(), ["argv", "at", "exit", "log_path", "sha"]);
  const log = fs.readFileSync(r.ticket.gates[0].log_path, "utf8");
  assert.match(log, /board: gate waited \d+ s on the suite lock \(not counted\)/);
  assert.doesNotMatch(log, /timed out/);
  // The ticket is gone: the gate cleaned up after itself.
  assert.deepEqual(fs.readdirSync(path.join(c.lockRoot, "queue")), []);
});

test("the same sleep with no queue ticket times out with exit 124", () => {
  const c = mk();
  workingTicket(c, "gl-busy");
  const p = path.join(c.root, "sleepy.sh");
  fs.writeFileSync(p, "#!/bin/sh\nsleep 6\nexit 0\n");
  setAdapterGates(c, [["sh", p]]);
  const r = board(c, "gates", "gl-busy", "--owner", "s1");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.ticket.gates.length, 1);
  assert.equal(r.ticket.gates[0].exit, 124);
  const log = fs.readFileSync(r.ticket.gates[0].log_path, "utf8");
  assert.match(log, /board: gate timed out after 3 s/);
  assert.doesNotMatch(log, /could not start/);
});

test("a queue wait past BOARD_GATE_LOCK_WAIT_MAX_MS exits 124", () => {
  const c = mk({ BOARD_GATE_TIMEOUT_MS: "60000" }); // the counted budget alone would pass
  workingTicket(c, "gl-cap");
  // Waits 6 s queued; the uncounted-wait cap is 2 s.
  setAdapterGates(c, [["sh", queueGate(c, "capped"), c.lockRoot, "6"]]);
  const r = board(c, "gates", "gl-cap", "--owner", "s1");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.ticket.gates.length, 1);
  assert.equal(r.ticket.gates[0].exit, 124);
  const log = fs.readFileSync(r.ticket.gates[0].log_path, "utf8");
  assert.match(log, /board: gate timed out after 60 s/);
  assert.match(log, /board: gate waited \d+ s on the suite lock \(not counted\)/);
});

test("a timed-out gate that spawned a child leaves no process behind", () => {
  const c = mk();
  workingTicket(c, "gl-kill");
  const pidFile = path.join(c.root, "child.pid");
  const p = path.join(c.root, "forker.sh");
  fs.writeFileSync(p, `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\nsleep 20\n`);
  setAdapterGates(c, [["sh", p]]);
  const r = board(c, "gates", "gl-kill", "--owner", "s1");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.ticket.gates[0].exit, 124);
  const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(childPid) && childPid > 0, "the gate recorded its child pid");
  // Bounded wait: SIGTERM lands at the 3 s budget, SIGKILL 10 s later at the latest.
  const deadline = Date.now() + 20_000;
  let alive = true;
  while (Date.now() < deadline) {
    try {
      process.kill(childPid, 0);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    } catch {
      alive = false;
      break;
    }
  }
  assert.equal(alive, false, `gate child ${childPid} is still alive after the timeout kill`);
});

test("a gate that never started exits 127 and names the cause", () => {
  const c = mk();
  workingTicket(c, "gl-missing");
  setAdapterGates(c, [["/nonexistent-board-gate-xyz", "--run"]]);
  const r = board(c, "gates", "gl-missing", "--owner", "s1");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.ticket.gates[0].exit, 127);
  const log = fs.readFileSync(r.ticket.gates[0].log_path, "utf8");
  assert.match(log, /board: gate could not start/);
});

function writeAdapter(c, patch) {
  const p = path.join(c.repo, ".opencode", "board", "adapter.json");
  const a = JSON.parse(fs.readFileSync(p, "utf8"));
  Object.assign(a, patch);
  fs.writeFileSync(p, JSON.stringify(a, null, 2) + "\n");
}

test("gate_timeout_minutes counts the adapter budget (env deleted)", () => {
  const c = mk();
  delete c.env.BOARD_GATE_TIMEOUT_MS;
  writeAdapter(c, { gate_timeout_minutes: 0.02 }); // 1.2 s
  workingTicket(c, "gt-budget");
  setAdapterGates(c, [["sh", "-c", "sleep 30"]]);
  const r = board(c, "gates", "gt-budget", "--owner", "s1");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.ticket.gates.length, 1);
  assert.equal(r.ticket.gates[0].exit, 124);
  const log = fs.readFileSync(r.ticket.gates[0].log_path, "utf8");
  assert.match(log, /board: gate timed out after 1 s/);
  assert.doesNotMatch(log, /could not start/);
});

test("gate_timeout_minutes refuses 0 and \"45\"", () => {
  const c = mk();
  delete c.env.BOARD_GATE_TIMEOUT_MS;
  const cases = [
    [0, "gt-zero"],
    ["45", "gt-str"],
  ];
  for (const [value, id] of cases) {
    writeAdapter(c, { gate_timeout_minutes: value });
    const r = board(c, "create", id, "--mandate", c.mandate, "--scope", "bin/**");
    assert.notEqual(r.status, 0, `gate_timeout_minutes=${JSON.stringify(value)} should be refused`);
    assert.match(r.stderr, /adapter\.json: gate_timeout_minutes must be/);
  }
});

test("BOARD_GATE_TIMEOUT_MS env still wins over gate_timeout_minutes", () => {
  const c = mk({ BOARD_GATE_TIMEOUT_MS: "30000" }); // env: 30 s
  workingTicket(c, "gt-env-wins");
  writeAdapter(c, { gate_timeout_minutes: 0.02 }); // adapter: 1.2 s, must lose
  setAdapterGates(c, [["sh", "-c", "sleep 3"]]);
  const r = board(c, "gates", "gt-env-wins", "--owner", "s1");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.ticket.gates.length, 1);
  assert.equal(r.ticket.gates[0].exit, 0);
  const log = fs.readFileSync(r.ticket.gates[0].log_path, "utf8");
  assert.doesNotMatch(log, /timed out/);
});
