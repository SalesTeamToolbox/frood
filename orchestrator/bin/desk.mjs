#!/usr/bin/env node
// The desk: a flat-context /frood-desk session watches its streams (bin/handoff.mjs) through this CLI.
//
//   node desk.mjs status [--json]
//   node desk.mjs seat claim --session <id> [--repo <dir>] [--parent <id>] [--force]
//   node desk.mjs seat heartbeat|release --session <id> [--repo <dir>]
//   node desk.mjs seat show [--repo <dir>] [--json]
//   node desk.mjs models
//   node desk.mjs watch --events [--interval 30] [--once] [--takeover] [--until-event <sec>] [--by cc|oc]
//   node desk.mjs daemon start [--interval 30] [--by cc|oc] [--takeover] | daemon _run (internal) [--wait-lock] | daemon stop | daemon status
//   node desk.mjs daemon auto-train --pause <repo> | --resume <repo>
//   node desk.mjs step <stream> <key> [--by cc|oc]
//   node desk.mjs resolve <stream> <key> --note "<what you did>" [--by cc|oc]
//   node desk.mjs verdict <stream> <run> --findings <path>
//   node desk.mjs merge-check <stream> <run>
//
// `<run>` is the part of the EVENT key between `run:` and `:done` (`verdict:<run>` likewise): a run id is
// `<ticket>/<run>` — e.g. `m6a-desk-minors/worker-r1` — so one stream carries many tickets. Legacy un-prefixed ids
// (`worker-r1`) already written in a stream still step, verdict and merge-check.
//
// status: first a `watch <live|stale|none> ...` line naming the desk-watch lock owner (harness, session, pid,
//   heartbeat age, liveness) so any /frood-desk session can tell a live owner (talk to them) from a stale one (safe to
//   take over) — then per active or parked stream `<name>  <state>  next: <80>  unhandled=<n>[ held=<h>]`, then one
//   row per run `  <run>  <agent>  queued|running|done <outcome>|dead|verdict <effective>  <age>m` — with a
//   `dead` row that carries `  dead wrapper, live tree?` appended when the run's worktree has writes NEWER than
//   its run-dead event (restart reconciliation: the wrapper died but the agent may have lived on — never
//   relaunch on an unverified run-dead; see the checklist in commands/frood-orchestrator.md). --json gives a run row
//   `live_tree: true|false` (present on dead rows only).
//   --json prints `{streams: [...], watch: {...}|null}` (stream rows carry `held_by`, null when free).
//   ` held=<h>` is the stream lease (bin/handoff.mjs): the harness that holds the stream.
// watch --events: polls every active stream. A run with a `queued` event and no `run-done`/`run-dead` whose oc-worker
//   is gone gets a `run-dead` event. Every unhandled event not yet printed by this process is one stdout line
//   `EVENT <stream> <key> <kind> <outcome|effective|->` (a new watcher replays unhandled events once; `queued` is never
//   printed). stdout carries only EVENT lines; diagnostics go to stderr. One watcher at a time (lock desk-watch.lock):
//   a second one exits 3 naming the owner (pid, `--by` harness, session id, heartbeat age); a stale owner — dead,
//   zombie, recycled pid, or heartbeat past 3 x interval — is replaced without --takeover, --takeover kills a live
//   owner first (only when the recorded pid AND start match, so it never kills a stranger). --once polls once
//   without the lock. A zombie owner reads as stale, never as running: kill(pid, 0) still succeeds on zombies.
//   --until-event <sec>: takes the lock like plain watch and polls every --interval until one EVENT line was printed
//   (exit 0) or <sec> seconds passed with nothing (exit 4), so a harness without a Monitor can block on one call.
//   Not combinable with --once.
//   --by <h> (cc|oc, the harness this desk runs in): a stream whose `held_by` is set and is not h is skipped entirely in
//   that poll (no EVENT lines, no run-dead synthesis; its events stay unprinted until it is released or handed back).
//   Without --by every stream is watched.
// daemon: the same loop headless. `daemon start` double-forks `daemon _run` (internal: takes the lock with
//   kind "daemon" and never returns until fenced or signalled); the parent exits 0 once the child owns the lock,
//   or the child's code (3 when a live owner holds it; with --wait-lock the child waits instead and the parent
//   exits 0 once the waiter is up). `daemon stop` SIGTERMs a live daemon (3 when a live
//   session holds the lock instead), clears a stale one. `daemon status` prints the `watch` line plus pending
//   escalations. The driver executes ACTION lines itself (critic prompt + headless oc-worker, detached resume,
//   board-verified ff-merge path) and records escalations once per key. ORCH_DAEMON_DRY_RUN=1
//   rehearses the actions. The holder and nested parent receive peer-mail. Orphan pages fall
//   back to the repo's top-level seat via digest-queue.jsonl, even for urgent items. A live
//   parent still receives the nested wake-up once per claim. Legacy watch-owner mail and
//   desktop notices require desk_desktop_notify or ORCH_DESKTOP_NOTIFY=1.
//   That same wake-up also fires when a
//   ticket reaches a terminal state the owner should hear about through that session — `ESCALATE merge`
//   (ready, or merged by the daemon itself), `ESCALATE senior`, `ESCALATE owner-signoff` — so the owner never
//   has to watch `status` for a merge. (`ESCALATE scope-loop` — the fence rejected the same path set twice in a
//   row for one ticket; fence verdicts are uncounted, so ROUND_CAP never bounds them — is an ordinary dpage
//   escalation, not one of these wake-ups.) Quiet for `ACTION resume-worker`, critic dispatches and retries, and
//   held streams only (it reaches a session, never the desktop). Once-only is the one ledger in
//   state.json, shared with dpage and keyed by stream+event (`pagedIds`), so one stream's escalation can
//   never suppress another's same-named event; ORCH_DAEMON_DRY_RUN=1 keeps a wake-up out of the file so a
//   rehearsal cannot consume a key a live run still has to act on.
//   That shared identity is a deliberate coupling: a completion wake-up for (stream, key) makes a later
//   `handleEvent` for the same stream+key return `paged` before acting, and a later `dpage` for it silent.
//   Safe because events are acked first — an entry suppresses only a second report of one event, never a
//   distinct event — and because the ledger key carries the stream, so no other stream can match it.
//   A session-driven `ACTION critic` / `ACTION resume-worker` decision (the desk returns
//   `session-driven` and never acts) wakes the holder the same way — `desk: <run> finished —
//   your move`, once per key, class `now`, with the ACTION line, the worker's RESULT line and the
//   report path — then re-mails once `ORCH_DRIVEN_NUDGE_MIN` (default 10) minutes later while still
//   open, and past `ORCH_DRIVEN_ORPHAN_MIN` (default 30) pages the owner through the orphan path.
//   The desk still never runs the critic or the resume itself.
// step: one line for one event. Already acked and its action's effect is present -> `DONE <key>` (nothing to do);
//   acked without the effect -> the stored line again (retry after a crash or /clear); otherwise it decides, acks
//   and prints exactly one line: `ACTION critic <ticket.json> <out> <findings-r<N>.md> <N>`,
//   `ACTION resume-worker <command>` or `ESCALATE <reason> <path>`. Never runs git, never spawns anything.
//   An event of a **closed ticket** — its worktree has no `.git` entry (the worktree was removed after the merge, even
//   if an orphan directory remains) — is stale: step acks it with `STALE ticket-closed` plus a resolved ack for the key
//   and prints `DONE <key>`, so a fresh /frood-desk never replays a merged ticket's old run-done as `ACTION critic`.
//   The round is derived: 1 + the acks whose action starts `ACTION resume-worker` for the same ticket.
//   Every path it prints carries forward slashes (the stored ack line is the printed line).
//   --by <h>: a stream held by the other harness prints `HELD <stream> <holder>` and exits 0, acking nothing.
// verdict: runs verdict-gate's gate() on a findings file (paid), records the board round for the verdict
//   (board.mjs round, once per reviewed sha; a refusal becomes `boardRound` on the event and step later
//   escalates `board-round` instead of acting), stores the guarded-diff fields on the event (guarded /
//   guardedCheck / guardedSigned — a guarded diff without a senior/human signoff escalates `senior`, never
//   merges), appends the `verdict:<run>` event, resolved-acks
//   the critic's `run:<run>:done` (a reviewed run-done is handled: it leaves `unhandled`), and prints
//   `KEY verdict:<run>` (not an EVENT line: the desk runs step on that key itself).
// merge-check: the worktree is clean, HEAD = the verdict's reviewed_sha, base is an ancestor of HEAD (ff possible)
//   and the verdict is APPROVED -> `OK`; otherwise `FAIL <check>` (dirty|head-moved|not-ff|not-approved).
// Exit: 0 ok; 1 merge-check FAIL; 2 usage, IO, unknown stream/event/run or git failure; 3 another watcher holds a
//   live lock (stderr names the owner: pid, harness, session — message them, or --takeover a stale one per `status`);
//   4 watch --until-event: the deadline passed with no event.
// ORCH_NOW_MS replaces the clock (tests).
import "./no-window.mjs"; // hide console windows of every child process (Windows)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { appendAck, appendEvent, atomicWrite, listStreams, migrate, noteStream, orchRoot, prunedStream, readAckLines, readEvents, readStream, repoFromPlan, streamInScope, streamsDir, unhandled } from "./handoff.mjs";
import { gate } from "./verdict-gate.mjs";
import { checkScope, diffFrom, matchAny } from "./scope-check.mjs";
import { workerOutcome } from "./outcome.mjs";
import { holderSession, openEscalations, orphanLedgerKey, parentSession, resolvePeerSession, sessionSeen, streamOrphaned, ticketResolved } from "./orphan.mjs";
export { streamOrphaned } from "./orphan.mjs";
import { killPid, processStart, isZombie, sameStart } from "./proc-tree.mjs";
import { agentModel, isPolicyFree, isDown, modelAllowed, policyReason } from "./pool-health.mjs";
import { chainFor, profileChain, subscriptionFirst } from "./chains.mjs";
import { slotConfig, readSample, allowedSlots, heldCount } from "./slots.mjs";
import { readCodexPace } from "./codex-pace.mjs";
import { paceChain, readPace } from "./pace-read.mjs";
import { statusLine as paceStatusLine } from "./cc-pace.mjs";
import { activeRuns } from "./oc-worker.mjs";
import { capStatus } from "./dispatch.mjs";
import { baseBranch, failedPath, signedSha } from "./train-batch.mjs";
import { ROUND_CAP, EXTEND_CAP, lapIndex, lapFloor, lapCounted, roundCap } from "./round-cap.mjs";

import { orchDir } from "./usage.mjs";
import { desktopNotify } from "./settings.mjs";

const NEXT_CUT = 80;
const DEFAULT_INTERVAL_S = 30;
// Derived from this module's location so the desk's resume line names the checkout it runs from.
const ORPHAN_NOTICE = fileURLToPath(new URL("./orphan-notice.mjs", import.meta.url));
// ORCH_OC_WORKER: tests point the daemon's spawns at a stub that records its argv.
const OC_WORKER = process.env.ORCH_OC_WORKER || fileURLToPath(new URL("./oc-worker.mjs", import.meta.url)).replace(/\\/g, "/");
const nowMs = () => (process.env.ORCH_NOW_MS ? Number(process.env.ORCH_NOW_MS) : Date.now());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isStr = (v) => typeof v === "string";

// ---------------------------------------------------------------- mail class (notice / digest / now)

// `ORCH_DIGEST_MIN`: parsed like the other ORCH_* numbers at use time (honours a test's env);
// `0` means flush every tick.
const digestMin = () => {
  const n = Number(process.env.ORCH_DIGEST_MIN);
  return Number.isFinite(n) && n >= 0 ? n : 15;
};

// A session-driven decision the holder has not acted on is re-mailed `ORCH_DRIVEN_NUDGE_MIN`
// (default 10) minutes after the first wake, and the owner is paged `ORCH_DRIVEN_ORPHAN_MIN`
// (default 30) minutes after it when the holder is gone or has not touched the stream since.
// Parsed like the other ORCH_* numbers at use time (honours a test's fake clock env).
export const drivenNudgeMin = () => {
  const n = Number(process.env.ORCH_DRIVEN_NUDGE_MIN);
  return Number.isFinite(n) && n >= 0 ? n : 10;
};
export const drivenOrphanMin = () => {
  const n = Number(process.env.ORCH_DRIVEN_ORPHAN_MIN);
  return Number.isFinite(n) && n >= 0 ? n : 30;
};
// How long the board phase gets after an APPROVED verdict before the desk
// escalates `merge-needs-board`. Read at use time so tests can move the clock.
export const mergeGraceMin = () => {
  const n = Number(process.env.ORCH_MERGE_GRACE_MIN);
  return Number.isFinite(n) && n >= 0 ? n : 10;
};

// Only the daemon queues (EGM F): `daemonRun` flips this on, and the interactive
// `/frood-desk` step/verdict paths (flag off) mail digest-class reasons at once exactly as
// today. Tests drive the daemon path through `setDigestEnabled(true)`.
let digestEnabled = false;
export function setDigestEnabled(on) {
  digestEnabled = !!on;
}
export const digestIsEnabled = () => digestEnabled;

// Digest is an allow-list of first tokens (EGM B). Everything else is `now` (fail open),
// explicitly including question, senior, owner-signoff, rounds-exhausted, worktree-escape,
// unreviewed-merge, scope-check-failed, every merge*, push-*, shipped-failed and every
// step2 <what>-failed. `mailClass` strips one leading `ESCALATE ` and matches the first token.
const DIGEST_PREFIX = ["worker-", "critic-", "agent-"];
const DIGEST_EXACT = new Set([
  "hold-stalled", "queued",
  "run-dead", "board-round", "findings-hashed", "verdict-failed",
  "scope-findings-failed", "resume-unparseable", "resume-spawn-failed",
  "step-failed", "no-ticket", "no-session", "review-unlinked", "unknown-event",
]);

// Classify a raw decision line as `notice`, `digest` or `now`.
export function mailClass(reason) {
  let r = String(reason ?? "");
  r = r.replace(/^ESCALATE\s+/i, ""); // one leading ESCALATE, case-insensitive like the wake hook
  const token = r.split(/\s+/, 1)[0] ?? "";
  if (!token) return "now";
  if (DIGEST_PREFIX.some((p) => token.startsWith(p))) return "digest";
  if (DIGEST_EXACT.has(token)) return "digest";
  return "now";
}

// ---------------------------------------------------------------- repo seats

function repoKey(dir) {
  const git = spawnSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { encoding: "utf8", timeout: 5000 });
  if (git.status === 0 && git.stdout?.trim()) {
    const root = path.dirname(git.stdout.trim());
    return realPath(root) ?? root;
  }
  // Preserve the target of a temporarily unavailable checkout.
  return realPath(dir) ?? path.resolve(dir);
}

const froodSeat = () => repoKey(path.dirname(REPO_ROOT));
function seatRoot(stream, key) {
  const events = eventsOf(stream);
  const file = events.get(`run:${runOfKey(key)}:queued`)?.ticket ?? events.get(key)?.ticket;
  const ticketRepo = file && readTicket(file)?.repo;
  return ticketRepo ? repoKey(ticketRepo) : froodSeat();
}

function seatFile(root) {
  const hash = crypto.createHash("sha1").update(root).digest("hex").slice(0, 12);
  return path.join(orchDir(), "seats", hash + ".json");
}

function readSeat(root) {
  try {
    const seat = JSON.parse(fs.readFileSync(seatFile(root), "utf8"));
    return seat.root === root && seat.session && HELD_SESSION_RE.test(seat.session) ? seat : null;
  } catch { return null; }
}

function seatLive(seat) {
  if (!seat) return false;
  const min = Number(process.env.ORCH_SEAT_LIVE_MIN);
  const heartbeat = typeof seat.heartbeat_at === "number" ? seat.heartbeat_at : Date.parse(seat.heartbeat_at);
  const seen = Math.max(sessionSeen(seat.session) ?? -Infinity, Number.isFinite(heartbeat) ? heartbeat : -Infinity);
  return nowMs() - seen <= (Number.isFinite(min) && min >= 0 ? min : 120) * 60000;
}

// Serialize short file mutations only. Mail delivery runs outside this lock.
function exclusive(file, fn) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = file + ".lock";
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
      break;
    } catch (e) {
      if (e.code !== "EEXIST" || Date.now() >= deadline) throw e;
      try {
        const pid = Number(fs.readFileSync(lock, "utf8"));
        if (pid > 0 && !runIsLive({ pid })) fs.unlinkSync(lock);
      } catch {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { return fn(); } finally { fs.unlinkSync(lock); }
}

function cmdSeat({ args = [], repo = process.cwd(), session, parent, force, json, by }) {
  const [action] = args;
  if (args.length !== 1 || !["claim", "heartbeat", "release", "show"].includes(action)) throw Error("expected seat claim|heartbeat|release|show");
  const root = repoKey(repo);
  if (action === "show") {
    const seat = readSeat(root);
    const live = seatLive(seat);
    const queued = readDigestQueue().filter(it => it.seat === root);
    if (json) console.log(JSON.stringify({ root, seat, live, queued }));
    else {
      console.log(`${root}: ${seat?.session ?? "unclaimed"} (${live ? "live" : "inactive"}), ${queued.length} queued`);
      for (const it of queued) console.log(seatLine(it));
    }
    return 0;
  }
  if (!session || !HELD_SESSION_RE.test(session)) throw Error("expected --session <peer-mail id>");
  if (action === "claim" && (parent !== undefined || listStreams().some(s => s.held_session === session && s.held_parent))) {
    console.error("desk: nested sessions cannot claim a seat");
    return 4;
  }
  const file = seatFile(root);
  let previous;
  const result = exclusive(file, () => {
    const old = readSeat(root);
    const mine = old?.session === session;
    if (!mine && (action !== "claim" || (!force && seatLive(old)))) {
      console.error(`desk: seat for ${root} held by ${old?.session ?? "nobody"}`);
      return 3;
    }
    if (action === "release") fs.unlinkSync(file);
    else {
      const now = new Date(nowMs()).toISOString();
      const seat = mine ? old : { root, session, by: by ?? (session.startsWith("ses_") ? "oc" : "cc"), claimed_at: now };
      atomicWrite(file, JSON.stringify({ ...seat, heartbeat_at: now }) + "\n");
      if (!mine) previous = old?.session;
    }
    return 0;
  });
  if (previous) sendDeskMail(previous, `desk: seat for ${path.basename(root)} moved to ${session}`, root);
  return result;
}

// ---------------------------------------------------------------- digest queue

// Queue file lives next to the daemon state: ${ORCH_HOME||~}/.config/orchestrator/desk-daemon/.
const digestQueueFile = () => path.join(daemonDir(), "digest-queue.jsonl");
// Dry run: the queue lives in memory only (never written), keyed by its would-be file path so a
// test's scratch ORCH_HOME keeps its own queue (EGM J).
const digestQueueMemory = new Map();

function readDigestQueue() {
  const f = digestQueueFile();
  if (DAEMON_DRY()) {
    if (!digestQueueMemory.has(f)) digestQueueMemory.set(f, []);
    return digestQueueMemory.get(f);
  }
  try {
    if (!fs.existsSync(f)) return [];
    return fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}

function writeDigestQueue(items) {
  const f = digestQueueFile();
  if (DAEMON_DRY()) { digestQueueMemory.set(f, items.slice()); return; }
  fs.mkdirSync(daemonDir(), { recursive: true });
  const tmp = f + ".tmp." + process.pid;
  fs.writeFileSync(tmp, items.map((i) => JSON.stringify(i)).join("\n") + (items.length ? "\n" : ""));
  fs.renameSync(tmp, f); // atomic: tmp + rename
}

function mutateDigest(fn) {
  const update = () => writeDigestQueue(fn(readDigestQueue()));
  return DAEMON_DRY() ? update() : exclusive(digestQueueFile(), update);
}

// Remove only rows seen in the snapshot. A concurrent enqueue during peer-mail IO survives.
function removeDigest(rows) {
  if (!rows.length) return;
  const counts = new Map();
  for (const row of rows) {
    const id = JSON.stringify(row);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  mutateDigest(items => items.filter(row => {
    const id = JSON.stringify(row);
    if (!counts.get(id)) return true;
    counts.set(id, counts.get(id) - 1);
    return false;
  }));
}

function limitSeats(items) {
  const repos = new Map();
  const drop = new Set();
  for (const item of items) {
    if (!item.seat) continue;
    if (nowMs() - item.at >= 7 * 86400000) {
      console.log(`daemon: seat item expired ${item.stream}/${item.key} for ${item.seat}`);
      drop.add(item);
      continue;
    }
    if (!repos.has(item.seat)) repos.set(item.seat, new Map());
    const seen = repos.get(item.seat);
    const id = JSON.stringify([item.stream, item.key]);
    if (seen.has(id)) drop.add(item);
    else seen.set(id, item);
  }
  for (const seen of repos.values()) {
    if (seen.size <= 200) continue;
    const sorted = [...seen.values()].sort((a,b) => (a.class === "now") - (b.class === "now") || a.at - b.at);
    for (const item of sorted.slice(0, sorted.length - 200)) drop.add(item);
  }
  return items.filter(it => !drop.has(it));
}

function queueSeat(stream, escalations, fresh) {
  const repo = readStream(stream)?.repo;
  const root = repo && repoKey(repo);
  const at = nowMs();
  const rows = escalations.map(({ key, reason }) => ({
    at, stream, key, reason, seat: root || seatRoot(stream, key), class: mailClass(reason),
    notified: fresh?.key === key ? fresh.notified : [],
  }));
  if (rows.length) mutateDigest(items => limitSeats(items.concat(rows)));
}

function seatLine(it) {
  const resolve = it.check ? "open a /frood-desk" :
    `node ${SELF_BIN} resolve ${it.stream} ${it.key} --note "<what you did>"`;
  // `full` keeps a page whose text carries a command the reader has to run.
  return `${it.stream}/${it.key}: ${String(it.reason).split("\n")[0].slice(0, it.full ? 600 : 150)}\nResolve with: ${resolve}`;
}

// With desktop notices off (the default), auto-train pages and sign-off reminders wait for the repo's seat.
// The newest text replaces an unsent row for the same (stream, key). Never throws: the callers have
// already saved their once-only state and may have more to record.
function seatNotice(item) {
  try {
    mutateDigest(items => limitSeats([...items.filter(it =>
      it.seat !== item.seat || it.stream !== item.stream || it.key !== item.key), item]));
  } catch (e) {
    console.error("daemon: cannot queue seat notice:", item.reason, e.message);
  }
}

// Resolve the recipient (+ `--by`) for a queue item at flush time, re-reading the stream file.
// Watcher notices have an explicit recipient. Holder and parent items follow the live lease.
// "hold" keeps a seat item with no live seat; null drops the item.
function queueRecipient(item, seats) {
  if (item.seat) {
    if (!seats.has(item.seat)) {
      const seat = readSeat(item.seat);
      seats.set(item.seat, seatLive(seat) ? seat : null);
    }
    const seat = seats.get(item.seat);
    if (!seat) return "hold";
    if (item.notified?.includes(seat.session)) return null;
    return { to: seat.session, by: seat.by };
  }
  try {
    const s = readStream(item.stream);
    if (!s || codexStream(s)) return null;
    // The orphan ledger already counted this notice as sent. Its destination is the
    // watcher who owned the lock at enqueue, independent of the missing stream lease.
    if (item.watcher !== undefined) {
      if (typeof item.watcher !== "string" || !HELD_SESSION_RE.test(item.watcher)) return null;
      return { to: item.watcher, by: s.held_by === "cc" ? "cc" : "oc" };
    }
    // EGM H: an item whose stream has no live holder any more is dropped — the orphan path
    // pages the owner and the escalation is already in escalations.jsonl / `desk status`.
    if (streamOrphaned(item.stream).orphaned) return null;
    // Repo scope: flush a digest item only to a holder whose held_repo names the stream's repo.
    if (!holderInStreamRepo(s)) return null;
    let to, by;
    if (item.parent) {
      const raw = typeof s.held_parent === "string" && s.held_parent ? s.held_parent : null;
      const pid = raw ? resolvePeerSession(raw) : null;
      if (!pid) return null;
      to = pid; by = s.held_by === "cc" ? "cc" : "oc";
    } else {
      to = s.held_session;
      if (!to || !HELD_SESSION_RE.test(to)) return null;
      by = s.held_by === "cc" ? "cc" : "oc";
    }
    return { to, by };
  } catch { return null; }
}

// Is an escalation key already resolved (its ack is resolved)? Dropped from the queue before flush.
function queueItemResolved(item) {
  if (item.seat && ticketResolved(item.key, item.seat)) return true;
  try {
    const lines = readAckLines(item.stream);
    return lines.some((l) => l.key === item.key && l.resolved);
  } catch { return false; }
}

// Keep seat batches separate from holder digests, even for the same recipient.
function groupByRecipient(items, kept, scope) {
  const groups = new Map(), seats = new Map();
  for (const it of items) {
    if ((scope === "seats" && !it.seat) || (scope === "holders" && it.seat)) {
      kept.add(it);
      continue;
    }
    if (!it.check && queueItemResolved(it)) continue;
    const rc = queueRecipient(it, seats);
    if (rc === "hold") { kept.add(it); continue; }
    if (!rc) continue;
    const id = it.seat ?? rc.to;
    if (!groups.has(id)) groups.set(id, { ...rc, seat: it.seat, items: [] });
    groups.get(id).items.push(it);
  }
  return groups.values();
}

// Digest body for one recipient: one line per item plus its exact resolve command. `by` is
// the harness (cc/oc) re-read at flush time.
function digestBody(items, by) {
  return items.map((it) => {
    const line = `${it.stream}/${it.key}: ${it.reason}`;
    const cmd = `  node ${SELF_BIN} step ${it.stream} ${it.key} --by ${by}\n  node ${SELF_BIN} resolve ${it.stream} ${it.key} --note "<what you did>"`;
    return `${line}\n${cmd}`;
  }).join("\n");
}

// Flush the digest queue: one mail per recipient whose oldest item is at least ORCH_DIGEST_MIN
// old (0 = every tick). The daemon's first tick forces holder groups only.
// Items resolved before the flush are dropped. The queue is rewritten atomically after each
// successful send; a failed send keeps its items for the next tick.
// At-least-once: a crash between send and rewrite re-sends that digest once (accepted — documented).
export function flushDigestQueue(forceAll = false) {
  if (digestEnabled) flushQueue(forceAll, "all");
}

function flushQueue(forceAll, scope) {
  const items = readDigestQueue();
  const pending = scope === "holders" ? items : limitSeats(items);
  const kept = new Set();
  for (const { to, by, seat, items: batch } of groupByRecipient(pending, kept, scope)) {
    const oldest = Math.min(...batch.filter(it => it.class !== "now").map(it => it.at));
    const ready = (!seat && forceAll) || !digestMin() || nowMs() - oldest >= digestMin() * 60000;
    const due = batch.filter(it => ready || it.class === "now");
    if (!ready) for (const it of batch) if (it.class !== "now") kept.add(it);
    if (!due.length) continue;
    if (DAEMON_DRY()) {
      console.log(`daemon: DRY would send digest to ${to} (${due.length} items)`);
      continue;
    }
    let subject, body;
    if (seat) {
      due.sort((a,b) => (b.class === "now") - (a.class === "now"));
      subject = `desk: ${due.length} items for ${path.basename(seat)}`;
      body = due.slice(0, 20).map(seatLine).join("\n");
      if (due.length > 20) body += `\n+${due.length - 20} more (desk.mjs seat show)`;
    } else {
      subject = `desk: digest — ${due.length} escalation(s) on ${[...new Set(due.map(it => it.stream))].join(", ")}`;
      body = `${due.length} queued desk escalation(s) for ${to}:\n${digestBody(due, by)}`;
    }
    if (!sendDeskMail(to, subject, body)) {
      for (const it of due) kept.add(it);
    } else if (seat) {
      console.log(`daemon: seat mail sent to ${to} for ${seat} (${due.length} due)`);
      for (const it of due.slice(20)) kept.add(it);
    }
  }
  removeDigest(items.filter(it => !kept.has(it)));
}

// Collect this recipient's pending digest items (and their `Also pending:` body lines) from
// `items` without mutating the queue: resolved items and items belonging to another recipient
// stay in `rest`; `mine` holds this recipient's items as {it, by} pairs. The caller decides when
// to drop `mine` (only after its mail actually sends — EGM #2). Holder and parent
// destinations are resolved at flush time. Only orphan notices store a watcher session.
function pendingDigestItems(recipient, items) {
  const mine = [], rest = [];
  for (const it of items) {
    if (it.seat) { rest.push(it); continue; }
    if (queueItemResolved(it)) continue; // resolved before the flush: dropped, not mailed
    const rc = queueRecipient(it);
    if (rc && rc.to === recipient) mine.push({ it, by: rc.by });
    else rest.push(it);
  }
  let lines = "";
  if (mine.length) {
    lines = mine.map(({ it, by }) => `${it.stream}/${it.key}: ${it.reason}\n  node ${SELF_BIN} step ${it.stream} ${it.key} --by ${by}\n  node ${SELF_BIN} resolve ${it.stream} ${it.key} --note "<what you did>"`).join("\n");
  }
  return { lines, mine, rest };
}

// Peer-mail to the stream's holding session: the desk notifies the responsible
// orchestration session instead of paging the user directly. That session's agent
// resolves the escalation and brings questions to the user.
const requireSqlite = createRequire(import.meta.url);
// Resolved per call, not at load: ORCH_HOME is the desk's state root (handoff.mjs orchRoot), so a test home owns
// its own mailbox and never writes into the real one. In production ORCH_HOME is unset and this is the user's home.
const mailboxDb = () => path.join(orchRoot(), ".local", "share", "opencode-peer-mail", "mailbox.db");
const DESK_PEER_ID = "desk-daemon";

function newId() {
  return `msg_${Date.now().toString(36)}${crypto.randomBytes(4).toString("hex")}`;
}

// The shape handoff.mjs accepts for `--session`: an OpenCode `ses_…` id and a Claude Code peer-mail id
// (the transcript UUID) both pass. Until 2026-11-23 only `ses_` was mailed, so every escalation on a
// stream a Claude Code orchestrator held fell through to the desktop page.
const HELD_SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// Repo scope (owner rule, 2026-12-03): an orchestrator picks up only streams of the repo it runs in. The desk
// mails a stream's holder only when the holder's `held_repo` is absent (legacy holder) or equals the repo the
// stream lives in — for an empty-`repo` stream the plan-path rule applies (its plan resolves inside held_repo).
// A mismatch is not mailed: dpage falls through to the "no live holder" path (notify-send / owner page) and
// logs one line. The same rule gates digest-queue flush recipients (queueRecipient).

function realPath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

// The repo a stream effectively lives in: its `repo` realpath'd, or—for an empty-`repo` stream—the directory
// holding its `plan` (plan-path rule). Null when it cannot be resolved.
function streamOwnRepo(s) {
  if (!s) return null;
  const r = typeof s.repo === "string" ? s.repo : "";
  if (r !== "") return realPath(r) ?? null;
  const plan = typeof s.plan === "string" ? s.plan : "";
  if (!plan) return null;
  return realPath(path.dirname(plan)) ?? null;
}

// True when the holder of `s` may be mailed about it: no held_repo (legacy) or held_repo names the stream's own
// repo (empty-repo streams go by the plan-path rule). Fail closed: anything unresolvable is not mailed.
function holderInStreamRepo(s) {
  if (!s) return false;
  const heldRepo = typeof s.held_repo === "string" && s.held_repo ? s.held_repo : null;
  if (!heldRepo) return true; // legacy holder: no held_repo recorded
  const own = streamOwnRepo(s);
  if (!own) return false;
  if (typeof s.repo === "string" && s.repo !== "") return own === heldRepo;
  const plan = typeof s.plan === "string" ? s.plan : "";
  if (!plan) return false;
  const planReal = realPath(plan);
  return Boolean(planReal) && (planReal === heldRepo || planReal.startsWith(heldRepo + path.sep));
}

/** Send one peer-mail row to `toSession`. Returns true only when the row was written.
 *  Split out of notifyHeldSession so the orphan page can wake a nested parent directly; both
 *  callers (dpage, wakeHolder) still go through notifyHeldSession. Best-effort: never throws. */
export function sendDeskMail(toSession, subject, body) {
  if (typeof toSession !== "string" || !HELD_SESSION_RE.test(toSession)) return false;
  // Queue targets and nested parents can be named independently of the child lease.
  if (listStreams().some((s) => s.held_by === "codex" && s.held_session === toSession)) return false;
  const file = mailboxDb();
  if (!fs.existsSync(file)) {
    // A held stream with no mailbox cannot be woken. Say so rather than fail silently:
    // the completion wake-up has no desktop fallback, so this line is its only trace.
    console.error(`daemon: cannot send peer-mail to ${toSession}: no mailbox at ${file}`);
    return false;
  }
  try {
    const { DatabaseSync } = requireSqlite("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: false });
    db.exec("PRAGMA busy_timeout=2000;");
    db.exec("PRAGMA journal_mode=WAL;");
    // Register desk-daemon as a peer so validation passes on read.
    db.prepare(`INSERT INTO peers (session_id, harness, title, directory, branch, first_seen, last_seen)
     VALUES (?, 'claude', 'orchestrator desk', '', '', ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET last_seen = ?`)
      .run(DESK_PEER_ID, Date.now(), Date.now(), Date.now());
    const now = Date.now();
    db.prepare(`INSERT INTO messages (id, ts, from_session, from_title, from_branch, to_session, subject, body, status, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unread', ?)`)
      .run(newId(), now, DESK_PEER_ID, "orchestrator desk", "", toSession, subject, body,
        now + 14 * 24 * 60 * 60 * 1000);
    db.close();
    return true;
  } catch (e) {
    console.error(`daemon: cannot send peer-mail to ${toSession}: ${e.message}`);
    return false;
  }
}

/** Send a peer-mail message to the session that holds `stream`, so that session's
 *  orchestrator agent can resolve the escalation instead of paging the user directly.
 *  When the stream records a nested parent (`held_parent`, via `handoff.mjs claim --parent`)
 *  that resolves to a different id, the parent is mailed too, with a `[nested <stream>]`
 *  subject — the child session may be gone while its parent is the owner's only thread.
 *  Returns true when either mail was written. Best-effort: never crashes the desk
 *  loop and never pages itself — a false return is the caller's notify-send decision. */
// EGM D: only Claude Code sessions relay a `notice:` subject (peer-mail-wake.js skips nothing else).
// The holder's harness is its stream's own `held_by`; a nested parent is looked up by any stream it
// holds and then in the peer-mail `peers` table (harness column). Unknown → false: keep today's
// `desk: …` subject rather than mail a notice nobody relays.
function noticeAllowed(id, s = null) {
  if (s && typeof s.held_by === "string" && s.held_by) return s.held_by === "cc";
  try {
    for (const st of listStreams()) {
      if (st && st.held_session === id && st.held_by) return st.held_by === "cc";
    }
  } catch {}
  try {
    const file = mailboxDb();
    if (fs.existsSync(file)) {
      const { DatabaseSync } = requireSqlite("node:sqlite");
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const row = db.prepare("SELECT harness FROM peers WHERE session_id = ?").get(id);
        if (row && typeof row.harness === "string" && row.harness) return row.harness === "claude";
      } finally {
        db.close();
      }
    }
  } catch {}
  return false;
}

// `cls` is the mail class (mailClass's own answer when the caller passes nothing). `out.queued` is
// set when the daemon queue took the mail instead of sending it, so dpage can treat it as mailed
// without losing the distinction (EGM G). `extra` is a session-driven wake-up override:
// `{ subject, body }` replaces the `desk: <reason>` subject and the reason/Stream/Event body while
// keeping the nested-parent copy, the digest drain and the once-only ledger behaviour. The nested
// copy keeps the override subject with a `[nested <stream>]` marker after the `desk: ` prefix.
function notifyHeldSession(stream, key, reason, cls = mailClass(reason), out = {}, extra = null) {
  const s = readStream(stream);
  if (codexStream(s)) return false;
  // EGM V/AG: queue-notify mails run FIRST, before the held-session early return. Each target that is
  // not the stream's held_session is mailed directly (class now, never the digest queue), at most once
  // per notify:<target>:<stream>:<key> recorded on the row's escalated array. Side effects only: the
  // return value and `out` are exactly what the held path below produces (false for an unheld stream).
  try {
    const q = readStartQueue();
    const targets = extra?.shippedRow ? [extra.shippedRow.notify] : queueNotifyTargets(stream, key);
    const held = s && typeof s.held_session === "string" && s.held_session ? s.held_session : null;
    const by = (s && s.held_by === "cc") ? "cc" : "oc";
    const subject = `desk: ${reason}`;
    const body = extra?.shippedRow ? reason : `${reason}\n\nStream: ${stream}\nEvent: ${key}\nResolve with:\n  node ${SELF_BIN} step ${stream} ${key} --by ${by}\nAfter you handle it: node ${SELF_BIN} resolve ${stream} ${key} --note "<what you did>"\n`;
    let changed = false;
    for (const target of targets) {
      if (target === held) continue;
      let row = null;
      const m = QUEUE_ROW_KEY.exec(key);
      if (extra?.shippedRow) {
        row = q.rows.find(r => r.repo === extra.shippedRow.repo && r.ticket === extra.shippedRow.ticket &&
          r.enqueued_at === extra.shippedRow.enqueued_at && r.notify === target);
      } else if (m) {
        row = q.rows.find((r) => r.ticket === m[1] && String(r.enqueued_at) === m[2]);
      } else {
        row = q.rows.find((r) => r.stream === stream && r.notify === target && (r.state === "starting" || r.state === "started"));
      }
      if (!row) continue;
      if (!Array.isArray(row.escalated)) row.escalated = [];
      // Keep the real escalation key in the message and resolve command. Only delivery
      // dedupe distinguishes the four scheduled reminders from the initial page.
      const prefix = extra?.repage ? `repage:${extra.repage}:` : "";
      const ledgerKey = `${prefix}notify:${target}:${stream}:${key}`;
      if (row.escalated.includes(ledgerKey)) continue;
      const notice = extra?.shippedRow && noticeAllowed(target);
      if (sendDeskMail(target, notice ? "notice: " + subject : subject, body)) {
        row.escalated.push(ledgerKey);
        changed = true;
      }
    }
    if (changed) writeStartQueue(q);
  } catch (e) {
    console.error(`daemon: queue-notify mail failed for ${stream}/${key}: ${e.message}`);
  }
  const toSession = s?.held_session;
  if (typeof toSession !== "string" || !HELD_SESSION_RE.test(toSession)) return false;
  // Repo scope: a holder whose held_repo names another repo is not mailed; it falls through to the
  // "no live holder" path (notify-send / owner page) and is logged.
  if (!holderInStreamRepo(s)) {
    const heldRepo = typeof s.held_repo === "string" && s.held_repo ? s.held_repo : "";
    console.error(`daemon: holder ${toSession} of ${stream} is in ${heldRepo}, stream is in ${streamOwnRepo(s) ?? "<no repo>"}; not mailed`);
    return false;
  }
  const by = s.held_by === "cc" ? "cc" : "oc";
  // `singleRecipient` (verdict `merge-needs-board`): mail only the stream's held_session, not its
  // nested parent too — one recipient per escalation.
  const singleRecipient = !!(out && out.singleRecipient);
  // A nested claim: wake the parent alongside the child (same body, nested subject). The parent id is
  // resolved at use time — never stored mapped — so a `local_…` host id still tracks its session.
  const rawParent = singleRecipient ? null : (typeof s?.held_parent === "string" && s.held_parent ? s.held_parent : null);
  const parent = rawParent ? resolvePeerSession(rawParent) : null;
  const overrideSubject = extra && typeof extra.subject === "string" ? extra.subject : null;
  const overrideBody = extra && typeof extra.body === "string" ? extra.body : null;
  const nestedSubject = (subject) =>
    subject.startsWith("desk: ") ? `desk: [nested ${stream}] ${subject.slice("desk: ".length)}` : `desk: [nested ${stream}] ${subject}`;

  // The daemon queues digest-class mail (EGM F): a separate item for the child and for the parent,
  // each landing in that recipient's own digest. Queued counts as mailed (EGM G). The write is
  // atomic (tmp + rename) so either every item lands or none; on any write failure we fall back to
  // mailing at once instead of throwing out of dpage/notifyHeldSession (EGM #3).
  if (cls === "digest" && digestEnabled) {
    try {
      mutateDigest(items => {
        items.push({ at: nowMs(), stream, key, reason, parent: false });
        if (parent && parent !== toSession) items.push({ at: nowMs(), stream, key, reason, parent: true });
        return items;
      });
      out.queued = true; // only once the write landed: a throw below falls back to mailing at once
      return true;
    } catch (e) {
      console.error(`daemon: cannot queue digest for ${stream}/${key}: ${e.message}; sending at once`);
    }
    cls = "now"; // fail open: mail at once; nothing was persisted (atomic write)
  }
  if (cls === "digest") cls = "now"; // interactive (flag off): mail at once, exactly as today
  let body = overrideBody ??
    (`${reason}\n\nStream: ${stream}\nEvent: ${key}\nResolve with:\n  node ${SELF_BIN} step ${stream} ${key} --by ${by}\n` +
    `After you handle it: node ${SELF_BIN} resolve ${stream} ${key} --note "<what you did>"\n`);
  // `notice:` subjects only reach Claude Code holders (D).
  const childSubject = overrideSubject ?? (cls === "notice" && noticeAllowed(toSession, s) ? `notice: desk: ${reason}` : `desk: ${reason}`);
  // Mandate item 3: only a `now`-class reason flushes that recipient's queue under `Also pending:`
  // (a notice mail never drains it — peer-mail-wake.js relays only the subject, so queued
  // escalations would otherwise vanish from the orchestrator's context). An interactive
  // (`digestEnabled` off) path treats digest as now-class and drains exactly as today.
  if (cls === "now") {
    const queued = readDigestQueue();
    const child = pendingDigestItems(toSession, queued);
    const parentP = parent && parent !== toSession ? pendingDigestItems(parent, child.rest) : { lines: "", mine: [], rest: child.rest };
    if (child.lines) body += `\nAlso pending:\n${child.lines}\n`;
    const mailed = sendDeskMail(toSession, childSubject, body);
    let parentMailed = false;
    if (parent && parent !== toSession) {
      let pbody = body;
      if (parentP.lines) pbody += `\nAlso pending:\n${parentP.lines}\n`;
      const parentSubject = overrideSubject ? nestedSubject(overrideSubject) : (cls === "notice" && noticeAllowed(parent)
        ? `notice: desk: [nested ${stream}] ${reason}`
        : `desk: [nested ${stream}] ${reason}`);
      parentMailed = sendDeskMail(parent, parentSubject, pbody);
    }
    // Drop an item only when its recipient's mail sent; a failed send keeps its items for the next tick.
    // Only rewrite when something was actually drained, so a now-mail that finds an empty queue never
    // creates a spurious queue file.
    const drainedAny = child.mine.length > 0 || parentP.mine.length > 0;
    if (drainedAny && (mailed || parentMailed)) {
      if (mailed) removeDigest(child.mine.map(({ it }) => it));
      if (parentMailed) removeDigest(parentP.mine.map(({ it }) => it));
    }
    if (mailed) out.notified?.push(toSession);
    if (parentMailed) out.notified?.push(parent);
    return mailed || parentMailed;
  }
  const mailed = sendDeskMail(toSession, childSubject, body);
  let parentMailed = false;
  if (parent && parent !== toSession) {
    const parentSubject = cls === "notice" && noticeAllowed(parent)
      ? `notice: desk: [nested ${stream}] ${reason}`
      : `desk: [nested ${stream}] ${reason}`;
    parentMailed = sendDeskMail(parent, parentSubject, body);
  }
  return mailed || parentMailed;
}
export { notifyHeldSession };

export const lockPath = () => path.join(orchRoot(), ".config", "orchestrator", "desk-watch.lock");

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// M10: a null pid_start (lookup failed) means the pid check alone decides.
// A zombie is dead, not live: kill(pid, 0) succeeds until the parent reaps it, and ps still lists it with a
// matching start — without this exclusion a closed session's watcher reads as "running" for its whole zombie window.
export function runIsLive(q) {
  if (!alive(q.pid)) return false;
  if (isZombie(q.pid)) return false;
  if (!q.pid_start) return true;
  const cur = processStart(q.pid);
  return cur !== null && sameStart(cur, q.pid_start);
}

// ---------------------------------------------------------------- runs (derived from events)

function runOf(e) {
  if (typeof e.run === "string" && e.run) return stripVerdictSuffix(e.run);
  const m = /^(?:run:(.+):(?:queued|done|dead)|verdict:(.+))$/.exec(e.key);
  return m ? stripVerdictSuffix(m[1] ?? m[2]) : null;
}

export function runsOf(events) {
  const runs = new Map();
  for (const e of events) {
    const run = runOf(e);
    if (!run) continue;
    const r = runs.get(run) ?? { run, first: e.at };
    if (e.kind === "queued") r.queued = e;
    else if (e.kind === "run-done") r.done = e;
    else if (e.kind === "run-dead") r.dead = e;
    else if (e.kind === "verdict") r.verdict = e;
    runs.set(run, r);
  }
  return [...runs.values()];
}

// Ticket slug from an event key prefix: `verdict:<slug>/...` or `run:<slug>/...`.
// Legacy bare ids (`verdict:worker-r1`) yield the whole id; a missing board ticket
// simply never resolves, which is the safe direction.
const KEY_SLUG = /^(?:verdict|run):([a-z0-9][a-z0-9-]*)\//;
function slugOfKey(key) {
  const m = KEY_SLUG.exec(String(key ?? ""));
  return m ? m[1] : null;
}

// The mtime of the APPROVED verdict event for this key, or null when there is no
// usable timestamp (grace can't be measured -> escalate immediately, today's behavior).
function verdictEventTime(stream, key) {
  try {
    const ev = eventsOf(stream).get(key);
    if (ev && typeof ev.at === "string") {
      const t = Date.parse(ev.at);
      if (Number.isFinite(t)) return t;
    }
  } catch {}
  return null;
}

// True while the APPROVED verdict for `key` is inside the board grace window: the verdict's
// board ticket is readable, its stage is not `ready`/`shipped`, the verdict is not guarded
// or senior-triggered (those page immediately as today), and less than mergeGraceMin()
// has elapsed since the verdict event. The event stays unhandled (no ack, no page, no mail)
// and is retried on the next tick. Returns false for non-verdict events, non-APPROVED verdicts,
// guarded/senior verdicts, missing/unreadable boards, ready/shipped boards, or once the grace
// has elapsed.
export function inMergeGrace(stream, key, events) {
  const ev = events.get(key);
  if (!ev || ev.kind !== "verdict" || ev.effective !== "APPROVED") return false;
  const run = ev.run || runOfKey(key);
  const queued = events.get(`run:${run}:queued`);
  const ticketPath = queued?.ticket ?? null;
  const ticket = ticketPath ? readTicket(ticketPath) : null;
  const slug = typeof ticket?.ticket === "string" ? ticket.ticket : null;
  if (!slug) return false;
  const s = readStream(stream);
  const repo = s && typeof s.repo === "string" && s.repo ? s.repo : "";
  if (!repo) return false;
  const stage = boardStage(repo, slug);
  if (stage === "ready" || stage === "shipped") return false; // board done: no grace needed
  // Only verdicts that would reach `ESCALATE merge` are deferred. Guarded/senior verdicts
  // page immediately as today (decideStep reaches `ESCALATE senior` for them).
  if (ev.guardedCheck !== "ok") return false;
  if (ev.guarded && !ev.guardedSigned) return false;
  let senior = ev.senior || ticket.senior_trigger;
  if (!senior) {
    const board = ticket && typeof ticket.repo === "string" ? boardRounds(ticket, slug) : null;
    if (board) senior = board.counted + (board.has(String(ev.reviewed_sha ?? "")) ? 0 : 1) > 2;
    else {
      const lines = readAckLines(stream);
      senior = roundOf(lines, slug) > 2;
    }
  }
  if (senior) return false;
  const verdictAt = verdictEventTime(stream, key);
  if (verdictAt === null) return false; // can't measure: don't defer
  return nowMs() - verdictAt < mergeGraceMin() * 60_000;
}

const wordOf = (e) => (e.kind === "run-done" ? e.outcome : e.kind === "verdict" ? e.effective : "-") ?? "-";

// ---------------------------------------------------------------- poll

// One pass over every active stream. ctx: {interval (s), lastPoll (ms|null), printed (Set), out (line writer), err}.
// Returns the number of EVENT lines this pass wrote, so a caller can stop on the first informative poll.
export function poll(ctx) {
  const now = nowMs();
  const slept = ctx.lastPoll != null && now - ctx.lastPoll > 5 * ctx.interval * 1000; // the host slept: queued pids look dead
  const err = ctx.err ?? ((m) => console.error(m));
  let wrote = 0;
  for (const s of listStreams(now)) {
    if (s.status !== "active") continue;
    if (codexStream(s)) continue;
    if (ctx.by && s.held_by && s.held_by !== ctx.by) continue; // the other harness holds it: not this desk's to watch
    warnUnreadable(s.name, ctx, err);
    const events = eventsOf(s.name);
    if (!slept) {
      for (const r of runsOf(events.values())) {
        if (!r.queued || r.done || r.dead || runIsLive(r.queued)) continue;
        if (codexRun(events, r.run)) continue;
        try {
          appendEvent(s.name, { key: `run:${r.run}:dead`, kind: "run-dead", run: r.run, out: r.queued.out, at: new Date(now).toISOString() });
        } catch (e) {
          err(`desk-watch: cannot append run-dead for ${s.name}/${r.run}: ${e.message}`);
        }
      }
    }
    for (const e of unhandled(s.name)) {
      const id = `${s.name}\0${e.key}`;
      if (ctx.printed.has(id) || codexRun(events, runOf(e))) continue;
      ctx.printed.add(id);
      ctx.out(`EVENT ${s.name} ${e.key} ${e.kind} ${wordOf(e)}`);
      wrote++;
    }
  }
  ctx.lastPoll = now;
  return wrote;
}

// handoff.mjs skips an unreadable events line silently; the watcher says so on stderr, once per line.
function warnUnreadable(name, ctx, err) {
  ctx.warned ??= new Set();
  let raw;
  try {
    raw = fs.readFileSync(path.join(streamsDir(), `${name}.events.jsonl`), "utf8");
  } catch {
    return;
  }
  raw.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    let ok = false;
    try {
      const v = JSON.parse(line);
      ok = Boolean(v && typeof v === "object" && typeof v.key === "string" && v.key);
    } catch {}
    const id = `${name}:${i}:${line}`;
    if (ok || ctx.warned.has(id)) return;
    ctx.warned.add(id);
    err(`desk-watch: ${name}.events.jsonl line ${i + 1} is unreadable; skipped`);
  });
}

// ---------------------------------------------------------------- the single-instance lock

function readOwner() {
  try {
    return JSON.parse(fs.readFileSync(path.join(lockPath(), "owner"), "utf8"));
  } catch {
    return null;
  }
}

const SELF_START = { v: undefined };
// The session holding the watch lock, for the exit-3 message and `status`: a contending /frood-desk session reads this
// (not a pid alone) to tell its own dead session from someone else's live one. Harness id comes from --by, not env.
function ownerSession() {
  return process.env.OPENCODE_SESSION_ID || process.env.ORCH_SESSION || null;
}
function writeOwner(token, at, by, extra) {
  SELF_START.v ??= processStart(process.pid); // one lookup: a slow lookup between the fence check and the write would clobber a new owner
  atomicWrite(
    path.join(lockPath(), "owner"),
    JSON.stringify({ pid: process.pid, pid_start: SELF_START.v, at: new Date(at).toISOString(), token, by: by ?? null, session: ownerSession(), ...(extra ?? {}) }),
  );
}

// Who holds the lock, for the exit-3 message: pid, heartbeat time, harness and session when recorded (older
// records predate the identity fields and print without them). A new /frood-desk session reads this plus the `watch`
// status line to decide: message the live owner, or --takeover a stale or confirmed-closed one — never silently.
function lockHeldMsg(owner) {
  const who = [owner.by ? `by ${owner.by}` : null, owner.session ? `session ${owner.session}` : null].filter(Boolean).join(", ");
  return `desk-watch: running as pid ${owner.pid} since ${owner.at}${who ? ` (${who})` : ""}`;
}

// Returns {token} when the lock is ours, {code, msg} when not.
async function takeLock(interval, takeover, by, extra) {
  const dir = lockPath();
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const token = crypto.randomBytes(6).toString("hex");
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.mkdirSync(dir);
      writeOwner(token, nowMs(), by, extra);
      return { token };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    const owner = readOwner();
    if (owner && owner.pid !== process.pid) {
      const fresh = nowMs() - Date.parse(owner.at) <= 3 * interval * 1000;
      if (!takeover && fresh && runIsLive(owner)) return { code: 3, msg: lockHeldMsg(owner) };
      // --takeover kills any owner that is verifiably the recorded process (pid alive, start time matches), stale or not.
      // Without it a stale owner is just replaced: if it is still alive it fences itself on its next poll.
      if (takeover && owner.pid_start && processStart(owner.pid) === owner.pid_start) await killPid(owner.pid);
    } else if (!owner) {
      await sleep(100); // the holder is between mkdir and writing `owner`
      if (!readOwner()) fs.rmSync(dir, { recursive: true, force: true });
      continue;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { code: 2, msg: "desk-watch: cannot take the lock" };
}

// desk-check is the only substitute flusher. A stuck but still running daemon
// may be mid-send, so leave its lock alone and only append or mail the page.
function pageDeskCheck(text) {
  console.error("desk-check: desktop notice skipped (seat routing)");
  const seat = froodSeat();
  const item = { seat, stream: "desk-check", key: "watch", reason: text, check: true, class: "now", at: nowMs() };
  const holder = readSeat(seat);
  if (!DAEMON_DRY() && seatLive(holder) && sendDeskMail(holder.session, "desk: " + text, seatLine(item))) {
    removeDigest(readDigestQueue().filter(it => it.stream === "desk-check" && it.seat === seat));
    console.error(`desk-check: seat mail sent to ${holder.session}`);
  } else mutateDigest(items => limitSeats([...items, item]));
}

export async function checkSeatPages(text) {
  if (watchInfo().state === "live") return;
  const owner = readOwner();
  if (owner && runIsLive(owner)) {
    if (text) pageDeskCheck(text);
    return;
  }
  const got = await takeLock(DEFAULT_INTERVAL_S, false, null, { kind: "desk-check", session: null });
  if (!got.token) return;
  try {
    if (text) pageDeskCheck(text);
    flushQueue(false, "seats");
  } finally {
    if (readOwner()?.token === got.token) fs.rmSync(lockPath(), { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- watch

const BY = new Set(["cc", "oc"]);

const usage = () =>
  "usage: desk.mjs status [--json] | models | watch --events [--interval 30] [--once] [--takeover] [--until-event <sec>] [--by cc|oc]\n" +
  "       desk.mjs daemon start [--interval 30] [--by cc|oc] [--takeover] | daemon _run [--wait-lock] | daemon stop | daemon status\n" +
  "       desk.mjs step <stream> <key> [--by cc|oc] (HELD <stream> <holder> when the other harness holds it) | verdict <stream> <worker-run> --findings <path>\n" +
  "       desk.mjs resolve <stream> <key> --note <text> [--by cc|oc] (close one open escalation; DONE <key> when already resolved)\n" +
  "       desk.mjs merge-check <stream> <worker-run>\n" +
  "       desk.mjs enqueue <ticket-id> --stream <name> [--repo <path>] [--role worker|worker-strong] [--merge train|ff] [--notify <session>]\n" +
  "       desk.mjs dequeue <ticket-id>\n" +
  "       desk.mjs queue [--json]\n" +
  "       desk.mjs seat claim|heartbeat|release --session <id> [--repo <dir>] [--parent <id>] [--force] | seat show [--repo <dir>] [--json]";

async function cmdWatch(opts) {
  if (!opts.events) {
    console.error("desk: watch needs --events");
    return 2;
  }
  if (opts.by !== undefined && !BY.has(opts.by)) {
    console.error(`desk: --by must be cc or oc\n${usage()}`);
    return 2;
  }
  const interval = opts.interval ?? DEFAULT_INTERVAL_S;
  if (!(interval > 0)) {
    console.error("desk: --interval must be a positive number of seconds");
    return 2;
  }
  if (opts.untilEvent !== undefined) {
    if (opts.once) {
      console.error(`desk: --until-event cannot be combined with --once\n${usage()}`);
      return 2;
    }
    if (!(opts.untilEvent > 0)) {
      console.error(`desk: --until-event must be a positive number of seconds\n${usage()}`);
      return 2;
    }
  }
  const ctx = { by: opts.by, interval, lastPoll: null, printed: new Set(), out: (l) => process.stdout.write(l + "\n") };
  if (opts.once) {
    poll(ctx);
    return 0;
  }
  const got = await takeLock(interval, opts.takeover, opts.by);
  if (got.code) {
    console.error(got.msg);
    return got.code;
  }
  // --until-event: the deadline is measured on the same clock the fence and the freshness check use (ORCH_NOW_MS in tests).
  const deadline = opts.untilEvent !== undefined ? nowMs() + opts.untilEvent * 1000 : null;
  for (;;) {
    const owner = readOwner();
    if (!owner || owner.token !== got.token) return 0; // fenced: someone else owns the lock now
    let wrote = 0;
    try {
      if (readOwner()?.token === got.token) writeOwner(got.token, nowMs(), opts.by); // re-check right before the refresh
      wrote = poll(ctx);
    } catch (e) {
      console.error(`desk-watch: poll failed: ${e.message}`);
    }
    if (deadline !== null) {
      if (wrote > 0) return 0;
      const left = deadline - nowMs();
      if (left <= 0) return 4;
      await sleep(Math.min(interval * 1000, left)); // never oversleep the deadline the caller asked for
      continue;
    }
    await sleep(interval * 1000);
  }
}

// ---------------------------------------------------------------- status

const cut = (s, n) => (String(s ?? "").length > n ? String(s).slice(0, n) : String(s ?? ""));

// ---------------------------------------------------------------- restart reconciliation (read-only flag)

// A host restart can kill the oc-worker wrapper while the agent lives on and keeps writing; the watcher then
// records a `run-dead` that is a lie, and relaunching on that lie spawned a duplicate worker (incident:
// video-studio M2, 2026-11-17). Status only surfaces the contradiction — "dead wrapper, live tree?" — so the
// orchestrator's restart checklist can ADOPT the live agent (`oc-worker --session`) instead of relaunching.
// Nothing here decides, relaunches or acks; it is a flag on the status output.

// The ticket.json a run was dispatched under: the queued event carries its path, and a `run-dead` written by the
// watcher carries only `out`, whose directory is the run dir holding that same ticket.json.
const ticketFileOf = (r) => r.queued?.ticket ?? (r.dead?.out ? path.join(path.dirname(path.resolve(r.dead.out)), "ticket.json") : null);

// True when anything inside `root` was written after `afterMs` (a symlink's target counts; a dangling one is
// skipped). Bounded walk: `.git` and `node_modules` are skipped (metadata and dependency churn is not agent
// activity) and at most `budget` entries are read — exhausting the budget returns false, so a big tree can only
// ever hide the flag, never raise it. A read failure (gone worktree) is false for the same reason.
export function wroteAfter(root, afterMs, budget = 20000) {
  let seen = 0;
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of entries) {
      if (++seen > budget) return false;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === ".git" || e.name === "node_modules") continue;
        if (walk(p)) return true;
        continue;
      }
      try {
        if (fs.statSync(p).mtimeMs > afterMs) return true;
      } catch {
        // dangling symlink or a file deleted between readdir and stat: not evidence of anything
      }
    }
    return false;
  };
  return walk(root);
}

// The run's worktree from its ticket.json, or null when there is no usable ticket (legacy events) — in which
// case there is nothing to compare and the flag stays off.
function worktreeOf(r) {
  const file = ticketFileOf(r);
  const t = file ? readTicket(file) : null;
  return typeof t?.worktree === "string" && t.worktree ? t.worktree : null;
}

function runState(r) {
  if (r.verdict) return { state: "verdict", detail: r.verdict.effective ?? "-" };
  if (r.done) return { state: "done", detail: r.done.outcome ?? "-" };
  if (r.dead) return { state: "dead", detail: null };
  if (r.queued && runIsLive(r.queued)) return { state: "running", detail: null };
  return { state: "queued", detail: null };
}

export function statusRows(now = nowMs()) {
  const rows = [];
  for (const s of listStreams(now)) {
    if (s.status !== "active" && s.status !== "parked") continue;
    const events = readEvents(s.name);
    const runs = runsOf(events).map((r) => {
      const { state, detail } = runState(r);
      const since = Date.parse(r.queued?.at ?? r.first);
      // Restart reconciliation: only a dead run can contradict the tree, and only the tree's writes that are
      // NEWER than the death timestamp count (writes that predate the restart prove nothing).
      const deadAt = state === "dead" ? Date.parse(r.dead?.at) : NaN;
      const wt = worktreeOf(r);
      const liveTree = Number.isFinite(deadAt) && wt !== null ? wroteAfter(wt, deadAt) : false;
      return {
        run: r.run,
        agent: r.queued?.agent ?? r.done?.agent ?? "-",
        state,
        detail,
        age_min: Number.isFinite(since) ? Math.max(0, Math.floor((now - since) / 60000)) : null,
        ...(state === "dead" ? { live_tree: liveTree } : {}),
      };
    });
    rows.push({ name: s.name, state: s.state, next: s.next ?? "", unhandled: unhandled(s.name).length, held_by: s.held_by ?? null, pool_profile: s.pool_profile ?? "auto", runs });
  }
  return rows;
}

// ---------------------------------------------------------------- status.json (daemon-written snapshot)

// The daemon's schema-1 status file, read-only to every other process. `buildStatus` is pure (file reads only,
// no git, no spawn, no child `oc-worker active`) so a tick can always produce it; the run registry is read
// in-process through `activeRuns` (the same import dispatch.mjs uses).
const statusFile = () => path.join(orchRoot(), ".config", "orchestrator", "status.json");

const WATCHDOG = {
  RUNNING: "ok",
  STARTING: "ok",
  QUEUED: "ok",
  QUIET: "idle",
  OVERDUE: "overdue",
  "HEARTBEAT-STALE": "stale",
  STALE: "stale",
};

// A run registry row (activeRuns shape) as a status.json run row. No `pid` (EGM resolution 10).
function statusRunRow(r, now) {
  return {
    title: r.title ?? null,
    stream: r.stream ?? null,
    ticket: r.ticket ?? null,
    role: r.role ?? null,
    agent: r.agent ?? null,
    model: r.model ?? null,
    elapsed_min: Number.isFinite(r.started) ? Math.max(0, Math.floor((now - r.started) / 60000)) : null,
    out_age_min: Number.isFinite(r.out_age_ms) ? Math.max(0, Math.floor(r.out_age_ms / 60000)) : null,
    watchdog: WATCHDOG[r.state] ?? "ok",
  };
}

// The newest event key on a stream, or null. `readEvents` keeps the first line per key; "newest" is by `at`.
function newestEventKey(events) {
  let best = null;
  let bestAt = -Infinity;
  for (const e of events) {
    const t = Date.parse(e?.at);
    if (Number.isFinite(t) && t >= bestAt) {
      bestAt = t;
      best = typeof e.key === "string" ? e.key : null;
    }
  }
  return best;
}

// The ticket slug of a run event: the `ticket` field is a path to ticket.json (oc-worker.mjs:1478); read its
// `.ticket`, falling back to the run directory's basename exactly like ticketIdOf (missing/unreadable → dir name).
function slugOfEvent(ev) {
  let dir = null;
  if (typeof ev?.ticket === "string" && ev.ticket) dir = path.dirname(path.resolve(ev.ticket));
  else if (typeof ev?.out === "string" && ev.out) dir = path.dirname(path.resolve(ev.out));
  if (!dir) return null;
  try {
    const t = JSON.parse(fs.readFileSync(path.join(dir, "ticket.json"), "utf8"));
    if (t && typeof t === "object" && typeof t.ticket === "string" && t.ticket) return t.ticket;
  } catch {
    // missing or unreadable: the directory name still tells two tickets apart
  }
  return path.basename(dir);
}

// The stream's current ticket: the newest `queued` event's ticket slug (R3), else null.
function streamTicket(events) {
  let newest = null;
  let newestAt = -Infinity;
  for (const e of events) {
    if (e?.kind !== "queued") continue;
    const t = Date.parse(e.at);
    if (Number.isFinite(t) && t >= newestAt) {
      newestAt = t;
      newest = e;
    }
  }
  return newest ? slugOfEvent(newest) : null;
}

// The board ticket's `stage` verbatim, or null when the file is missing/unreadable/has no string stage (R7).
function boardStage(repo, slug) {
  if (!isStr(repo) || !repo || !isStr(slug) || !slug) return null;
  try {
    const t = JSON.parse(fs.readFileSync(path.join(repo, ".opencode", "board", "tickets", `${slug}.json`), "utf8"));
    return typeof t?.stage === "string" ? t.stage : null;
  } catch {
    return null;
  }
}

// `waiting_on` (R8), first match: owner (open now-class question/owner-signoff) → orchestrator (any other open
// escalation) → worker (a run attributed to the stream) → train (stage ready) → desk (stage working) → none.
function waitingOn({ escalations, liveRun, stage }) {
  for (const e of escalations) {
    if (mailClass(e.reason) !== "now") continue;
    const token = String(e.reason ?? "").trim().split(/\s+/, 1)[0] ?? "";
    if (token === "question" || token === "owner-signoff") return "owner";
  }
  if (escalations.length) return "orchestrator";
  if (liveRun) return "worker";
  if (stage === "ready") return "train";
  if (stage === "working") return "desk";
  return "none";
}

// The `daemon` block from the desk-watch lock owner (R4): pid, by, and seconds since its last heartbeat.
function daemonBlock(now) {
  const owner = readOwner();
  if (!owner) return { pid: null, by: null, heartbeat_s: null };
  const at = Date.parse(owner.at);
  return {
    pid: Number.isInteger(owner.pid) ? owner.pid : null,
    by: owner.by ?? null,
    heartbeat_s: Number.isFinite(at) ? Math.max(0, Math.floor((now - at) / 1000)) : null,
  };
}

// The schema-1 snapshot. Seam (R6): `runs` may be an array of activeRuns-shaped rows (used instead of calling
// activeRuns) or a function that throws, to exercise the failure path.
export function buildStatus({ now = nowMs(), runs } = {}) {
  const at = new Date(now).toISOString();
  const daemon = daemonBlock(now);
  let runRows;
  let runsError;
  try {
    const src = typeof runs === "function" ? runs() : runs;
    runRows = (src ?? activeRuns(now)).map((r) => statusRunRow(r, now));
  } catch (e) {
    runRows = [];
    runsError = e && e.message ? e.message : String(e);
  }
  const digest = readDigestQueue();
  const streams = [];
  for (const s of listStreams(now)) {
    if (s.status !== "active" && s.status !== "parked") continue;
    let events = [];
    try {
      events = readEvents(s.name);
    } catch {}
    const ticket = streamTicket(events);
    let escalations = [];
    try {
      escalations = openEscalations(s.name);
    } catch {}
    let orphaned = false;
    try {
      orphaned = Boolean(streamOrphaned(s.name, now).orphaned);
    } catch {}
    const digestQueued = digest.filter((it) => it && it.stream === s.name).length;
    const stage = boardStage(s.repo, ticket);
    const liveRun = runRows.some((r) => r.stream === s.name);
    streams.push({
      stream: s.name,
      repo: isStr(s.repo) && s.repo ? s.repo : null,
      held_by: s.held_by ?? null,
      held_session: s.held_session ?? null,
      pool_profile: s.pool_profile ?? "auto",
      orphaned,
      ticket,
      stage,
      waiting_on: waitingOn({ escalations, liveRun, stage }),
      last_event: newestEventKey(events),
      open_escalations: escalations.length,
      digest_queued: digestQueued,
    });
  }
  const out = { schema: 1, at, daemon, streams, runs: runRows };
  if (runsError !== undefined) out.runs_error = runsError;
  return out;
}

// The change-detection clock (R12): compare against the last WRITTEN object, ignoring the fields that move every
// tick, and rewrite anyway at least once a minute. Keyed by file so a scratch ORCH_HOME in one test cannot
// suppress another's write.
const STATUS_REFRESH_MS = 60_000;
const statusMemory = new Map();

function statusComparable(st) {
  const { at, ...rest } = st;
  const daemon = { ...rest.daemon };
  delete daemon.heartbeat_s;
  const runs = (rest.runs ?? []).map(({ elapsed_min, out_age_min, ...r }) => r);
  return JSON.stringify({ ...rest, daemon, runs });
}

// Write status.json atomically, only on a real change or once a minute. Never throws out of the tick.
export function writeStatus(now = nowMs()) {
  try {
    const st = buildStatus({ now });
    const file = statusFile();
    const body = statusComparable(st);
    const prev = statusMemory.get(file);
    const changed = !prev || prev.body !== body;
    const due = !prev || now - prev.atMs >= STATUS_REFRESH_MS;
    if (!changed && !due) return false;
    atomicWrite(file, JSON.stringify(st) + "\n");
    statusMemory.set(file, { body, atMs: now });
    return true;
  } catch {
    return false;
  }
}

// Board tickets that carry a desktop session (board.mjs `session`), for the repo the desk is run from. A ticket
// with no session, a missing board or an unreadable file contributes nothing: this only adds lines to `status`.
export function ticketSessions(dir = process.cwd()) {
  let root = dir;
  try {
    root = path.dirname(execFileSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {}
  const tdir = path.join(root, ".opencode", "board", "tickets");
  let names = [];
  try {
    names = fs.readdirSync(tdir).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const rows = [];
  for (const n of names) {
    try {
      const t = JSON.parse(fs.readFileSync(path.join(tdir, n), "utf8"));
      const session = t?.assignment?.session;
      if (t?.schema === 1 && isStr(t.id) && isStr(session) && session) rows.push({ id: t.id, stage: t.stage, session, owner: t.assignment.owner ?? null });
    } catch {}
  }
  return rows;
}

const fmtAge = (ms) => {
  if (ms === null) return "?";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h`;
};

// The watch lock as one value: `status` prints it and takeLock's exit-3 points at it, so any /frood-desk session can
// tell whether the lock is held live (message the owner) or stale (safe to take over) without guessing from a
// pid. Stale covers: owner gone, owner a zombie (dead, awaiting reap), pid recycled under a new process (start
// mismatch), or a live owner whose heartbeat expired (crashed between heartbeats, clock jumped).
export function watchInfo(now = nowMs()) {
  const owner = readOwner();
  if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) return { state: "none" };
  const at = Date.parse(owner.at);
  const ageMs = Number.isFinite(at) ? Math.max(0, now - at) : null;
  const zombie = isZombie(owner.pid);
  const live = runIsLive({ pid: owner.pid, pid_start: owner.pid_start ?? null });
  const started = owner.pid_start ? processStart(owner.pid) : null;
  const verified = Boolean(owner.pid_start) && started !== null && sameStart(started, owner.pid_start);
  const fresh = ageMs !== null && ageMs <= 3 * DEFAULT_INTERVAL_S * 1000;
  const info = { pid: owner.pid, by: owner.by ?? null, session: owner.session ?? null, kind: owner.kind ?? "session", log: owner.log ?? null, age_ms: ageMs, verified };
  if (live && fresh) return { state: "live", ...info };
  let reason = "heartbeat expired";
  if (zombie) reason = "zombie (dead, awaiting reap)";
  else if (!live && !alive(owner.pid)) reason = "owner process gone";
  else if (!live) reason = "pid recycled (start mismatch)";
  return { state: "stale", reason, ...info };
}

const whoOf = (w) =>
  [w.kind && w.kind !== "session" ? w.kind : null, w.by ? `by ${w.by}` : null, w.session ? `session ${w.session}` : null].filter(Boolean).join(", ");

function watchLine(w) {
  if (w.state === "none") return "watch none — no desk watcher holds the lock";
  const who = whoOf(w);
  if (w.state === "live") return `watch live pid=${w.pid}${who ? ` (${who})` : ""} heartbeat ${fmtAge(w.age_ms)} ago${w.verified ? " (start verified)" : " (start unverified)"}${w.kind === "daemon" && w.log ? ` log=${w.log}` : ""}`;
  return `watch stale pid=${w.pid}${who ? ` (${who})` : ""} last heartbeat ${fmtAge(w.age_ms)} ago (${w.reason}) — safe to take: run watch again or add --takeover`;
}

function readStatusFile() {
  try {
    return JSON.parse(fs.readFileSync(statusFile(), "utf8"));
  } catch {
    return null;
  }
}

const statusMin = (m) => (m == null ? "-" : `${m}m`);

// The `--watch` frame: two tables, one row per stream and one per run, from status.json only.
function renderStatusFrame(st) {
  const d = st.daemon ?? {};
  const hb = d.heartbeat_s == null ? "?" : `${d.heartbeat_s}s`;
  const lines = [`status.json at ${st.at ?? "?"} — daemon pid=${d.pid ?? "?"} by=${d.by ?? "?"} heartbeat ${hb} ago`];
  const streams = Array.isArray(st.streams) ? st.streams : [];
  lines.push(`streams (${streams.length})`);
  lines.push("  STREAM  TICKET  STAGE  WAITING_ON  ESC  DIGEST");
  for (const s of streams) {
    lines.push(`  ${s.stream ?? "-"}  ${s.ticket ?? "-"}  ${s.stage ?? "-"}  ${s.waiting_on ?? "-"}  ${s.open_escalations ?? 0}  ${s.digest_queued ?? 0}`);
  }
  const runs = Array.isArray(st.runs) ? st.runs : [];
  lines.push(`runs (${runs.length})${st.runs_error ? ` — runs_error: ${st.runs_error}` : ""}`);
  lines.push("  TITLE  ROLE  MODEL  ELAPSED  OUT_AGE  WATCHDOG");
  for (const r of runs) {
    lines.push(`  ${r.title ?? "-"}  ${r.role ?? "-"}  ${r.model ?? "-"}  ${statusMin(r.elapsed_min)}  ${statusMin(r.out_age_min)}  ${r.watchdog ?? "-"}`);
  }
  return lines.join("\n");
}

// Resolves true when a signal arrived during the wait, so Ctrl-C exits 0 promptly.
function waitOrStop(ms) {
  return new Promise((resolve) => {
    const cleanup = () => {
      clearTimeout(timer);
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    };
    const onSignal = () => {
      cleanup();
      resolve(true);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(false);
    }, ms);
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  });
}

// `status --watch [--interval 5]`: redraw from status.json only (no git, no board, no poll/driveOnce).
async function cmdStatusWatch(opts) {
  const interval = Number.isFinite(opts.interval) && opts.interval > 0 ? opts.interval : 5;
  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    while (!stopping) {
      const st = readStatusFile();
      console.log(st ? renderStatusFrame(st) : "no status.json yet (is the desk daemon running?)");
      if (opts.once) break;
      if (await waitOrStop(interval * 1000)) break;
    }
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
  return 0;
}

function cmdStatus(opts) {
  if (opts.watch) return cmdStatusWatch(opts);
  const info = watchInfo();
  const rows = statusRows();
  const tickets = ticketSessions();
  // Live slot snapshot: a point-in-time sample (no hysteresis state here), printed above the stream rows.
  const slotCfg = slotConfig(process.env, undefined);
  const slotSample = readSample();
  const { allowed, max, reason } = allowedSlots(slotSample, slotCfg, { clearSince: null }, Date.now(), heldCount());
  // Pace (cc-pacing M6): one readPace() per status call (one child process, 10 s timeout, never throws). Text mode
  // prints `pace: <statusLine>` first; `off` omits the line and the JSON key. A failed read shows as UNKNOWN.
  const pace = readPace();
  const showPace = pace.state !== "off";
  if (opts.json) {
    // `tickets` appears only when some board ticket holds a session, so the existing shape is unchanged.
    console.log(JSON.stringify({ streams: rows, watch: info.state === "none" ? null : info, slots: { allowed, max, reason }, ...(tickets.length ? { tickets } : {}), ...(showPace ? { pace } : {}) }));
    return 0;
  }
  if (showPace) console.log(`pace: ${paceStatusLine(pace)}`);
  console.log(watchLine(info));
  console.log(reason);
  for (const s of rows) {
    // `auto` is the implicit default: only an explicitly chosen profile clutters the text line; --json always carries it.
    const prof = s.pool_profile && s.pool_profile !== "auto" ? ` pool_profile=${s.pool_profile}` : "";
    console.log(`${s.name}  ${s.state}  next: ${cut(s.next, NEXT_CUT)}  unhandled=${s.unhandled}${s.held_by ? ` held=${s.held_by}` : ""}${prof}`);
    for (const r of s.runs) console.log(`  ${r.run}  ${r.agent}  ${r.detail ? `${r.state} ${r.detail}` : r.state}  ${r.age_min ?? "-"}m${r.live_tree ? "  dead wrapper, live tree?" : ""}`);
  }
  for (const t of tickets) console.log(`ticket ${t.id}  ${t.stage}  session ${t.session}${t.owner ? `  owner ${t.owner}` : ""}`);
  // `queue:` line (text only) when the queue holds any non-done, non-cancelled row.
  try {
    const q = readStartQueue();
    const live = q.rows.filter((r) => r.state !== "done" && r.state !== "cancelled");
    if (live.length > 0) {
      const n = live.filter((r) => r.state === "waiting").length;
      const m = live.filter((r) => r.state === "started").length;
      const k = live.filter((r) => r.state === "failed").length;
      console.log(`queue: ${n} waiting, ${m} started, ${k} failed`);
      const now = nowMs();
      for (const r of live) {
        if (r.state === "waiting") {
          const age = r.enqueued_at != null ? Math.max(0, Math.floor((now - r.enqueued_at) / 60000)) : 0;
          console.log(`  ${r.ticket} waiting ${r.hold ?? ""} ${age}m`);
        }
      }
    }
  } catch {}
  printTrainStatus();
  return 0;
}

// ---------------------------------------------------------------- daemon (headless driver)

// The daemon runs the same poll -> step -> act loop as an interactive desk, detached from any session: workers it
// launches are detached (as oc-worker's are), so closing every session stalls nothing. Judgment calls page the
// owner exactly once per stream+key (the `pagedIds` ledger) and never block other streams. ORCH_DAEMON_DRY_RUN=1
// logs every action instead of spawning anything (tests, safe rehearsal).
const REPO_ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..");

// The repo the desk may ff-merge into: the git checkout that holds this orchestrator. Since the orchestrator moved
// into Frood (2026-11-23) REPO_ROOT is `<frood>/orchestrator`, not a repo root, so comparing a ticket's `repo`
// against REPO_ROOT alone paged every Frood ticket as merge-train. Both spellings are accepted.
export function isDeskRepo(repo, orchDir = REPO_ROOT) {
  if (!repo) return false;
  const real = (p) => {
    try {
      return fs.realpathSync(path.resolve(p));
    } catch {
      return path.resolve(p);
    }
  };
  const want = real(repo);
  if (want === real(orchDir)) return true;
  const r = spawnSync("git", ["-C", orchDir, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 10000 });
  return r.status === 0 && real(String(r.stdout).trim()) === want;
}
const SELF_BIN = fileURLToPath(import.meta.url);
const daemonDir = () => path.join(orchRoot(), ".config", "orchestrator", "desk-daemon");
const daemonLogFile = () => path.join(daemonDir(), "daemon.log");
const daemonStateFile = () => path.join(daemonDir(), "state.json");
const daemonEscFile = () => path.join(daemonDir(), "escalations.jsonl");

// ---------------------------------------------------------------- start queue (desk-managed ticket starts)

// Queue file: <daemonDir()>/start-queue.json, { schema: 1, rows: [...] }, written with atomicWrite.
// Lock: <daemonDir()>/start-queue.lock, a mkdir lock holding {pid, at}; stale when the pid is dead or
// the lock is older than 60 s; stolen by renameSync to a unique name, then removed, then mkdir retried.
// withQueueLock holds it ONLY around one read-modify-write, never across a child process.
const startQueueFile = () => path.join(daemonDir(), "start-queue.json");
const startQueueLockDir = () => path.join(daemonDir(), "start-queue.lock");
const START_QUEUE_SCHEMA = 1;
const START_LOCK_STALE_MS = 60_000;
const START_LOCK_WAIT_MS = 5_000;
const START_LOCK_POLL_MS = 50;
// Cadence, timeout and staleness are read at use time so tests can move the clock with ORCH_* env.
const startEveryS = () => { const n = Number(process.env.ORCH_START_EVERY_S); return Number.isFinite(n) && n > 0 ? n : 120; };
// A HELD row backs off to the cap (default 4 h), then checks for stalled overlap blockers on each retry.
const startBackoffCapS = () => { const n = Number(process.env.ORCH_START_BACKOFF_CAP_S); return Number.isFinite(n) && n > 0 ? n : 14400; };
const startBackoffS = (fails) => Math.min(startBackoffCapS(), startEveryS() * 2 ** Math.min(fails, 30));
const startTimeoutS = () => { const n = Number(process.env.ORCH_START_TIMEOUT_S); return Number.isFinite(n) && n > 0 ? n : 450; };
const startStaleH = () => { const n = Number(process.env.ORCH_START_STALE_H); return Number.isFinite(n) && n > 0 ? n : 24; };
const TICKET_START = () => process.env.ORCH_TICKET_START_BIN || path.join(REPO_ROOT, "bin", "ticket-start.mjs");

function readStartQueueLockOwner(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, "owner"), "utf8")); } catch { return null; }
}
function startQueueLockAlive(owner) {
  if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  if (!alive(owner.pid)) return false;
  const age = Date.now() - Date.parse(owner.at);
  if (age > START_LOCK_STALE_MS) return false; // old lock: stale
  const cur = processStart(owner.pid);
  if (cur !== null && owner.pid_start && !sameStart(cur, owner.pid_start)) return false; // pid recycled
  return true;
}
// Serialise one read-modify-write of the start queue. Throws `queue locked` after 5 s.
export function withQueueLock(fn) {
  fs.mkdirSync(daemonDir(), { recursive: true });
  const dir = startQueueLockDir();
  const deadline = Date.now() + START_LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(dir);
      break; // took it
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const owner = readStartQueueLockOwner(dir);
      if (startQueueLockAlive(owner)) {
        if (Date.now() > deadline) throw new Error("queue locked");
        sleepSync(START_LOCK_POLL_MS);
        continue;
      }
      // Stale: steal by renameSync to a unique name, then remove, then retry mkdir (never rm-then-mkdir).
      const stolen = `${dir}.stolen.${process.pid}.${Date.now().toString(36)}`;
      try { fs.renameSync(dir, stolen); } catch {}
      try { fs.rmSync(stolen, { recursive: true, force: true }); } catch {}
      continue;
    }
  }
  const mine = { pid: process.pid, pid_start: processStart(process.pid), at: new Date().toISOString() };
  try {
    atomicWrite(path.join(dir, "owner"), JSON.stringify(mine));
    return fn();
  } finally {
    try {
      const cur = readStartQueueLockOwner(dir);
      if (cur && cur.pid === mine.pid && cur.at === mine.at && cur.pid_start === mine.pid_start) fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

function readStartQueue() {
  try {
    const q = JSON.parse(fs.readFileSync(startQueueFile(), "utf8"));
    if (q && typeof q === "object" && Array.isArray(q.rows)) return q;
  } catch {}
  return { schema: START_QUEUE_SCHEMA, rows: [] };
}
export { readStartQueue };
export function assertSafeDeskWrite(file) {
  const { ORCH_TEST_RUN, ORCH_REAL_HOME } = process.env;
  if (ORCH_TEST_RUN !== "1" || !ORCH_REAL_HOME) return;
  const rel = path.relative(ORCH_REAL_HOME, file);
  if (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)) {
    throw new Error(`refusing to write real orchestrator state from a test run: ${file}`);
  }
}
function writeStartQueue(q) {
  const file = startQueueFile();
  assertSafeDeskWrite(file);
  atomicWrite(file, JSON.stringify(q, null, 2) + "\n");
}
export { writeStartQueue };

// Newest row for a ticket (last in file order). Null when none.
function newestRowFor(q, ticket) {
  let latest = null;
  for (const r of q.rows) if (r.ticket === ticket) latest = r;
  return latest;
}
// Any row for a ticket in a non-terminal state (blocks re-enqueue while it holds the claim).
function activeRowFor(q, ticket) {
  for (const r of q.rows) if (r.ticket === ticket && (r.state === "waiting" || r.state === "starting" || r.state === "started")) return r;
  return null;
}

// Row key for a row's own escalation: queue-<ticket>-<enqueued_at ms>.
const rowEscalationKey = (row) => `queue-${row.ticket}-${row.enqueued_at}`;
const QUEUE_ROW_KEY = /^queue-(.+?)-(\d+)(?::hold-[\w-]+)?$/;

// Escalate a queue row once: dpage logs it to escalations.jsonl (once per key) and mails the holder plus
// the row's notify target (via notifyHeldSession's queue-notify path). Recorded on the row's escalated
// array so it is never sent twice. Caller must already hold the queue lock.
function escalateRow(q, row, reason, key = rowEscalationKey(row)) {
  if (Array.isArray(row.escalated) && row.escalated.includes(key)) return;
  dpage(row.stream, key, reason);
  if (!Array.isArray(row.escalated)) row.escalated = [];
  row.escalated.push(key);
}

// `queueNotifyTargets(stream, key)`:
// - key `queue-<ticket>-<ms>` (a row's own escalation) → that row's notify;
// - any other key → the notify of every row on that stream in starting|started (deduped).
function queueNotifyTargets(stream, key) {
  const q = readStartQueue();
  const targets = new Set();
  const m = QUEUE_ROW_KEY.exec(key);
  if (m) {
    for (const r of q.rows) if (r.ticket === m[1] && String(r.enqueued_at) === m[2] && typeof r.notify === "string" && HELD_SESSION_RE.test(r.notify)) targets.add(r.notify);
  } else {
    for (const r of q.rows) if (r.stream === stream && (r.state === "starting" || r.state === "started") && typeof r.notify === "string" && HELD_SESSION_RE.test(r.notify)) targets.add(r.notify);
  }
  return [...targets];
}

// Size of the daemon log right now (0 when it does not exist yet): used to scope a `daemon start`
// --wait-lock timeout to the lines this start's own child wrote.
const daemonSize = () => {
  try {
    return fs.statSync(daemonLogFile()).size;
  } catch {
    return 0;
  }
};

// The waiting line waitForLock writes: `desk daemon: lock held by pid <p> (<who>) — waiting to take over`.
// Returns the owner pid recorded in bytes written at or after `since`, or null when this start's child
// is not yet waiting (e.g. it is merely slow to boot).
const daemonWaitingOwner = (since) => {
  try {
    const data = fs.readFileSync(daemonLogFile(), "utf8");
    const from = Math.min(Math.max(since, 0), data.length);
    const m = data.slice(from).match(/lock held by pid (\d+)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
};

// `daemon start` waits this long for the child to take the lock before the timeout branch (default 10s).
// ORCH_DAEMON_START_WAIT_MS lets tests shrink it without touching the shipped default.
const startWaitMs = () => {
  const n = Number(process.env.ORCH_DAEMON_START_WAIT_MS);
  return Number.isFinite(n) && n > 0 ? n : 10000;
};
const DAEMON_DRY = () => process.env.ORCH_DAEMON_DRY_RUN === "1";

function sweepState(s = {}) {
  return Object.fromEntries(["repage", "autoTrain", "autoTrainAttempts", "autoTrainPaused"].map(k =>
    [k, s[k] && typeof s[k] === "object" && !Array.isArray(s[k]) ? s[k] : {}]));
}

export function readDaemonState() {
  try {
    const s = JSON.parse(fs.readFileSync(daemonStateFile(), "utf8"));
    if (s && typeof s === "object") {
      const st = { retries: s.retries ?? {}, paged: Array.isArray(s.paged) ? s.paged : [], pagedIds: Array.isArray(s.pagedIds) ? s.pagedIds : [], errors: s.errors ?? {}, orphaned: Array.isArray(s.orphaned) ? s.orphaned : [], driven: s.driven && typeof s.driven === "object" && !Array.isArray(s.driven) ? s.driven : {} };
      Object.assign(st, sweepState(s));
      // Loop-stay ids sit in `paged` already stream-scoped. Adopt them on EVERY read, before the
      // pre-schema upgrade below: the two changes can board in either order, and the file dpage-scope
      // writes already has `pagedIds`, so the once-only upgrade would never run for it.
      const adopted = adoptLoopStayIds(st);
      // A file written before this schema has no `pagedIds` at all: its `paged` holds dpage's bare keys.
      // Adopt them once (their stream comes from escalations.jsonl, which always recorded one), so an
      // unresolved pre-upgrade escalation is neither re-paged nor matched against another stream.
      if (typeof s.pagedIds === "undefined") adoptLegacyPaged(st);
      // Persist an adoption rather than leaving it for the next page: the id must survive a poll that
      // never writes. Written after both upgrades so the write cannot itself suppress the bare-key one
      // (a persisted `pagedIds` would make the next read skip it).
      if (adopted) writeDaemonState(st);
      return st;
    }
  } catch {}
  return { retries: {}, paged: [], pagedIds: [], errors: {}, orphaned: [], driven: {}, ...sweepState() };
}
function writeDaemonState(s) {
  const file = daemonStateFile();
  assertSafeDeskWrite(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWrite(file, JSON.stringify(s));
}

// One identity for a ledger entry — an escalation or a completion wake-up: the stream AND the key,
// so two streams that share a run id (every stream's first run is `worker-r1`) are distinct and no
// stream can consume, or be silenced by, another's entry.
const wakeId = (stream, key) => `${stream}\u0000${key}`;

// The once-only ledger, in two fields for one upgrade reason:
//   `pagedIds` is authoritative — every entry is `wakeId(stream, key)`, so a bare key can never match
//     and no stream can silence another (the hazard: step acks first, so a suppressed event is consumed
//     with no effect). Every reader goes through `wasPaged`, every writer through `markPaged`.
//   `paged` predates the stream scoping: dpage wrote a BARE event key there and the completion wake-up
//     its `wakeId`, the split that made stream A's `verdict:worker-r1` suppress stream B's identical
//     event. Both keep writing it in that historical shape (it is the documented schema,
//     docs/designs/desk-daemon.md: `{retries, paged, pagedIds, errors}`), but nothing *suppresses* on it any
//     more: a pre-upgrade bare entry is inert there and cannot re-suppress another stream. Its once-only
//     meaning is carried over into `pagedIds`: bare keys on first read by `adoptLegacyPaged` (via
//     escalations.jsonl), loop-stay-era `wakeId`s by `adoptLoopStayIds` on every read (they are already
//     scoped, and must land even on a file that already has `pagedIds`). The readers: `wasPaged` (the only
//     suppression) and `markPaged`'s dedupe both read `pagedIds` alone; `paged` is read by `readDaemonState`
//     (to hold it), `adoptLoopStayIds` and `adoptLegacyPaged` (upgrade only).
//   `errors` and `retries` are keyed by that same `wakeId(stream, key)`: both are per-stream counters (step
//     failures against the 3-strike page, and the one critic retry), so a bare key let stream A's failures
//     push stream B's counter over the limit and page B for an event B never failed. Entries a pre-upgrade file
//     wrote bare are inert after the upgrade (they match no stream) — the counter restarts at zero, never
//     shared, which is the safe direction: one extra retry, never a page for another stream's failures.
function wasPaged(state, stream, key) {
  return state.pagedIds.includes(wakeId(stream, key));
}
function markPaged(state, stream, key, legacy) {
  const id = wakeId(stream, key);
  if (!state.pagedIds.includes(id)) state.pagedIds.push(id);
  if (!state.paged.includes(legacy)) state.paged.push(legacy);
}
// Loop-stay wrote its completion wake-up ids into `paged` (`wakeId(stream, key)`) before `pagedIds` existed.
// Those entries are already stream-scoped, so they need no attribution from escalations.jsonl: copy them
// straight across, deduped. This runs on EVERY read, unlike the once-only bare-key upgrade below — a file
// dpage-scope wrote already has `pagedIds`, so `adoptLegacyPaged` would never run for it, and a loop-stay id
// left in `paged` (the two changes boarding in the wrong order) would re-process its event and wake the
// holder a second time after the upgrade. Returns true when anything was added so the caller can persist it.
function adoptLoopStayIds(state) {
  const ids = new Set(state.pagedIds);
  const before = ids.size;
  for (const e of state.paged) if (typeof e === "string" && e.includes("\u0000")) ids.add(e);
  if (ids.size === before) return false; // every scoped `paged` entry is already adopted: read-only
  state.pagedIds = [...ids];
  return true;
}
// A `paged` entry written before this schema is a bare key with no stream in it, so it cannot say which
// stream escalated it — matching it against every stream is the bug being fixed. escalations.jsonl has
// always recorded `{at, stream, key, reason}`, so the scoped ledger is rebuilt from it exactly: the
// upgrade keeps an already-notified escalation notified instead of paging it a second time, and a bare
// key with no recorded row stays without a scoped entry rather than matching every stream.
// Runs once per pre-upgrade file; after the first write `pagedIds` exists and this never parses again.
// (`paged`'s loop-stay-era scoped ids are handled by `adoptLoopStayIds`, on every read.)
function adoptLegacyPaged(state) {
  const bare = state.paged.filter((e) => typeof e === "string" && !e.includes("\u0000"));
  if (!bare.length) return;
  const owners = new Map(); // bare key -> every scoped id escalations.jsonl attributes to it
  try {
    for (const l of fs.readFileSync(daemonEscFile(), "utf8").split("\n").filter(Boolean)) {
      let e;
      try {
        e = JSON.parse(l);
      } catch {
        continue;
      }
      if (!e || typeof e.stream !== "string" || typeof e.key !== "string") continue;
      const id = wakeId(e.stream, e.key);
      if (!owners.has(e.key)) owners.set(e.key, []);
      if (!owners.get(e.key).includes(id)) owners.get(e.key).push(id);
    }
  } catch {}
  for (const k of bare) {
    for (const id of owners.get(k) ?? []) if (!state.pagedIds.includes(id)) state.pagedIds.push(id);
  }
}

// A judgment call the daemon may not make: recorded for `daemon status`, notified once per stream+key.
// dpage itself enforces once-only: every call site may page unconditionally and a stuck key still
// notifies exactly once, no matter which path (verdict, critic, resume, merge) hits it. Best effort
// throughout: paging must never crash the loop.
// True when `<name>.json` exists under the current `orchRoot()` streams dir. A stream with no
// file there was never created (or ORCH_HOME points elsewhere): no escalation row may be
// written for it — that is exactly how a test leak lands under the real home (stream m6a,
// 2026-12-03). Return true when the file exists; the caller logs one line and refuses the row
// otherwise. Mirrors `notifyRefusedUnderTmp`'s placement: check first, refuse before writing.
function streamHasFile(name) {
  try {
    return fs.existsSync(path.join(streamsDir(), `${name}.json`));
  } catch {
    return false;
  }
}

export function dpage(stream, key, reason) {
  if (codexStream(readStream(stream))) return;
  // A stream with no stream file under the current orchRoot() streams dir gets no escalation
  // row: that is exactly how a test leak lands under the real home. Refuse the row and log
  // one line instead of writing it.
  if (!streamHasFile(stream)) {
    console.error(`daemon: escalation refused: no stream ${stream} under ${orchRoot()}`);
    return;
  }
  const entry = { at: new Date().toISOString(), stream, key, reason };
  try {
    fs.mkdirSync(daemonDir(), { recursive: true });
    const s = readDaemonState();
    if (wasPaged(s, stream, key)) return; // this stream already escalated it: never re-page, never re-log
    fs.appendFileSync(daemonEscFile(), JSON.stringify(entry) + "\n");
    markPaged(s, stream, key, key);
    writeDaemonState(s);
  } catch (e) {
    console.error(`daemon: cannot record escalation: ${e.message}`);
  }
  const text = `desk daemon: ${reason} (${stream} ${key}) — open a /frood-desk`;
  console.log(text);
  // Notify the responsible orchestration session (stream holder) via peer-mail. A digest-class reason
  // is queued for the daemon to flush instead of mailed now; `queued` counts as mailed (EGM G).
  // `merge-needs-board` (a verdict escalation) mails only the stream's current held_session: one
  // recipient, not the holder plus its nested parent.
  const info = { notified: [], singleRecipient: String(reason ?? "").startsWith("merge-needs-board") };
  const mailed = notifyHeldSession(stream, key, reason, mailClass(reason), info);
  // A queued holder digest may be dropped if the stream is orphaned at flush.
  // Route that escalation through the parent or seat as well.
  if (streamOrphaned(stream).orphaned) {
    pageOrphanOrParent(stream, { key, notified: info.notified });
    return;
  }
  if (info.queued) return; // no desktop notice and no "left for holder" for a queued item (EGM G)
  // A missing, done or parked stream has no session to resume (/frood-next refuses it): plain page, no action.
  const cur = readStream(stream);
  if (!cur || cur.status === "done" || cur.status === "parked") {
    if (!desktopEnabled()) queueSeat(stream, [{ key, reason }], { key, notified: info.notified });
    notifyDesktop(text);
    return;
  }
  if (mailed) return;
  const holder = readStream(stream)?.held_by;
  if (holder) console.error(`daemon: escalation left for holder ${holder} (no reachable session): ${reason} (${stream} ${key})`);
}

// A real home is never under the OS temp dir: an ORCH_HOME there is a test fixture. A desktop notice from one
// is a test leaking onto the owner's desktop, so notify-send is refused and one line is logged instead.
// ORCH_TEST_ALLOW_NOTIFY=1 is the explicit opt-in for the few tests that assert the notice path itself.
// orphan-notice.mjs carries the same guard (same env var) because it is the process that runs notify-send.
export function notifyRefusedUnderTmp() {
  if (process.env.ORCH_TEST_ALLOW_NOTIFY === "1") return false;
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const tmp = real(os.tmpdir());
  const home = real(orchRoot());
  return home === tmp || home.startsWith(tmp + path.sep);
}

// A plain critical notice (no action) for an escalation no session can resume. dpage's ledger makes it once per key.
let tickDesktop;
const desktopEnabled = () => tickDesktop ?? desktopNotify();

function notifyDesktop(text) {
  if (!desktopEnabled()) {
    console.log("daemon: desktop notice skipped (seat routing)");
    return;
  }
  if (process.env.ORCH_NO_NOTIFY === "1" || DAEMON_DRY()) return;
  if (notifyRefusedUnderTmp()) {
    console.log(`daemon: notify-send refused (ORCH_HOME under tmp): ${text}`);
    return;
  }
  try {
    execFileSync("notify-send", ["-u", "critical", "orchestrator desk", text], { stdio: "ignore", windowsHide: true, timeout: 10000 });
  } catch {}
}

const dryOrphanLogged = new Set(); // dry run only: log each would-be page once per process, not every poll
const dryParentLogged = new Set(); // dry run only: same, for the nested-parent wake-up

/** Ledger key for a nested-parent wake-up: one wake-up per stream per claim, like the owner page. */
const parentLedgerKey = (name, s) => `parent:${name}:${s?.held_at ?? "unheld"}`;

/** Page whoever owns an orphaned stream: the nested parent when the stream is orphaned AND held AND
 *  its resolved parent is live — otherwise the owner, exactly as today. Called from dpage's orphan
 *  branch and from sweepOrphans in place of the bare orphanPage call; streamOrphaned's result shape
 *  is unchanged (its `why` is never parsed here).
 *
 *  Parent path: once per claim (the `parent:<stream>:<held_at>` ledger entry) a
 *  `desk: [nested <stream>] child session idle with N open escalation(s)` mail goes to the parent,
 *  with the open keys and each key's `desk.mjs resolve` command. The entry is written only after a
 *  successful send; a failed send falls through to orphanPage (the owner is paged). A dry run sends
 *  nothing and writes no ledger, logging once per process instead. */
export function pageOrphanOrParent(stream, fresh) {
  if (codexStream(readStream(stream))) return false;
  let isOrphaned = false;
  try {
    isOrphaned = streamOrphaned(stream).orphaned;
  } catch {}
  let parent = null;
  if (isOrphaned) {
    try {
      const s = readStream(stream);
      if (s && s.held_by) {
        const p = parentSession(stream);
        if (p && p.live) parent = p;
      }
    } catch {}
  }
  if (parent) {
    let state;
    try {
      state = readDaemonState();
    } catch {
      return orphanPage(stream, fresh);
    }
    let cur = null;
    try {
      cur = readStream(stream);
    } catch {}
    const id = parentLedgerKey(stream, cur);
    if (state.orphaned.includes(id)) return false;
    if (DAEMON_DRY()) {
      if (!dryParentLogged.has(id)) {
        dryParentLogged.add(id);
        console.log(`daemon: DRY would wake parent of ${stream}`);
      }
      return false;
    }
    const keys = openEscalations(stream).map((e) => e.key);
    const subject = `desk: [nested ${stream}] child session idle with ${keys.length} open escalation(s)`;
    const body =
      `child session idle with ${keys.length} open escalation(s) on stream ${stream}:\n` +
      keys.map((k) => `  ${k}: node ${SELF_BIN} resolve ${stream} ${k} --note "<what you did>"`).join("\n");
    if (!sendDeskMail(parent.id, subject, body)) return orphanPage(stream, fresh);
    state.orphaned.push(id);
    writeDaemonState(state);
    return true;
  }
  return orphanPage(stream, fresh);
}

// Page the owner once per stream per claim about an orphaned stream. The ledger (`orphaned` in state.json, key
// `orphan:<stream>:<held_at|unheld>`) means N escalations on one dead stream page once and a new claim re-arms it.
// Dry-run and ORCH_NO_NOTIFY log instead of spawning; a dry run writes no ledger entry. Returns true when it paged.
function orphanPage(stream, fresh) {
  try {
    // One filtered count for the whole page path: openEscalations drops escalations whose board ticket is
    // closed or shipped. A stream that lost its last open escalation between streamOrphaned's check and
    // here (or whose rows all belong to resolved tickets) must not page, and must not launch a notice that
    // would say "0 escalation(s)".
    const escalations = openEscalations(stream);
    if (!escalations.length) return false;
    const state = readDaemonState();
    const id = orphanLedgerKey(stream);
    const alreadyPaged = state.orphaned.includes(id);
    // The ledger suppresses repeat sweeps. New dpage keys still need their own queue rows.
    const desktop = desktopEnabled();
    if (alreadyPaged && (!fresh || desktop)) return false;
    if (DAEMON_DRY()) {
      if (!dryOrphanLogged.has(id)) {
        dryOrphanLogged.add(id);
        console.log(`daemon: DRY would page orphaned stream ${stream}`);
      }
      return false;
    }
    if (!desktop) {
      queueSeat(stream, alreadyPaged ? escalations.filter(e => e.key === fresh.key) : escalations, fresh);
      console.log("daemon: desktop notice skipped (seat routing)");
      if (alreadyPaged) return false;
    }
    state.orphaned.push(id);
    writeDaemonState(state);
    if (!desktop) return true;
    if (process.env.ORCH_NO_NOTIFY === "1") {
      console.log(`daemon: orphaned stream ${stream} (notify suppressed)`);
      return true;
    }

    // First, try to notify the active desk watcher (orchestrator session) via peer-mail.
    // The desk watch lock tracks the active watcher with its session ID. The mail honours the same
    // rules as every other desk mail: mailClass classifies the reason (digest-class is queued, queued
    // counts as mailed), the `notice:` subject is only read by CC relays (noticeAllowed), and the
    // Resolve with: text names a real escalation key. Suppression (ORCH_NO_NOTIFY, handled above) and
    // no double-notify (return true after a sent mail, else fall through) are unchanged.
    const owner = readOwner();
    if (owner && owner.session && typeof owner.session === "string" && HELD_SESSION_RE.test(owner.session)) {
      const s = readStream(stream);
      const reason = escalations.slice(0, 2).map((e) => String(e.reason).split(/\r?\n/)[0].slice(0, 110)).join("; ")
        + (escalations.length > 2 ? `; +${escalations.length - 2} more` : "");
      const cls = mailClass(reason);
      // Digest-class mail is queued like any other desk digest (EGM F): one item per open escalation,
      // and a queued mail counts as mailed — no desktop notice follows.
      if (cls === "digest" && digestIsEnabled()) {
        mutateDigest(items => items.concat(escalations.map(e =>
          ({ at: nowMs(), stream, key: e.key, reason: e.reason, parent: false, watcher: owner.session }))));
        console.log(`daemon: orphaned stream ${stream}: queued desk watcher digest ${owner.session}`);
        return true;
      }
      const by = (s && s.held_by === "cc") ? "cc" : "oc";
      const subject = noticeAllowed(owner.session, s)
        ? `notice: desk: orphaned stream ${stream}`
        : `desk: orphaned stream ${stream}`;
      const key = escalations[0]?.key ?? stream;
      const body = `Stream ${stream} has ${escalations.length} open escalation(s) with no live holder:\n${reason}\n\nResolve with:\n  node ${SELF_BIN} step ${stream} ${key} --by ${by}\n  node ${SELF_BIN} resolve ${stream} ${key} --note "<what you did>"`;
      if (sendDeskMail(owner.session, subject, body)) {
        console.log(`daemon: orphaned stream ${stream}: notified active desk watcher ${owner.session}`);
        return true;
      }
      console.error(`daemon: failed to notify desk watcher ${owner.session}, falling back to desktop notice`);
    }

    if (notifyRefusedUnderTmp()) {
      console.log(`daemon: orphaned stream ${stream}: desktop notice refused (ORCH_HOME under tmp)`);
      return true;
    }
    console.log(`daemon: orphaned stream ${stream}: notice launched`);
    detached(process.execPath, [ORPHAN_NOTICE, stream]);
    return true;
  } catch (e) {
    console.error(`daemon: cannot page orphaned stream ${stream}: ${e.message}`);
    return false;
  }
}

// A stream with no open escalation left forgets its ledger entries, so a later escalation on it pages again.
// An entry also goes when the claim it recorded can never page again: the stream is confirmed pruned,
// finished or parked (nothing to resume), or the stream's current held_at differs from the entry's (a newer claim
// re-armed paging with its own key, and the old page must not suppress anything). A live orphaned stream's current
// entry stays, so a second poll does not page it again. `parent:<stream>:<held_at>` entries (the nested-parent
// wake-up) prune by the same rules as `orphan:` entries.
function pruneOrphanLedger() {
  if (DAEMON_DRY()) return;
  try {
    const state = readDaemonState();
    const keep = state.orphaned.filter((id) => {
      const m = /^(?:orphan|parent):([^:]+):(.*)$/.exec(id);
      if (!m) return true; // unparseable: leave it alone, it can never match a stream either way
      const [, stream, claim] = m;
      const s = readStream(stream);
      if (!s) return !prunedStream(stream);
      if (s.status === "done" || s.status === "parked") return false;
      if (claim !== (s.held_at ?? "unheld")) return false; // superseded claim
      return openEscalations(stream).length > 0;
    });
    if (keep.length !== state.orphaned.length) {
      state.orphaned = keep;
      writeDaemonState(state);
    }
  } catch {}
}

// Each poll: any stream with an open escalation and no live session pages the owner once.
export function sweepOrphans() {
  const paged = [];
  for (const s of listStreams(Date.now())) {
    if (s.state === "corrupt" || s.status === "done" || s.status === "parked") continue;
    try {
      if (streamOrphaned(s.name).orphaned && pageOrphanOrParent(s.name)) paged.push(s.name);
    } catch {}
  }
  pruneOrphanLedger();
  return paged;
}

// Resolve open `ESCALATE merge` / `merge-needs-board` keys whose board ticket has
// reached `ready` or `shipped`: the board phase is done for that ticket, so the
// escalation no longer blocks and the holder is not left with a stale open key.
// Runs once per daemon tick; idempotent (an existing resolved ack wins).
export function sweepMergeBoardReady() {
  const now = Date.now();
  for (const s of listStreams(now)) {
    if (s.status !== "active") continue;
    const repo = typeof s.repo === "string" && s.repo ? s.repo : "";
    if (!repo) continue;
    let escalations;
    try {
      escalations = openEscalations(s.name);
    } catch {
      continue;
    }
    const resolvedKeys = new Set();
    try {
      resolvedKeys = new Set(readAckLines(s.name).filter((l) => l.resolved).map((l) => l.key));
    } catch {}
    for (const e of escalations) {
      const reason = String(e.reason ?? "");
      const isMerge = /^(?:merge-needs-board|merge) /.test(reason); // `merge-needs-board ...` (dpage) or `merge <ticket> <sha>` (cmdStep ack)
      if (!isMerge) continue;
      if (resolvedKeys.has(e.key)) continue;
      const slug = slugOfKey(e.key);
      if (!slug) continue;
      let stage;
      try {
        stage = boardStage(repo, slug);
      } catch {
        continue;
      }
      if (stage !== "ready" && stage !== "shipped") continue;
      try {
        appendAck(s.name, e.key, `RESOLVED auto: board ${stage}`, { resolved: true, ticket: slug });
      } catch {}
    }
  }
}

// ---------------------------------------------------------------- start queue sweep

// ticket-start consumes dispatch's JSON in the child. Only its HELD line reaches the desk.
// dispatch lists dependencies first, without a group. Require every id to match an overlap
// entry in order, including duplicates, so even a mixed dependency/overlap keeps its page.
function overlapHold(line) {
  const match = /^HELD [\w-]+ held — waiting on ([\w, -]+) \((.+)\)$/.exec(line);
  if (!match) return null;
  const ids = match[1].split(", ");
  const all = [];
  const flight = [];
  for (const group of match[2].split(/;? (?=older queued: )/)) {
    const parts = /^(in flight|older queued): (.+)$/.exec(group);
    if (!parts) return null;
    for (const entry of parts[2].split("; ")) {
      const id = /^([\w-]+): .+/.exec(entry)?.[1];
      if (!id) return null;
      all.push(id);
      if (parts[1] === "in flight") flight.push(id);
    }
  }
  if (all.length !== ids.length || all.some((id, i) => id !== ids[i])) return null;
  return { ids, flight };
}

// Older queued entries are dispatch's undispatched waiting set. Only in-flight work has
// a stream clock. Without a dated event, measure silence from first observing this blocker.
function holdStalls(q, row, overlap, now) {
  const hours = Number(process.env.ORCH_HOLD_STALL_H);
  const limit = Number.isFinite(hours) && hours > 0 ? hours : 6;
  const stalled = [];
  for (const id of overlap.flight) {
    const stream = streamForTicket(row.repo, id, q.rows.filter(r => r.state === "starting" || r.state === "started"));
    let last = -Infinity;
    if (stream) {
      for (const event of readEvents(stream)) {
        const at = Date.parse(event.at);
        if (Number.isFinite(at)) last = Math.max(last, at);
      }
    }
    if (!Number.isFinite(last)) last = row.hold_since?.[id] ?? now;
    const age = (now - last) / 3600000;
    if (age >= limit) stalled.push({ id, hours: Math.floor(age) });
  }
  return stalled;
}

function checkOverlapHold(q, row, overlap, now) {
  const stalled = holdStalls(q, row, overlap, now);
  for (const { id, hours } of stalled) {
    escalateRow(q, row, `hold-stalled ${row.ticket} behind ${id} (no event for ${hours} h)`,
      `${rowEscalationKey(row)}:hold-${id}`);
  }
  const day = new Date(now).toISOString().slice(0, 10);
  if (!stalled.length && row.moving_day !== day) {
    console.log(`daemon: ${row.ticket} held behind ${overlap.ids.join(", ")} (moving)`);
    row.moving_day = day;
  }
}

// Reconcile a `waiting` row. Returns true when the row was modified (queue needs rewriting).
function reconcileWaiting(q, row, now) {
  const boardFile = path.join(row.repo, ".opencode", "board", "tickets", `${row.ticket}.json`);
  let boardExists = false;
  try { boardExists = fs.existsSync(boardFile); } catch {}
  if (!boardExists) {
    row.state = "failed";
    row.error = "board ticket missing";
    escalateRow(q, row, `start failed: board ticket missing`);
    return true;
  }
  const stage = boardStage(row.repo, row.ticket);
  if (stage !== "queued") { // null or any other stage: not dispatchable
    row.state = "cancelled";
    row.error = `superseded: stage ${stage ?? "?"}`;
    return true;
  }
  const staleMs = startStaleH() * 3600000;
  let modified = false;
  // Only a fresh dispatch result can establish that a previously overlapping ticket still blocks us.
  if (row.enqueued_at != null && now - row.enqueued_at >= staleMs && !overlapHold(row.hold)) {
    const key = rowEscalationKey(row);
    if (!Array.isArray(row.escalated) || !row.escalated.includes(key)) {
      const h = Math.floor((now - row.enqueued_at) / 3600000);
      escalateRow(q, row, `queued ${h} h, still held: ${row.hold ?? ""}`);
      modified = true;
    }
  }
  return modified;
}

// Reconcile a `starting` row (orphaned after a crash/restart, or stale pid). Returns true when modified.
function reconcileStarting(q, row, now, ctx) {
  const inFlight = ctx.pendingStartAttempt === row.attempt && !ctx.pendingStartDone;
  const pidDead = row.pid == null || !alive(row.pid);
  const stale = pidDead || (row.last_try_at != null && now - row.last_try_at > (startTimeoutS() + 60) * 1000);
  if (!stale && inFlight) return false; // still running: leave it
  const boardFile = path.join(row.repo, ".opencode", "board", "tickets", `${row.ticket}.json`);
  const worktree = path.join(row.repo, ".claude", "worktrees", row.ticket);
  const wtExists = fs.existsSync(worktree);
  const stage = boardStage(row.repo, row.ticket);
  let ownerOk = false, tjOk = false;
  try {
    const bt = JSON.parse(fs.readFileSync(boardFile, "utf8"));
    const owner = row.notify ?? "desk-daemon";
    ownerOk = Boolean(bt && bt.assignment && typeof bt.assignment.owner === "string" && bt.assignment.owner === owner);
    const mandatePath = bt && typeof bt.mandate_path === "string" ? bt.mandate_path : null;
    const tjFile = mandatePath ? path.join(path.dirname(mandatePath), "ticket.json") : null;
    if (tjFile && fs.existsSync(tjFile)) {
      try {
        const tj = JSON.parse(fs.readFileSync(tjFile, "utf8"));
        tjOk = Boolean(tj && typeof tj.ticket === "string" && tj.ticket === row.ticket);
      } catch {}
    }
  } catch {}
  const missing = [];
  if (stage !== "working") missing.push(`board stage ${stage ?? "?"}`);
  if (!ownerOk) missing.push("owner mismatch");
  if (!tjOk) missing.push("ticket.json missing or mismatched");
  if (stage === "working" && ownerOk && tjOk) {
    // Adopt: the worker's worktree and claim are live; take over the row as started.
    // The merge rewrite must succeed before the row becomes started: a failed rewrite
    // fails the row with one escalation instead of adopting it.
    try {
      const bt = JSON.parse(fs.readFileSync(boardFile, "utf8"));
      const tjFile = path.join(path.dirname(bt.mandate_path), "ticket.json");
      const tj = JSON.parse(fs.readFileSync(tjFile, "utf8"));
      tj.merge = row.merge;
      atomicWrite(tjFile, JSON.stringify(tj, null, 2) + "\n");
    } catch (err) {
      row.state = "failed";
      row.error = `merge rewrite failed on adopt: ${err.message}`;
      row.pid = null;
      escalateRow(q, row, `start failed: ${row.error}`);
      return true;
    }
    if (row.state === "starting") { // only adopt if the rewrite succeeded (state still starting)
      row.state = "started";
      row.started_at = now;
      row.error = "adopted after restart";
      row.pid = null;
      row.attempt = null;
      return true;
    }
  }
  if (wtExists) {
    row.state = "failed";
    row.error = `partial start: ${missing.join(", ")}; a worker may still be running, check the worktree`;
    escalateRow(q, row, `start failed: ${row.error}`);
    return true;
  }
  row.state = "waiting";
  row.pid = null;
  row.attempt = null;
  row.last_try_at = null;
  return true;
}

// Reconcile a `started` row: a board ticket that shipped or closed is done.
function reconcileStarted(q, row, now) {
  const stage = boardStage(row.repo, row.ticket);
  if (stage === "shipped" || stage === "closed") {
    row.state = "done";
    row.done_at = now;
    return true;
  }
  return false;
}

// Write a child's start result into the queue, only if the row's attempt still matches.
function handleStartResult(attempt, code, signal, stdout, stderr, rowSnapshot) {
  return withQueueLock(() => {
    const q = readStartQueue();
    const row = q.rows.find((r) => r.ticket === rowSnapshot.ticket && r.enqueued_at === rowSnapshot.enqueued_at && r.attempt === attempt);
    if (!row) return; // stale attempt: a later writer already took this ticket
    const now = nowMs();
    const errLine = (String(stderr ?? "").split(/\r?\n/).filter(Boolean)[0] ?? "").trim();
    if (code === 0) {
      let runDir = null;
      try { runDir = JSON.parse(stdout).run_dir; } catch {}
      if (!runDir) {
        row.state = "failed";
        row.error = "ticket-start did not return run_dir";
        escalateRow(q, row, `start failed: ticket-start did not return run_dir`);
        writeStartQueue(q);
        return;
      }
      const tjFile = path.join(runDir, "ticket.json");
      let tjRaw;
      try { tjRaw = fs.readFileSync(tjFile, "utf8"); } catch { tjRaw = null; }
      if (tjRaw === null) {
        row.state = "failed";
        row.error = "ticket.json missing after start";
        escalateRow(q, row, `start failed: ticket.json missing after start`);
        writeStartQueue(q);
        return;
      }
      let tj;
      try { tj = JSON.parse(tjRaw); } catch {
        try { fs.renameSync(tjFile, tjFile + ".merge-rewrite-failed"); } catch {}
        row.state = "failed";
        row.error = "ticket.json merge rewrite failed";
        escalateRow(q, row, `start failed: ticket.json merge rewrite failed`);
        writeStartQueue(q);
        return;
      }
      tj.merge = row.merge;
      try {
        atomicWrite(tjFile, JSON.stringify(tj, null, 2) + "\n");
      } catch {
        let renamed = false;
        try { fs.renameSync(tjFile, tjFile + ".merge-rewrite-failed"); renamed = true; } catch {}
        row.state = "failed";
        row.error = renamed ? "ticket.json merge rewrite failed" : "UNSAFE: ticket.json still says merge ff";
        escalateRow(q, row, `start failed: ${row.error}`);
        writeStartQueue(q);
        return;
      }
      row.state = "started";
      row.started_at = now;
      row.run_dir = runDir;
      row.pid = null;
      row.attempt = null;
      writeStartQueue(q);
      return;
    }
    if (code === 3) {
      // HELD: retain the original reason for queue output and non-overlap escalations.
      row.state = "waiting";
      row.hold = errLine || String(stderr ?? "").trim();
      row.last_try_at = now;
      // Additive optional fields: `fails` (consecutive holds) and `next_try_at` (ms). Old code ignores them.
      row.fails = (Number.isInteger(row.fails) ? row.fails : 0) + 1;
      const waitS = startBackoffS(row.fails);
      row.next_try_at = now + waitS * 1000;
      row.pid = null;
      row.attempt = null;
      const overlap = overlapHold(row.hold);
      if (overlap?.flight.length) {
        row.hold_since = Object.fromEntries(overlap.flight.map(id => [id, row.hold_since?.[id] ?? now]));
      } else delete row.hold_since;
      if (waitS >= startBackoffCapS()) {
        if (overlap) checkOverlapHold(q, row, overlap, now);
        else {
          const h = row.enqueued_at != null ? Math.floor((now - row.enqueued_at) / 3600000) : 0;
          escalateRow(q, row, `queued ${h} h, still held after ${row.fails} tries: ${row.hold ?? ""}`);
        }
      }
      writeStartQueue(q);
      return;
    }
    // exit 4 / 1 / 2 / 5 / signal / timeout → failed, one escalation.
    row.state = "failed";
    row.last_try_at = now;
    row.pid = null;
    row.attempt = null;
    if (code === null && signal) {
      const wt = path.join(row.repo, ".claude", "worktrees", row.ticket);
      const wtExists = fs.existsSync(wt);
      const extra = wtExists ? ` check ${wt}` : "";
      row.error = `timeout after ${startTimeoutS()} s; ticket-start launches oc-worker --detach, so a worker may still be running; check the worktree${extra}`;
    } else {
      row.error = errLine || `exit ${code ?? signal}`;
    }
    escalateRow(q, row, `start failed: ${row.error}`);
    writeStartQueue(q);
  });
}

function codexStart(row) {
  return codexStream(readStream(row.stream)) || codexDeskTicket(row);
}

export async function sweepStartQueue(ctx) {
  try {
    // 1. Reconcile every row (under the lock).
    await withQueueLock(() => {
      const q = readStartQueue();
      const now = nowMs();
      let changed = false;
      for (const row of q.rows) {
        if (row.state === "waiting" && !codexStart(row)) { if (reconcileWaiting(q, row, now)) changed = true; }
        else if (row.state === "starting") { if (reconcileStarting(q, row, now, ctx)) changed = true; }
        else if (row.state === "started") { if (reconcileStarted(q, row, now)) changed = true; }
      }
      if (changed) writeStartQueue(q);
    });
    // Re-read after reconcile: rows may have changed.
    let q;
    try { q = readStartQueue(); } catch { q = { schema: START_QUEUE_SCHEMA, rows: [] }; }
    // 2. If any row is starting, start nothing this tick (one start in flight keeps cap honest).
    if (q.rows.some((r) => r.state === "starting")) return;
    // 3. Pick the least recently tried due row, oldest first among equals.
    //    last_try_at ascending: never-tried (null) before any number; ties broken by enqueued_at.
    const now = nowMs();
    const dueAt = (r) => (typeof r.next_try_at === "number" ? now >= r.next_try_at : (r.last_try_at === null || now - r.last_try_at >= startEveryS() * 1000));
    const due = q.rows.filter((r) => r.state === "waiting" && !codexStart(r) && dueAt(r));
    const lastTry = (r) => (r.last_try_at === null ? -1 : r.last_try_at);
    due.sort((a, b) => lastTry(a) - lastTry(b) || (a.enqueued_at ?? 0) - (b.enqueued_at ?? 0));
    const row = due[0];
    if (!row) return;
    // Check the board file again (missing → failed + escalate, stop).
    const boardFile = path.join(row.repo, ".opencode", "board", "tickets", `${row.ticket}.json`);
    let boardExists = false;
    try { boardExists = fs.existsSync(boardFile); } catch {}
    if (!boardExists) {
      await withQueueLock(() => {
        const q2 = readStartQueue();
        const r2 = q2.rows.find((r) => r.ticket === row.ticket && r.enqueued_at === row.enqueued_at && r.state === "waiting");
        if (r2) {
          r2.state = "failed";
          r2.error = "board ticket missing";
          escalateRow(q2, r2, `start failed: board ticket missing`);
          writeStartQueue(q2);
        }
      });
      return;
    }
    // DRY_RUN: log the start we would make, change nothing.
    if (DAEMON_DRY()) {
      console.log(`DRY start ${row.ticket} (${row.stream})`);
      return;
    }
    // Under the lock: set starting, attempt, last_try_at.
    const attempt = `attempt_${Date.now().toString(36)}${crypto.randomBytes(4).toString("hex")}`;
    const reserved = await withQueueLock(() => {
      const q2 = readStartQueue();
      const r2 = q2.rows.find((r) => r.ticket === row.ticket && r.enqueued_at === row.enqueued_at && r.state === "waiting");
      if (!r2 || codexStart(r2)) return false;
      r2.state = "starting";
      r2.attempt = attempt;
      r2.last_try_at = now;
      writeStartQueue(q2);
      return true;
    });
    if (!reserved) return;
    ctx.pendingStartAttempt = attempt;
    ctx.pendingStartDone = false;
    const owner = row.notify ?? "desk-daemon";
    const child = spawn(process.execPath, [TICKET_START(), row.ticket, "--stream", row.stream, "--repo", row.repo, "--role", row.role, "--owner", owner, "--json"], { stdio: ["ignore", "pipe", "pipe"] });
    await withQueueLock(() => {
      const q2 = readStartQueue();
      const r2 = q2.rows.find((r) => r.ticket === row.ticket && r.enqueued_at === row.enqueued_at && r.attempt === attempt);
      if (r2) r2.pid = child.pid;
      writeStartQueue(q2);
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      const killTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 10000);
      killTimer.unref(); // never keep the process alive after the child is gone
    }, startTimeoutS() * 1000);
    timer.unref();
    const promise = new Promise((resolve) => {
      child.on("exit", (code, signal) => {
        try { clearTimeout(timer); } catch {}
        try { handleStartResult(attempt, code, signal, stdout, stderr, row); } catch (e) {
          console.error(`daemon: start result for ${row.ticket} failed: ${e.message}`);
        }
        ctx.pendingStartDone = true;
        resolve({ code, signal, stdout, stderr });
      });
    });
    ctx.pendingStart = promise;
    return;
  } catch (e) {
    console.error(`daemon: start queue sweep failed: ${e.message}`);
  }
}

// ---------------------------------------------------------------- zombie sweep + foreign errored runs

const sweepEveryS = () => { const n = Number(process.env.ORCH_SWEEP_EVERY_S); return Number.isFinite(n) && n >= 0 ? n : 300; };

// Ids of a repo's board tickets in stage `working`.
function workingTickets(repo) {
  const dir = path.join(repo, ".opencode", "board", "tickets");
  const out = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const f of names) {
    if (!f.endsWith(".json")) continue;
    try {
      const t = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      if (t?.stage === "working") out.push(f.slice(0, -5));
    } catch {}
  }
  return out;
}

// The stream a ticket slug belongs to: a start-queue row first, then a stream of that repo whose queued event names it.
function streamForTicket(repo, slug, rows) {
  const row = rows.find((r) => r.ticket === slug && r.repo === repo);
  if (row?.stream) return row.stream;
  for (const s of listStreams(Date.now())) {
    if (s.status !== "active" || s.repo !== repo) continue;
    try {
      for (const e of readEvents(s.name)) {
        if (e.kind === "queued" && typeof e.ticket === "string" && e.ticket.split(/[\\/]/).includes(slug)) return s.name;
      }
    } catch {}
  }
  return null;
}

function hoursMs(value, fallback) {
  const n = Number(value);
  return (value && Number.isFinite(n) && n >= 0 ? n : fallback) * 3600000;
}

function trainRepo() {
  // isDeskRepo identifies this checkout, even when no queue row or active stream remains.
  // Locate the checkout without starting Git on disabled, paused or claimed ticks.
  const root = path.resolve(process.env.ORCH_DESK_REPO_ROOT || REPO_ROOT);
  let repo = root;
  while (!fs.existsSync(path.join(repo, ".git"))) {
    const parent = path.dirname(repo);
    if (parent === repo) { repo = root; break; }
    repo = parent;
  }
  const slug = path.basename(repo).replace(/[^a-zA-Z0-9_.-]/g, "-");
  const board = path.join(repo, ".opencode", "board");
  let adapter;
  try { adapter = JSON.parse(fs.readFileSync(path.join(board, "adapter.json"), "utf8")); } catch {}
  return { repo, slug, board, adapter };
}

function trainStatus({ slug, adapter }, state) {
  if (state.autoTrain[slug]) return "running " + state.autoTrain[slug].unit;
  if (state.autoTrainPaused[slug] === "failed") return "stopped after failure";
  if (state.autoTrainPaused[slug]) return "paused";
  return process.env.ORCH_AUTO_TRAIN === "0" || adapter?.auto_train !== true ? "off" : "idle";
}

function printTrainStatus() {
  const target = trainRepo();
  console.log("auto-train", target.slug, trainStatus(target, readDaemonState()));
}

function eligibleTrainTickets({ repo, board, adapter }, state, ctx) {
  const deferred = ctx.trainVerifyAfter ??= new Map();
  for (const [key, until] of deferred) if (until <= nowMs()) deferred.delete(key);
  const failed = fs.existsSync(failedPath()) ? JSON.parse(fs.readFileSync(failedPath(), "utf8")) : {};
  const wait = hoursMs(process.env.ORCH_AUTO_TRAIN_BACKOFF_H, 1);
  const candidates = [];
  for (const name of fs.readdirSync(path.join(board, "tickets")).sort()) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    const t = boardTicketFor({ repo, ticket: id });
    if (t?.stage !== "ready" || t.id !== id || !Array.isArray(t.signoffs)) continue;
    const sha = signedSha(t);
    if (!sha || failed[id] === sha) continue;
    const key = `${id}@${sha}`;
    const prev = state.autoTrainAttempts[key];
    if (prev && (prev.attempts >= 2 || nowMs() - prev.last_started_at < wait)) continue;
    if (!deferred.has(key)) candidates.push({ id, sha });
  }
  if (!candidates.length || !isDeskRepo(repo, process.env.ORCH_DESK_REPO_ROOT || REPO_ROOT)
      || !capStatus(repo, "train").ok) return [];
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", timeout: 10000 });
  if (git("branch", "--show-current").trim() !== baseBranch(adapter)
      || git("rev-parse", "--path-format=absolute", "--git-dir").trim() !== git("rev-parse", "--path-format=absolute", "--git-common-dir").trim()
      || git("status", "--porcelain", "--untracked-files=no").trim()) return [];

  // Keep normal fast batches together. After two seconds, defer further checks to
  // the next tick. Only one in-flight verify can overrun that budget (30 s timeout).
  const tickets = [];
  const deadline = performance.now() + 2000;
  // Rotate past the last check so repeated slow failures cannot starve later ids.
  const start = Math.max(0, candidates.findIndex(t => t.id > ctx.trainVerifyCursor));
  for (let i = 0; i < candidates.length; i++) {
    const { id, sha } = candidates[(start + i) % candidates.length];
    ctx.trainVerifyCursor = id;
    const v = spawnSync(process.execPath, [process.env.ORCH_BOARD_BIN || BOARD_BIN, "verify", id, "--sha", sha],
      { cwd: repo, encoding: "utf8", timeout: 30000 });
    if (v.status === 0) tickets.push({ id, sha });
    else deferred.set(`${id}@${sha}`, nowMs() + 60000);
    if (performance.now() >= deadline) break;
  }
  return tickets;
}

function trainPage(repo, text) {
  console.log(text);
  if (desktopEnabled()) return notifyDesktop(text);
  const key = crypto.createHash("sha1").update(text).digest("hex").slice(0, 12);
  seatNotice({ at: nowMs(), stream: "auto-train", key, reason: text, seat: repoKey(repo), class: "now", check: true, full: true });
}

function startTrain({ repo, slug }, tickets) {
  // Verification may have taken a while. Respect an intervening pause.
  const state = readDaemonState();
  if (state.autoTrainPaused[slug] || state.autoTrain[slug]) return;
  const started_at = nowMs();
  const unit = `frood-autotrain-${slug}-${started_at}`;
  const out = path.join(daemonDir(), "autotrain", unit);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  state.autoTrain[slug] = { unit, started_at, tickets, out, rc_path: out + ".rc" };
  writeDaemonState(state);
  const bin = process.env.ORCH_TRAIN_BATCH_BIN || path.join(REPO_ROOT, "bin", "train-batch.mjs");
  const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
  const flags = tickets.map(t => "--ticket " + quote(t.id)).join(" ");
  const cmd = `node ${quote(bin)} --repo ${quote(repo)} ${flags} --json > ${quote(out + ".json")} 2> ${quote(out + ".err")}; echo $? > ${quote(out + ".rc")}`;
  const launch = spawnSync(process.env.ORCH_SYSTEMD_RUN || "systemd-run",
    ["--user", "--collect", "--unit=" + unit, "-p", "Nice=10", "--setenv=PATH=" + process.env.PATH,
      "--setenv=HOME=" + process.env.HOME,
      ...(process.env.FROOD_REPORTS_ROOT ? ["--setenv=FROOD_REPORTS_ROOT=" + process.env.FROOD_REPORTS_ROOT] : []),
      "--", "sh", "-c", cmd],
    { encoding: "utf8", timeout: 30000 });
  // Even on timeout the unit could have started. Reconcile through systemctl next tick.
  if (launch.status !== 0) console.error(unit, launch.error?.message || launch.stderr);
}

function recordTrainLanding(repo, { id, sha }) {
  const rows = readStartQueue().rows.slice().reverse();
  const stream = streamForTicket(repo, id, rows);
  if (!stream) return console.log("auto-train shipped without stream", id, sha);
  const key = `shipped:${id}@${sha}`;
  if (appendEvent(stream, { key, kind: "shipped", ticket: id, sha, by: "auto-train" })) {
    // This is a receipt. Without an ack the next poll escalates it as an unknown event.
    appendAck(stream, key, "shipped by auto-train", { ticket: id });
    const row = rows.find(r => r.repo === repo && r.ticket === id && r.stream === stream);
    const body = `auto-train shipped ${id} ${sha}`;
    if (row?.notify) withQueueLock(() => notifyHeldSession(stream, key, body, "notice", {}, { shippedRow: row, body }));
  }
}

function finishTrain({ slug, repo }, claim) {
  const { rc_path, out, unit, started_at, tickets } = claim;
  const ctl = (...args) => spawnSync("systemctl", ["--user", ...args], { encoding: "utf8", timeout: 10000 });
  let rc = "no-rc", detail = "";
  if (!fs.existsSync(rc_path)) {
    const active = ctl("is-active", unit);
    if (active.status === 0 || active.stdout?.trim() === "active") {
      if (nowMs() - started_at >= 7200000 && !claim.stuck) {
        const state = readDaemonState();
        state.autoTrain[slug].stuck = true;
        writeDaemonState(state);
        trainPage(repo, "auto-train-stuck " + unit);
      }
      return;
    }
    const show = ctl("show", unit, "-p", "ActiveState,Result,ExecMainStatus");
    detail = unit + " " + (show.stdout || show.stderr || show.error?.message || "").trim();
  }
  // The unit might have exited between the existence check and is-active.
  if (fs.existsSync(rc_path)) {
    const raw = fs.readFileSync(rc_path, "utf8").trim();
    rc = /^\d+$/.test(raw) ? Number(raw) : "invalid-rc";
    try { detail = fs.readFileSync(out + ".err", "utf8").split(/\r?\n/)[0]; } catch {}
  }
  const landed = new Set();
  if (rc === 0 || rc === 1) {
    try {
      const summary = JSON.parse(fs.readFileSync(out + ".json", "utf8"));
      for (const id of summary.tickets.landed) landed.add(id);
    } catch (e) { console.error(unit, e.message); }
  }
  const pages = [];
  const state = readDaemonState();
  delete state.autoTrain[slug];
  if (rc === 1) {
    const ids = tickets.filter(t => !landed.has(t.id)).map(t => t.id);
    pages.push(`auto-train-red ${ids.join(",")} ${detail}`);
  } else if (rc !== 0 && rc !== 3) {
    state.autoTrainPaused[slug] = "failed";
    pages.push(rc === 6
      ? "auto-train-push-failed: do not retry; if the .err shows a public-guard BLOCK, the owner handles it at a terminal " + detail
      : `auto-train-failed ${rc} ${detail}`);
  }
  for (const { id, sha } of tickets) {
    const key = `${id}@${sha}`;
    // A refusal observes backoff without spending either counted attempt.
    const attempts = (state.autoTrainAttempts[key]?.attempts ?? 0) + (rc === 3 ? 0 : 1);
    state.autoTrainAttempts[key] = { attempts, last_started_at: started_at, last_rc: rc };
    if (rc !== 3 && !landed.has(id) && attempts === 2) pages.push(`auto-train-gave-up ${id} ${sha} ${rc}`);
  }
  writeDaemonState(state);
  for (const page of pages) trainPage(repo, page);
  for (const t of tickets) {
    if (landed.has(t.id)) {
      try { recordTrainLanding(repo, t); } catch (e) { console.error(unit, t.id, e.message); }
    }
  }
}

export function sweepAutoTrain(ctx = {}) {
  if (DAEMON_DRY()) return console.log("dry run: sweepAutoTrain");
  if (process.env.ORCH_AUTO_TRAIN === "0") {
    if (!ctx.trainDisabledLogged) console.log("auto-train disabled by ORCH_AUTO_TRAIN=0");
    ctx.trainDisabledLogged = true;
    return;
  }
  const target = trainRepo();
  const state = readDaemonState();
  const claim = state.autoTrain[target.slug];
  if (claim) return finishTrain(target, claim);
  if (trainStatus(target, state) !== "idle") return;
  const tickets = eligibleTrainTickets(target, state, ctx);
  if (tickets.length) startTrain(target, tickets);
}

export function sweepRepage() {
  if (DAEMON_DRY()) return console.log("dry run: sweepRepage");
  const interval = hoursMs(process.env.ORCH_SIGNOFF_REPAGE_H, 3);
  for (const { stream, key, reason, at } of pendingEscalations()) {
    if (!/^(owner-signoff|senior)\b/.test(reason)) continue;
    const id = wakeId(stream, key);
    const state = readDaemonState();
    const prev = state.repage[id];
    const opened = Date.parse(at);
    if (!Number.isFinite(opened) || prev?.count >= 4 || nowMs() - (prev?.last_paged_at ?? opened) < interval) continue;
    const s = readStream(stream);
    const events = eventsOf(stream);
    const run = runOfKey(key);
    const queued = events.get(`run:${run}:queued`);
    const ticket = queued?.ticket && readTicket(queued.ticket);
    const slug = ticket?.ticket || slugOfKey(key) || slugOfEvent(queued);
    const repo = ticket?.repo || s?.repo || repoFromPlan(s?.plan);
    const board = boardTicketFor({ repo, ticket: slug });
    if (!board || ["ready", "shipped", "closed"].includes(board.stage)) continue;
    if (board.signoffs?.some(x => x && !x.invalidated_by && Date.parse(x.at) > opened)) continue;
    const sha = [events.get(key)?.reviewed_sha, reason.match(/\b[a-f0-9]{40}\b/i)?.[0],
      board.rounds?.findLast(r => r?.reviewed_sha)?.reviewed_sha].find(v => /^[a-f0-9]{40}$/i.test(v));
    if (!sha) continue;
    const owner = board.assignment?.owner || stream;
    const text = `${reason.split(" ")[0]} ${slug} reviewed ${sha} — board.mjs signoff ${slug} --by human --owner ${owner}`;
    const count = (prev?.count ?? 0) + 1;
    const out = { notified: [] };
    if (!notifyHeldSession(stream, key, text, "now", out, { repage: count }) || streamOrphaned(stream).orphaned) {
      if (desktopEnabled()) notifyDesktop(text);
      else seatNotice({ at: nowMs(), stream, key, reason: text, seat: repoKey(s?.repo || repo), class: "now",
        notified: out.notified, full: true });
    }
    state.repage[id] = { count, last_paged_at: nowMs() };
    writeDaemonState(state);
  }
}

// Throttled liveness sweep: `board.mjs watch` per repo with active streams or live queue rows (two sweeps in a row
// block a dead run's ticket). A ticket that went working -> blocked pages its stream's holder (and the row's notify)
// once. The page is `worker-*`, so it rides the digest class. Never throws out of the tick.
export function sweepZombies(ctx, now = Date.now()) {
  try {
    const every = sweepEveryS() * 1000;
    if (ctx.lastZombieSweep != null && now - ctx.lastZombieSweep < every) return [];
    ctx.lastZombieSweep = now;
    if (DAEMON_DRY()) return [];
    const q = readStartQueue();
    const rows = q.rows.filter((r) => r.state === "waiting" || r.state === "starting" || r.state === "started");
    const repos = new Set(rows.map((r) => r.repo).filter((r) => isStr(r) && r));
    for (const s of listStreams(now)) if (s.status === "active" && isStr(s.repo) && s.repo) repos.add(s.repo);
    const boardBin = process.env.ORCH_BOARD_BIN || path.join(REPO_ROOT, "bin", "board.mjs");
    const blockedNow = [];
    for (const repo of repos) {
      const before = workingTickets(repo);
      if (!before.length) continue;
      spawnSync(process.execPath, [boardBin, "watch", "--repo", repo], { encoding: "utf8", timeout: 60000, cwd: repo });
      for (const slug of before) {
        let t = null;
        try { t = JSON.parse(fs.readFileSync(path.join(repo, ".opencode", "board", "tickets", `${slug}.json`), "utf8")); } catch {}
        if (t?.stage !== "blocked") continue;
        const stream = streamForTicket(repo, slug, rows);
        const note = t.blocked?.note ?? t.blocked?.reason ?? "no live worker";
        blockedNow.push({ repo, ticket: slug, stream, note });
        if (!stream) { console.log(`desk daemon: zombie ticket ${slug} blocked in ${repo}: ${note} (no stream to page)`); continue; }
        dpage(stream, `zombie-${slug}-${t.blocked?.at ?? "blocked"}`, `worker-zombie ${slug} blocked: ${note}`);
      }
    }
    return blockedNow;
  } catch (e) {
    console.error(`daemon: zombie sweep failed: ${e.message}`);
    return [];
  }
}

// A stream the OTHER harness holds is not this desk's to drive (poll skips it), so its errored worker run-done used
// to sit unhandled forever. Never act as that holder: page it once per run (worker-* = digest class).
export function sweepForeignErrors(by) {
  const paged = [];
  if (!by) return paged;
  for (const s of listStreams(Date.now())) {
    if (s.status !== "active" || !s.held_by || s.held_by === by) continue;
    try {
      for (const e of unhandled(s.name)) {
        if (e.kind !== "run-done" || isCriticAgent(e.agent) || !e.outcome || e.outcome === "done") continue;
        dpage(s.name, e.key, `worker-${e.outcome} ${e.out ?? ""} (held by ${s.held_by}; the ${by} desk does not drive it)`);
        paged.push(`${s.name}/${e.key}`);
      }
    } catch {}
  }
  return paged;
}

// ORCH_BOARD_BIN: the board.mjs the desk records critic verdicts through. Tests point it at a stub
// that records its argv.
const BOARD_BIN = process.env.ORCH_BOARD_BIN || path.join(REPO_ROOT, "bin", "board.mjs");

// Every child process the desk or a test starts carries a timeout, so a stuck repo cannot hang the desk.
const SUB_TIMEOUT_MS = 120000;

const sub = (args, timeoutMs = SUB_TIMEOUT_MS, bin = SELF_BIN) => {
  try {
    const r = spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", timeout: timeoutMs });
    return { status: r.status, out: String(r.stdout ?? ""), err: String(r.stderr ?? "") };
  } catch (e) {
    return { status: 2, out: "", err: e.message };
  }
};
// node is implied: the printed resume line starts with `node <oc-worker> ...`; tokens after it are argv.
const tokenize = (cmd) => (cmd.match(/"([^"]*)"|\S+/g) ?? []).map((t) => t.replace(/^"|"$/g, ""));
const detached = (cmd, args) => {
  const child = spawn(cmd, args, { detached: process.platform !== "win32", stdio: "ignore", windowsHide: true });
  child.unref();
  return child.pid;
};

// ---------------------------------------------------------------- step

// `<run>` is everything between the markers, so a `<ticket>/<run>` id comes back whole (greedy: the last marker wins).
const RUN_KEY_RE = /^(?:run:(.+):(?:queued|done|dead)|verdict:(.+))$/;

const eventsOf = (name) => new Map(readEvents(name).map((e) => [e.key, e]));
// readStream validates the name itself (handoff.mjs checkName); a bad name is "no such stream", not a crash.
const streamExists = (name) => {
  try {
    return Boolean(readStream(name));
  } catch {
    return false;
  }
};
const runOfKey = (key) => {
  const m = RUN_KEY_RE.exec(key);
  if (!m) return null;
  return stripVerdictSuffix(m[1] ?? m[2]);
};

// verdict:<run>@<n> -> <run>; plain ids pass through unchanged.
const stripVerdictSuffix = (run) => (typeof run === "string" ? run.replace(/@\d+$/, "") : run);

// ticket.json = dirname(out)/ticket.json, written once by /frood-orchestrator before the first dispatch.
function readTicket(file) {
  try {
    const t = JSON.parse(fs.readFileSync(file, "utf8"));
    return t && typeof t === "object" && !Array.isArray(t) ? t : null;
  } catch {
    return null;
  }
}

// Round = 1 + the resumes this ticket has already had (derived, never stored). Only acks tagged with this
// ticket's slug count, so a resume recorded for another ticket in the same stream never inflates the round (N1).
function roundOf(lines, slug) {
  return (
    1 +
    lines.filter((l) => !l.resolved && typeof l.action === "string" && l.action.startsWith("ACTION resume-worker") && slug && l.ticket === slug).length
  );
}

// Critic round floor for a run: the max of today's resume-ack round, the worker run id's N (a worker-r2 is
// never reviewed in round 1), 1 + the highest findings-r<N>[-alt].md already on disk, and 1 + the board ticket's
// counted rounds length. Pure: file reads only, no git, no spawn. A missing/unreadable board ticket contributes
// nothing and never throws.
function criticRound(lines, slug, run, runDir, ticket) {
  let n = roundOf(lines, slug);
  const m = run.match(/worker-r(\d+)$/);
  if (m) n = Math.max(n, Number(m[1]));
  // 1 + the highest findings-r<N>[-alt].md already in runDir
  try {
    for (const entry of fs.readdirSync(runDir)) {
      const mm = /^findings-r(\d+)(-alt)?\.md$/.exec(entry);
      if (mm) n = Math.max(n, Number(mm[1]) + 1);
    }
  } catch {}
  // 1 + lap of the board ticket (mirrors board.mjs's per-lap cap: board.mjs ~:994-996), never the raw
  // rounds.length (that counts uncounted rounds and ignores reopen laps). boardRounds never throws.
  const board = ticket && typeof ticket.repo === "string" ? boardRounds(ticket, slug) : null;
  if (board) n = Math.max(n, board.lap + 1);
  return Math.max(1, n);
}

// boardRounds: reads the board ticket the way criticRound does (never throws; absent/unreadable -> null).
// Mirrors board.mjs: `counted` is the cumulative number of rounds with counted: true across all laps
// (board.mjs ~:436-438, the desk's own senior rule `counted > 2`); `lap` is the counted rounds in this
// lap after the last reopen (board.mjs ~:994-996). `cap` is the shared round-cap.mjs roundCap() for this
// ticket (max_rounds or ROUND_CAP, plus this lap's extensions); board and desk cannot disagree again.
// `has(sha)` names a counted round already recorded for a verdict's reviewed_sha. File names stay slots —
// counted/lap/cap come only from the board ticket.
function boardRounds(ticket, slug) {
  if (!ticket || typeof ticket.repo !== "string" || !ticket.repo || !slug) return null;
  const boardFile = path.join(ticket.repo, ".opencode", "board", "tickets", `${slug}.json`);
  let b;
  try {
    b = JSON.parse(fs.readFileSync(boardFile, "utf8"));
  } catch {
    return null;
  }
  if (!b || !Array.isArray(b.rounds)) return null;
  const counted = b.rounds.filter((r) => r.counted).length;
  const floor = Array.isArray(b.reopens) && b.reopens.length ? Number(b.reopens[b.reopens.length - 1].after_round) || 0 : 0;
  const lap = b.rounds.filter((r) => r.counted && Number(r.n) > floor).length;
  return { counted, lap, cap: roundCap(b), has: (sha) => b.rounds.some((r) => r.counted && r.reviewed_sha === sha) };
}

// The board ticket for a desk run (slug + repo from its ticket.json), or null when it cannot be read.
// Never throws: a missing board, a missing repo, or an unreadable file all read as "no board ticket".
function boardTicketFor(ticket) {
  try {
    const slug = ticket && typeof ticket.ticket === "string" && ticket.ticket ? ticket.ticket : null;
    const repo = ticket && typeof ticket.repo === "string" && ticket.repo ? ticket.repo : null;
    if (!slug || !repo) return null;
    const b = JSON.parse(fs.readFileSync(path.join(repo, ".opencode", "board", "tickets", `${slug}.json`), "utf8"));
    return b && typeof b === "object" && !Array.isArray(b) ? b : null;
  } catch {
    return null;
  }
}

// Codex has no desk executor. A fenced review retains the original critic source.
export function codexTicket(ticket) {
  return ticket?.assignment?.harness === "codex" || (Array.isArray(ticket?.rounds) &&
    ticket.rounds.some((r) => r?.critic?.source === "codex" || r?.critic?.fenced_source === "codex"));
}

// The event stream may be an alias. The ticket stream can already be leased
// before board claim, and a slug alone is not unique across repositories.
export function codexLease(repo, name) {
  if (!name || typeof repo !== "string" || !repo) return null;
  const stream = readStream(name);
  if (stream?.held_by !== "codex") return null;
  try {
    return streamInScope(stream, fs.realpathSync(repo)) ? stream : null;
  } catch {
    return null;
  }
}

function codexDeskTicket(ticket, board = boardTicketFor(ticket)) {
  return codexTicket(board) || Boolean(codexLease(ticket?.repo, ticket?.ticket));
}

function codexStream(s) {
  return s?.held_by === "codex" || (s?.repo && codexTicket(boardTicketFor({ repo: s.repo, ticket: s.name })));
}

function codexRun(events, run) {
  const queued = events.get(`run:${run}:queued`);
  if (queued?.ticket) return codexTicketFile(queued.ticket);
  // Legacy events may only carry the output next to ticket.json.
  const out = queued?.out || events.get(`run:${run}:done`)?.out || events.get(`run:${run}:dead`)?.out;
  return typeof out === "string" && out && codexTicketFile(path.join(path.dirname(out), "ticket.json"));
}

function codexTicketFile(file) {
  return typeof file === "string" && codexDeskTicket(readTicket(file));
}

// One senior pass per ticket (owner rule 2026-12-11), the desk's mirror of board.mjs `ready`: the ticket's senior
// pass carries to a later sha when `ready` already recorded it there (`senior.carried.sha`), or when the newest
// live signoff at that sha is a paid critic signed after the pass and every guarded path in the diff was a
// `guarded path:` reason of the pass. Then a fix round never escalates for a second senior.
export function seniorPassCarries(boardTicket, sha, paths, patterns) {
  try {
    if (!boardTicket || !sha) return false;
    if (boardTicket.senior && boardTicket.senior.carried && boardTicket.senior.carried.sha === sha) return true;
    const passes = Array.isArray(boardTicket.senior_passes) ? boardTicket.senior_passes : [];
    const pass = passes[passes.length - 1];
    if (!pass || !Array.isArray(pass.reasons)) return false;
    const live = (Array.isArray(boardTicket.signoffs) ? boardTicket.signoffs : []).filter((s) => s && s.invalidated_by == null);
    const sig = live[live.length - 1];
    if (!sig || sig.by !== "critic" || sig.free || sig.reviewed_sha !== sha || !(String(sig.at) > String(pass.at))) return false;
    const covered = new Set(pass.reasons);
    return paths.filter((p) => matchAny(p, patterns)).every((p) => covered.has(`guarded path: ${p}`));
  } catch {
    return false;
  }
}

// The guarded-diff check for an APPROVED verdict: does the reviewed sha touch the adapter's guarded_paths
// or egm_paths without a live senior/human signoff at that sha? Pure file reads plus one git diff (callers:
// cmdVerdict and doMerge — never decideStep, which stays pure). Never throws. Fail closed: an empty or absent
// ticket.repo, an unreadable adapter, no base_sha, or a git failure reads as `guardedCheck: "unavailable"`,
// and decideStep escalates senior on anything but "ok".
export function guardedDiff(ticket, boardTicket, sha) {
  const fail = (guardedSigned = false) => ({ guarded: null, guardedCheck: "unavailable", guardedSigned });
  try {
    const repo = ticket && typeof ticket.repo === "string" && ticket.repo ? ticket.repo : null;
    const baseSha = boardTicket && typeof boardTicket.base_sha === "string" && boardTicket.base_sha ? boardTicket.base_sha : null;
    if (!repo || !baseSha || !sha) return fail();
    let adapter;
    try {
      adapter = JSON.parse(fs.readFileSync(path.join(repo, ".opencode", "board", "adapter.json"), "utf8"));
    } catch {
      return fail();
    }
    if (!adapter || typeof adapter !== "object" || Array.isArray(adapter)) return fail();
    const patterns = [
      ...(Array.isArray(adapter.guarded_paths) ? adapter.guarded_paths : []),
      ...(Array.isArray(adapter.egm_paths) ? adapter.egm_paths : []),
    ];
    const signed = Array.isArray(boardTicket.signoffs) && boardTicket.signoffs.some(
      (s) => s && (s.by === "senior" || s.by === "human") && s.invalidated_by == null && s.reviewed_sha === sha,
    );
    let from;
    try {
      from = diffFrom(ticket.worktree, baseSha, sha, typeof adapter.base === "string" && adapter.base ? adapter.base : undefined);
    } catch {
      return fail(signed);
    }
    let paths;
    try {
      // --no-renames -z like the scope fence (scope-check.mjs checkScope): with rename detection on, a commit
      // that renames a guarded file out of its guarded path would list only the destination and read clean.
      // Both the old and the new path count, so the guard sees the guarded path the diff left.
      paths = git(ticket.worktree, ["diff", "--no-renames", "--name-only", "-z", `${from}..${sha}`])
        .split("\0")
        .filter(Boolean);
    } catch {
      return fail(signed);
    }
    const guarded = paths.find((p) => matchAny(p, patterns)) ?? null;
    return { guarded, guardedCheck: "ok", guardedSigned: signed || seniorPassCarries(boardTicket, sha, paths, patterns) };
  } catch {
    return fail();
  }
}

// Record this critic verdict as a board round (cmdVerdict and verdictFlow call this before deciding the next
// action, so the senior rule sees the new count). Returns null on success or when there is no board ticket to
// record to, else the refusal reason for an `ESCALATE board-round <reason>` decision. Never throws. Never
// retries a refused round: a refusal is returned, and the caller stores it on the verdict event so step
// escalates instead of acting. Under DAEMON_DRY, logs `board-round <slug> <sha>` and runs nothing.
export function recordBoardRound({ ticket, slug, boardTicket, workerReceipt, findings, criticReceipt, reviewedSha, owner }) {
  try {
    if (!boardTicket) return null; // no board ticket names this run: nothing to record
    if (boardRounds(ticket, slug)?.has(reviewedSha)) return null; // already a counted round: a second sight records nothing
    if (!owner) return "no-owner";
    if (!workerReceipt || !fs.existsSync(workerReceipt)) return `worker-receipt-missing ${workerReceipt ?? "(unknown)"}`;
    if (!criticReceipt || !fs.existsSync(criticReceipt)) return `critic-receipt-missing ${criticReceipt ?? "(unknown)"}`;
    if (DAEMON_DRY()) {
      console.error(`board-round ${slug} ${reviewedSha}`);
      return null;
    }
    const r = sub(
      ["round", slug, "--owner", owner, "--worker-receipt", workerReceipt, "--findings", findings,
        "--reviewed-sha", reviewedSha, "--critic-receipt", criticReceipt, "--repo", ticket.repo],
      SUB_TIMEOUT_MS,
      BOARD_BIN,
    );
    if (r.status !== 0) {
      return String(r.err || r.out || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] ?? `exit ${r.status}`;
    }
    // A round at the cap blocks the ticket but still exits 0 (board.mjs DROP): read the stage back.
    const after = boardTicketFor(ticket);
    if (after && after.stage === "blocked") {
      const reason = after.blocked && typeof after.blocked.reason === "string" ? after.blocked.reason : "blocked";
      const note = after.blocked && typeof after.blocked.note === "string" ? after.blocked.note : "";
      return `${reason}: ${note}`.trim();
    }
    return null;
  } catch (e) {
    return String(e?.message ?? e ?? "board-round failed");
  }
}

// Resolve the linked worker run for a critic verdict and record the board round for it. A session verdict
// keys on the worker run; a daemon verdict keys on the critic run, whose ACTION critic ack names the worker
// run it reviewed (criticReviewedRun). Returns null when the round was recorded — or when there is nothing to
// record (the critic ran outside the step flow so no worker receipt names it; the worker outcome is not done,
// so no counted round) — and a refusal reason otherwise. Never throws.
function recordVerdictRound({ stream, events, ticket, slug, boardTicket, run, findings, reviewedSha }) {
  try {
    let lines = [];
    try {
      lines = readAckLines(stream);
    } catch {
      lines = [];
    }
    let wrun = run;
    const rdone = events.get(`run:${run}:done`);
    if (!rdone || !isWorkerAgent(rdone.agent)) {
      const linked = criticReviewedRun(lines, events, slug, path.resolve(findings));
      if (!linked) return null; // unlinked critic: step already handles review-unlinked for CHANGES_REQUESTED
      wrun = linked;
    }
    const wdone = events.get(`run:${wrun}:done`);
    const wout = wdone && typeof wdone.out === "string" && wdone.out ? wdone.out : null;
    if (!wout) return `worker-receipt-missing run:${wrun}:done`;
    const workerReceipt = `${wout}.receipt.json`;
    let wrec = null;
    try {
      wrec = JSON.parse(fs.readFileSync(workerReceipt, "utf8"));
    } catch {
      return `worker-receipt-missing ${workerReceipt}`;
    }
    if (workerOutcome(wrec) !== "done") return null; // a non-done worker outcome records no counted round
    const owner = boardTicket.assignment && typeof boardTicket.assignment.owner === "string" ? boardTicket.assignment.owner : null;
    return recordBoardRound({
      ticket,
      slug,
      boardTicket,
      workerReceipt,
      findings: path.resolve(findings),
      criticReceipt: `${findings}.receipt.json`,
      reviewedSha,
      owner,
    });
  } catch (e) {
    return String(e?.message ?? e ?? "board-round failed");
  }
}

// A run a live session drives itself: the desk daemon must not run its own critic/worker resume loop on
// it (the double-loop of 2026-11-27: a second critic in parallel with the orchestrator's native one, a
// resume onto a signed-off branch, a scope refit that deleted tests). Never throws: unreadable state
// reads as not driven. Codex leases, assignments and reviews are always session-driven,
// including when a stream has no ticket.json yet. Other runs are session-driven when:
// (1) its ticket.json carries `"driver": "session"` — the orchestrator writes it once, before the first
// dispatch, when the session will run the critic and the merge for that run itself; (2) its board ticket
// has a recorded round whose critic ran natively — `critic.source === "native"` (what board.mjs stores at
// ~:1067-1081 for `board round --native-critic`) or `critic.fenced_source === "native"` (the scope fence at
// board.mjs ~:1154-1165 keeps the original source there when it replaces a native critic with `source:
// "scope"`); a literal `native_critic`/`native-critic` round field is accepted too — so a session running
// its own critic stays session-driven even when that native round was scope-fenced.
// A live `held_session` or a live `assignment.session` does NOT make a run session-driven: every
// orchestrator claims its stream and hands its `--stream` runs to the desk by design, so keying on the
// claim would stop the desk driving every normal run.
export function sessionDriven(stream, ticketPath) {
  try {
    if (codexStream(readStream(stream))) return { driven: true, why: "Codex stream" };
    if (typeof ticketPath !== "string" || !ticketPath) return { driven: false, why: "" };
    let t = null;
    try {
      t = JSON.parse(fs.readFileSync(ticketPath, "utf8"));
    } catch {
      return { driven: false, why: "" };
    }
    if (!t || typeof t !== "object" || Array.isArray(t)) return { driven: false, why: "" };
    if (t.driver === "session") return { driven: true, why: `ticket.json driver=session (${ticketPath})` };
    const b = boardTicketFor(t);
    if (codexDeskTicket(t, b)) return { driven: true, why: "Codex lease, assignment or review" };
    if (b && Array.isArray(b.rounds)) {
      const native = b.rounds.find((r) => {
        if (!r || typeof r !== "object") return false;
        const c = r.critic;
        if (c && typeof c === "object" && (c.source === "native" || c.fenced_source === "native")) return true;
        return r.native_critic != null || r["native-critic"] != null;
      });
      if (native) return { driven: true, why: `board round ${native.n ?? "?"} ran a native critic` };
    }
  } catch {
    // fall through to not driven
  }
  return { driven: false, why: "" };
}

// A fix can move HEAD before the next board round invalidates the previous signoff.
// Keep settled work protected unless we can confirm HEAD moved.
function boardFinalOf(ticket) {
  try {
    const b = boardTicketFor(ticket);
    if (!b) return { final: false, why: "" };
    const slug = typeof ticket?.ticket === "string" ? ticket.ticket : "?";
    if (b.stage === "ready" || b.stage === "shipped" || b.stage === "closed") {
      return { final: true, why: `board ${slug} is ${b.stage}` };
    }
    const live = Array.isArray(b.signoffs) ? b.signoffs.filter((s) => s && typeof s === "object" && s.invalidated_by == null) : [];
    if (live.length) {
      let head;
      try {
        if (ticket.worktree) head = git(ticket.worktree, ["rev-parse", "HEAD"]).trim();
      } catch {
        // An unreadable worktree cannot establish that the signoff is stale.
      }
      if (!head) return { final: true, why: `board ${slug} has a signoff (HEAD unreadable)` };
      if (live.some((s) => s.reviewed_sha === head)) return { final: true, why: `board ${slug} has a signoff at ${head}` };
      return { final: false, why: `board ${slug} signoff at ${live.at(-1).reviewed_sha}, HEAD at ${head}` };
    }
  } catch {
    // fall through to not final
  }
  return { final: false, why: "" };
}

const boardFinalLogged = new Set();
function logBoardDecision(stream, key, decision) {
  if (!decision.why) return;
  if (!decision.final) {
    console.log(`daemon: stale-signoff ${stream} ${key}: ${decision.why}`);
    return;
  }
  const id = wakeId(stream, key);
  if (boardFinalLogged.has(id)) return;
  boardFinalLogged.add(id);
  console.log(`daemon: board-final ${stream} ${key}: ${decision.why}`);
}

// Findings-hashed: the board already recorded this exact findings file — a round whose critic's
// `findings_sha256` matches the file's current sha256, or a round carrying the findings path itself
// (board.mjs cmdRound records `findings` = path.resolve(--findings) on every done round from this change on;
// rounds written before it carry no path, so for them only the hash clause protects).
// Rewriting or re-reviewing it would overwrite the hashed record the board keeps
// (2026-11-27: the desk overwrote findings-r<N>.md after `board round` hashed it). Never throws.
function findingsRecorded(ticket, findingsPath) {
  try {
    if (!ticket || typeof findingsPath !== "string" || !findingsPath) return { hashed: false, why: "" };
    const b = boardTicketFor(ticket);
    if (!b || !Array.isArray(b.rounds)) return { hashed: false, why: "" };
    let sha = null;
    try {
      sha = crypto.createHash("sha256").update(fs.readFileSync(findingsPath)).digest("hex");
    } catch {
      sha = null;
    }
    const abs = path.resolve(findingsPath);
    for (const r of b.rounds) {
      if (!r || typeof r !== "object") continue;
      const c = r.critic && typeof r.critic === "object" ? r.critic : null;
      if (sha && c && c.findings_sha256 === sha) {
        return { hashed: true, why: `round ${r.n ?? "?"} recorded sha256 of ${findingsPath}` };
      }
      for (const f of [r.findings, c?.findings]) {
        if (typeof f === "string" && f) {
          let fab = null;
          try {
            fab = path.resolve(f);
          } catch {
            fab = null;
          }
          if (fab && fab === abs) return { hashed: true, why: `round ${r.n ?? "?"} recorded ${findingsPath}` };
        }
      }
    }
  } catch {
    // fall through to not hashed
  }
  return { hashed: false, why: "" };
}

// The ticket.json a resume command's `--out` belongs to: dirname(out)/ticket.json, the same derivation
// oc-worker.mjs uses. Null when the command names no out (the resume-unparseable path stays as today).
function resumeTicketPath(cmd) {
  const m = /--out ([\s\S]+) --session /.exec(typeof cmd === "string" ? cmd : "");
  if (!m) return null;
  return path.join(path.dirname(m[1]), "ticket.json");
}

// The scope fence inputs for a run: the board ticket's `base_sha` + `scope` — the authoritative pair, since the
// board is what gates `round` and `ready` — falling back to the desk ticket's own `base`/`scope` fields. Null when
// neither names a base and a scope (a repo without a board, or a ticket older than the fence): no fence, as today.
function scopeInputs(ticket, slug) {
  if (!ticket) return null;
  let b = null;
  if (typeof ticket.repo === "string" && ticket.repo && slug) {
    try {
      b = JSON.parse(fs.readFileSync(path.join(ticket.repo, ".opencode", "board", "tickets", `${slug}.json`), "utf8"));
    } catch {}
  }
  const base =
    (b && typeof b.base_sha === "string" && b.base_sha) ||
    (typeof ticket.base_sha === "string" && ticket.base_sha) ||
    (typeof ticket.base === "string" && ticket.base) ||
    null;
  const scope = b && Array.isArray(b.scope) && b.scope.length ? b.scope : Array.isArray(ticket.scope) ? ticket.scope : [];
  if (!base || !scope.length) return null;
  // The adapter's base ref (e.g. origin/main) lets checkScope diff a rebased branch from its new merge-base.
  let baseRef = null;
  if (typeof ticket.repo === "string" && ticket.repo) {
    try {
      const a = JSON.parse(fs.readFileSync(path.join(ticket.repo, ".opencode", "board", "adapter.json"), "utf8"));
      if (typeof a.base === "string" && a.base) baseRef = a.base;
    } catch {}
  }
  return { base, scope, baseRef };
}

// The newest verdict for a run: verdict:<run>, verdict:<run>@2, verdict:<run>@3 … (highest @n wins;
// verdict:<run> counts as n=1). readEvents dedupes first-wins per key, so a later @<n> append is a
// distinct key that outranks the base. Returns the event object, or null when none exists.
export function latestVerdict(events, run) {
  let latest = null;
  let latestN = 0;
  const base = events.get(`verdict:${run}`);
  if (base) latestN = 1;
  for (const [key, e] of events) {
    const m = /^verdict:(.+)@(\d+)$/.exec(key);
    if (m && m[1] === run) {
      const n = Number(m[2]);
      if (n > latestN) {
        latestN = n;
        latest = e;
      }
    }
  }
  return latest ?? base;
}

// The ticket a run was dispatched under: the `ticket` string of dirname(out)/ticket.json, else the directory's
// basename — the same derivation oc-worker.mjs uses for its run id. Pure file read: step runs no git.
const ticketIdOf = (out) => {
  const dir = path.dirname(path.resolve(out));
  try {
    const t = JSON.parse(fs.readFileSync(path.join(dir, "ticket.json"), "utf8"));
    if (t && typeof t === "object" && typeof t.ticket === "string" && t.ticket) return t.ticket;
  } catch {
    // no usable ticket.json: the directory basename still names the ticket
  }
  return path.basename(dir);
};
const runIdOf = (out) => `${ticketIdOf(out)}/${path.basename(out, path.extname(out))}`;

// The id of the run a resume will start: keep the `<ticket>/` prefix of the current id and raise the round.
// A legacy un-prefixed id (`worker-r1`) has no prefix, so its resume keeps the legacy shape.
function nextRunId(run, round) {
  const cut = run.lastIndexOf("/");
  const prefix = cut === -1 ? "" : run.slice(0, cut + 1);
  return `${prefix}worker-r${round + 1}`;
}

// M2: replay only what has not happened yet. The effect is read from the files, never from the action's wording alone.
function effectPresent(key, action, events, lines) {
  if (action.startsWith("ACTION critic")) {
    const run = runOfKey(key);
    if (run && latestVerdict(events, run)) return true;
    // Daemon verdicts key on the critic run, not the worker run: match by the findings path instead.
    const m = /^ACTION critic \S+ \S+ (\S+) \d+$/.exec(action);
    if (m) {
      for (const [, e] of events) {
        if (e.kind === "verdict" && typeof e.findings === "string" && baseFindings(e.findings) === m[1]) return true;
      }
    }
    return false;
  }
  if (action.startsWith("ACTION resume-worker")) {
    // The out path is everything between ` --out ` and the LAST ` --session ` (greedy): a path that itself contains
    // ` --` still resolves, and no flag after --session can cut it short.
    const m = /--out ([\s\S]+) --session /.exec(action);
    if (!m) return false;
    const out = m[1];
    const legacy = path.basename(out, path.extname(out)); // an ack written before run ids gained the ticket prefix
    return events.has(`run:${runIdOf(out)}:queued`) || events.has(`run:${legacy}:queued`);
  }
  if (action.startsWith("ESCALATE")) return lines.some((l) => l.key === key && l.resolved);
  return false;
}

// The next out of a resume must be fresh: worker-r<N+1>.md, its receipt, or a queued event for it (B4).
// The out path is what the desk must see (a taken out needs a fresh name), whichever of the three exists. The queued
// event is looked up under the prefixed id the resume will actually produce.
function nextOutTaken(runDir, round, events, run) {
  const out = path.join(runDir, `worker-r${round + 1}.md`);
  return fs.existsSync(out) || fs.existsSync(out + ".receipt.json") || events.has(`run:${nextRunId(run, round)}:queued`) ? out : null;
}

// A findings slot whose critic already delivered a verdict is judged, even when criticRound cannot see it on disk
// (its findings file was deleted). Matches the critic run's verdict key or any verdict naming the findings path.
function slotJudged(runDir, r, events) {
  const f = path.join(runDir, `findings-r${r}.md`);
  if (latestVerdict(events, runIdOf(f))) return true;
  for (const [, e] of events) if (e.kind === "verdict" && baseFindings(e.findings) === f) return true;
  return false;
}

// The worker run a critic reviewed: the ACTION critic ack whose findings path matches carries the
// worker run-done key. Null when the critic was launched outside the step flow (a direct oc-worker
// run records no ACTION) — then nobody wrote down what it reviewed.
// A critic retry writes `findings-r<N>-alt.md` for the `ACTION critic … findings-r<N>.md` it stands in for.
const baseFindings = (f) => (typeof f === "string" ? f.replace(/-alt\.md$/, ".md") : f);

// A worker run: worker, worker-<pool> or cc-worker (headless Claude Code). Critics are never workers.
// Same test as oc-worker's own worker-role check.
const isWorkerAgent = (a) => /^((?:cc|codex)-)?worker/.test(a ?? "");
// A critic run: critic, critic-<pool> or cc-critic (headless Claude Code). Its run-done is verdicted, never stepped.
const isCriticAgent = (a) => /^((?:cc|codex)-)?critic/.test(a ?? "");
// Subscription agents are paid regardless of receipt model.
const isSubscriptionAgent = (a) => /^(cc|codex)-/.test(a ?? "");
// The model a cc receipt names, if any ("" and "(agent default)" name none).
const subscriptionReceiptModel = (raw) => (raw && raw !== "(agent default)" ? raw : null);

function criticReviewedRun(lines, events, slug, findings) {
  for (const l of lines) {
    if (l.ticket !== slug) continue;
    const m = /^ACTION critic \S+ \S+ (\S+) \d+$/.exec(l.action ?? "");
    if (!m || m[1] !== baseFindings(findings)) continue;
    const run = runOfKey(l.key);
    if (run && isWorkerAgent(events.get(`run:${run}:done`)?.agent)) return run;
  }
  return null;
}

function resumeAction(ticket, selector, prompt, next, session, stream) {
  const board = boardTicketFor(ticket);
  const owner = board?.assignment?.owner;
  let attach = "";
  if (board?.stage === "working" && owner) {
    // The interactive shell and daemon tokenizer interpret quoting differently.
    // Only emit literal, single-token identifiers that cannot introduce options.
    const literal = (s) => typeof s === "string" && /^[a-zA-Z0-9_@./:+][a-zA-Z0-9_@./:+-]*$/.test(s);
    if (!literal(ticket.ticket)) return "ESCALATE resume-unsupported-ticket";
    if (!literal(owner)) return `ESCALATE resume-unsupported-owner ${ticket.ticket}`;
    attach = ` --ticket ${ticket.ticket} --owner ${owner}`;
  }
  return `ACTION resume-worker node ${OC_WORKER} ${selector} --dir ${ticket.worktree} --prompt ${prompt} --report ${ticket.report}${attach} --out ${next} --session ${session} --stream ${stream}`;
}

// One decision line for one event. Pure: reads the stream files and ticket.json only; the caller acks it.
export function decideStep(stream, key, events, lines) {
  const run = runOfKey(key);
  if (!run) return { action: `ESCALATE unknown-event ${key}`, ticket: "" };
  const ev = events.get(key);
  const queued = events.get(`run:${run}:queued`) ?? null;
  const done = events.get(`run:${run}:done`) ?? null;
  const ticketPath = queued?.ticket ?? null;
  const ticket = ticketPath ? readTicket(ticketPath) : null;
  const slug = typeof ticket?.ticket === "string" ? ticket.ticket : "";
  if (!ticket?.mandate) return { action: `ESCALATE no-ticket ${ticketPath ?? key}`, ticket: slug };

  const runDir = path.dirname(ticket.mandate);
  const out = ev.out ?? done?.out ?? queued?.out ?? "";
  const round = criticRound(lines, slug, run, runDir, ticket);
  const board = ticket && typeof ticket.repo === "string" ? boardRounds(ticket, slug) : null;
  // Board wins: when a board ticket is readable its cap (max_rounds + this lap's extensions) is the
  // authority; the desk's ticket.json max_rounds is ignored (board.mjs and desk.mjs share round-cap.mjs).
  const max = board ? board.cap : (Number.isInteger(ticket.max_rounds) ? ticket.max_rounds : ROUND_CAP);
  const findings = ev.findings ?? path.join(runDir, `findings-r${round}.md`);

  if (ev.kind === "run-done") {
    const agent = ev.agent ?? "";
    if (!isWorkerAgent(agent)) return { action: `ESCALATE agent-${agent} ${out}`, ticket: slug };
    if (ev.outcome === "done") {
      // criticRound floors the round; a slot already judged by a recorded verdict advances it. rounds-exhausted
      // is a board cap on counted rounds in this lap: page it only when lap >= max (board ticket readable).
      // Otherwise pick the next free findings slot even when its number is above max. File names stay slots;
      // the board's counted rounds decide exhaustion. Without a board ticket, today's slot-number rule stands.
      let r = round;
      if (board) {
        if (board.lap >= max) {
          return { action: `ESCALATE rounds-exhausted ${path.join(runDir, `findings-r${r - 1}.md`)}`, ticket: slug };
        }
        while (slotJudged(runDir, r, events)) r++;
      } else {
        while (r <= max && slotJudged(runDir, r, events)) r++;
        if (r > max) {
          return { action: `ESCALATE rounds-exhausted ${path.join(runDir, `findings-r${r - 1}.md`)}`, ticket: slug };
        }
      }
      return { action: `ACTION critic ${ticketPath} ${out} ${path.join(runDir, `findings-r${r}.md`)} ${r}`, ticket: slug };
    }
    if (ev.outcome === "blocked_question") return { action: `ESCALATE question ${out}`, ticket: slug };
    // A run that wrote outside its worktree (oc-worker's fence: exit "escaped-worktree") is never auto-resumed:
    // resuming hands the same session the same Mandate and the same absolute paths. Page the owner instead; the
    // receipt lists the escaped paths and <out>.escaped.patch holds their diff.
    if (ev.exit === "escaped-worktree") return { action: `ESCALATE worktree-escape ${out}`, ticket: slug };
    // Worker errored: try auto-resume on the next round before paging the owner.
    // A run that timed out or dropped (worker-nvidia or worker-free) resumes on the
    // same worker role with `--role worker --session` — oc-worker resumes retryable
    // Nvidia failures unlimited times on the same session instead of falling through
    // to another pool. Retryable Nvidia failures never escalate on a second timeout:
    // they keep resuming until a free slot runs out or the run finishes. Codex threads resume
    // on their exact agent after a timeout or drop. Other paid workers
    // and runs without a session are escalated with their original outcome.
    //
    // Timeout resume: resumes on the same session with the default --timeout-min
    // (each attempt gets its own window; no --timeout-min 60 total recovery budget).
    // Non-timeout worker errors keep today's behaviour.
    const m = run.match(/worker-r(\d+)$/);
    const workerRound = m ? Number(m[1]) : round;
    const wagent = ev.agent;
    const wsession = done?.session ?? null;
    // oc-worker queues before attach. A refusal (exit 7) leaves a sessionless error
    // like other launch exceptions, so match the resumed out against the desk's ack.
    if (!wsession && ev.exit === "error" && lines.some((l) =>
      l.ticket === slug && l.action?.startsWith("ACTION resume-worker ") &&
      l.action.includes(` --out ${out} --session `))) {
      return { action: `ESCALATE resume-spawn-failed ${out}`, ticket: slug };
    }
    // An Nvidia worker hop (worker-nvidia, worker-qwen4-free — anything pinned to an `nvidia/*` model,
    // read from the installed agent so a new Nvidia sibling needs no edit here) and worker-free resume.
    const codex = /^codex-worker(?:-strong)?$/.test(wagent);
    const wmodel = isSubscriptionAgent(wagent) ? "" : agentModel(wagent) || "";
    let canResume = false;
    if ((codex || wagent === "worker-nvidia" || wagent === "worker-free" || wmodel.startsWith("nvidia/")) && wsession) canResume = true;
    const isTimeout = ev.exit === "timeout" || ev.exit === "stalled" || ev.outcome === "timeout";
    if (canResume && (isTimeout || (codex && (ev.outcome === "dropped" || ev.exit === "dropped")))) {
      // Resume on the next free slot, same session, same agent role. No second-timeout
      // escalation: a retryable Nvidia timeout keeps resuming until slots are exhausted.
      let nr = workerRound;
      while (nr < max && nextOutTaken(runDir, nr, events, run)) nr++;
      if (nr < max && !nextOutTaken(runDir, nr, events, run)) {
        // nextOutTaken(nr) checks worker-r<nr+1>.md, so the fresh slot is r<nr+1> (never the timed-out run's own out).
        // The prompt is the Mandate: it always exists, and step stays pure (an interactive desk runs this verbatim).
        const next = path.join(runDir, `worker-r${nr + 1}.md`);
        const selector = codex ? `--agent ${wagent}` : "--role worker";
        return { action: resumeAction(ticket, selector, ticket.mandate, next, wsession, stream), ticket: slug };
      }
    }
    return { action: `ESCALATE worker-${ev.outcome ?? "unknown"} ${out}`, ticket: slug };
  }
  if (ev.kind === "run-dead") return { action: `ESCALATE run-dead ${out}`, ticket: slug };
  if (ev.kind === "verdict") {
    // A refused board round stops the desk: it takes no further action on the event (no resume, no merge).
    if (typeof ev.boardRound === "string" && ev.boardRound) return { action: `ESCALATE board-round ${ev.boardRound}`, ticket: slug };
    const session = done?.session ?? null;
    // The round that was actually reviewed: floor the resume-ack round at the findings file's own N so a
    // verdict recorded outside the step flow (findings-r2.md for worker-r2) still counts its round.
    const findingsRound = /^findings-r(\d+)(-alt)?\.md$/.exec(path.basename(String(ev.findings ?? "")));
    const verdictRound = Math.max(roundOf(lines, slug), findingsRound ? Number(findingsRound[1]) : 0);
    if (ev.effective === "CHANGES_REQUESTED") {
      // Scope-loop: two consecutive fence verdicts on one ticket naming the same path set never resume —
      // the desk escalates instead of spinning. Fence verdicts are uncounted, so ROUND_CAP never bounds them.
      // A critic verdict (no fenced_paths) between two fence verdicts breaks the run; different path sets never
      // match; a first fence rejection always resumes as today. Older fence verdicts without fenced_paths
      // (so-desk-1b's) are never treated as a loop.
      if (Array.isArray(ev.fenced_paths) && ev.fenced_paths.length > 0) {
        let prev = null;
        for (const [k, e] of events) {
          if (k === key) break; // only events before this one, in the stream's event order
          if (e.kind === "verdict" && typeof e.findings === "string" && path.dirname(e.findings) === runDir) prev = e;
        }
        if (prev && Array.isArray(prev.fenced_paths) && prev.fenced_paths.length > 0 &&
            prev.fenced_paths.length === ev.fenced_paths.length &&
            prev.fenced_paths.every((p, i) => p === ev.fenced_paths[i])) {
          return { action: `ESCALATE scope-loop ${ev.fenced_paths.join(",")} ${findings}`, ticket: slug };
        }
      }
      // The resume always targets the reviewed WORKER run, never the critic: a verdict may key on
      // either (daemon verdicts key on the critic run, sessions and step tests on the worker run).
      let wrun = run;
      let wdone = done;
      if ((wdone?.agent ?? "") && !isWorkerAgent(wdone.agent)) {
        wrun = null;
        const linked = criticReviewedRun(lines, events, slug, findings);
        if (linked) {
          wrun = linked;
          wdone = events.get(`run:${linked}:done`) ?? null;
        }
      }
      const wsession = wdone?.session ?? null;
      if (wrun && wsession && isWorkerAgent(wdone?.agent)) {
        // The next out must be fresh (B4) — but a taken slot is the desk's problem, not the
        // owner's: direct dispatches consume worker-r<N> names outside the resume flow, so
        // advance to the next free slot instead of paging. Only truly out of rounds pages.
        // Revision rounds stay on the same agent and the same session (--session); oc-worker --role
        // expands the chain from CHAINS (retryable Nvidia failure never falls back here). No
        // hand-typed --fallback. Same session keeps the worker's context.
        // (Free agents code round 1; a drop is resumed via --role worker above.)
        let agent = wdone.agent;
        let r = verdictRound;
        const board = ticket && typeof ticket.repo === "string" ? boardRounds(ticket, slug) : null;
        if (board) {
          if (board.lap >= max) return { action: `ESCALATE rounds-exhausted ${findings}`, ticket: slug };
          // lap < max: resume on the next free slot even when its number is above max
          while (nextOutTaken(runDir, r, events, wrun)) r++;
        } else {
          while (r < max && nextOutTaken(runDir, r, events, wrun)) r++;
          if (r >= max) return { action: `ESCALATE rounds-exhausted ${findings}`, ticket: slug };
        }
        const next = path.join(runDir, `worker-r${r + 1}.md`);
        return { action: resumeAction(ticket, `--agent ${agent}`, findings, next, wsession, stream), ticket: slug };
      }
      if (!wrun) return { action: `ESCALATE review-unlinked ${findings} (critic run outside the step flow: say which worker run it reviewed)`, ticket: slug };
      if (!wsession) return { action: `ESCALATE no-session ${out}`, ticket: slug };
    }
    if (ev.effective === "APPROVED_FREE") {
      // D1: free review -> owner signoff, never merge
      return { action: `ESCALATE owner-signoff ${findings} (free review: ${ev.reviewed_sha ?? "unknown"})`, ticket: slug };
    }
    if (ev.effective === "APPROVED") {
      // Guarded diff: a review that touches guarded_paths/egm_paths without a live senior or human signoff at
      // the reviewed sha never merges. The fields ride on the verdict event (cmdVerdict computed them, so this
      // stays pure); anything but an "ok" check fails closed to senior. A senior/human signoff at the sha —
      // recorded by `board signoff --by senior|human` — lets it merge.
      if (ev.guardedCheck !== "ok") return { action: `ESCALATE senior ${findings} (guarded-check unavailable)`, ticket: slug };
      if (ev.guarded && !ev.guardedSigned) return { action: `ESCALATE senior ${findings} (guarded: ${ev.guarded})`, ticket: slug };
      // Senior trigger: counted rounds this approval makes (> 2), from the board ticket when readable.
      // The board round for this verdict may or may not be recorded yet when the desk sees the verdict event;
      // `has()` covers both orders (adds 1 only when the sha isn't already a counted round). Without a board,
      // fall back to resume acks only (roundOf), not the findings file name.
      let senior = ev.senior || ticket.senior_trigger;
      if (!senior) {
        const board = ticket && typeof ticket.repo === "string" ? boardRounds(ticket, slug) : null;
        if (board) {
          senior = board.counted + (board.has(ev.reviewed_sha) ? 0 : 1) > 2;
        } else {
          senior = roundOf(lines, slug) > 2;
        }
      }
      if (senior) return { action: `ESCALATE senior ${findings}`, ticket: slug };
      return { action: `ESCALATE merge ${ticketPath} ${ev.reviewed_sha ?? ""}`.trimEnd(), ticket: slug };
    }
    return { action: `ESCALATE critic-invalid ${findings}`, ticket: slug };
  }
  return { action: `ESCALATE unknown-event ${key}`, ticket: slug };
}

// A closed ticket is a merged one: its worktree was removed after the merge (an orphan directory may remain), so the
// worktree has no `.git` entry. Pure file check — step still runs no git. Returns the ticket, or null while it is open.
function closedTicket(events, run) {
  const file = events.get(`run:${run}:queued`)?.ticket ?? null;
  const ticket = file ? readTicket(file) : null;
  if (!ticket || typeof ticket.worktree !== "string" || !ticket.worktree) return null;
  return fs.existsSync(path.join(ticket.worktree, ".git")) ? null : ticket;
}

const STALE = "STALE ticket-closed";

const AGENT_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
function resolvedModel(agent, raw) {
  if (!raw || raw === "(agent default)") {
    return (isStr(agent) && AGENT_RE.test(agent) ? agentModel(agent) : null) || null;
  }
  return raw;
}
function criticFreeFromReceipt(receiptPath) {
  try {
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    const agent = isStr(receipt.agent) ? receipt.agent : "";
    const rawModel = isStr(receipt.model) ? receipt.model : null;
    // A subscription agent is paid whatever its receipt says: it has no OpenCode pin, so the model lookup would find nothing
    // and call it free.
    if (isSubscriptionAgent(agent)) return { free: false, model: subscriptionReceiptModel(rawModel), free_source: `agent:${agent}` };
    const model = resolvedModel(agent, rawModel);
    if (/-free$/.test(agent)) return { free: true, model, free_source: `agent:${agent}` };
    if (!model) return { free: true, model: rawModel, free_source: "unknown" };
    const free = (model.startsWith("opencode/") && model.endsWith("-free")) || isPolicyFree(model);
    return { free, model, free_source: `model:${model}` };
  } catch (e) {
    if (e.code === "ENOENT") return { free: false, model: null, free_source: "no-receipt" }; // no receipt => paid (legacy default)
    return { free: true, model: null, free_source: "unreadable" }; // fail closed: unreadable => free
  }
}

// step is idempotent: the decision line is written once (as the ack); replays see the effect, not the wording.
function cmdStep(opts) {
  const [stream, key] = opts.args ?? [];
  if (!stream || !key) {
    console.error("usage: desk.mjs step <stream> <key>");
    return 2;
  }
  if (opts.by !== undefined && !BY.has(opts.by)) {
    console.error(`desk: --by must be cc or oc\n${usage()}`);
    return 2;
  }
  if (!streamExists(stream)) {
    console.error(`desk: no stream ${stream}`);
    return 2;
  }
  // The other harness holds the stream: not this desk's to decide. Nothing is acked, so the event returns after a handback.
  const s = readStream(stream);
  const events = eventsOf(stream);
  const holder = codexStream(s) || codexRun(events, runOfKey(key)) ? "codex" : opts.by ? s?.held_by : null;
  if (holder && holder !== opts.by) {
    console.log(`HELD ${stream} ${holder}`);
    return 0;
  }
  if (!events.has(key)) {
    console.error(`desk: no event ${key} in stream ${stream}`);
    return 2;
  }
  const run = runOfKey(key);
  const kind = events.get(key).kind;
  const lines = readAckLines(stream);
  // Replay check first: if there's already a resolved ack for this key, the action is complete -> DONE
  const resolvedAck = lines.find((l) => l.key === key && l.resolved);
  if (resolvedAck) {
    console.log(`DONE ${key}`);
    return 0;
  }
  // If there's an unresolved decision, check if its effect is present
  const decided = lines.find((l) => l.key === key && !l.resolved);
  if (decided) {
    const action = decided.action ?? "";
    // A decided ESCALATE on a closed ticket is stale, not a replay: the worktree is gone (closedTicket) or
    // the board ticket reached `closed`/`shipped` (ticketResolved on the stream's repo) after the decision
    // was recorded. Resolve it as STALE and print DONE, before the `decided` branch replays the line —
    // the replay runs first, so without this the owner would re-see every shipped escalation forever.
    // A decided ESCALATE on an open ticket replays exactly as today, and every non-ESCALATE decided
    // action keeps today's effectPresent logic unchanged.
    if (action.startsWith("ESCALATE") && run && (kind === "run-done" || kind === "run-dead" || kind === "verdict")) {
      const closed = closedTicket(events, run);
      const repo = readStream(stream)?.repo ?? "";
      if (closed || ticketResolved(key, repo)) {
        const slug = (closed && typeof closed.ticket === "string" && closed.ticket) || decided.ticket || "";
        try {
          appendAck(stream, key, STALE, { resolved: true, ...(slug ? { ticket: slug } : {}) });
        } catch (e) {
          console.error(`desk: cannot ack ${key}: ${e.message}`);
          return 2;
        }
        console.log(`DONE ${key}`);
        return 0;
      }
    }
    console.log(effectPresent(key, action, events, lines) ? `DONE ${key}` : action.replace(/\\/g, "/"));
    return 0;
  }
  // A stale event of a merged ticket is DONE, never replayed: a stream that still holds T3's `run:worker-r1:done` must
  // not make a fresh /frood-desk print `ACTION critic` for a ticket merged long ago. The acks are written once (appendAck
  // dedupes), so a replay takes this same branch and prints DONE again.
  if (run && (kind === "run-done" || kind === "run-dead" || kind === "verdict")) {
    const closed = closedTicket(events, run);
    if (closed) {
      const slug = typeof closed.ticket === "string" ? closed.ticket : "";
      // D2: if a run-done for a closed ticket has no verdict event, it was merged without review
      // Only escalate once per ticket (first time we see the closed ticket)
      if (kind === "run-done" && !latestVerdict(events, run)) {
        // Check if we already escalated unreviewed-merge for this ticket (any run)
        const alreadyEscalated = lines.some((l) => l.ticket === slug && l.action?.startsWith("ESCALATE unreviewed-merge"));
        if (!alreadyEscalated) {
          const line = `ESCALATE unreviewed-merge ${slug}`;
          try {
            appendAck(stream, key, line, { ticket: slug, resolved: true });
          } catch (e) {
            console.error(`desk: cannot ack ${key}: ${e.message}`);
            return 2;
          }
          console.log(line);
          return 0;
        }
        // Already escalated for this ticket -> treat as stale
      }
      try {
        appendAck(stream, key, STALE, { ticket: slug });
        appendAck(stream, key, STALE, { resolved: true, ticket: slug });
      } catch (e) {
        console.error(`desk: cannot ack ${key}: ${e.message}`);
        return 2;
      }
      console.log(`DONE ${key}`);
      return 0;
    }
  }
  const { action, ticket } = decideStep(stream, key, events, lines);
  const line = action.replace(/\\/g, "/"); // forward slashes everywhere: the line is copy-pasted across harnesses
  try {
    appendAck(stream, key, line, { ticket }); // the ack stores exactly the printed line
  } catch (e) {
    console.error(`desk: cannot ack ${key}: ${e.message}`);
    return 2;
  }
  console.log(line);
  return 0;
}

// ---------------------------------------------------------------- resolve (close one escalation by hand)

// `resolve` closes one open escalation with a resolved `RESOLVED <note>` ack: after it, `step` on the
// key prints DONE, `daemon status` no longer lists it, `openEscalations` drops it, and `streamOrphaned`
// stops counting it (all through the existing resolved-ack reads). A nested session that handled its
// desk mail runs this; `peer_ack` alone never closes the escalation. Idempotent: an already-resolved
// key prints DONE and writes nothing. Refusals (exit 2, one stderr line): a missing stream, a
// missing/empty `--note`, a `--note` with a newline, and a key with no escalation on that stream
// (no unresolved ESCALATE line and no escalations.jsonl row). `--by` is accepted and validated like
// `step`'s, with no HELD refusal: whoever handled the escalation may resolve it.
function cmdResolve(opts) {
  const [stream, key] = opts.args ?? [];
  const note = opts.note;
  if (opts.by !== undefined && !BY.has(opts.by)) {
    console.error(`desk: --by must be cc or oc\n${usage()}`);
    return 2;
  }
  if (!stream || !streamExists(stream)) {
    console.error(stream ? `desk: no stream ${stream}` : "usage: desk.mjs resolve <stream> <key> --note <text>");
    return 2;
  }
  if (!key) {
    console.error("usage: desk.mjs resolve <stream> <key> --note <text>");
    return 2;
  }
  if (typeof note !== "string" || !note) {
    console.error("desk: resolve needs --note <text>");
    return 2;
  }
  if (/[\r\n]/.test(note)) {
    console.error("desk: --note must be one line");
    return 2;
  }
  let lines;
  try {
    lines = readAckLines(stream);
  } catch (e) {
    console.error(`desk: cannot read acks for ${stream}: ${e.message}`);
    return 2;
  }
  // Idempotent: a key with a resolved ack is done, whatever else is on file. Writes nothing.
  if (lines.some((l) => l.key === key && l.resolved)) {
    console.log(`DONE ${key}`);
    return 0;
  }
  // A key "has an escalation" when an unresolved ESCALATE line names it, or escalations.jsonl rows it
  // (a page written before any step ran, or for an event the desk pages directly), or it is an open
  // session-driven ACTION decision (state.driven carries its wake/nudge/orphan timer). A driven ACTION
  // key has no unresolved ESCALATE line and no escalations.jsonl row: the holder resolves it with this
  // command instead of hand-editing a resolved ack.
  const decided = lines.find((l) => l.key === key && !l.resolved && String(l.action ?? "").startsWith("ESCALATE"));
  let hasRow = false;
  try {
    for (const line of fs.readFileSync(daemonEscFile(), "utf8").split("\n")) {
      if (!line.trim()) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      // A `child:` key is a child-session record, never an escalation (openEscalations drops them);
      // resolving one would ack something the desk never counted.
      if (e && e.stream === stream && e.key === key && !String(e.key).startsWith("child:")) {
        hasRow = true;
        break;
      }
    }
  } catch {}
  let drivenOpen = false;
  try {
    const state = readDaemonState();
    const driven = state.driven && typeof state.driven === "object" && !Array.isArray(state.driven) ? state.driven : {};
    drivenOpen = Boolean(driven[wakeId(stream, key)]);
  } catch {}
  if (!decided && !hasRow && !drivenOpen) {
    console.error(`desk: no escalation for ${key} on stream ${stream}`);
    return 2;
  }
  // The ticket rides along when the decision line named one (escalations.jsonl rows carry none).
  try {
    appendAck(stream, key, `RESOLVED ${note}`, { resolved: true, ...(decided?.ticket ? { ticket: decided.ticket } : {}) });
  } catch (e) {
    console.error(`desk: cannot ack ${key}: ${e.message}`);
    return 2;
  }
  // Clear this key's driven timer so no nudge or owner page follows a resolved driven decision.
  try {
    const state = readDaemonState();
    const driven = state.driven && typeof state.driven === "object" && !Array.isArray(state.driven) ? state.driven : {};
    const id = wakeId(stream, key);
    if (driven[id]) {
      delete driven[id];
      writeDaemonState(state);
    }
  } catch {}
  console.log(`RESOLVED ${stream} ${key}`);
  return 0;
}

// cmdResolve is exported so unit tests can drive a session-driven ACTION key through it in-process.
export { cmdResolve };

// ---------------------------------------------------------------- verdict and merge-check (the only git here)

// Every git call here carries a timeout so a stuck repo cannot hang the desk.
const GIT_TIMEOUT_MS = 30000;
const git = (dir, args) =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: GIT_TIMEOUT_MS });

// The ticket a run was dispatched under (the `ticket` field of its queued event), or null.
// The ticket a run was dispatched under — or exactly why it is unusable (never queued
// with one, unreadable file, missing worktree). Callers print the error verbatim so the
// escalation names the fix instead of "no ticket".
function ticketOrProblem(events, stream, run) {
  const qev = events.get(`run:${run}:queued`);
  if (!qev?.ticket) return { error: `desk: run ${run} was never queued with a ticket in stream ${stream} (re-dispatch it with ticket.json)` };
  const ticket = readTicket(qev.ticket);
  if (!ticket) return { error: `desk: unreadable ticket ${qev.ticket} for ${run} in stream ${stream}` };
  if (!ticket.worktree) return { error: `desk: ticket ${qev.ticket} for ${run} lacks worktree (add "worktree" or re-dispatch)` };
  return { ticket };
}

// The critic's claim is advice; verdict-gate's gate() is the decision. Free-ness comes from the critic's receipt:
// a subscription critic is always paid; an OpenCode critic is judged by its model.
function cmdVerdict(opts) {
  const [stream, run] = opts.args ?? [];
  const findings = opts.findings;
  if (!stream || !run || !findings) {
    console.error("usage: desk.mjs verdict <stream> <worker-run> --findings <path>");
    return 2;
  }
  if (!streamExists(stream)) {
    console.error(`desk: no stream ${stream}`);
    return 2;
  }
  const events = eventsOf(stream);
  if (codexStream(readStream(stream)) || codexRun(events, run)) {
    console.error(`HELD ${stream} codex`);
    return 3;
  }
  if (!events.has(`run:${run}:queued`) && !events.has(`run:${run}:done`)) {
    console.error(`desk: no run ${run} in stream ${stream}`);
    return 2;
  }
  let text;
  try {
    text = fs.readFileSync(findings, "utf8");
  } catch {
    console.error(`desk: cannot read findings ${findings}`);
    return 2;
  }
  const { ticket, error } = ticketOrProblem(events, stream, run);
  if (error) {
    console.error(error);
    return 2;
  }
  let sha;
  try {
    sha = git(ticket.worktree, ["rev-parse", "HEAD"]).trim();
  } catch (e) {
    console.error(`desk: git rev-parse failed in ${ticket.worktree}: ${(e.stderr || e.message).toString().trim()}`);
    return 2;
  }
  // D1: determine free-ness from the critic's receipt (fail closed: unreadable => free)
  const receiptPath = `${findings}.receipt.json`;
  const { free } = criticFreeFromReceipt(receiptPath);
  const result = gate(text, { free });
  const senior = /^\s*SENIOR_REVIEW:\s*needed\b/m.test(text);

  // A verdict for this run may already exist (first-write-wins per key, unchanged semantics). A second sight
  // of a recorded verdict makes no second board-round call: the early return below runs before any spawn.
  // Only an INVALID verdict can be superseded, and only on the same sha — a corrected findings file replaces
  // it under a new verdict:<run>@<n> key that carries `replaces: <previous key>`.
  const existing = latestVerdict(events, run);
  if (existing) {
    if (existing.effective !== "INVALID") {
      // Already reviewed with a usable verdict: never replace, no write, no board round.
      console.log(`KEY ${existing.key}`);
      return 0;
    }
    // latest is INVALID: supersede only on the same sha.
    if (existing.reviewed_sha !== sha) {
      console.error(`desk: cannot supersede INVALID verdict ${existing.key} for ${run}: reviewed_sha ${existing.reviewed_sha} !== HEAD ${sha}`);
      return 2;
    }
  }

  // The board round for this verdict and the guarded-diff fields ride on the verdict event, so the step that
  // follows decides on the new round count and the guarded state (decideStep stays pure: no git, no spawn).
  // An INVALID verdict records no round — the board refuses INVALID paperwork without counting it.
  const slug = typeof ticket?.ticket === "string" ? ticket.ticket : "";
  const boardT = boardTicketFor(ticket);
  const guarded = guardedDiff(ticket, boardT, sha);
  let boardRound = null;
  if (result.effective !== "INVALID" && boardT && !boardRounds(ticket, slug)?.has(sha)) {
    boardRound = recordVerdictRound({ stream, events, ticket, slug, boardTicket: boardT, run, findings, reviewedSha: sha });
  }
  const verdictFields = {
    run,
    effective: result.effective,
    senior,
    findings: path.resolve(findings),
    reviewed_sha: sha,
    guarded: guarded.guarded,
    guardedCheck: guarded.guardedCheck,
    guardedSigned: guarded.guardedSigned,
    ...(boardRound ? { boardRound } : {}),
  };

  if (existing) {
    const existingN = existing.key === `verdict:${run}` ? 1 : (Number(/@(\d+)$/.exec(existing.key)?.[1]) ?? 1);
    const newKey = `verdict:${run}@${existingN + 1}`;
    try {
      appendEvent(stream, { key: newKey, kind: "verdict", ...verdictFields, replaces: existing.key });
      appendAck(stream, existing.key, `superseded by ${newKey}`, { resolved: true, ticket: ticket?.ticket });
    } catch (e) {
      console.error(`desk: cannot append superseding verdict for ${run}: ${e.message}`);
      return 2;
    }
    console.log(`KEY ${newKey}`);
    return 0;
  }

  // No verdict yet: first write wins (appendEvent returns false on a duplicate key).
  try {
    appendEvent(stream, { key: `verdict:${run}`, kind: "verdict", ...verdictFields });
  } catch (e) {
    console.error(`desk: cannot append verdict for ${run}: ${e.message}`);
    return 2;
  }
  // The critic's run-done is handled by this verdict: resolved-ack it so it leaves `unhandled` (the gate and the
  // trigger converge to zero on a fully processed stream). Best effort: the verdict event is the record that matters.
  try {
    appendAck(stream, `run:${run}:done`, `verdict:${run}`, { resolved: true, ticket: ticket?.ticket });
  } catch (e) {
    console.error(`desk: cannot ack run-done for ${run}: ${e.message}`);
  }
  console.log(`KEY verdict:${run}`);
  return 0;
}

// ff is only possible when base is an ancestor of HEAD; a moved base is a train's job, not the desk's.
function isAncestor(dir, base) {
  try {
    execFileSync("git", ["-C", dir, "merge-base", "--is-ancestor", base, "HEAD"], { stdio: "ignore", timeout: GIT_TIMEOUT_MS });
    return true;
  } catch (e) {
    if (e.status === 1) return false;
    throw e;
  }
}

// The merge base of two refs, or null when it cannot be computed (missing ref, not a repo).
function mergeBase(dir, a, b) {
  try {
    return execFileSync("git", ["-C", dir, "merge-base", a, b], { encoding: "utf8", timeout: GIT_TIMEOUT_MS }).trim();
  } catch {
    return null;
  }
}

// The stable patch-id of the diff range a..b, or null. `git patch-id --stable` ignores context line
// noise so a patch-identical rebase produces the same id as the original.
function patchId(dir, a, b) {
  const diff = spawnSync("git", ["-C", dir, "diff", a, b], { encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (diff.status !== 0) return null;
  const id = spawnSync("git", ["patch-id", "--stable"], { input: diff.stdout, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (id.status !== 0) return null;
  return id.stdout.trim().split(/\s+/)[0] || null;
}

// True when HEAD is a patch-identical rebase of `reviewed` off `base`: reviewed is still a commit, both
// diff ranges are non-empty, and their stable patch-ids match. Pure read, every git call time-boxed.
function patchIdenticalRebase(dir, base, head, reviewed) {
  try {
    execFileSync("git", ["-C", dir, "cat-file", "-e", reviewed], { stdio: "ignore", timeout: GIT_TIMEOUT_MS });
  } catch {
    return false; // reviewed is no longer a commit
  }
  const mbReviewed = mergeBase(dir, base, reviewed);
  const mbHead = mergeBase(dir, base, head);
  if (!mbReviewed || !mbHead) return false;
  const pidReviewed = patchId(dir, mbReviewed, reviewed);
  const pidHead = patchId(dir, mbHead, head);
  if (!pidReviewed || !pidHead || pidReviewed !== pidHead) return false;
  // Both ranges must be non-empty: an empty diff means nothing to compare.
  try {
    const dReviewed = execFileSync("git", ["-C", dir, "diff", mbReviewed, reviewed], { encoding: "utf8", timeout: GIT_TIMEOUT_MS }).trim();
    const dHead = execFileSync("git", ["-C", dir, "diff", mbHead, head], { encoding: "utf8", timeout: GIT_TIMEOUT_MS }).trim();
    return Boolean(dReviewed) && Boolean(dHead);
  } catch {
    return false;
  }
}

function cmdMergeCheck(opts) {
  const [stream, run] = opts.args ?? [];
  if (!stream || !run) {
    console.error("usage: desk.mjs merge-check <stream> <worker-run>");
    return 2;
  }
  if (!streamExists(stream)) {
    console.error(`desk: no stream ${stream}`);
    return 2;
  }
  const events = eventsOf(stream);
  const verdict = latestVerdict(events, run);
  if (!events.has(`run:${run}:queued`) && !events.has(`run:${run}:done`) && !verdict) {
    console.error(`desk: no run ${run} in stream ${stream}`);
    return 2;
  }
  const { ticket, error } = ticketOrProblem(events, stream, run);
  if (error) {
    console.error(error);
    return 2;
  }
  if (!ticket.base) {
    console.error(`desk: ticket ${events.get(`run:${run}:queued`).ticket} for ${run} lacks base (add "base" or re-dispatch)`);
    return 2;
  }
  const fail = (check) => {
    console.log(`FAIL ${check}`);
    return 1;
  };
  // No verdict for the run means nobody approved it; that is checked before git so a pending review reads
  // `FAIL not-approved`, exactly as the design says (the git checks would otherwise report head-moved).
  if (!verdict) return fail("not-approved");
  try {
    if (git(ticket.worktree, ["status", "--porcelain"]).trim()) return fail("dirty");
    const head = git(ticket.worktree, ["rev-parse", "HEAD"]).trim();
    if (head !== verdict.reviewed_sha) {
      // A patch-identical rebase (same ticket patch, replayed on a moved base) is still mergeable: the
      // reviewed change is byte-for-byte identical, only its parent changed.
      if (patchIdenticalRebase(ticket.worktree, ticket.base, head, verdict.reviewed_sha)) {
        console.error(`desk: HEAD ${head.slice(0, 8)} is a rebase of reviewed ${verdict.reviewed_sha.slice(0, 8)} (same patch-id)`);
      } else {
        return fail("head-moved");
      }
    }
    if (!isAncestor(ticket.worktree, ticket.base)) return fail("not-ff");
  } catch (e) {
    console.error(`desk: git failed in ${ticket.worktree}: ${(e.stderr || e.message).toString().trim()}`);
    return 2;
  }
  if (verdict.effective !== "APPROVED") return fail("not-approved");
  console.log("OK");
  return 0;
}

// ---------------------------------------------------------------- start queue CLI

// `git rev-parse --show-toplevel` of cwd, 10 s timeout; null when not a repo.
function cwdGitToplevel() {
  try {
    const c = execFileSync("git", ["-C", process.cwd(), "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return c ? path.dirname(c) : null;
  } catch { return null; }
}

function cmdEnqueue(opts) {
  const id = (opts.args ?? [])[0];
  if (!id) { console.error("desk: enqueue needs <ticket-id>"); return 2; }
  const stream = opts.stream;
  if (!stream || !readStream(stream)) { console.error(`desk: no stream ${stream}`); return 2; }
  let repo;
  if (opts.repo) repo = path.resolve(opts.repo);
  else { repo = cwdGitToplevel(); if (!repo) { console.error("desk: enqueue needs --repo (not inside a git repo)"); return 2; } }
  const role = opts.role ?? "worker-strong";
  if (role !== "worker" && role !== "worker-strong") { console.error("desk: --role must be worker or worker-strong"); return 2; }
  const merge = opts.merge ?? "train";
  if (merge !== "train" && merge !== "ff") { console.error("desk: --merge must be train or ff"); return 2; }
  const notify = opts.notify;
  if (notify !== undefined && !HELD_SESSION_RE.test(notify)) { console.error(`desk: bad --notify ${notify}`); return 2; }
  const boardFile = path.join(repo, ".opencode", "board", "tickets", `${id}.json`);
  try { if (!fs.existsSync(boardFile)) { console.error(`desk: no board ticket ${id} in ${repo}`); return 2; } } catch { console.error(`desk: no board ticket ${id} in ${repo}`); return 2; }
  let said = "";
  try {
    withQueueLock(() => {
      const q = readStartQueue();
      if (activeRowFor(q, id)) { said = `QUEUED ${id} (already)`; return; }
      q.rows.push({
        ticket: id, repo, stream, role, merge, notify: notify ?? null,
        enqueued_at: nowMs(), state: "waiting", hold: null, last_try_at: null, attempt: null,
        pid: null, started_at: null, run_dir: null, error: null, escalated: [], done_at: null,
      });
      writeStartQueue(q);
      said = `QUEUED ${id}`;
    });
  } catch (e) {
    if (e.message === "queue locked") { console.error("desk: queue locked"); return 2; }
    throw e;
  }
  console.log(said);
  return 0;
}

function cmdDequeue(opts) {
  const id = (opts.args ?? [])[0];
  if (!id) { console.error("desk: dequeue needs <ticket-id>"); return 2; }
  let result = { code: 1, msg: `NOT QUEUED ${id}` };
  try {
    withQueueLock(() => {
      const q = readStartQueue();
      let waiting = null;
      for (const r of q.rows) if (r.ticket === id && r.state === "waiting") waiting = r; // newest in file order
      if (!waiting) {
        let active = null;
        for (const r of q.rows) if (r.ticket === id && (r.state === "starting" || r.state === "started")) active = r;
        if (active) { result = { code: 1, msg: `DEQUEUE REFUSED ${id} ${active.state}` }; return; }
        result = { code: 1, msg: `NOT QUEUED ${id}` }; return;
      }
      waiting.state = "cancelled";
      writeStartQueue(q);
      result = { code: 0, msg: `DEQUEUED ${id}` };
    });
  } catch (e) {
    if (e.message === "queue locked") { console.error("desk: queue locked"); return 2; }
    throw e;
  }
  if (result.code === 0) console.log(result.msg);
  else console.error(result.msg);
  return result.code;
}

function cmdQueue(opts) {
  const q = readStartQueue();
  if (opts.json) { console.log(JSON.stringify({ schema: q.schema ?? 1, rows: q.rows })); return 0; }
  if (q.rows.length === 0) { console.log("queue empty"); return 0; }
  const now = nowMs();
  for (const r of q.rows) {
    let detail, ageBase;
    if (r.state === "waiting") {
      detail = r.hold ?? "";
      ageBase = r.enqueued_at;
      const overlap = overlapHold(detail);
      if (overlap) {
        const [stall] = holdStalls(q, r, overlap, now);
        detail += stall ? ` (stalled: ${stall.id})` : " (moving)";
      }
    }
    else if (r.state === "starting") { detail = `pid ${r.pid ?? "-"}`; ageBase = r.last_try_at ?? r.enqueued_at; }
    else if (r.state === "started") { detail = r.run_dir ?? ""; ageBase = r.started_at; }
    else if (r.state === "failed") { detail = r.error ?? ""; ageBase = r.last_try_at ?? r.enqueued_at; }
    else { detail = "-"; ageBase = r.enqueued_at; }
    const age = ageBase != null ? Math.max(0, Math.floor((now - ageBase) / 60000)) : 0;
    console.log(`${r.ticket}  ${r.state}  ${detail}  ${age}m`);
  }
  return 0;
}

// One EVENT line through the interactive flow, executed: returns what happened for the log/tests.
export async function handleEvent(stream, key, by) {
  const state = readDaemonState();
  let events;
  try {
    events = eventsOf(stream);
  } catch (e) {
    return { stream, key, line: "", outcome: "error", detail: e.message };
  }
  const ev = events.get(key);
  if (codexStream(readStream(stream)) || codexRun(events, runOfKey(key))) {
    return { stream, key, line: "", outcome: "session-driven", detail: "Codex" };
  }
  // A finished critic run (critic*, cc-critic) is not stepped (step would ESCALATE agent-critic): it is verdicted,
  // like a session does.
  if (ev?.kind === "run-done" && isCriticAgent(ev.agent)) return await verdictFlow(stream, key, state);
  // Board grace window (merge-needs-board only): an APPROVED verdict whose board ticket is not yet ready or
  // shipped stays unhandled and is retried on the next tick until the board completes or the grace elapses.
  // No step runs, so nothing is acked, paged or mailed inside the window. Other escalations (merge-guarded,
  // merge-train, senior, ...) page immediately as today.
  if (inMergeGrace(stream, key, events)) return { stream, key, line: "", outcome: "waiting" };
  const r = sub(["step", stream, key, ...(by ? ["--by", by] : [])]);
  const line = r.out.split(/\r?\n/).filter(Boolean)[0] ?? "";
  if (r.status !== 0 || !line) {
    // `errors` is stream-scoped like the ledger: a bare key let stream A's step failures page stream B, whose
    // identical event never failed (every stream's first run is `worker-r1`).
    const errId = wakeId(stream, key);
    state.errors[errId] = (state.errors[errId] ?? 0) + 1;
    writeDaemonState(state);
    if (state.errors[errId] > 3 && !wasPaged(state, stream, key)) {
      dpage(stream, key, `step-failed ${r.err.trim().split(/\r?\n/)[0] ?? "no output"}`);
      return { stream, key, line, outcome: "paged" };
    }
    return { stream, key, line, outcome: "error", detail: r.err };
  }
  if (line.startsWith("DONE ") || line === "DONE" || line.startsWith("HELD ")) return { stream, key, line, outcome: "noop" };
  if (wasPaged(state, stream, key)) return { stream, key, line, outcome: "paged" }; // this stream already escalated it: never re-page
  const out = await actOn(stream, key, events, line);
  // A session-driven ACTION is the holder's job, not the desk's — but the holder may be gone
  // (its wait ended, the app restarted). Wake it once so the stall is visible; the desk still
  // never runs the critic or the resume itself. ESCALATE merge is already woken below.
  if (out.outcome === "session-driven" && (line.startsWith("ACTION critic ") || line.startsWith("ACTION resume-worker "))) {
    wakeDrivenHolder(stream, key, line, events);
  }
  wakeHolder(stream, key, line, out);
  return out;
}

// The stored decision, executed. Split from handleEvent so the completion wake-up below runs on
// every branch (critic, resume, merge, escalation) instead of being duplicated per call site.
// A run a live session drives itself is never executed here: `ACTION critic`, `ACTION resume-worker`
// and `ESCALATE merge` return `session-driven` with no spawn and no ack — the unresolved decision stays,
// so the event is still there when the session lets go. Escalation mail to the holder (wakeHolder) and
// orphan paging are unchanged.
async function actOn(stream, key, events, line) {
  let m = /^ACTION critic (\S+) (\S+) (\S+) (\d+)$/.exec(line);
  if (m) {
    const sd = sessionDriven(stream, m[1]);
    if (sd.driven) return { stream, key, line, outcome: "session-driven", detail: sd.why };
    return await doCritic(stream, key, events, m[1], m[2], m[3], Number(m[4]));
  }
  m = /^ACTION resume-worker (.+)$/.exec(line);
  if (m) {
    const sd = sessionDriven(stream, resumeTicketPath(m[1]));
    if (sd.driven) return { stream, key, line, outcome: "session-driven", detail: sd.why };
    return await doResume(stream, key, events, m[1]);
  }
  m = /^ESCALATE merge (\S+) ?(\S*)$/.exec(line);
  if (m) {
    const sd = sessionDriven(stream, m[1]);
    if (sd.driven) return { stream, key, line, outcome: "session-driven", detail: sd.why };
    return doMerge(stream, key, m[1], m[2]);
  }
  dpage(stream, key, line);
  return { stream, key, line, outcome: "paged" };
}

// A ticket that reaches a terminal state the owner should hear about wakes the stream's holding
// session through the same peer-mail an escalation uses, so that session reports the outcome and the
// owner never has to watch `desk.mjs status` for a merge. The keys are exactly `ESCALATE merge`,
// `ESCALATE senior` and `ESCALATE owner-signoff`: the ticket is done, or it needs only a decision.
// Everything else stays quiet — `ACTION resume-worker`, critic dispatches and retries are the loop
// working, not news the owner should be woken for.
//
// Once-only is the one ledger in state.json, shared with dpage and keyed by stream+event (`pagedIds`/
// `paged`). `ESCALATE senior` / `ESCALATE owner-signoff` never reach this function: `actOn` sends every
// other `ESCALATE` through dpage and returns `outcome: "paged"`, and the outcome gate below returns on
// that before the ledger — that gate, not this guard, is what keeps those two to one mail per event.
// What this adds is the wake-up on `ESCALATE merge`, whose daemon path never goes through dpage — the
// quiet success that left the owner doing the desk's watching. Called after the decision is executed, so
// a merge the daemon made itself is reported as done rather than as pending.
//
// Two deliberate limits:
//   - Held streams only. A stream no session holds keeps its pre-existing behaviour here (nothing is
//     sent for merge/senior/owner-signoff), because the Mandate leaves the notify-send fallback
//     untouched and this wake-up exists to reach a *session*, not the desktop. dpage already pages
//     the desktop for the paths it owns.
//   - No durable write during a rehearsal (ORCH_DAEMON_DRY_RUN=1). A `paged` entry written there
//     would make the next live poll skip the key outright — handleEvent returns early on `paged`, so
//     the real run would neither merge nor mail, and a rehearsal would have consumed the ticket. The
//     mail still goes out (a dry run shows the owner exactly what they would receive), so the
//     once-only guard for that case is the in-process `wokenThisProcess` set: no file, nothing a live
//     run can see, and no mail on every poll.
//
// The durable entry is STREAM-SCOPED via `wakeId` (one identity shared with dpage). That identity is now a
// real coupling, not just a namespace: a `wakeHolder` mark for (stream, key) makes a later `handleEvent`
// for the same stream+key return `paged` before acting, and a later `dpage` for it silent (see the header).
// It remains safe because events are acked before either runs — the only thing the entry suppresses is a
// second report of one event, never a distinct event — and because the id carries the stream: run ids are
// not unique across streams (every stream names its first run `worker-r1`), so no stream's entry can
// stall or silence another stream's identical event. Step acks first, so a cross-stream match would be
// consumed with no effect; a stream-scoped id cannot match another stream's, so that cannot happen.
const COMPLETION_RE = /^ESCALATE (?:merge|senior|owner-signoff)\b/;
const wokenThisProcess = new Set(); // dry run only: this process's already-woken wakeIds
const wokenDrivenThisProcess = new Set(); // dry run only: this process's already-woken driven wakeIds
const wokenDrivenNudgeThisProcess = new Set(); // dry run only: this process's already-nudged driven wakeIds

// Exported as the unit-test seam for the live/dry branches (like handleEvent/driveOnce): it takes no lock
// and sleeps nowhere, so a test can assert the ledger decision without driving a whole merge.
export function wakeHolder(stream, key, decision, result) {
  if (!COMPLETION_RE.test(decision ?? "")) return;
  // dpage already mailed this event (a merge-check/merge-train failure pages and returns `paged`): the
  // same key would otherwise be reported twice, once as the failure and once as "ready to merge".
  if (result?.outcome === "paged") return;
  const id = wakeId(stream, key);
  if (DAEMON_DRY()) {
    if (wokenThisProcess.has(id)) return; // rehearsal: once-only without a durable ledger
    wokenThisProcess.add(id);
  } else {
    const state = readDaemonState();
    if (wasPaged(state, stream, key)) return; // this stream already woke the holder for this event
    try {
      markPaged(state, stream, key, id);
      writeDaemonState(state);
    } catch (e) {
      console.error(`daemon: cannot record completion wake-up: ${e.message}`);
      return;
    }
  }
  // The body keeps dpage's shape (reason + Stream/Event/Resolve with): one session reads both.
  const run = runOfKey(key) ?? key;
  let reason, cls;
  if (result?.outcome === "merged") {
    // The desk merged it (ship and push did not page): a notice, relayed by peer-mail-wake.js, never a wake.
    reason = `${result.line} by the desk — nothing left to do`; // doMerge's own words: `merged <sha>`
    cls = "notice";
  } else if (result?.outcome === "merged-ship-failed" || result?.outcome === "merged-push-failed") {
    // shipAndPush paged (shipped-failed / push-failed), so the ledger above normally stands this
    // down. If it ever reaches here it is NOT a notice (EGM C): the failure was a real page.
    reason = `${result.line} by the desk — nothing left to do`;
    cls = "now";
  } else if (decision.startsWith("ESCALATE merge")) {
    // `ESCALATE merge <ticket.json> <sha>`: the sha is the reviewed head, and it is what a merge acts on.
    // The text states what actually ran: waiting for you on the dry/session-driven path (the desk has not
    // merged it there), while a merge the daemon made itself reports through the `merged` branch above.
    const sha = decision.trim().split(/\s+/).pop() ?? "";
    reason = `${run} is approved and ready to merge${/^[0-9a-f]{7,64}$/.test(sha) ? ` at ${sha.slice(0, 12)}` : ""} — waiting for you`;
    cls = "now";
  } else {
    reason = decision.replace(/^ESCALATE /, ""); // senior <findings> | owner-signoff <findings> (free review: …)
    cls = "now";
  }
  console.log(`daemon: waking the holder: ${reason} (${stream} ${key})`);
  // Held streams only: with no held_session this returns without a word, and it is the one page the
  // Mandate left alone (the desktop fallback stays dpage's, on the paths dpage owns).
  notifyHeldSession(stream, key, reason, cls);
}

// ---------------------------------------------------------------- session-driven wake-up (desk-driven-wake)

// A session-driven ACTION critic / resume-worker decision stays for the holder's own session to
// run — but that session may be gone (its wait ended, a background task was lost, the app
// restarted), and then nothing ever wakes it: the run sits done with an unresolved decision and
// the board reads "working" with no live run. So the first time the desk sees the decision it
// mails the holder (and the nested parent, like every other wake-up) once per key, class `now`:
//   subject `desk: <run> finished — your move`
//   body: the exact ACTION line to run, the worker's RESULT line, and the report path.
// The existing `ESCALATE merge` session-driven case already wakes through COMPLETION_RE above and
// is left unchanged — this never fires for it, so a merge decision is never mailed twice.
// Ledger: the same once-only `wasPaged`/`markPaged` entry as every other wake-up, plus a
// `driven` timer entry (`{ wake, nudge, orphan }` ms) in state.json that survives a daemon
// restart and drives the nudge/orphan sweep below. The desk still never acts: no spawn, no ack.
const DRIVEN_ACTION_RE = /^(ACTION critic|ACTION resume-worker)\b/;

// The ticket.json an ACTION decision belongs to: ACTION critic names it directly, ACTION
// resume-worker names an --out whose directory holds it (resumeTicketPath's derivation).
function actionTicketPath(line) {
  let m = /^ACTION critic (\S+) \S+ \S+ \d+$/.exec(line);
  if (m) return m[1];
  m = /^ACTION resume-worker (.+)$/.exec(line);
  if (m) return resumeTicketPath(m[1]);
  return null;
}

// The worker's RESULT line: the first `RESULT: …` line of the run's out file, else the run-done
// event's own outcome. Never throws; a missing out file reads as an unknown outcome.
function resultLineOf(key, line, events) {
  let out = null;
  let m = /^ACTION critic \S+ (\S+) \S+ \d+$/.exec(line);
  if (m) out = m[1];
  else if ((m = /--out ([\s\S]+) --session /.exec(line))) out = m[1];
  if (out) {
    try {
      const rm = /^RESULT:.*$/m.exec(fs.readFileSync(out, "utf8"));
      if (rm) return rm[0].trim();
    } catch {}
  }
  const ev = events?.get(key);
  const o = ev?.outcome ?? ev?.exit ?? ev?.effective;
  return o == null ? "outcome: unknown" : `outcome: ${o}`;
}

// Subject + body for a session-driven wake-up mail. `head` (the nudge's "still waiting" line)
// prefixes the body when given; the ACTION line, RESULT line and report path are always present.
function drivenMail(stream, key, line, events, head = null) {
  const run = runOfKey(key) ?? key;
  const tp = actionTicketPath(line);
  const ticket = tp ? readTicket(tp) : null;
  const report = ticket && typeof ticket.report === "string" && ticket.report ? ticket.report : "(unknown)";
  const result = resultLineOf(key, line, events);
  // The nudge (head given) keeps a distinct subject so peer-mail-wake.js relays it and the holder
  // can tell a "still waiting" re-mail from the first wake-up. The first wake subject is unchanged.
  const subject = head
    ? `desk: still waiting — ${run} finished (${drivenNudgeMin()}m)`
    : `desk: ${run} finished — your move`;
  const body =
    `${head ? `${head}\n\n` : ""}Run ${run} on stream ${stream} finished and needs its session:\n\n` +
    `${line}\n${result}\nReport: ${report}\n\nResolve with:\n  node ${SELF_BIN} step ${stream} ${key}\n` +
    `After you handle it: node ${SELF_BIN} resolve ${stream} ${key} --note "<what you did>"\n`;
  return { subject, body };
}

// Exported as the unit-test seam (like wakeHolder): no lock, no sleep. Returns true when the
// wake-up mail was handed to the holder (or parent); the once-only ledger is marked beforehand,
// so a failed send still counts as woken — exactly like dpage's once-only page.
export function wakeDrivenHolder(stream, key, line, events) {
  if (!DRIVEN_ACTION_RE.test(line ?? "")) return false;
  const id = wakeId(stream, key);
  const dry = DAEMON_DRY();
  if (!dry) {
    const state = readDaemonState();
    if (wasPaged(state, stream, key)) return false; // already woke the holder for this event
    try {
      markPaged(state, stream, key, id);
      state.driven[id] = { wake: nowMs(), nudge: null, orphan: null };
      writeDaemonState(state);
    } catch (e) {
      console.error(`daemon: cannot record driven wake-up: ${e.message}`);
      return false;
    }
    console.log(`daemon: waking the holder: ${runOfKey(key) ?? key} finished — your move (${stream} ${key})`);
  } else if (wokenDrivenThisProcess.has(id)) {
    // Rehearsal: once-only in process, no durable ledger. A pagedIds/driven write here would
    // make the armed run's handleEvent skip this key (swallowing its first wake) and suppress
    // its driven-timer owner page. The mail still goes out so a rehearsal shows what would be
    // sent; nothing a live run can see is recorded.
    return false;
  } else {
    wokenDrivenThisProcess.add(id);
  }
  const { subject, body } = drivenMail(stream, key, line, events);
  return notifyHeldSession(stream, key, line, "now", {}, { subject, body });
}

// True when the stream shows activity newer than `sinceMs`: a pointer write (claim, notes) or a
// newer event or ack line. An ESCALATE ack is still stream activity here — unlike
// orphan.mjs streamActivity, which excludes it as "the desk reporting its own dead end": for a
// driven stall any desk or session write after the wake means someone is on it.
function streamTouchedSince(stream, sinceMs) {
  try {
    const s = readStream(stream);
    if (s) {
      for (const t of [s.held_at, s.noted_at, s.written_at, s.consumed_at, s.claim?.at]) {
        const ms = Date.parse(t ?? "");
        if (Number.isFinite(ms) && ms > sinceMs) return true;
      }
    }
  } catch {}
  try {
    for (const e of readEvents(stream)) {
      const ms = Date.parse(e.at ?? "");
      if (Number.isFinite(ms) && ms > sinceMs) return true;
    }
  } catch {}
  try {
    for (const a of readAckLines(stream)) {
      const ms = Date.parse(a.at ?? "");
      if (Number.isFinite(ms) && ms > sinceMs) return true;
    }
  } catch {}
  return false;
}

// True when a run was queued after `sinceMs`: the session dispatched again, so the stall is over.
function queuedSince(stream, sinceMs) {
  try {
    for (const e of readEvents(stream)) {
      if (e.kind !== "queued") continue;
      const ms = Date.parse(e.at ?? "");
      if (Number.isFinite(ms) && ms > sinceMs) return true;
    }
  } catch {}
  return false;
}

// The nudge/orphan sweep for still-open session-driven decisions. Runs every daemon tick from
// driveOnce (and is the unit-test seam: no lock, no sleep, fake clock via ORCH_NOW_MS).
//   - An unresolved session-driven ACTION decision with no timer entry anchors one silently at
//     the decision ack's time (the wake mail went out via handleEvent, or predates this ledger).
//   - `ORCH_DRIVEN_NUDGE_MIN` (default 10) after the wake with the decision still open: re-mail
//     once ("still waiting: …"), holder + nested parent, class `now`.
//   - `ORCH_DRIVEN_ORPHAN_MIN` (default 30) after the wake and still open: when the holder session
//     is not live, or is live but has not touched the stream since the wake, page the owner
//     through the existing orphan page path — the stall lands in escalations.jsonl as
//     `driven-stall <run> idle <age> — /frood-next <stream>` (so it names the stream, the run,
//     the idle time and the one resume command, and `desk resolve` can close it), then
//     pageOrphanOrParent pages once per claim like any other orphan.
//   - A resolved ack or a newly queued run drops the timer: the session acted, nothing pages.
// The desk still never runs the critic or the resume itself on any of these paths.
export function sweepDriven(now = nowMs()) {
  let state;
  try {
    state = readDaemonState();
  } catch {
    return [];
  }
  if (!state.driven || typeof state.driven !== "object" || Array.isArray(state.driven)) state.driven = {};
  let dirty = false;
  const dry = DAEMON_DRY(); // rehearsal: no durable pagedIds/driven/orphan writes, ever
  let streams;
  try {
    streams = listStreams(now);
  } catch {
    return [];
  }
  for (const s of streams) {
    if (!s || s.status === "done" || s.status === "parked") continue;
    if (codexStream(s)) continue;
    let acks;
    try {
      acks = readAckLines(s.name);
    } catch {
      continue;
    }
    const resolvedKeys = new Set(acks.filter((l) => l.resolved).map((l) => l.key));
    const live = new Set();
    for (const c of acks) {
      if (!c || c.resolved || resolvedKeys.has(c.key)) continue;
      if (typeof c.action !== "string") continue;
      if (!DRIVEN_ACTION_RE.test(c.action)) continue;
      let driven = false;
      try {
        const file = actionTicketPath(c.action);
        if (codexTicketFile(file)) continue;
        driven = sessionDriven(s.name, file).driven;
      } catch {
        driven = false;
      }
      if (!driven) continue;
      const id = wakeId(s.name, c.key);
      live.add(id);
      let entry = state.driven[id];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        entry = null;
      }
      const ackMs = Date.parse(c.at ?? "");
      const wake = entry && Number.isFinite(entry.wake) ? entry.wake : (Number.isFinite(ackMs) ? ackMs : now);
      // Acted: a run queued after the wake means the session dispatched again — no timer at all.
      if (queuedSince(s.name, wake)) {
        if (entry) {
          delete state.driven[id];
          dirty = true;
        }
        continue;
      }
      if (!entry) {
        // Anchor silently: the wake mail went out via handleEvent (or predates this ledger);
        // timers run from the decision ack's time. Never durably anchored in a rehearsal.
        if (!dry) {
          state.driven[id] = { wake, nudge: null, orphan: null };
          dirty = true;
        }
        continue;
      }
      if (entry.nudge == null && now - entry.wake >= drivenNudgeMin() * 60000) {
        let events = null;
        try {
          events = eventsOf(s.name);
        } catch {
          events = null;
        }
        const run = runOfKey(c.key) ?? c.key;
        const ageMin = Math.max(0, Math.floor((now - entry.wake) / 60000));
        const { subject, body } = drivenMail(s.name, c.key, c.action, events, `still waiting: ${run} on ${s.name} is still open (${ageMin}m since the run finished).`);
        console.log(`daemon: nudging the holder: still waiting on ${run} (${s.name} ${c.key})`);
        // A rehearsal persists no stamp, so it nudges once per wake per process instead.
        const nudgeId = `${id}@${entry.wake}`; // per wake: a later wake of the same key nudges again
        if (!dry || !wokenDrivenNudgeThisProcess.has(nudgeId)) {
          notifyHeldSession(s.name, c.key, c.action, "now", {}, { subject, body });
          wokenDrivenNudgeThisProcess.add(nudgeId);
        }
        entry.nudge = now;
        if (!dry) dirty = true;
      }
      if (entry.orphan == null && now - entry.wake >= drivenOrphanMin() * 60000) {
        let holder = null;
        try {
          holder = holderSession(s.name);
        } catch {
          holder = null;
        }
        let touched = false;
        try {
          touched = streamTouchedSince(s.name, entry.wake);
        } catch {
          touched = false;
        }
        if (!holder || !holder.alive || !touched) {
          if (codexStream(readStream(s.name))) continue;
          // At most one driven-stall row per wake: the outer guard (entry.orphan == null) plus the
          // unconditional live stamp below hold even when pageOrphanOrParent returns false.
          // A stream with no stream file under the current orchRoot() streams dir gets no
          // escalation row: refuse it and log one line instead (test-leak backstop).
          if (!streamHasFile(s.name)) {
            console.error(`daemon: escalation refused: no stream ${s.name} under ${orchRoot()}`);
            continue;
          }
          const run = runOfKey(c.key) ?? c.key;
          const idle = fmtAge(now - entry.wake);
          const reason = `driven-stall ${run} idle ${idle} — /frood-next ${s.name}`;
          // Write state before the page: this tick's nudge stamp (and any anchor) must survive
          // pageOrphanOrParent's own state write, otherwise the holder can be re-nudged and a
          // second driven-stall row appended on a later tick. A rehearsal writes nothing.
          if (dirty && !dry) {
            try {
              writeDaemonState(state);
            } catch (e) {
              console.error(`daemon: cannot record driven sweep: ${e.message}`);
            }
          }
          try {
            fs.mkdirSync(daemonDir(), { recursive: true });
            if (!dry) fs.appendFileSync(daemonEscFile(), JSON.stringify({ at: new Date(now).toISOString(), stream: s.name, key: c.key, reason }) + "\n");
          } catch (e) {
            console.error(`daemon: cannot record driven stall: ${e.message}`);
          }
          console.log(`daemon: driven stall open ${idle} — ${s.name}/${run}: run /frood-next ${s.name}`);
          pageOrphanOrParent(s.name);
          // pageOrphanOrParent wrote the orphan ledger through its own read: re-read so our
          // final write keeps its entry instead of clobbering it with this stale state, then
          // re-apply this tick's driven marks on the live object. Stamp orphan on the live
          // object once the page decision is made (live runs only; a dry run never pages and
          // writes nothing durable).
          try {
            state = readDaemonState();
          } catch {}
          if (!state.driven || typeof state.driven !== "object" || Array.isArray(state.driven)) state.driven = {};
          const kept = state.driven[id];
          if (kept && typeof kept === "object" && !Array.isArray(kept)) {
            kept.nudge = entry.nudge; // this tick's nudge stamp survives the re-read
            if (!dry) kept.orphan = now;
          } else {
            state.driven[id] = { wake: entry.wake, nudge: entry.nudge ?? null, orphan: !dry ? now : null };
          }
          entry = state.driven[id];
          if (!dry) dirty = true;
        }
      }
    }
    // A timer whose decision is gone (resolved, or never driven) must not nudge or page later.
    for (const id of Object.keys(state.driven)) {
      if (id.startsWith(s.name + "\0") && !live.has(id)) {
        if (!dry) {
          delete state.driven[id];
          dirty = true;
        }
      }
    }
  }
  if (dirty && !dry) {
    try {
      writeDaemonState(state);
    } catch (e) {
      console.error(`daemon: cannot record driven sweep: ${e.message}`);
    }
  }
  return [];
}

// Rehearsal line for the board round a live verdictFlow would record (see recordBoardRound): the slug and
// sha the round would carry — or nothing when the live path would record nothing: no board ticket names the
// run, the sha is already a counted round, the findings gate INVALID (cmdVerdict refuses INVALID paperwork),
// or the critic run cannot be linked to a worker run (recordVerdictRound skips unlinked critics). Read-only,
// never throws, so a rehearsal cannot consume a key a live run acts on.
function dryBoardRoundLog(stream, events, run, text) {
  try {
    if (typeof text !== "string" || gate(text).effective === "INVALID") return;
    // The ticket rides on the queued event (ticketOrProblem derives it the same way); run-done events do
    // not reliably carry it.
    const q = events.get(`run:${run}:queued`) ?? events.get(`run:${run}:done`) ?? {};
    const t = q && typeof q.ticket === "string" && q.ticket ? readTicket(q.ticket) : null;
    const slug = t && typeof t.ticket === "string" && t.ticket ? t.ticket : null;
    if (!slug || !t || typeof t.worktree !== "string" || !t.worktree) return;
    if (!boardTicketFor(t)) return;
    const rdone = events.get(`run:${run}:done`);
    if (!rdone || !isWorkerAgent(rdone.agent)) {
      let lines = [];
      try {
        lines = readAckLines(stream);
      } catch {
        return;
      }
      const out = typeof rdone?.out === "string" ? rdone.out : "";
      if (!criticReviewedRun(lines, events, slug, out && path.resolve(out))) return;
    }
    let sha = null;
    try {
      sha = execFileSync("git", ["-C", t.worktree, "rev-parse", "HEAD"], { encoding: "utf8", timeout: GIT_TIMEOUT_MS }).trim();
    } catch {
      return;
    }
    if (!sha || boardRounds(t, slug)?.has(sha)) return;
    console.error(`board-round ${slug} ${sha}`);
  } catch {
    // rehearsal only: never fail the verdict on a logging problem
  }
}

// A critic run-done with findings becomes a verdict event; a failed critic is retried once, then paged.
async function verdictFlow(stream, key, state) {
  const run = runOfKey(key);
  const events = eventsOf(stream);
  const ev = events.get(key) ?? {};
  const findings = ev.out ?? "";
  const verdictKey = `verdict:${run}`;
  // The session's own critic review is not the desk's to verdict: a session-driven run returns here with
  // no verdict event, no ack and no spawn — the run-done stays for when the session lets go.
  const firstQueued = events.get(`run:${run}:queued`) ?? {};
  const sd = sessionDriven(stream, typeof firstQueued.ticket === "string" ? firstQueued.ticket : null);
  if (sd.driven) return { stream, key, line: "", outcome: "session-driven", detail: sd.why };
  if (latestVerdict(events, run)) return { stream, key, line: verdictKey, outcome: "noop" };
  let text = null;
  try {
    text = fs.readFileSync(findings, "utf8");
  } catch {}
  if (typeof text === "string" && /^VERDICT:/m.test(text)) {
    if (DAEMON_DRY()) {
      dryBoardRoundLog(stream, events, run, text); // rehearsal: log the round a live run would record, run nothing
      return { stream, key, line: `verdict ${run}`, outcome: "verdict" };
    }
    const r = sub(["verdict", stream, run, "--findings", findings]);
    if (r.status !== 0) {
      dpage(stream, key, `verdict-failed ${r.err.trim().split(/\r?\n/)[0] ?? findings}`);
      return { stream, key, line: "", outcome: "paged" };
    }
    try {
      noteStream(stream, { next: `daemon: verdict recorded for ${run}` });
    } catch {}
    return { stream, key, line: (r.out.split(/\r?\n/).filter(Boolean)[0] ?? "").trim(), outcome: "verdict" };
  }
  // No usable findings: the critic failed. Retry once with the rest of the critic chain (CHAINS.critic minus the
  // failed agent), then page. The retry writes its own out, `findings-r<N>-alt.md`: under --stream oc-worker refuses
  // a used out (exit 2) and a run id that is already queued (exit 9), and the failed critic's run id is. An -alt run
  // is never retried again.
  const queued = events.get(`run:${run}:queued`) ?? {};
  const ticket = queued.ticket ? readTicket(queued.ticket) : null;
  // Same stream scoping as the ledger: one stream's critic retry must not consume another stream's retry
  // for the same-named run, nor page it on the strength of this stream's failures.
  const retryId = wakeId(stream, key);
  const isAlt = /-alt\.md$/.test(findings);
  const alt = findings && !isAlt ? findings.replace(/\.md$/, "-alt.md") : null;
  // The retry is already running or done: its own run-done carries the outcome (a verdict, or critic-failed since an
  // -alt is never retried). This run-done is settled — ack it so it leaves `unhandled`, and never page it again.
  if (alt && ticket && (events.has(`run:${runIdOf(alt)}:queued`) || events.has(`run:${runIdOf(alt)}:done`))) {
    try {
      appendAck(stream, key, `critic retry ${alt}`, { resolved: true, ticket: ticket.ticket });
    } catch {}
    return { stream, key, line: "", outcome: "noop" };
  }
  if ((state.retries[retryId] ?? 0) < 1 && ticket?.worktree && alt) {
    // The -alt target the board already hashed is not retried: re-reviewing it would overwrite the
    // hashed record. Page once and write nothing (no spawn, no verdict, no ack).
    const altHashed = findingsRecorded(ticket, alt);
    if (altHashed.hashed) {
      dpage(stream, key, `findings-hashed ${alt}`);
      return { stream, key, line: "", outcome: "findings-hashed", detail: altHashed.why };
    }
    // Build the retry chain from the stream's pool profile (auto = CHAINS.critic, claude = cc-critic
    // only, opencode = CHAINS.critic with cc never prepended), minus the failed run's agent. If the
    // profile chain is empty (e.g. cc-critic failed on a claude stream), page instead of hopping to
    // another harness. This check runs before the dry-run early return so a claude stream always
    // pages rather than hopping to OpenCode.
    const failed = (events.get(key) ?? {}).agent || null;
    let chain;
    const streamState = readStream(stream);
    const profile = streamState ? (streamState.pool_profile ?? "auto") : "auto";
    try {
      if (profile !== "auto") {
        chain = profileChain(profile, "critic").filter((a) => failed ? a !== failed : true);
      } else {
        chain = chainFor("critic");
        if (subscriptionFirst()) {
          const linked = criticReviewedRun(readAckLines(stream), events, ticket.ticket, path.resolve(findings));
          const done = events.get(`run:${linked}:done`);
          chain = paceChain("critic", chain, readPace(), profile, readCodexPace(), criticWriter(done?.out, done));
        }
        chain = chain.filter(a => a !== failed);
      }
    } catch {
      // An invalid pool_profile on the stream must not crash the desk: page instead.
      dpage(stream, key, `critic-retry-invalid-profile ${profile}`);
      return { stream, key, line: "", outcome: "paged" };
    }
    if (chain.length === 0) {
      dpage(stream, key, `critic-retry-no-agent ${profile}`);
      return { stream, key, line: "", outcome: "paged" };
    }
    state.retries[retryId] = (state.retries[retryId] ?? 0) + 1;
    writeDaemonState(state);
    if (DAEMON_DRY()) return { stream, key, line: "retry critic", outcome: "critic-retry" };
    const [retryAgent, ...retryFallback] = chain;
    detached(process.execPath, [OC_WORKER, "--agent", retryAgent, "--fallback", retryFallback.join(","), "--dir", ticket.worktree, "--prompt", promptFor(ticket, findings), "--out", alt, "--stream", stream]);
    if (!(await awaitQueued(stream, runIdOf(alt)))) {
      dpage(stream, key, `critic-spawn-failed ${alt} (critic retry: no queued event in 30s — check oc-worker)`);
      return { stream, key, line: "", outcome: "paged" };
    }
    try {
      appendAck(stream, key, `critic retry ${alt}`, { resolved: true, ticket: ticket.ticket });
    } catch {}
    return { stream, key, line: "retry critic", outcome: "critic-retry" };
  }
  dpage(stream, key, `critic-failed ${findings || "(no findings)"}`);
  return { stream, key, line: "", outcome: "paged" };
}

const promptFor = (ticket, findings) => {
  const runDir = path.dirname(ticket.mandate);
  const m = /findings-r(\d+)\.md$/.exec(path.basename(findings));
  return path.join(runDir, `critic-prompt-r${m ? m[1] : 1}.md`);
};

// A fallback can change the writer after the queued event. Prefer the completed receipt.
export function criticWriter(out, done) {
  try {
    if (!out) return done?.agent;
    const { agent } = JSON.parse(fs.readFileSync(out + ".receipt.json", "utf8"));
    if (isWorkerAgent(agent)) return agent;
  } catch {}
  return isWorkerAgent(done?.agent) ? done.agent : undefined;
}

async function doCritic(stream, key, events, ticketPath, out, findings, round) {
  const ticket = readTicket(ticketPath);
  if (!ticket?.mandate || !ticket.worktree) {
    dpage(stream, key, `no-ticket ${ticketPath}`);
    return { stream, key, line: "", outcome: "paged" };
  }
  const final = boardFinalOf(ticket);
  logBoardDecision(stream, key, final);
  if (final.final) return { stream, key, line: "", outcome: "board-final", detail: final.why };
  // Findings-hashed: the board already recorded this exact findings file. Neither the scope-fence
  // write below nor the critic launch may touch it. Page once and write nothing.
  const hashed = findingsRecorded(ticket, findings);
  if (hashed.hashed) {
    dpage(stream, key, `findings-hashed ${findings}`);
    return { stream, key, line: "", outcome: "findings-hashed", detail: hashed.why };
  }
  // Scope fence: a worker whose diff leaves the ticket's `--scope` (or touches
  // the deny list) never gets a critic. Synthetic CHANGES_REQUESTED findings go
  // straight back to the worker, saving a paid critic call on a diff that cannot
  // merge; the existing CHANGES_REQUESTED path then resumes the worker.
  const fenceIn = scopeInputs(ticket, ticket.ticket);
  if (fenceIn) {
    let head = null;
    try {
      head = git(ticket.worktree, ["rev-parse", "HEAD"]).trim();
    } catch {}
    if (head) {
      const fence = checkScope({ repo: ticket.worktree, base: fenceIn.base, sha: head, scope: fenceIn.scope, baseRef: fenceIn.baseRef ?? undefined });
      const from = fence.from || fenceIn.base;
      // The verdict event carries every out-of-scope and denied path it named, sorted and de-duplicated,
      // so decideStep can spot the fence rejecting the same path set twice in a row (a scope-loop).
      const fenced_paths = [...new Set([...fence.outOfScope, ...fence.denied])].sort();
      const reasons = [];
      for (const p of fence.outOfScope) reasons.push(`out of scope: ${p} — revert this file to ${from}`);
      for (const p of fence.denied) reasons.push(`denied path: ${p} — revert this file to ${from}`);
      // A diff that cannot be computed names no path: fail closed to the owner rather than write an empty
      // findings file that would resume the worker with nothing to fix.
      if (!fence.ok && !reasons.length) {
        dpage(stream, key, `scope-check-failed ${fence.from || fenceIn.base}..${head} in ${ticket.worktree}`);
        return { stream, key, line: "", outcome: "paged" };
      }
      if (reasons.length) {
        // A dry run makes no durable write: no findings file, no verdict event.
        if (DAEMON_DRY()) return { stream, key, line: `critic r${round} -> ${findings}`, outcome: "critic" };
        const runDir = path.dirname(ticket.mandate);
        const findingsText = ["VERDICT: CHANGES_REQUESTED", "", "BLAST RADIUS:"];
        for (const r of reasons) findingsText.push(`- ${r}`);
        findingsText.push("", "TOKEN SURFACE:", "- ok — no token judgment: the scope fence sent the diff back");
        findingsText.push("", ...reasons.map((r, i) => `${i + 1}. ${r}`));
        try {
          fs.mkdirSync(runDir, { recursive: true });
          fs.writeFileSync(findings, findingsText.join("\n") + "\n");
        } catch (e) {
          dpage(stream, key, `scope-findings-failed ${e.message}`);
          return { stream, key, line: "", outcome: "paged" };
        }
        // Record the verdict so the existing CHANGES_REQUESTED path resumes the worker on the next poll.
        try {
          appendEvent(stream, { key: `verdict:${runOfKey(key)}`, kind: "verdict", run: runOfKey(key), effective: "CHANGES_REQUESTED", findings, reviewed_sha: head, fenced_paths, at: new Date().toISOString() });
        } catch {}
        return { stream, key, line: `critic r${round}`, outcome: "critic" };
      }
    }
  }
  const crun = runIdOf(findings);
  if (events.has(`run:${crun}:queued`) || events.has(`run:${crun}:done`)) {
    // Queued or done with no verdict yet is a genuine replay; a judged slot means decideStep named a taken one.
    const judged = events.has(`verdict:${crun}`) || [...events.values()].some((e) => e.kind === "verdict" && typeof e.findings === "string" && baseFindings(e.findings) === baseFindings(findings));
    if (!judged) return { stream, key, line: "", outcome: "critic-inflight" };
    dpage(stream, key, `critic-slot-taken ${findings}`);
    return { stream, key, line: "", outcome: "paged" };
  }
  const runDir = path.dirname(ticket.mandate);
  const prompt = path.join(runDir, `critic-prompt-r${round}.md`);
  const lines = [`Mandate: ${ticket.mandate}`, `Worktree: ${ticket.worktree}`, `Base: ${ticket.base ?? ""}`, `Report: ${ticket.report ?? ""}`, `Round: ${round}`];
  if (round > 1) lines.push(`Previous findings: ${path.join(runDir, `findings-r${round - 1}.md`)}`);
  if (DAEMON_DRY()) return { stream, key, line: `critic r${round} -> ${findings}`, outcome: "critic" };
  try {
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(prompt, lines.join("\n") + "\n");
  } catch (e) {
    dpage(stream, key, `critic-prompt-failed ${e.message}`);
    return { stream, key, line: "", outcome: "paged" };
  }
  // --stream: oc-worker writes this run's `queued` and `run-done` events to the stream. Without it (a19c2e87 to
  // 2026-11-24) awaitQueued below never saw a queued event and paged critic-spawn-failed for a running critic, and the
  // finished critic's verdict never reached the desk.
  const writer = criticWriter(out, events.get(key));
  detached(process.execPath, [OC_WORKER, "--role", "critic", ...(writer ? ["--writer", writer] : []), "--dir", ticket.worktree, "--prompt", prompt, "--out", findings, "--stream", stream]);
  const started = await awaitQueued(stream, crun);
  if (!started) {
    dpage(stream, key, `critic-spawn-failed ${findings} (no queued event in 30s — check oc-worker)`);
    return { stream, key, line: "", outcome: "paged" };
  }
  try {
    noteStream(stream, { next: `daemon: critic r${round} spawned for ${runOfKey(key)}` });
  } catch {}
  return { stream, key, line: `critic r${round}`, outcome: "critic" };
}

// A detached spawn is fire-and-forget (stdio ignored): a child that dies instantly
// (bad binary, dead pool, bad argv) leaves no trace. Confirm the run actually
// started by watching for its `queued` event; otherwise page instead of claiming success.
async function awaitQueued(stream, run, timeoutMs = Number(process.env.ORCH_AWAIT_QUEUED_MS) || 30000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (eventsOf(stream).has(`run:${run}:queued`)) return true;
    } catch {}
    if (Date.now() >= end) return false;
    await asleep(500);
  }
}

// The resume line is re-derived by step, so the daemon only spawns what is not already queued (no duplicates even
// when the ack replays before oc-worker writes its queued event).
async function doResume(stream, key, events, cmd) {
  const resumeTicket = resumeTicketPath(cmd);
  const resumeFinal = resumeTicket ? boardFinalOf(readTicket(resumeTicket)) : { final: false, why: "" };
  logBoardDecision(stream, key, resumeFinal);
  if (resumeFinal.final) return { stream, key, line: "", outcome: "board-final", detail: resumeFinal.why };
  const m = /--out ([\s\S]+) --session /.exec(cmd);
  let rrun = null;
  if (m) {
    rrun = runIdOf(m[1]);
    const legacy = path.basename(m[1], path.extname(m[1]));
    if (events.has(`run:${rrun}:queued`) || events.has(`run:${legacy}:queued`)) return { stream, key, line: "", outcome: "resume-inflight" };
  }
  if (DAEMON_DRY()) return { stream, key, line: cmd, outcome: "resume" };
  const tokens = tokenize(cmd);
  if (tokens[0] !== "node" || tokens.length < 2) {
    dpage(stream, key, `resume-unparseable ${cmd.slice(0, 120)}`);
    return { stream, key, line: "", outcome: "paged" };
  }
  detached(process.execPath, tokens.slice(1));
  if (rrun && !(await awaitQueued(stream, rrun))) {
    dpage(stream, key, `resume-spawn-failed ${rrun} (no queued event in 30s — check oc-worker)`);
    return { stream, key, line: "", outcome: "paged" };
  }
  try {
    noteStream(stream, { next: `daemon: resumed ${runOfKey(key)}` });
  } catch {}
  return { stream, key, line: cmd, outcome: "resume" };
}

// The merge path from frood-desk.md, executed: board verify, ff-only into the Frood repo, then
// install + check + wt-finish. A ticket with a board file merges only when the board verifies ready
// at the sha the merge would land; otherwise the desk pages `merge-needs-board` and merges, installs
// and removes nothing — the worktree stays for signoff -> gates -> ready by hand. The desk never runs
// `board gates` itself: a make check gate takes 20+ min and would block the daemon loop.
// Anything else (train repos, non-ff, a FAIL) pages the owner — the daemon never merges what a session would not.
// `queueMergeFor(id)`: the merge mode the newest start-queue row for a ticket requests.
//   queue file absent or no row for id → null;
//   newest row has merge === "ff" exactly → "ff";
//   any other merge value (missing, empty, misspelt) → "train";
//   read or parse error of an existing file → "train" (fail closed).
export function queueMergeFor(id) {
  if (!id) return null;
  let raw;
  try { raw = fs.readFileSync(startQueueFile(), "utf8"); } catch (e) {
    if (e.code === "ENOENT") return null; // absent file -> null
    return "train"; // unreadable existing file -> train (fail closed)
  }
  let q;
  try { q = JSON.parse(raw); } catch { return "train"; } // corrupt existing file -> train (fail closed)
  if (!q || !Array.isArray(q.rows)) return "train"; // parses but is not a queue -> train (fail closed)
  let latest = null;
  for (const r of q.rows) if (r.ticket === id) latest = r; // last in file order
  if (!latest) return null;
  if (latest.merge === "ff") return "ff";
  return "train";
}

function doMerge(stream, key, ticketPath, sha) {
  const run = runOfKey(key);
  if (DAEMON_DRY()) return { stream, key, line: `merge ${run}`, outcome: "merge" };
  const ticket = readTicket(ticketPath);
  // Second guard (the step-time check is the first): a diff touching guarded_paths/egm_paths without a live
  // senior or human signoff at the sha is never merged — page `merge-guarded <path>` instead. Only ff tickets
  // are checked: train tickets still page `merge-train` below, unchanged.
  if (ticket && ticket.merge === "ff") {
    const g = guardedDiff(ticket, boardTicketFor(ticket), sha);
    if (g.guardedCheck !== "ok" || (g.guarded && !g.guardedSigned)) {
      dpage(stream, key, `merge-guarded ${g.guarded ?? "check-unavailable"} ${run}`);
      return { stream, key, line: "", outcome: "paged" };
    }
  }
  const mc = sub(["merge-check", stream, run]);
  if (mc.status !== 0) {
    dpage(stream, key, `merge-check ${(mc.out.split(/\r?\n/).filter(Boolean)[0] ?? "FAIL").trim()} ${run}`);
    return { stream, key, line: "", outcome: "paged" };
  }
  if (!ticket || ticket.merge !== "ff" || queueMergeFor(ticket.ticket) === "train" || !isDeskRepo(ticket.repo, process.env.ORCH_DESK_REPO_ROOT || REPO_ROOT)) {
    dpage(stream, key, `merge-train ${ticket?.branch ?? ticketPath} (${ticket?.repo ?? "unknown repo"})`);
    return { stream, key, line: "", outcome: "paged" };
  }
  // Board gate before the merge: a ticket with a board file merges only when `board verify` passes
  // at the sha the merge would land — the verdict's reviewed sha, or the branch HEAD when merge-check
  // accepted a patch-identical rebase. Otherwise page `merge-needs-board <stage> <run>` and merge,
  // install and remove nothing. Tickets without a board file merge as before. The desk never runs
  // `board gates` itself (a make check gate takes 20+ min and would block the daemon loop).
  const gateTicket = boardTicketFor(ticket);
  if (gateTicket) {
    let landing = sha;
    try {
      const head = execFileSync("git", ["-C", ticket.worktree, "rev-parse", "HEAD"], { encoding: "utf8", timeout: GIT_TIMEOUT_MS }).trim();
      if (head) landing = head;
    } catch {}
    const slug = typeof ticket.ticket === "string" && ticket.ticket ? ticket.ticket : "";
    // ORCH_BOARD_BIN at call time (like shipAndPush below), so tests can stub the verify call; the
    // default is this checkout's board.mjs, exactly as the design names it.
    const boardBin = process.env.ORCH_BOARD_BIN || path.join(REPO_ROOT, "bin", "board.mjs");
    const v = spawnSync(process.execPath, [boardBin, "verify", slug, "--sha", landing], { encoding: "utf8", timeout: 30000, cwd: ticket.repo });
    if (v.status !== 0) {
      const stage = typeof gateTicket.stage === "string" && gateTicket.stage ? gateTicket.stage : "unknown";
      const owner = gateTicket.assignment && typeof gateTicket.assignment.owner === "string" && gateTicket.assignment.owner ? gateTicket.assignment.owner : stream;
      dpage(stream, key, `merge-needs-board ${stage} ${run} (board not ready at ${String(landing).slice(0, 12)}: run board.mjs signoff ${slug} --by critic --owner ${owner}, board.mjs gates ${slug} --owner ${owner}, board.mjs ready ${slug} --owner ${owner}, then desk.mjs step ${stream} ${key} --by cc to merge)`);
      return { stream, key, line: "", outcome: "paged" };
    }
  }
  // ORCH_DESK_BIN_DIR stands in for this checkout's bin/ in tests, so the merge chain's install and
  // wt-finish spawns can be stubbed; production leaves it unset and runs the real scripts.
  const deskBin = process.env.ORCH_DESK_BIN_DIR || path.join(REPO_ROOT, "bin");
  const step2 = (cmd, args, what, timeoutMs) => {
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs });
    if (r.status !== 0) {
      // stderr and stdout are never both set: wt-finish prints its FAIL line on stdout, so `??`
      // kept the empty stderr and paged a bare `<what>-failed`. First non-empty wins, then the
      // spawn error when the command could not start at all.
      const detail = String(r.stderr || r.stdout || (r.error && r.error.message) || "").trim().split(/\r?\n/)[0] || "";
      dpage(stream, key, `${what}-failed ${detail.slice(0, 160)}`);
      return false;
    }
    return true;
  };
  if (!step2("git", ["-C", ticket.repo, "merge", "--ff-only", ticket.branch], "merge", 120000)) return { stream, key, line: "", outcome: "paged" };
  if (!step2(process.execPath, [path.join(deskBin, "install.mjs")], "install", 300000)) return { stream, key, line: "", outcome: "paged" };
  if (!step2(process.execPath, [path.join(deskBin, "install.mjs"), "--check"], "install-check", 300000)) return { stream, key, line: "", outcome: "paged" };
  if (!step2(process.execPath, [path.join(deskBin, "wt-finish.mjs"), ticket.worktree, "--delete-branch"], "wt-finish", 120000)) return { stream, key, line: "", outcome: "paged" };
  // Record the merged ack BEFORE ship and push, so a later poll never re-enters doMerge.
  try {
    appendAck(stream, key, `merged ${sha}`, { resolved: true, ticket: ticket.ticket });
    noteStream(stream, { next: `daemon: merged ${ticket.branch} as ${sha}` });
  } catch {}
  return shipAndPush(ticket, sha, stream, key);
}

// Ship the merged sha on the board, then push under auto_push. Ship/push results go in noteStream;
// a failure pages once (dpage is once per key) and is never retried. The merge itself is never undone.
export function shipAndPush(ticket, sha, stream, key) {
  const boardT = boardTicketFor(ticket);
  const stage = boardT && typeof boardT.stage === "string" ? boardT.stage : null;
  if (stage !== "ready") {
    try { noteStream(stream, { next: `daemon: not shipped: board stage ${stage ?? "unknown"}` }); } catch {}
    return { stream, key, line: `merged ${sha}`, outcome: "merged" };
  }
  const boardBin = process.env.ORCH_BOARD_BIN || path.join(REPO_ROOT, "bin", "board.mjs");
  const boardId = typeof boardT.id === "string" && boardT.id ? boardT.id : (typeof ticket.ticket === "string" ? ticket.ticket : "");
  const ship = spawnSync(process.execPath, [boardBin, "shipped", boardId, "--sha", sha], {
    encoding: "utf8", timeout: 120000, cwd: ticket.repo,
  });
  if (ship.status !== 0) {
    // stderr and stdout are never both set (see doMerge's step2): first non-empty wins, then the
    // spawn error, so the page carries the reason. A distinct outcome so the completion wake-up does
    // not report "merged by the desk — nothing left to do" when shipping failed (EGM C).
    const firstLine = String(ship.stderr || ship.stdout || ship.error?.message || "").split(/\r?\n/).find((l) => l.trim()) ?? `exit ${ship.status}`;
    dpage(stream, key, `shipped-failed ${firstLine}`);
    return { stream, key, line: `merged ${sha}`, outcome: "merged-ship-failed" };
  }
  try { noteStream(stream, { next: `daemon: shipped ${ticket.branch} as ${sha}` }); } catch {}
  // auto_push: anything but "false" is on; unreadable is on.
  let autoPush = true;
  try {
    const s = spawnSync(process.execPath, [path.join(REPO_ROOT, "bin", "settings.mjs"), "get", "auto_push"], { encoding: "utf8", timeout: 10000 });
    autoPush = String(s.stdout ?? "").trim() !== "false";
  } catch {}
  if (!autoPush) {
    try { noteStream(stream, { next: `daemon: merged ${sha} (not pushed: auto_push false)` }); } catch {}
    return { stream, key, line: `merged ${sha} (not pushed: auto_push false)`, outcome: "merged" };
  }
  // Push guard: only push when HEAD's branch is the adapter base's last segment.
  let branch = null;
  try { branch = String(execFileSync("git", ["-C", ticket.repo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", timeout: 10000 })).trim(); } catch {}
  let baseLast = null;
  try {
    const adapter = JSON.parse(fs.readFileSync(path.join(ticket.repo, ".opencode", "board", "adapter.json"), "utf8"));
    if (typeof adapter.base === "string" && adapter.base) baseLast = adapter.base.split("/").pop();
  } catch {}
  if (branch === null || branch !== baseLast) {
    dpage(stream, key, `push-skipped-branch ${branch ?? "unknown"}`);
    return { stream, key, line: `merged ${sha}`, outcome: "merged-push-failed" };
  }
  const push = spawnSync("git", ["-C", ticket.repo, "push"], { encoding: "utf8", timeout: 120000 });
  if (push.status !== 0) {
    const first300 = String(push.stderr ?? push.stdout ?? push.error?.message ?? "").slice(0, 300);
    dpage(stream, key, `push-failed ${first300}`);
    return { stream, key, line: `merged ${sha}`, outcome: "merged-push-failed" };
  }
  return { stream, key, line: `merged ${sha}`, outcome: "merged" };
}

// One poll + act iteration. Pure driver for the daemon loop; also the unit-test seam (no lock, no sleep).
// The digest flush runs in a finally so a throwing handler cannot skip it.
export async function driveOnce(ctx, opts = {}) {
  const handled = [];
  const lines = [];
  poll({ by: opts.by, interval: opts.interval ?? DEFAULT_INTERVAL_S, lastPoll: ctx.lastPoll ?? null, printed: ctx.printed ?? new Set(), out: (l) => lines.push(l), err: () => {} });
  ctx.lastPoll = Date.now();
  tickDesktop = desktopNotify();
  try {
    for (const line of lines) {
      const m = /^EVENT (\S+) (\S+) (\S+)/.exec(line);
      if (m) handled.push(await handleEvent(m[1], m[2], opts.by));
    }
    if (!opts.skipVerdicts) await sweepVerdicts(opts);
    try {
      sweepDriven();
    } catch {}
    sweepOrphans();
    try { sweepMergeBoardReady(); } catch {} // resolve verdict keys whose board is ready/shipped
    try { await sweepStartQueue(ctx); } catch {} // never throws out of the tick
    try { sweepAutoTrain(ctx); } catch (e) { console.error("auto-train:", e.message); }
    try { sweepRepage(); } catch (e) { console.error("repage:", e.message); }
    sweepZombies(ctx); // throttled; never throws
    try { sweepForeignErrors(opts.by); } catch {}
    return handled;
  } finally {
    if (digestEnabled && (!opts.token || readOwner()?.token === opts.token)) {
      try { flushDigestQueue(opts.firstTick); } catch (e) { console.error("daemon: digest flush failed", e.message); }
    }
    tickDesktop = undefined;
    writeStatus(); // status.json: daemon-written once per tick, never throws out of the tick
  }
}

// Critic completions become verdicts without waiting for their own EVENT turn (their run-done is never stepped).
async function sweepVerdicts(opts = {}) {
  const state = readDaemonState();
  for (const s of listStreams(Date.now())) {
    if (s.status !== "active") continue;
    if (codexStream(s)) continue;
    if (opts.by && s.held_by && s.held_by !== opts.by) continue;
    let events;
    try {
      events = eventsOf(s.name);
    } catch {
      continue;
    }
    for (const [k, ev] of events) {
      if (ev.kind !== "run-done" || !isCriticAgent(ev.agent)) continue;
      const vkey = `verdict:${ev.run}`;
      if (!ev.run || events.has(vkey)) continue;
      // A session-driven run's critic run-done is the session's own review: never a desk verdict.
      const q = events.get(`run:${ev.run}:queued`);
      if (!q?.ticket && codexRun(events, ev.run)) continue;
      if (sessionDriven(s.name, q && typeof q.ticket === "string" ? q.ticket : null).driven) continue;
      await verdictFlow(s.name, k, state);
    }
  }
}

const asleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The headless loop: hold the lock, drive events, release on fence/stop. Exits 0 when someone else owns the lock.
async function daemonRun(by, interval, token) {
  let stopping = false;
  let firstTick = true;
  setDigestEnabled(true); // only the daemon queues digest-class mail (EGM F)
  process.on("SIGTERM", () => {
    stopping = true;
  });
  process.on("SIGINT", () => {
    stopping = true;
  });
  const ctx = { lastPoll: null, printed: new Set() };
  for (;;) {
    const owner = readOwner();
    if (!owner || owner.token !== token) return 0; // fenced: someone else owns the lock now
    writeOwner(token, nowMs(), by, { kind: "daemon", session: null, log: daemonLogFile() });
    try {
      await driveOnce(ctx, { by, interval, firstTick, token });
    } catch (e) {
      console.error(`daemon: poll failed: ${e.message}`);
    }
    firstTick = false;
    for (let i = 0; i < interval * 2 && !stopping; i++) await asleep(500);
    if (stopping) break;
  }
  try {
    if (readOwner()?.token === token) {
      try { flushQueue(false, "holders"); } catch {}
      if (readOwner()?.token === token) fs.rmSync(lockPath(), { recursive: true, force: true });
    }
  } catch {}
  setDigestEnabled(false);
  return 0;
}

// Escalations the owner has not resolved yet (resolved acks clear them from `status`).
// Rows whose board ticket is `closed`/`shipped` are dropped too — the same filter `openEscalations`
// applies — so a shipped ticket's page stops showing up in `daemon status`.
export function pendingEscalations() {
  let rows = [];
  try {
    rows = fs.readFileSync(daemonEscFile(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
  return rows.filter((e) => {
    try {
      if (String(e.key).startsWith("child:")) return false;
      if (readAckLines(e.stream).some((l) => l.key === e.key && l.resolved)) return false;
      const s = readStream(e.stream);
      if (!s && prunedStream(e.stream)) return false;
      const repo = typeof s?.repo === "string" && s.repo ? s.repo : repoFromPlan(s?.plan);
      if (ticketResolved(e.key, repo)) return false;
      return true;
    } catch {
      return true;
    }
  });
}

// ORCH_DAEMON_WAIT_POLL_S: how long a waiting `_run --wait-lock` sleeps between lock retries (default 60).
const waitPollS = () => {
  const n = Number(process.env.ORCH_DAEMON_WAIT_POLL_S);
  return Number.isFinite(n) && n > 0 ? n : 60;
};

// Wait for a live owner's lock instead of exiting 3. Retries takeLock until it succeeds (the owner
// is gone or stale by the existing stale-owner rules); any other refusal returns at once, so a
// genuine refusal still exits non-zero and the unit's RestartPreventExitStatus=3 keeps working.
// Logs one line per owner pid. SIGTERM/SIGINT exits 0 at once. Never passes --takeover: a live
// hand-started desk is never fenced by the unit.
async function waitForLock(interval, by) {
  let stopping = false;
  const onSig = () => {
    stopping = true;
  };
  process.on("SIGTERM", onSig);
  process.on("SIGINT", onSig);
  try {
    let loggedPid = null;
    for (;;) {
      const owner = readOwner();
      const got = await takeLock(interval, false, by, { kind: "daemon", session: null, log: daemonLogFile() });
      if (got.token) return got;
      if (got.code !== 3) return got;
      if (stopping) return { stopped: true };
      const pid = owner?.pid ?? null;
      if (pid !== null && pid !== loggedPid) {
        loggedPid = pid;
        const who = [owner?.by ? `by ${owner.by}` : null, owner?.session ? `session ${owner.session}` : null].filter(Boolean).join(", ");
        console.error(`desk daemon: lock held by pid ${pid}${who ? ` (${who})` : ""} — waiting to take over`);
      }
      // Interruptible sleep: a stop signal exits 0 at once instead of sleeping out the poll.
      const end = Date.now() + waitPollS() * 1000;
      while (Date.now() < end) {
        if (stopping) return { stopped: true };
        await asleep(200);
      }
    }
  } finally {
    process.removeListener("SIGTERM", onSig);
    process.removeListener("SIGINT", onSig);
  }
}

async function cmdDaemon(opts) {
  const [sub2] = opts.args ?? [];
  if (sub2 === "auto-train") {
    const target = trainRepo();
    if (!opts.trainRepo || opts.args.length !== 1 ||
        (opts.trainRepo !== target.slug && path.resolve(opts.trainRepo) !== target.repo)) {
      console.error("usage: desk.mjs daemon auto-train --pause|--resume " + target.slug);
      return 2;
    }
    const state = readDaemonState();
    if (opts.pause) state.autoTrainPaused[target.slug] ||= true;
    else delete state.autoTrainPaused[target.slug];
    writeDaemonState(state);
    console.log("auto-train", target.slug, trainStatus(target, state));
    return 0;
  }
  if (opts.interval !== undefined && !(opts.interval > 0)) {
    console.error("desk: --interval must be a positive number of seconds");
    return 2;
  }
  if (opts.by !== undefined && !BY.has(opts.by)) {
    console.error(`desk: --by must be cc or oc`);
    return 2;
  }
  const interval = opts.interval ?? DEFAULT_INTERVAL_S;
  if (sub2 === "_run") {
    // Internal: the detached child. Takes the lock as a daemon and never returns until fenced or signalled.
    // With --wait-lock (the systemd unit) a live owner makes _run wait and retry instead of exiting 3, so
    // the unit stays up and takes over when that owner exits. Never uses --takeover in the wait path.
    let got = await takeLock(interval, opts.takeover, opts.by, { kind: "daemon", session: null, log: daemonLogFile() });
    if (got.code === 3 && opts.waitLock) {
      const waited = await waitForLock(interval, opts.by);
      if (waited.stopped) return 0;
      got = waited;
    }
    if (got.code) {
      console.error(got.msg);
      return got.code;
    }
    return daemonRun(opts.by, interval, got.token);
  }
  if (sub2 === "start") {
    fs.mkdirSync(daemonDir(), { recursive: true });
    const logFd = fs.openSync(daemonLogFile(), "a");
    // Scope the --wait-lock timeout decision to lines this start's own child writes after this point.
    const logSizeBefore = daemonSize();
    const child = spawn(process.execPath, [SELF_BIN, "daemon", "_run", ...(opts.by ? ["--by", opts.by] : []), "--interval", String(interval), ...(opts.takeover ? ["--takeover"] : []), ...(opts.waitLock ? ["--wait-lock"] : [])], {
      detached: process.platform !== "win32",
      stdio: ["ignore", logFd, logFd],
      windowsHide: true,
    });
    child.unref();
    let code = null;
    child.once("exit", (c) => {
      code = c;
    });
    const logTail = () => {
      try {
        return fs.readFileSync(daemonLogFile(), "utf8").trim().split(/\r?\n/).slice(-5).join("\n");
      } catch {
        return "";
      }
    };
    const end = Date.now() + startWaitMs();
    for (;;) {
      const owner = readOwner();
      if (owner?.pid === child.pid) {
        console.log(`daemon started pid=${child.pid} log=${daemonLogFile()}`);
        return 0;
      }
      if (code !== null) {
        const tail = logTail(); // the child names its reason in the log: surface it, don't make the operator hunt
        if (tail) console.error(tail);
        return code ?? 2;
      }
      try {
        process.kill(child.pid, 0);
      } catch {
        return 2; // child died before taking the lock: the log tail names the reason
      }
      if (Date.now() > end) {
        // The child is alive here (a dead child returned 2 above).
        if (opts.waitLock) {
          const owner = daemonWaitingOwner(logSizeBefore);
          if (owner !== null) {
            console.log(`daemon waiting for lock pid=${child.pid} owner=${owner} log=${daemonLogFile()}`);
            return 0;
          }
          // Slow-to-boot rather than waiting: surface the tail so an operator can tell the two apart.
          console.log(`daemon still starting pid=${child.pid} log=${daemonLogFile()}`);
          const tail = logTail();
          if (tail) console.error(tail);
          return 0;
        }
        console.error(`desk: daemon did not take the lock in 10s (log: ${daemonLogFile()})`);
        return 2;
      }
      await asleep(200);
    }
  }
  if (sub2 === "stop") {
    const owner = readOwner();
    if (!owner) {
      console.log("daemon: not running (no lock)");
      return 0;
    }
    const live = runIsLive({ pid: owner.pid, pid_start: owner.pid_start ?? null });
    if ((owner.kind ?? "session") !== "daemon") {
      if (live) {
        console.error(`${lockHeldMsg(owner)} — not a daemon, refusing to stop`);
        return 3;
      }
      fs.rmSync(lockPath(), { recursive: true, force: true });
      console.log(`daemon: cleared stale session lock (pid ${owner.pid})`);
      return 0;
    }
    if (!live) {
      fs.rmSync(lockPath(), { recursive: true, force: true });
      console.log(`daemon: cleared dead daemon lock (pid ${owner.pid})`);
      return 0;
    }
    try {
      process.kill(owner.pid, "SIGTERM");
    } catch {
      fs.rmSync(lockPath(), { recursive: true, force: true });
      return 0;
    }
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      const o = readOwner();
      if (!o || !runIsLive({ pid: owner.pid, pid_start: owner.pid_start ?? null })) {
        if (o?.token === owner.token) fs.rmSync(lockPath(), { recursive: true, force: true });
        console.log(`daemon: stopped pid ${owner.pid}`);
        return 0;
      }
      await asleep(300);
    }
    console.error(`daemon: pid ${owner.pid} did not exit in 15s`);
    return 1;
  }
  if (sub2 === "status") {
    const info = watchInfo();
    console.log(watchLine(info));
    printTrainStatus();
    const pending = pendingEscalations();
    console.log(pending.length ? `escalations pending: ${pending.length}` : "escalations pending: 0");
    for (const e of pending.slice(-5)) console.log(`  ${e.at} ${e.stream} ${e.key} ${e.reason}`);
    return 0;
  }
  console.error("usage: desk.mjs daemon start [--interval 30] [--by cc|oc] [--takeover] [--wait-lock] | daemon _run [--wait-lock] | daemon stop | daemon status");
  return 2;
}

// ---------------------------------------------------------------- models (orchestrator desk model availability)

// The Orchestration Desk role chain, in preference order (paid first, then free).
// Agent → model pins come from ~/.config/opencode/agents/<agent>.md frontmatter.
const DESK_CHAIN = [
  { agent: "orchestrator", tier: "paid (Go)" },
  { agent: "orchestrator-free", tier: "free (Zen)" },
];

// Free-only fallback models (Nvidia free-only provider, per providers.json allowlist).
// These are not pinned to desk agents but are available for the user to switch into
// when every desk-chain model is down. IDs must match the live `opencode models` catalog.
const FREE_FALLBACKS = [
  "nvidia/deepseek-ai/deepseek-v4.1-flash",
  "nvidia/openai/gpt-oss-20b",
  "nvidia/minimaxai/minimax-m3.1-flash",
  "nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b",
];

function modelStatus(model) {
  if (!model) return { ok: false, text: "unpinned (no model in agent frontmatter)" };
  const down = isDown(model);
  if (down) return { ok: false, text: `DOWN (${down.reason}, until ${down.until})` };
  if (!modelAllowed(model)) return { ok: false, text: `BLOCKED (${policyReason(model)})` };
  return { ok: true, text: "available" };
}

function cmdModels() {
  let bestPaid = null;
  let bestFreeAgent = null;
  console.log("Orchestration Desk model availability:");
  for (const { agent, tier } of DESK_CHAIN) {
    const model = agentModel(agent);
    const st = modelStatus(model);
    const mark = st.ok ? "  " : "✗ ";
    console.log(`${mark}${agent} → ${model ?? "(unpinned)"} [${tier}]: ${st.text}`);
    if (st.ok) {
      if (tier.startsWith("paid") && !bestPaid) bestPaid = { agent, model };
      if (!bestFreeAgent) bestFreeAgent = { agent, model };
    }
  }

  // Graceful degradation: scan free fallback models (Nvidia etc.) when the desk chain is all down.
  console.log("");
  console.log("Free fallback models (degradation targets when desk chain is down):");
  let bestFreeModel = null;
  for (const model of FREE_FALLBACKS) {
    const st = modelStatus(model);
    const mark = st.ok ? "  " : "✗ ";
    console.log(`${mark}${model} [free (Nvidia)]: ${st.text}`);
    if (st.ok && !bestFreeModel) bestFreeModel = model;
  }

  console.log("");
  if (bestPaid) {
    console.log(`Recommendation: switch the Orchestration Desk agent to ${bestPaid.model} (${bestPaid.agent}) — first available paid model.`);
  } else if (bestFreeModel) {
    console.log(`Recommendation: all desk-chain models are down. Switch to ${bestFreeModel} (free Nvidia) for graceful degradation — tickets end READY — human/senior review required.`);
  } else if (bestFreeAgent) {
    console.log(`Recommendation: switch the Orchestration Desk agent to ${bestFreeAgent.model} (${bestFreeAgent.agent}) — first available free model (tickets end READY — human/senior review required).`);
  } else {
    console.log("No Orchestration Desk model is available right now — all pools are down. Wait for pool-health entries to expire, then rerun `desk models`. `bin/router-health.mjs --probe` re-checks whether a pinned model is back.");
  }
  return 0;
}

// ---------------------------------------------------------------- main

function parse(argv, { allowArgs = false, cmd = null } = {}) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--json") opts.json = true;
    else if (k === "--events") opts.events = true;
    else if (k === "--once") opts.once = true;
    else if (k === "--watch") opts.watch = true;
    else if (k === "--takeover") opts.takeover = true;
    else if (k === "--wait-lock") opts.waitLock = true;
    else if (cmd === "daemon" && (k === "--pause" || k === "--resume")) {
      if (opts.pause !== undefined) throw new Error("choose --pause or --resume");
      opts.pause = k === "--pause";
      opts.trainRepo = argv[++i];
    }
    else if (k === "--interval") opts.interval = Number(argv[++i]);
    else if (k === "--by") opts.by = argv[++i];
    else if (k === "--until-event") opts.untilEvent = Number(argv[++i]);
    else if (allowArgs && k === "--findings") opts.findings = argv[++i];
    else if (allowArgs && cmd === "resolve" && k === "--note") opts.note = argv[++i];
    else if (cmd === "enqueue" && k === "--stream") opts.stream = argv[++i];
    else if (cmd === "seat" && k === "--force") opts.force = true;
    else if (cmd === "seat" && ["--repo", "--session", "--parent"].includes(k)) {
      if (!argv[i+1] || argv[i+1].startsWith("--")) throw Error("missing value for " + k);
      opts[k.slice(2)] = argv[++i];
    }
    else if (cmd === "enqueue" && k === "--repo") opts.repo = argv[++i];
    else if (cmd === "enqueue" && k === "--role") opts.role = argv[++i];
    else if (cmd === "enqueue" && k === "--notify") opts.notify = argv[++i];
    else if (cmd === "enqueue" && k === "--merge") opts.merge = argv[++i];
    else if (allowArgs && !k.startsWith("--")) (opts.args ??= []).push(k);
    else throw new Error(`unknown flag ${k}`);
  }
  return opts;
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === "--help" || cmd === "-h") {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split(/\r?\n/).slice(1).filter((l) => l.startsWith("//")).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
    return 0;
  }
  try {
    migrate(); // fold a legacy handoff.json into stream "default" (idempotent; a failure never fails a status)
  } catch (e) {
    console.error(`desk: migrate failed: ${e.message}`); // a broken legacy file must not take the desk down
  }
  const allowArgs = cmd === "step" || cmd === "resolve" || cmd === "verdict" || cmd === "merge-check" || cmd === "daemon" || cmd === "enqueue" || cmd === "dequeue" || cmd === "queue";
  let opts;
  try {
    opts = parse(rest, { allowArgs: allowArgs || cmd === "seat", cmd });
    if (cmd === "seat") return cmdSeat(opts);
  } catch (e) {
    console.error(`desk: ${e.message}`);
    return 2;
  }
  if (cmd === "status") return cmdStatus(opts);
  if (cmd === "models") return cmdModels(opts);
  if (cmd === "watch") return cmdWatch(opts);
  if (cmd === "daemon") return cmdDaemon(opts);
  if (cmd === "step") return cmdStep(opts);
  if (cmd === "resolve") return cmdResolve(opts);
  if (cmd === "verdict") return cmdVerdict(opts);
  if (cmd === "merge-check") return cmdMergeCheck(opts);
  if (cmd === "enqueue") return cmdEnqueue(opts);
  if (cmd === "dequeue") return cmdDequeue(opts);
  if (cmd === "queue") return cmdQueue(opts);
  console.error(usage());
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error(`desk: ${e.message}`);
      process.exit(2);
    });
}
