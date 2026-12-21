#!/usr/bin/env node
// Module-boundary handoffs, one named stream per workstream: lets a fresh session (after /clear or a fresh tab)
// continue exactly where the last one stopped, and lets one /frood-desk session follow several workstreams at once.
//
//   node handoff.mjs write --stream <n> --plan <plan.md> --next "<next module / step>" [--done "<summary>"]
//                          [--waiting "<owner items>"] [--repo <dir>] [--status active|parked|done]
//                          [--written-by <id>] [--session <id>] [--release]
//                          A write whose --session equals the current claim.session is a progress write: it keeps
//                          the claim (refreshing claim.at) and keeps consumed_at. Every other write releases it.
//                          --release lets the holder hand off explicitly even with a matching --session.
//   node handoff.mjs note  --stream <n> [--next <t>] [--done <t>] [--waiting <t>]   (the desk's update)
//   node handoff.mjs show  [--stream <n>]    one stream as JSON, or the table of every stream
//   node handoff.mjs consume [--stream <n>] [--session <id>] [--takeover]
//                                            mark it consumed (called by /frood-next once the plan is loaded)
//   node handoff.mjs list  [--json]          prune finished streams, then print the table
//   node handoff.mjs ack   --stream <n> --key <k> [--action <line>] [--ticket <slug>] [--resolved]
//   node handoff.mjs done  --stream <n>      status done, done_at = now
//   node handoff.mjs claim --stream <n> --by <cc|oc|codex> [--session <id>] [--takeover]   take the stream lease
//   node handoff.mjs release --stream <n> --by <cc|oc|codex> [--to <cc|oc|codex>]               give it up (optionally hand back)
//   write and note also take --by <cc|oc|codex>: refused when the OTHER harness holds the lease.
//
// Exit codes: 0 ok, 1 no stream / parked / done, 2 usage or lock timeout, 3 held by the other harness,
//             4 claimed by a live session (only with --session; --takeover overrides),
//             5 refused: open follow-ups in the plan's Handoff section (ticket or defer them, or pass
//             --follow-ups-deferred "<reason>"; stored on the stream as followups_deferred),
//             6 the stream's board ticket is worked by another live session (only with --session;
//             --takeover overrides; audit-logged like a lease takeover).
//
// State lives in <ORCH_HOME || ~>/.config/orchestrator/streams/:
//   <name>.json         the pointer (plan, next, done, waiting, status, followups_deferred, timestamps) — verbs here only
//   <name>.events.jsonl append-only events from oc-worker (queued/done) and the desk (dead, verdict)
//   <name>.acks.jsonl   append-only acks from the desk (one line per handled event key)
//   <name>.lease.jsonl  append-only takeover/handback audit lines (never in events: the desk would wake on them)
// The lease (held_by, held_session, held_at, taken_from, handback_to) lives on the pointer; the holder is the
// harness for cc and oc because /clear gives a new session id every module. Codex requires the verified
// --by codex --session <thread UUID> pair on claim, consume, note, write, done and release. Neither TTL
// expiry nor --takeover allows a transfer to or from Codex.
// The session claim (claim: { session, at, taken_from }) also lives on the pointer, written only when `--session` is
// passed: /frood-next records it at step 3 and refreshes it at step 5, so two /frood-next runs the same day cannot both load the
// same stream. There is no pid and no heartbeat; the TTL is the liveness proxy (10 min, ORCH_CLAIM_TTL_MIN overrides,
// 0 = no enforcement). A claim older than the TTL is presumed dead and replaced (the expired session lands in
// `taken_from`, with a one-line note on stderr). Only a claim/consume re-run refreshes it — `note` (the desk) never
// does. `write` by the holder keeps it when `--session` matches and `--release` is absent (progress write);
// otherwise `write`, `done` and `release` by the holder clear it. A missing or corrupt claim reads as no claim at all.
// The prose handoff still lives in the plan file itself under "## Handoff"; these files only say where to look.
// A stream written more than 72 h ago is stale (listed, never auto-resumed); parked and done are never watched.
// Everything here is synchronous; only proc-tree's killPid is async (taskkill on win32).
import "./no-window.mjs"; // hide console windows of every child process (Windows)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { processStart, sameStart } from "./proc-tree.mjs";
import { parseFollowups } from "./followups.mjs";
import { assertCodexChild, assertCodexOwner } from "./codex-evidence.mjs";
import { getSetting } from "./settings.mjs";

const STALE_MS = 72 * 3600_000;
const DONE_KEEP_MS = 14 * 24 * 3600_000;
const LOCK_WAIT_MS = 5000;
const LOCK_POLL_MS = 100;
const LOCK_AGE_MS = 30_000;
const NEXT_CUT = 80;
const CLAIM_TTL_MS = 10 * 60_000;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const STATUSES = ["active", "parked", "done"];
const HARNESSES = ["cc", "oc", "codex"];
const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const LEASE_KEYS = ["held_by", "held_session", "held_at", "taken_from", "handback_to", "held_parent", "held_repo"];
const CLAIM_KEYS = ["session", "at", "taken_from"];
const CHILD_HARNESSES = ["opencode", "claude-code", "codex"];
const CHILD_ROLES = ["worker", "critic", "scout", "senior", "nested", "orchestrator"];
// The three pool profiles. `auto` (today's behaviour, cross-harness hopping) is the default; a missing
// `pool_profile` field on a pointer reads as `auto`. `claude` pins the stream to headless Claude Code
// agents only, `opencode` pins it to OpenCode-connected providers and never prepends a cc agent.
const POOL_PROFILES = Object.freeze(["auto", "claude", "opencode"]);
const DEFAULT_POOL = "auto";

// ---------------------------------------------------------------- paths

export function orchRoot() {
  return process.env.ORCH_HOME || os.homedir();
}

// The legacy single-handoff pointer (migrate() folds it into stream "default").
export function handoffPath() {
  return path.join(orchRoot(), ".config", "orchestrator", "handoff.json");
}

export function streamsDir() {
  return path.join(orchRoot(), ".config", "orchestrator", "streams");
}

// Legacy streams can have a plan but no repo. Never resolve a relative plan against the desk's cwd.
export function repoFromPlan(plan) {
  if (typeof plan !== "string" || !path.isAbsolute(plan) || !fs.existsSync(plan)) return "";
  for (let dir = path.dirname(plan); ; dir = path.dirname(dir)) {
    try {
      if (fs.statSync(path.join(dir, ".opencode", "board", "adapter.json")).isFile()) return dir;
    } catch (err) {
      if (err.code !== "ENOENT") return "";
    }
    if (path.dirname(dir) === dir) return "";
  }
}

const streamFile = (name) => path.join(streamsDir(), `${name}.json`);
const eventsFile = (name) => path.join(streamsDir(), `${name}.events.jsonl`);
const acksFile = (name) => path.join(streamsDir(), `${name}.acks.jsonl`);
const leaseFile = (name) => path.join(streamsDir(), `${name}.lease.jsonl`);
const lockDir = (name) => path.join(streamsDir(), `${name}.lock`);

export function checkName(name) {
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new Error(`bad stream name ${JSON.stringify(name)}`);
  return name;
}

// ---------------------------------------------------------------- sleeps, liveness, writes

// Synchronous 100 ms sleeps (the lock is synchronous by design: no callback may interleave with a read-modify-write).
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(sleepCell, 0, 0, ms);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

let ownStart; // undefined = not looked up yet; null = lookup failed
const startCache = new Map();
function startFor(pid) {
  if (pid === process.pid) {
    if (ownStart === undefined) ownStart = processStart(pid);
    return ownStart;
  }
  if (!startCache.has(pid)) startCache.set(pid, processStart(pid));
  return startCache.get(pid);
}

// tmp + fsync, then rename, retrying the rename (Windows holds a file briefly after another process closes it).
export function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.tmp`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(e.code) || attempt >= 9) {
        try {
          fs.unlinkSync(tmp);
        } catch {}
        throw e;
      }
      sleepSync(50);
    }
  }
}

// ---------------------------------------------------------------- the stream lock

function readLockOwner(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "owner"), "utf8"));
  } catch {
    return null;
  }
}

// Remove a lock only while it still belongs to the owner we judged stale (another waiter may have taken it already).
function dropLock(name, owner) {
  const dir = lockDir(name);
  try {
    const current = readLockOwner(dir);
    if (owner && (!current || current.pid !== owner.pid || current.at !== owner.at)) return false;
    if (!owner && current) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

// true = the lock was reclaimed (the caller retries immediately); false = a live owner holds it.
function reclaimIfStale(name) {
  const dir = lockDir(name);
  const owner = readLockOwner(dir);
  if (!owner) {
    // The holder creates the directory, then writes `owner`. Only a directory that stays ownerless is a crashed holder.
    try {
      if (Date.now() - fs.statSync(dir).mtimeMs < 500) return false;
    } catch {
      return true; // it is gone already
    }
    return dropLock(name, null);
  }
  const age = Date.now() - Date.parse(owner.at);
  if (!(age <= LOCK_AGE_MS)) return dropLock(name, owner);
  if (!Number.isInteger(owner.pid) || !alive(owner.pid)) return dropLock(name, owner);
  if (owner.pid === process.pid) return dropLock(name, owner); // our own pid, but we are not inside the lock
  const current = startFor(owner.pid);
  if (current && owner.pid_start && !sameStart(current, owner.pid_start)) return dropLock(name, owner); // pid was recycled
  return false;
}

// Serialise every read-modify-write of one stream: mkdir is the atomic take, `owner` carries pid + start time so a
// dead or recycled owner is reclaimed instead of blocking forever. Throws `stream <name> is locked` after 5 s.
export function withStreamLock(name, fn) {
  checkName(name);
  fs.mkdirSync(streamsDir(), { recursive: true });
  const dir = lockDir(name);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(dir);
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (reclaimIfStale(name)) continue;
      if (Date.now() > deadline) throw new Error(`stream ${name} is locked`);
      sleepSync(LOCK_POLL_MS);
    }
  }
  const mine = { pid: process.pid, pid_start: startFor(process.pid), at: new Date().toISOString() };
  try {
    atomicWrite(path.join(dir, "owner"), JSON.stringify(mine));
    return fn();
  } finally {
    // Release only a lock that is still ours: if it was reclaimed while fn ran, the directory belongs to the new owner.
    try {
      const cur = readLockOwner(dir);
      if (cur && cur.pid === mine.pid && cur.at === mine.at && cur.pid_start === mine.pid_start) fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

// ---------------------------------------------------------------- stream pointers

function stateOf(s, now) {
  if (s.status === "parked") return "parked";
  if (s.status === "done") return "done";
  const written = Date.parse(s.written_at);
  if (!Number.isFinite(written) || now - written > STALE_MS) return "stale";
  return s.consumed_at ? "consumed" : "pending";
}

// The stream plus its derived `state`; null when the file is missing or unreadable (see listStreams for CORRUPT).
// `claim` is exposed as an additive field (null when absent or corrupt), so a reader that never heard of claims keeps
// reading the pointer it already knows.
export function readStream(name, now = Date.now()) {
  let raw;
  try {
    raw = fs.readFileSync(streamFile(checkName(name)), "utf8");
  } catch {
    return null;
  }
  try {
    const s = JSON.parse(raw);
    if (!s || typeof s !== "object" || Array.isArray(s)) return null;
    const lease = Object.fromEntries(LEASE_KEYS.map((k) => [k, s[k] ?? null]));
    return { ...s, ...lease, claim: claimOf(s.claim), state: stateOf(s, now) };
  } catch {
    return null;
  }
}

const TITLE_MAX = 60;
const baseName = (p) => String(p || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";

// Repo scope (owner rule, 2026-12-03): an orchestrator picks up only streams/tickets of the repo it runs in.
// "Current repo" = the main checkout root of the cwd's repo, resolved worktree-proof as the parent of
// `git rev-parse --path-format=absolute --git-common-dir` (as board.mjs/dispatch.mjs resolve it), so a cwd inside
// a linked worktree still names its main checkout — not the worktree path. Cwd not in a git repo means no current
// repo, so nothing is in scope. A stream is in scope when its `repo` (realpath'd, trailing slash stripped) equals
// the current repo. A stream with an empty `repo` is in scope only if its `plan` path resolves inside the current
// repo; empty repo and empty/unresolvable plan -> out of scope (fail closed). The behaviour is gated on
// `repo_scoped_streams` (default true) from settings.mjs; false = today's global behaviour.
//
// Cross-repo work goes to `/frood-ticket <repo> <task>` for that repo's next orchestrator, then stop.

const realPath = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};

// The main checkout root of the repo the process cwd is in, or null when there is none. Worktree-proof: from a
// linked worktree this returns the main checkout root (parent of git-common-dir), not the worktree path — the same
// root board.mjs/dispatch.mjs resolve, so a stream's `repo` and `held_repo` always name the main checkout.
export function repoScope(cwd = process.cwd()) {
  let common;
  try {
    common = execFileSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"], // git's "not a repository" must not leak onto the caller's stderr
    }).trim();
  } catch {
    return null;
  }
  if (!common) return null;
  return realPath(path.dirname(common)) ?? path.resolve(path.dirname(common));
}

// The repo a stream's `repo` field names, or null when empty or unresolvable.
function streamRepo(stream) {
  const r = stream && typeof stream.repo === "string" ? stream.repo : "";
  if (!r) return null;
  return realPath(r) ?? null;
}

// The repo a stream effectively lives in: its `repo`, or—for an empty-`repo` stream—the directory holding its `plan`.
function streamOwnRepo(stream) {
  const r = streamRepo(stream);
  if (r) return r;
  const plan = stream && typeof stream.plan === "string" ? stream.plan : "";
  if (!plan) return null;
  const dir = realPath(path.dirname(plan));
  return dir ?? null;
}

// True when `stream` is in scope for the current repo. The caller gates on `repo_scoped_streams`; this is the
// rule itself (fail closed: anything it cannot resolve is out of scope).
export function streamInScope(stream, currentRepo) {
  if (!stream || typeof stream !== "object" || currentRepo === null || currentRepo === undefined) return false;
  const repo = typeof stream.repo === "string" ? stream.repo : "";
  if (repo === "") {
    // Empty repo: in scope only when the plan resolves inside the current repo.
    const plan = typeof stream.plan === "string" ? stream.plan : "";
    if (!plan) return false;
    const planReal = realPath(plan);
    if (!planReal) return false; // unresolvable plan -> out of scope
    return planReal === currentRepo || planReal.startsWith(currentRepo + path.sep);
  }
  return streamRepo(stream) === currentRepo;
}

// The exit-7 refusal for a stream outside this orchestrator's repo. `currentRepo` is null when the cwd is not
// in a git repo; `belongs` is the stream's repo, or "<no repo>" when it has none.
function scopeRefusal(name, stream, currentRepo) {
  const r = stream && typeof stream.repo === "string" ? stream.repo : "";
  const belongs = !r ? "<no repo>" : (realPath(r) ?? r);
  const runsIn = currentRepo ?? "<no git repo>";
  return {
    code: 7,
    msg: `stream ${name} belongs to ${belongs} — this orchestrator runs in ${runsIn}; cross-repo work goes to /frood-ticket ${belongs}`,
  };
}

const SCOPED = () => getSetting("repo_scoped_streams") !== false;

/** Tab title for a stream, same shape as the CC hook's sessionTitle: `[<stream>] <repo>: <module> — <what>`, cut to 60. */
export function streamTitle(s) {
  if (!s || typeof s !== "object") return "";
  const repo = baseName(s.repo);
  const next = String(s.next || "").trim();
  const g = /^\/frood-gauntlet\s+(.*)$/.exec(next);
  let title;
  if (g) {
    const args = g[1].split(/\s+/);
    const rest = args.slice(2).join(" ").trim().replace(/^[—–-]+\s*/, "");
    const what = rest || baseName(args[0] || "").replace(/\.md$/i, "").replace(/^plan-/, "");
    title = `[${s.name}] ${repo ? `${repo}: ` : ""}${args[1] || ""} — ${what}`;
  } else if (next) {
    title = `[${s.name}] ${repo ? `${repo}: ` : ""}${next.replace(/^\/\S+\s*/, "")}`;
  } else {
    title = `[${s.name}] ${repo ? `${repo}: ` : ""}${s.name}`;
  }
  return title.length > TITLE_MAX ? title.slice(0, TITLE_MAX) : title;
}

// Every stream, sorted by name. A corrupt file is listed as {name, state: "corrupt"} so one bad file never hides the rest.
export function listStreams(now = Date.now()) {
  let files = [];
  try {
    files = fs.readdirSync(streamsDir());
  } catch {
    return [];
  }
  const out = [];
  for (const file of files) {
    const m = /^(.*)\.json$/.exec(file);
    if (!m || !NAME_RE.test(m[1])) continue;
    out.push(readStream(m[1], now) ?? { name: m[1], state: "corrupt" });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const cut = (s, n) => (String(s ?? "").length > n ? String(s).slice(0, n) : String(s ?? ""));
const ageHours = (iso, now) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / 3600_000)) : 0;
};

const heldLine = (name, s) => `stream ${name} held by ${s.held_by} (session ${s.held_session ?? "-"}) since ${s.held_at}`;

// An Error that main() turns into exit 3 (the stream is leased to the other harness).
function heldError(name, s) {
  const e = new Error(heldLine(name, s));
  e.exitCode = 3;
  return e;
}
const heldByOther = (cur, by) => Boolean(by && cur?.held_by && cur.held_by !== by);

// Verify thread metadata outside the pointer lock. Check the current lease and session inside it,
// including when a legacy caller omitted both flags. Only claim may acquire an unheld stream.
function withStreamMutation(name, { by, session }, mutate, { claiming = false } = {}) {
  const native = by === "codex";
  const repo = native ? repoScope() : null;
  if (native) {
    if (!session || !repo) throw new Error("Codex requires --session in a git repository");
    assertCodexOwner(session, repo);
  }
  return withStreamLock(name, () => {
    const cur = readStream(name);
    if (cur?.held_by === "codex" && (!native || cur.held_session !== session)) throw heldError(name, cur);
    if (native) {
      if (!streamInScope(cur, repo) || (cur.held_repo && cur.held_repo !== repo)) {
        throw new Error("Codex requires an existing stream in this repository");
      }
      if (cur.held_by && cur.held_by !== by) throw heldError(name, cur);
      if (!claiming && !cur.held_by) throw new Error("Claim the stream with Codex first");
      if (cur.claim && cur.claim.session !== session) {
        throw Object.assign(new Error(`stream ${name} claimed by ${cur.claim.session}; release first`), { exitCode: 4 });
      }
    }
    return mutate(cur, repo);
  });
}

// ---------------------------------------------------------------- the session claim

// TTL in ms: 10 min by default, ORCH_CLAIM_TTL_MIN overrides it. 0 turns enforcement off — with a zero TTL no claim
// is ever fresh, so every claim is replaced at once. An unreadable value falls back to the default (never to zero).
export function claimTtlMs() {
  const raw = process.env.ORCH_CLAIM_TTL_MIN;
  if (raw === undefined || !raw.trim()) return CLAIM_TTL_MS;
  const min = Number(raw);
  if (!Number.isFinite(min) || min < 0) return CLAIM_TTL_MS;
  return min * 60_000;
}

const atIso = (ms) => new Date(ms).toISOString();
// How long ago the claim was taken, or null when its `at` is unreadable.
function claimAge(claim, nowMs) {
  const t = Date.parse(claim?.at ?? "");
  return Number.isFinite(t) ? Math.max(0, nowMs - t) : null;
}
const fmtAge = (ms) => (ms < 60_000 ? `${Math.floor(ms / 1000)}s` : ms < 3600_000 ? `${Math.floor(ms / 60_000)}m` : `${Math.floor(ms / 3600_000)}h`);

// A missing, half-written or corrupt claim reads as no claim: one bad line must never wedge a stream.
function claimOf(v) {
  if (!v || typeof v !== "object" || Array.isArray(v) || typeof v.session !== "string" || !v.session) return null;
  return {
    session: v.session,
    at: typeof v.at === "string" && v.at ? v.at : null,
    taken_from: typeof v.taken_from === "string" && v.taken_from ? v.taken_from : null,
  };
}

const claimLine = (name, s, ageMs) => `stream ${name} claimed by session ${s} (${fmtAge(ageMs)} ago)`;
const claimExpiredLine = (name, s) =>
  s.ageMs === null
    ? `claim by session ${s.session} on stream ${name} had no readable at; replaced`
    : `claim by session ${s.session} on stream ${name} expired (${fmtAge(s.ageMs)} ago); replaced`;

// Decide the claim write for one claim/consume run. Rules (only ever reached with --session): no claim -> set it; the
// same session -> refresh `at` and keep taken_from; a live claim by another session -> exit 4 unless --takeover; a
// stale (or unreadable) claim -> replace it and say who expired. Returns {code:0, claim, expired?} or {code:4, msg}.
function resolveClaim(name, cur, session, nowMs, takeover) {
  const at = atIso(nowMs);
  if (!cur) return { code: 0, claim: { session, at, taken_from: null } };
  if (cur.session === session) return { code: 0, claim: { ...cur, at } }; // refresh: same session, any age
  const ageMs = claimAge(cur, nowMs);
  const live = ageMs !== null && ageMs < claimTtlMs();
  if (live && !takeover) return { code: 4, msg: `${claimLine(name, cur.session, ageMs)}; re-run with --takeover to take it over` };
  return { code: 0, claim: { session, at, taken_from: cur.session }, expired: live ? undefined : { session: cur.session, ageMs } };
}

// ---------------------------------------------------------------- board-ticket liveness guard

// The stream's board ticket lives at <repo>/.opencode/board/tickets/<stream-name>.json. Rule: claim/consume look up
// the ticket whose id equals the stream name (a stream name satisfies the ticket id grammar, so this link is
// reliable without parsing plan/next). A `working` ticket whose assignment.owner (or assignment.session) is a
// different, live session blocks claim/consume with exit 6; --takeover overrides. Never throws: no board dir, no
// ticket file, unparsable JSON, a missing/unreadable adapter or a non-working ticket all read as "not busy".
function readJsonQuiet(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function ticketAge(t, nowMs) {
  const ts = t?.updated;
  const tms = typeof ts === "string" ? Date.parse(ts) : NaN;
  return Number.isFinite(tms) ? Math.max(0, nowMs - tms) : null;
}

// Use one ticket snapshot for both ownership and liveness. A Codex assignment requires
// explicit release, even without session flags, after expiry, or with --takeover.
function streamTicket(cur, currentRepo, id) {
  const repo = cur.repo || currentRepo || (typeof cur.plan === "string" && cur.plan && repoScope(path.dirname(cur.plan)));
  if (!repo || typeof repo !== "string") return null;
  return readJsonQuiet(path.join(repo, ".opencode", "board", "tickets", `${id}.json`));
}

function nativeTicketConflict(ticket, id, by, session) {
  const a = ticket?.assignment;
  if (!a || ticket.stage !== "working") return null;
  if (by !== "codex" && a.harness !== "codex") return null;
  if (by === "codex" && a.harness === by && a.owner === session && (!a.session || a.session === session)) return null;
  return { code: 6, msg: `stream ${id} has a board assignment; release it before transferring` };
}

function boardTicketBusy(repo, ticket, id, session, nowMs) {
  if (!repo || typeof repo !== "string") return { busy: false };
  const board = path.join(repo, ".opencode", "board");
  let staleMinutes;
  try {
    staleMinutes = (readJsonQuiet(path.join(board, "adapter.json")) ?? {}).stale_minutes;
  } catch {
    staleMinutes = undefined;
  }
  if (!Number.isFinite(staleMinutes) || staleMinutes <= 0) staleMinutes = undefined;
  if (!ticket || typeof ticket !== "object" || Array.isArray(ticket)) return { busy: false };
  if (ticket.stage !== "working") return { busy: false };
  const assignment = ticket.assignment;
  if (!assignment || typeof assignment !== "object" || Array.isArray(assignment)) return { busy: false };
  const owner = assignment.owner;
  const ticketSession = assignment.session;
  // The claimer works this ticket when --session matches either identity field
  // (owner is the peer-mail id, session is the desktop/session id per board.mjs).
  // A falsy owner must not bypass the session check.
  const isSame = session && (session === owner || session === ticketSession);
  if (!owner && !ticketSession) return { busy: false }; // no owner recorded at all
  if (isSame) return { busy: false };
  // Report the owner id that did not match (owner first, session as fallback).
  const workedBy = owner || ticketSession;
  const worker = assignment.worker;
  const pidAlive = worker && Number.isInteger(worker.pid) && worker.pid > 0 && alive(worker.pid);
  // `ticketAge` returns null for a missing/unparseable `updated`; null coerces
  // to 0 under `<`, which made such a ticket look fresh ("updated 0s ago").
  // Unknown age is not live: it only counts as fresh when a real age is under
  // the staleness window (a live worker pid still marks the ticket busy).
  const ageMs = ticketAge(ticket, nowMs);
  const fresh = staleMinutes !== undefined && ageMs !== null && ageMs < staleMinutes * 60_000;
  if (!pidAlive && !fresh) return { busy: false };
  return { busy: true, session: workedBy, id: ticket.id ?? id, ageMs };
}

// NAME  STATE  AGE  NEXT, with the stale hint on its own line under the table.
function formatTable(streams, now = Date.now()) {
  if (!streams.length) return "(no streams)";
  const rows = [["NAME", "STATE", "AGE", "NEXT"]];
  const extra = {};
  for (const s of streams) {
    if (s.state === "corrupt") rows.push([s.name, "CORRUPT", "", ""]);
    else rows.push([s.name, s.state, `${ageHours(s.written_at, now)}h`, cut(s.next, NEXT_CUT)]);
    // one indented extra line under the row keeps the four columns untouched
    if (s.state !== "corrupt" && s.held_by) extra[rows.length - 1] = `  held by ${s.held_by} (session ${s.held_session ?? "-"}) since ${s.held_at}`;
    else if (s.state !== "corrupt" && s.handback_to) extra[rows.length - 1] = `  handed back to ${s.handback_to}`;
  }
  const width = (i) => rows.reduce((w, r) => Math.max(w, String(r[i]).length), 0);
  const w = [width(0), width(1), width(2)];
  const lines = [];
  rows.forEach((r, i) => {
    lines.push([String(r[0]).padEnd(w[0]), String(r[1]).padEnd(w[1]), String(r[2]).padEnd(w[2]), String(r[3])].join("  ").trimEnd());
    if (extra[i]) lines.push(extra[i]);
  });
  for (const s of streams) {
    if (s.state === "stale") lines.push(`stale (written ${ageHours(s.written_at, now)}h ago): not auto-resumed; /frood-next ${s.name} to resume`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- migration

// Fold the old single handoff.json into stream "default", then step it aside. Safe to call on every verb (and the hook).
export function migrate() {
  const legacy = handoffPath();
  if (!fs.existsSync(legacy)) return false;
  if (fs.existsSync(streamFile("default"))) return false; // already migrated (or written again since)
  let h;
  try {
    h = JSON.parse(fs.readFileSync(legacy, "utf8"));
  } catch {
    return false; // a corrupt legacy file is left alone; never fail a session start over it
  }
  const obj = {
    name: "default",
    repo: "",
    plan: h.plan ?? "",
    status: "active",
    next: h.next ?? "",
    done: h.done ?? "",
    waiting: h.waiting ?? "",
    written_at: h.written_at ?? new Date().toISOString(),
    written_by: "",
    consumed_at: h.consumed_at ?? null,
    done_at: null,
  };
  fs.mkdirSync(streamsDir(), { recursive: true });
  atomicWrite(streamFile("default"), JSON.stringify(obj, null, 2) + "\n");
  let target = `${legacy}.migrated`;
  for (let i = 2; fs.existsSync(target); i++) target = `${legacy}.migrated.${i}`;
  try {
    fs.renameSync(legacy, target);
  } catch {}
  return true;
}

// ---------------------------------------------------------------- events and acks (append-only)

function jsonLines(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line);
      if (v && typeof v === "object" && typeof v.key === "string" && v.key) out.push(v);
    } catch {
      // an unreadable line is skipped: one bad append must never stop a read
    }
  }
  return out;
}

// Append one event line, unless its key is already present. Returns false for a duplicate (the check runs under the lock).
export function appendEvent(name, ev) {
  checkName(name);
  if (!ev || typeof ev.key !== "string" || !ev.key) throw new Error("an event needs a key");
  return withStreamLock(name, () => appendEventLocked(name, ev));
}

function appendEventLocked(name, ev) {
  if (jsonLines(eventsFile(name)).some((l) => l.key === ev.key)) return false;
  const { key, kind, run, out, ...rest } = ev;
  const line = { key, kind, at: ev.at ?? new Date().toISOString(), ...(run !== undefined ? { run } : {}), ...(out !== undefined ? { out } : {}), ...rest };
  fs.mkdirSync(streamsDir(), { recursive: true });
  fs.appendFileSync(eventsFile(name), JSON.stringify(line) + "\n");
  return true;
}

// Deduped events: the first line for a key wins, later duplicates are ignored.
export function readEvents(name) {
  checkName(name);
  const seen = new Set();
  const out = [];
  for (const e of jsonLines(eventsFile(name))) {
    if (seen.has(e.key)) continue;
    seen.add(e.key);
    out.push(e);
  }
  return out;
}

// Every ack line as written (decision lines and `resolved: true` lines), in file order.
export function readAckLines(name) {
  checkName(name);
  return jsonLines(acksFile(name));
}

// key -> action for every event the desk has decided on (first line per key wins).
export function readAcks(name) {
  const m = new Map();
  for (const line of readAckLines(name)) if (!m.has(line.key)) m.set(line.key, line.action ?? "");
  return m;
}

// Append an ack; a no-op when the same key already has a line with the same meaning (one decision line, one resolved line).
export function appendAck(name, key, action = "", { resolved = false, ticket } = {}) {
  checkName(name);
  if (!key) throw new Error("an ack needs a key");
  return withStreamLock(name, () => {
    if (jsonLines(acksFile(name)).some((l) => l.key === key && Boolean(l.resolved) === Boolean(resolved))) return false;
    const line = { key, at: new Date().toISOString(), action: action ?? "" };
    if (ticket) line.ticket = ticket;
    if (resolved) line.resolved = true;
    fs.mkdirSync(streamsDir(), { recursive: true });
    fs.appendFileSync(acksFile(name), JSON.stringify(line) + "\n");
    return true;
  });
}

// Events nobody has handled yet. `queued` is bookkeeping for the desk's dead detection, and `child` (handoff.mjs child,
// written by /frood-ticket for /frood-learn) is a record of a child session: neither is something to act on. Until
// 2026-11-25 a `child` event reached the desk's decideStep and paged "ESCALATE unknown-event child:…".
// `claim` (handoff.mjs claim) records who held the stream, for /frood-learn: also never something to act on.
export const isBookkeepingEvent = (e) =>
  e?.kind === "queued" || e?.kind === "child" || e?.event === "child" || e?.kind === "claim" || e?.event === "claim" || e?.kind === "pool-change";
export function unhandled(name) {
  const acks = readAcks(name);
  return readEvents(name).filter((e) => !isBookkeepingEvent(e) && !acks.has(e.key));
}

// ---------------------------------------------------------------- the verbs (shared with T8's desk)

function saveStream(name, obj) {
  atomicWrite(streamFile(name), JSON.stringify(obj, null, 2) + "\n");
}

// Create or update a stream. By default a write is an end-of-session handoff: it clears consumed_at and the session
// claim. A write whose --session equals the current claim.session is a progress write: it keeps claim (refreshing
// claim.at) and keeps consumed_at, so the state (consumed) survives. Every other write releases the claim: no
// --session, a different session, or no current claim. A --release flag lets the holder hand off explicitly even
// with a matching --session. The lease keys (held_by, …) are untouched in every case.
// A write also resets status to "active" unless explicitly provided, because a new handoff means the stream is being worked on again.
// ---------------------------------------------------------------- follow-ups gate (handoff.mjs done gate)

// Read a plan file's text; null when it cannot be read (missing / unreadable -> unchanged behaviour).
function readPlanText(plan) {
  try { return fs.readFileSync(plan, "utf8"); } catch { return null; }
}

// Parse --followups-deferred: bare flag or empty value -> usage error (exit 2), thrown by the caller.
function deferredReasonOf(a) {
  if (!a.has("followups-deferred")) return undefined;
  const v = a.get("followups-deferred");
  if (v === undefined || v === "") throw new Error("--followups-deferred requires a non-empty reason");
  return v;
}

// The follow-ups gate for --status done and `done`. Returns { open, deferredInfo }.
// Throws (exit 5) when there are open follow-ups and no --followups-deferred.
// Plan empty / file missing / no Handoff / no header ⇒ open: 0, unchanged behaviour.
function followupsGate(plan, deferredReason) {
  if (!plan) return { open: 0, deferredInfo: undefined };
  const text = readPlanText(plan);
  if (text === null) return { open: 0, deferredInfo: undefined };
  const { items } = parseFollowups(text);
  const open = items.filter((it) => it.state === "open").length;
  if (open === 0) return { open: 0, deferredInfo: undefined };
  if (!deferredReason) {
    const e = new Error(`${open} open follow-ups in ${plan} — ticket or defer them (followups.mjs mark), or pass --followups-deferred "<reason>"`);
    e.exitCode = 5;
    throw e;
  }
  return { open, deferredInfo: { reason: deferredReason, open, at: new Date().toISOString() } };
}

export function writeStream(name, fields = {}) {
  checkName(name);
  const now = new Date().toISOString();
  if (fields.status !== undefined && !STATUSES.includes(fields.status)) throw new Error(`bad --status ${fields.status}`);
  return withStreamMutation(name, fields, (cur, nativeRepo) => {
    if (heldByOther(cur, fields.by)) throw heldError(name, cur);
    const status = fields.status ?? "active"; // a write always makes the stream active unless explicitly set
    const claim = cur?.claim;
    const isProgressWrite = fields.session !== undefined && claim?.session === fields.session && !fields.release;
    const obj = {
      name,
      repo: fields.repo ?? cur?.repo ?? "",
      plan: fields.plan !== undefined ? path.resolve(fields.plan) : cur?.plan ?? "",
      status,
      next: fields.next ?? cur?.next ?? "",
      done: fields.done ?? cur?.done ?? "",
      waiting: fields.waiting ?? cur?.waiting ?? "",
      written_at: now,
      written_by: fields.writtenBy ?? cur?.written_by ?? "",
      consumed_at: isProgressWrite ? cur?.consumed_at ?? null : null,
      done_at: status === "done" ? cur?.done_at ?? now : cur?.done_at ?? null,
      claim: isProgressWrite ? { ...claim, at: now } : null,
    };
    if (nativeRepo && !streamInScope(obj, nativeRepo)) throw new Error("Cannot move a Codex lease to another repo");
    if (cur?.noted_at) obj.noted_at = cur.noted_at;
    for (const k of LEASE_KEYS) obj[k] = cur?.[k] ?? null;
    obj.followups_deferred = fields.followupsDeferred !== undefined ? fields.followupsDeferred : (cur?.followups_deferred ?? null);
    // Resolve the effective pool from --pool and the --claude/--opencode aliases. Both aliases together,
    // or an alias conflicting with a --pool value, is a usage error.
    let pool = fields.pool;
    if (fields.claude && fields.opencode) throw new Error("--claude and --opencode cannot be passed together");
    if (fields.claude) {
      if (pool !== undefined && pool !== "claude") throw new Error(`--claude conflicts with --pool ${pool}; pass one only`);
      pool = "claude";
    }
    if (fields.opencode) {
      if (pool !== undefined && pool !== "opencode") throw new Error(`--opencode conflicts with --pool ${pool}; pass one only`);
      pool = "opencode";
    }
    if (pool !== undefined) {
      if (!POOL_PROFILES.includes(pool)) throw new Error(`bad --pool ${pool}; expected ${POOL_PROFILES.join(", ")}`);
      obj.pool_profile = pool;
    } else if (cur?.pool_profile !== undefined) {
      obj.pool_profile = cur.pool_profile; // preserve an existing profile; a missing field reads as `auto`
    }
    saveStream(name, obj);
    // Log a pool-change event when the profile actually changes (bookkeeping: the desk must not
    // page on it). appendEvent would re-acquire the stream lock, so append directly under this lock.
    const previous = cur?.pool_profile ?? "auto";
    if (pool !== undefined && previous !== pool) {
      fs.appendFileSync(eventsFile(name), JSON.stringify({ key: `pool-change:${name}:${Date.now()}`, kind: "pool-change", stream: name, pool_profile: pool, at: now }) + "\n");
    }
    return obj;
  });
}

/** `handoff.mjs pool --stream <n> <claude|opencode|auto>`: writes pool_profile to the pointer and appends
 *  a `pool-change` event. Rewrites nothing else on the pointer. The profile is a positional argument.
 */
function cmdPool(argv) {
  let name, pool;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--stream") name = argv[++i];
    else if (!argv[i].startsWith("--")) pool = argv[i];
    else throw new Error(`unexpected argument ${JSON.stringify(argv[i])}`);
  }
  if (!name) throw new Error("--stream is required");
  name = checkName(name);
  if (!pool) throw new Error(`--pool is required (one of ${POOL_PROFILES.join(", ")})`);
  if (!POOL_PROFILES.includes(pool)) throw new Error(`bad --pool ${pool}; expected ${POOL_PROFILES.join(", ")}`);
  return withStreamMutation(name, {}, (cur) => {
    if (!cur) {
      console.error(`handoff: no stream ${name}`);
      return 1;
    }
    const obj = { ...cur, pool_profile: pool };
    saveStream(name, obj);
    fs.appendFileSync(eventsFile(name), JSON.stringify({ key: `pool-change:${name}:${Date.now()}`, kind: "pool-change", stream: name, pool_profile: pool, at: new Date().toISOString() }) + "\n");
    console.log(JSON.stringify(obj));
    return 0;
  });
}

// The desk's update: next/done/waiting only — consumed_at and written_at stay as they are.
export function noteStream(name, fields = {}) {
  checkName(name);
  return withStreamMutation(name, fields, (cur) => {
    if (!cur) return null;
    if (heldByOther(cur, fields.by)) throw heldError(name, cur);
    const { state, ...obj } = cur;
    if (fields.next !== undefined) obj.next = fields.next;
    if (fields.done !== undefined) obj.done = fields.done;
    if (fields.waiting !== undefined) obj.waiting = fields.waiting;
    obj.noted_at = new Date().toISOString();
    saveStream(name, obj);
    return obj;
  });
}

// Mark consumed. Accepted for pending, consumed and stale streams (M4); parked and done are refused. With `session`
// the claim is enforced first, in the same lock acquisition (step 5 of /frood-next): a refused consume writes nothing at all.
export function consumeStream(name, { by, session, takeover = false } = {}) {
  checkName(name);
  return withStreamMutation(name, { by, session }, (cur, nativeRepo) => {
    if (!cur) return { code: 1, msg: `no stream ${name}` };
    // Repo scope: refused before any write and before the board-ticket guard; --takeover does not override.
    let currentRepo = nativeRepo;
    if (SCOPED()) {
      currentRepo ??= repoScope(process.cwd());
      if (!streamInScope(cur, currentRepo)) return scopeRefusal(name, cur, currentRepo);
    }
    if (cur.state === "parked" || cur.state === "done") return { code: 1, msg: `stream ${name} is ${cur.state}` };
    const ticket = streamTicket(cur, currentRepo, name);
    const conflict = nativeTicketConflict(ticket, name, by, session);
    if (conflict) return conflict;
    let claim;
    let expired;
    if (session !== undefined) {
      const d = resolveClaim(name, cur.claim, session, Date.now(), takeover);
      if (d.code !== 0) return d;
      claim = d.claim;
      expired = d.expired;
      // Board-ticket liveness guard: a `working` ticket owned by another live session must not be silently consumed.
      const b = boardTicketBusy(cur.repo, ticket, name, session, Date.now());
      if (b.busy) {
        const ageText = b.ageMs === null ? "unknown" : `${fmtAge(b.ageMs)} ago`;
        if (!takeover) return { code: 6, msg: `stream ${name} ticket ${b.id} is worked by session ${b.session} (board, updated ${ageText}); re-run with --takeover to take it over` };
        const takeAt = new Date().toISOString();
        fs.appendFileSync(leaseFile(name), JSON.stringify({
          key: `takeover:${takeAt}`, kind: "takeover", from: "board", from_session: b.session, to: null, to_session: session ?? null, at: takeAt
        }) + "\n");
      }
    }
    const { state, ...obj } = cur;
    if (session !== undefined) obj.claim = claim;
    if (!obj.consumed_at) obj.consumed_at = new Date().toISOString();
    saveStream(name, obj);
    const out = { code: 0, value: obj };
    if (expired) out.note = claimExpiredLine(name, expired);
    return out;
  });
}

export function markDone(name, fields = {}) {
  checkName(name);
  return withStreamMutation(name, fields, (cur) => {
    if (!cur) return null;
    const { state, ...obj } = cur;
    if (fields.followupsDeferred) obj.followups_deferred = fields.followupsDeferred;
    obj.status = "done";
    obj.done_at = new Date().toISOString();
    obj.held_by = obj.held_session = obj.held_at = obj.held_repo = null; // a done stream is not held
    obj.held_parent = null; // like the lease above: a done stream has no parent to wake either
    obj.claim = null; // and nobody is working it
    saveStream(name, obj);
    return obj;
  });
}

// Take the lease for harness `by`. Runs entirely under the stream lock; the audit line is a raw append (never
// appendEvent/appendAck/withStreamLock in here: the lock is not re-entrant). Returns {code, msg?, value?, note?}.
// With `session` the session claim is decided and written inside that same lock acquisition, so a refused claim
// (exit 4) leaves the pointer byte-identical: not even held_session moves.
// `parent` is the nested session's parent id (a Claude Code peer-mail transcript id or a `local_<uuid>` host id,
// `get_session self`'s parentSessionId): it is mailed alongside the held session and woken instead of the owner
// when the child goes idle. It is stored as `held_parent` and cleared with the lease.
export function claimStream(name, by, { session, takeover = false, parent } = {}) {
  checkName(name);
  return withStreamMutation(name, { by, session }, (cur, nativeRepo) => {
    if (!cur) return { code: 1, msg: `no stream ${name}` };
    // Repo scope: a stream outside this orchestrator's repo is refused before any write and before the
    // board-ticket guard; --takeover does not override. Pointer and events stay byte-identical.
    let currentRepo = nativeRepo;
    if (SCOPED()) {
      currentRepo ??= repoScope(process.cwd());
      if (!streamInScope(cur, currentRepo)) return scopeRefusal(name, cur, currentRepo);
    }
    if (cur.state === "parked" || cur.state === "done") return { code: 1, msg: `stream ${name} is ${cur.state}` };
    const { state, ...obj } = cur;
    const now = new Date().toISOString();
    const ticket = streamTicket(cur, currentRepo, name);
    const conflict = nativeTicketConflict(ticket, name, by, session);
    if (conflict) return conflict;
    let claim;
    let expired;
    if (session !== undefined) {
      const d = resolveClaim(name, cur.claim, session, Date.now(), takeover);
      if (d.code !== 0) return d;
      claim = d.claim;
      expired = d.expired;
      // Board-ticket liveness guard: a `working` ticket owned by another live session must not be silently claimed.
      const b = boardTicketBusy(cur.repo, ticket, name, session, Date.now());
      if (b.busy) {
          const ageText = b.ageMs === null ? "unknown" : `${fmtAge(b.ageMs)} ago`;
        if (!takeover) return { code: 6, msg: `stream ${name} ticket ${b.id} is worked by session ${b.session} (board, updated ${ageText}); re-run with --takeover to take it over` };
        fs.appendFileSync(leaseFile(name), JSON.stringify({
          key: `takeover:${now}`, kind: "takeover", from: "board", from_session: b.session, to: by ?? null, to_session: session ?? null, at: now
        }) + "\n");
      }
    }
    if (cur.held_by === by) {
      if (session !== undefined) obj.held_session = session;
      // Same harness re-claim: an explicit --parent wins; without it a same-session re-claim keeps the
      // recorded parent (the nested child refreshing its claim) while a different session drops it.
      obj.held_parent = parent ?? (session === cur.held_session ? (cur.held_parent ?? null) : null);
      obj.handback_to = null;
    } else if (!cur.held_by) {
      Object.assign(obj, { held_by: by, held_session: session ?? null, held_at: now, taken_from: null, handback_to: null, held_parent: parent ?? null });
    } else {
      if (!takeover) return { code: 3, msg: heldLine(name, cur) };
      const from = { by: cur.held_by, session: cur.held_session };
      Object.assign(obj, { held_by: by, held_session: session ?? null, held_at: now, taken_from: from.by, handback_to: null, held_parent: parent ?? null });
      const line = { key: `takeover:${now}`, kind: "takeover", from: from.by, from_session: from.session, to: by, to_session: session ?? null, at: now };
      fs.appendFileSync(leaseFile(name), JSON.stringify(line) + "\n");
    }
    if (session !== undefined) obj.claim = claim;
    // Record the repo this orchestrator ran in when it took the lease (repo-scoped streams only).
    if (currentRepo) obj.held_repo = currentRepo;
    saveStream(name, obj);
    // Record every claim on the stream so /frood-learn can collect claimants
    // even after the stream is done (held_session / session cleared). Written
    // after saveStream so a failed save leaves no orphan claim line.
    if (session !== undefined) {
      fs.appendFileSync(eventsFile(name), JSON.stringify({
        key: `claim:${name}:${session}`,
        kind: "claim",
        event: "claim",
        session,
        by,
        at: now,
      }) + "\n");
    }
    const out = { code: 0, value: obj };
    if (expired) out.note = claimExpiredLine(name, expired);
    return out;
  }, { claiming: true });
}

// Give the lease up (only lease fields change). `to` records who should pick it up next. The holder's release also
// clears the session claim: the session is handing the stream over, so the next /frood-next must not meet its own ghost.
// A release by a harness that does not hold the lease leaves a live claim alone (it is not giving anything up).
export function releaseStream(name, by, { to, session } = {}) {
  checkName(name);
  return withStreamMutation(name, { by, session }, (cur) => {
    if (!cur) return { code: 1, msg: `no stream ${name}` };
    const { state, ...obj } = cur;
    const now = new Date().toISOString();
    if (!cur.held_by) {
      if (to === undefined) return { code: 0, value: obj };
      obj.handback_to = to;
    } else if (cur.held_by === by) {
      Object.assign(obj, { held_by: null, held_session: null, held_at: null, held_parent: null, held_repo: null, handback_to: to ?? null, claim: null });
    } else {
      return { code: 3, msg: heldLine(name, cur) };
    }
    if (to !== undefined) {
      const line = { key: `handback:${now}`, kind: "handback", from: by, to, at: now };
      fs.appendFileSync(leaseFile(name), JSON.stringify(line) + "\n");
    }
    saveStream(name, obj);
    return { code: 0, value: obj };
  });
}

const tombstoneFile = (name) => path.join(streamsDir(), ".pruned", checkName(name) + ".json");

// A reused name, a dangling symlink or an inaccessible pointer must not hide live pages.
function pointerAbsent(name) {
  try {
    fs.lstatSync(streamFile(checkName(name)));
    return false;
  } catch (err) {
    return err.code === "ENOENT";
  }
}

export function prunedStream(name) {
  if (!pointerAbsent(name)) return null;
  try {
    const record = JSON.parse(fs.readFileSync(tombstoneFile(name), "utf8"));
    if (record?.name !== name || typeof record.pruned_at !== "string" || !Number.isFinite(Date.parse(record.pruned_at))
        || typeof record.repo !== "string" || (record.plan !== null && typeof record.plan !== "string")) return null;
    return record;
  } catch {
    return null;
  }
}

function writeTombstone(record) {
  atomicWrite(tombstoneFile(record.name), JSON.stringify(record, null, 2) + "\n");
}

function eligibleForPrune(s, now) {
  return s.state === "done" && typeof s.done_at === "string" && now - Date.parse(s.done_at) > DONE_KEEP_MS;
}

// Persist evidence before removing the pointer or any of its resolution history.
export function pruneStream(name) {
  checkName(name);
  withStreamLock(name, () => {
    const s = readStream(name);
    if (!s) {
      const prior = prunedStream(name);
      if (prior) writeTombstone(prior);
      return;
    }
    if (s.held_by === "codex") return;
    // The list snapshot can be stale by the time this lock is acquired.
    if (!eligibleForPrune(s, Date.now())) return;
    writeTombstone({
      name,
      pruned_at: new Date().toISOString(),
      repo: typeof s.repo === "string" ? s.repo : "",
      plan: typeof s.plan === "string" ? s.plan : null,
    });
    for (const file of [streamFile(name), eventsFile(name), acksFile(name), leaseFile(name)]) {
      try {
        fs.rmSync(file, { force: true });
      } catch {}
    }
  });
}

// ---------------------------------------------------------------- CLI

function parseArgs(argv) {
  const values = new Map();
  const flags = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`unexpected argument ${JSON.stringify(arg)}`);
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) flags.add(key);
    else {
      values.set(key, next);
      i++;
    }
  }
  return { has: (k) => flags.has(k) || values.has(k), get: (k) => values.get(k) };
}

function usage() {
  console.error(
    "usage: handoff.mjs write --stream <n> --plan <p> --next <text> [--done <text>] [--waiting <text>] [--repo <dir>]\n" +
      "                  [--status active|parked|done] [--written-by <id>] [--session <id>] [--release]\n" +
      "                  [--pool auto|claude|opencode] [--claude | --opencode]\n" +
    "                  [--followups-deferred <reason>]   (only meaningful with --status done; see the follow-ups gate)\n" +
      "       handoff.mjs pool --stream <n> <auto|claude|opencode>   (writes pool_profile to the pointer and appends a pool-change event)\n" +
      "       handoff.mjs note --stream <n> [--next <text>] [--done <text>] [--waiting <text>]\n" +
      "       handoff.mjs show [--stream <n>] | consume [--stream <n>] | list [--json]\n" +
      "       handoff.mjs tombstone <name> --by human --note <text>\n" +
      "       handoff.mjs ack --stream <n> --key <k> [--action <line>] [--ticket <slug>] [--resolved]\n" +
      "       handoff.mjs done --stream <n> [--followups-deferred <reason>]\n" +
      "       handoff.mjs claim --stream <n> --by <cc|oc|codex> [--session <id>] [--parent <id>] [--takeover]\n" +
      "       handoff.mjs release --stream <n> --by <cc|oc|codex> [--to <cc|oc|codex>]\n" +
      "       handoff.mjs child --stream <n> --session <id> --harness <opencode|claude-code|codex> --role <worker|critic|scout|senior|nested|orchestrator>\n" +
      "       Codex requires --by codex --session <thread UUID> on claim, consume, note, write, done and release. Release before transferring.\n" +
      "       (write and note also take --by <cc|oc|codex>; exit 3 = held by the other harness; exit 4 = claimed by a live session with --session;\n" +
    "        exit 5 = refused: open follow-ups in the plan's Handoff, ticket or defer them, or pass --followups-deferred;\n" +
    "        exit 6 = the stream's board ticket is worked by another live session with --session; --takeover overrides;\n" +
    "        exit 7 = the stream belongs to another repo; cross-repo work goes to /frood-ticket <repo>)",
  );
}

// Validate --by / --to / --session; throws (exit 2) on a bad value. Returns the parsed values.
function leaseArgs(a, { requireBy = false } = {}) {
  const pick = (k) => {
    if (!a.has(k)) return undefined;
    const v = a.get(k);
    if (!HARNESSES.includes(v)) throw new Error(`--${k} must be cc or oc or codex`);
    return v;
  };
  const by = pick("by");
  if (requireBy && by === undefined) throw new Error("--by must be cc or oc or codex");
  const to = pick("to");
  let session;
  if (a.has("session")) {
    session = a.get("session");
    if (typeof session !== "string" || !SESSION_RE.test(session)) throw new Error("bad --session");
  }
  return { by, to, session };
}

function requireStream(a) {
  const n = a.get("stream");
  if (n === undefined) throw new Error("--stream is required");
  return checkName(n);
}

function leaseResult(out) {
  if (out.code !== 0) {
    console.error(`handoff: ${out.msg}`);
    return out.code;
  }
  console.log(JSON.stringify(out.value));
  if (out.note) console.error(out.note);
  return 0;
}

function cmdClaim(a) {
  const { by, session } = leaseArgs(a, { requireBy: true });
  // A parent is only ever mailed alongside a held session: --parent needs --session.
  let parent;
  if (a.has("parent")) {
    parent = a.get("parent");
    if (typeof parent !== "string" || !SESSION_RE.test(parent)) throw new Error("bad --parent");
    if (session === undefined) throw new Error("--parent requires --session");
  }
  const name = requireStream(a);
  const out = claimStream(name, by, { session, takeover: a.has("takeover"), parent });
  if (out.code === 0) out.value = readStream(name);
  return leaseResult(out);
}

function cmdRelease(a) {
  const { by, to, session } = leaseArgs(a, { requireBy: true });
  const name = requireStream(a);
  const out = releaseStream(name, by, { to, session });
  if (out.code === 0) out.value = readStream(name);
  return leaseResult(out);
}

function cmdWrite(a, name) {
  const { by, session } = leaseArgs(a);
  const release = a.has("release");
  const plan = a.get("plan");
  if (!plan) throw new Error("--plan is required");
  if (!fs.existsSync(plan)) throw new Error(`plan file not found: ${plan}`);
  const next = a.get("next");
  if (!next) throw new Error("--next is required");
  const status = a.get("status");
  const deferred = deferredReasonOf(a);
  let deferredInfo;
  if (status === "done") {
    // The follow-ups gate: refuse --status done while open follow-ups remain, unless deferred.
    const g = followupsGate(plan, deferred); // throws (exit 5) before anything is written
    deferredInfo = g.deferredInfo;
  }
  const obj = writeStream(name, {
    plan,
    next,
    session,
    release,
    done: a.has("done") ? a.get("done") ?? "" : undefined,
    waiting: a.has("waiting") ? a.get("waiting") ?? "" : undefined,
    repo: a.get("repo"),
    status,
    writtenBy: a.get("written-by"),
    by,
    pool: a.get("pool"),
    claude: a.has("claude"),
    opencode: a.has("opencode"),
    followupsDeferred: deferredInfo,
  });
  console.log(JSON.stringify(obj));
  return 0;
}

function cmdNote(a, name) {
  const { by, session } = leaseArgs(a);
  const obj = noteStream(name, {
    session,
    by,
    next: a.has("next") ? a.get("next") ?? "" : undefined,
    done: a.has("done") ? a.get("done") ?? "" : undefined,
    waiting: a.has("waiting") ? a.get("waiting") ?? "" : undefined,
  });
  if (!obj) {
    console.error(`handoff: no stream ${name}`);
    return 1;
  }
  console.log(JSON.stringify(obj));
  return 0;
}

// Tickets sitting in this repo's board that no stream points at: work somebody created and forgot
// to hand off. A board ticket is recognised by its `schema` field; a file without one was
// hand-written and was never on the board at all (that is the failure `/frood-ticket` prevents).
export function unstreamedTickets(dir = process.cwd(), streams = listStreams()) {
  const ticketsDir = path.join(dir, ".opencode", "board", "tickets");
  let files;
  try {
    files = fs.readdirSync(ticketsDir, { withFileTypes: true });
  } catch {
    return []; // no board in this directory: nothing to report
  }
  const refs = streams.flatMap((s) => [s?.plan, s?.next].map((v) => String(v ?? "")));
  const out = [];
  for (const ent of files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    let t;
    try {
      t = JSON.parse(fs.readFileSync(path.join(ticketsDir, ent.name), "utf8"));
    } catch {
      continue; // unreadable is the board's quarantine case, not a silent work item
    }
    const id = typeof t?.id === "string" && t.id ? t.id : ent.name.replace(/\.json$/, "");
    if (!t || typeof t !== "object" || t.schema === undefined) {
      out.push({ id, kind: "hand-written, not on the board" });
      continue;
    }
    if (t.schema !== 1 || t.stage !== "queued") continue; // only queued tickets are waiting for a session
    // a stream already names it (whole-token match: "m1" is named by "plan-m1.md" but not hidden by "plan-m10.md")
    const tok = new RegExp(`(^|[^A-Za-z0-9_])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^A-Za-z0-9_])`);
    if (refs.some((r) => tok.test(r))) continue;
    out.push({ id, kind: `queued, not in any stream` });
  }
  return out;
}

function cmdShow(a) {
  const named = a.get("stream");
  const allRepos = a.has("all-repos");
  const scoped = SCOPED();
  const currentRepo = scoped ? repoScope(process.cwd()) : null;
  const inScope = (s) => !scoped || streamInScope(s, currentRepo);
  if (named !== undefined) {
    checkName(named);
    const s = readStream(named);
    if (!s) {
      console.error(`handoff: no stream ${named}`);
      return 1;
    }
    if (scoped && !streamInScope(s, currentRepo)) {
      console.error(`handoff: ${scopeRefusal(named, s, currentRepo).msg}`);
      return 7;
    }
    console.log(JSON.stringify(s));
    return s.state === "pending" ? 0 : 1;
  }
  const all = listStreams();
  const streams = allRepos ? all : all.filter(inScope);
  const pending = streams.filter((s) => s.state === "pending");
  if (pending.length === 1) {
    console.log(JSON.stringify(pending[0]));
    return 0;
  }
  console.log(formatTable(streams));
  const hidden = all.length - streams.length;
  if (hidden > 0) console.log(`${hidden} stream(s) in other repos hidden (--all-repos to list)`);
  // Exit 1 means no single pending stream, so nothing here is resumed for the owner: list the tickets
  // that no stream names, in case the work exists only on the board (or only as a hand-written file).
  const stray = unstreamedTickets(process.cwd(), all);
  if (stray.length) {
    console.log(`\nunstreamed tickets in ${process.cwd()}:`);
    for (const t of stray) console.log(`  ${t.id} — ${t.kind}`);
  }
  return 1;
}

function cmdConsume(a) {
  let target = a.get("stream");
  const scoped = SCOPED();
  const currentRepo = scoped ? repoScope(process.cwd()) : null;
  const inScope = (s) => !scoped || streamInScope(s, currentRepo);
  if (target === undefined) {
    const pending = listStreams().filter((s) => s.state === "pending" && inScope(s));
    if (!pending.length) {
      console.log("null"); // the old shape for "nothing to resume"
      return 1;
    }
    if (pending.length > 1) {
      console.error(`handoff: ${pending.length} streams pending; name one with --stream`);
      return 2;
    }
    target = pending[0].name;
  }
  const { by, session } = leaseArgs(a);
  const takeover = a.has("takeover");
  const out = consumeStream(target, { by, session, takeover });
  if (out.code !== 0) {
    console.error(`handoff: ${out.msg}`);
    return out.code;
  }
  console.log(JSON.stringify(out.value));
  if (out.note) console.error(out.note);
  return 0;
}

function cmdList(a) {
  const now = Date.now();
  for (const s of listStreams(now)) {
    if (eligibleForPrune(s, now)) pruneStream(s.name);
  }
  const all = listStreams();
  if (a.has("json")) {
    const rows = all.map((s) => (s.state === "corrupt" ? { name: s.name, state: s.state, unhandled: 0 } : { ...s, unhandled: unhandled(s.name).length }));
    console.log(JSON.stringify(rows));
  } else {
    console.log(formatTable(all));
  }
  return 0;
}

function cmdAck(a, name) {
  const key = a.get("key");
  if (!key) throw new Error("--key is required");
  const resolved = a.has("resolved");
  const action = a.get("action");
  if (!resolved && action === undefined) throw new Error("--action or --resolved is required");
  if (!readEvents(name).some((e) => e.key === key)) {
    console.error(`handoff: no event ${key} in stream ${name}`);
    return 1;
  }
  appendAck(name, key, action ?? "", { resolved, ticket: a.get("ticket") });
  console.log(JSON.stringify(resolved ? { key, resolved: true } : { key, action: action ?? "" }));
  return 0;
}

function cmdDone(a, name) {
  const cur = readStream(name);
  if (!cur) {
    console.error(`handoff: no stream ${name}`);
    return 1;
  }
  const deferred = deferredReasonOf(a);
  const g = followupsGate(cur.plan, deferred); // throws (exit 5) before anything is written
  const obj = markDone(name, { ...leaseArgs(a), followupsDeferred: g.deferredInfo });
  console.log(JSON.stringify(obj));
  return 0;
}

function childLease(name, owner, repo) {
  const stream = readStream(name);
  if (!owner || stream?.status !== "active" || stream.held_by !== "codex" ||
      stream.held_session !== owner || stream.claim?.session !== owner ||
      !Number.isFinite(Date.parse(stream.held_at)) || !Number.isFinite(Date.parse(stream.claim.at)) ||
      stream.held_repo !== repo || !streamInScope(stream, repo)) {
    throw new Error("Codex child requires an active parent lease in this repository");
  }
  return stream;
}

function appendChild(name, event) {
  if (event.harness !== "codex") {
    return withStreamLock(name, () => {
      const stream = readStream(name);
      if (stream?.held_by === "codex") throw heldError(name, stream);
      return appendEventLocked(name, event);
    });
  }
  const owner = process.env.CODEX_THREAD_ID;
  const repo = repoScope();
  const before = childLease(name, owner, repo);
  assertCodexChild({ session: event.session, role: event.role, owner, repo });
  // A release and re-claim by the same parent also invalidates the verified snapshot.
  return withStreamLock(name, () => {
    const current = childLease(name, owner, repo);
    if (current.held_at !== before.held_at || current.claim.at !== before.claim.at || current.repo !== before.repo) {
      throw new Error("Codex lease changed during child verification");
    }
    return appendEventLocked(name, event);
  });
}

// Append a `child` event to a stream's events.jsonl, recording a child session
// (a Codex child, an OpenCode worker/critic, a Claude Code subagent, or a nested Claude Code
// session) so /frood-learn <stream> can collect and review it. Dedupes by key
// so re-recording the same child is a no-op. Never touches the stream pointer.
function cmdChild(a) {
  const name = requireStream(a);
  const session = a.get("session");
  if (typeof session !== "string" || !SESSION_RE.test(session)) throw new Error("bad --session");
  const harness = a.get("harness");
  if (!CHILD_HARNESSES.includes(harness)) throw new Error("--harness must be opencode or claude-code or codex");
  const role = a.get("role");
  if (!CHILD_ROLES.includes(role)) throw new Error("--role must be one of " + CHILD_ROLES.join(","));
  const key = `child:${name}:${session}`;
  const added = appendChild(name, {
    key,
    kind: "child",
    event: "child",
    session,
    harness,
    role,
    ts: new Date().toISOString(),
  });
  if (!added) {
    console.log(JSON.stringify({ key, event: "child", session, harness, role, duplicate: true }));
    return 0;
  }
  console.log(JSON.stringify({ key, event: "child", session, harness, role }));
  return 0;
}

async function cmdTombstone(name, a) {
  checkName(name);
  if (a.get("by") !== "human") throw new Error("tombstone requires --by human");
  const note = a.get("note")?.trim();
  if (!note) throw new Error("tombstone requires a non-empty --note");
  // Load the desk only for this CLI operation, after handoff has finished initializing.
  const { pendingEscalations } = await import("./desk.mjs");
  const hidden = withStreamLock(name, () => {
    if (!pointerAbsent(name)) throw new Error("stream pointer exists or cannot be checked");
    if (prunedStream(name)) return 0;
    const count = pendingEscalations().filter((row) => row.stream === name).length;
    writeTombstone({ name, pruned_at: new Date().toISOString(), repo: "", plan: null, note });
    return count;
  });
  console.log(`${name}: ${hidden} pending escalation rows hidden`);
  return 0;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === "tombstone") return cmdTombstone(rest[0], parseArgs(rest.slice(1)));
  migrate();
  // `pool` takes a positional profile arg (`pool --stream <n> <profile>`), which parseArgs rejects;
  // it parses its own argv.
  if (cmd === "pool") return cmdPool(rest);
  const a = parseArgs(rest);
  const name = a.get("stream") ?? "default";
  switch (cmd) {
    case "write":
      return cmdWrite(a, checkName(name));
    case "note":
      return cmdNote(a, checkName(name));
    case "show":
      return cmdShow(a);
    case "consume":
      return cmdConsume(a);
    case "list":
      return cmdList(a);
    case "ack":
      return cmdAck(a, checkName(name));
    case "done":
      return cmdDone(a, checkName(name));
    case "claim":
      return cmdClaim(a);
    case "release":
      return cmdRelease(a);
    case "child":
      return cmdChild(a);
    default:
      usage();
      return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code)).catch((e) => {
    console.error(`handoff: ${e.message}`);
    process.exit(e.exitCode ?? 2);
  });
}
