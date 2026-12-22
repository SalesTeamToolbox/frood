#!/usr/bin/env node
// Ticket board: records and verifies evidence; it never runs work (worktrees, gates and the train stay outside).
//
//   node bin/board.mjs <command> [args] [--repo <path>] [--expect-epoch <n>]
//
//   create <id> --mandate <path> --scope <a,b,...> [--title <t>] [--egm-trigger <name>]...
//          (the Mandate needs >=1 blast-radius bullet, an "Atlas refs consulted / updated?" line and a "Token surface:" line)
//   egm <id> approve --report <path> --by <who>  |  waive --reason <text> --by <who>
//   egm <id> reopen --owner <s> --trigger <name>
//   claim <id> --owner <s> --harness claude|opencode|codex --worktree <path>
//   codex-receipt <id> --owner <coordinator> --role worker|critic --session <job> --artifact <path> --out <receipt>
//       Codex round requires --report <worker artifact> as well as --findings and both receipt files.
//       Only new, completed jobs under this coordinator qualify. Native Codex verdicts are advisory.
//   heartbeat <id> --owner <s>
//   attach <id> --owner <s> --pid <n> --out <path>
//   session <id> --session <sid>     (records the desktop session holding the ticket in assignment.session; queued or
//                                     working; claim/reopen carry it over; `dispatch.mjs` and `desk.mjs status` read it)
//   scope <id> --scope <a,b,...> --reason <text> --by <who> [--expect-epoch N]
//                                     (amends a queued/working ticket's scope: create-time checks, senior-reason
//                                      union, EGM-trigger rules, and re-parses the Mandate's blast radius;
//                                      when the parsed list differs from the stored one it replaces it — create's blast-radius
//                                      refusals (empty list; a changed-expectation bullet with no test) apply first, so nothing
//                                      is written; refused on any other stage)
//   release <id> --owner <s>   |   release <id> --force --by human --note <text>
//   fail <id> --note <text>     |   unblock <id> --by human --note <text>
//   extend <id> --by human --rounds 1|2 --note <text ≥20 chars>   (human-only: adds 1..2 counted rounds
//                                                        to this lap's cap; from working stays working,
//                                                        from blocked/rounds_exhausted -> queued; ≤2 per ticket)
//   close <id> --by human --sha <sha> --note <text>   (human-only: queued|working|ready|blocked → closed,
//                                                        refuses shipped/failed/closed, names the sha and both refs)
//   watch [--now <iso>]
//   status [--json]             |   quarantine <id>
//
//   round <id> --owner <s> --worker-receipt <path> --findings <path> --reviewed-sha <sha>
//                       (--critic-receipt <path> | --native-critic sonnet|haiku|opus)
//   signoff <id> --by critic|senior|human [--owner <s>]
//   signoff <id> --by senior --owner <s> --findings <path> (--receipt <path> | --native <alias>) [--override "<reason>"]
//          (ONE senior pass per ticket, owner rule 2026-12-11: every paid senior reply — APPROVED or not — is kept
//           in `senior_passes`; a second one is refused unless --override "<reason ≥20 chars>". A CHANGES_REQUESTED
//           reply is recorded as the pass and adds no signoff (exit 0, note on stderr). The senior is never re-run
//           after fix rounds: the critic verifies the fixes, and `ready` carries the pass — see below)
//   gates <id> --owner <s>       |   ready <id> --owner <s> [--senior-skip "<reason>"]
//                             (accepted only when every senior reason starts with `critic:`)
//                             (a required senior is also met by the ticket's earlier senior pass when the newest
//                              live signoff is a paid critic signed after that pass and every current
//                              `guarded path:` reason was in the pass's reasons; recorded as `senior.carried`)
//   verify <id> --sha <sha>      |   shipped <id> --sha <sha>
//   reopen <id> --owner <s> --harness claude|opencode|codex --note <why> [--worktree <path>]
//          (ready -> working after the train refused the sha: every live signoff is invalidated, the round cap
//           and gate results are cleared, the round cap starts a fresh lap of 3, at most 2 reopens per ticket;
//           history and counted rounds are kept. The senior trigger "counted rounds > 2" stays cumulative, so a
//           ticket reopened after 3 rounds needs a senior; base_sha is not refreshed on a rebase — the scope
//           fence diffs from the newest merge-base of the branch with the adapter base ref or its local
//           branch when that is a descendant of base_sha, else from base_sha itself)
//   --help  (or -h) prints this text and exits 0; nothing is written
//
// Repo root = parent of `git rev-parse --git-common-dir` from --repo/cwd, so it works from any worktree.
// Board dir = <root>/.opencode/board/ (adapter.json committed; tickets/ locks/ .board.lock gitignored).
// Every write reads (recording the epoch), validates, mutates, bumps the epoch, writes a temp file, fsyncs and
// renames; a write whose read epoch differs from --expect-epoch is refused. Counted rounds are never reset.
// Success prints the updated ticket as one JSON line (ready then prints its wake-up line); refusals print
// `board: <rule>` on stderr.
//
// Phase 2 in one line each: a `round` re-gates the findings itself, maps the worker receipt to an outcome, binds
// the round to the worktree HEAD and invalidates every earlier signoff; a `signoff` copies a paid verdict bound
// to that sha (a senior signoff must itself be paid); `gates` runs the adapter's argv on a clean worktree and
// records each result; `ready` re-checks all six rules (clean tree, HEAD = signed-off sha, non-free, senior when
// required, gates green at that sha, blast-radius tests present inside the worktree) and prints
// `READY <id> <branch> <sha>`; `verify`/`shipped` let the train prove the shipped commit is the reviewed one.
//
// Phase 3 in one line each: `attach` records the running oc-worker (its pid, that process's start time and its
// output path) so a later sweep can tell a live worker from a dead one; `watch` sweeps every `working` ticket and
// blocks `stale` the ones whose worker pid, output and lock heartbeat have all gone quiet on two sweeps in a row.
//
// Three documented deviations from "success prints the ticket":
//   - `quarantine` prints {id, quarantined_to}: it acts on a file that cannot be parsed, so there is no ticket to
//     print. It refuses (exit 1) any ticket that still parses — only a corrupt file may be quarantined.
//   - `status` prints one JSON array (or a table), not a ticket: it lists every ticket. `watch` also ends with that
//     status table (the design asks for it) and prints no ticket, because one sweep touches every ticket.
//   - `verify` prints nothing: it is read-only and the train reads its exit code (B12).
//
// Timestamps: `created`/`updated` more than 60 s in the future are refused as invalid. The 60 s tolerance is
// deliberate — it absorbs the clock skew between the processes that share one board dir on one machine.
// BOARD_LOCK_TIMEOUT_MS overrides the global-lock wait (default 10000); when it elapses the command exits 3.
// Exit: 0 ok, 1 refused by a rule (no write), 2 usage/schema/missing file, 3 lock contention or epoch conflict.
import "./no-window.mjs"; // hide console windows of every child process (Windows)
import { workerOutcome, workerStatusLine } from "./outcome.mjs"; // shared outcome words (critic VERDICT: mapped here)
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assertCodexOwner, codexEvidence } from "./codex-evidence.mjs";
import { readStream, streamInScope } from "./handoff.mjs";
import { gate } from "./verdict-gate.mjs";
import { suiteLockState } from "./suite-lock-state.mjs";
import { agentModel, isPolicyFree } from "./pool-health.mjs";
import { matchAny, DENY, checkScope, diffFrom } from "./scope-check.mjs";
import { sameStart } from "./proc-tree.mjs"; // process-start identity with a 3 s tolerance (design B7)
import { ROUND_CAP, EXTEND_CAP, lapIndex, lapFloor, lapCounted, roundCap } from "./round-cap.mjs";
class Refuse extends Error {} // exit 1: a rule said no, nothing was written
class Usage extends Error {} // exit 2: usage, schema, or missing file
class Conflict extends Error {} // exit 3: lock contention or epoch conflict — retry

const ID_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;
const EGM_STATUS = ["pending", "approved", "waived"];
const STAGES = ["queued", "working", "ready", "shipped", "blocked", "failed", "closed"];
const GLOBAL_LOCK_STALE_MS = 30_000; // a global lock older than this is a dead writer, not contention
const BARE_LOCK_STALE_MS = 60_000; // a ticket lock dir with no owner.json is reclaimable after this
const FUTURE_SKEW_MS = 60_000; // see the header: tolerated clock skew, not a licence for stale data
// ROUND_CAP and EXTEND_CAP live in round-cap.mjs so board.mjs and desk.mjs share one rule (EGM B).
const REOPEN_CAP = 2; // `reopen` laps per ticket; each lap gets its own ROUND_CAP, so the review spend stays bounded
// Per adapter gate; a timeout is a failed gate, never a hang. The counted budget is BOARD_GATE_TIMEOUT_MS
// if set (tests use seconds), else adapter.gate_timeout_minutes * 60_000, else the 20-minute default
// (adapters without gate_timeout_minutes behave exactly as before — seen the 20-minute cap, 2026-11-12).
// Gates run async with a lock-aware deadline: every BOARD_GATE_POLL_MS (default 5000) the gate's live
// descendants are listed (read-only `ps` walk) and checked against the box-wide suite lock; while a
// descendant queues for the lock that interval does NOT count toward the budget (`held` counts normally).
// Total uncounted wait is capped by BOARD_GATE_LOCK_WAIT_MAX_MS (default 90 min) — past it the gate is
// killed as a timeout. A timeout kills the gate's process group (detached spawn, SIGTERM then SIGKILL
// after 10 s; on Windows the child alone), never by name. Exit stays 124 for a timeout, 127 for a gate
// that never started.
const GATE_POLL_MS = Number(process.env.BOARD_GATE_POLL_MS) || 5000;
const GATE_LOCK_WAIT_MAX_MS = Number(process.env.BOARD_GATE_LOCK_WAIT_MAX_MS) || 90 * 60_000;
const DROP = Symbol("drop-lock"); // a write callback returns this to release the ticket lock inside the write
// The stage machine: any pair not listed is refused (exit 1, no write). Later phases slot in as rows.
const STAGE = {
  create: { from: [], to: "queued", phase: 1 },
  claim: { from: ["queued"], to: "working", phase: 1 },
  "egm approve": { from: ["queued"], to: "queued", phase: 1 },
  "egm waive": { from: ["queued"], to: "queued", phase: 1 },
  "egm reopen": { from: ["working"], to: "queued", phase: 1 },
  release: { from: ["working"], to: "queued", phase: 1 },
  unblock: { from: ["blocked"], to: "queued", phase: 1 },
  extend: { from: ["working", "blocked"], to: null, phase: 2 }, // working stays working; blocked -> queued (claim re-takes the lock)
  fail: { from: ["queued", "working", "ready", "blocked"], to: "failed", phase: 1 },
  round: { from: ["working"], to: "working", phase: 2 },
  signoff: { from: ["working"], to: "working", phase: 2 },
  gates: { from: ["working"], to: "working", phase: 2 },
  ready: { from: ["working"], to: "ready", phase: 2 },
  shipped: { from: ["ready"], to: "shipped", phase: 2 },
  close:   { from: ["queued", "working", "ready", "blocked"], to: "closed", phase: 2 },
  reopen: { from: ["ready"], to: "working", phase: 2 },
  attach: { from: ["working"], to: "working", phase: 3 },
  session: { from: ["queued", "working"], to: null, phase: 3 }, // stays where it is: a label, not a transition
  scope: { from: ["queued", "working"], to: null, phase: 3 }, // stays where it is: an amend, not a transition
  watch: { from: ["working"], to: "blocked", phase: 3 },
};

// ---------- helpers
const now = () => new Date().toISOString();
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const rmrf = (p) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 5 });
const rand = () => crypto.randomBytes(4).toString("hex");
const sha256 = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const isStr = (v) => typeof v === "string";
const isArr = (v) => Array.isArray(v);
const isFile = (p) => fs.existsSync(p) && fs.statSync(p).isFile();
const isDir = (p) => fs.existsSync(p) && fs.statSync(p).isDirectory();
const isGlobs = (v) => isArr(v) && v.every(isStr);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};
// Process start time as ISO UTC (design B7), so a recycled pid cannot pass for the old worker. win32 asks
// PowerShell; elsewhere `ps -o lstart=`. A lookup that fails is not an error: `started` stays null and liveness
// falls back to pid existence alone. The pid is validated before it reaches the command line.
function workerStart(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const toIso = (raw) => {
    const d = Date.parse(String(raw).trim());
    return d > 0 ? new Date(d).toISOString() : null;
  };
  try {
    if (process.platform === "win32") {
      const ps = "(Get-Process -Id " + pid + ").StartTime.ToUniversalTime().ToString('o')";
      const out = execFileSync("powershell", ["-NoProfile", "-Command", ps], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      return toIso(out);
    }
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return toIso(out);
  } catch {
    return null;
  }
}
const mtimeNewer = (p, cutoffMs) => {
  try {
    return fs.statSync(p).mtimeMs > cutoffMs;
  } catch {
    return false;
  }
};
function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}
function writeJson(p, v) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(v, null, 2) + "\n");
}
const git = (cwd, args) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
function tryGit(cwd, args) {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}
const commonDir = (d) => tryGit(d, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
// `git merge-base --is-ancestor` exits 0 iff the first rev is an ancestor of the second; anything else
// (not an ancestor, unknown rev) is false — never a throw.
const isAncestor = (root, a, b) => { try { git(root, ["merge-base", "--is-ancestor", a, b]); return true; } catch { return false; } };
// Windows paths differ only by case and separators; compare them normalized.
const posixPath = (p) => path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
const norm = (p) => (process.platform === "win32" ? posixPath(p).toLowerCase() : posixPath(p));
function repoRoot(cwd) {
  const c = commonDir(cwd);
  if (!c) throw new Usage(`not a git repository: ${cwd}`);
  return path.dirname(c);
}
const lockWaitMs = () => Number(process.env.BOARD_LOCK_TIMEOUT_MS || 10_000);
// --help is the header comment block, so usage cannot drift out of date.
function usage() {
  const src = fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split(/\r?\n/);
  const out = [];
  for (let i = src[0]?.startsWith("#!") ? 1 : 0; i < src.length && src[i].startsWith("//"); i++) {
    out.push(src[i].replace(/^\/\/ ?/, ""));
  }
  return out.join("\n");
}

// ---------- arguments
function parseArgs(argv, bools) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k.length < 2 || !k.startsWith("-")) {
      o._.push(k);
      continue;
    }
    const name = k.replace(/^--?/, "");
    if (bools.includes(name)) {
      o[name] = true;
      continue;
    }
    const v = argv[++i];
    if (v === undefined) throw new Usage(`--${name} needs a value`);
    (o[name] ||= []).push(v);
  }
  return o;
}
const one = (o, k) => (isArr(o[k]) ? o[k][o[k].length - 1] : o[k]);
const text = (o, k) => String(one(o, k) ?? "").trim();
function need(o, k) {
  const v = one(o, k);
  if (v === undefined || v === "") throw new Usage(`--${k} is required`);
  return v;
}

// ---------- locations, adapter, globs
const boardDir = (root) => path.join(root, ".opencode", "board");
const ticketsDir = (root) => path.join(boardDir(root), "tickets");
const ticketPath = (root, id) => path.join(ticketsDir(root), `${id}.json`);
const lockPath = (root, id) => path.join(boardDir(root), "locks", `${id}.lock`);
const lockExists = (root, id) => fs.existsSync(lockPath(root, id));
const readLock = (root, id) => readJson(path.join(lockPath(root, id), "owner.json"));
const dropLock = (root, id) => rmrf(lockPath(root, id));

const isArgv = (g) => isArr(g) && g.length > 0 && g.every(isStr);
const ADAPTER_RULES = [
  ["base", (v) => isStr(v) && v !== "", "a non-empty string"],
  ["branch_prefix", isStr, "a string"],
  ["gates", (v) => isArr(v) && v.length > 0 && v.every(isArgv), "a non-empty array of argv arrays"],
  ["test_suffixes", (v) => v === undefined || (isArr(v) && v.length > 0 && v.every((s) => isStr(s) && s !== "")),
    "a non-empty array of non-empty strings (optional)"],
  ["egm_paths", isGlobs, "an array of globs"],
  ["guarded_paths", isGlobs, "an array of globs"],
  ["stale_minutes", (v) => typeof v === "number" && v > 0, "a positive number"],
  ["gate_timeout_minutes", (v) => v === undefined || (typeof v === "number" && v > 0), "a positive number (optional)"],
  ["awaiting_owner_hours", (v) => v === undefined || (Number.isFinite(v) && v > 0), "a positive number (optional)"],
];
function readAdapter(root) {
  const p = path.join(boardDir(root), "adapter.json");
  let a;
  try {
    a = JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    const msg = e.code === "ENOENT" ? `no adapter.json (required): ${p}` : `adapter.json is not valid JSON: ${p}`;
    throw new Usage(msg);
  }
  for (const [k, ok, want] of ADAPTER_RULES) {
    if (!ok(a[k])) throw new Usage(`adapter.json: ${k} must be ${want}`);
  }
  return a;
}

// ---------- ticket schema v1
function nullishOf(f) {
  return (v) => v === null || f(v);
}
const isObjOrNull = nullishOf((v) => typeof v === "object" && !isArr(v));
const isBool = (v) => typeof v === "boolean";
// A timestamp more than FUTURE_SKEW_MS in the future is invalid (see the header for why the skew is allowed).
function isIso(v) {
  const d = Date.parse(v);
  return d > 0 && d <= Date.now() + FUTURE_SKEW_MS;
}
function isBlast(v) {
  if (!isArr(v) || !v.length) return false;
  return v.every((b) => {
    if (!b || !isStr(b.caller) || !b.caller.trim()) return false;
    if (!isStr(b.expect)) return false;
    return b.test == null || isStr(b.test);
  });
}
const TS = "an ISO-8601 timestamp that is not in the future";
const TICKET_RULES = [
  ["schema", (v) => v === 1, "1"],
  ["id", (v) => isStr(v) && ID_RE.test(v), "a valid id"],
  ["title", isStr, "a string"],
  ["stage", (v) => STAGES.includes(v), STAGES.join("|")],
  ["epoch", (v) => Number.isInteger(v) && v >= 0, "a non-negative integer"],
  ["mandate_path", (v) => isStr(v) && path.isAbsolute(v), "an absolute path"],
  ["scope", isGlobs, "a string[]"],
  ["blast_radius", isBlast, "entries with caller and expect"],
  ["egm", (v) => v && isBool(v.required) && EGM_STATUS.includes(v.status) && isArr(v.triggers), "required (bool), status pending|approved|waived, triggers"],
  ["worktree", nullishOf(isStr), "a path or null"],
  ["base_sha", nullishOf(isStr), "a sha or null"],
  ["assignment", isObjOrNull, "an object or null"],
  ["blocked", isObjOrNull, "an object or null"],
  ["closed", (v) => v === undefined || isObjOrNull(v), "an object or null"],
  ["rounds", isArr, "an array"],
  ["signoffs", isArr, "an array"],
  ["gates", isArr, "an array"],
  ["history", isArr, "an array"],
  ["senior", (v) => v && isBool(v.required) && isArr(v.reasons) && (v.skipped === undefined || isObjOrNull(v.skipped)), "{required, reasons, skipped?}"],
  ["max_rounds", (v) => v === undefined || v === null || (Number.isInteger(v) && v >= 1 && v <= 5), "an integer 1..5 or null"],
  ["extensions", (v) => v === undefined || isArr(v), "an array"],
  ["senior_passes", (v) => v === undefined || isArr(v), "an array"],
  ["created", isIso, TS],
  ["updated", isIso, TS],
];
function validateTicket(t, id) {
  const bad = (m) => {
    throw new Usage(`ticket schema (${id ?? t?.id}): ${m}`);
  };
  if (!t || typeof t !== "object" || isArr(t)) bad("not an object");
  for (const [k, ok, want] of TICKET_RULES) {
    if (!ok(t[k])) bad(`${k} must be ${want}`);
  }
  if (id && t.id !== id) bad(`id "${t.id}" does not match the file name`);
}
function readTicket(root, id) {
  if (!id || !ID_RE.test(id)) throw new Usage(`bad id "${id ?? ""}" — must match ^[a-z0-9][a-z0-9-]{0,59}$`);
  const p = ticketPath(root, id);
  let t;
  try {
    t = JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    if (!fs.existsSync(p)) throw new Usage(`no ticket ${id}`);
    throw new Usage(`ticket ${id} is not readable JSON`);
  }
  validateTicket(t, id);
  return t;
}

// Atomic write: temp file -> fsync -> rename (retry EPERM/EBUSY 5x at 100 ms).
function atomicWrite(root, id, t) {
  const p = ticketPath(root, id);
  const tmp = `${p}.${process.pid}.${rand()}.tmp`;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, JSON.stringify(t, null, 2) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  for (let i = 0; ; i++) {
    try {
      return fs.renameSync(tmp, p);
    } catch (e) {
      if ((e.code !== "EPERM" && e.code !== "EBUSY") || i >= 5) throw e;
      sleep(100);
    }
  }
}

// ---------- phase 2 helpers: receipts, outcomes, free-ness, senior, worktree facts
function needOwner(t, owner) {
  if (t.assignment?.owner !== owner) {
    throw new Refuse(`ticket ${t.id} is owned by ${t.assignment?.owner ?? "nobody"}, not ${owner}`);
  }
}
function needWorktree(t) {
  if (!t.worktree || !isDir(t.worktree)) throw new Usage(`ticket ${t.id} has no worktree (claim it first)`);
  return t.worktree;
}
const headOf = (wt) => git(wt, ["rev-parse", "HEAD"]);
function readReceipt(p, what) {
  if (!isFile(p)) throw new Usage(`${what} not found: ${p}`);
  const v = readJson(p);
  if (!v || typeof v !== "object" || isArr(v)) throw new Usage(`${what} is not a JSON object: ${p}`);
  if (v.source === "codex") throw new Refuse("Codex receipt requires a native Codex round");
  return v;
}
// Free-ness (design B5): the agent name first, then the resolved model. Nothing resolvable => free, because a
// signoff that cannot be proved paid must never be the one that ships. The agent name comes from a receipt, so it
// is validated before pool-health turns it into a file path (a receipt is not allowed to name ../../something).
const AGENT_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
function resolvedModel(agent, raw) {
  if (!raw || raw === "(agent default)") {
    return (isStr(agent) && AGENT_RE.test(agent) ? agentModel(agent) : null) || null;
  }
  return raw;
}
function criticFree(agent, rawModel) {
  const a = isStr(agent) ? agent : "";
  // A subscription agent is paid before any lookup: it has no OpenCode pin, so an empty or
  // "(agent default)" model would resolve to nothing and count as free.
  if (/^(cc|codex)-/.test(a)) {
    const m = isStr(rawModel) && rawModel && rawModel !== "(agent default)" ? rawModel : null;
    return { free: false, model: m, free_source: `agent:${a}` };
  }
  const model = resolvedModel(a, isStr(rawModel) ? rawModel : null);
  if (/-free$/.test(a)) return { free: true, model, free_source: `agent:${a}` };
  if (!model) return { free: true, model: isStr(rawModel) ? rawModel : null, free_source: "unknown" };
  const free = (model.startsWith("opencode/") && model.endsWith("-free")) || isPolicyFree(model); // owner-allowlisted free-only provider model
  return { free, model, free_source: `model:${model}` };
}
// A completed receipt records a provider-qualified model. Resolved defaults,
// aliases and Codex thread metadata are useful for reporting only.
function exactProvider(model) {
  return isStr(model) && /^[a-z0-9][a-z0-9.-]*\/[^\s/]+(?:\/[^\s/]+)*$/.test(model) ? model.split("/")[0] : null;
}

function receiptProvider(cr) {
  const provider = exactProvider(cr.model);
  if (!provider || cr.exit !== 0 || cr.partial !== false || !isStr(cr.session) || !cr.session.trim() ||
      !isStr(cr.agent) || !AGENT_RE.test(cr.agent) || !/^critic(?:-|$)/.test(cr.agent) ||
      (Object.hasOwn(cr, "role") && cr.role !== "critic") ||
      (Object.hasOwn(cr, "harness") && cr.harness !== "opencode") ||
      !isArr(cr.errors) || cr.errors.length || cr.readonly_violation || (Object.hasOwn(cr, "status") && cr.status !== 0) ||
      cr.verdict !== "VERDICT: APPROVED" || cr.first_line !== cr.verdict) return null;
  // sessionTree records the root at depth zero. Children can use other models.
  const identities = [cr];
  if (cr.tree != null) {
    const sessions = cr.tree.sessions;
    if (!isArr(sessions)) return null;
    if (sessions.length) {
      const roots = sessions.filter(s => s?.depth === 0 || s?.id === cr.session);
      if (roots.length !== 1) return null;
      const [root] = roots;
      if (root.depth !== 0 || root.id !== cr.session || (root.model != null && root.model !== cr.model)) return null;
      identities.push(root);
    }
  }
  const id = cr.model.slice(provider.length + 1);
  for (const identity of identities) {
    for (const key of ["provider", "providerID", "providerId", "provider_id"]) {
      if (Object.hasOwn(identity, key) && identity[key] !== provider) return null;
    }
    for (const key of ["modelID", "modelId", "model_id"]) {
      if (Object.hasOwn(identity, key) && identity[key] !== id && identity[key] !== cr.model) return null;
    }
  }
  return provider;
}

// The registry ships with the board. Never select it via caller environment.
// Reject malformed rows and duplicate observations instead of picking by order.
function hasCriticEvidence(t, sig) {
  const round = t.rounds.findLast(r => r.counted === true);
  const review = round?.critic;
  if (review?.source !== "receipt" || typeof sig.free !== "boolean" ||
      !review.receipt_sha256 || review.receipt_sha256 !== sig.receipt_sha256 ||
      round.reviewed_sha !== sig.reviewed_sha || review.model !== sig.model || review.provider !== sig.provider ||
      review.free !== sig.free || review.critic_verdict !== "APPROVED" ||
      review.effective !== (sig.free ? "APPROVED_FREE" : "APPROVED")) return false;
  // A receipt proves one review. Even a scope-fenced round consumed its receipt.
  // Idempotent re-recording leaves only one counted round.
  if (t.rounds.some(r => r !== round && r.counted && r.critic?.receipt_sha256 === review.receipt_sha256)) return false;
  if (!sig.provider || exactProvider(sig.model) !== sig.provider) return false;
  try {
    const records = JSON.parse(fs.readFileSync(new URL("../bakeoffs.json", import.meta.url), "utf8"));
    if (!isArr(records)) return false;
    let latest;
    const seen = new Set();
    for (const e of records) {
      if (!e || Object.keys(e).length !== 7 || e.role !== "critic" || !e.provider || exactProvider(e.model) !== e.provider ||
          typeof e.pass !== "boolean" || ![e.fixture, e.outcome, e.date].every(v => isStr(v) && v.trim()) ||
          !/^\d{4}-\d{2}-\d{2}$/.test(e.date) || new Date(e.date).toISOString().slice(0, 10) !== e.date) return false;
      const key = e.model + " " + e.date;
      if (seen.has(key)) return false;
      seen.add(key);
      if (e.provider === sig.provider && e.model === sig.model && (!latest || e.date > latest.date)) latest = e;
    }
    return latest?.pass === true;
  } catch {
    return false;
  }
}
function blockTicket(t, reason, note) {
  t.stage = "blocked";
  t.blocked = { reason, note: note ? String(note).trim().slice(0, 200) : null, at: now() };
  t.assignment = null; // leaving working drops the lock; unblock -> queued -> claim again
}
function trailingUncounted(rounds) {
  let n = 0;
  for (let i = rounds.length - 1; i >= 0 && !rounds[i].counted; i--) n++;
  return n;
}
// senior is recomputed every round (design): the declared scope's guarded paths are never dropped (fail safe),
// and the actual diff — taken from the scope fence's merge-base via diffFrom (exported by scope-check.mjs),
// not the stale claim-time base_sha — a critic asking for it, and a third counted round can each add the
// requirement. The diff runs `--no-renames -z` so a renamed or deleted guarded file is listed by its old
// path too (rename detection would collapse it to the new name only), and non-ASCII paths stay unquoted.
// Paths are split on "\0".
function recomputeSenior(t, adapter, wt, findingsText) {
  const reasons = seniorFor(t.scope, adapter).reasons;
  const counted = t.rounds.filter((r) => r.counted).length;
  if (counted > 2) reasons.push(`counted rounds ${counted} > 2`);
  if (findingsText && /^\s*SENIOR_REVIEW:\s*needed\b/im.test(findingsText)) reasons.push("critic: SENIOR_REVIEW needed");
  if (t.base_sha && wt) {
    // Diff from the scope fence's merge-base (diffFrom) instead of the claim-time base_sha: a branch that
    // merged or rebased onto the adapter base ref diffs only its own changes, so guarded paths the base
    // gained after base_sha no longer force senior. A merge conflict resolution that edits a guarded path
    // still shows: it is in HEAD and not in the merge-base. diffFrom falls back to base_sha when the base
    // ref does not resolve, preserving the old behaviour there.
    const from = diffFrom(wt, t.base_sha, "HEAD", adapter.base);
    for (const p of (tryGit(wt, ["diff", "--no-renames", "--name-only", "-z", from, "HEAD"]) || "").split("\0").filter(Boolean)) {
      if (matchAny(p, adapter.guarded_paths)) reasons.push(`guarded path: ${p}`);
    }
  }
  const unique = [...new Set(reasons)];
  return { required: unique.length > 0, reasons: unique };
}
// Clean-tree rule (B13): one `node_modules` entry is the shared install, not the ticket's work. Returns paths, so a
// refusal can name the offending file instead of `?? <path>`.
function dirtyLines(wt) {
  return git(wt, ["status", "--porcelain", "--untracked-files=all"])
    .split("\n")
    .filter(Boolean)
    .map((l) => l.slice(3).trim().replace(/^"(.*)"$/, "$1"))
    .filter((p) => p !== "node_modules" && p !== "node_modules/");
}

// ---------- locks (mkdir is the mutex)
function takeLock(d) {
  try {
    fs.mkdirSync(d);
    return true;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    return false;
  }
}
// Is the global lock at `d` a dead writer's? Reads the owner it has right now, or its mtime when it has none.
function globalLockStale(d) {
  const owner = readJson(path.join(d, "owner.json"));
  if (owner) {
    const at = Date.parse(owner.at);
    return !(at > 0) || Date.now() - at > GLOBAL_LOCK_STALE_MS;
  }
  try {
    return Date.now() - fs.statSync(d).mtimeMs > GLOBAL_LOCK_STALE_MS;
  } catch {
    return false; // it vanished; the caller retries the mkdir
  }
}
// Break a stale global lock without ever deleting the path we examined: `rename` is atomic, so exactly one
// breaker wins the tombstone. We then re-read the owner inside the tombstone — if a fresh lock was swapped in
// between our read and our rename, that owner is not stale and we put it back.
// KNOWN LIMITATION (accepted by senior review, 2026-11-12): if a third process mkdirs the lock path in the
// microseconds between that check and the rename-back, the fresh lock stays stranded in the tombstone and two
// writers could overlap. It needs two simultaneous breakers of a CRASHED writer's lock plus a third arrival;
// epoch checks still refuse a stale write. Stray `.board.lock.break.*` dirs are safe to delete.
function breakGlobalLock(d) {
  const tomb = `${d}.break.${process.pid}.${rand()}`;
  try {
    fs.renameSync(d, tomb);
  } catch {
    return false; // another breaker got there first
  }
  if (!globalLockStale(tomb)) {
    try {
      fs.renameSync(tomb, d);
    } catch {}
    return false;
  }
  rmrf(tomb);
  return true;
}
// Retry every 50 ms until BOARD_LOCK_TIMEOUT_MS; break a lock older than 30 s or a bare dir older than 30 s.
function withGlobalLock(root, fn) {
  const d = path.join(boardDir(root), ".board.lock");
  const deadline = Date.now() + lockWaitMs();
  fs.mkdirSync(path.dirname(d), { recursive: true });
  for (;;) {
    if (takeLock(d)) {
      writeJson(path.join(d, "owner.json"), { pid: process.pid, at: now() });
      try {
        return fn();
      } finally {
        rmrf(d);
      }
    }
    if (globalLockStale(d)) {
      breakGlobalLock(d);
      continue;
    }
    if (Date.now() > deadline) throw new Conflict(`global lock is held: ${d}`);
    sleep(50);
  }
}

// Breakable only when the heartbeat is older than stale_minutes and no worker pid lives (a bare dir: 60 s).
function lockBreakable(root, id, adapter) {
  const d = lockPath(root, id);
  let age;
  try {
    age = Date.now() - fs.statSync(d).mtimeMs;
  } catch {
    return true; // gone
  }
  const cur = readLock(root, id);
  if (!cur) return age > BARE_LOCK_STALE_MS;
  const pid = readJson(ticketPath(root, id))?.assignment?.worker?.pid;
  if (pid && alive(pid)) return false;
  const hb = Date.parse(cur.heartbeat || cur.at || "");
  return !(hb > 0) || Date.now() - hb > adapter.stale_minutes * 60_000;
}
// A live foreign lock is lock contention (exit 3, retry), not a rule refusal: the design's exit-code table says
// so, and the caller may legitimately retry once the owner's heartbeat goes stale.
function takeTicketLock(ctx, id, owner, harness) {
  const d = lockPath(ctx.root, id);
  fs.mkdirSync(path.dirname(d), { recursive: true });
  if (!takeLock(d)) {
    const cur = readLock(ctx.root, id);
    if (!lockBreakable(ctx.root, id, ctx.adapter)) {
      throw new Conflict(`ticket ${id} is locked by ${cur?.owner || "an unknown owner"}`);
    }
    rmrf(d);
    fs.mkdirSync(d);
  }
  writeJson(path.join(d, "owner.json"), { owner, harness, heartbeat: now() });
  ctx.lockTaken = true; // `write` drops this again if the command fails after taking it (#8)
}

// ---------- the one write path
function assertFrom(cmd, t) {
  const s = STAGE[cmd];
  if (!s) throw new Usage(`unknown transition ${cmd}`);
  if (!s.from.includes(t.stage)) {
    throw new Refuse(`${cmd} needs stage ${s.from.join("|") || "new"}, ticket is ${t.stage}`);
  }
}
function checkEpoch(t, o) {
  const want = one(o, "expect-epoch");
  if (want === undefined) return;
  if (!/^\d+$/.test(want)) throw new Usage("--expect-epoch must be an integer");
  if (Number(want) !== t.epoch) throw new Conflict(`epoch ${t.epoch} != expected ${want}`);
}
// read (record epoch) -> validate -> mutate -> epoch+1 -> atomic write, all under the global lock.
// The ticket lock is dropped inside the same callback for transitions that leave `working` (#3): releasing it
// afterwards would race a claim that has already broken the stale lock and taken a fresh one.
function write(ctx, id, o, cmd, fn, drop = false) {
  return withGlobalLock(ctx.root, () => {
    ctx.lockTaken = false;
    try {
      const t = readTicket(ctx.root, id);
      const from = t.stage;
      checkEpoch(t, o);
      if (t.assignment?.harness === "codex" && !ctx.humanAction && ctx.codexOwner !== t.assignment.owner) {
        throw new Refuse("Codex owner verification required");
      }
      const wantsDrop = fn(t) === DROP; // a round that blocks, or `ready`, releases the lock in this callback
      t.epoch += 1;
      t.updated = now();
      t.history.push({
        at: t.updated,
        cmd,
        from,
        to: t.stage,
        by: one(o, "owner") || one(o, "by") || null,
        ...(["claim", "reopen"].includes(cmd) && t.assignment?.harness === "codex" ? { harness: "codex" } : {}),
        note: text(o, "note") || null,
      });
      validateTicket(t, id);
      atomicWrite(ctx.root, id, t);
      if (drop || wantsDrop) dropLock(ctx.root, id); // any transition into blocked, queued or failed drops the lock
      return t;
    } catch (e) {
      // A lock this command took must not outlive its own failure, or the next claim waits out stale_minutes.
      if (ctx.lockTaken) dropLock(ctx.root, id);
      throw e;
    }
  });
}

// ---------- create
// Mandate blast radius: a heading line, then "- " bullets until the next non-bullet, non-blank line.
// Blast-radius callers that name a file with no directory (`server.ts`, not `app/api/server.ts`). dispatch reads
// caller paths to decide what may run at once, and a bare name can only be matched by its last segment, so it may
// hold an unrelated ticket that edits another file of that name. The regex is dispatch.mjs's PATH_RE: a match with
// no `/` is a bare name. A warning only: the ticket is still created.
const CALLER_PATH_RE = /[\w.@-]+\/[\w./*@-]+|\b[\w-]+\.(?:mjs|js|cjs|ts|tsx|py|md|json|sh|css|html|yml|yaml|toml)\b/g;
function warnBareCallers(blast) {
  for (const b of blast) {
    const bare = (String(b.caller ?? "").match(CALLER_PATH_RE) ?? []).filter((m) => !m.includes("/"));
    if (bare.length) {
      process.stderr.write(
        `board: warning: blast-radius caller "${b.caller}" names ${bare.join(", ")} with no directory; ` +
          `write the repo path (dir/${bare[0]}) so dispatch matches the right file\n`,
      );
    }
  }
}
function parseBlastRadius(md) {
  const lines = String(md).replace(/\r\n/g, "\n").split("\n");
  const out = [];
  const start = lines.findIndex((l) => /^\s*\**blast radius\b/i.test(l));
  if (start < 0) return out;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*$/.test(l)) continue;
    if (!/^\s*-\s+/.test(l)) break;
    let b = l.replace(/^\s*-\s+/, "").trim();
    let test;
    // Test extraction runs on each physical line before joining, end-anchored exactly as the
    // original: a `test: <path>` at the end of the first line (or of a continuation line) is
    // captured (the last matching line wins) and cut out, trimming a trailing `;`/`,`. Applying it
    // per line keeps Mandates without continuation lines byte-identical to the original — there is
    // no joined text for an unanchored regex to misread (finding 3, regression: mid-text
    // `test: none (doc)` must stay in the caller text).
    const tm = b.match(/(?:^|[;,]\s*|\s+)test:\s*(\S+)\s*$/i);
    if (tm) { test = tm[1]; b = b.slice(0, tm.index).trim().replace(/[;,]$/, "").trim(); }
    // Continuation lines: each is test-cut independently (end-anchored) before joining with one
    // space, so a `test:` on any physical line is captured (last wins). A blank line ends the
    // current bullet; an indented `  - ` is its own entry; any other non-bullet line ends the
    // section.
    let j = i + 1;
    while (j < lines.length) {
      const c = lines[j];
      if (/^\s*$/.test(c)) break;
      if (/^\s*-\s+/.test(c)) break;
      if (!/^\s/.test(c)) break;
      const ct = c.trim();
      const cm = ct.match(/(?:^|[;,]\s*|\s+)test:\s*(\S+)\s*$/i);
      if (cm) { test = cm[1]; const cut = ct.slice(0, cm.index).trim().replace(/[;,]$/, "").trim(); if (cut) b += " " + cut; }
      else b += " " + ct;
      j++;
    }
    i = j - 1;
    // When the test was found on a continuation line, the first line's trailing `;`/`,` (which the
    // original removed by slicing at the joined match index) must be trimmed here.
    if (test) b = b.replace(/[;,]$/, "").trim();
    const sep = b.indexOf(" — "); // the first " — " splits caller from expect; none means unchanged
    const entry = sep < 0
      ? { caller: b, expect: "unchanged" }
      : { caller: b.slice(0, sep).trim(), expect: b.slice(sep + 3).trim() };
    if (!entry.caller) continue;
    if (test) entry.test = test;
    out.push(entry);
  }
  return out;
}
// A blast-radius expectation is "unchanged" when it is exactly "unchanged" or starts with
// "unchanged" (e.g. "unchanged (reason)", "unchanged; must still pass"). Strip a leading
// "expected:" prefix first. Case-insensitive.
function isUnchangedExpect(expect) {
  const e = String(expect ?? "").replace(/^expected:\s*/i, "");
  return /^unchanged\b/i.test(e);
}
// Each repo may declare its runner suffixes. Frood's list mirrors ops/train.sh.
function requireBlastTest(b, adapter) {
  if (!b.test) throw new Refuse(`blast radius "${b.caller}" changes expectations but names no test path`);
  const suffixes = adapter.test_suffixes;
  if (suffixes && !suffixes.some((suffix) => b.test.endsWith(suffix))) {
    throw new Refuse(`blast radius "${b.caller}": no train runner for ${b.test} (adapter.json test_suffixes: ${suffixes.join(", ")})`);
  }
}
// Atlas line: the Mandate says what the repo map (`docs/ATLAS.md`, `docs/atlas/`, or the map the repo's
// CLAUDE.md/AGENTS.md names) said about the entry points the ticket touches, and which map lines change.
// Written as a bold label with the answer after it ("**Atlas refs consulted / updated?** no map in this repo")
// or as a bullet. The label starts the line, and `no map` is an answer while an empty label is not: refuse.
function parseAtlasRefs(md) {
  for (const raw of String(md).replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.replace(/\*/g, "").trim().replace(/^[-*]\s+/, "");
    if (!/^atlas refs\b/i.test(line)) continue;
    const rest = line.replace(/^atlas refs[^:?—–-]*[:?—–-]?/i, "").replace(/^[\s:—–-]+/, "");
    return rest.trim() || null;
  }
  return null;
}
// Token surface line: the Mandate states its token surface up front
// ("Token surface: none | <surfaces + budget + cheaper option considered>").
// Scan every line; strip `*`, trim, strip a leading `- `/`* ` bullet and a leading `#`-heading marker;
// the line is a label line only when it matches ^token surface\b[^:?]{0,40}[:?] (case-insensitive) — the
// label must END in `:` or `?`, so prose such as "Token surface check is the budget" is not a label;
// the answer is the rest after that `:`/`?` and any dash/space. Return the FIRST NON-EMPTY answer across
// all label lines (an earlier empty label does not refuse a later answered one); none → null. `none` is an
// answer; any non-empty text counts — content is not judged.
function parseTokenSurface(md) {
  const lines = String(md).replace(/\r\n/g, "\n").split("\n");
  for (const raw of lines) {
    let line = raw.replace(/\*/g, "").trim().replace(/^[-*]\s+/, "").replace(/^#+\s*/, "");
    if (!/^token surface\b[^:?]{0,40}[:?]/i.test(line)) continue;
    const rest = line.replace(/^token surface[^:?]*[:?]/i, "").replace(/^[\s-]+/, "");
    const answer = rest.trim();
    if (answer) return answer;
  }
  return null;
}
// Only paths with a "/" after the first segment name a directory: a root-level file is not a module.
function topDirs(scope) {
  const dirs = new Set();
  for (const s of scope) {
    const p = String(s).replace(/\\/g, "/").replace(/^\.\//, "");
    const cut = p.indexOf("/");
    if (cut > 0) dirs.add(p.slice(0, cut));
  }
  return [...dirs];
}
function seniorFor(scope, adapter) {
  // A directory entry keeps its guarded meaning: `orchestrator/ops` counts
  // against `orchestrator/ops/**` through the trailing-slash probe, so a
  // normalised directory scope keeps its senior reason.
  const reasons = scope
    .filter((s) => matchAny(s, adapter.guarded_paths) || matchAny(`${s}/`, adapter.guarded_paths))
    .map((s) => `guarded path: ${s}`);
  return { required: reasons.length > 0, reasons };
}
// The Mandate's "## Scope" section (or a leading "**Scope:**" block), parsed back
// to its sentences so an open-ended grant can be detected. A "## Scope" heading
// runs to the next heading of the same or a higher level, so its sub-headings
// ("### May touch") and bold labels ("**Files:** …") stay inside it. A
// "**Scope:**" block runs to the next heading or bold label.
function scopeSection(md) {
  const lines = String(md).replace(/\r\n/g, "\n").split("\n");
  let start = -1;
  let level = 0; // 0: the "**Scope:**" form
  for (let i = 0; i < lines.length; i++) {
    const h = /^(#+)\s*scope\b/i.exec(lines[i]);
    if (h) { start = i; level = h[1].length; break; }
    if (/^\*\*scope/i.test(lines[i])) { start = i; break; }
  }
  if (start < 0) return "";
  const ends = (line) => {
    if (!level) return /^(#+|\*\*)/.test(line);
    const h = /^(#+)\s/.exec(line);
    return Boolean(h) && h[1].length <= level;
  };
  const end = lines.findIndex((l, i) => i > start && ends(l));
  return lines.slice(start, end < 0 ? lines.length : end).join("\n");
}
// Sentences of the Scope section that hand the worker a blank cheque. A grant is
// allowed only when the same sentence names exact paths and each of them is in
// `--scope`. A blank line or a list item starts a new block; a wrapped line
// continues the block it is in, so a sentence wrapped across lines stays whole.
// Each block is split on sentence-ending punctuation followed by whitespace, so
// path names like `bin/a.mjs` are not broken at their dot.
const OPEN_ENDED_SCOPE = ["any doc", "any file", "as needed", "any other", "wherever"];
function mandateScopeSentences(mand) {
  const blocks = [];
  let cur = [];
  for (const raw of scopeSection(mand).split("\n")) {
    const line = raw.trim();
    if (!line || /^([-*+]|\d+[.)])\s/.test(line) || /^(#+\s|\*\*)/.test(line)) {
      if (cur.length) blocks.push(cur.join(" "));
      cur = [];
    }
    if (line) cur.push(line);
  }
  if (cur.length) blocks.push(cur.join(" "));
  const sentences = [];
  for (const block of blocks) {
    for (const part of block.split(/(?<=[.!?])\s+/)) {
      const t = part.trim();
      if (t) sentences.push(t);
    }
  }
  return sentences;
}
// A grant phrase is negated when its clause (the text since the last ";" before
// it) carries a negation: "never edit any file outside X", "May not touch: … any
// other file" restrict the worker, they do not grant anything.
const NEGATION = /\b(never|do not|don't|may not|must not|cannot)\b|n't\b/;
function grantsOpenEnded(lower) {
  for (const phrase of OPEN_ENDED_SCOPE) {
    for (let i = lower.indexOf(phrase); i >= 0; i = lower.indexOf(phrase, i + 1)) {
      const before = lower.slice(0, i);
      const clause = before.slice(before.lastIndexOf(";") + 1);
      if (!NEGATION.test(clause)) return true;
    }
  }
  return false;
}
function mandateScopeIsOpenEnded(mand, scope) {
  for (const s of mandateScopeSentences(mand)) {
    if (!grantsOpenEnded(s.toLowerCase())) continue;
    // Allowed only when the sentence names exact paths and each is in --scope.
    const paths = s.split(/\s+/).map((t) => t.replace(/^["'`([]+|["'`.,;:)\]]+$/g, "")).filter((t) => t.includes("/") || /\.[A-Za-z0-9]+$/.test(t));
    if (paths.length > 0 && paths.every((p) => matchAny(p, scope))) continue;
    return s;
  }
  return null;
}

// Scope normalisation (used by `create` and `scope`): trim, turn `\` into
// `/`, strip a leading `./`, collapse repeated `/`, strip a trailing `/`.
// Blank entries (`a,,b`) are dropped, as before; duplicates collapse to
// first-seen order. A non-empty entry that normalises to nothing (`/`, `./`,
// `//`) is a Usage error naming the raw entry — there is no sanctioned
// spelling of "everything", so it must be said with real paths.
function normScope(list) {
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const t = String(raw ?? "").trim();
    if (!t) continue;
    let s = t.replace(/\\/g, "/");
    while (s.startsWith("./")) s = s.slice(2);
    s = s.replace(/\/{2,}/g, "/");
    if (s.endsWith("/")) s = s.slice(0, -1);
    if (!s) throw new Usage(`--scope entry "${t}" is empty after normalisation`);
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function cmdCreate(ctx) {
  const o = ctx.o;
  const id = o._[0];
  if (!id || !ID_RE.test(id)) throw new Usage(`bad id "${id ?? ""}" — must match ^[a-z0-9][a-z0-9-]{0,59}$`);
  const mandate = path.resolve(need(o, "mandate"));
  if (!isFile(mandate)) throw new Usage(`mandate not found: ${mandate}`);
  const scope = normScope(need(o, "scope").split(","));
  if (!scope.length) throw new Usage("--scope needs at least one path");
  const mand = fs.readFileSync(mandate, "utf8");
  // A scope entry on the hard deny list is never a worker's to edit, even when
  // `--scope` covers it.
  for (const s of scope) {
    if (matchAny(s, DENY)) throw new Refuse(`--scope entry is on the deny list: ${s}`);
  }
  // An open-ended Mandate Scope grant ("any doc", "any file", "as needed",
  // "any other", "wherever") is refused unless it names exact paths and each
  // of those paths is in --scope.
  const open = mandateScopeIsOpenEnded(mand, scope);
  if (open) throw new Refuse(`mandate scope is open-ended: "${open}"`);
  const blast = parseBlastRadius(mand);
  if (!blast.length) throw new Refuse("mandate has no blast-radius bullets");
  for (const b of blast) {
    if (!isUnchangedExpect(b.expect)) requireBlastTest(b, ctx.adapter);
  }
  warnBareCallers(blast);
  // The Atlas line is the Mandate's map answer; `no map` is an answer, silence is not (atlas-m1).
  if (!parseAtlasRefs(mand)) throw new Refuse('mandate has no Atlas line ("Atlas refs consulted / updated?" — write "no map" when the repo has none)');
  // Token surface: the Mandate states its token surface up front; `none` is an answer, silence is refused.
  if (!parseTokenSurface(mand)) throw new Refuse('mandate has no Token surface line ("Token surface: none | <surfaces + budget>")');
  const want = one(o, "expect-epoch");
  if (want !== undefined && !/^\d+$/.test(want)) throw new Usage("--expect-epoch must be an integer");
  if (want !== undefined && want !== "0") throw new Conflict(`a new ticket is epoch 0, not ${want}`);
  return withGlobalLock(ctx.root, () => {
    if (fs.existsSync(ticketPath(ctx.root, id))) throw new Refuse(`ticket ${id} already exists`);
    const triggers = new Set(o["egm-trigger"] || []);
    if (scope.some((s) => matchAny(s, ctx.adapter.egm_paths))) triggers.add("data-model");
    if (topDirs(scope).length > 3) triggers.add("many-modules");
    const at = now();
    const t = {
      schema: 1,
      id,
      title: one(o, "title") || id,
      stage: STAGE.create.to,
      epoch: 0,
      mandate_path: mandate,
      scope,
      blast_radius: blast,
      egm: {
        required: triggers.size > 0,
        triggers: [...triggers],
        status: "pending",
        reason: null,
        report_path: null,
        report_sha256: null,
        by: null,
        at: null,
      },
      worktree: null,
      base_sha: null,
      assignment: null,
      rounds: [],
      senior: seniorFor(scope, ctx.adapter),
      signoffs: [],
      gates: [],
      blocked: null,
      closed: null,
      history: [{ at, cmd: "create", from: null, to: STAGE.create.to, by: one(o, "owner") || null, note: null }],
      created: at,
      updated: at,
    };
    validateTicket(t, id);
    atomicWrite(ctx.root, id, t);
    return t;
  });
}

// ---------- egm approve | waive | reopen (a new ticket starts pending; claim needs approve or waive)
function cmdEgm(ctx) {
  const o = ctx.o;
  const [id, sub] = o._;
  if (!id || !sub) throw new Usage("egm needs <id> approve|waive|reopen");
  if (sub === "reopen") {
    const owner = need(o, "owner");
    const trigger = need(o, "trigger");
    return write(ctx, id, o, "egm reopen", (t) => {
      assertFrom("egm reopen", t);
      if (t.assignment?.owner !== owner) {
        throw new Refuse(`ticket ${id} is owned by ${t.assignment?.owner ?? "nobody"}`);
      }
      t.egm.triggers = [...new Set([...t.egm.triggers, trigger])];
      Object.assign(t.egm, {
        required: true,
        status: "pending",
        reason: null,
        report_path: null,
        report_sha256: null,
        by: owner,
        at: now(),
      });
      t.stage = STAGE["egm reopen"].to;
      t.assignment = null;
      t.blocked = null;
    }, true);
  }
  if (sub !== "approve" && sub !== "waive") throw new Usage(`unknown egm action "${sub}"`);
  const by = need(o, "by");
  return write(ctx, id, o, `egm ${sub}`, (t) => {
    assertFrom(`egm ${sub}`, t); // approve/waive are queued-only, like every unlisted pair
    if (t.egm.status !== "pending") throw new Refuse(`egm is already ${t.egm.status}`);
    if (sub === "approve") {
      const report = path.resolve(need(o, "report"));
      if (!isFile(report)) throw new Usage(`report not found: ${report}`);
      Object.assign(t.egm, {
        status: "approved",
        report_path: report,
        report_sha256: sha256(report),
        reason: null,
        by,
        at: now(),
      });
      return;
    }
    if (t.egm.required) throw new Refuse(`egm is required for ${id} — waive is not allowed`);
    const reason = text(o, "reason");
    if (reason.length < 20) throw new Refuse("waive needs --reason of at least 20 characters");
    Object.assign(t.egm, {
      status: "waived",
      reason,
      report_path: null,
      report_sha256: null,
      by,
      at: now(),
    });
  });
}

// ---------- claim / heartbeat / release
// A session recorded before the claim (the dispatcher knows it first) survives the claim and a reopen.
const keepSession = (t) => (t.assignment?.session ? { session: t.assignment.session } : {});
function cmdClaim(ctx, id) {
  const o = ctx.o;
  const owner = need(o, "owner");
  const harness = need(o, "harness");
  if (!["claude", "opencode", "codex"].includes(harness)) throw new Usage("--harness must be claude or opencode or codex");
  if (harness === "codex") codexOwner(ctx, owner);
  const wt = path.resolve(need(o, "worktree"));
  if (!isDir(wt)) throw new Usage(`--worktree does not exist: ${wt}`);
  const here = commonDir(ctx.root);
  const there = commonDir(wt);
  if (!there || norm(there) !== norm(here)) {
    throw new Refuse(`--worktree is not a worktree of this repo: ${wt}`);
  }
  const base = tryGit(ctx.root, ["rev-parse", ctx.adapter.base]);
  if (!base) throw new Refuse(`adapter.base does not resolve: ${ctx.adapter.base}`);
  // base_sha keep rule: read the current base_sha outside the global lock so the git
  // ancestor check never holds it; apply the decision inside write() below.
  let keepBase = base;
  try {
    const cur = readTicket(ctx.root, id);
    const oldBase = typeof cur.base_sha === "string" && cur.base_sha ? cur.base_sha : null;
    keepBase = oldBase && isAncestor(wt, oldBase, "HEAD") ? oldBase : base;
  } catch {
    keepBase = base;
  }
  return write(ctx, id, o, "claim", (t) => {
    assertFrom("claim", t);
    if (t.egm.status === "pending") {
      throw new Refuse(`egm is pending — approve or waive it before claiming ${id}`);
    }
    checkClaim(ctx, t, owner, harness);
    takeTicketLock(ctx, id, owner, harness);
    t.stage = STAGE.claim.to;
    t.worktree = wt;
    // Keep an ancestor base_sha; otherwise replace from adapter.base (first claims unchanged).
    t.base_sha = keepBase;
    t.assignment = { owner, harness, since: now(), missed_sweeps: 0, worker: null, ...(harness === "codex" ? { session: owner } : keepSession(t)) };
  });
}
function cmdHeartbeat(ctx, id) {
  const owner = need(ctx.o, "owner");
  return withGlobalLock(ctx.root, () => {
    const t = readTicket(ctx.root, id);
    checkEpoch(t, ctx.o);
    const cur = readLock(ctx.root, id);
    if (!cur) throw new Refuse(`ticket ${id} has no lock to heartbeat`);
    if (t.assignment?.harness === "codex" && ctx.codexOwner !== owner) throw new Refuse("Codex owner verification required");
    if (cur.owner !== owner) throw new Refuse(`ticket ${id} is locked by ${cur.owner}, not ${owner}`);
    writeJson(path.join(lockPath(ctx.root, id), "owner.json"), { ...cur, heartbeat: now() });
    return t; // lock file only: no ticket write, no history entry
  });
}
function cmdRelease(ctx, id) {
  const o = ctx.o;
  const force = o.force === true;
  const owner = one(o, "owner");
  const note = text(o, "note");
  if (!force && !owner) throw new Usage("--owner is required (or --force --by human --note)");
  if (force && !note) throw new Usage("--force needs --note");
  if (force && one(o, "by") !== "human") throw new Usage("--force needs --by human");
  return write(ctx, id, o, force ? "release --force" : "release", (t) => {
    assertFrom("release", t);
    if (!force) {
      if (t.assignment?.owner !== owner) {
        throw new Refuse(`ticket ${id} is owned by ${t.assignment?.owner ?? "nobody"}, not ${owner}`);
      }
    } else if (note.length < 10) {
      throw new Refuse("--force needs --note of at least 10 characters");
    }
    t.stage = STAGE.release.to;
    t.assignment = null;
  }, true);
}

// ---------- fail / unblock
function cmdFail(ctx, id) {
  if (!text(ctx.o, "note")) throw new Usage("--note is required");
  return write(ctx, id, ctx.o, "fail", (t) => {
    assertFrom("fail", t);
    t.stage = STAGE.fail.to;
    t.assignment = null;
  }, true);
}
function cmdUnblock(ctx, id) {
  if (need(ctx.o, "by") !== "human") throw new Usage("unblock needs --by human");
  const note = text(ctx.o, "note");
  if (!note) throw new Usage("--note is required");
  if (note.length < 10) throw new Refuse("unblock needs --note of at least 10 characters");
  return write(ctx, id, ctx.o, "unblock", (t) => {
    assertFrom("unblock", t);
    if (readLock(ctx.root, id)) throw new Refuse(`ticket ${id} still has a lock — release it first`);
    t.stage = STAGE.unblock.to;
    t.assignment = null;
    t.blocked = null;
  });
}

// ---------- extend: owner-granted extra counted rounds (human-only, like unblock/close)
// Allowed from `working` (stays working, never touches the lock or assignment) and from
// `blocked`/`rounds_exhausted` (-> queued: assignment = null, blocked = null, lock dropped;
// claim re-takes the lock, then attach works). Any other stage or blocked reason is refused,
// naming it. EXTEND_CAP counts ALL extensions on the ticket (per ticket, not per lap).
function cmdExtend(ctx, id) {
  const o = ctx.o;
  if (one(o, "by") !== "human") throw new Usage("extend needs --by human");
  const roundsText = one(o, "rounds");
  if (roundsText === undefined) throw new Usage("--rounds 1|2 is required");
  const rounds = Number(roundsText);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 2) throw new Refuse("--rounds must be 1 or 2");
  const note = text(o, "note");
  if (!note) throw new Usage("--note is required");
  if (note.length < 20) throw new Refuse("extend needs --note of at least 20 characters");
  return write(ctx, id, o, "extend", (t) => {
    assertFrom("extend", t);
    const stage = t.stage;
    if (stage === "blocked") {
      if (t.blocked == null || t.blocked.reason !== "rounds_exhausted") {
        throw new Refuse(`extend from blocked needs reason rounds_exhausted, ticket is blocked: ${t.blocked ? t.blocked.reason : "n/a"}`);
      }
      if (readLock(ctx.root, id)) throw new Refuse(`ticket ${id} still has a lock — release it first`);
      t.stage = "queued";
      t.assignment = null;
      t.blocked = null;
    } else if (stage === "working") {
      // stays working: never touches the lock or assignment
    } else {
      throw new Refuse(`extend needs stage working or blocked, ticket is ${stage}`);
    }
    const already = Array.isArray(t.extensions) ? t.extensions.length : 0;
    if (already >= EXTEND_CAP) throw new Refuse(`ticket ${id} already has ${EXTEND_CAP} extensions — spend is bounded`);
    const lap = lapIndex(t);
    if (!isArr(t.extensions)) t.extensions = [];
    t.extensions.push({ rounds, by: "human", note: String(note).trim().slice(0, 200), at: now(), after_round: t.rounds.length, lap });
    if (stage === "working") t.blocked = null;
  });
}

// ---------- close (phase 2 terminal exit, human-only)
// A ticket that landed another way (desk ff-merge, superseded, abandoned) ends here instead of shipping or
// failing. `--by human` and `--note` ≥ 10 chars follow the unblock rule; `--sha` must resolve and be an
// ancestor of `adapter.base` (e.g. origin/main) or of the local branch with base's last segment (main) — a
// local ff-merge not yet pushed to the base is accepted via the local branch. Refused (exit 1, nothing
// written) from shipped/failed/closed, and for an unknown or unreachable sha, naming the sha and both refs.
function cmdClose(ctx, id) {
  const o = ctx.o;
  if (one(o, "by") !== "human") throw new Usage("close needs --by human");
  const note = text(o, "note");
  if (!note) throw new Usage("--note is required");
  if (note.length < 10) throw new Refuse("close needs --note of at least 10 characters");
  const sha = String(need(o, "sha"));
  return write(ctx, id, ctx.o, "close", (t) => {
    assertFrom("close", t);
    const full = tryGit(ctx.root, ["rev-parse", "--verify", `${sha}^{commit}`]);
    if (!full) throw new Refuse(`close: sha ${sha} does not resolve`);
    const base = ctx.adapter.base;
    const baseRev = tryGit(ctx.root, ["rev-parse", "--verify", base]);
    const last = base.split("/").pop();
    const localRev = last === base ? null : tryGit(ctx.root, ["rev-parse", "--verify", `refs/heads/${last}`]);
    const reached = (baseRev && isAncestor(ctx.root, full, baseRev)) || (localRev && isAncestor(ctx.root, full, localRev));
    if (!reached) {
      const where = [];
      if (baseRev) where.push(`${base} (${baseRev})`); else where.push(base);
      if (localRev) where.push(`${last} (${localRev})`);
      throw new Refuse(`close: sha ${sha} is not an ancestor of ${where.join(" or ")}`);
    }
    t.stage = STAGE.close.to;
    t.closed = { sha: full, by: "human", note, at: now() };
    t.assignment = null;
  }, true);
}

// ---------- round / signoff / gates / ready / verify / shipped (phase 2)
// A done round: the critic is re-gated by the board from `--findings`; the receipt's own gate is never trusted.
function doneRoundCritic(o, findingsText) {
  const receiptArg = o["critic-receipt"] === undefined ? null : path.resolve(one(o, "critic-receipt"));
  const native = o["native-critic"] === undefined ? null : text(o, "native-critic");
  if (Boolean(receiptArg) === Boolean(native)) {
    throw new Usage("a done round takes exactly one of --critic-receipt or --native-critic");
  }
  const findingsSha = sha256(path.resolve(need(o, "findings")));
  if (receiptArg) {
    const cr = readReceipt(receiptArg, "critic receipt");
    const f = criticFree(cr.agent, cr.model);
    const g = gate(findingsText, { free: f.free });
    return {
      source: "receipt",
      alias: isStr(cr.agent) ? cr.agent : null,
      model: f.model,
      provider: receiptProvider(cr),
      free: f.free,
      free_source: f.free_source,
      critic_verdict: g.critic,
      effective: g.effective,
      reasons: g.reasons,
      findings_sha256: findingsSha,
      receipt_sha256: sha256(receiptArg),
    };
  }
  if (!["sonnet", "haiku", "opus"].includes(native)) throw new Usage("--native-critic must be sonnet, haiku or opus");
  // A native Claude Code subagent has no receipt and no free tier: it is a paid review by construction.
  const g = gate(findingsText, { free: false });
  return {
    source: "native",
    alias: native,
    model: native,
    free: false,
    free_source: `native:${native}`,
    critic_verdict: g.critic,
    effective: g.effective,
    reasons: g.reasons,
    findings_sha256: findingsSha,
    receipt_sha256: null,
  };
}
// Codex is session driven. Verify the coordinator before entering the global
// board lock. Only the same assignment may consume that check under the lock.
function codexOwner(ctx, owner) {
  try { assertCodexOwner(owner, ctx.root); }
  catch (e) { throw new Refuse(`Codex owner: ${e.message}`); }
  ctx.codexOwner = owner;
}

function checkClaim(ctx, t, owner, harness) {
  const stream = readStream(t.id);
  if (harness !== "codex") {
    if (stream?.held_by === "codex" && streamInScope(stream, ctx.root)) {
      throw new Refuse("release the Codex stream before changing harness");
    }
    return;
  }
  if (ctx.codexOwner !== owner || (t.assignment?.session && t.assignment.session !== owner)) {
    throw new Refuse("Codex claim conflicts with the assigned desktop session");
  }
  if (!streamInScope(stream, ctx.root) || stream.held_by !== "codex" || stream.held_session !== owner) {
    throw new Refuse("claim the matching Codex stream first");
  }
}

function codexJob(ctx, t, session, role, sha) {
  needOwner(t, need(ctx.o, "owner"));
  if (t.assignment.harness !== "codex" || ctx.codexOwner !== t.assignment.owner || t.assignment.owner === session) {
    throw new Refuse("Codex evidence requires an independent job under a Codex assignment");
  }
  try {
    return codexEvidence({ session, role, sha, ticket: t.id, owner: t.assignment.owner,
      since: t.assignment.since, repo: fs.realpathSync(ctx.root), worktree: fs.realpathSync(needWorktree(t)) });
  } catch (e) { throw new Refuse(`Codex ${role}: ${e.message}`); }
}

function cmdCodexReceipt(ctx, id) {
  const { root, o } = ctx;
  const t = readTicket(root, id);
  checkEpoch(t, o);
  assertFrom("round", t);
  const sha = headOf(needWorktree(t));
  const role = need(o, "role");
  if (!["worker", "critic"].includes(role)) throw new Usage("--role must be worker or critic");
  const artifact = path.resolve(need(o, "artifact"));
  const receiptFile = path.resolve(need(o, "out"));
  const { receipt, body } = codexJob(ctx, t, need(o, "session"), role, sha);
  if (readTicket(root, id).epoch !== t.epoch || headOf(t.worktree) !== sha) {
    throw new Conflict("assignment or HEAD changed during receipt export");
  }
  if (artifact === receiptFile || fs.existsSync(artifact) || fs.existsSync(receiptFile)) {
    throw new Refuse("Codex export requires two fresh file paths");
  }
  fs.writeFileSync(artifact, body, { flag: "wx", mode: 0o600 });
  fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  return { artifact, receipt: receiptFile, role, sha };
}

// The export is a locator, never authority. Reconstruct both receipts and
// compare the exact files again inside write() after the slow RPCs finish.
function codexRound(ctx, t) {
  const o = ctx.o;
  if (o["native-critic"] !== undefined) throw new Refuse("Codex rounds require two verified receipts");
  const reviewedArg = need(o, "reviewed-sha");
  if (headOf(needWorktree(t)) !== reviewedArg) throw new Refuse("Codex review is not at HEAD");
  const files = [];
  function verify(role, artifact) {
    const file = path.resolve(need(o, role + "-receipt"));
    const payload = fs.readFileSync(file);
    const { session } = JSON.parse(payload);
    const { receipt, body } = codexJob(ctx, t, session, role, reviewedArg);
    if (!payload.equals(Buffer.from(JSON.stringify(receipt, null, 2) + "\n"))) {
      throw new Refuse(`Codex ${role} receipt mismatch`);
    }
    const digest = crypto.createHash("sha256").update(payload).digest("hex");
    files.push([file, digest], [path.resolve(need(o, artifact)), receipt.sha256]);
    return { proof: { ...receipt, receipt_sha256: digest }, body };
  }
  const worker = verify("worker", "report").proof;
  const { proof, body: findingsText } = verify("critic", "findings");
  if (worker.session === proof.session || worker.turn === proof.turn) throw new Refuse("Codex roles must be independent");
  const g = gate(findingsText, { free: true });
  const critic = { ...proof, alias: "codex", free: true, free_source: "codex:advisory",
    critic_verdict: g.critic, effective: g.effective, reasons: g.reasons, findings_sha256: proof.sha256 };
  return {
    worker: { ...worker, outcome: "done", agent: "codex" }, critic, reviewedArg, findingsText,
    findingsSha: proof.sha256, cost: null, done: true,
    recheck(current) {
      if (current.epoch !== t.epoch) throw new Conflict("ticket changed during Codex verification");
      if (headOf(current.worktree) !== reviewedArg) throw new Refuse("HEAD changed during Codex verification");
      for (const [file, hash] of files) {
        if (sha256(file) !== hash) throw new Refuse("Codex receipt or artifact changed");
      }
      if (current.rounds.some(r => r.worker?.session === worker.session || r.critic?.session === proof.session)) {
        throw new Refuse("Codex job already recorded");
      }
    },
  };
}

function legacyRound(o) {
  const workerPath = path.resolve(need(o, "worker-receipt"));
  const wr = readReceipt(workerPath, "worker receipt");
  const outcome = workerOutcome(wr);
  const done = outcome === "done";
  const worker = {
    outcome,
    agent: isStr(wr.agent) ? wr.agent : null,
    model: isStr(wr.model) ? wr.model : null,
    receipt_sha256: sha256(workerPath),
  };
  // The cost of the run is the whole session tree when oc-worker could read it, else the run's own cost.
  const cost = Number(Number(wr.tree?.total_cost ?? wr.cost ?? 0).toFixed(6));
  let critic = null;
  let findingsText = "";
  let reviewedArg = null;
  if (done) {
    findingsText = (() => {
      const p = path.resolve(need(o, "findings"));
      if (!isFile(p)) throw new Usage(`findings not found: ${p}`);
      return fs.readFileSync(p, "utf8");
    })();
    reviewedArg = String(need(o, "reviewed-sha"));
    critic = doneRoundCritic(o, findingsText);
  } else if (o.findings !== undefined) {
    // B4: only a done round has findings. Refusing this keeps a blocked/timeout round from looking reviewed.
    throw new Usage("--findings is only accepted when the worker outcome is done");
  }
  // The findings bytes the idempotent-round rule compares: same (reviewed_sha, findings sha256) as a counted
  // round is the same review recorded twice. Computed here (cmdRound scope), not in the write callback, so the
  // read happens once even though doneRoundCritic hashes the same file for the stored round.
  const findingsSha = done ? sha256(path.resolve(need(o, "findings"))) : null;

  return { worker, critic, reviewedArg, findingsText, findingsSha, cost, done, outcome, wr };
}

function cmdRound(ctx, id) {
  const o = ctx.o;
  const owner = need(o, "owner");
  const first = readTicket(ctx.root, id);
  const native = first.assignment?.harness === "codex";
  const review = native ? codexRound(ctx, first) : legacyRound(o);
  const { worker, critic, reviewedArg, findingsText, findingsSha, cost, done, outcome, wr } = review;
  return write(ctx, id, o, "round", (t) => {
    assertFrom("round", t);
    needOwner(t, owner);
    const wt = needWorktree(t);
    if (native !== (t.assignment.harness === "codex")) throw new Conflict("executor changed during review");
    review.recheck?.(t);
    const head = headOf(wt);
    // The cap is per lap: a `reopen` starts a new one after the round it was reopened at (rounds are never reset).
    const floor = isArr(t.reopens) && t.reopens.length ? t.reopens[t.reopens.length - 1].after_round : 0;
    const counted = t.rounds.filter((r) => r.counted && r.n > floor).length;

    if (done) {
      // An INVALID findings file is paperwork, not a review — no VERDICT line or no BLAST RADIUS entries means the
      // critic's reply cannot be trusted at all. Refuse it before the round cap so it never burns a counted round and
      // never blocks the ticket (a refused INVALID must never reach rounds_exhausted). It is also placed before the
      // scope fence: you cannot meaningfully fence a diff against a malformed review, so fix the paperwork first
      // (save the critic's reply verbatim to the findings file and re-run `round`; if the critic's own reply lacks
      // the section, re-run the critic). If the same round also leaves `--scope`, revert that file instead — the
      // fence would reject the diff anyway, so re-running the critic would be wasted work.
      if (critic.effective === "INVALID") {
        throw new Refuse(
          `findings gate INVALID — ${critic.reasons.join("; ")} — save the critic's reply verbatim to the findings file and re-run round; if the critic's own reply lacks the section, re-run the critic`,
        );
      }
      // Idempotent re-record: the desk and the orchestrator may both record the same review (the desk's
      // has(reviewed_sha) pre-check is the fast path; this is the authority). A counted round with the same
      // reviewed_sha and the same findings sha256 is the same review recorded twice: succeed with no new
      // round, no signoff invalidation and no cap check, printing the ticket unchanged. A new round for the
      // same sha carries new findings (a new review), so it still counts.
      const dup = t.rounds.find((r) => r.counted && r.reviewed_sha === reviewedArg && r.critic?.findings_sha256 === findingsSha);
      // Codex replays are keyed by verified job identity in recheck().
      // Fresh jobs can legitimately return identical text after a reopen.
      if (!native && dup) return;
      const cap = roundCap(t);
      if (counted >= cap) {
        // A listed transition (working -> blocked), so this succeeds and prints the blocked ticket. The round is
        // not recorded: the round past the cap is exactly the evidence the cap exists to stop.
        blockTicket(t, "rounds_exhausted", `${counted} counted rounds already — round ${counted + 1} is over the cap of ${cap}`);
        return DROP;
      }
      if (reviewedArg !== head) throw new Refuse(`--reviewed-sha ${reviewedArg} is not HEAD ${head}`);
      // Scope fence: a round whose diff leaves the ticket's `--scope` or touches
      // the deny list is recorded as CHANGES_REQUESTED, even when the critic
      // approved. The round still counts (a critic APPROVED cannot override it).
      let roundCritic = critic;
      if (t.base_sha) {
        const fence = checkScope({ repo: wt, base: t.base_sha, sha: head, scope: t.scope, baseRef: ctx.adapter.base });
        if (!fence.ok) {
          const reasons = [];
          for (const p of fence.outOfScope) reasons.push(`out of scope: ${p}`);
          for (const p of fence.denied) reasons.push(`denied path: ${p}`);
          if (!reasons.length) reasons.push(`scope check failed: ${fence.error ?? "the diff could not be computed"}`);
          roundCritic = {
            ...(native ? critic : {}),
            source: "scope",
            // The fence replaces the critic with a scope review, but keeps the original source so
            // the desk can still recognise a round the session ran natively (fenced_source: "native").
            fenced_source: critic.source,
            alias: null,
            model: null,
            free: false,
            free_source: "scope-check",
            critic_verdict: critic.critic_verdict,
            effective: "CHANGES_REQUESTED",
            reasons,
            findings_sha256: critic.findings_sha256,
            receipt_sha256: critic.receipt_sha256,
          };
        }
      }
      const round = {
        n: t.rounds.length + 1,
        at: now(),
        counted: true,
        worker,
        ...(native ? { report: path.resolve(need(o, "report")), assigned_at: t.assignment.since } : {}),
        critic: roundCritic,
        reviewed_sha: head,
        // The absolute findings path whose text the board hashed at ~:1049 — desk.mjs
        // findingsRecorded() matches a critic replay against it. Non-done rounds take no
        // --findings and record no field here.
        findings: path.resolve(need(o, "findings")),
        cost,
        senior_needed: false,
      };
      t.rounds.push(round);
      // A new review of new work invalidates every earlier signoff; `invalidated_by` names the round that did it.
      for (const s of t.signoffs) if (s.invalidated_by == null) s.invalidated_by = round.n;
      t.senior = recomputeSenior(t, ctx.adapter, wt, findingsText);
      round.senior_needed = t.senior.required;
      return;
    }

    // The three blocking outcomes record no round: the design says "appends" only for an uncounted 1st/2nd, and
    // evidence of a run nobody may retry belongs in `blocked`, not in the round list a reviewer reads.
    if (outcome === "blocked_question") {
      blockTicket(t, "worker_question", workerStatusLine(wr));
      return DROP;
    }
    if (outcome === "no_pool") {
      blockTicket(t, "no_pool", (wr.errors || [])[0] || "oc-worker found no healthy pool");
      return DROP;
    }
    // timeout | no_output | error: recorded uncounted, so the orchestrator may retry — twice in a row, then a human.
    if (trailingUncounted(t.rounds) >= 2) {
      blockTicket(t, "manual", `3rd consecutive uncounted round (${outcome})`);
      return DROP;
    }
    const round = {
      n: t.rounds.length + 1,
      at: now(),
      counted: false,
      worker,
      critic: null,
      reviewed_sha: null, // nothing was reviewed: an uncounted round never invalidates a signoff
      cost,
      senior_needed: false,
    };
    t.rounds.push(round);
    // No findings means no critic answer to recompute from: an uncounted round must not erase a "SENIOR_REVIEW:
    // needed" the last real review asked for. The next counted round recomputes from the whole diff again.
    round.senior_needed = t.senior.required;
  });
}

// A senior reply is a review like any other except that it is never free. An APPROVED reply becomes a signoff; any
// other paid reply is recorded as the ticket's one senior pass without a signoff (verdict "CHANGES_REQUESTED").
function seniorSignoff(o) {
  const findingsPath = path.resolve(need(o, "findings"));
  if (!isFile(findingsPath)) throw new Usage(`findings not found: ${findingsPath}`);
  const receiptArg = o.receipt === undefined ? null : path.resolve(one(o, "receipt"));
  const native = o.native === undefined ? null : text(o, "native");
  if (Boolean(receiptArg) === Boolean(native)) {
    throw new Usage("--by senior needs exactly one of --receipt or --native");
  }
  let proof;
  if (native && !["haiku", "sonnet", "opus", "fable"].includes(native)) throw new Usage("unsupported native senior alias");
  if (native) proof = { model: native, free: false, free_source: `native:${native}` };
  else {
    const receipt = readReceipt(receiptArg, "senior receipt");
    const f = criticFree(receipt.agent, receipt.model);
    // A senior signoff is the shipping-policy guard: a free one would let the free-review loophole back in.
    if (f.free) throw new Refuse(`a senior signoff must be a paid review, not ${f.free_source}`);
    proof = { model: f.model, free: f.free, free_source: f.free_source };
  }
  const g = gate(fs.readFileSync(findingsPath, "utf8"), { free: false });
  const approved = String(g.effective).startsWith("APPROVED");
  const why = g.reasons.length ? ` (${g.reasons.join("; ")})` : "";
  return { ...proof, approved, verdict: approved ? "APPROVED" : String(g.effective || "CHANGES_REQUESTED"), why };
}
// The ticket's recorded senior passes. Tickets from before `senior_passes` existed count their senior signoffs.
function seniorPasses(t) {
  if (isArr(t.senior_passes)) return t.senior_passes;
  return t.signoffs.filter((s) => s.by === "senior" && s.free === false).map((s) => ({ verdict: "APPROVED", model: s.model, reviewed_sha: s.reviewed_sha, reasons: [], at: s.at }));
}
function requireCodexApproval(t, head) {
  if (t.assignment?.harness !== "codex") return;
  const latest = t.rounds.at(-1);
  if (latest?.critic?.source !== "codex" || latest.reviewed_sha !== head ||
      latest.critic.owner !== t.assignment.owner || latest.assigned_at !== t.assignment.since ||
      !latest.critic.effective.startsWith("APPROVED")) {
    throw new Refuse("Codex signoff needs verified approval at HEAD under the current assignment");
  }
}

function cmdSignoff(ctx, id) {
  const o = ctx.o;
  const by = need(o, "by");
  if (!["critic", "senior", "human"].includes(by)) throw new Usage("--by must be critic, senior or human");
  const owner = by === "human" ? null : need(o, "owner"); // a human sign-off belongs to no ticket owner
  const senior = by === "senior" ? seniorSignoff(o) : null;
  const override = by === "senior" ? text(o, "override") : "";
  if (override && override.length < 20) throw new Usage("--override needs a reason of at least 20 characters");
  if (by !== "senior" && o.override !== undefined) throw new Usage("--override is only for --by senior");

  const out = write(ctx, id, o, "signoff", (t) => {
    assertFrom("signoff", t);
    if (by !== "human") needOwner(t, owner);
    if (!t.rounds.length) throw new Refuse(`signoff needs at least one round`);
    const wt = needWorktree(t);
    if (t.assignment?.harness === "codex") {
      if (by === "senior") throw new Refuse("native Codex senior evidence is unsupported");
      requireCodexApproval(t, headOf(wt));
    }
    let s;
    if (by === "critic") {
      // The latest counted round is the review being endorsed; an uncounted one reviewed nothing.
      const r = [...t.rounds].reverse().find((x) => x.counted);
      if (!r) throw new Refuse("signoff --by critic needs a counted round");
      const verdict = String(r.critic?.effective ?? "MISSING");
      if (!verdict.startsWith("APPROVED")) throw new Refuse(`the latest counted round is ${verdict}, not APPROVED`);
      s = {
        model: r.critic.model,
        provider: r.critic.source === "receipt" ? r.critic.provider ?? null : null,
        receipt_sha256: r.critic.receipt_sha256,
        free: r.critic.free,
        free_source: r.critic.free_source,
        reviewed_sha: r.reviewed_sha,
      };
    } else if (by === "senior") {
      // One senior pass per ticket (owner rule 2026-12-11): re-running the senior after fix rounds is what drained
      // the Fable budget. The critic verifies the fixes; `ready` carries the pass.
      const prior = seniorPasses(t);
      if (prior.length && !override) {
        const p = prior[prior.length - 1];
        throw new Refuse(
          `senior already ran on this ticket (${p.verdict} at ${p.reviewed_sha ?? "?"}, ${p.at}) — one senior pass per ticket; ` +
            `let the critic verify the fixes and run ready, or pass --override "<reason>" (owner decision)`,
        );
      }
      const pass = { verdict: senior.verdict, model: senior.model, reviewed_sha: headOf(wt), reasons: [...t.senior.reasons], at: now() };
      if (override) pass.override = override;
      t.senior_passes = [...prior, pass];
      if (!senior.approved) return; // recorded as the pass; no signoff
      s = { model: senior.model, free: senior.free, free_source: senior.free_source, reviewed_sha: pass.reviewed_sha };
    } else {
      s = { model: null, free: false, free_source: null, reviewed_sha: headOf(wt) };
    }
    t.signoffs.push({ by, ...s, at: now(), invalidated_by: null });
  });
  if (senior && !senior.approved) {
    process.stderr.write(
      `board: senior ${senior.verdict}${senior.why} recorded as ${id}'s one senior pass — no signoff. ` +
        `Fix the blockers, have the critic verify them (round + signoff --by critic), then ready; do not re-run the senior.\n`,
    );
  }
  return out;
}

// Live descendants of one pid, read-only via `ps` (never throws; off Linux or when `ps`
// fails it falls back to the root pid alone). The command line is never used to match.
function gateTreePids(rootPid) {
  try {
    const out = execFileSync("ps", ["-eo", "pid=,ppid="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 20_000,
    });
    const kids = new Map();
    for (const line of String(out).split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(\d+)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      if (!kids.has(ppid)) kids.set(ppid, []);
      kids.get(ppid).push(pid);
    }
    const seen = new Set([rootPid]);
    const queue = [rootPid];
    while (queue.length) {
      for (const c of kids.get(queue.shift()) || []) {
        if (!seen.has(c)) {
          seen.add(c);
          queue.push(c);
        }
      }
    }
    return seen;
  } catch {
    return new Set([rootPid]);
  }
}

// Run one gate argv with the lock-aware deadline. Resolves { exit } after writing the log:
// stdout+stderr plus `board: gate timed out after <S> s` (counted budget) and, when the gate
// spent any whole-or-rounded second queued on the suite lock, `board: gate waited <N> s on the
// suite lock (not counted)`. 124 = timed out (counted budget, or the lock-wait cap), 127 = never ran.
function runGate(argv, cwd, logPath, budgetMs) {
  return new Promise((resolve) => {
    const pollMs = GATE_POLL_MS;
    const maxWaitMs = GATE_LOCK_WAIT_MAX_MS;
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        encoding: "utf8",
        shell: false, // argv only: a gate is never handed to a shell
        detached: process.platform !== "win32", // its own process group, so a timeout kills the group
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (e) {
      const note = `\nboard: gate could not start: ${e.message}\n`;
      fs.writeFileSync(logPath, note);
      resolve({ exit: 127 });
      return;
    }
    const MAX = 16 * 1024 * 1024;
    let out = "";
    let err = "";
    child.stdout?.on("data", (d) => {
      if (out.length < MAX) out += String(d).slice(0, MAX - out.length);
    });
    child.stderr?.on("data", (d) => {
      if (err.length < MAX) err += String(d).slice(0, MAX - err.length);
    });
    let countedMs = 0;
    let waitMs = 0;
    let last = Date.now();
    let done = false;
    let timedOut = false;
    let spawnError = null;
    const finish = (exit) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      const output = out + err;
      const waitedS = Math.round(waitMs / 1000);
      let note = "";
      if (spawnError) note += `\nboard: gate could not start: ${spawnError.message}\n`;
      else if (timedOut) note += `\nboard: gate timed out after ${Math.round(budgetMs / 1000)} s\n`;
      if (waitedS > 0) note += `\nboard: gate waited ${waitedS} s on the suite lock (not counted)\n`;
      fs.writeFileSync(logPath, output + note);
      resolve({ exit });
    };
    // Timeout kill = the gate's process group, never by name. On Windows the child alone.
    const killGroup = (sig) => {
      if (process.platform === "win32") {
        try {
          child.kill(sig);
        } catch {}
        return;
      }
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {}
      }
    };
    child.on("error", (e) => {
      spawnError = e;
    });
    child.on("close", (code) => {
      // A gate that never started (ENOENT, EACCES) is a broken adapter, not a slow gate: 127.
      if (spawnError) finish(127);
      else if (timedOut) finish(124);
      else finish(code ?? 1);
    });
    const timer = setInterval(() => {
      if (done) return;
      const nowMs = Date.now();
      const elapsed = nowMs - last;
      last = nowMs;
      let waiting = false;
      try {
        if (child.pid) waiting = suiteLockState(gateTreePids(child.pid))?.state === "waiting";
      } catch {
        waiting = false;
      }
      if (waiting) waitMs += elapsed;
      else countedMs += elapsed;
      if (countedMs >= budgetMs || waitMs > maxWaitMs) {
        timedOut = true;
        clearInterval(timer);
        killGroup("SIGTERM");
        setTimeout(() => {
          if (!done) killGroup("SIGKILL");
        }, 10_000).unref?.();
      }
    }, pollMs);
    timer.unref?.();
  });
}

async function cmdGates(ctx, id) {
  const o = ctx.o;
  const owner = need(o, "owner");
  // Validate before the (possibly slow) run; the write below re-checks under the lock.
  const first = readTicket(ctx.root, id);
  assertFrom("gates", first);
  needOwner(first, owner);
  const wt = needWorktree(first);
  // Gates measure a commit: a dirty tree would let a gate pass on code that is not in the sha being signed off.
  const dirty = dirtyLines(wt);
  if (dirty.length) throw new Refuse(`worktree is dirty (${dirty[0]}) — gates run on a clean worktree only`);
  const sha = headOf(wt);
  const results = [];
  for (const [i, argv] of ctx.adapter.gates.entries()) {
    const logPath = path.join(ticketsDir(ctx.root), `${id}.gate-${i + 1}.log`);
    // BOARD_GATE_TIMEOUT_MS env wins (tests), else the adapter's
    // gate_timeout_minutes * 60_000, else the 20-minute default: adapters
    // without gate_timeout_minutes behave exactly as before.
    const budgetMs =
      Number(process.env.BOARD_GATE_TIMEOUT_MS) ||
      (ctx.adapter.gate_timeout_minutes ? ctx.adapter.gate_timeout_minutes * 60_000 : 0) ||
      20 * 60_000;
    const r = await runGate(argv, wt, logPath, budgetMs);
    const exit = r.exit; // 124 = timed out, 127 = never ran
    results.push({ argv: [...argv], exit, sha, at: now(), log_path: logPath });
    if (exit !== 0) break; // stop at the first failure; ready wants every gate green at the sha
  }
  return write(ctx, id, o, "gates", (t) => {
    assertFrom("gates", t);
    needOwner(t, owner);
    t.gates = results; // the latest run replaces the earlier evidence; a failed gate never changes the stage
  });
}

function cmdReady(ctx, id) {
  const o = ctx.o;
  const owner = need(o, "owner");
  let branch = `${ctx.adapter.branch_prefix}${id}`;
  const t = write(ctx, id, o, "ready", (t) => {
    assertFrom("ready", t);
    needOwner(t, owner);
    const wt = needWorktree(t);
    const dirty = dirtyLines(wt);
    if (dirty.length) throw new Refuse(`worktree is dirty (${dirty[0]}) — commit or clean it first`);
    const head = headOf(wt);
    requireCodexApproval(t, head);
    const live = t.signoffs.filter((s) => !s.invalidated_by);
    const sig = live[live.length - 1]; // the newest signoff that a later round has not invalidated
    if (!sig) {
      throw new Refuse(t.signoffs.length ? "every signoff was invalidated by a later round" : "no signoff yet");
    }
    if (sig.reviewed_sha !== head) {
      throw new Refuse(`HEAD ${head} is not the signed-off sha ${sig.reviewed_sha}`);
    }
    // Scope fence backstop: refuse a ticket whose signed-off sha leaves the
    // ticket's `--scope` or touches the deny list, covering rounds recorded
    // before this check existed.
    if (t.base_sha) {
      const fence = checkScope({ repo: wt, base: t.base_sha, sha: sig.reviewed_sha, scope: t.scope, baseRef: ctx.adapter.base });
      if (!fence.ok) {
        const reasons = [];
        for (const p of fence.outOfScope) reasons.push(`out of scope: ${p}`);
        for (const p of fence.denied) reasons.push(`denied path: ${p}`);
        if (!reasons.length) reasons.push(`scope check failed: ${fence.error ?? "the diff could not be computed"}`);
        throw new Refuse(`signed-off sha leaves the ticket scope — ${reasons.join("; ")}`);
      }
    }
    const humanSameSha = live.some((s) => s.by === "human" && s.free === false && s.reviewed_sha === sig.reviewed_sha);
    const seniorSameSha = live.some(
      (s) => (s.by === "senior" || s.by === "human") && s.free === false && s.reviewed_sha === sig.reviewed_sha,
    );
    if (sig.by === "critic" && !seniorSameSha && !hasCriticEvidence(t, sig)) {
      throw new Refuse(
        `the signoff has no bake-off evidence for ${sig.model ?? "(unknown)"} with this provider — a qualified critic, paid senior or human must sign this sha`,
      );
    }
    // A free senior as the newest signoff is still refused (a senior signoff must be paid;
    // new free seniors are refused at `signoff --by senior`, this guards legacy ones).
    if (sig.by === "senior" && sig.free !== false && !humanSameSha) {
      throw new Refuse(`the signoff is free (${sig.free_source ?? "free"}) — a paid senior or a human must sign this sha`);
    }
    // One senior pass per ticket: after the senior ran, the fixes are verified by a paid critic, never by a
    // second senior. The pass carries when the newest live signoff is a paid critic signed after it, and every
    // guarded path the diff touches now was already a reason when the senior looked.
    let carried = null;
    if (t.senior.required && !seniorSameSha) {
      const passes = seniorPasses(t);
      const pass = passes[passes.length - 1];
      // Re-signing an old round does not verify a senior's requested fixes.
      const review = t.rounds.findLast(r => r.counted === true);
      const fixesReviewed = pass?.verdict !== "CHANGES_REQUESTED" ||
        (review && pass.reviewed_sha && review.reviewed_sha !== pass.reviewed_sha && Date.parse(review.at) > Date.parse(pass.at));
      if (pass && fixesReviewed && sig.by === "critic" && sig.free === false && String(sig.at) > String(pass.at)) {
        const covered = new Set(isArr(pass.reasons) ? pass.reasons : []);
        const uncovered = t.senior.reasons.filter((r) => r.startsWith("guarded path:") && !covered.has(r));
        if (!uncovered.length && isArr(pass.reasons)) carried = { pass_at: pass.at, verdict: pass.verdict, sha: sig.reviewed_sha, at: now() };
      }
    }
    if (carried) {
      t.senior.carried = carried; // a --senior-skip given as well is not needed and is ignored
    } else if (t.senior.required && !seniorSameSha) {
      // --senior-skip is an explicit, recorded override for the one senior trigger that comes from reading
      // the diff (a critic's `critic: SENIOR_REVIEW needed` line). It is allowed only when every live senior
      // reason starts with `critic:`; a guarded-path or counted-rounds reason still needs a paid senior or a
      // human. Without the flag, behaviour is unchanged.
      const skip = text(o, "senior-skip");
      if (!skip) {
        throw new Refuse(`senior review is required (${t.senior.reasons.join("; ")}) — a paid senior or a human must sign this sha`);
      }
      if (skip.length < 20) throw new Refuse("--senior-skip needs a reason of at least 20 characters");
      const nonSkippable = t.senior.reasons.filter((r) => !r.startsWith("critic:"));
      if (nonSkippable.length) {
        throw new Refuse(`--senior-skip cannot override: ${nonSkippable.join("; ")}`);
      }
      t.senior.skipped = { by: owner, reason: skip, at: now(), sha: sig.reviewed_sha };
    } else if (text(o, "senior-skip")) {
      throw new Refuse("--senior-skip is only for a critic-only senior reason");
    }
    for (const argv of ctx.adapter.gates) {
      const ok = t.gates.find((g) => isArr(g.argv) && g.argv.join("\0") === argv.join("\0") && g.sha === sig.reviewed_sha && g.exit === 0);
      if (!ok) throw new Refuse(`gate ${argv.join(" ")} has no exit 0 at ${sig.reviewed_sha}`);
    }
    for (const b of t.blast_radius) {
      if (isUnchangedExpect(b.expect)) continue;
      requireBlastTest(b, ctx.adapter);
      const abs = path.resolve(wt, b.test);
      const rel = path.relative(wt, abs);
      // The test has to be the ticket's, not some file it points at outside its own tree (`../shared/x.test.mjs`).
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Refuse(`blast radius "${b.caller}" test ${b.test} resolves outside the worktree`);
      }
      if (!fs.existsSync(abs)) {
        throw new Refuse(`blast radius "${b.caller}" test ${b.test} does not exist in the worktree`);
      }
    }
    if (t.assignment.harness === "codex") {
      branch = tryGit(wt, ["symbolic-ref", "--short", "HEAD"]);
      if (!branch) throw new Refuse("Codex ready needs a ticket branch");
    }
    t.stage = "ready";
    // The owner and worker are gone, but the desktop session stays visible: the dispatcher needs it while the
    // ticket waits for the train (`desk status`). Only a recorded session survives; otherwise assignment is null.
    t.assignment = t.assignment?.session
      ? { owner: null, harness: null, since: null, missed_sweeps: 0, worker: null, session: t.assignment.session }
      : null;
    return DROP; // ready releases the lock
  });
  return [t, `READY ${id} ${branch} ${t.signoffs.filter((s) => !s.invalidated_by).pop().reviewed_sha} — board verify then train`];
}

// Read-only: exit 0 iff the ticket is ready and the sha the train is about to ship is the signed-off sha.
function cmdVerify(ctx, id) {
  const sha = String(need(ctx.o, "sha"));
  const t = readTicket(ctx.root, id);
  const live = t.signoffs.filter((s) => !s.invalidated_by);
  const sig = live[live.length - 1];
  if (t.stage !== "ready") throw new Refuse(`ticket ${id} is ${t.stage}, not ready`);
  if (!sig) throw new Refuse(`ticket ${id} has no signoff`);
  if (sig.reviewed_sha !== sha) throw new Refuse(`sha ${sha} is not the signed-off sha ${sig.reviewed_sha}`);
  return null; // the train reads the exit code, not a ticket
}

function cmdShipped(ctx, id) {
  const sha = String(need(ctx.o, "sha"));
  return write(ctx, id, ctx.o, "shipped", (t) => {
    assertFrom("shipped", t);
    const live = t.signoffs.filter((s) => !s.invalidated_by);
    const sig = live[live.length - 1];
    if (!sig) throw new Refuse(`ticket ${id} has no signoff`);
    if (sig.reviewed_sha !== sha) throw new Refuse(`sha ${sha} is not the signed-off sha ${sig.reviewed_sha}`);
    t.stage = "shipped";
    t.assignment = null;
  }, true);
}

// reopen: the train refused a ready ticket's sha (a failing suite, a merge conflict). Before this, the only way out of
// `ready` was `fail` plus a new ticket id, which lost the ticket's history and renamed its branch. Reopening keeps
// both, and gives none of the old evidence a second life: every live signoff is invalidated, so `ready` needs a new
// round, a new signoff and green gates at the fixed sha. It is owner-claimed like `claim` and takes the ticket lock.
function cmdReopen(ctx, id) {
  const o = ctx.o;
  const owner = need(o, "owner");
  const harness = need(o, "harness");
  if (!["claude", "opencode", "codex"].includes(harness)) throw new Usage("--harness must be claude or opencode or codex");
  if (harness === "codex") codexOwner(ctx, owner);
  const note = text(o, "note");
  if (!note) throw new Usage("--note is required (what the train refused)");
  if (note.length < 20) throw new Refuse("reopen needs --note of at least 20 characters naming the train failure");
  const wtArg = one(o, "worktree");
  const wtNew = wtArg ? path.resolve(wtArg) : null;
  return write(ctx, id, o, "reopen", (t) => {
    assertFrom("reopen", t);
    const reopens = isArr(t.reopens) ? t.reopens : [];
    if (reopens.length >= REOPEN_CAP) {
      throw new Refuse(`ticket ${id} was already reopened ${reopens.length} times — fail it and open a new ticket`);
    }
    const wt = wtNew ?? t.worktree;
    if (!wt || !isDir(wt)) throw new Usage(`worktree does not exist: ${wt ?? "(none)"} — pass --worktree`);
    const there = commonDir(wt);
    if (!there || norm(there) !== norm(commonDir(ctx.root))) {
      throw new Refuse(`--worktree is not a worktree of this repo: ${wt}`);
    }
    const after = t.rounds.length;
    const live = t.signoffs.filter((s) => !s.invalidated_by);
    const refused = live.length ? live[live.length - 1].reviewed_sha : null;
    for (const s of live) s.invalidated_by = `reopen ${reopens.length + 1}`;
    checkClaim(ctx, t, owner, harness);
    takeTicketLock(ctx, id, owner, harness);
    // Gate results go too: `ready` matches gates by sha, so green gates at the refused sha would otherwise carry a
    // same-sha re-ready (a flaky lap) through without a single gate run. The log files stay on disk as evidence.
    t.gates = [];
    t.reopens = [...reopens, { n: reopens.length + 1, at: now(), by: owner, note, after_round: after, refused_sha: refused }];
    t.stage = STAGE.reopen.to;
    t.worktree = wt;
    t.assignment = { owner, harness, since: now(), missed_sweeps: 0, worker: null, ...(harness === "codex" ? { session: owner } : keepSession(t)) };
    t.blocked = null;
  });
}

// ---------- attach / watch (phase 3)
// attach is called by the running oc-worker (`oc-worker --ticket`): it records the pid, that process's start
// time and the output path a sweep should watch. The start-time lookup happens before the write, so the global
// lock is never held across a PowerShell/ps call.
function cmdAttach(ctx, id) {
  const o = ctx.o;
  const owner = need(o, "owner");
  const pidText = String(need(o, "pid"));
  if (!/^\d+$/.test(pidText) || Number(pidText) <= 0) throw new Usage("--pid must be a positive integer");
  const pid = Number(pidText);
  const outPath = path.resolve(need(o, "out"));
  const started = workerStart(pid);
  return write(ctx, id, o, "attach", (t) => {
    assertFrom("attach", t);
    needOwner(t, owner);
    // `claim` already refuses a pending EGM, so this only fires on hand-edited state; the design names it anyway.
    if (t.egm.status === "pending") throw new Refuse(`egm is pending on ${id}`);
    t.assignment.worker = { pid, started, out_path: outPath };
    t.assignment.missed_sweeps = 0; // a new worker starts a new liveness clock
  });
}

// session records which desktop session holds the ticket. It works on a queued ticket (the dispatcher starts the
// session before the session claims), so a queued ticket may carry an assignment with no owner yet.
function cmdSession(ctx, id) {
  const o = ctx.o;
  const sid = String(need(o, "session")).trim();
  if (!sid || /\s/.test(sid)) throw new Usage("--session must be one non-empty token");
  return write(ctx, id, o, "session", (t) => {
    assertFrom("session", t);
    t.assignment = t.assignment ?? { owner: null, harness: null, since: null, missed_sweeps: 0, worker: null };
    if (t.assignment.harness === "codex" && t.assignment.owner !== sid) {
      throw new Refuse("release the Codex assignment before changing sessions");
    }
    t.assignment.session = sid;
  });
}

// `scope` amends a queued or working ticket's scope with the create-time
// checks (normalisation, deny list, open-ended Mandate grant), a senior-reason
// union and a history event. Senior reasons are never removed; EGM triggers
// are never removed either — a new trigger on a queued ticket re-pends EGM,
// while on a working ticket the amend is refused (release the ticket and amend
// it while queued).
//
// The stored blast_radius goes stale when a ticket is split mid-flight and its
// Mandate's Blast radius section is corrected. `scope` re-parses that section
// (the same `parseBlastRadius` `create` uses) and, when the list differs,
// applies create's refusals to it before any mutation and replaces the stored
// list. When the lists are equal nothing about the blast radius is checked or
// written, so an unrelated scope amend on a ticket whose stored list predates
// a create rule keeps working exactly as before.
function cmdScope(ctx, id) {
  const o = ctx.o;
  const rawScope = need(o, "scope");
  const reason = String(need(o, "reason")).trim();
  const by = String(need(o, "by")).trim();
  if (!reason) throw new Usage("--reason needs a non-empty value");
  if (!by) throw new Usage("--by needs a non-empty value");
  const scope = normScope(String(rawScope).split(","));
  if (!scope.length) throw new Usage("--scope needs at least one path");
  return write(ctx, id, o, "scope", (t) => {
    assertFrom("scope", t);
    for (const s of scope) {
      if (matchAny(s, DENY)) throw new Refuse(`--scope entry is on the deny list: ${s}`);
    }
    const mandPath = path.resolve(t.mandate_path);
    if (!isFile(mandPath)) throw new Usage(`mandate not found: ${mandPath}`);
    const mand = fs.readFileSync(mandPath, "utf8");
    const open = mandateScopeIsOpenEnded(mand, scope);
    if (open) throw new Refuse(`mandate scope is open-ended: "${open}"`);
    // Re-parse the Mandate's Blast radius section the way create does. Equal lists mean
    // nothing about the blast radius is checked or written. Different lists take create's
    // refusals (empty list; a changed-expectation bullet with no test) before any mutation,
    // then replace the stored list.
    const freshBlast = parseBlastRadius(mand);
    const blastChanged = JSON.stringify(freshBlast) !== JSON.stringify(t.blast_radius);
    if (blastChanged) {
      if (!freshBlast.length) throw new Refuse("mandate has no blast-radius bullets");
      for (const b of freshBlast) {
        if (!isUnchangedExpect(b.expect)) requireBlastTest(b, ctx.adapter);
      }
      warnBareCallers(freshBlast);
    }
    // The triggers `create` would compute on the new scope.
    const fresh = [];
    if (scope.some((s) => matchAny(s, ctx.adapter.egm_paths))) fresh.push("data-model");
    if (topDirs(scope).length > 3) fresh.push("many-modules");
    const added = fresh.filter((name) => !t.egm.triggers.includes(name));
    if (added.length && t.stage === "working") {
      throw new Refuse(`scope adds EGM trigger ${added[0]}; release the ticket and amend it while queued`);
    }
    const oldJoined = t.scope.join(",");
    t.scope = scope;
    for (const r of seniorFor(scope, ctx.adapter).reasons) {
      if (!t.senior.reasons.includes(r)) t.senior.reasons.push(r);
    }
    t.senior.required = t.senior.required || t.senior.reasons.length > 0;
    for (const name of added) t.egm.triggers.push(name);
    if (added.length) {
      t.egm.required = true;
      t.egm.status = "pending";
    }
    if (blastChanged) {
      const oldCallers = t.blast_radius.map((b) => b.caller).join(" | ");
      const newCallers = freshBlast.map((b) => b.caller).join(" | ");
      t.blast_radius = freshBlast;
      o.note = [`${reason}; scope ${oldJoined} -> ${scope.join(",")}; blast_radius ${oldCallers} -> ${newCallers}`];
    } else {
      o.note = [`${reason}; scope ${oldJoined} -> ${scope.join(",")}`];
    }
  });
}

// Liveness (B7): the recorded worker is live while its pid is alive AND still that same process (`started`); when
// the start-time lookup fails, pid existence alone decides. A worker that cannot be seen that way still proves it
// is working through its output, its event stream or the lock heartbeat inside stale_minutes.
function liveWorker(root, t, adapter, nowMs) {
  const cutoff = nowMs - adapter.stale_minutes * 60_000;
  const w = t.assignment?.worker;
  if (w && Number.isInteger(w.pid) && w.pid > 0 && alive(w.pid)) {
    const cur = workerStart(w.pid);
    // A recycled pid started at a different time and is not this worker. Both reads go through the same clock
    // and formatting, so `started` (attach) and `cur` (now) are equal for the same process; `sameStart` adds
    // the proc-start-skew tolerance (whole-second truncation / suspend drift of 1-3 s) that desk and
    // handoff already use, so a live worker is not declared dead by `board sweep`.
    if (!cur || !w.started || sameStart(cur, w.started)) return true;
  }
  if (w && isStr(w.out_path)) {
    if (mtimeNewer(w.out_path, cutoff) || mtimeNewer(`${w.out_path}.events.jsonl`, cutoff)) return true;
  }
  const hb = Date.parse(readLock(root, t.id)?.heartbeat ?? "");
  return hb > cutoff;
}
function awaitingOwner(t) {
  if (t.stage !== "working") return null;
  const floor = lapFloor(t);
  const round = t.rounds.findLast((r) => r.counted && r.n > floor);
  if (!round?.reviewed_sha) return null;
  if (t.signoffs.some((s) => !s.invalidated_by && s.reviewed_sha === round.reviewed_sha)) return "gates/ready";
  return ["APPROVED_FREE", "APPROVED"].includes(round.critic?.effective) ? "signoff" : null;
}
// One ticket in a sweep, written under the global lock like every other ticket write. `--expect-epoch` does not
// apply: one ticket's epoch cannot describe a sweep over every ticket. The start-time query is a sub-second
// process lookup that is part of the check the lock protects, never a gate or a git command. A live sweep that
// finds missed_sweeps already 0 records nothing at all (no epoch churn from polling), and a ticket that left
// `working` between the listing and this write is skipped rather than refused: a sweep is not a transition.
function sweepWrite(ctx, id, nowMs) {
  return withGlobalLock(ctx.root, () => {
    const t = readTicket(ctx.root, id);
    if (t.stage !== "working" || !t.assignment) return null;
    // Session-driven jobs have no attached worker PID. Only an explicit
    // release may transfer their assignment, including after sleep.
    if (t.assignment.harness === "codex") return null;
    const from = t.stage;
    const step = awaitingOwner(t);
    let note;
    if (step) {
      note = `awaiting owner (${step})`;
      const lastAction = t.history.findLast((h) => h.cmd !== "watch");
      const idle = nowMs - Date.parse(lastAction?.at ?? t.created);
      if (idle > (ctx.adapter.awaiting_owner_hours ?? 72) * 3_600_000) {
        blockTicket(t, "stale-awaiting", note);
      } else {
        if (t.assignment.missed_sweeps === 0 && t.history.findLast((h) => h.cmd === "watch")?.note === note) return null;
        t.assignment.missed_sweeps = 0;
      }
    } else if (liveWorker(ctx.root, t, ctx.adapter, nowMs)) {
      if (t.assignment.missed_sweeps === 0) return null;
      t.assignment.missed_sweeps = 0;
      note = "live";
    } else {
      const missed = (t.assignment.missed_sweeps ?? 0) + 1;
      t.assignment.missed_sweeps = missed;
      note = `missed_sweeps ${missed}`;
      if (missed >= 2) blockTicket(t, "stale", `no live worker pid, output or heartbeat on ${missed} sweeps`);
    }
    t.epoch += 1;
    t.updated = now();
    t.history.push({ at: t.updated, cmd: "watch", from, to: t.stage, by: null, note });
    validateTicket(t, id);
    atomicWrite(ctx.root, id, t);
    if (t.stage !== "working") dropLock(ctx.root, id);
    return t;
  });
}
const watchPath = (root) => path.join(boardDir(root), ".watch.json");
// A sweep over every `working` ticket, then the status table. `--now` is the whole clock (tests): the heartbeat,
// output mtimes and the gap to the previous sweep are all measured against it.
function cmdWatch(ctx) {
  const raw = one(ctx.o, "now");
  const nowMs = raw === undefined ? Date.now() : Date.parse(String(raw));
  if (!(nowMs > 0)) throw new Usage("--now must be an ISO-8601 timestamp");
  const lastMs = Date.parse(readJson(watchPath(ctx.root))?.at ?? "");
  // Sleep detection (B7): if the laptop slept, nobody observed the gap, so this sweep changes nothing but the
  // timestamp; the next one inside stale_minutes is the first real observation.
  const slept = lastMs > 0 && nowMs - lastMs > ctx.adapter.stale_minutes * 60_000;
  if (!slept) {
    for (const f of ticketFiles(ctx.root)) {
      const id = f.slice(0, -".json".length);
      if (!ID_RE.test(id)) continue;
      try {
        sweepWrite(ctx, id, nowMs);
      } catch (e) {
        // One unreadable ticket must not stop the sweep for the others (`status` lists it as CORRUPT).
        if (!(e instanceof Usage)) throw e;
      }
    }
  }
  writeJson(watchPath(ctx.root), { at: new Date(nowMs).toISOString() });
  cmdStatus({ ...ctx, o: {} }); // the design asks for the status table after the sweep
  return null;
}

// ---------- status / quarantine
function ticketFiles(root) {
  try {
    return fs.readdirSync(ticketsDir(root), { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith(".json"))
      .map((d) => d.name);
  } catch {
    return [];
  }
}
// A corrupt ticket is listed and skipped; it never blocks the other tickets.
const CORRUPT = { stage: "CORRUPT", owner: null, age_min: null, rounds: 0, cost: 0, egm: null, signoff: null };
function statusRow(t, id, json) {
  const step = json ? null : awaitingOwner(t);
  const s = t.signoffs.filter((x) => !x.invalidated_by).pop();
  const age_min = Math.max(0, Math.round((Date.now() - Date.parse(t.created)) / 60_000));
  const rounds = t.rounds.filter((r) => r.counted);
  const cost = Number(rounds.reduce((a, r) => a + (r.cost || 0), 0).toFixed(6));
  return {
    id,
    stage: step ? `working (awaiting owner: ${step === "gates/ready" ? "gates" : step})` : t.stage,
    owner: t.assignment?.owner ?? null,
    age_min,
    rounds: rounds.length,
    cost,
    egm: t.egm.status,
    signoff: s ? `${s.by}:${String(s.reviewed_sha || "").slice(0, 8)}` : null,
    ...(t.assignment?.session ? { session: t.assignment.session } : {}), // only when set: the row shape is pinned
  };
}
function cmdStatus(ctx) {
  const rows = [];
  for (const f of ticketFiles(ctx.root)) {
    const id = f.slice(0, -".json".length);
    let t = null;
    try {
      t = JSON.parse(fs.readFileSync(ticketPath(ctx.root, id), "utf8"));
      validateTicket(t, id);
    } catch {
      t = null;
    }
    rows.push(t ? statusRow(t, id, ctx.o.json === true) : { id, ...CORRUPT });
  }
  rows.sort((a, b) => a.id.localeCompare(b.id));
  if (ctx.o.json === true) return console.log(JSON.stringify(rows));
  console.log("ID\tSTAGE\tOWNER\tROUNDS\tAGE_MIN\tEGM\tSIGNOFF");
  for (const r of rows) {
    console.log([r.id, r.stage, r.owner ?? "-", r.rounds, r.age_min ?? "-", r.egm ?? "-", r.signoff ?? "-"].join("\t"));
  }
}
// quarantine is for a file the board can no longer read. A ticket that still parses is live state, and moving it
// (with its lock) would silently delete a working ticket — so that is refused, not "deviated from".
function cmdQuarantine(ctx, id) {
  if (!id || !ID_RE.test(id)) throw new Usage(`bad id "${id ?? ""}"`);
  const src = ticketPath(ctx.root, id);
  if (!fs.existsSync(src)) throw new Usage(`no ticket ${id}`);
  let parses = true;
  try {
    readTicket(ctx.root, id);
  } catch {
    parses = false;
  }
  if (parses) throw new Refuse(`ticket ${id} parses — quarantine only moves a corrupt file`);
  const dest = path.join(ticketsDir(ctx.root), "quarantine", `${id}.json`);
  withGlobalLock(ctx.root, () => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(src, dest);
    dropLock(ctx.root, id);
  });
  return { id, quarantined_to: dest }; // no ticket to print: the file does not parse
}

// ---------- dispatch
const COMMANDS = {
  create: (ctx) => cmdCreate(ctx),
  egm: (ctx) => cmdEgm(ctx),
  status: (ctx) => cmdStatus(ctx),
  claim: (ctx, id) => cmdClaim(ctx, id),
  heartbeat: (ctx, id) => cmdHeartbeat(ctx, id),
  attach: (ctx, id) => cmdAttach(ctx, id),
  session: (ctx, id) => cmdSession(ctx, id),
  scope: (ctx, id) => cmdScope(ctx, id),
  watch: (ctx) => cmdWatch(ctx),
  release: (ctx, id) => cmdRelease(ctx, id),
  fail: (ctx, id) => cmdFail(ctx, id),
  unblock: (ctx, id) => cmdUnblock(ctx, id),
  extend: (ctx, id) => cmdExtend(ctx, id),
  close: (ctx, id) => cmdClose(ctx, id),
  quarantine: (ctx, id) => cmdQuarantine(ctx, id),
  "codex-receipt": cmdCodexReceipt,
  round: (ctx, id) => cmdRound(ctx, id),
  signoff: (ctx, id) => cmdSignoff(ctx, id),
  gates: (ctx, id) => cmdGates(ctx, id),
  ready: (ctx, id) => cmdReady(ctx, id),
  verify: (ctx, id) => cmdVerify(ctx, id),
  shipped: (ctx, id) => cmdShipped(ctx, id),
  reopen: (ctx, id) => cmdReopen(ctx, id),
};
async function main(argv) {
  const [cmd, ...rest] = argv;
  const o = parseArgs(rest, ["json", "force"]);
  const ctx = { root: repoRoot(one(o, "repo") || process.cwd()), o };
  ctx.adapter = readAdapter(ctx.root);
  const id = o._[0];
  ctx.humanAction = one(o, "by") === "human" &&
    (["close", "extend", "signoff", "unblock"].includes(cmd) || (cmd === "release" && o.force === true));
  if (ID_RE.test(id ?? "") && !ctx.humanAction &&
      ["heartbeat", "attach", "session", "scope", "egm", "release", "fail", "round", "codex-receipt", "signoff", "gates", "ready"].includes(cmd)) {
    const { assignment } = readTicket(ctx.root, id);
    if (assignment?.harness === "codex") {
      if (cmd === "attach") throw new Refuse("Codex sessions cannot attach oc-worker jobs");
      codexOwner(ctx, assignment.owner);
    }
  }
  // Object.hasOwn, not `COMMANDS[cmd]`: a bare lookup would find Object.prototype members ("toString",
  // "constructor", "hasOwnProperty") and exit 0 having done nothing.
  if (Object.hasOwn(COMMANDS, cmd)) return COMMANDS[cmd](ctx, o._[0]);
  // A later-phase command is refused by the stage table first (exit 1, no write), so the table stays the
  // authority on transitions; only then does the phase gate report it unimplemented.
  if (Object.hasOwn(STAGE, cmd)) {
    assertFrom(cmd, readTicket(ctx.root, o._[0]));
    throw new Usage(`${cmd} is not implemented yet (phase ${STAGE[cmd].phase})`);
  }
  throw new Usage(`unknown command "${cmd ?? ""}"`);
}
const argv = process.argv.slice(2);
if (!argv.length) {
  console.error(usage());
  process.exit(2);
}
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(usage());
  process.exit(0);
}
try {
  const out = await main(argv);
  // A command may return [ticket, ...extraLines] when it prints more than the ticket (ready's wake-up line).
  if (isArr(out)) {
    console.log(JSON.stringify(out[0]));
    for (const line of out.slice(1)) console.log(line);
  } else if (out && typeof out === "object") console.log(JSON.stringify(out));
} catch (e) {
  console.error(`board: ${e instanceof Error ? e.message : e}`);
  process.exit(e instanceof Refuse ? 1 : e instanceof Conflict ? 3 : 2);
}
