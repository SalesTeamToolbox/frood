#!/usr/bin/env node
// Go pace CLI and state (go-pacing G4b, shadow only). desk-check writes go-pace-state.json once per tick
// (goPaceTick); pace-read.mjs reads it (no spawn) and oc-worker records `go_pace` on receipts; nothing routes
// on it yet (G5b).
//
//   goPaceNow(deps) computes the Go pace from the ledger, the Go usage snapshots, pool health and the previous
//   state file, then returns { ...goPaceState(...), line: statusLine(result), at }. It never throws: any error
//   => { state: "unknown", reason: "go pace failed: <short>", line, at }.
//
//   Units (owner correction 2026-11-27): allowance-percent. Each ledger row counts pct = 100 * usd / L(model)
//   with L from GO_MODEL_LIMITS[plan][model] (plan = limits.go.plan when "go"/"go-plus", else "go"; unknown model
//   => the smallest limit in that column). Rows that already carry a `model` are dollar rows and are mapped;
//   rows without `model` are treated as already-converted pct rows (tests inject pct rows directly). goPaceState
//   is fed cfg = { ...goConfig(limits), monthly_usd: 100 } so its caps are 20 / 50 / 100 and snapshot percents
//   (each meter's own % of a 20%/50%/100% limit) line up. The 5-line model lookup is copied from usage.mjs
//   goV2 (~:290-300); usage.mjs is NOT edited.
//
//   GO_PACE_STATE_FILE = <orchDir()>/go-pace-state.json. writeGoPace is atomic (temp + rename); readGoPaceFile
//   returns the object or null (junk => null).
//
//   CLI: `node go-pace-run.mjs status [--json]` prints exactly one line (<= 100 chars, statusLine) or the JSON,
//   exit 0 for every state; it does NOT write the state file. `backtest [--json]` compares the ledger's pct over
//   each snapshot's weekly/rolling window up to the snapshot's `at` vs weekly.pct * 0.5 / rolling.pct * 0.2 and
//   prints n and the mean absolute error per meter (1 decimal); n: 0 without snapshots.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { goPaceState, statusLine, weekBounds, fiveHourWindow, sumUsd, goConfig } from "./go-pace.mjs";
import { goLedger, loadLimits, orchDir, GO_MODEL_LIMITS } from "./usage.mjs";
import { readHistory } from "./go-usage.mjs";
import { readHealth } from "./pool-health.mjs";

const DAY = 24 * 3600 * 1000;
const HISTORY_DAYS = 8;

/** <orchDir()>/go-pace-state.json, written once per desk-check tick (atomic: temp + rename). */
export const GO_PACE_STATE_FILE = path.join(orchDir(), "go-pace-state.json");

const round1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);

/**
 * The Go allowance-percent lookup: usage.mjs goV2 (~:290-300), copied here (usage.mjs is not edited).
 * plan = limits.go.plan when "go"/"go-plus", else "go"; unknown model => the smallest limit in that column.
 */
function goColumn(limits) {
  const top = limits && typeof limits === "object" ? limits : {};
  const goBlock = top.go && typeof top.go === "object" && !Array.isArray(top.go) ? top.go : null;
  const plan = goBlock?.plan === "go-plus" ? "go-plus" : "go";
  return { plan, column: GO_MODEL_LIMITS[plan], minLimit: Math.min(...Object.values(GO_MODEL_LIMITS[plan])) };
}

/**
 * Map ledger rows to {t, usd: pct}. Rows carrying a `model` are dollar rows (the goLedger shape) and are mapped
 * with pct = 100 * usd / L(model); rows without `model` are already pct rows and pass through. Null input => null.
 */
function toPctRows(ledger, limits) {
  if (ledger == null) return null;
  const { column, minLimit } = goColumn(limits);
  const rows = Array.isArray(ledger.rows) ? ledger.rows : [];
  return {
    rows: rows.map((r) => {
      if (!r || typeof r !== "object") return { t: NaN, usd: 0 };
      const t = Number.isFinite(r.t) ? r.t : NaN;
      let usd;
      if (Object.hasOwn(r, "model")) {
        const L = column[r.model] || minLimit;
        usd = Number.isFinite(r.usd) ? 100 * r.usd / L : 0;
      } else {
        usd = Number.isFinite(r.usd) ? r.usd : 0;
      }
      return { t, usd: Number.isFinite(usd) ? usd : 0 };
    }),
    unrated: Number.isFinite(ledger.unrated) ? ledger.unrated : 0,
  };
}

/**
 * Pure Go pace now. deps = {now, limits, ledger, snapshots, health, prev, noPace, path}; defaults: loadLimits(),
 * goLedger() mapped to pct rows (null stays null), readHistory({since: now - 8 days}), readHealth(), prev from the
 * state file, noPace = ORCH_NO_GO_PACE=1 or limits.go.pace.enabled === false. Never throws.
 */
export function goPaceNow(deps = {}) {
  const now = Number.isFinite(deps.now) ? deps.now : Date.now();
  let result;
  try {
    const limits = deps.limits ?? loadLimits();
    const ledger = "ledger" in deps ? toPctRows(deps.ledger, limits) : toPctRows(goLedger(), limits);
    const snapshots = "snapshots" in deps ? deps.snapshots : readHistory({ since: now - HISTORY_DAYS * DAY });
    const health = "health" in deps ? deps.health : readHealth();
    const prev = "prev" in deps ? deps.prev : readGoPaceFile({ path: deps.path });
    const noPace =
      deps.noPace ?? (process.env.ORCH_NO_GO_PACE === "1" || (limits.go?.pace?.enabled === false));
    const cfg = { ...goConfig(limits), monthly_usd: 100 };
    const state = goPaceState({ cfg, ledger, snapshots, health, now, prev, noPace });
    result = { ...state, line: statusLine(state), at: new Date(now).toISOString() };
  } catch (e) {
    const short = String(e?.message ?? e).replace(/\s+/g, " ").trim().slice(0, 60);
    const reason = `go pace failed: ${short}`;
    result = { state: "unknown", reason, line: statusLine({ state: "unknown", reason }), at: new Date(now).toISOString() };
  }
  return result;
}

/** Read the state file: the object, or null when missing/unreadable/junk. Never throws. */
export function readGoPaceFile({ path: p = GO_PACE_STATE_FILE } = {}) {
  try {
    const o = JSON.parse(fs.readFileSync(p, "utf8"));
    return o && typeof o === "object" && !Array.isArray(o) ? o : null;
  } catch {
    return null;
  }
}

/** Write the state file atomically (temp + rename). */
export function writeGoPace(rec, { path: p = GO_PACE_STATE_FILE } = {}) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rec) + "\n");
  fs.renameSync(tmp, p);
}

/**
 * Backtest: for each snapshot (newest first, n <= 500) compare the ledger's pct over the same weekly window up to
 * the snapshot's `at` vs weekly.pct * 0.5, and over the rolling window up to `at` vs rolling.pct * 0.2. Mean
 * absolute error per meter (1 decimal). n: 0 without snapshots.
 */
export function backtest({ now = Date.now(), limits = loadLimits(), ledger } = {}) {
  const pct = toPctRows(ledger != null ? ledger : goLedger(), limits);
  const forPct = pct ? pct.rows : [];
  const history = readHistory();
  const snaps = [...history]
    .filter((s) => s && typeof s === "object" && Number.isFinite(Date.parse(s.at)))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, 500);
  let n = 0;
  let wkErr = 0;
  let wkN = 0;
  let rollErr = 0;
  let rollN = 0;
  for (const s of snaps) {
    const at = Date.parse(s.at);
    n++;
    const wk = weekBounds(at);
    if (wk && s.weekly && typeof s.weekly === "object" && Number.isFinite(s.weekly.pct)) {
      wkErr += Math.abs(sumUsd(forPct, wk.start, at) - s.weekly.pct * 0.5);
      wkN++;
    }
    const times = forPct.filter((r) => Number.isFinite(r.t) && r.t <= at && r.usd > 0).map((r) => r.t);
    const w5 = fiveHourWindow(times, at);
    if (w5 && s.rolling && typeof s.rolling === "object" && Number.isFinite(s.rolling.pct)) {
      rollErr += Math.abs(sumUsd(forPct, w5.start, at) - s.rolling.pct * 0.2);
      rollN++;
    }
  }
  return { n, weekly: { mae: wkN ? round1(wkErr / wkN) : 0 }, rolling: { mae: rollN ? round1(rollErr / rollN) : 0 } };
}

function isCli() {
  return process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

if (isCli()) {
  const [cmd, ...rest] = process.argv.slice(2);
  const json = rest.includes("--json");
  if (cmd === "status") {
    const rec = goPaceNow();
    if (json) console.log(JSON.stringify(rec));
    else console.log(rec.line);
    process.exit(0);
  } else if (cmd === "backtest") {
    const res = backtest();
    if (json) console.log(JSON.stringify(res));
    else if (res.n === 0) console.log("n: 0");
    else console.log(`n: ${res.n} weekly MAE: ${res.weekly.mae} rolling MAE: ${res.rolling.mae}`);
    process.exit(0);
  }
  console.error("go-pace-run: usage: status [--json] | backtest [--json]");
  process.exit(2);
}
