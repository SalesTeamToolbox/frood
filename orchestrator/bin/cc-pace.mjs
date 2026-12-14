#!/usr/bin/env node
// Claude Code weekly pace model (cc-pacing M2). Pure model over the M1 snapshots (cc-usage.mjs) + a status CLI.
// States, first match wins: off -> unknown -> over (5h >= 85) -> over (weekly >= 100 - reserve) -> on (E < 12)
// -> over (projected >= 95) -> under (hysteresis) -> on.
// All numbers are percentage points of the weekly limit; H = hours to the weekly reset, E = 168 - H.
//
//   node cc-pace.mjs [status] [--json]
// `status` prints ONE line (<= 100 chars, no leading "pace": workers-view prefixes it) and exits 0 for every
// state. Last state (hysteresis only) lives in <orchDir()>/cc-pace-state.json, rewritten atomically on change.
// Env: ORCH_NO_PACE=1 -> off. Exit 2 on unknown commands/flags. No network, no child processes.
// `--json` also carries `line` (the text line) and `ledger` (shadow nowcast from cc-ledger.json, read-only, or null);
// neither changes the state, the text output or cc-pace-state.json (cc-pacing-v2 A2).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { orchDir, loadLimits } from "./usage.mjs";
import { readLatest, readHistory } from "./cc-usage.mjs";
import { DEFAULT_WEIGHTS, loadWeights, loadState as loadLedgerState, weightBetween, fit } from "./cc-ledger.mjs";

const HOUR = 3600 * 1000;
const WEEK_H = 168;
// ledger (cc-pacing-v2 A2): the transcript-ledger nowcast, shown beside the pace in `status --json` only. Shadow:
// it never changes the state. `mode` is always "shadow" here (A5 adds "on").
export const DEFAULTS = Object.freeze({
  enabled: true, weekly_reserve_pct: 20, reserve_floor_hours: 12, stale_hours: 2, margin: 5,
  ledger: Object.freeze({ weights: DEFAULT_WEIGHTS, fresh_minutes: 30, mode: "shadow" }),
});

/** Defaults overlaid with a (possibly partial or junk) cc config; non-numeric numbers fall back to the default. */
export function withDefaults(cc) {
  const out = { ...DEFAULTS };
  const ledger = { weights: loadWeights({ cc }), fresh_minutes: DEFAULTS.ledger.fresh_minutes, mode: "shadow" };
  if (cc && typeof cc === "object") {
    if (typeof cc.enabled === "boolean") out.enabled = cc.enabled;
    for (const k of ["weekly_reserve_pct", "reserve_floor_hours", "stale_hours", "margin"]) {
      if (Number.isFinite(cc[k])) out[k] = cc[k];
    }
    if (cc.ledger && typeof cc.ledger === "object" && Number.isFinite(cc.ledger.fresh_minutes)) {
      ledger.fresh_minutes = cc.ledger.fresh_minutes;
    }
  }
  out.ledger = ledger;
  return out;
}

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/** Weekly reserve in points: weekly_reserve_pct at week start, falling linearly to 0 at reserve_floor_hours. */
export function reserve(H, cfg = DEFAULTS) {
  const c = withDefaults(cfg);
  const span = WEEK_H - c.reserve_floor_hours;
  if (!(span > 0)) return 0;
  return c.weekly_reserve_pct * clamp((H - c.reserve_floor_hours) / span, 0, 1);
}

/** Weekly pct expected at the reset: current + rate (%/h) over the H hours left + margin. */
export function projected(weeklyPct, rate, H, margin = DEFAULTS.margin) {
  return weeklyPct + rate * H + margin;
}

const ms = (v) => (v == null ? NaN : Date.parse(v));
const usable = (s) => s && typeof s === "object" && Number.isFinite(ms(s.at));

function blank(state, reason, at = null, extra = {}) {
  return { state, reason, weekly: null, projected: null, reserve: null, rate: null, hours_to_reset: null, five_hour: null, fable: null, at, ...extra };
}

/**
 * Pure pace state. snapshots: M1 records (any order, duplicates fine); newest `at` is current.
 * now: ms. prev: last state ("under" | {state:"under"} | null) for hysteresis.
 */
export function paceState(snapshots, cfg, now, prev = null) {
  const c = withDefaults(cfg);
  const list = (Array.isArray(snapshots) ? snapshots : []).filter(usable).sort((a, b) => ms(a.at) - ms(b.at));
  const cur = list.length ? list[list.length - 1] : null;
  if (!c.enabled) return blank("off", "disabled", cur?.at ?? null);
  if (!cur) return blank("unknown", "no snapshot");
  const ageH = (now - ms(cur.at)) / HOUR;
  if (ageH > c.stale_hours) return blank("unknown", `stale ${Math.floor(ageH)}h`, cur.at, { age_hours: ageH });
  const wk = cur.weekly;
  if (!wk || typeof wk !== "object" || !Number.isFinite(wk.pct)) return blank("unknown", "no weekly window", cur.at);
  const resetMs = ms(wk.resets_at);
  if (!Number.isFinite(resetMs)) return blank("unknown", "weekly reset missing", cur.at);
  if (resetMs <= now) return blank("unknown", "weekly reset past", cur.at);

  const H = (resetMs - now) / HOUR;
  const E = WEEK_H - H;
  const avg = wk.pct / Math.max(E, 1 / 60); // E <= 0 only on a bogus reset > 168 h away: keep it finite
  let recent = null;
  const win = list.filter((s) => ms(s.at) >= now - 24 * HOUR && ms(s.at) <= now
    && s.weekly && Number.isFinite(s.weekly.pct) && s.weekly.resets_at === wk.resets_at);
  if (win.length >= 2) {
    const a = win[0];
    const b = win[win.length - 1];
    const spanH = (ms(b.at) - ms(a.at)) / HOUR;
    if (spanH >= 4) recent = (b.weekly.pct - a.weekly.pct) / spanH;
  }
  const rate = Math.max(avg, recent ?? avg);
  const proj = projected(wk.pct, rate, H, c.margin);
  const rsv = reserve(H, c);
  const fh = cur.five_hour;
  const fhResets = ms(fh?.resets_at);
  const five = !fh || !Number.isFinite(fh.pct) || (Number.isFinite(fhResets) && fhResets < now) ? 0 : fh.pct;
  const fable = cur.fable && Number.isFinite(cur.fable.pct) ? { pct: cur.fable.pct, state: cur.fable.pct >= 85 ? "over" : "ok" } : null;

  const base = { weekly: wk.pct, projected: proj, reserve: rsv, rate, avg, recent, hours_to_reset: H, five_hour: five, fable, at: cur.at, weekly_resets_at: wk.resets_at };
  const out = (state, reason) => ({ state, reason, ...base });
  if (five >= 85) return out("over", `5h ${five}% >= 85`);
  if (wk.pct >= 100 - rsv) return out("over", `weekly ${wk.pct}% >= ${(100 - rsv).toFixed(1)} (100 - reserve)`);
  if (E < 12) return out("on", `early week (E ${E.toFixed(1)}h < 12)`); // projection from < 12 h of data is noise
  if (proj >= 95) return out("over", `projected ${proj.toFixed(1)} >= 95`);
  const prevState = typeof prev === "string" ? prev : prev?.state ?? null;
  const ceiling = prevState === "under" ? 85 : 80;
  if (proj <= ceiling && five < 60) return out("under", `projected ${proj.toFixed(1)} <= ${ceiling}`);
  return out("on", `projected ${proj.toFixed(1)}`);
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pad2 = (n) => String(n).padStart(2, "0");

/** One status line (<= 100 chars). Weekday/hour of the weekly reset are local time (TZ). */
export function statusLine(r) {
  let s;
  if (r.state === "off") s = "OFF";
  else if (r.state === "unknown") s = `UNKNOWN (${r.reason})`;
  else {
    const d = new Date(r.weekly_resets_at);
    const at = Number.isNaN(d.getTime()) ? "" : ` @${DAYS[d.getDay()]}${pad2(d.getHours())}`;
    const fable = r.fable ? `${Math.round(r.fable.pct)}%` : "n/a";
    s = `${r.state.toUpperCase()} wk ${Math.round(r.weekly)}%→${Math.round(r.projected)}%${at} rsv ${Math.round(r.reserve)}% 5h ${Math.round(r.five_hour)}% fable ${fable}`;
  }
  return s.replace(/\s+/g, " ").slice(0, 100);
}

/**
 * Shadow nowcast (A2), pure. r: a paceState result; ledgerState: cc-ledger state ({scanned_at, buckets});
 * snapshots: cc-usage records for the fit; cfg: a cc config (withDefaults applied here); now: ms.
 * null when there is no ledger, it is older than cfg.ledger.fresh_minutes, k is null, or r.weekly/r.at are unusable.
 * Else {k, rms, pairs, unmetered, scanned_at, nowcast_weekly, ledger_rate}:
 * nowcast_weekly = max(weekly, weekly + k·w(since r.at)); ledger_rate = k·w(last 24 h)/24 (%/h).
 */
export function ledgerShadow(r, ledgerState, snapshots, cfg, now) {
  if (!r || typeof r !== "object" || !ledgerState || typeof ledgerState !== "object") return null;
  const c = withDefaults(cfg).ledger;
  const scanned = ms(ledgerState.scanned_at);
  if (!Number.isFinite(scanned) || !Number.isFinite(now) || now - scanned > c.fresh_minutes * 60 * 1000) return null;
  const at = ms(r.at);
  if (!Number.isFinite(r.weekly) || !Number.isFinite(at)) return null;
  const buckets = ledgerState.buckets && typeof ledgerState.buckets === "object" ? ledgerState.buckets : {};
  const f = fit(Array.isArray(snapshots) ? snapshots : [], buckets, { now, weights: c.weights });
  if (f.k == null || !Number.isFinite(f.k)) return null;
  const since = weightBetween(buckets, c.weights, at, now);
  const day = weightBetween(buckets, c.weights, now - 24 * HOUR, now);
  return {
    k: f.k, rms: f.rms, pairs: f.pairs, unmetered: f.unmetered, scanned_at: ledgerState.scanned_at,
    nowcast_weekly: Math.max(r.weekly, r.weekly + f.k * since),
    ledger_rate: (f.k * day) / 24,
  };
}

/** When paceState returned `unknown` because the newest snapshot is stale
 *  (`reason` starts with `stale `), return `{ weekly, at }` taken from that same
 *  newest stale record — so `ledgerShadow` can nowcast from a real weekly window
 *  even though the pace itself stays `unknown` with `weekly: null`. Returns null
 *  when there is no usable stale snapshot (no weekly/at, reset-past window, or
 *  not the stale case). The pace result is never altered by this. */
export function staleWeeklyBase(r, snaps, now = Date.now()) {
  if (!r || typeof r !== "object" || r.state !== "unknown") return null;
  if (typeof r.reason !== "string" || !r.reason.startsWith("stale ")) return null;
  const list = (Array.isArray(snaps) ? snaps : []).filter(usable).sort((a, b) => ms(a.at) - ms(b.at));
  const cur = list.length ? list[list.length - 1] : null;
  if (!cur) return null;
  const wk = cur.weekly;
  if (!wk || typeof wk !== "object" || !Number.isFinite(wk.pct)) return null;
  const at = ms(cur.at);
  if (!Number.isFinite(at)) return null;
  const resets = typeof wk.resets_at === "string" ? Date.parse(wk.resets_at) : NaN;
  if (!Number.isFinite(resets) || resets <= now) return null; // reset-past: never nowcast across a weekly reset
  return { weekly: wk.pct, at: cur.at };
}

const statePath = () => path.join(orchDir(), "cc-pace-state.json");

export function readState() {
  try {
    const j = JSON.parse(fs.readFileSync(statePath(), "utf8"));
    return j && typeof j === "object" && typeof j.state === "string" ? j : null;
  } catch { return null; }
}

function writeFileAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

// ---- reset advisor removed (cc-pacing M5) ------------------------------------------------------------------------
// Advisor section removed: plan resets are not part of pacing (OWNER DECISION 2026-12-03).
// plan-reset advisor removed (OWNER DECISION 2026-12-03): no live source; the owner presses a reset when usage runs out.






const USAGE = "usage: cc-pace.mjs [status] [--json]";

export function main(argv) {
  const args = [...argv];
  const json = args.includes("--json");
  const rest = args.filter((a) => a !== "--json");
  if (rest.length > 1 || (rest.length === 1 && rest[0] !== "status")) {
    console.error(`cc-pace: unknown argument ${rest.find((a) => a !== "status") ?? rest[1]}\n${USAGE}`);
    return 2;
  }
  let cc;
  try { cc = loadLimits().cc; } catch { cc = undefined; }
  const cfg = withDefaults(cc);
  if (process.env.ORCH_NO_PACE === "1") cfg.enabled = false;
  const snaps = [...readHistory(), readLatest()].filter(Boolean);
  const prev = readState();
  const now = Date.now();
  const r = paceState(snaps, cfg, now, prev);
  if (r.state !== prev?.state) {
    try {
      fs.mkdirSync(orchDir(), { recursive: true });
      writeFileAtomic(statePath(), JSON.stringify({ state: r.state, at: r.at, updated: new Date(now).toISOString() }) + "\n");
    } catch { /* hysteresis memory only: never fail the status line over it */ }
  }
  if (!json) {
    console.log(statusLine(r));
    return 0;
  }
  // Shadow (A2): the ledger nowcast rides along in --json only. When the newest snapshot is stale
  // (pace stays UNKNOWN with weekly: null) the stale record's own weekly/at still nowcasts from the
  // fresh transcript ledger; the pace result and the text line are unchanged. Read-only: status never scans.
  let ledger = null;
  try {
    const swb = staleWeeklyBase(r, snaps, now);
    const base = swb ? { ...r, weekly: swb.weekly, at: swb.at } : r;
    ledger = ledgerShadow(base, loadLedgerState(), snaps, cfg, now);
  } catch { ledger = null; }
  console.log(JSON.stringify({ ...r, ledger, line: statusLine(r) }));
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
