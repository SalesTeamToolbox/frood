#!/usr/bin/env node
// train-batch.mjs — a batched train (merge queue): ship every ready ticket with one suite run.
//
//   node orchestrator/bin/train-batch.mjs [--repo <main checkout>] [--ticket <id>]... [--dry-run] [--no-push] [--json] [--retry-failed]
//
// Selects every board ticket in stage `ready` (or the named --ticket ids, oldest first), merges
// each ticket's signed-off sha into a scratch worktree at the base HEAD (one --no-ff merge commit
// per ticket, oldest first), runs the adapter gates + tests/test_atlas.py + each ticket's
// ops/train.sh ONCE under the box-wide suite lock, and on green fast-forwards main, then board
// verify + shipped per ticket, with one git push at the end.
//
// A red batch falls back to serial: each ticket runs alone (gates + atlas + its own train.sh)
// from the then-current main, oldest first; a green one lands before the next runs, so the worst
// case is today's serial cost plus 1 run. A ticket isolated as red stays `ready` and is recorded
// in <reports>/train-batch/failed.json ({id: reviewed_sha}); a later run skips any ticket whose
// signed sha is in that file unless --retry-failed is given.
//
// The batch holds one marker `.opencode/board/trains/batch-<pid>.json` (same format and atomic
// create as ops/train.sh's marker) from selection to exit, so `dispatch.mjs cap --kind train`
// counts the batch as a running train. Never `SUITE_LOCK=0`: the suite lock is taken ONCE for the
// whole test phase (sourced from this CLI's own checkout) and released between runs.
//
// Exit codes:
//   0 all selected tickets landed (or nothing ready)
//   1 some ticket failed / conflicted / busy, or a merge failed (others may have landed)
//   2 usage (bad flags, unknown ticket, named ticket not ready)
//   3 refused (linked worktree, wrong branch, live train marker)
//   5 main moved, dirty overlap, or shipped refused
//   6 push failed
//   130 SIGINT   143 SIGTERM
//
// Steps (first refusal stops): (1) select ready tickets + signed shas; (2) refuse on a linked
// worktree, a wrong branch, or a live train marker (batch marker written first, then checked);
// (3) merge each sha into the scratch tree (a conflict drops the ticket, anything else stops the
// batch); (4) one locked test run; (5) green: verify each ticket, ff-land, ship each ticket;
// red: serial fallback per ticket. Every test step has its own timeout (TRAIN_BATCH_TIMEOUT_S,
// default 3600, for the gates and atlas; train.sh's own timeouts for the per-ticket runs); the
// lock-holding bash child itself waits as long as the queue needs and dies with its process group
// on a signal.
//
// Usage:
//   --repo <path>    git repo to land on (default: cwd). Must be the MAIN checkout, on the base branch.
//   --ticket <id>    limit to these tickets (repeatable); still oldest-first; unknown or non-ready exits 2.
//   --dry-run        steps 1-2 only: print the plan (tickets, shas, order), create nothing.
//   --no-push        land but do not push.
//   --json           print one summary object to stdout (human lines go to stderr instead).
//   --retry-failed   retry tickets recorded in failed.json (default: skip them).
//   --help / -h      print usage, exit 0

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { capStatus } from "./dispatch.mjs";

const PROG = "train-batch";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOARD_CLI = path.join(HERE, "board.mjs");
const SETTINGS_CLI = path.join(HERE, "settings.mjs");
// The suite-lock library in THIS checkout (not the installed one, not the repo's — the batch may
// run against fixture repos whose own library must not be trusted).
const SUITE_LIB = path.join(HERE, "..", "ops", "workstation", "suite-lock.sh");
const GIT_TIMEOUT_MS = 60000;
const KILL_GRACE_MS = 10000;

function die(code, message) {
  console.error(`${PROG}: ${message}`);
  process.exit(code);
}

function usage() {
  const lines = [
    `Usage: node ${PROG}.mjs [--repo <main checkout>] [--ticket <id>]... [--dry-run] [--no-push] [--json] [--retry-failed]`,
    "",
    "  --repo <path>    git repo to land on (default: cwd). Must be the MAIN checkout, on the base branch.",
    "  --ticket <id>    limit to these tickets (repeatable); still oldest-first; unknown or non-ready exits 2.",
    "  --dry-run        steps 1-2 only: print the plan (tickets, shas, order), create nothing.",
    "  --no-push        land but do not push.",
    "  --json           print one summary object to stdout (human lines go to stderr instead).",
    "  --retry-failed   retry tickets recorded in failed.json (default: skip them).",
    "  --help / -h      print this usage, exit 0",
  ];
  return lines.join("\n") + "\n";
}

// Copied from merged-gate.mjs (do NOT import it: importing registers its signal handlers, which
// would exit before this CLI's own cleanup runs). Strips a leading `<remote>/` (origin/main ->
// main); bare `main` passes through.
export function baseBranch(adapter, override) {
  if (override) return String(override);
  if (adapter && adapter.base) return String(adapter.base).replace(/^[^\/]+\//, "");
  return "main";
}

// Copied from dispatch.mjs procStarttime: field 22 of /proc/<pid>/stat (the starttime), or null
// when /proc is absent or unreadable. Mirrors the marker liveness rule both CLIs share.
function procStarttime(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const parts = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
    if (!/^[A-Za-z]$/.test(parts[0] ?? "")) return null;
    const v = Number(parts[19]);
    return Number.isInteger(v) ? v : null;
  } catch {
    return null;
  }
}

function runGit(repo, args, opts = {}) {
  return spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    ...opts,
  });
}

function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// The account's real home, read from the passwd database. os.homedir() follows $HOME and would
// resolve to a redirected (temporary) home; os.userInfo().homedir does not. Falls back to the
// inherited HOME when the passwd lookup is unavailable.
function realHome() {
  try {
    const h = os.userInfo().homedir;
    if (h) return h;
  } catch {
    // fall through to the inherited HOME
  }
  return process.env.HOME || "/";
}

function timeoutS() {
  const v = Number(process.env.TRAIN_BATCH_TIMEOUT_S || 3600);
  if (!Number.isFinite(v) || v <= 0) throw new Error("invalid TRAIN_BATCH_TIMEOUT_S");
  return Math.floor(v);
}

function validateGates(gates) {
  if (!Array.isArray(gates)) throw new Error("adapter.json gates must be an array of argv arrays");
  for (const entry of gates) {
    if (!Array.isArray(entry) || entry.length === 0 || !entry.every((a) => typeof a === "string")) {
      throw new Error("adapter.json gates must be an array of argv arrays");
    }
  }
  return gates;
}

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

// Board tickets, like dispatch.mjs boardTickets: every schema-1 ticket with a string id.
function readBoardTickets(root) {
  let names = [];
  try {
    names = fs.readdirSync(path.join(root, ".opencode", "board", "tickets")).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names.sort()) {
    const t = readJson(path.join(root, ".opencode", "board", "tickets", n));
    if (t && t.schema === 1 && typeof t.id === "string") out.push(t);
  }
  return out;
}

// The ticket's signed-off sha: the last signoff with no invalidated_by. Null when none.
export function signedSha(t) {
  const live = (t.signoffs ?? []).filter((s) => s && !s.invalidated_by);
  const last = live[live.length - 1];
  return last && typeof last.reviewed_sha === "string" && last.reviewed_sha ? last.reviewed_sha : null;
}

function createdMs(t) {
  const ms = Date.parse(t.created ?? "");
  return Number.isFinite(ms) ? ms : null;
}

export function reportsRoot() {
  return process.env.FROOD_REPORTS_ROOT || path.join(os.homedir(), ".opencode", "reports", "frood-public");
}

export function failedPath() {
  return path.join(reportsRoot(), "train-batch", "failed.json");
}

function readFailed() {
  const v = readJson(failedPath());
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

function writeFailed(map) {
  const p = failedPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2) + "\n");
  fs.renameSync(tmp, p);
}

// Select the tickets to batch: every `ready` ticket by default (oldest `created` first), or
// the named --ticket ids (still oldest-first). Returns {selected, skipped}: selected entries are
// {id, title, sha}; skipped entries are pre-formatted `SKIP <id> <reason>` lines. Unknown ids and
// named-but-not-ready tickets throw (exit 2).
function selectTickets(root, ticketIds, retryFailed) {
  const all = readBoardTickets(root);
  const byId = new Map(all.map((t) => [t.id, t]));
  let pool;
  if (ticketIds.length > 0) {
    pool = [];
    for (const id of ticketIds) {
      const t = byId.get(id);
      if (!t) throw new Error(`unknown ticket ${id}`);
      if (t.stage !== "ready") throw new Error(`ticket ${id} is ${t.stage}, not ready`);
      if (!pool.includes(t)) pool.push(t);
    }
  } else {
    pool = all.filter((t) => t.stage === "ready");
  }
  pool.sort((a, b) => {
    const ca = createdMs(a), cb = createdMs(b);
    if (ca !== cb) return (ca ?? Number.MAX_SAFE_INTEGER) - (cb ?? Number.MAX_SAFE_INTEGER);
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const failed = retryFailed ? {} : readFailed();
  const selected = [];
  const skipped = [];
  for (const t of pool) {
    const sha = signedSha(t);
    if (!sha) {
      skipped.push(`SKIP ${t.id} no signed-off sha`);
      continue;
    }
    if (failed[t.id] === sha) {
      skipped.push(`SKIP ${t.id} failed at ${sha}`);
      continue;
    }
    selected.push({ id: t.id, title: typeof t.title === "string" ? t.title : t.id, sha });
  }
  return { selected, skipped };
}

// Mutable run state, cleaned up on every exit path (normal, refusal, failure, signal).
const state = {
  mainRepo: null,
  markerPath: null,
  scratchDir: null,
  testChild: null,
  exiting: false,
};

function cleanup() {
  if (state.testChild) {
    try { process.kill(-state.testChild.pid, "SIGKILL"); } catch {}
    state.testChild = null;
  }
  if (state.scratchDir) {
    const venv = path.join(state.scratchDir, ".venv");
    try {
      if (fs.existsSync(venv) && fs.lstatSync(venv).isSymbolicLink()) fs.unlinkSync(venv);
    } catch {}
    if (state.mainRepo) {
      try {
        runGit(state.mainRepo, ["worktree", "remove", "--force", state.scratchDir]);
      } catch {}
      try {
        runGit(state.mainRepo, ["worktree", "prune"]);
      } catch {}
    }
    state.scratchDir = null;
  }
  if (state.markerPath) {
    // Remove only our own marker: the file must still carry our pid, so we never delete
    // another run's marker that happened to reuse this path.
    try {
      const m = JSON.parse(fs.readFileSync(state.markerPath, "utf8"));
      if (m && m.pid === process.pid) fs.unlinkSync(state.markerPath);
    } catch {}
    state.markerPath = null;
  }
}

function handleSignal(exitCode) {
  return () => {
    if (state.exiting) return;
    state.exiting = true;
    // Nudge the whole bash group; the phase script's own traps kill the running step's OWN
    // group first (a GNU `timeout` gate suite leads a new group), release the lock, and exit.
    const child = state.testChild;
    state.testChild = null;
    if (child) {
      try { process.kill(-child.pid, "SIGTERM"); } catch {}
    }
    // Remove the scratch tree only after the bash child has actually exited — its traps
    // need the tree alive while they kill the step group. Never poll kill(-pid, 0): a
    // zombie keeps answering it, so every signal exit would wait the full grace.
    waitForChildExit(child, KILL_GRACE_MS).then((exited) => {
      if (!exited && child) {
        try { process.kill(-child.pid, "SIGKILL"); } catch {}
        return waitForChildExit(child, 2000);
      }
    }).then(() => {
      cleanup();
      process.exit(exitCode);
    }).catch(() => {
      try { cleanup(); } catch {}
      process.exit(exitCode);
    });
  };
}

// Resolves true once node has reaped the child (already exited, or within ms). A zombie
// counts as exited as soon as its 'exit' event fires, so this never spins the grace out.
function waitForChildExit(child, ms) {
  if (!child) return Promise.resolve(true);
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, ms);
    const onExit = () => {
      clearTimeout(t);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

// Hold the batch marker `.opencode/board/trains/batch-<pid>.json` (same format and atomic
// create as ops/train.sh's marker: temp file + hard link, never an overwriting move).
function acquireBatchMarker(root, tickets) {
  const dir = path.join(root, ".opencode", "board", "trains");
  fs.mkdirSync(dir, { recursive: true });
  const markerPath = path.join(dir, `batch-${process.pid}.json`);
  const starttime = procStarttime(process.pid);
  const started = new Date().toISOString();
  let host = "unknown";
  try { host = os.hostname(); } catch {}
  const body = JSON.stringify({
    ticket: `batch-${process.pid}`,
    tickets: tickets.map((t) => t.id),
    pid: process.pid,
    starttime,
    started,
    host,
  }) + "\n";
  const tmp = path.join(dir, `.batch-${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  fs.writeFileSync(tmp, body);
  try {
    try {
      fs.linkSync(tmp, markerPath);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      // A stale marker from a dead run whose pid was recycled: take it only when it is not
      // ours and not live (same liveness rule dispatch.mjs uses), then retry once.
      let stale = false;
      try {
        const m = JSON.parse(fs.readFileSync(markerPath, "utf8"));
        stale = !m || m.pid !== process.pid;
      } catch {
        stale = true;
      }
      if (!stale) throw e;
      try { fs.unlinkSync(markerPath); } catch {}
      fs.linkSync(tmp, markerPath);
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
  state.markerPath = markerPath;
  return markerPath;
}

// Create the scratch tree: `git worktree add --detach <state> <baseHead>`, symlinking the main
// checkout's .venv in (venv-first rule, like merged-gate). Always removed via cleanup().
function makeScratch(mainRepo, baseHead) {
  const orchHome = process.env.ORCH_HOME || os.homedir();
  const tbDir = path.join(orchHome, ".config", "orchestrator", "train-batch");
  fs.mkdirSync(tbDir, { recursive: true });
  const scratchDir = path.join(tbDir, `wt-${baseHead.slice(0, 12)}-${process.pid}`);
  const wt = runGit(mainRepo, ["worktree", "add", "--detach", scratchDir, baseHead]);
  if (wt.status !== 0) {
    throw new Error(`failed to create scratch worktree: ${(wt.stderr || wt.stdout || "").trim()}`);
  }
  state.scratchDir = scratchDir;
  const repoVenv = path.join(mainRepo, ".venv");
  try {
    if (fs.existsSync(repoVenv)) fs.symlinkSync(repoVenv, path.join(scratchDir, ".venv"), "dir");
  } catch {}
  return scratchDir;
}

// Merge one ticket sha into the scratch tree. Returns {ok: true} on success,
// {ok: false, conflict: true, files} on a real merge conflict, and throws on anything else
// (a hook block, no git identity): git's stderr is preserved verbatim. Never --no-verify.
function mergeTicket(scratchDir, ticket) {
  const msg = `Merge ${ticket.id}: ${ticket.title}`;
  const r = runGit(scratchDir, ["merge", "--no-ff", "--no-edit", "-m", msg, ticket.sha]);
  if (r.status === 0) return { ok: true };
  const unmerged = runGit(scratchDir, ["diff", "--name-only", "--diff-filter=U"]);
  const files = (unmerged.stdout || "").split("\n").map((s) => s.trim()).filter(Boolean);
  if (files.length > 0) {
    runGit(scratchDir, ["merge", "--abort"]);
    return { ok: false, conflict: true, files };
  }
  const err = (r.stderr || r.stdout || "").trim();
  throw new Error(`merge ${ticket.id} failed: ${err}`);
}

// Build the one locked test-phase script: take the box-wide suite lock ONCE (from this CLI's
// own checkout), then with FROOD_SUITE_LOCK_HELD=1 exported run the adapter gates in order,
// tests/test_atlas.py when present, and each ticket's ops/train.sh in order. Each gate/atlas
// step has its own timeout (TBS); the per-ticket train.sh runs keep their own timeouts. Step
// output goes to per-step logs; only @@STEP_BEGIN/@@STEP_END markers go to stdout.
function buildPhaseScript({ scratchDir, gates, runAtlas, ticketIds, logDir, label }) {
  const tbs = timeoutS();
  const lines = [
    "set -u",
    `LIB=${shq(SUITE_LIB)}`,
    `SCRATCH=${shq(scratchDir)}`,
    `LOGDIR=${shq(logDir)}`,
    `TBS=${tbs}`,
    `mkdir -p "$LOGDIR"`,
    // Take the box-wide suite lock ONCE for the whole phase, mirroring ops/train.sh and the
    // Makefile test target: an inherited FROOD_SUITE_LOCK_HELD=1 means the caller holds the
    // lock, so skip acquire AND release entirely (releasing would drop the caller's lock).
    // A failed acquire -- or no lock library at all -- fails the phase with a `suite-lock`
    // step instead of running the suite unlocked: never run unlocked.
    `tb_acquired=0`,
    `if [ "\${FROOD_SUITE_LOCK_HELD:-0}" = "1" ]; then echo ${shq(`${PROG}: caller holds the suite lock (FROOD_SUITE_LOCK_HELD=1) — skipping acquire and release`)} >&2;`,
    `else`,
    `  if [ -f "$LIB" ]; then . "$LIB"; else echo ${shq(`${PROG}: WARN: suite-lock.sh not found`)} >&2; fi`,
    `  if command -v suite_lock_acquire >/dev/null 2>&1; then`,
    `    if suite_lock_acquire ${shq(`${PROG} ${label} (${scratchDir})`)}; then`,
    `      tb_acquired=1`,
    `      export FROOD_SUITE_LOCK_HELD=1`,
    `    else`,
    `      rc=$?`,
    `      echo "@@STEP_BEGIN suite-lock"`,
    `      echo "@@STEP_END suite-lock $rc 0"`,
    `      exit 0`,
    `    fi`,
    `  else`,
    `    echo "@@STEP_BEGIN suite-lock"`,
    `    echo "@@STEP_END suite-lock 2 0"`,
    `    exit 0`,
    `  fi`,
    `fi`,
    "export FROOD_SUITE_LOCK_HELD=1",
    // GNU `timeout` leads a new process group for the gate suite, so a group kill aimed at
    // this script's group misses it. The traps below kill the running step's OWN group first
    // (TERM, up to 2 s, then KILL), mirroring ops/train.sh kill_child_release_exit, and only
    // then release the lock. `tb_step_pid` is empty between steps.
    "tb_step_pid=\"\"",
    "kill_step() {",
    '  if [ -n "${tb_step_pid:-}" ] && kill -0 "$tb_step_pid" 2>/dev/null; then',
    '    kill -TERM -- "-$tb_step_pid" 2>/dev/null || kill -TERM "$tb_step_pid" 2>/dev/null || true',
    '    _i=0',
    '    while kill -0 "$tb_step_pid" 2>/dev/null && [ "$_i" -lt 2 ]; do sleep 1; _i=$((_i+1)); done',
    '    if kill -0 "$tb_step_pid" 2>/dev/null; then',
    '      kill -KILL -- "-$tb_step_pid" 2>/dev/null || kill -KILL "$tb_step_pid" 2>/dev/null || true',
    '    fi',
    '    wait "$tb_step_pid" 2>/dev/null || true',
    "  fi",
    '  tb_step_pid=""',
    "}",
    "kill_step_release_exit() {",
    '  _code="$1"; kill_step',
    '  if [ "${tb_acquired:-0}" = "1" ] && command -v suite_lock_release >/dev/null 2>&1; then suite_lock_release; fi',
    '  exit "$_code"',
    "}",
    "trap 'kill_step_release_exit 143' TERM",
    "trap 'kill_step_release_exit 130' INT",
    "trap 'kill_step_release_exit 129' HUP",
    "run_step() {",
    '  _label="$1"; _log="$2"; shift 2',
    '  _start=$(date +%s)',
    '  timeout -s TERM -k 60 "$TBS" "$@" >"$_log" 2>&1 &',
    "  tb_step_pid=$!",
    '  wait "$tb_step_pid"; _rc=$?',
    '  tb_step_pid=""',
    '  _end=$(date +%s)',
    '  echo "@@STEP_BEGIN $_label"',
    '  echo "@@STEP_END $_label $_rc $((_end - _start))"',
    "}",
    // Per-ticket train.sh runs keep train.sh's own timeouts (no TBS wrapper); the step is still
    // backgrounded so a group signal reaches it. train.sh has its own TERM/INT/HUP traps, so
    // the group kill above plus its own teardown both apply.
    "run_step_notimeout() {",
    '  _label="$1"; _log="$2"; shift 2',
    '  _start=$(date +%s)',
    '  "$@" >"$_log" 2>&1 &',
    "  tb_step_pid=$!",
    '  wait "$tb_step_pid"; _rc=$?',
    '  tb_step_pid=""',
    '  _end=$(date +%s)',
    '  echo "@@STEP_BEGIN $_label"',
    '  echo "@@STEP_END $_label $_rc $((_end - _start))"',
    "}",
    // The atlas pytest step runs with the ACCOUNT's real home. python resolves the user
    // site-packages (where pytest is installed) from $HOME, so a redirected HOME (a temp
    // dir) hides pytest and the step fails for a reason unrelated to the code under test.
    // os.userInfo().homedir reads the passwd database and survives the redirect; the
    // inherited HOME is only a fallback. Every other step keeps the inherited environment.
    `TB_REAL_HOME=${shq(realHome())}`,
    "run_step_realhome() {",
    '  _label="$1"; _log="$2"; shift 2',
    '  _start=$(date +%s)',
    '  HOME="$TB_REAL_HOME" timeout -s TERM -k 60 "$TBS" "$@" >"$_log" 2>&1 &',
    "  tb_step_pid=$!",
    '  wait "$tb_step_pid"; _rc=$?',
    '  tb_step_pid=""',
    '  _end=$(date +%s)',
    '  echo "@@STEP_BEGIN $_label"',
    '  echo "@@STEP_END $_label $_rc $((_end - _start))"',
    "}",
    `cd "$SCRATCH"`,
  ];
  let n = 0;
  const addStep = (kind, argvLabel, argv, timed = true, runner = null) => {
    n += 1;
    const log = path.join(logDir, `run-${n}-${kind}.log`);
    const fn = runner || (timed ? "run_step" : "run_step_notimeout");
    lines.push(`${fn} ${shq(argvLabel)} ${shq(log)} ${argv.map(shq).join(" ")}`);
  };
  for (const entry of gates) addStep("gate", entry.join(" "), entry);
  if (runAtlas) {
    const py = fs.existsSync(path.join(scratchDir, ".venv", "bin", "python"))
      ? path.join(scratchDir, ".venv", "bin", "python")
      : "python3";
    // The atlas step runs with the account's real HOME so a redirected HOME cannot hide the
    // user site-packages where pytest lives (the same rule ops/train.sh applies to its
    // pytest child). No other step changes environment.
    addStep("atlas", "pytest tests/test_atlas.py", [py, "-m", "pytest", "tests/test_atlas.py", "-q"], true, "run_step_realhome");
  }
  for (const id of ticketIds) {
    addStep("train", `train.sh ${id}`, ["bash", path.join(scratchDir, "ops", "train.sh"), id], false);
  }
  // Release the lock only when this run acquired it (never a caller-held one); the release
  // guards internally when the library was never loaded.
  lines.push('if [ "${tb_acquired:-0}" = "1" ] && command -v suite_lock_release >/dev/null 2>&1; then suite_lock_release; fi');
  return { script: lines.join("\n") + "\n", count: n };
}

// Run one locked test phase over the given scratch tree. Returns
// {records: [{label, exit, seconds, log}], failed: <first failed record or null>, logDir,
//  atlas: "ran" | "skipped"}.
async function runPhase({ scratchDir, gates, ticketIds, logDir, label }) {
  const runAtlas = fs.existsSync(path.join(scratchDir, "tests", "test_atlas.py"));
  const { script, count } = buildPhaseScript({ scratchDir, gates, runAtlas, ticketIds, logDir, label });
  const scriptPath = path.join(logDir, "phase.sh");
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(scriptPath, script);
  return await new Promise((resolve, reject) => {
    const child = spawn("bash", [scriptPath], {
      cwd: scratchDir,
      detached: true, // own process group: a signal kills the whole tree, never just bash
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    });
    state.testChild = child;
    let out = "";
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { process.stderr.write(d); });
    child.on("error", (err) => {
      state.testChild = null;
      reject(new Error(`test phase spawn error: ${err.code || err.message}`));
    });
    child.on("exit", (code, signal) => {
      state.testChild = null;
      // The @@STEP_END markers are the record; a dead bash child (signal) fails the phase.
      const records = [];
      for (const line of out.split("\n")) {
        const m = /^@@STEP_END (.+) (\d+) (\d+)$/.exec(line.trim());
        if (m) records.push({ label: m[1], exit: Number(m[2]), seconds: Number(m[3]) });
      }
      if (code !== 0 && records.length < count) {
        records.push({ label: "__phase__", exit: code === null ? 1 : code, seconds: 0, signal: signal || null });
      }
      // Attach each step's log file (run-<n>-*.log, in step order) so a FAILED line can name
      // the exact log even when the ticket's own train.sh never ran in that run.
      try {
        const byN = new Map();
        for (const e of fs.readdirSync(logDir)) {
          const m = /^run-(\d+)-.+\.log$/.exec(e);
          if (m) byN.set(Number(m[1]), path.join(logDir, e));
        }
        records.forEach((r, i) => { r.log = byN.get(i + 1) || null; });
      } catch {}
      const failed = records.find((r) => r.exit !== 0) || null;
      resolve({ records, failed, logDir, atlas: runAtlas ? "ran" : "skipped" });
    });
  });
}

// Board calls, per resolution H: `node <dir>/board.mjs <cmd> <id> --sha <sha> --repo <main>`.
function boardCall(mainRepo, cmd, id, sha) {
  const r = spawnSync(process.execPath, [BOARD_CLI, cmd, id, "--sha", sha, "--repo", mainRepo], {
    encoding: "utf8",
    timeout: 120000,
  });
  return r;
}

function autoPushEnabled() {
  const r = spawnSync(process.execPath, [SETTINGS_CLI, "get", "auto_push"], {
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env },
  });
  return (r.stdout || "").trim() !== "false";
}

// Land tickets that tested green: verify EVERY ticket before the ff-merge — a single refusal
// lands nothing (exit 5, main unchanged, re-run safe), because the ff-merge would otherwise land
// the refused ticket's merge commit and file changes along with the rest. Then re-read main HEAD
// (a move refuses with exit 5), refuse on a dirty overlap (exit 5), ff-merge, then ship each
// ticket. Returns {landed: [{id, sha}]} or throws {code, message, unverified?} for exit 5.
// `--sha` is always the ticket's signed reviewed_sha, never a merge commit. Re-running after a
// refusal is safe and idempotent: merging an already-merged sha is a no-op.
function landTickets(mainRepo, base, baseHead, scratchHead, tickets, say) {
  const now = runGit(mainRepo, ["rev-parse", "HEAD"]);
  if (now.status !== 0) throw { code: 5, message: "cannot resolve main HEAD" };
  if (now.stdout.trim() !== baseHead) throw { code: 5, message: "main moved" };
  const br = runGit(mainRepo, ["symbolic-ref", "--short", "HEAD"]);
  if (br.status !== 0 || br.stdout.trim() !== base) {
    throw { code: 5, message: `main is on ${br.status === 0 ? br.stdout.trim() : "(detached)"}, not ${base}` };
  }
  // Resolution E: ff-only refuses only when the incoming commits touch a locally modified
  // tracked path (or would overwrite an untracked one). Unrelated dirty files carry over.
  const range = runGit(mainRepo, ["diff", "--name-only", baseHead, scratchHead]);
  const incoming = new Set((range.stdout || "").split("\n").map((s) => s.trim()).filter(Boolean));
  const porcelain = runGit(mainRepo, ["status", "--porcelain"]);
  const dirty = [];
  for (const line of (porcelain.stdout || "").split("\n")) {
    if (!line.trim()) continue;
    let p = line.slice(3);
    const arrow = p.indexOf(" -> ");
    if (arrow >= 0) p = p.slice(arrow + 4);
    p = p.replace(/^"(.*)"$/, "$1").trim();
    if (p && incoming.has(p)) dirty.push(p);
  }
  if (dirty.length > 0) throw { code: 5, message: `dirty overlap: ${dirty.join(", ")}` };
  const unverified = [];
  for (const t of tickets) {
    const v = boardCall(mainRepo, "verify", t.id, t.sha);
    if (v.status !== 0) {
      unverified.push(t.id);
      say(`UNVERIFIED ${t.id}`);
    }
  }
  // Never ff-merge a history containing a refused ticket: land nothing, exit 5, re-run.
  if (unverified.length > 0) {
    throw { code: 5, message: `unverified at landing: ${unverified.join(", ")}`, unverified };
  }
  const ff = runGit(mainRepo, ["merge", "--ff-only", scratchHead]);
  if (ff.status !== 0) {
    throw { code: 5, message: `ff-merge refused: ${(ff.stderr || ff.stdout || "").trim()}` };
  }
  // TEST HOOK ONLY: simulate a concurrent dispatcher grabbing a ticket between the
  // ff-merge and the shipped loop (the board then refuses shipped for it, while the
  // earlier tickets in the loop already shipped).
  if (process.env.TRAIN_BATCH_TEST_BREAK_SHIPPED) {
    const p = path.join(mainRepo, ".opencode", "board", "tickets", `${process.env.TRAIN_BATCH_TEST_BREAK_SHIPPED}.json`);
    try {
      const tb = JSON.parse(fs.readFileSync(p, "utf8"));
      tb.stage = "working";
      tb.updated = new Date().toISOString();
      fs.writeFileSync(p, JSON.stringify(tb));
    } catch {}
  }
  const refused = [];
  const shippedIds = [];
  for (const t of tickets) {
    const s = boardCall(mainRepo, "shipped", t.id, t.sha);
    if (s.status !== 0) refused.push(t.id);
    else { shippedIds.push(t.id); say(`SHIPPED ${t.id}`); }
  }
  // The board is truth: tickets that already shipped stay shipped — report their ids with
  // the throw so the receipt/`--json` do not under-report them.
  if (refused.length > 0) {
    throw { code: 5, message: `shipped refused: ${refused.join(", ")}`, refused, shipped: shippedIds };
  }
  return { landed: tickets };
}

function parseArgs(argv) {
  const o = { repo: null, tickets: [], dryRun: false, noPush: false, json: false, retryFailed: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") { console.log(usage()); process.exit(0); }
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--no-push") o.noPush = true;
    else if (a === "--json") o.json = true;
    else if (a === "--retry-failed") o.retryFailed = true;
    else if (a === "--repo" || a === "--ticket") {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      if (a === "--repo") {
        if (o.repo !== null) throw new Error("--repo given twice");
        o.repo = v;
      } else o.tickets.push(v);
    } else throw new Error(`unknown flag ${a}`);
  }
  return o;
}

async function main() {
  let o;
  try {
    o = parseArgs(process.argv.slice(2));
  } catch (e) {
    die(2, e.message);
  }
  const say = (line) => {
    if (o.json) console.error(line);
    else console.log(line);
  };

  // Resolve the main checkout; refuse linked worktrees and wrong branches (exit 3).
  let repo = o.repo ? path.resolve(o.repo) : process.cwd();
  const top = runGit(repo, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) die(2, `${repo} is not a git repo`);
  repo = top.stdout.trim();
  state.mainRepo = repo;
  const gitDir = runGit(repo, ["rev-parse", "--path-format=absolute", "--git-dir"]);
  const commonDir = runGit(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (gitDir.status !== 0 || commonDir.status !== 0) die(2, `${repo} is not a git repo`);
  if (gitDir.stdout.trim() !== commonDir.stdout.trim()) {
    die(3, `${repo} is a linked worktree; pass the main checkout`);
  }
  const adapter = readJson(path.join(repo, ".opencode", "board", "adapter.json")) || {};
  const base = baseBranch(adapter);
  const cur = runGit(repo, ["symbolic-ref", "--short", "HEAD"]);
  if (cur.status !== 0) die(3, `${repo} is on (detached), not ${base}`);
  if (cur.stdout.trim() !== base) die(3, `${repo} is on ${cur.stdout.trim()}, not ${base}`);
  const baseHeadRes = runGit(repo, ["rev-parse", "HEAD"]);
  if (baseHeadRes.status !== 0) die(2, `cannot resolve HEAD in ${repo}`);
  const baseHead = baseHeadRes.stdout.trim();
  let gates = [];
  if (adapter.gates != null) {
    try {
      gates = validateGates(adapter.gates);
    } catch (e) {
      die(2, e.message);
    }
  }

  // 1. Select.
  let selected, skipped;
  try {
    ({ selected, skipped } = selectTickets(repo, o.tickets, o.retryFailed));
  } catch (e) {
    die(2, e.message);
  }
  for (const s of skipped) say(s);

  const summary = {
    status: null,
    base,
    base_sha: baseHead,
    tickets: { selected: selected.map((t) => ({ id: t.id, sha: t.sha })), landed: [], failed: [], conflict: [], busy: [], unverified: [], skipped: skipped.slice() },
    runs: [],
    receipt: null,
    push: null,
  };
  const finish = (code) => {
    // A signal handler owns the exit once it runs: it waits for the bash child, cleans up,
    // then exits with the signal code. Never race it with a second exit.
    if (state.exiting) return;
    writeReceipt(summary);
    if (o.json) console.log(JSON.stringify(summary));
    cleanup();
    process.exit(code);
  };

  if (selected.length === 0) {
    say("train-batch: nothing ready");
    summary.status = "nothing-ready";
    finish(0);
  }

  // Dry run: steps 1-2 only (selection above + the refusal checks below are cheap and
  // create nothing, so run them too: a dry run on a refusing repo reports the refusal).
  const refuseCheck = () => {
    const s = capStatus(repo, "train", [`batch-${process.pid}`]);
    if (!s.ok) die(3, `refused: live train running (${s.running}/${s.max})`);
  };

  if (o.dryRun) {
    for (const t of selected) say(`PLAN ${t.id} ${t.sha}`);
    try {
      refuseCheck();
    } catch (e) {
      die(2, e.message || String(e));
    }
    summary.status = "dry-run";
    if (o.json) console.log(JSON.stringify(summary));
    process.exit(0);
  }

  // 2-3. Prune dead scratch trees (a SIGKILLed run leaves a registered one), write the batch
  // marker FIRST, then refuse when another live train marker exists (exit 3, marker removed).
  runGit(repo, ["worktree", "prune"]);
  acquireBatchMarker(repo, selected);
  let cap;
  try {
    cap = capStatus(repo, "train", [`batch-${process.pid}`]);
  } catch (e) {
    cleanup();
    die(2, e.message || String(e));
  }
  if (!cap.ok) {
    say(`train-batch: refused: live train running (${cap.running}/${cap.max})`);
    summary.status = "refused";
    finish(3);
  }

  const receiptEvents = [];
  summary.events = receiptEvents;
  const noteRun = (tickets, records, exit, extra = {}) => {
    summary.runs.push({
      tickets: tickets.map((t) => t.id),
      steps: records.map((r) => ({ label: r.label, exit: r.exit, seconds: r.seconds })),
      exit,
      ...extra,
    });
  };
  let exitCode = 0;

  // The batch receipt dir is fixed before any finish() so every exit path — including an
  // all-dropped pre-merge verify — writes the one receipt step 8 requires.
  const batchLogDir = path.join(reportsRoot(), "train-batch", `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`);
  summary.receipt = path.join(batchLogDir, "receipt.md");

  // Verify every selected ticket BEFORE merging: a refusal drops it here, so the tested
  // tree is exactly the landable tree. (Selection and this check read the same board, so a
  // refusal here means the signoff vanished between the two reads; the landing-time verify
  // in landTickets covers invalidations during the test phase.)
  selected = selected.filter((t) => {
    const v = boardCall(repo, "verify", t.id, t.sha);
    if (v.status !== 0) {
      say(`UNVERIFIED ${t.id}`);
      summary.tickets.unverified.push(t.id);
      receiptEvents.push(`dropped UNVERIFIED ${t.id} (pre-merge)`);
      exitCode = 1;
      return false;
    }
    return true;
  });
  if (selected.length === 0) {
    say("train-batch: nothing verified to land");
    summary.status = "unverified";
    finish(1);
  }

  // Scratch tree at the batch base; merge each ticket oldest-first. A conflict drops the
  // ticket (it stays `ready`; its own session rebases) and the batch continues without it.
  // Anything else (a hook block, no git identity) stops the batch with exit 1 and git's
  // stderr verbatim. Never --no-verify: the hooks always run.
  let scratchDir;
  try {
    scratchDir = makeScratch(repo, baseHead);
  } catch (e) {
    say(`train-batch: ${e.message}`);
    summary.status = "error";
    finish(1);
  }
  const merged = [];
  for (const t of selected) {
    let m;
    try {
      m = mergeTicket(scratchDir, t);
    } catch (e) {
      say(e.message);
      summary.status = "error";
      noteRun(selected, [], 1);
      finish(1);
    }
    if (!m.ok) {
      say(`CONFLICT ${t.id} ${m.files.join(", ")}`);
      summary.tickets.conflict.push(t.id);
      receiptEvents.push(`dropped CONFLICT ${t.id}: ${m.files.join(", ")}`);
      exitCode = 1;
    } else {
      merged.push(t);
    }
  }

  if (merged.length === 0) {
    // Every ticket conflicted: nothing to test, nothing to land.
    summary.status = "conflict";
    exitCode = 1;
  } else {
    // 5. One locked test run over the merged tree.
    const label = merged.map((t) => t.id).join(",");
    let phase;
    try {
      phase = await runPhase({ scratchDir, gates, ticketIds: merged.map((t) => t.id), logDir: path.join(batchLogDir, "run-1"), label });
    } catch (e) {
      say(`train-batch: ${e.message}`);
      summary.status = "error";
      noteRun(merged, [], 1);
      summary.receipt = null;
      finish(1);
    }
    // A signal during the phase resolves the run above; the handler owns the exit from here.
    if (state.exiting) return;
    noteRun(merged, phase.records, phase.failed ? 1 : 0, { atlas: phase.atlas });
    summary.atlas = phase.atlas;

    if (!phase.failed) {
      // TEST HOOK ONLY: simulate main moving during the run (pass bar 5).
      if (process.env.TRAIN_BATCH_TEST_MOVE_MAIN === "1") {
        runGit(repo, ["commit", "--allow-empty", "-q", "-m", "test: main moved during batch"]);
      }
      // Green: land everything, then one push.
      const scratchHead = runGit(scratchDir, ["rev-parse", "HEAD"]).stdout.trim();
      try {
        const { landed } = landTickets(repo, base, baseHead, scratchHead, merged, say);
        for (const t of landed) {
          say(`LANDED ${t.id}`);
          summary.tickets.landed.push(t.id);
        }
        const drops = summary.tickets.conflict.length + summary.tickets.busy.length
          + summary.tickets.unverified.length;
        summary.status = drops > 0 ? "partial" : "landed";
        if (drops > 0) exitCode = 1;
      } catch (e) {
        say(`train-batch: ${e.message}`);
        if (e.shipped) for (const id of e.shipped) summary.tickets.landed.push(id);
        if (e.code === 5 && e.unverified) {
          for (const id of e.unverified) summary.tickets.unverified.push(id);
          summary.status = "unverified";
        } else {
          summary.status = e.code === 5 && /shipped refused/.test(e.message) ? "shipped-refused" : e.code === 5 ? "refused" : "error";
        }
        exitCode = e.code || 1;
        finish(exitCode);
      }
    } else if (phase.failed && phase.failed.label === "suite-lock") {
      // The box-wide lock could not be taken: no tests ran. Serial singles would fail the
      // same way, so skip them; nothing is recorded in failed.json (a lock failure is
      // transient — the next run retries automatically). Exit 1, never unlocked.
      say(`train-batch: suite lock unavailable`);
      summary.status = "failed";
      receiptEvents.push(`batch red at suite-lock; no tests run`);
      exitCode = 1;
    } else {
      // Red: serial fallback (resolution A). Each ticket runs alone from the then-current
      // main, oldest first; a green one lands before the next runs. train.sh exit 4 is BUSY
      // (dropped, not red). The worst case is today's serial cost plus 1 run.
      // The batch scratch tree served its run: serial singles start fresh from the
      // then-current main, so remove it now (state no longer tracks it).
      state.scratchDir = null;
      try { runGit(repo, ["worktree", "remove", "--force", scratchDir]); } catch {}
      try { runGit(repo, ["worktree", "prune"]); } catch {}
      summary.status = "bisect";
      receiptEvents.push(`batch red at ${phase.failed.label}; serial fallback over ${merged.map((t) => t.id).join(", ")}`);
      const failedMap = readFailed();
      for (const t of merged) {
        let singleBase;
        try {
          singleBase = runGit(repo, ["rev-parse", "HEAD"]).stdout.trim();
          const singleScratch = makeScratch(repo, singleBase);
          let sm;
          try {
            sm = mergeTicket(singleScratch, t);
          } catch (e) {
            say(e.message);
            exitCode = 1;
            state.scratchDir = null;
            try { runGit(repo, ["worktree", "remove", "--force", singleScratch]); } catch {}
            break;
          }
          if (!sm.ok) {
            say(`CONFLICT ${t.id} ${sm.files.join(", ")}`);
            summary.tickets.conflict.push(t.id);
            exitCode = 1;
            state.scratchDir = null;
            try { runGit(repo, ["worktree", "remove", "--force", singleScratch]); } catch {}
            continue;
          }
          const singleLogDir = path.join(batchLogDir, `serial-${t.id}`);
          const single = await runPhase({ scratchDir: singleScratch, gates, ticketIds: [t.id], logDir: singleLogDir, label: t.id });
          // A signal during the phase resolves the run above; the handler owns the exit.
          // The serial scratch is removed by the handler's cleanup, not here.
          if (state.exiting) return;
          noteRun([t], single.records, single.failed ? 1 : 0, { atlas: single.atlas });
          // The serial scratch served its run: remove it before landing (landTickets reads
          // and merges by sha, so the tree is no longer needed).
          const singleHead = runGit(singleScratch, ["rev-parse", "HEAD"]).stdout.trim();
          state.scratchDir = null;
          try { runGit(repo, ["worktree", "remove", "--force", singleScratch]); } catch {}
          try { runGit(repo, ["worktree", "prune"]); } catch {}
          if (!single.failed) {
            try {
              const { landed } = landTickets(repo, base, singleBase, singleHead, [t], say);
              for (const lt of landed) {
                say(`LANDED ${lt.id}`);
                summary.tickets.landed.push(lt.id);
              }
            } catch (e) {
              say(`train-batch: ${e.message}`);
              // Carry the landing failure's code: a shipped refusal, dirty overlap or main
              // move exits 5, as on the green path (header, Mandate step 9, EGM C). An
              // unverified single only skips that ticket, so the run stays exit 1. The
              // board is truth for already-shipped tickets: record them before anything
              // else so the receipt/`--json` do not under-report them.
              if (e.shipped) for (const id of e.shipped) summary.tickets.landed.push(id);
              exitCode = e.code || 1;
              if (e.code === 5 && e.unverified) {
                for (const id of e.unverified) summary.tickets.unverified.push(id);
                receiptEvents.push(`serial ${t.id}: unverified at landing, skipped`);
                exitCode = 1;
                continue;
              }
              if (e.code === 5 && /shipped refused/.test(e.message)) {
                summary.status = "shipped-refused";
                break;
              }
              if (e.code === 5 && /main moved/.test(e.message)) {
                receiptEvents.push(`serial ${t.id}: main moved, skipped`);
                continue;
              }
              if (e.code === 5) {
                // Dirty overlap or a refused ff-merge stops the fallback: nothing more can
                // land on this main without a fresh batch.
                receiptEvents.push(`serial ${t.id}: ${e.message}, stopped`);
                if (summary.status === "bisect") summary.status = "refused";
              }
              break;
            }
          } else {
            const gate = single.failed.label;
            // The receipt is the ticket's own train.sh receipt when its train.sh ran; for an
            // adapter gate or atlas failure the ticket's train.sh never ran in that run, so
            // name the failing step's log under the run dir (falling back to the batch receipt).
            const ticketReceipt = path.join(reportsRoot(), t.id, "receipt.md");
            const receipt = /^train\.sh /.test(gate)
              ? ticketReceipt
              : (single.failed.log || summary.receipt);
            if (/^train\.sh /.test(gate) && single.failed.exit === 4) {
              say(`BUSY ${t.id}`);
              summary.tickets.busy.push(t.id);
              receiptEvents.push(`dropped BUSY ${t.id}`);
              exitCode = 1;
            } else if (gate === "suite-lock") {
              // The box-wide lock could not be taken: no tests ran for this ticket. Nothing
              // is recorded in failed.json (transient — the next run retries automatically),
              // and further singles would fail identically, so stop the fallback here.
              say(`FAILED ${t.id} ${gate} ${receipt}`);
              summary.tickets.failed.push({ id: t.id, gate, receipt });
              receiptEvents.push(`FAILED ${t.id} at ${gate}`);
              exitCode = 1;
              break;
            } else {
              say(`FAILED ${t.id} ${gate} ${receipt}`);
              summary.tickets.failed.push({ id: t.id, gate, receipt });
              failedMap[t.id] = t.sha;
              receiptEvents.push(`FAILED ${t.id} at ${gate}`);
            }
            exitCode = 1;
          }
        } catch (e) {
          say(`train-batch: ${e.message || e}`);
          exitCode = 1;
          break;
        }
      }
      if (Object.keys(failedMap).length > 0) writeFailed({ ...readFailed(), ...failedMap });
      if (summary.status === "bisect") {
        summary.status = summary.tickets.landed.length > 0 && summary.tickets.failed.length === 0
          && summary.tickets.busy.length === 0 && summary.tickets.conflict.length === 0
          && summary.tickets.unverified.length === 0
          ? "landed"
          : summary.tickets.landed.length > 0 ? "partial" : "failed";
      }
    }
  }

  // One push at the end (green or serial), unless --no-push or auto_push is false.
  if (summary.tickets.landed.length > 0 && !o.noPush && autoPushEnabled()) {
    const push = runGit(repo, ["push", "origin", base]);
    if (push.status !== 0) {
      const err = (push.stderr || push.stdout || "").trim();
      console.error(err);
      say(`PUSH FAILED ${base}`);
      summary.push = `failed: ${base}`;
      summary.status = "push-failed";
      finish(6);
    }
    say(`train-batch: pushed origin/${base}`);
    summary.push = `pushed origin/${base}`;
  } else if (summary.tickets.landed.length > 0) {
    summary.push = o.noPush ? "skipped (--no-push)" : "skipped (auto_push false)";
    say(`train-batch: not pushing (${summary.push.replace("skipped ", "")})`);
  }

  if (summary.status === "bisect") {
    // A serial fallback that landed nothing and failed nothing loudly (every ticket dropped
    // as conflict/busy) still did not ship the batch.
    summary.status = summary.tickets.landed.length > 0 ? "partial" : "failed";
  }
  if (exitCode === 0 && !summary.status) summary.status = "landed";
  say(`train-batch: landed ${summary.tickets.landed.length}/${selected.length}`);
  finish(exitCode);
}

function writeReceipt(summary) {
  if (!summary.receipt) return;
  const lines = [
    `# train-batch receipt`,
    ``,
    `status: ${summary.status}`,
    `base: ${summary.base}`,
    `base_sha: ${summary.base_sha}`,
    `started: ${new Date().toISOString()}`,
    ``,
    `## tickets in`,
    ...summary.tickets.selected.map((t) => `- ${t.id} ${t.sha}`),
    ``,
    `## outcome`,
    `landed: ${summary.tickets.landed.join(", ") || "(none)"}`,
    ...summary.tickets.failed.map((f) => `FAILED ${f.id} at ${f.gate}`),
    ...summary.tickets.conflict.map((id) => `CONFLICT ${id}`),
    ...summary.tickets.busy.map((id) => `BUSY ${id}`),
    ...summary.tickets.unverified.map((id) => `UNVERIFIED ${id}`),
    ...summary.tickets.skipped.map((s) => s),
    ``,
    `## events`,
    ...(summary.events && summary.events.length > 0 ? summary.events.map((e) => `- ${e}`) : ["(none)"]),
    ``,
    `## runs`,
  ];
  summary.runs.forEach((r, i) => {
    lines.push(`run ${i + 1}: tickets ${r.tickets.join(", ") || "(none)"} exit ${r.exit}${r.atlas ? ` atlas: ${r.atlas}` : ""}`);
    for (const s of r.steps) lines.push(`  [${s.label}] exit=${s.exit} seconds=${s.seconds}`);
  });
  lines.push(``, `## push`, summary.push || "(none)", ``);
  try {
    fs.mkdirSync(path.dirname(summary.receipt), { recursive: true });
    fs.writeFileSync(summary.receipt, lines.join("\n"));
  } catch {}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.on("SIGINT", handleSignal(130));
  process.on("SIGTERM", handleSignal(143));
  process.on("SIGHUP", handleSignal(129));
  main().then(() => {}).catch((err) => {
    cleanup();
    console.error(`${PROG}: ${err && err.message ? err.message : String(err)}`);
    process.exitCode = 2;
  });
}
