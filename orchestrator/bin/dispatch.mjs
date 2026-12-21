#!/usr/bin/env node
// Parallel dispatch: which board tickets may run in their own sessions at once, and how many may run.
//
//   node bin/dispatch.mjs plan <ticket-id|plan-file>... [--repo <path>] [--json]
//   node bin/dispatch.mjs cap [--kind build|train] [--exclude <id>]... [--repo <path>] [--json]
//   node bin/dispatch.mjs status [--ticket <id>] [--session <sid>] [--repo <path>] [--json | --line]
//     --session keeps only tickets held by that session (assignment.session or assignment.owner, or a stream named
//     after the ticket whose held_session is sid); counts then cover those tickets alone.
//   --help  (or -h) prints this text and exits 0
//
// plan: each argument is a ticket id on the board, or a plan file; a plan file contributes every board ticket id it
//   names as a whole token. Per ticket it reads the stored `scope` and `blast_radius` (callers and tests) from
//   .opencode/board/tickets/<id>.json and any `depends: <id>, <id>` line in the ticket's Mandate. A ticket EDITS its
//   scope and blast-radius tests and READS the paths named in its blast-radius callers. Two tickets CONFLICT when
//   both edit a file, or one edits a file the other reads (the same path, a path under the other's directory, or
//   globs whose literal prefixes nest), or when one depends on the other. Two tickets that only read the same file
//   do not conflict. It never guesses: overlap means serial. Exact shared files named in adapter.json `merge_friendly`
//   (default `docs/ATLAS.md`) never serialise two tickets that both edit the exact same file — edit-vs-edit only;
//   edit-vs-read and a glob or directory scope over the file still conflict. A blast-radius test outside the ticket's
//   scope is run-only: it counts as neither an edit nor a read.
//   Paths are compared normalised (posix, `..` collapsed, repo/worktree prefix stripped, case-insensitive); an entry
//   without a `/` (a bare `desk.mjs`) overlaps any path with that last segment, but never a glob whose last segment
//   is only wildcards (`docs/atlas/**`): that names no file. `board create`/`scope` warn on a bare caller name.
//   Output: ordered `groups`; every ticket in a group can run at once, and group N+1 starts only when every ticket
//   of group N is shipped (groups run one after another). `held` (not grouped): a ticket that depends on a board
//   ticket outside the argument list which is not `shipped` or `closed`, or whose files overlap a ticket already in flight on
//   the board (working, ready, or queued with a session) that is not in the argument list (`in_flight`), or — queue
//   priority, for a queued ticket — whose files overlap an OLDER queued, undispatched board ticket outside the list
//   whose EGM is approved or waived and which was created within adapter.json `queue_priority_hours` (default 48,
//   0 = off) (`queued_first`). Each hold names its reason (`both edit <f>` / `<a> edits <f>, which <b> calls`). `unknown` (not
//   grouped): a ticket whose `depends:` names an id that is not on the board, reported apart so a typo is seen.
//   A `depends:` value of none / n/a / nothing / - means no dependency.
//   Exit 0 ok, 1 a dependency cycle, 2 usage / missing ticket.
// cap: refuses (exit 1) when the cap for the kind is reached.
//   build = tickets in `working`, plus `queued` tickets that already carry a session (dispatched, not yet claimed);
//   train: counts live train markers under .opencode/board/trains/ (held by ops/train.sh), not ready tickets —
//   a marker is live when its pid answers `kill pid, 0` (or EPERM: exists but not ours) and, when both the
//   marker's starttime and /proc/<pid>/stat read, the starttime still matches (a stale pid, a reused pid, or
//   junk JSON is ignored, never deleted); minus any `--exclude <id>`: the dispatcher passes the ticket it is
//   about to depart, so departing passes while a live train for another ticket refuses, and several ready
//   tickets depart one after another. Caps come from .opencode/board/
//   adapter.json `max_parallel` {build, train}; absent keys default to build "auto" (follows the machine worker slots, 2..10), train 1. The box-wide suite lock
//   and the train stay serial regardless: parallelism is for building and review, never for heavy gates.
//   Exit 0 room left, 1 refused (cap reached), 2 usage / bad adapter.
// Repo root = parent of `git rev-parse --git-common-dir` from --repo/cwd, so it works from any worktree.
import "./no-window.mjs";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { slotConfig, readSample, allowedSlots, heldCount } from "./slots.mjs";
import { activeRuns } from "./oc-worker.mjs";
import { codexLease, codexTicket, sessionDriven } from "./desk.mjs";
import { readAckLines, readEvents } from "./handoff.mjs";

// build defaults to "auto" (the live machine slots decision, WORKER_SLOTS_MIN..MAX) for every Frood repo;
// an adapter integer pins it. train stays 1: trains and suites are serial.
const DEFAULT_CAPS = { build: { mode: "auto" }, train: 1 };
const ID_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;
class Usage extends Error {}

function repoRoot(cwd) {
  try {
    const c = execFileSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return path.dirname(c);
  } catch {
    throw new Usage(`not a git repository: ${cwd}`);
  }
}
const ticketsDir = (root) => path.join(root, ".opencode", "board", "tickets");
function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}
function boardTickets(root) {
  let names = [];
  try {
    names = fs.readdirSync(ticketsDir(root)).filter((n) => n.endsWith(".json"));
  } catch {}
  const out = [];
  for (const n of names.sort()) {
    const t = readJson(path.join(ticketsDir(root), n));
    if (!t || t.schema !== 1 || typeof t.id !== "string") continue;
    // A Codex lease may precede the board claim. Only match a lease in this repo.
    if (["queued", "working", "ready"].includes(t.stage)) {
      const lease = codexLease(root, t.id) || codexLease(root, t.stream || t.assignment?.stream);
      // A released review stays session-driven but no longer occupies a build slot.
      t.codexActive = Boolean(lease) || t.assignment?.harness === "codex";
      t.codexHeld = Boolean(lease) || codexTicket(t);
      if (lease) t.codexSession = lease.held_session;
    }
    out.push(t);
  }
  return out;
}

// ---------- file sets and overlap
const PATH_RE = /[\w.@-]+\/[\w./*@-]+|\b[\w-]+\.(?:mjs|js|cjs|ts|tsx|py|md|json|sh|css|html|yml|yaml|toml)\b/g;
// Posix, `..` collapsed, an absolute path under the repo root or the ticket's worktree made relative, lower-cased.
function normPath(p, roots = []) {
  let x = String(p).replace(/\\/g, "/").toLowerCase();
  for (const r of roots) {
    const rr = String(r ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (rr && (x === rr || x.startsWith(`${rr}/`))) {
      x = x.slice(rr.length + 1);
      break;
    }
  }
  x = path.posix.normalize(x || ".").replace(/^\.\//, "").replace(/\/+$/, "");
  // The repo root (`.`, `./`, or the root path itself) is the whole tree: `**` overlaps every file. It used to
  // normalise to "" and be filtered out, so a whole-repo scope overlapped nothing and failed open.
  return x === "." || x === "" ? "**" : x;
}
// A ticket's files in two sets: `edits` (scope and blast-radius tests: what it may change) and `reads` (paths named
// in blast-radius callers that it does not also edit: what it depends on staying put).
// A blast-radius `test` counts as an edit only when it overlaps a scope entry; otherwise it is run-only and counts
// as neither an edit nor a read.
export function fileSetsOf(t, root = null) {
  const roots = [t.worktree, root];
  const edits = new Set((t.scope ?? []).map((p) => normPath(p, roots)));
  const reads = new Set();
  for (const b of t.blast_radius ?? []) {
    if (typeof b.test === "string" && b.test) {
      const tp = normPath(b.test, roots);
      if ([...edits].some((s) => pathsOverlap(tp, s))) edits.add(tp);
    }
    for (const m of String(b.caller ?? "").match(PATH_RE) ?? []) reads.add(normPath(m, roots));
  }
  for (const e of edits) reads.delete(e);
  return { edits: [...edits].filter(Boolean), reads: [...reads].filter(Boolean) };
}
// Every file a ticket names, edits and reads together.
export function filesOf(t, root = null) {
  const { edits, reads } = fileSetsOf(t, root);
  return [...new Set([...edits, ...reads])];
}
// The literal directory/file path before the first wildcard, as segments: "a/b/*.mjs" -> [a, b].
function literal(g) {
  const segs = g.split("/");
  const out = [];
  for (const s of segs) {
    if (/[*?[\]{}]/.test(s)) return { segs: out, glob: true };
    out.push(s);
  }
  return { segs: out, glob: false };
}
const nests = (a, b) => a.length <= b.length && a.every((s, i) => s === b[i]);
const lastSeg = (p) => p.split("/").pop();
export function pathsOverlap(a, b) {
  if (a === b) return true;
  // A bare name (no `/`) may be any directory's file: it overlaps whatever ends in the same last segment.
  // A last segment that is only wildcards (`docs/atlas/**`, `src/*`) names no file, so it says nothing about
  // whether that directory holds a file of the bare name: it matches no bare name. Matching it held every ticket
  // whose blast-radius caller names a bare `server.ts` against every `dir/**` scope (2026-12-13, pst-t4-* holding
  // agent-mcp-m6-*). A last segment with a literal part (`*.mjs`) still matches the bare names it fits.
  if (!a.includes("/") !== !b.includes("/")) {
    const [bare, other] = a.includes("/") ? [b, a] : [a, b];
    const seg = lastSeg(other);
    if (bare === seg) return true;
    const named = (g) => /[^*?]/.test(g);
    if (named(seg) && named(bare) && (path.posix.matchesGlob(seg, bare) || path.posix.matchesGlob(bare, seg))) return true;
  }
  const la = literal(a);
  const lb = literal(b);
  // Either side is a directory or glob when it is a strict path-prefix of the other, or carries a wildcard.
  if (nests(la.segs, lb.segs) || nests(lb.segs, la.segs)) {
    if (la.glob || lb.glob) return true; // a glob covers everything under its literal prefix
    return la.segs.length !== lb.segs.length; // a directory contains the file/dir below it
  }
  return false;
}
// The first pair of paths shared by two tickets, or null. THE shared-file check: dispatch never groups on a hit.
// `skip` (a Set of exact, normalised merge-friendly paths) makes `sharedFile` ignore a pair when both paths are the
// same exact (non-glob) path and it is in `skip` — the edit-vs-edit check's merge-friendly exemption only.
export function sharedFile(fa, fb, skip) {
  for (const a of fa) for (const b of fb) {
    if (skip && a === b && skip.has(a) && !literal(a).glob) continue;
    if (pathsOverlap(a, b)) return a === b ? a : `${a} ~ ${b}`;
  }
  return null;
}
// Why tickets A and B may not run at once, or null. Both editing a file conflicts; one editing a file the other
// calls conflicts (the caller's expectations may break); both only calling the same file does NOT.
// `a`/`b` are { id, edits, reads }. `mergeFriendly` (a Set of exact, normalised merge-friendly paths) exempts an
// edit-vs-edit hit on the same exact file — edit-vs-read is unchanged.
export function overlapOf(a, b, { mergeFriendly } = {}) {
  let f = sharedFile(a.edits, b.edits, mergeFriendly);
  if (f) return { kind: "edit", file: f, text: `both edit ${f}` };
  f = sharedFile(a.edits, b.reads);
  if (f) return { kind: "read", file: f, text: `${a.id} edits ${f}, which ${b.id} calls` };
  f = sharedFile(a.reads, b.edits);
  if (f) return { kind: "read", file: f, text: `${b.id} edits ${f}, which ${a.id} calls` };
  return null;
}

// `depends: a, b` (optionally bold / bulleted / `**depends:**`) anywhere in the Mandate.
const NO_DEPENDENCY = new Set(["none", "n/a", "na", "nothing", "no", "-", "nil"]);
export function dependsOf(mandateText) {
  const out = new Set();
  for (const line of String(mandateText).split(/\r?\n/)) {
    const m = /^\s*(?:[-*]\s+)?\**depends\**\s*:\**\s*(.+)$/i.exec(line);
    if (!m) continue;
    for (const tok of m[1].split(/[,\s]+/)) {
      const id = tok.replace(/[`*.;]/g, "");
      if (NO_DEPENDENCY.has(id.toLowerCase())) continue;
      if (ID_RE.test(id)) out.add(id);
    }
  }
  return [...out];
}

// ---------- plan
function resolveArgs(root, args, tickets) {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const ids = [];
  const add = (id) => ids.includes(id) || ids.push(id);
  for (const a of args) {
    if (byId.has(a)) {
      add(a);
      continue;
    }
    const p = path.resolve(a);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      const text = fs.readFileSync(p, "utf8");
      let any = false;
      for (const t of tickets) {
        const re = new RegExp(`(^|[^A-Za-z0-9_-])${t.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^A-Za-z0-9_-])`);
        if (re.test(text)) {
          add(t.id);
          any = true;
        }
      }
      if (!any) throw new Usage(`plan file names no board ticket: ${a}`);
      continue;
    }
    throw new Usage(`not a board ticket id or a plan file: ${a}`);
  }
  if (!ids.length) throw new Usage("plan needs at least one ticket id or plan file");
  return ids.map((id) => byId.get(id));
}

// How long an EGM-cleared queued ticket keeps priority over newer overlapping ones (adapter.json
// `queue_priority_hours`, default 48, 0 = off), so an abandoned queued ticket never blocks anyone forever.
const DEFAULT_QUEUE_PRIORITY_HOURS = 48;
// Exact shared files named in adapter.json `merge_friendly` (default `docs/ATLAS.md`) never serialise two
// tickets that both edit the exact same file — edit-vs-edit only. `[]` turns it off.
export const DEFAULT_MERGE_FRIENDLY = ["docs/ATLAS.md"];
const MERGE_FRIENDLY_RE = /[*?[\]{}]/;
// Exact paths (no wildcard) listed in adapter.json `merge_friendly`, normalised like `fileSetsOf` scope entries.
function mergeFriendly(root) {
  const v = readJson(path.join(root, ".opencode", "board", "adapter.json"))?.merge_friendly;
  if (v === undefined) return new Set(DEFAULT_MERGE_FRIENDLY.map((e) => normPath(e, [root])));
  if (!Array.isArray(v) || !v.every((e) => typeof e === "string" && e.length > 0)) throw new Usage("adapter.json: merge_friendly must be an array of exact file paths");
  for (const e of v) if (MERGE_FRIENDLY_RE.test(e)) throw new Usage("adapter.json: merge_friendly must be an array of exact file paths");
  return new Set(v.map((e) => normPath(e, [root])));
}
function queuePriorityHours(root) {
  const v = readJson(path.join(root, ".opencode", "board", "adapter.json"))?.queue_priority_hours;
  if (v === undefined) return DEFAULT_QUEUE_PRIORITY_HOURS;
  if (typeof v !== "number" || !(v >= 0)) throw new Usage("adapter.json: queue_priority_hours must be a number >= 0");
  return v;
}
const buildingTicket = (t) => t.stage === "working" || (t.stage === "queued" && (t.codexActive || t.assignment?.session));
const inFlightStage = (t) => t.stage === "ready" || Boolean(buildingTicket(t));
const createdMs = (t) => {
  const ms = Date.parse(t.created ?? "");
  return Number.isFinite(ms) ? ms : null;
};

export function buildPlan(root, args, { now = Date.now() } = {}) {
  const all = boardTickets(root);
  const picked = resolveArgs(root, args, all);
  const inSet = new Set(picked.map((t) => t.id));
  const stageOf = new Map(all.map((t) => [t.id, t.stage]));
  // Merge-friendly files (adapter `merge_friendly`, default `docs/ATLAS.md`) are read once per plan, like
  // `queue_priority_hours`, and exempt exact shared edits from the edit-vs-edit check only.
  const mergeFriendlySet = mergeFriendly(root);
  const info = picked.map((t) => {
    const mandate = fs.existsSync(t.mandate_path ?? "") ? fs.readFileSync(t.mandate_path, "utf8") : "";
    return { id: t.id, stage: t.stage, codexHeld: t.codexHeld, dispatched: inFlightStage(t), created: createdMs(t), ...fileSetsOf(t, root), depends: dependsOf(mandate).filter((d) => d !== t.id) };
  });
  const held = [];
  const unknown = [];
  const live = [];
  const inFlight = all.filter((t) => (t.codexHeld || !inSet.has(t.id)) && inFlightStage(t)).map((t) => ({ id: t.id, ...fileSetsOf(t, root) }));
  // Queue priority: EGM-cleared queued tickets outside the list, not yet dispatched, created inside the window.
  const windowMs = queuePriorityHours(root) * 3600_000;
  const waiting = windowMs
    ? all
        .filter((t) => !inSet.has(t.id) && t.stage === "queued" && !inFlightStage(t))
        .filter((t) => t.egm?.status === "approved" || t.egm?.status === "waived")
        .filter((t) => createdMs(t) !== null && now - createdMs(t) <= windowMs)
        .map((t) => ({ id: t.id, created: createdMs(t), ...fileSetsOf(t, root) }))
    : [];
  for (const i of info) {
    // Keep held items in the overlap set even when the plan also names them.
    if (i.codexHeld) {
      held.push({ id: i.id, waiting_on: ["codex"] });
      continue;
    }
    const missing = i.depends.filter((d) => !stageOf.has(d));
    if (missing.length) {
      unknown.push({ id: i.id, unknown_ids: missing });
      continue;
    }
    const ext = i.depends.filter((d) => !inSet.has(d) && stageOf.get(d) !== "shipped" && stageOf.get(d) !== "closed");
    const busy = inFlight.map((f) => ({ id: f.id, o: overlapOf(i, f, { mergeFriendly: mergeFriendlySet }) })).filter((f) => f.o);
    // Only an undispatched queued ticket yields, and only to one queued strictly before it (a ticket without `created`
    // yields to none). Holds point only at strictly older tickets, so they can never form a cycle.
    const first =
      i.stage === "queued" && !i.dispatched && i.created !== null
        ? waiting.filter((w) => w.created < i.created).map((w) => ({ id: w.id, o: overlapOf(i, w, { mergeFriendly: mergeFriendlySet }) })).filter((w) => w.o)
        : [];
    if (ext.length || busy.length || first.length) {
      held.push({
        id: i.id,
        waiting_on: [...ext, ...busy.map((b) => b.id), ...first.map((w) => w.id)],
        ...(busy.length ? { in_flight: busy.map((b) => `${b.id}: ${b.o.text}`) } : {}),
        ...(first.length ? { queued_first: first.map((w) => `${w.id}: ${w.o.text}`) } : {}),
      });
    } else live.push(i);
  }
  const unknownIds = new Set(unknown.map((u) => u.id));
  const heldIds = new Set([...held.map((h) => h.id), ...unknownIds]);
  // A ticket depending on a held ticket cannot start either.
  for (let changed = true; changed; ) {
    changed = false;
    for (const i of live) {
      if (heldIds.has(i.id)) continue;
      const w = i.depends.filter((d) => heldIds.has(d));
      if (w.length) {
        held.push({ id: i.id, waiting_on: w });
        heldIds.add(i.id);
        changed = true;
      }
    }
  }
  const items = live.filter((i) => !heldIds.has(i.id));
  const conflicts = [];
  const confl = new Map(items.map((i) => [i.id, new Set()]));
  for (let x = 0; x < items.length; x++) {
    for (let y = x + 1; y < items.length; y++) {
      const a = items[x];
      const b = items[y];
      let why = null;
      if (a.depends.includes(b.id)) why = `${a.id} depends on ${b.id}`;
      else if (b.depends.includes(a.id)) why = `${b.id} depends on ${a.id}`;
      else {
        const o = overlapOf(a, b, { mergeFriendly: mergeFriendlySet });
        if (o) why = o.kind === "edit" ? `shared file ${o.file}` : o.text;
      }
      if (why) {
        conflicts.push({ a: a.id, b: b.id, why });
        confl.get(a.id).add(b.id);
        confl.get(b.id).add(a.id);
      }
    }
  }
  // Topological placement: a ticket goes in the earliest group after all its dependencies' groups that holds
  // none of its conflicts. Input order breaks ties, so the output is deterministic.
  const groups = [];
  const placed = new Map();
  const left = [...items];
  while (left.length) {
    const next = left.find((i) => i.depends.every((d) => !inSet.has(d) || heldIds.has(d) || placed.has(d)));
    if (!next) {
      const err = new Error(`dependency cycle among: ${left.map((i) => i.id).join(", ")}`);
      err.cycle = true;
      throw err;
    }
    left.splice(left.indexOf(next), 1);
    let g = Math.max(-1, ...next.depends.filter((d) => placed.has(d)).map((d) => placed.get(d))) + 1;
    while (groups[g]?.some((m) => confl.get(next.id).has(m))) g++;
    (groups[g] ??= []).push(next.id);
    placed.set(next.id, g);
  }
  return { groups: groups.filter(Boolean), conflicts, held, unknown };
}

// ---------- cap
function readCaps(root) {
  const a = readJson(path.join(root, ".opencode", "board", "adapter.json"));
  if (!a) throw new Usage("no readable .opencode/board/adapter.json");
  const mp = a.max_parallel ?? {};
  if (typeof mp !== "object" || Array.isArray(mp)) throw new Usage("adapter.json: max_parallel must be an object");
  const caps = { ...DEFAULT_CAPS };
  for (const k of Object.keys(DEFAULT_CAPS)) {
    if (mp[k] === undefined) continue;
    if (k === "build" && mp[k] === "auto") {
      caps[k] = { mode: "auto" }; // dynamic: resolved per `cap` call from a live load sample
      continue;
    }
    if (mp[k] === "auto") throw new Usage(`adapter.json: max_parallel.${k} must be a positive integer or "auto" for build`);
    if (!Number.isInteger(mp[k]) || mp[k] < 1) throw new Usage(`adapter.json: max_parallel.${k} must be a positive integer`);
    caps[k] = mp[k];
  }
  return caps;
}
// ---------- train markers (one per running train, held by ops/train.sh)
// A marker is live when its pid is alive (`process.kill(pid, 0)` succeeds, or EPERM: exists but not ours)
// and — when both the marker's starttime and /proc/<pid>/stat read — the starttime still matches, so a
// recycled pid never counts. A stale pid, a non-numeric pid, or junk JSON is ignored. Dispatch never
// deletes a marker; only ops/train.sh removes its own.
function procStarttime(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const parts = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
    if (!/^[A-Za-z]$/.test(parts[0] ?? "")) return null; // not the state field: unparseable
    const v = Number(parts[19]); // starttime is field 22; the state field above is rest[0]
    return Number.isInteger(v) ? v : null;
  } catch {
    return null;
  }
}
export function trainMarkerLive(m) {
  if (!m || typeof m !== "object") return false;
  const pid = m.pid;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e?.code === "EPERM") {
      // exists but not ours: still alive
    } else {
      return false; // ESRCH and anything else: stale
    }
  }
  const want = m.starttime;
  if (want !== null && want !== undefined) {
    if (!Number.isInteger(want)) return false;
    const cur = procStarttime(pid);
    if (cur !== null && cur !== want) return false; // pid reused
  }
  return true;
}
function liveTrainMarkers(root, exclude) {
  let names;
  try {
    names = fs.readdirSync(path.join(root, ".opencode", "board", "trains"));
  } catch {
    return 0;
  }
  let n = 0;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    let m = null;
    try {
      m = JSON.parse(fs.readFileSync(path.join(root, ".opencode", "board", "trains", name), "utf8"));
    } catch {
      continue; // junk JSON: ignored
    }
    const id = m && typeof m.ticket === "string" && m.ticket ? m.ticket : name.slice(0, -".json".length);
    if (exclude.has(id)) continue;
    if (trainMarkerLive(m)) n++;
  }
  return n;
}

export function capStatus(root, kind, exclude = []) {
  if (!Object.hasOwn(DEFAULT_CAPS, kind)) throw new Usage(`--kind must be build or train, not "${kind}"`);
  const caps = readCaps(root);
  const cap = caps[kind];
  let max, reason, auto;
  if (kind === "build" && typeof cap === "object" && cap !== null && cap.mode === "auto") {
    auto = true;
    // Point-in-time advisory sample: no hysteresis state, so no 60 s wait. Treat a clear sample as
    // already-sustained (clearSince in the past) so allowed resolves to max immediately.
    const cfg = slotConfig(process.env, undefined);
    const sample = readSample();
    const { allowed, reason: r } = allowedSlots(sample, cfg, { clearSince: Date.now() - 120000 }, Date.now(), heldCount());
    max = allowed;
    reason = r + " (advisory)";
  } else {
    max = cap;
  }
  const tickets = boardTickets(root);
  const running =
    kind === "build"
      ? tickets.filter(buildingTicket).length
      : liveTrainMarkers(root, new Set(exclude));
  return { kind, running, max, ok: running < max, ...(auto ? { reason } : {}) };
}

// ---------- status
// One status line / JSON snapshot of the sessions and runs the orchestrator is managing.
// Side-effect-free: no git, no network, no locks; every read fails soft.

const ORCH_HOME = process.env.ORCH_HOME || os.homedir();
const STREAMS_DIR = path.join(ORCH_HOME, ".config", "orchestrator", "streams");

/** Walk up from `start` to the first dir holding `.opencode/board/` (no git involved). */
function findBoardRoot(start) {
  let dir = path.resolve(start);
  for (let i = 0; i < 40; i++) {
    try {
      if (fs.statSync(path.join(dir, ".opencode", "board")).isDirectory()) return dir;
    } catch { /* keep walking up */ }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function fmtDurS(s) {
  s = Math.max(0, Math.floor(Number(s ?? 0)));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60 ? `${m % 60}m` : ""}`;
}

function shortAgent(agent) {
  if (!agent) return "";
  return agent.includes("-") ? agent.split("-").pop() : agent;
}

/** Newest mtime (ms) of a run's output files (events log first, then the report itself). */
function outMsOf(run) {
  let best = null;
  for (const p of [`${run.out}.events.jsonl`, run.out]) {
    if (typeof p !== "string") continue;
    try {
      const m = fs.statSync(p).mtimeMs;
      if (best == null || m > best) best = m;
    } catch { /* missing yet */ }
  }
  return best;
}

/** An unresolved session-driven decision still waiting on its session, or null.
 *  A working ticket whose last run is done has no live run to show — but when its newest
 *  unresolved ACTION critic / resume-worker ack belongs to a session-driven run (ticket.json
 *  driver=session or a native-critic board round), the ticket is stalled, not idle: the holder
 *  must run that ACTION line itself. Returns { run, key, age_s } (age since the run finished),
 *  or null when there is no such decision or a newer run was queued since (the session acted).
 *  Read-only: every read fails soft. */
const DRIVEN_CRITIC_RE = /^ACTION critic (\S+) \S+ \S+ \d+$/;
function drivenTicketPath(action) {
  const m = DRIVEN_CRITIC_RE.exec(action);
  if (m) return m[1];
  const r = /^ACTION resume-worker (.+)$/.exec(action);
  if (r) {
    const o = /--out ([\s\S]+) --session /.exec(r[1]);
    if (o) return path.join(path.dirname(o[1]), "ticket.json");
  }
  return null;
}
const runOfDrivenKey = (key) => {
  const m = /^(?:run:(.+):(?:queued|done|dead)|verdict:(.+))$/.exec(key);
  return m ? (m[1] ?? m[2]) : null;
};
function drivenStallFor(stream, now) {
  if (!stream) return null;
  let acks;
  try {
    acks = readAckLines(stream);
  } catch {
    return null;
  }
  const resolved = new Set(acks.filter((l) => l.resolved).map((l) => l.key));
  for (let i = acks.length - 1; i >= 0; i--) {
    const c = acks[i];
    if (!c || c.resolved || resolved.has(c.key)) continue;
    if (typeof c.action !== "string") continue;
    if (!DRIVEN_CRITIC_RE.test(c.action) && !c.action.startsWith("ACTION resume-worker ")) continue;
    let driven = false;
    try {
      driven = sessionDriven(stream, drivenTicketPath(c.action)).driven;
    } catch {
      driven = false;
    }
    if (!driven) continue;
    // A run queued after the decision means the session acted: not a stall.
    const ackMs = Date.parse(c.at ?? "");
    try {
      const fresh = readEvents(stream).some((e) => e.kind === "queued" && Number.isFinite(Date.parse(e.at ?? "")) && Date.parse(e.at) > ackMs);
      if (fresh) continue;
    } catch {}
    const run = runOfDrivenKey(c.key);
    let ageMs = null;
    try {
      const evs = readEvents(stream);
      const done = (run && evs.find((e) => e.key === `run:${run}:done`)) || evs.find((e) => e.key === c.key) || c;
      const t = Date.parse(done.at ?? "");
      if (Number.isFinite(t)) ageMs = now - t;
    } catch {}
    if (ageMs == null || ageMs < 0) ageMs = 0;
    return { run: run ?? c.key, key: c.key, age_s: ageMs / 1000 };
  }
  return null;
}

/** Age in seconds of the last line of a stream's events.jsonl, or null. */
function streamLastAgeS(stream, now) {
  if (!stream) return null;
  const file = path.join(STREAMS_DIR, `${stream}.events.jsonl`);
  try {
    const text = fs.readFileSync(file, "utf8");
    const line = text.split(/\r?\n/).filter(Boolean).pop();
    if (!line) return null;
    const e = JSON.parse(line);
    const t = e && e.at ? Date.parse(e.at) : 0;
    if (Number.isFinite(t) && t > 0) return (now - t) / 1000;
  } catch { return null; }
  return null;
}

/** Full status data, computed in-process (also used by the statusline hook). */
// A ticket is held by session `sid` when the board says so (assignment.session / assignment.owner) or when the
// stream named after the ticket is held by that session. Fails soft: an unreadable stream file is not a match.
function heldBy(t, sid) {
  const a = t.assignment || {};
  if (a.session === sid || a.owner === sid || t.codexSession === sid) return true;
  try {
    const f = path.join(STREAMS_DIR, `${t.id}.json`);
    return JSON.parse(fs.readFileSync(f, "utf8")).held_session === sid;
  } catch {
    return false;
  }
}
export function statusData(root, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const ticketFilter = opts.ticket;

  // 1. board tickets in an active stage, failing soft
  let tickets = [];
  try {
    tickets = boardTickets(root).filter(inFlightStage);
  } catch { tickets = []; }
  if (ticketFilter) tickets = tickets.filter((t) => t.id === ticketFilter);
  const sid = opts.session || null;
  if (sid) tickets = tickets.filter((t) => heldBy(t, sid));

  // counts: `building` reuses capStatus --kind build; `ready` is staged-ready tickets.
  const localBuilding = () => tickets.filter(buildingTicket).length;
  let building = 0;
  if (sid) building = localBuilding(); // one session's tickets: the repo-wide cap count would include others'
  else {
    try {
      building = capStatus(root, "build").running;
    } catch {
      building = localBuilding();
    }
  }
  const ready = tickets.filter((t) => t.stage === "ready").length;

  // 2. live oc-worker runs (reuse oc-worker's own active-run reader), failing soft
  let runs = [];
  try {
    runs = activeRuns(now);
  } catch { runs = []; }

  // match runs to tickets: --ticket/board attach (run.session === ticket.assignment.session)
  // or dir === ticket worktree; most recent run wins per ticket
  const runByTicket = new Map();
  for (const run of runs) {
    let matched = null;
    for (const t of tickets) {
      if (run.session && run.session === (t.assignment && t.assignment.session)) { matched = t; break; }
      if (run.dir && run.dir === t.worktree) { matched = t; break; }
    }
    if (!matched) continue;
    const cur = runByTicket.get(matched.id);
    if (!cur || (run.started || 0) > (cur.started || 0)) runByTicket.set(matched.id, run);
  }

  // 3. stream last-event ages (cached per stream), failing soft
  const streamAge = new Map();
  function streamAgeOf(stream) {
    if (!stream) return null;
    if (!streamAge.has(stream)) streamAge.set(stream, streamLastAgeS(stream, now));
    return streamAge.get(stream);
  }

  const ticketRows = [];
  const runSegs = [];
  for (const t of tickets) {
    const run = runByTicket.get(t.id);
    let runObj = null;
    let seg = null;
    if (run) {
      const elapsed_s = Number.isFinite(run.started) ? (now - run.started) / 1000 : null;
      const outMs = outMsOf(run);
      const out_age_s = outMs == null ? null : (now - outMs) / 1000;
      const warn = !run.pidAlive || (out_age_s != null && Number.isInteger(run.idleMin) && run.idleMin > 0 && out_age_s > run.idleMin * 60);
      runObj = {
        pid: run.pid ?? null,
        agent: run.agent ?? null,
        model: run.model ?? null,
        elapsed_s,
        out_age_s,
        alive: Boolean(run.pidAlive),
      };
      seg = `${t.id} ${shortAgent(run.agent)} ${fmtDurS(elapsed_s ?? 0)}${warn ? " ⚠" : ""}`;
      runSegs.push({ elapsed_s: elapsed_s ?? 0, seg });
    }
    // No live run, but the stream holds an unresolved session-driven decision: the ticket is
    // waiting on its session, not idle. Read once per ticket; fails soft to no stall.
    const waiting = runObj ? null : drivenStallFor(t.stream || (t.assignment && t.assignment.stream) || t.id, now);
    ticketRows.push({
      id: t.id,
      stage: t.stage,
      session: t.assignment?.session || t.codexSession || null,
      run: runObj,
      ...(waiting ? { waiting_session: waiting } : {}),
      ...(streamAgeOf(t.stream || (t.assignment && t.assignment.stream) || (run && run.stream)) != null
        ? { last_event_age_s: streamAgeOf(t.stream || (t.assignment && t.assignment.stream) || (run && run.stream)) }
        : {}),
    });
  }

  // runs sort by elapsed, most recent last -> descending elapsed
  runSegs.sort((a, b) => b.elapsed_s - a.elapsed_s);

  const counts = { building, ready, runs: sid ? runByTicket.size : runs.length };
  return {
    at: new Date(now).toISOString(),
    tickets: ticketRows,
    counts,
    line: buildLine(building, ready, runSegs.map((r) => r.seg)),
  };
}

function buildLine(building, ready, runSegs) {
  if (building === 0 && ready === 0 && runSegs.length === 0) return "";
  const head = [];
  if (building > 0) head.push(`${building} building`);
  if (ready > 0) head.push(`${ready} ready`);
  let line = `⇉ ${[...head, ...runSegs].join(" · ")}`;
  if (line.length <= 120) return line;
  // Overflow: keep the head and the first N runs, then append ` +K`.
  const kept = [];
  let out = "";
  for (let i = 0; i < runSegs.length; i++) {
    const trial = `⇉ ${[...head, ...kept, runSegs[i]].join(" · ")}`;
    const remaining = runSegs.length - i - 1;
    const candidate = remaining > 0 ? `${trial} +${remaining}` : trial;
    if (candidate.length > 120) break;
    kept.push(runSegs[i]);
    out = candidate;
  }
  return out || line.slice(0, 120);
}

function statusTable(rows) {
  const pad = (s, w) => String(s ?? "").slice(0, w).padEnd(w);
  const lines = [
    `ID${" ".repeat(7)}STAGE   SESSION${" ".repeat(7)}PID   AGENT${" ".repeat(10)}ELAPSED OUT_AGE  ALIVE`,
  ];
  for (const t of rows) {
    const r = t.run;
    const w = !r && t.waiting_session ? t.waiting_session : null;
    lines.push(
      `${pad(t.id, 16)}${pad(t.stage, 9)}${pad(t.session, 16)}${pad(r ? r.pid : "-", 6)}${
        pad(r ? shortAgent(r.agent) : "-", 16)
      }${pad(r ? fmtDurS(r.elapsed_s) : "-", 10)}${pad(r ? fmtDurS(r.out_age_s) : w ? fmtDurS(w.age_s) : "-", 9)}${r ? (r.alive ? "yes" : "no") : w ? `waiting-session ${fmtDurS(w.age_s)}` : "-"}`
    );
  }
  return lines.join("\n");
}

// ---------- cli
function usage() {
  const src = fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split(/\r?\n/);
  const out = [];
  for (let i = src[0]?.startsWith("#!") ? 1 : 0; i < src.length && src[i].startsWith("//"); i++) out.push(src[i].replace(/^\/\/ ?/, ""));
  return out.join("\n");
}
function parse(argv) {
  const o = { _: [], json: false, line: false, repo: null, ticket: null, kind: "build", exclude: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--json") o.json = true;
    else if (k === "--line") o.line = true;
    else if (k === "--exclude") {
      const v = argv[++i];
      if (v === undefined) throw new Usage("--exclude needs a value");
      o.exclude.push(v);
    } else if (k === "--repo" || k === "--kind" || k === "--ticket" || k === "--session") {
      const v = argv[++i];
      if (v === undefined) throw new Usage(`${k} needs a value`);
      o[k.slice(2)] = v;
    } else if (k.startsWith("--")) throw new Usage(`unknown flag ${k}`);
    else o._.push(k);
  }
  return o;
}
function main(argv) {
  if (!argv.length) {
    console.error(usage());
    return 2;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usage());
    return 0;
  }
  const [cmd, ...rest] = argv;
  const o = parse(rest);
  if (cmd === "plan") {
    const root = repoRoot(o.repo || process.cwd());
    let plan;
    try {
      plan = buildPlan(root, o._);
    } catch (e) {
      if (!e.cycle) throw e;
      console.error(`dispatch: ${e.message}`);
      return 1;
    }
    if (o.json) console.log(JSON.stringify(plan));
    else {
      plan.groups.forEach((g, i) => console.log(`group ${i + 1}: ${g.join(" ")}`));
      for (const c of plan.conflicts) console.log(`serial: ${c.a} / ${c.b} — ${c.why}`);
      for (const h of plan.held) {
        const why = [h.in_flight && `in flight: ${h.in_flight.join("; ")}`, h.queued_first && `older queued: ${h.queued_first.join("; ")}`].filter(Boolean);
        console.log(`held: ${h.id} — waiting on ${h.waiting_on.join(", ")}${why.length ? ` (${why.join("; ")})` : ""}`);
      }
      for (const u of plan.unknown) console.log(`unknown: ${u.id} — depends on ids not on the board: ${u.unknown_ids.join(", ")}`);
    }
    return 0;
  }
  if (cmd === "cap") {
    const root = repoRoot(o.repo || process.cwd());
    const s = capStatus(root, o.kind, o.exclude);
    if (o.json) console.log(JSON.stringify(s));
    else if (s.ok) console.log(`ok ${s.kind} ${s.running}/${s.max}`);
    else console.error(`dispatch: cap reached — ${s.kind} ${s.running}/${s.max}`);
    return s.ok ? 0 : 1;
  }
  if (cmd === "status") {
    const root = o.repo ? path.resolve(o.repo) : findBoardRoot(process.cwd());
    const now = Date.now();
    if (!root) {
      if (o.json) console.log(JSON.stringify({ at: new Date(now).toISOString(), tickets: [], counts: { building: 0, ready: 0, runs: 0 } }));
      else if (o.line) { /* empty output */ }
      else console.log("no board found — nothing active");
      return 0;
    }
    const data = statusData(root, { ticket: o.ticket, session: o.session });
    if (o.json) {
      console.log(JSON.stringify({ at: data.at, tickets: data.tickets, counts: data.counts }));
    } else if (o.line) {
      if (data.line) console.log(data.line);
    } else {
      console.log(statusTable(data.tickets));
      console.log(`counts: building ${data.counts.building}, ready ${data.counts.ready}, runs ${data.counts.runs}`);
    }
    return 0;
  }
  throw new Usage(`unknown command "${cmd}"`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(`dispatch: ${e instanceof Error ? e.message : e}`);
    process.exit(2);
  }
}
