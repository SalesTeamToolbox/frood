// ---------------------------------------------------------------------------
// Timeline normaliser + identity + exclusions (M1c-i, plan § Schemas).
//
// Turns the rows emitted by the bin/learn/* events() generators into one
// timeline: timestamps normalised to ISO-8601 UTC, one canonical id per
// session (identity join), excluded refs dropped before anything is opened,
// and rows sorted by (at, source, ref) so output is deterministic.
//
// Reads no files except through the module exports it imports
// (cc.desktopSessionsDir for desktopAliases), so every function here is
// testable with literals.
// ---------------------------------------------------------------------------

import fs from "fs";
import path from "path";
import { desktopSessionsDir } from "./cc.mjs";
import { isoToMs, msBound } from "./util.mjs";

// Coerce one timestamp to an ISO-8601 UTC string, or null.
//
// Accepted shapes:
//   * unix ms — number or numeric string >= 1e12
//   * unix s  — number or numeric string < 1e12
//   * sqlite time_created — integer ms (same as unix ms)
//   * ISO string with a local offset (…-05:00, …+0530) or Z
// Anything else -> null.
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
    // ISO string, possibly with a local offset (Z or ±hh:mm / ±hhmm).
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
// node with resolved:false (never dropped).
export function buildIdentity({
  peers = [],
  desktopMeta = [],
  streams = [],
  boardSteps = [],
} = {}) {
  const nodes = new Map();
  const desktopTarget = new Map(); // localId -> cliSessionId (or null)

  const register = (id, resolved) => {
    if (id == null || String(id) === "") return;
    const key = String(id);
    if (!nodes.has(key)) nodes.set(key, { id: key, resolved: !!resolved });
  };

  // Canonical sources: peer session_id, stream held_session, board by.
  for (const p of peers) register(p.session_id, true);
  for (const s of streams) register(s.held_session, true);
  for (const b of boardSteps) register(b.by, true);

  // Desktop aliases: localId -> cliSessionId.
  for (const d of desktopMeta) {
    const localId = String(d.localId);
    register(localId, false);
    desktopTarget.set(localId, d.cliSessionId == null ? null : String(d.cliSessionId));
    if (d.cliSessionId) register(d.cliSessionId, true);
  }

  // Canonical form of an id: desktop aliases resolve to cliSessionId when known,
  // otherwise the id is its own canonical (unresolved node).
  function canonical(id) {
    if (id == null) return id;
    const key = String(id);
    const target = desktopTarget.get(key);
    if (target != null) return target;
    return key;
  }

  return { canonical, nodes };
}

// Read-only listing of `local_*.json` desktop session metadata files under
// desktopSessionsDir(), bound at call time (no import-time constant).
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
        });
      }
    }
  }
  return out;
}

// True for any ref path under ~/Vault, ~/.vault, or a Claude project dir whose
// slug marks scratch/tmp (`-tmp-`, `/tmp/`, `scratchpad`) unless includeScratch,
// plus anything in metaExclusions (default []).
export function isExcluded(ref, { includeScratch = false, metaExclusions = [] } = {}) {
  if (ref == null) return false;
  const p = String(ref);
  const home = process.env.HOME || process.env.USERPROFILE || require("os").homedir();
  const vaultHome = path.join(home, "Vault");
  const vaultDot = path.join(home, ".vault");
  if (p === vaultHome || p.startsWith(vaultHome + path.sep)) return true;
  if (p === vaultDot || p.startsWith(vaultDot + path.sep)) return true;
  if (metaExclusions.includes(p)) return true;
  if (!includeScratch) {
    const lower = p.toLowerCase();
    if (lower.includes("-tmp-") || lower.includes("/tmp/") || lower.includes("scratchpad")) return true;
  }
  return false;
}

// The ref path carried by a row: row.ref.file or row.ref.path.
function refPath(row) {
  if (!row || !row.ref || typeof row.ref !== "object") return null;
  return row.ref.file != null ? String(row.ref.file) : row.ref.path != null ? String(row.ref.path) : null;
}

// Merge the given generators' rows into one timeline, sorted by (at, source,
// ref). sources is an array of { source, events } where events({since, until})
// is a generator (a bare generator function is also accepted).
//
// Rows are filtered: excluded refs are dropped before anything is opened
// (timeline itself never opens files — it only reads row.ref), `at` is
// normalised via normaliseAt, and `session` is mapped through identity.canonical.
export function timeline({
  sources = [],
  since = null,
  until = null,
  includeScratch = false,
  metaExclusions = [],
  identity,
} = {}) {
  const iden = identity || buildIdentity({});
  const rows = [];

  for (const src of sources) {
    // A source is a generator function/iterable, or { events } wrapping one.
    const events = src && src.events ? src.events : src;
    let iter;
    try {
      iter = events({ since, until });
    } catch {
      continue;
    }
    if (!iter || typeof iter[Symbol.iterator] !== "function") continue;
    for (const row of iter) {
      if (!row || typeof row !== "object") continue;
      const rp = refPath(row);
      if (isExcluded(rp, { includeScratch, metaExclusions })) continue;
      const at = normaliseAt(row.at);
      const source = row.source;
      const session = iden.canonical(row.session);
      const ref = rp != null ? rp : "";
      rows.push({ at, source, session, ref, row });
    }
  }

  rows.sort((a, b) => {
    const aAt = a.at == null ? "" : a.at;
    const bAt = b.at == null ? "" : b.at;
    if (aAt !== bAt) return aAt < bAt ? -1 : 1;
    if (a.source !== b.source) return a.source < b.source ? -1 : 1;
    return a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0;
  });

  return rows.map(({ at, source, session, ref }) => ({ at, source, session, ref }));
}
