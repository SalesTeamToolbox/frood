// ---------------------------------------------------------------------------
// Timeline normaliser + identity + exclusions (M1c-i, plan § Schemas).
//
// Turns the rows emitted by the bin/learn/* events() generators into one
// timeline: timestamps normalised to ISO-8601 UTC, one canonical id per
// session (identity join), excluded refs dropped before anything is opened,
// and rows sorted by (at, source, JSON of ref) so output is deterministic.
//
// Every source generator receives a `skip(path)` predicate (bound at call
// time) and checks it before opening any file/db path. timeline() passes
// `skip: (p) => isExcluded({file: p}, opts)` so Vault/.vault/scratch refs
// are never opened by the source.
//
// Rows keep every Event field (plan § Schemas: at, source, session, harness,
// repo, stream, kind, data, ref); only `at` is normalised and `session` is
// mapped through identity. When a session is remapped, data.alias holds the
// original id. `ref` is kept as the original object (file/path/line).
//
// Reads no files except through the module exports it imports
// (cc.desktopSessionsDir for desktopAliases), so every function here is
// testable with literals.
// ---------------------------------------------------------------------------

import fs from "fs";
import os from "os";
import path from "path";
import { desktopSessionsDir } from "./cc.mjs";
import { sweepTrace } from "./util.mjs";

// Coerce one timestamp to an ISO-8601 UTC string, or null.
//
// Accepted shapes (exactly four):
//   * unix ms — number or numeric string >= 1e12
//   * unix s  — number or numeric string < 1e12
//   * sqlite time_created — integer ms (same as unix ms)
//   * ISO string with Z or an explicit local offset (±hh:mm / ±hhmm)
// Anything else — including offset-less datetimes and date-only strings — -> null.
export function normaliseAt(x) {
  if (x == null) return null;
  if (typeof x === "number") {
    if (!Number.isFinite(x)) return null;
    const ms = x >= 1e12 ? x : x * 1000;
    const d = new Date(ms);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof x === "string") {
    const trimmed = x.trim();
    if (trimmed === "") return null;
    const n = Number(trimmed);
    if (!Number.isNaN(n) && /^[+-]?\d+(\.\d+)?$/.test(trimmed)) {
      const ms = n >= 1e12 ? n : n * 1000;
      const d = new Date(ms);
      return isNaN(d.getTime()) ? null : d.toISOString();
    }
    // ISO string: require Z or an explicit offset so offset-less datetimes and
    // date-only strings are rejected (and the result is not TZ-dependent).
    if (!/[Zz]$|[+-]\d{2}:?\d{2}$/.test(trimmed)) return null;
    const d = parseIsoOffset(trimmed);
    return d ? d.toISOString() : null;
  }
  return null;
}

// Parse an ISO-8601 string, tolerating offsets without a colon (+0530 / -0500).
function parseIsoOffset(s) {
  const d = new Date(s);
  if (!isNaN(d.getTime())) return d;
  const m = s.match(/^(.+)([+-]\d{2})(\d{2})$/);
  if (m) {
    const d2 = new Date(`${m[1]}${m[2]}:${m[3]}`);
    if (!isNaN(d2.getTime())) return d2;
  }
  return null;
}

// One canonical id per session. canonical = CC transcript id or OpenCode
// `ses_` id. Aliases: desktop `local_` id (via cliSessionId), peer-mail
// `session_id` (= $CLAUDE_CODE_SESSION_ID for CC, `ses_` for OC), stream
// `held_session`, board `by`. An alias that resolves to nothing stays its own
// node with resolved:false (never dropped). An empty cliSessionId is no alias.
export function buildIdentity({
  peers = [],
  desktopMeta = [],
  streams = [],
  boardSteps = [],
} = {}) {
  const nodes = new Map();
  const desktopTarget = new Map(); // localId -> cliSessionId (null or "" means none)

  const register = (id, resolved) => {
    if (id == null || String(id) === "") return;
    const key = String(id);
    if (!nodes.has(key)) nodes.set(key, { id: key, resolved: !!resolved });
  };

  for (const p of peers) register(p.session_id, true);
  // streams items carry {name, held_session}; held_by_stream maps stream name
  // to its held_session so graph.mjs can resolve the stream's holder at a time.
  const heldByStream = new Map();
  for (const s of streams) {
    register(s.held_session, true);
    if (s.name) heldByStream.set(s.name, s.held_session);
  }
  for (const b of boardSteps) register(b.by, true);

  for (const d of desktopMeta) {
    const localId = String(d.localId);
    register(localId, false);
    const cli = d.cliSessionId == null ? null : String(d.cliSessionId);
    desktopTarget.set(localId, cli);
    if (cli) register(cli, true);
  }

  function canonical(id) {
    if (id == null) return id;
    const key = String(id);
    const target = desktopTarget.get(key);
    if (target) return target; // "" or null -> not an alias, stays its own node
    return key;
  }

  // Desktop `parentSessionId` links: each desktop metadata file may name the
  // session that started it (the desktop app's `parentSessionId`). Links are
  // between canonical ids so aliases collapse; buildGraph turns them into
  // `parent` edges (child -> parent) and sets each child node's `parent`.
  const parents = [];
  for (const d of desktopMeta) {
    if (!d.parentSessionId) continue;
    const child = canonical(d.cliSessionId || d.localId);
    const parent = canonical(d.parentSessionId);
    if (child && parent && child !== parent) parents.push({ child, parent, ref: d.ref });
  }

  return { canonical, nodes, parents, heldByStream };
}

// Read-only listing of `local_*.json` desktop session metadata files under
// desktopSessionsDir(), bound at call time (no import-time constant).
// Each entry carries `localId`, `cliSessionId` (the transcript id the desktop
// app maps it to), `title`, `parentSessionId` (the session that started it,
// when the desktop metadata records one) and `ref` ({file} of the metadata
// file). `parentSessionId` feeds the graph's `parent` edges (see graph.mjs).
export function desktopAliases() {
  const root = desktopSessionsDir();
  const out = [];
  let accounts;
  try {
    accounts = fs.readdirSync(root);
  } catch {
    return out;
  }
  for (const account of accounts) {
    let orgs;
    try {
      orgs = fs.readdirSync(path.join(root, account));
    } catch {
      continue;
    }
    for (const org of orgs) {
      let files;
      try {
        files = fs.readdirSync(path.join(root, account, org));
      } catch {
        continue;
      }
      for (const f of files) {
        if (!/^local_.*\.json$/.test(f)) continue;
        const filePath = path.join(root, account, org, f);
        let meta;
        try {
          meta = JSON.parse(fs.readFileSync(filePath, "utf8"));
        } catch {
          continue;
        }
        const localId = f.replace(/\.json$/, "");
        out.push({
          localId,
          cliSessionId: meta && typeof meta.cliSessionId === "string" ? meta.cliSessionId : null,
          title: meta && typeof meta.title === "string" ? meta.title : null,
          parentSessionId: meta && typeof meta.parentSessionId === "string" ? meta.parentSessionId : null,
          ref: { file: filePath },
        });
      }
    }
  }
  return out;
}

// True for any ref (string or {file, ...} object) under ~/Vault, ~/.vault,
// a Claude project dir whose slug marks scratch/tmp (`-tmp-`, `/tmp/`,
// `scratchpad`) unless includeScratch, plus anything in metaExclusions (default []).
// `metaExclusions` entries match a ref's full path OR its basename, so a list
// of bare basenames (e.g. META_REVIEW_EXCLUSION hook names) excludes any ref
// carrying that basename. sweep.mjs passes META_REVIEW_EXCLUSION names through
// unchanged.
export function isExcluded(ref, { includeScratch = false, metaExclusions = [] } = {}) {
  if (ref == null) return false;
  let p;
  if (typeof ref === "string") p = ref;
  else if (typeof ref === "object") {
    p = ref.file != null ? String(ref.file) : ref.path != null ? String(ref.path) : null;
  } else p = String(ref);
  if (p == null) return false;
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  const vaultHome = path.join(home, "Vault");
  const vaultDot = path.join(home, ".vault");
  if (p === vaultHome || p.startsWith(vaultHome + path.sep)) return true;
  if (p === vaultDot || p.startsWith(vaultDot + path.sep)) return true;
  if (metaExclusions.includes(p) || metaExclusions.includes(path.basename(p))) return true;
  if (!includeScratch) {
    const lower = p.toLowerCase();
    if (lower.includes("-tmp-") || lower.includes("/tmp/") || lower.includes("scratchpad")) return true;
  }
  return false;
}

// The ref path carried by a row: row.ref.file, row.ref.path or row.ref.db.
// `ref.db` is included so rows from db sources (oc, peer: ref {db, table, id})
// are re-checked by timeline's exclusion post-filter too; their own `skip`
// predicate already guards them before open, this is belt and braces.
function refPath(row) {
  if (!row || !row.ref || typeof row.ref !== "object") return null;
  return row.ref.file != null ? String(row.ref.file)
    : row.ref.path != null ? String(row.ref.path)
    : row.ref.db != null ? String(row.ref.db)
    : null;
}

// Symbol key holding the precomputed JSON.stringify(ref) sort key for a row.
// Defined non-enumerable (Object.defineProperty) so it never appears in the
// emitted timeline and is omitted by JSON.stringify / Object.keys; it only lets
// the sort comparator compare precomputed keys instead of stringifying on every
// comparison. (Symbol keys are already skipped by JSON.stringify, but a plain
// assignment would make the key enumerable and surface in {...row} copies.)
const REF_SORT_KEY = Symbol("ref.sortKey");

// Merge the given generators' rows into one timeline, sorted by
// (at, source, JSON of ref). Each source's events({since, until, skip}) is
// called with a skip predicate; sources check it before opening any path.
// timeline() passes skip: (p) => isExcluded({file: p}, opts) so excluded refs
// are dropped before the source opens them. Rows keep every Event field;
// only `at` is normalised and `session` is mapped through identity. When a
// session is remapped, data.alias holds the original id.
export function timeline({
  sources = [],
  since = null,
  until = null,
  includeScratch = false,
  metaExclusions = [],
  identity,
  skip,
} = {}) {
  const iden = identity || buildIdentity({});
  const sourceSkip = skip != null ? skip : (p) => isExcluded({ file: p }, { includeScratch, metaExclusions });
  const rows = [];

  for (let si = 0; si < sources.length; si += 1) {
    const src = sources[si];
    const events = src && src.events ? src.events : src;
    let iter;
    try {
      iter = events({ since, until, skip: sourceSkip });
    } catch {
      continue;
    }
    if (!iter || typeof iter[Symbol.iterator] !== "function") continue;
    for (const row of iter) {
      if (!row || typeof row !== "object") continue;
      const rp = refPath(row);
      if (isExcluded(rp != null ? { file: rp } : null, { includeScratch, metaExclusions })) continue;
      const at = normaliseAt(row.at);
      const session = iden.canonical(row.session);
      const out = { ...row, at, session };
      // Precompute the ref sort key once per row (O(n) total) so the comparator
      // below never calls JSON.stringify per comparison (O(n log n) avoided).
      // Non-enumerable: it never surfaces in output or {...row} copies.
      Object.defineProperty(out, REF_SORT_KEY, {
        value: JSON.stringify(row.ref),
        enumerable: false,
      });
      if (row.session != null && session !== row.session) {
        out.data = { ...row.data, alias: row.session };
      }
      rows.push(out);
    }
    const srcName = src && src.source != null ? String(src.source) : `source[${si}]`;
    sweepTrace(`timeline:${srcName}`, rows.length);
  }

  rows.sort((a, b) => {
    const aAt = a.at == null ? "" : a.at;
    const bAt = b.at == null ? "" : b.at;
    if (aAt !== bAt) return aAt < bAt ? -1 : 1;
    if (a.source !== b.source) return a.source < b.source ? -1 : 1;
    // Precomputed per-row sort key: identical order to JSON.stringify(ref)
    // but stringified once per row instead of once per comparison.
    const aRef = a[REF_SORT_KEY];
    const bRef = b[REF_SORT_KEY];
    return aRef < bRef ? -1 : aRef > bRef ? 1 : 0;
  });
  sweepTrace("timeline.sort", rows.length);

  return rows;
}
