#!/usr/bin/env node
// Start a queued board ticket in one deterministic command.
//
//   node bin/ticket-start.mjs <ticket-id> --stream <name> [--repo <path>]
//                              [--role worker|worker-strong] [--owner <session>]
//                              [--dry-run] [--json]
//
// In order, stopping at the first failure:
//   a. read the board ticket (queued + EGM approved/waived), stream must exist
//   b. dispatch plan + cap --kind build (held / unknown / cap -> exit 3 HELD)
//   c. git fetch origin <base branch>; git worktree add
//      <repo>/.claude/worktrees/<id> -b <branch_prefix><id> from origin/<base>
//   d. symlink <worktree>/.venv -> <repo>/.venv when it exists
//   e. board.mjs claim <id> --owner ... --harness opencode --worktree <worktree>
//   f. write dirname(mandate)/ticket.json (never overwrites different content)
//   g. launch oc-worker --detach; return once the `queued` event is on the stream
//   h. print STARTED <id> <branch> <base_sha> <run dir> (or --json object)
//
// Failure after (c) undoes only what this run created and exits 5 FAILED.
// --dry-run runs (a)-(b) and prints what (c)-(g) would do, changing nothing.
// ORCH_OCWORKER_BIN overrides the oc-worker path.
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readStream, streamsDir } from "./handoff.mjs";

const BIN = path.dirname(fileURLToPath(import.meta.url));
const DISPATCH = path.join(BIN, "dispatch.mjs");
const BOARD = path.join(BIN, "board.mjs");
const DEFAULT_OCWORKER = path.join(BIN, "oc-worker.mjs");
const FETCH_TIMEOUT_MS = 120_000;
const WORKTREE_TIMEOUT_MS = 60_000;
const CLAIM_TIMEOUT_MS = 30_000;
const DISPATCH_TIMEOUT_MS = 60_000;
const QUEUED_TIMEOUT_MS = 60_000;
const POLL_MS = 300;

const DEFAULT_ROLE = "worker";
const DEFAULT_OWNER = "desk-daemon";

// ---- exit primitives -------------------------------------------------------
function held(id, reason) {
  console.error(`HELD ${id} ${reason}`);
  process.exit(3);
}
function existsExit(id, what) {
  console.error(`EXISTS ${id} ${what}`);
  process.exit(4);
}
function failedExit(id, step, why) {
  console.error(`FAILED ${id} ${step}: ${why}`);
  process.exit(5);
}
function usage(msg) {
  console.error(`ticket-start: ${msg}`);
  process.exit(2);
}
// ---- small git / child helpers ---------------------------------------------
function git(cwd, args, timeoutMs) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
  }).toString("utf8").trim();
}
function tryGit(cwd, args, timeoutMs) {
  try {
    return git(cwd, args, timeoutMs);
  } catch {
    return null;
  }
}
function repoRoot(cwd) {
  const c = tryGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], 10_000);
  if (!c) usage(`not a git repository: ${cwd}`);
  return path.dirname(c);
}
function runChild(bin, args, timeoutMs) {
  const r = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (r.error) {
    throw new Error(`spawn ${path.basename(bin)}: ${r.error.message}`);
  }
  if (r.status === null) {
    throw new Error(`${path.basename(bin)} timed out after ${timeoutMs} ms`);
  }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
function readJsonFile(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

// ---- argument parsing ------------------------------------------------------
function parseArgs(argv) {
  const o = {
    id: null, stream: null, repo: null, role: DEFAULT_ROLE, owner: DEFAULT_OWNER,
    dryRun: false, json: false,
  };
  let i = 0;
  while (i < argv.length) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--stream") { if (!v) usage("--stream needs a value"); o.stream = v; i += 2; continue; }
    if (k === "--repo") { if (!v) usage("--repo needs a value"); o.repo = v; i += 2; continue; }
    if (k === "--role") { if (!v) usage("--role needs a value"); o.role = v; i += 2; continue; }
    if (k === "--owner") { if (!v) usage("--owner needs a value"); o.owner = v; i += 2; continue; }
    if (k === "--dry-run") { o.dryRun = true; i += 1; continue; }
    if (k === "--json") { o.json = true; i += 1; continue; }
    if (k === "--help" || k === "-h") {
      console.log("usage: node bin/ticket-start.mjs <ticket-id> --stream <name> [--repo <path>] [--role worker|worker-strong] [--owner <session>] [--dry-run] [--json]");
      process.exit(0);
    }
    if (!k.startsWith("-") && o.id === null) { o.id = k; i += 1; continue; }
    usage(`unknown argument ${k}`);
  }
  if (!o.id) usage("<ticket-id> is required");
  if (!o.stream) usage("--stream is required");
  if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(o.id)) usage(`bad ticket id "${o.id}"`);
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(o.stream)) usage(`bad stream name "${o.stream}"`);
  if (o.role !== "worker" && o.role !== "worker-strong") usage(`--role must be worker or worker-strong, not "${o.role}"`);
  return o;
}

// ---- step a: read board ticket ---------------------------------------------
function readBoardTicket(repo, id) {
  const p = path.join(repo, ".opencode", "board", "tickets", `${id}.json`);
  const t = readJsonFile(p);
  if (!t || typeof t !== "object" || Array.isArray(t)) {
    held(id, `no ticket ${id} on the board`);
  }
  if (t.stage !== "queued") {
    held(id, `ticket is ${t.stage}, not queued`);
  }
  const egm = t.egm || {};
  if (egm.status !== "approved" && egm.status !== "waived") {
    held(id, `egm is ${egm.status ?? "missing"}`);
  }
  return t;
}

// ---- step b: dispatch ------------------------------------------------------
function dispatchPlan(repo, id) {
  const r = runChild(DISPATCH, ["plan", id, "--repo", repo, "--json"], DISPATCH_TIMEOUT_MS);
  if (r.status !== 0) {
    held(id, `dispatch plan failed: ${(r.stderr || "").trim() || r.stdout || "non-zero exit"}`);
  }
  let plan;
  try { plan = JSON.parse(r.stdout); } catch { held(id, "dispatch plan did not return JSON"); }
  for (const h of plan.held ?? []) {
    if (h.id === id) {
      const why = [h.in_flight && `in flight: ${h.in_flight.join("; ")}`, h.queued_first && `older queued: ${h.queued_first.join("; ")}`].filter(Boolean).join(" ");
      held(id, `held — waiting on ${h.waiting_on.join(", ")}${why ? ` (${why})` : ""}`);
    }
  }
  for (const u of plan.unknown ?? []) {
    if (u.id === id) {
      held(id, `unknown — depends on ids not on the board: ${u.unknown_ids.join(", ")}`);
    }
  }
}
function dispatchCapBuild(repo, id) {
  const r = runChild(DISPATCH, ["cap", "--kind", "build", "--repo", repo, "--json"], DISPATCH_TIMEOUT_MS);
  if (r.status !== 0) {
    held(id, `cap`);
  }
  let s;
  try { s = JSON.parse(r.stdout); } catch { held(id, "dispatch cap did not return JSON"); }
  if (s.ok === false) {
    held(id, `cap`);
  }
}

// ---- step c: worktree ------------------------------------------------------
function branchExists(repo, branch) {
  const r = spawnSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
  return r.status === 0;
}
function createWorktree(repo, id, baseRef, fetchBranch, branchPrefix) {
  git(repo, ["fetch", "origin", fetchBranch], FETCH_TIMEOUT_MS);
  const branch = `${branchPrefix}${id}`;
  const worktree = path.join(repo, ".claude", "worktrees", id);
  if (fs.existsSync(worktree)) existsExit(id, `worktree ${worktree}`);
  if (branchExists(repo, branch)) existsExit(id, `branch ${branch}`);
  try {
    git(repo, ["worktree", "add", worktree, "-b", branch, baseRef], WORKTREE_TIMEOUT_MS);
  } catch (e) {
    try { fs.rmSync(worktree, { recursive: true, force: true }); } catch {}
    throw new Error(`git worktree add failed: ${e.message}`);
  }
  return { worktree, branch };
}

// ---- step e: board claim ---------------------------------------------------
function boardClaim(repo, id, owner, worktree) {
  const r = runChild(BOARD, ["claim", id, "--owner", owner, "--harness", "opencode", "--worktree", worktree, "--repo", repo], CLAIM_TIMEOUT_MS);
  if (r.status !== 0) {
    throw new Error(`board claim failed: ${(r.stderr || "").trim() || r.stdout || "non-zero exit"}`);
  }
  let t;
  try { t = JSON.parse(r.stdout); } catch { throw new Error("board claim did not return JSON"); }
  return t;
}

// ---- step g: launch worker, wait for queued --------------------------------
async function launchWorker(ocWorker, role, worktree, mandate, report, out, stream, id, owner) {
  let childExited = null; // { code, signal }
  const child = spawn(process.execPath, [ocWorker,
    "--role", role,
    "--dir", worktree,
    "--prompt", mandate,
    "--report", report,
    "--out", out,
    "--stream", stream,
    "--ticket", id,
    "--owner", owner,
    "--detach",
  ], { stdio: "ignore" });
  child.on("exit", (code, signal) => { childExited = { code, signal }; });
  const queuedKey = `run:${id}/worker-r1:queued`;
  const eventsFile = path.join(streamsDir(), `${stream}.events.jsonl`);
  const deadline = Date.now() + QUEUED_TIMEOUT_MS;
  let seen = false;
  while (Date.now() < deadline) {
    try {
      const text = fs.readFileSync(eventsFile, "utf8");
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev && ev.key === queuedKey) { seen = true; break; }
        } catch {}
      }
    } catch {}
    if (seen) break;
    if (childExited !== null && !seen) {
      throw new Error(`worker exited ${childExited.code ?? childExited.signal} before appending a queued event`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  try { child.kill("SIGTERM"); } catch {} // launcher is ours; the detached worker keeps running
  if (!seen) {
    throw new Error(`worker did not append a queued event to stream ${stream} within ${QUEUED_TIMEOUT_MS / 1000} s`);
  }
}

// ---- step f: ticket.json ---------------------------------------------------
function ticketJson(ticket, worktree, branch, base, mandate, report, repo, seniorTrigger) {
  return {
    ticket, worktree, branch, base, mandate, report,
    max_rounds: 3, senior_trigger: seniorTrigger, driver: null, repo, merge: "ff",
  };
}

// ---- undo ------------------------------------------------------------------
function cleanup(repo, id, created) {
  if (created.ticketJson) {
    try { fs.rmSync(created.ticketJson, { force: true }); } catch {}
  }
  if (created.claimed) {
    try {
      spawnSync(process.execPath, [BOARD, "release", id, "--owner", created.owner, "--repo", repo], { stdio: "ignore", timeout: CLAIM_TIMEOUT_MS });
    } catch {}
  }
  if (created.worktree) {
    try { execFileSync("git", ["-C", repo, "worktree", "remove", "--force", created.worktree], { stdio: "ignore", timeout: WORKTREE_TIMEOUT_MS }); } catch {}
  }
  if (created.branch) {
    try { execFileSync("git", ["-C", repo, "branch", "-D", "--force", created.branch], { stdio: "ignore", timeout: WORKTREE_TIMEOUT_MS }); } catch {}
  }
}

// ---- main ------------------------------------------------------------------
async function main(argv) {
  const o = parseArgs(argv);
  const ocWorker = process.env.ORCH_OCWORKER_BIN || DEFAULT_OCWORKER;
  const repo = o.repo ? path.resolve(o.repo) : repoRoot(process.cwd());
  const created = { worktree: null, branch: null, claimed: false, ticketJson: null, owner: o.owner };

  // step a
  const boardTicket = readBoardTicket(repo, o.id);
  if (!readStream(o.stream)) {
    console.error(`ticket-start: no stream ${o.stream}`);
    process.exit(2);
  }

  // step b
  dispatchPlan(repo, o.id);
  dispatchCapBuild(repo, o.id);

  if (o.dryRun) {
    const adapter = readJsonFile(path.join(repo, ".opencode", "board", "adapter.json")) || {};
    const baseRef = adapter.base || "origin/main";
    const fetchBranch = baseRef.startsWith("origin/") ? baseRef.slice("origin/".length) : baseRef;
    const branchPrefix = adapter.branch_prefix || "worktree/";
    const branch = `${branchPrefix}${o.id}`;
    const worktree = path.join(repo, ".claude", "worktrees", o.id);
    const mandate = boardTicket.mandate_path;
    const runDir = path.dirname(mandate);
    const report = path.join(runDir, "report.md");
    const tout = path.join(runDir, "worker-r1.md");
    console.log("# dry-run: would run the following, changing nothing");
    console.log(`git -C ${repo} fetch origin ${fetchBranch}      (timeout 120s)`);
    console.log(`git -C ${repo} worktree add ${worktree} -b ${branch} ${baseRef}`);
    console.log(`[${fs.existsSync(path.join(repo, ".venv")) ? "symlink" : "skip"}] ${worktree}/.venv -> ${repo}/.venv`);
    console.log(`node ${BOARD} claim ${o.id} --owner ${o.owner} --harness opencode --worktree ${worktree} --repo ${repo}`);
    console.log(`# write ${path.join(runDir, "ticket.json")} (never overwrite different content)`);
    console.log(`node ${ocWorker} --role ${o.role} --dir ${worktree} --prompt ${mandate} --report ${report} --out ${tout} --stream ${o.stream} --ticket ${o.id} --owner ${o.owner} --detach`);
    console.log(`STARTED ${o.id} ${branch} <base_sha> ${runDir}`);
    process.exit(0);
  }

  // step c
  let wt;
  try {
    const adapter = readJsonFile(path.join(repo, ".opencode", "board", "adapter.json")) || {};
    const baseRef = adapter.base || "origin/main";
    const fetchBranch = baseRef.startsWith("origin/") ? baseRef.slice("origin/".length) : baseRef;
    const branchPrefix = adapter.branch_prefix || "worktree/";
    wt = createWorktree(repo, o.id, baseRef, fetchBranch, branchPrefix);
    created.worktree = wt.worktree;
    created.branch = wt.branch;
  } catch (e) {
    if (e && typeof e === "object" && e.exitCode === 4) throw e;
    failedExit(o.id, "worktree", e.message);
  }

  // step d
  const repoVenv = path.join(repo, ".venv");
  const wtVenv = path.join(wt.worktree, ".venv");
  if (fs.existsSync(repoVenv) && !fs.existsSync(wtVenv)) {
    try { fs.symlinkSync(repoVenv, wtVenv, "dir"); } catch {}
  }

  // step e
  let claimedTicket;
  try {
    claimedTicket = boardClaim(repo, o.id, o.owner, wt.worktree);
    created.claimed = true;
  } catch (e) {
    cleanup(repo, o.id, created);
    failedExit(o.id, "claim", e.message);
  }
  const baseSha = typeof claimedTicket.base_sha === "string" && claimedTicket.base_sha ? claimedTicket.base_sha : "";
  // senior_trigger names a specific senior reason (guarded path, risky diff, >2 rounds); at ticket-start
  // there is no critic round yet, so the desk's recomputeSenior decides later. Null here matches the
  // ticket.json format and the desk's consumption (`ev.senior || ticket.senior_trigger`).
  const seniorTrigger = null;

  // step f
  const mandate = boardTicket.mandate_path;
  const runDir = path.dirname(mandate);
  const report = path.join(runDir, "report.md");
  const out = path.join(runDir, "worker-r1.md");
  const ticketJsonPath = path.join(runDir, "ticket.json");
  const tj = ticketJson(o.id, wt.worktree, wt.branch, baseSha, mandate, report, repo, seniorTrigger);
  const tjText = JSON.stringify(tj, null, 2) + "\n";
  let existing = null;
  try { existing = fs.readFileSync(ticketJsonPath, "utf8"); } catch {}
  if (existing !== null && existing !== tjText) {
    cleanup(repo, o.id, created);
    existsExit(o.id, `ticket.json ${ticketJsonPath}`);
  }
  if (existing === null) {
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(ticketJsonPath, tjText);
    created.ticketJson = ticketJsonPath;
  }

  // step g
  try {
    await launchWorker(ocWorker, o.role, wt.worktree, mandate, report, out, o.stream, o.id, o.owner);
  } catch (e) {
    cleanup(repo, o.id, created);
    failedExit(o.id, "worker", e.message);
  }

  // step h
  if (o.json) {
    console.log(JSON.stringify({ ticket: o.id, branch: wt.branch, base: baseSha, run_dir: runDir }));
  } else {
    console.log(`STARTED ${o.id} ${wt.branch} ${baseSha} ${runDir}`);
  }
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`ticket-start: ${e.message}`);
    process.exit(1);
  });
}
