// ---------------------------------------------------------------------------
// Time-window sweep (M1c-ii, plan § Schemas: Coverage, plus the sweep entry).
//
// runSweep({since, until, includeScratch, metaExclusions}) -> {
//   schema: 1,
//   window: {since, until},
//   timeline,   // timeline.mjs timeline() over every source
//   graph,      // graph.mjs buildGraph(timeline, identity)
//   coverage,   // coverage(sources, {since, until})
// }
//
//
// Window parsing: `Nh`, `Nd`, `Nw` or an ISO time (plan § Watermark). Explicit
// windows are parsed to epoch ms and never move any watermark (there is none
// yet -- M3b). The sweep is read-only and writes no file anywhere.
// ---------------------------------------------------------------------------

import fs from "fs";
import path from "path";
import { home, orchRoot, opencodeDb, mailboxDb, claudeProjectsDir } from "./paths.mjs";
import { isoToMs, msBound } from "./util.mjs";
import { events as ccEvents } from "./cc.mjs";
import { events as ocEvents } from "./oc.mjs";
import { events as peerEvents } from "./peer.mjs";
import { events as streamEvents } from "./stream.mjs";
import { events as deskEvents } from "./desk.mjs";
import { events as boardEvents } from "./board.mjs";
import { events as receiptsEvents } from "./receipts.mjs";
import { buildIdentity, desktopAliases, isExcluded, timeline } from "./timeline.mjs";
import { peers } from "./peer.mjs";
import { buildGraph } from "./graph.mjs";
import { sweepTrace } from "./util.mjs";

// Coerce a window bound to epoch ms, or null for "no bound".
// Accepts `Nh` / `Nd` / `Nw` (relative to now) or an ISO-8601 time.
export function parseWindow(input) {
  if (input == null) return null;
  if (typeof input === "number") return Number.isFinite(input) ? input : null;
  const s = String(input).trim();
  if (!s) return null;
  const m = /^(\d+)(h|d|w)$/.exec(s);
  if (m) {
    const n = Number(m[1]);
    const multiplier = m[2] === "h" ? 3600 : m[2] === "d" ? 86400 : 604800;
    return Date.now() - n * multiplier * 1000;
  }
  const ms = msBound(s);
  return ms;
}

// The streams directory, resolved at call time.
function streamsDir() {
  return path.join(orchRoot(), "streams");
}

// One coverage row per source. `skip` is the same bound predicate runSweep
// binds to `isExcluded({file: p}, {includeScratch, metaExclusions})`, so
// coverage and timeline agree on what is opened (and what is excluded).
export function coverage(sources, { since = null, until = null, skip = () => false, fromTo = null } = {}) {
  const sinceMs = msBound(since);
  const untilMs = msBound(until);
  const out = [];
  for (const src of sources) {
    const source = String(src.source || src);
    let status = "ok";
    let from = null;
    let to = null;
    let note = "";
    let pathLabel = null;
    let exists = true;
    if (src.path != null) {
      pathLabel = String(src.path);
      try {
        fs.statSync(pathLabel);
      } catch {
        exists = false;
      }
    }
    if (!exists) {
      status = "missing";
      note = `source not found: ${pathLabel != null ? pathLabel : source}`;
    } else {
      // from/to are the oldest/newest event `at` in the window, taken from the
      // rows that survived timeline()'s per-row refPath post-filter. runSweep
      // folds those bounds in one pass over the timeline it already built (no
      // second source read) and passes them via fromTo; a row excluded post-hoc
      // never contributes to from/to. Without fromTo, fall back to re-reading
      // the source so coverage() keeps working standalone for its own tests.
      const bounds = fromTo && fromTo.has(source) ? fromTo.get(source) : null;
      if (bounds) {
        from = bounds.from;
        to = bounds.to;
      } else {
        // skip guards Vault/.vault/scratch refs before they are opened, same as
        // timeline(); from/to are the oldest/newest event `at` in the window.
        const ats = [];
        try {
          const iter = src.events ? src.events({ since, until, skip }) : src;
          for (const row of iter) {
            if (row && row.at) ats.push(String(row.at));
          }
        } catch {}
        ats.sort();
        if (ats.length) {
          from = ats[0];
          to = ats[ats.length - 1];
        }
      }
      // A CC window that starts before the oldest surviving transcript is
      // partial: transcripts older than cleanupPeriodDays (from
      // ~/.claude/settings.json when present) or the oldest transcript mtime
      // may have been cleaned up.
      if (src.source === "cc" && sinceMs != null) {
        const oldest = oldestSurvivingCc();
        if (oldest && sinceMs < oldest) {
          status = "partial";
          note = `window starts before oldest surviving CC transcript (${new Date(oldest).toISOString()}); earlier transcripts may have been cleaned up`;
        }
      }
    }
    out.push({ source, status, from, to, note });
  }
  out.sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
  return out;
}

// Oldest surviving CC transcript: now - cleanupPeriodDays when
// ~/.claude/settings.json sets it, else the oldest transcript mtime. null when
// there is nothing to bound against.
function oldestSurvivingCc() {
  const homeDir = home();
  let cutoff = null;
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(homeDir, ".claude", "settings.json"), "utf8"));
    const days = Number(settings && settings.cleanupPeriodDays);
    if (Number.isFinite(days) && days > 0) cutoff = Date.now() - days * 86400000;
  } catch {}
  if (cutoff !== null) return cutoff;
  const projectsDir = claudeProjectsDir();
  let oldest = null;
  try {
    if (fs.existsSync(projectsDir)) {
      for (const project of fs.readdirSync(projectsDir)) {
        const projDir = path.join(projectsDir, project);
        let stat;
        try { stat = fs.statSync(projDir); } catch { continue; }
        if (!stat.isDirectory()) continue;
        for (const f of fs.readdirSync(projDir)) {
          if (!f.endsWith(".jsonl")) continue;
          let m;
          try { m = fs.statSync(path.join(projDir, f)).mtimeMs; } catch { continue; }
          if (oldest === null || m < oldest) oldest = m;
        }
      }
    }
  } catch {}
  return oldest;
}

// Stream states held on the stream pointers (.json files): {name, held_session}
// fed into the identity join table (held_by_stream) and used to discover board
// repositories (the stream's `repo` field).
function streamStates() {
  const out = [];
  try {
    const sdir = streamsDir();
    for (const f of fs.readdirSync(sdir).filter((f) => f.endsWith(".json"))) {
      let s;
      try { s = JSON.parse(fs.readFileSync(path.join(sdir, f), "utf8")); } catch { continue; }
      if (s && s.held_session) out.push({ name: f.slice(0, -".json".length), held_session: s.held_session });
    }
  } catch {}
  return out;
}

// Repository directories named by stream state files (streams/*.json "repo"
// field). Each candidate is passed through isExcluded before any fs call on it,
// so nothing under ~/Vault or ~/.vault is ever probed (hard constraint).
function boardRepos({ includeScratch = false, metaExclusions = [] } = {}) {
  // A Set so two streams naming the same repo yield it once; skip empty and
  // non-directory values so a dead stream pointer never enters the sweep.
  const repos = new Set();
  try {
    const sdir = streamsDir();
    for (const f of fs.readdirSync(sdir).filter((f) => f.endsWith(".json"))) {
      let s;
      try { s = JSON.parse(fs.readFileSync(path.join(sdir, f), "utf8")); } catch { continue; }
      if (!s || typeof s.repo !== "string" || !s.repo) continue;
      if (isExcluded({ file: s.repo }, { includeScratch, metaExclusions })) continue;
      let stat;
      try { stat = fs.statSync(s.repo); } catch { continue; }
      if (!stat.isDirectory()) continue;
      repos.add(s.repo);
    }
  } catch {}
  return [...repos];
}

export function runSweep({
  since = null,
  until = null,
  includeScratch = false,
  metaExclusions = [],
} = {}) {
  const sinceMs = parseWindow(since);
  const untilMs = parseWindow(until);
  const skip = (p) => isExcluded({ file: p }, { includeScratch, metaExclusions });

  const repos = boardRepos({ includeScratch, metaExclusions });
  const boardPath = repos.length ? path.join(repos[0], ".opencode", "board", "tickets") : null;

  const sources = [
    { source: "cc", events: ccEvents, path: claudeProjectsDir() },
    { source: "oc", events: ocEvents, path: opencodeDb() },
    { source: "peer", events: peerEvents, path: mailboxDb() },
    { source: "stream", events: streamEvents, path: streamsDir() },
    { source: "desk", events: deskEvents, path: path.join(orchRoot(), "desk-daemon", "escalations.jsonl") },
    {
      source: "board",
      events: (opts) => boardEvents({ repos, ...opts }),
      path: boardPath,
    },
    { source: "receipt", events: receiptsEvents, path: streamsDir() },
  ];

  const identity = buildIdentity({
    desktopMeta: desktopAliases(),
    peers: peers(),
    streams: streamStates(),
    boardSteps: [],
  });

  const rows = timeline({
    sources,
    since: sinceMs,
    until: untilMs,
    includeScratch,
    metaExclusions,
    identity,
  });

  const graph = buildGraph(rows, identity);
  sweepTrace("buildGraph", rows.length);

  // One pass over the already-built timeline: per-source min/max `at` so
  // coverage() does not re-read every source a second time.
  const fromTo = new Map();
  for (const row of rows) {
    const a = row.at;
    if (a == null) continue;
    const s = row.source;
    const b = fromTo.get(s);
    if (!b) fromTo.set(s, { from: a, to: a });
    else {
      if (a < b.from) b.from = a;
      if (a > b.to) b.to = a;
    }
  }

  const coverageRows = coverage(sources, { since: sinceMs, until: untilMs, skip, fromTo });
  sweepTrace("coverage", rows.length);

  return {
    schema: 1,
    window: {
      since: sinceMs != null ? new Date(sinceMs).toISOString() : null,
      until: untilMs != null ? new Date(untilMs).toISOString() : null,
    },
    timeline: rows,
    graph,
    coverage: coverageRows,
  };
}
