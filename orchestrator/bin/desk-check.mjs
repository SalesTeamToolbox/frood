#!/usr/bin/env node
// Unattended desk trigger (runs lockless from a systemd user timer): page the owner when events
// are unhandled and nobody is driving them. Unresolved ESCALATE acks do NOT page here: they are a
// session's job (the daemon peer-mails the holder once per escalation, via its pagedIds ledger), so
// the owner is paged only when no agent can act.
//
//   node desk-check.mjs
//
// Exit: 0 nothing pending, or a live watcher is already driving; 1 paged (pending work with no
//   live owner); 2 usage or IO failure. Paging = stdout page text + `notify-send` (best effort;
//   skipped when ORCH_NO_NOTIFY=1, which tests set). The trigger never takes the lock and never
//   decides anything: opening a /frood-desk (or starting the daemon) is the human's job.
//
//   Per-tick extras (each silent, each in its own try/catch, none changes output or exit code):
//   goResetProbeTick (G1: one detached `router-health --probe` on the first tick after a Go
//   reset; spawn errors swallowed), goUsageTick (G3b: one throttled Go usage snapshot per
//   tick, at most every `go.snapshot.min_interval_min`, default 15, bounded at 12 s), and
//   goPaceTick (G4b: computes the Go pace once per tick and writes go-pace-state.json
//   atomically; silent, never changes output or exit code).
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { listStreams } from "./handoff.mjs";
import { statusRows, watchInfo } from "./desk.mjs";
import { readService, syncAllStreamTitles } from "./session-title.mjs";
import { importStatusline, importAppSnapshot } from "./cc-usage.mjs";
import { handoverNotifyTick } from "./cc-handover-notify.mjs";
import { scan as ledgerScan } from "./cc-ledger.mjs";
import { weekBounds, periodBounds, goConfig } from "./go-pace.mjs";
import { loadLimits, orchDir } from "./usage.mjs";
import { snapshot as goUsageSnapshot, appendSnapshot as goUsageAppendSnapshot } from "./go-usage.mjs";
import { goPaceNow, writeGoPace } from "./go-pace-run.mjs";
import { measure, level, readState, writeState, shouldRunNotify, notifyNow, notifyParts } from "./session-pressure.mjs";

function notify(text) {
  if (process.env.ORCH_NO_NOTIFY === "1") return;
  try {
    // Critical: mako keeps these until dismissed — a one-shot page must not scroll away unseen.
    execFileSync("notify-send", ["-u", "critical", "orchestrator desk", text], { stdio: "ignore", windowsHide: true });
  } catch {
    // paging is best effort: a missing notifier must not fail the check
  }
}

export const LEDGER_BUDGET_MS = 5000;

/**
 * One incremental cc-ledger scan (cc-pacing-v2 A2), in process, capped at 5 s: keeps the ledger fresh for the
 * `cc-pace status --json` shadow nowcast. Silent and best effort: returns the scan result, or null on any error.
 * deps.scan replaces the cc-ledger scan (tests).
 */
export function ledgerTick(deps = {}) {
  try {
    const run = deps.scan ?? ledgerScan;
    return run({ budgetMs: LEDGER_BUDGET_MS });
  } catch {
    return null;
  }
}

/** One Claude app-spool usage tick (cc-pacing-v2 B2). Imports the statusline sidecar as today AND
 *  the deterministic app spool, each independently best-effort and silent: one failure never blocks
 *  the other. `deps.importStatusline` / `deps.importAppSnapshot` are injected by tests; defaults read
 *  the real spool (no network, no process spawn). Returns { statusline, app } (each a store() result
 *  or null). Called in main before ledgerTick. */
export function ccUsageTick(deps = {}) {
  const doStatusline = deps.importStatusline ?? importStatusline;
  const doApp = deps.importAppSnapshot ?? importAppSnapshot;
  let statusline = null, app = null;
  try { statusline = doStatusline(); } catch { statusline = null; }
  try { app = doApp(); } catch { app = null; }
  return { statusline, app };
}

/**
 * One Go reset-probe tick (go-pacing G1). A Go quota mark can outlive the provider's reset by
 * days: while it is down every Go agent is skipped, so nothing answers to clear it. On the first
 * tick after a Go weekly (Monday 00:00 UTC) or period reset, run `router-health --probe` once —
 * the probe already re-tests quota marks, and a Go success clears the provider mark via markUp.
 *
 * `deps = {now, limits, statePath, run}`; defaults: now = Date.now(), limits = usage
 * `loadLimits()`, statePath = `<orchDir()>/go-reset-probe.json`, run = spawn a detached
 * `router-health --probe` (stdio ignored, unref'd: the tick never waits for it; the probe's own
 * per-model 90 s timeouts bound it). `boundary` = max of `weekBounds(now).start` and, when
 * `goConfig(limits).period_anchor` is set, `periodBounds(anchor, now).start`.
 *
 * State file `{last_reset_probe: ISO}`. Missing/unreadable state writes the boundary and does
 * NOT run (a first install never probes). Else, when the recorded probe predates the boundary,
 * the new boundary is written first (atomic: temp + rename) and `run()` is called once; any
 * other tick does nothing. Every failure returns `{ran: false}` silently — the tick never
 * changes desk-check output or exit codes.
 */
// How long the synchronous fallback is allowed to block this tick. The probe's own per-model
// cap is 90 s; ORCH_PROBE_TIMEOUT_MS overrides it (tests use a tiny value so a slow or missing
// `opencode` cannot stall the suite). A missing or failing probe never fails the tick.
const probeTimeoutMs = () => {
  const n = Number(process.env.ORCH_PROBE_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 90000;
};

// systemd-run is given its own bounded timeout so a slow or hung `systemd-run` cannot block
// the desk-check tick. `--collect --quiet` prunes the transient probe unit so failed or stale
// units do not pile up in the user manager. ORCH_SYSTEMD_TIMEOUT_MS overrides it for tests.
const systemdRunTimeoutMs = () => {
  const n = Number(process.env.ORCH_SYSTEMD_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 10000;
};

export function goResetProbeTick(deps = {}) {
  try {
    const now = deps.now ?? Date.now();
    const limits = deps.limits ?? loadLimits();
    const statePath = deps.statePath ?? path.join(orchDir(), "go-reset-probe.json");
    const run = deps.run ?? (() => {
      const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), "router-health.mjs");
      // The desk-check systemd oneshot exits after launching this tick, and systemd then kills
      // its whole cgroup — a detached spawn of this process dies with it (same class as the
      // cc-handover-m2 senior blocker). Launch the probe in its own user unit
      // (`systemd-run --user`) so it outlives the oneshot; when systemd-run is unavailable (no
      // systemd, not booted) fall back to a bounded synchronous spawn that blocks this tick at
      // most probeTimeoutMs(). Either way the tick never waits meaningfully, never throws, and
      // never changes desk-check output or exit codes.
      if (process.env.ORCH_NO_SYSTEMD !== "1") {
        try {
          const srArgs = ["--user", "--collect", "--quiet"];
          if (typeof process.env.ORCH_HOME === "string" && process.env.ORCH_HOME) {
            srArgs.push("--setenv", `ORCH_HOME=${process.env.ORCH_HOME}`);
          }
          srArgs.push(process.execPath, bin, "--probe");
          const sr = spawnSync("systemd-run", srArgs, { stdio: "ignore", windowsHide: true, timeout: systemdRunTimeoutMs() });
          if (sr.status === 0) return; // its own user unit: outlives the oneshot desk-check service
        } catch { /* systemd-run unavailable: fall through to the sync fallback */ }
      }
      try {
        spawnSync(process.execPath, [bin, "--probe"], { stdio: "ignore", windowsHide: true, timeout: probeTimeoutMs() });
      } catch { /* a missing or failing probe never fails the tick */ }
    });
    const wb = weekBounds(now);
    if (!wb) return { ran: false };
    let boundary = wb.start;
    const anchor = goConfig(limits).period_anchor;
    if (anchor) {
      const pb = periodBounds(anchor, now);
      if (pb) boundary = Math.max(boundary, pb.start);
    }
    let last = NaN;
    try {
      const prev = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (prev && typeof prev.last_reset_probe === "string") last = Date.parse(prev.last_reset_probe);
    } catch {
      last = NaN; // missing/unreadable state: record the boundary, never probe on it
    }
    const writeBoundary = () => {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      const tmp = `${statePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ last_reset_probe: new Date(boundary).toISOString() }) + "\n");
      fs.renameSync(tmp, statePath);
    };
    if (!Number.isFinite(last)) {
      writeBoundary();
      return { ran: false, boundary };
    }
    if (last < boundary) {
      writeBoundary();
      run();
      return { ran: true, boundary };
    }
    return { ran: false, boundary };
  } catch {
    return { ran: false };
  }
}

/**
 * One throttled Go usage snapshot tick (go-pacing G3b). The Go pace (G4b) needs fresh usage
 * meters, but the endpoint must not be hit every tick, so a snapshot is taken at most every
 * `go.snapshot.min_interval_min` (default 15).
 *
 * `deps = {now, limits, statePath, logPath, snap}`; defaults: now = Date.now(), limits =
 * `loadLimits()`, statePath = `<orchDir()>/go-usage-state.json`, logPath =
 * `<orchDir()>/go-usage.log`, snap = `() => snapshot()` from go-usage.mjs (the tick appends
 * on ok). State `{last_call: ISO, last_fail: {reason, day} | null}`.
 *
 * Missing/unreadable state counts as due. When `now - last_call < interval` the tick returns
 * `{called: false}` and makes no call. When due, `last_call = now` is written first (atomic:
 * temp + rename, preserving last_fail) so a hanging or throwing call is not retried on the
 * next tick, then `snap()` is awaited. `ok` appends the snapshot to the jsonl store and clears
 * `last_fail`; a failure appends ONE `<ISO> INFO go usage: <reason>` line to the log only when
 * the `(reason, UTC day)` differs from `last_fail`, and records it. Returns `{called: true,
 * ok, reason?}`. Every failure is silent: a thrown error gives `{called: false}` (before the
 * call started) or `{called: true, ok: false}` (the call threw) — nothing is ever thrown out,
 * and the tick never changes desk-check output or exit codes. The key never appears in the
 * state file, the log or the jsonl: only fixed reason strings are written.
 */
export async function goUsageTick(deps = {}) {
  try {
    const now = deps.now ?? Date.now();
    let intervalMin = 15;
    try {
      const limits = deps.limits ?? loadLimits();
      intervalMin = goConfig(limits).snapshot.min_interval_min;
    } catch {
      intervalMin = 15;
    }
    if (!Number.isFinite(intervalMin)) intervalMin = 15;
    const intervalMs = intervalMin * 60 * 1000;
    const statePath = deps.statePath ?? path.join(orchDir(), "go-usage-state.json");
    const logPath = deps.logPath ?? path.join(orchDir(), "go-usage.log");
    const snap = deps.snap ?? (() => goUsageSnapshot());
    const dayOf = (ms) => {
      try {
        return new Date(ms).toISOString().slice(0, 10);
      } catch {
        return null;
      }
    };
    let prev = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) prev = parsed;
    } catch {
      prev = null; // missing/unreadable state counts as due
    }
    const lastCall = prev && typeof prev.last_call === "string" ? Date.parse(prev.last_call) : NaN;
    if (Number.isFinite(lastCall) && Number.isFinite(now) && now - lastCall < intervalMs) {
      return { called: false };
    }
    const prevFail =
      prev && prev.last_fail && typeof prev.last_fail === "object" && !Array.isArray(prev.last_fail)
        ? prev.last_fail
        : null;
    const writeState = (fail) => {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      const tmp = `${statePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ last_call: new Date(now).toISOString(), last_fail: fail }) + "\n");
      fs.renameSync(tmp, statePath);
    };
    try {
      writeState(prevFail);
    } catch {
      return { called: false };
    }
    let res;
    try {
      res = await snap();
    } catch {
      return { called: true, ok: false, reason: "error" };
    }
    if (res && res.ok) {
      try {
        goUsageAppendSnapshot(res.snap);
      } catch {
        /* store failure never fails the tick */
      }
      try {
        writeState(null);
      } catch {
        /* the snapshot is already stored; stay silent */
      }
      return { called: true, ok: true };
    }
    const reason = res && typeof res.reason === "string" ? res.reason : "error";
    const fail = { reason, day: dayOf(now) };
    const same =
      prevFail && typeof prevFail.reason === "string" && prevFail.reason === reason && prevFail.day === fail.day;
    if (!same) {
      try {
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        fs.appendFileSync(logPath, `${new Date(now).toISOString()} INFO go usage: ${reason}\n`);
      } catch {
        /* log failure never fails the tick */
      }
    }
    try {
      writeState(fail);
    } catch {
      /* already called; stay silent */
    }
    return { called: true, ok: false, reason };
  } catch {
    return { called: false };
  }
}

/**
 * One Go pace tick (go-pacing G4b): compute the pace once and write go-pace-state.json (atomic). Silent;
 * returns { written: bool }. A throwing compute or write => { written: false }, no file. desk-check's output
 * and exit code never change.
 */
export function goPaceTick(deps = {}) {
  try {
    const rec = goPaceNow(deps);
    writeGoPace(rec, { path: deps.path });
    return { written: true };
  } catch {
    return { written: false };
  }
}

export function check(now = Date.now()) {
  const rows = statusRows(now);
  const pending = rows.filter((s) => s.unhandled > 0);
  if (!pending.length) return { code: 0 };
  const watch = watchInfo(now);
  if (watch.state === "live") return { code: 0 };
  const what = `${pending.reduce((n, s) => n + s.unhandled, 0)} unhandled event(s) on ${pending.map((s) => `${s.name}(${s.unhandled})`).join(", ")}`;
  const owner = watch.state === "none" ? "no watcher" : `stale watcher (pid ${watch.pid}, ${watch.reason})`;
  const text = `desk-check: ${what}; ${owner} — open a /frood-desk`;
  return { code: 1, text };
}

export async function main(argv) {
  if (argv.length) {
    console.error("usage: desk-check.mjs (no flags)");
    return 2;
  }
  try {
    // Cosmetic, never decisive: tab titles follow their streams so a glance at the
    // tabs says what each session is doing. Best effort with a hard cap — a slow or
    // missing server must not delay the check, and failures change nothing.
    try {
      const { svc } = readService();
      if (svc) {
        await Promise.race([
          syncAllStreamTitles(svc, () => listStreams()),
          new Promise((res) => setTimeout(res, 8000)),
        ]);
      }
    } catch {}
    // Claude plan-usage snapshots: the statusline sidecar and the deterministic app spool,
    // each imported independently and silently (no network, local file reads only); a missing
    // sidecar, bad JSON or an unavailable plan changes nothing. Best effort, never changes output
    // or exit code.
    try { ccUsageTick(); } catch {}
    // Claude weekly handover warning (cc-handover M2): one desktop notice with a "Move sessions to terminal"
    // button at 95% and 99% weekly, once per threshold per weekly window; silent, never changes output or exit code.
    try { handoverNotifyTick(); } catch {}
    // Claude transcript ledger: one capped incremental scan per tick; silent, never changes output or exit code.
    try { ledgerTick(); } catch {}
    // Go reset probe: one detached `router-health --probe` on the first tick after a Go
    // weekly/period reset; silent, never changes output or exit code.
    try { goResetProbeTick(); } catch {}
    // Go usage snapshot: one throttled snapshot per tick for the Go pace meters (G4b);
    // bounded at 12 s, silent, never changes output or exit code.
    try {
      await Promise.race([goUsageTick(), new Promise((r) => setTimeout(r, 12000).unref())]);
    } catch {}
    // Go pace: computed once per tick into go-pace-state.json (G4b); silent, never changes output or exit code.
    try { goPaceTick(); } catch {}
    const r = check();
    let code = r.code;
    if (r.code === 1) {
      console.log(r.text);
      notify(r.text);
    }
    // Session-pressure notice: best effort, never changes desk-check output or exit codes.
    try {
      const m = measure();
      const lvl = level(m.freeGb, m.claudeN, m.load);
      const prev = readState();
      if (lvl !== "ok") {
        if (shouldRunNotify(prev, m.now, lvl)) {
          const { summary, body } = notifyParts(lvl, m);
          notifyNow(lvl, summary, body);
          prev.lastNotifyMs = m.now;
        }
      }
      // Record the observed level on every tick, including ok.
      prev.lastLevel = lvl;
      writeState(prev);
    } catch {}
    return code;
  } catch (e) {
    console.error(`desk-check: ${e.message}`);
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`desk-check: ${e.message}`);
      process.exit(2);
    },
  );
}
