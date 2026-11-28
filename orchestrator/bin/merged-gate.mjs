#!/usr/bin/env node
// merged-gate.mjs — run the adapter gates + atlas on a *committed* merge, before main is pushed.
//
//   node merged-gate.mjs [--repo <path>] [--base <branch>] [--json]
//
// Why a standalone CLI instead of calling it from desk.mjs doMerge:
//   desk.mjs doMerge runs in the daemon's synchronous loop and never pushes; the gate can
//   wait minutes on the box-wide suite lock, so it must not block the merge. The push rule
//   (orchestrator/commands/frood-orchestrator.md) runs this CLI first, after ff-merge.
//   It is deliberately NOT in train.sh either: train runs on the ticket branch, before merge.
//
// Exit codes:
//   0 PASS   1 FAIL   2 usage/refusal   130 SIGINT   143 SIGTERM
//
// Steps (first failure stops): (1) atlas pytest tests/test_atlas.py when present at HEAD,
// (2) each adapter gates entry, in order. Runs in a scratch detached worktree at HEAD, never
// the main checkout (which carries uncommitted plan files). Read-only toward the repo.
//
// Usage:
//   --repo <path>   git repo to gate (default: cwd). Must be the MAIN checkout.
//   --base <branch> base branch to require (default: from adapter.json `base`, else main)
//   --json          emit one JSON object instead of the text verdict
//   --help / -h     print usage, exit 0

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROG_NAME = "merged-gate";
const DEFAULT_TIMEOUT_S = 3600;
const GIT_TIMEOUT_MS = 60000;
const KILL_GRACE_MS = 10000;
const LOG_TAIL_LINES = 40;

function die(code, message) {
  console.error(`${PROG_NAME}: ${message}`);
  process.exit(code);
}

function usage() {
  return `Usage: node ${PROG_NAME}.mjs [--repo <path>] [--base <branch>] [--json]\n\n  --repo <path>   git repo to gate (default: cwd). Must be the MAIN checkout.\n  --base <branch> base branch to require (default: from adapter.json \`base\`, else main)\n  --json          emit one JSON object instead of the text verdict\n  --help / -h     print this usage, exit 0\n`;
}

// Resolve the base branch from an adapter config, an override, or the default.
// Strips a leading `<remote>/` (origin/main -> main); bare `main` passes through.
export function baseBranch(adapter, override) {
  if (override) return String(override);
  if (adapter && adapter.base) return String(adapter.base).replace(/^[^\/]+\//, "");
  return "main";
}

// Validate a gates value: an array of non-empty string arrays (absent/[] -> none).
export function validateGates(gates) {
  if (!Array.isArray(gates)) {
    throw new Error("adapter.json gates must be an array of argv arrays");
  }
  for (const entry of gates) {
    if (!Array.isArray(entry) || entry.length === 0 || !entry.every((a) => typeof a === "string")) {
      throw new Error("adapter.json gates must be an array of argv arrays");
    }
  }
  return gates;
}

function runGit(repo, args, { input } = {}) {
  return spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    input,
  });
}

function tailLines(output, n = LOG_TAIL_LINES) {
  const lines = output.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-n).join("\n");
}

let currentChild = null;
let scratchDir = null;
let repoForCleanup = null;

function cleanup() {
  let warned = false;
  const w = (m) => { if (!warned) { console.error(`${PROG_NAME}: warning: cleanup: ${m}`); warned = true; } };
  if (scratchDir) {
    const venv = path.join(scratchDir, ".venv");
    try {
      if (fs.existsSync(venv) && fs.lstatSync(venv).isSymbolicLink()) fs.unlinkSync(venv);
    } catch (e) { w(`.venv unlink: ${e.message}`); }
    if (repoForCleanup) {
      try {
        spawnSync("git", ["-C", repoForCleanup, "worktree", "remove", "--force", scratchDir], {
          encoding: "utf8", timeout: GIT_TIMEOUT_MS,
        });
      } catch (e) { w(`worktree remove: ${e.message}`); }
      try {
        spawnSync("git", ["-C", repoForCleanup, "worktree", "prune"], {
          encoding: "utf8", timeout: GIT_TIMEOUT_MS,
        });
      } catch (e) { w(`worktree prune: ${e.message}`); }
    }
  }
}

let exiting = false;
function handleSignal(exitCode) {
  return async () => {
    if (exiting) return;
    exiting = true;
    if (currentChild) {
      try { process.kill(-currentChild.pid, "SIGTERM"); } catch {}
      // wait up to KILL_GRACE_MS for the whole group to drain, then SIGKILL
      const empty = await waitForGroupEmpty(currentChild.pid, KILL_GRACE_MS);
      if (!empty) killGroup(currentChild.pid, "SIGKILL");
    }
    cleanup();
    process.exit(exitCode);
  };
}
process.on("SIGINT", handleSignal(130));
process.on("SIGTERM", handleSignal(143));

// Signal every member of child.pid's process group (direct child + grandchildren), quietly.
function killGroup(pid, signal) {
  try { process.kill(-pid, signal); } catch {}
}

// Wait up to graceMs for child.pid's whole process group to drain (ESRCH = empty).
// Polls every 100 ms so a grandchild's TERM trap (e.g. suite_lock_release) can finish
// before we escalate to SIGKILL. Returns true when the group is empty.
async function waitForGroupEmpty(pid, graceMs) {
  const deadline = Date.now() + graceMs;
  for (;;) {
    try { process.kill(-pid, 0); } catch (e) { if (e.code === "ESRCH") return true; }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// Run one gate step asynchronously in its own process group so a timeout can kill the
// whole group (spawnSync only signals the direct child, which does not forward TERM).
// On timeout: SIGTERM the group AND arm a hard SIGKILL at TERM + KILL_GRACE_MS no
// matter what — even when the leader ignores TERM and `done` below never resolves on
// its own. Then wait for the group to drain (a grandchild's TERM trap, e.g. the test
// recipe releasing the suite lock, gets up to KILL_GRACE_MS) before reporting. The
// leader exiting early does NOT cancel the grace. Never awaits the leader's exit alone.
// Returns { label, exit, seconds, timed_out, output, failed, reason } with seconds
// measured after the drain.
async function runStep(label, argv, cwd, timeoutS) {
  console.error(`${PROG_NAME}: running ${label} (timeout ${timeoutS}s)`);
  const started = Date.now();
  let stdout = "", stderr = "";
  let timedOut = false;
  let termTime = 0;
  let hardKill = null;
  const child = spawn(argv[0], argv.slice(1), {
    cwd, detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env },
  });
  currentChild = child;
  child.stdout.on("data", (d) => { stdout += d.toString(); });
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  const output = () => stdout + stderr;
  const done = new Promise((resolve) => {
    child.on("exit", (code, signal) => resolve({ kind: "exit", code, signal }));
    child.on("error", (err) => resolve({ kind: "error", code: err.code }));
  });
  const timer = setTimeout(() => {
    timedOut = true;
    termTime = Date.now();
    killGroup(child.pid, "SIGTERM");
    // Hard bound, armed at the moment of the TERM and independent of `done`:
    // SIGKILL the group at TERM + KILL_GRACE_MS even if the leader ignores TERM.
    // Cleared after the drain wait below.
    hardKill = setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
  }, timeoutS * 1000);
  const result = await done;
  clearTimeout(timer);
  currentChild = null;
  const record = { label, exit: null, seconds: 0, timed_out: false, output: output(), failed: false, reason: "" };
  if (result.kind === "error") {
    if (hardKill) clearTimeout(hardKill);
    record.seconds = Math.round((Date.now() - started) / 1000);
    record.failed = true;
    record.reason = `spawn error: ${result.code}`;
    return record;
  }
  if (timedOut) {
    // The leader exiting early does NOT cancel the grace: the grandchild's TERM
    // cleanup gets up to KILL_GRACE_MS since the TERM, and the armed hard timer
    // SIGKILLs at the deadline regardless of what already exited.
    const remaining = KILL_GRACE_MS - (Date.now() - termTime);
    const empty = await waitForGroupEmpty(child.pid, remaining > 0 ? remaining : 0);
    if (!empty) killGroup(child.pid, "SIGKILL");
    if (hardKill) clearTimeout(hardKill);
    // Brief drain so SIGKILLed stragglers are reaped before cleanup runs.
    await waitForGroupEmpty(child.pid, 2000);
    record.seconds = Math.round((Date.now() - started) / 1000);
    record.failed = true;
    record.timed_out = true;
    record.reason = `timed out after ${timeoutS}s`;
    return record;
  }
  // no-timeout path: reap any straggler left in the process group
  killGroup(child.pid, "SIGKILL");
  record.seconds = Math.round((Date.now() - started) / 1000);
  record.exit = result.code === null ? null : result.code;
  if (result.code === null) record.reason = `killed by SIG${result.signal}`;
  record.failed = record.exit !== 0;
  return record;
}
async function main() {
  const args = process.argv.slice(2);
  let repo = null, baseOverride = null, json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") { console.log(usage()); process.exit(0); }
    else if (a === "--json") json = true;
    else if (a === "--repo") repo = args[++i];
    else if (a === "--base") baseOverride = args[++i];
    else die(2, `unknown flag ${a}`);
  }
  if (repo === null) repo = process.cwd();

  const top = runGit(repo, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) die(2, `${repo} is not a git repo`);
  repo = top.stdout.trim();

  const gitDir = runGit(repo, ["rev-parse", "--path-format=absolute", "--git-dir"]);
  const commonDir = runGit(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (gitDir.status !== 0 || commonDir.status !== 0) die(2, `${repo} is not a git repo`);
  if (gitDir.stdout.trim() !== commonDir.stdout.trim()) {
    die(2, `${repo} is a linked worktree; pass the main checkout`);
  }

  let adapter = null;
  const adapterPath = path.join(repo, ".opencode", "board", "adapter.json");
  if (fs.existsSync(adapterPath)) {
    try { adapter = JSON.parse(fs.readFileSync(adapterPath, "utf8")); }
    catch { die(2, "adapter.json not valid JSON"); }
  }
  const base = baseBranch(adapter, baseOverride);

  const cur = runGit(repo, ["symbolic-ref", "--short", "HEAD"]);
  if (cur.status !== 0) {
    die(2, `${repo} is on (detached), not ${base}`);
  }
  const curBranch = cur.stdout.trim();
  if (curBranch !== base) die(2, `${repo} is on ${curBranch}, not ${base}`);

  const shaRes = runGit(repo, ["rev-parse", "HEAD"]);
  if (shaRes.status !== 0) die(2, `cannot resolve HEAD in ${repo}`);
  const sha = shaRes.stdout.trim();

  // Validate gates before any scratch worktree is created (refusals create nothing).
  const gates = (adapter && adapter.gates != null) ? validateGates(adapter.gates) : [];

  const orchRoot = process.env.ORCH_HOME || os.homedir();
  const mgDir = path.join(orchRoot, ".config", "orchestrator", "merged-gate");
  fs.mkdirSync(mgDir, { recursive: true });
  const sha12 = sha.slice(0, 12);
  const pid = process.pid;
  scratchDir = path.join(mgDir, `wt-${sha12}-${pid}`);
  repoForCleanup = repo;
  const wt = runGit(repo, ["worktree", "add", "--detach", scratchDir, sha]);
  if (wt.status !== 0) {
    cleanup();
    scratchDir = null;
    repoForCleanup = null;
    die(2, `failed to create scratch worktree: ${(wt.stderr || wt.stdout || "").trim()}`);
  }

  try {
    const repoVenv = path.join(repo, ".venv");
    if (fs.existsSync(repoVenv)) {
      try { fs.symlinkSync(repoVenv, path.join(scratchDir, ".venv"), "dir"); } catch {}
    }

    const steps = [];
    if (fs.existsSync(path.join(scratchDir, "tests", "test_atlas.py"))) {
      const py = fs.existsSync(path.join(scratchDir, ".venv", "bin", "python"))
        ? path.join(scratchDir, ".venv", "bin", "python") : "python3";
      steps.push({ label: "pytest tests/test_atlas.py", argv: [py, "-m", "pytest", "tests/test_atlas.py", "-q"] });
    }
    for (const entry of gates) steps.push({ label: entry.join(" "), argv: entry });

    const logPath = path.join(mgDir, `${sha12}-${pid}.log`);
    let logContent = "";
    const logAppend = (text) => { logContent += text; try { fs.appendFileSync(logPath, text); } catch {} };

    const summary = (status, failed, reason, stepRecords, tail) => ({
      sha, base, status, failed, reason,
      steps: stepRecords.map(({ label, exit, seconds, timed_out }) => ({ label, exit, seconds, timed_out })),
      log: logPath, tail,
    });

    if (steps.length === 0) {
      const msg = `PASS ${sha} (nothing to run)`;
      logAppend(`${msg}\n`);
      if (json) console.log(JSON.stringify(summary("pass", null, null, [], "")));
      else console.log(msg);
      return 0;
    }

    const timeoutS = Number(process.env.MERGED_GATE_TIMEOUT_S || DEFAULT_TIMEOUT_S);
    if (!Number.isFinite(timeoutS) || timeoutS <= 0) throw new Error(`invalid MERGED_GATE_TIMEOUT_S`);
    const stepRecords = [];
    let failedStep = null;
    for (const step of steps) {
      const record = await runStep(step.label, step.argv, scratchDir, timeoutS);
      stepRecords.push(record);
      logAppend(`[${step.label}] exit=${record.exit === null ? "-" : record.exit} seconds=${record.seconds} timed_out=${record.timed_out}\n`);
      logAppend(record.output);
      if (record.output && !record.output.endsWith("\n")) logAppend("\n");
      if (record.failed) { failedStep = record; break; }
    }

    if (!failedStep) {
      const labels = stepRecords.map((s) => s.label).join(", ");
      const msg = `PASS ${sha} (${stepRecords.length} steps: ${labels})`;
      logAppend(`${msg}\n`);
      if (json) console.log(JSON.stringify(summary("pass", null, null, stepRecords, "")));
      else console.log(msg);
      return 0;
    }

    const tail = tailLines(failedStep.output);
    const reason = failedStep.reason || `exit ${failedStep.exit}`;
    const firstLine = `FAIL ${sha} ${failedStep.label}: ${reason}`;
    // The step's output is already in the log (appended per step above); here add
    // only the summary line and the log path so a failing log is not ~2x size.
    logAppend(`${firstLine}\nlog: ${logPath}\n`);
    if (json) console.log(JSON.stringify(summary("fail", failedStep.label, reason, stepRecords, tail)));
    else {
      console.log(firstLine);
      if (tail) console.log(tail);
      console.log(`log: ${logPath}`);
    }
    return 1;
  } finally {
    cleanup();
    scratchDir = null;
    repoForCleanup = null;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    cleanup();
    scratchDir = null;
    repoForCleanup = null;
    console.error(`${PROG_NAME}: ${err && err.message ? err.message : String(err)}`);
    process.exitCode = 2;
  });
}
