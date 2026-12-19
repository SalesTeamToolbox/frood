#!/usr/bin/env node
// cc-handover-notify.mjs — desktop warning at 95% / 99% weekly Claude Code usage,
// with a "Move sessions to terminal" button (cc-handover M2).
//
// The desk-check timer runs `handoverNotifyTick()` once per tick (best effort,
// silent, never changes desk-check output or exit code). The tick reads the
// weekly pace (`pace-read.mjs readPace`), and the first time the weekly usage
// reaches the warn threshold (FROOD_CC_HANDOVER_WARN, default 95) — and again
// at the final threshold (FROOD_CC_HANDOVER_FINAL, default 99) — it launches
// one `prompt` run inside its own `systemd-run --user` unit (so the
// `notify-send --wait` blocks the unit, never the timer). `prompt` shows the
// notice; the `move` action starts `python3 frood-cc-launcher.py handover`
// synchronously in its own transient scope
// (`systemd-run --user --scope --collect --unit=frood-handover-move-<epochSeconds>`),
// so the picker and the moved terminals survive the notify unit's exit: with the
// default KillMode=control-group systemd SIGTERMs everything left in the unit's
// cgroup when prompt (the main process) exits, and RuntimeMaxSec bounds it at 6 h.
// `status` prints the thresholds, the current weekly and which thresholds
// already fired in this window (read-only).
//
// State lives in `<orchDir()>/cc-handover-notify.json` as
// `{ "<weekly_resets_at rounded to the minute>": { "<threshold>": <iso> } }`
// (rounding the instant to the minute keeps sub-second snapshot jitter from
// re-arming the window), written atomically
// (temp + rename) BEFORE the launch, so a failed launch can never re-fire
// every 5 minutes. Only the current window's key and the one before it are
// kept. ORCH_NO_NOTIFY=1 disables the tick (no state, no launch).
//
//   node cc-handover-notify.mjs prompt --threshold <t> --weekly <w> --resets <iso> --streams <n>
//   node cc-handover-notify.mjs status
//
// All side effects go through one injectable deps object
// ({readPace, listStreams, spawnSync, spawnMoveLauncher, now, fs, env}) so tests
// use fakes (never a real notification, unit or terminal).
import "./no-window.mjs"; // hide console windows of every child process (Windows)
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readPace } from "./pace-read.mjs";
import { orchDir } from "./usage.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const THIS_FILE = fileURLToPath(import.meta.url);

export const WARN_DEFAULT = 95;
export const FINAL_DEFAULT = 99;
export const STREAMS_TIMEOUT_MS = 5000;
export const PACE_TIMEOUT_MS = 5000;
export const CAPS_TIMEOUT_MS = 5000;
export const UNIT_RUNTIME_MAX_SEC = 21600;
export const MOVE_TIMEOUT_MS = 15000;
export const MINUTE_MS = 60_000;

export function statePath() {
  return path.join(orchDir(), "cc-handover-notify.json");
}

export function logPath() {
  return path.join(orchDir(), "cc-handover-notify.log");
}

export function froodRoot() {
  return path.resolve(HERE, "..", "..");
}

export function launcherPath() {
  return path.join(froodRoot(), "frood-cc-launcher.py");
}

export function launcherArgv() {
  return ["python3", launcherPath(), "handover"];
}

/** Warn/final thresholds from env: numbers in 1..100, anything else falls back. */
export function thresholds(env = process.env) {
  const num = (raw, dflt) => {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 1 && n <= 100 ? n : dflt;
  };
  return {
    warn: num(env?.FROOD_CC_HANDOVER_WARN, WARN_DEFAULT),
    final: num(env?.FROOD_CC_HANDOVER_FINAL, FINAL_DEFAULT),
  };
}

/** "Mon 00:00" from an ISO instant, in local time (falls back to the raw string). */
export function formatResets(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return String(iso);
  const wd = d.toLocaleString("en-US", { weekday: "short" });
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${wd} ${hh}:${mm}`;
}

/**
 * Window key: `weekly_resets_at` rounded to the minute, as an ISO string —
 * minute rounding absorbs the sub-second jitter between snapshots of one
 * weekly window (…15:59:59.800Z vs …16:00:00.100Z), so the state key is
 * stable across snapshots of the same window. NaN when the instant does not parse.
 */
export function windowKey(resets) {
  const t = Date.parse(resets);
  if (!Number.isFinite(t)) return NaN;
  return new Date(Math.round(t / MINUTE_MS) * MINUTE_MS).toISOString();
}

function readStateFile(F) {
  try {
    const raw = F.readFileSync(statePath(), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // missing or unreadable state: nothing fired yet
  }
  return {};
}

function writeStateFile(F, state) {
  F.mkdirSync(path.dirname(statePath()), { recursive: true });
  const tmp = `${statePath()}.${process.pid}.tmp`;
  F.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  F.renameSync(tmp, statePath());
}

/** Open (not done/parked) stream rows via `handoff.mjs list --json`; [] on any error. */
export function defaultListStreams(deps = {}) {
  const run = deps.spawnSync ?? spawnSync;
  try {
    const r = run(
      process.execPath,
      [path.join(HERE, "handoff.mjs"), "list", "--json"],
      { encoding: "utf8", timeout: STREAMS_TIMEOUT_MS },
    );
    const rows = JSON.parse(String(r?.stdout ?? ""));
    if (!Array.isArray(rows)) return [];
    return rows;
  } catch {
    return [];
  }
}

export function countOpenStreams(rows) {
  if (!Array.isArray(rows)) return 0;
  return rows.filter((s) => s && s.state !== "done" && s.state !== "parked").length;
}
/**
 * One handover-warning tick. Fires only the highest threshold reached that has
 * not fired yet in this window: weekly >= final fires final (and marks warn
 * fired too, so a 90 -> 99 jump sends one notice, not two); weekly >= warn
 * fires warn. Returns {fired, weekly, resets, streams}; {fired: null} when
 * nothing fires. Never throws.
 */
export function handoverNotifyTick(deps = {}) {
  try {
    const env = deps.env ?? process.env;
    if (env.ORCH_NO_NOTIFY === "1") return { fired: null };
    const nowMs = typeof deps.now === "function" ? deps.now() : (deps.now ?? Date.now());
    let pace = null;
    try {
      pace = (deps.readPace ?? readPace)({ timeoutMs: PACE_TIMEOUT_MS });
    } catch {
      return { fired: null };
    }
    // `weekly: null` (stale/unknown pace) is not a number: `Number(null)` is 0,
    // which would read as below-warn silence instead of "unknown". Guard with
    // typeof first, everywhere weekly is read.
    const weekly = typeof pace?.weekly === "number" ? pace.weekly : NaN;
    const resets = pace?.weekly_resets_at;
    if (!Number.isFinite(weekly)) return { fired: null };
    if (typeof resets !== "string" || !resets) return { fired: null };
    const key = windowKey(resets);
    if (typeof key !== "string") return { fired: null };
    const { warn, final } = thresholds(env);
    let target = null;
    if (weekly >= final) target = final;
    else if (weekly >= warn) target = warn;
    else return { fired: null };
    const F = deps.fs ?? fs;
    const state = readStateFile(F);
    const win =
      state[key] && typeof state[key] === "object" && !Array.isArray(state[key])
        ? state[key]
        : {};
    if (win[String(target)] != null) return { fired: null, weekly, resets };
    let rows = [];
    try {
      rows = (deps.listStreams ?? (() => defaultListStreams(deps)))() ?? [];
    } catch {
      rows = [];
    }
    const n = countOpenStreams(rows);
    // State BEFORE the launch: a throwing launch must not re-fire next tick.
    const at = new Date(nowMs).toISOString();
    const entry = { ...win, [String(target)]: at };
    if (target === final && entry[String(warn)] == null) entry[String(warn)] = at;
    // Keep only this window and the one before it.
    const prevKeys = Object.keys(state).filter((k) => k !== key);
    const next = {};
    if (prevKeys.length) next[prevKeys[prevKeys.length - 1]] = state[prevKeys[prevKeys.length - 1]];
    next[key] = entry;
    writeStateFile(F, next);
    const epoch = Math.floor(nowMs / 1000);
    const args = [
      "--user",
      `--unit=frood-handover-notify-${target}-${epoch}`,
      "--collect",
      `--property=RuntimeMaxSec=${UNIT_RUNTIME_MAX_SEC}`,
      "--",
      process.execPath,
      THIS_FILE,
      "prompt",
      "--threshold", String(target),
      "--weekly", String(weekly),
      "--resets", resets,
      "--streams", String(n),
    ];
    try {
      (deps.spawnSync ?? spawnSync)("systemd-run", args, { timeout: 10_000 });
    } catch {
      // best effort: the state above already records the fire
    }
    return { fired: target, weekly, resets, streams: n };
  } catch {
    return { fired: null };
  }
}
/**
 * Start `python3 <frood>/frood-cc-launcher.py handover` synchronously in its own
 * transient scope, before `prompt` exits. The scope is its own unit: the notify
 * unit's default KillMode=control-group can't reach into it when prompt (the
 * unit's main process) exits, and a scope has no RuntimeMaxSec, so the picker
 * and the moved terminals survive the notice. `--scope` runs the launcher in the
 * foreground; the launcher exits promptly once it has re-spawned the picker in a
 * new terminal (start_new_session, detached), so prompt is not blocked for the
 * life of the terminal. `timeout` bounds the wait if systemd-run or the launcher
 * hangs.
 */
export function spawnMoveLauncher(deps = {}) {
  const run = deps.spawnSync ?? spawnSync;
  const epoch = Math.floor((typeof deps.now === "function" ? deps.now() : Date.now()) / 1000);
  const argv = [
    "--user",
    "--scope",
    "--collect",
    `--unit=frood-handover-move-${epoch}`,
    "--",
    "python3",
    launcherPath(),
    "handover",
  ];
  try {
    run("systemd-run", argv, { stdio: "ignore", timeout: MOVE_TIMEOUT_MS });
  } catch {
    // best effort: the move cannot be offered from this notice
  }
}

function appendLog(F, line) {
  try {
    F.mkdirSync(path.dirname(logPath()), { recursive: true });
    F.appendFileSync(logPath(), line);
  } catch {
    // logging never fails the notice
  }
}

/**
 * The unit's prompt: one desktop notice, `move` spawns the launcher handover,
 * anything else exits quietly. No actions capability (or a gdbus failure)
 * falls back to a plain notice whose body ends with the by-hand command, plus
 * one log line. Returns {notified, action}. Never throws.
 */
export function promptNotify(opts = {}, deps = {}) {
  try {
    const env = deps.env ?? process.env;
    if (env.ORCH_NO_NOTIFY === "1") return { notified: false, action: null };
    const F = deps.fs ?? fs;
    const run = deps.spawnSync ?? spawnSync;
    const { final } = thresholds(env);
    const threshold = Number(opts.threshold);
    const isFinal = Number.isFinite(threshold) && threshold >= final;
    const urgency = isFinal ? "critical" : "normal";
    const summary = isFinal ? `Final warning: weekly ${opts.weekly}%` : `Claude weekly ${opts.weekly}%`;
    const streams = Math.max(0, Math.floor(Number(opts.streams) || 0));
    const body = `Weekly ${opts.weekly}% — resets ${formatResets(opts.resets)}. ${streams} open stream(s).`;
    let caps = "";
    try {
      const r = run(
        "gdbus",
        ["call", "--session", "--dest", "org.freedesktop.Notifications", "--object-path", "/org/freedesktop/Notifications", "--method", "org.freedesktop.Notifications.GetCapabilities"],
        { encoding: "utf8", timeout: CAPS_TIMEOUT_MS },
      );
      caps = String(r?.stdout ?? "");
    } catch {
      caps = "";
    }
    if (!caps.includes("'actions'")) {
      const full = `${body}\nRun: python3 ${launcherPath()} handover`;
      try {
        run("notify-send", ["-a", "Frood", "-u", urgency, summary, full], { encoding: "utf8", timeout: CAPS_TIMEOUT_MS });
      } catch {
        // best effort
      }
      appendLog(F, `${new Date().toISOString()} cc-handover-notify: notification actions unsupported, sent plain notice\n`);
      return { notified: true, action: "fallback" };
    }
    let action = "";
    try {
      const r = run(
        "notify-send",
        ["-a", "Frood", "-u", urgency, "-A", "move=Move sessions to terminal", "-A", "later=Not now", "--wait", summary, body],
        { encoding: "utf8" },
      );
      action = String(r?.stdout ?? "").trim();
    } catch {
      return { notified: false, action: null };
    }
    if (action === "move") {
      try {
        (deps.spawnMoveLauncher ?? spawnMoveLauncher)(deps);
      } catch {
        // best effort
      }
      return { notified: true, action: "move" };
    }
    return { notified: true, action: action || "dismissed" };
  } catch {
    return { notified: false, action: null };
  }
}

export function parsePromptArgs(argv) {
  const get = (name) => {
    const i = argv.indexOf(name);
    if (i < 0 || i + 1 >= argv.length) throw new Error(`cc-handover-notify: prompt needs ${name} <value>`);
    return argv[i + 1];
  };
  return { threshold: get("--threshold"), weekly: get("--weekly"), resets: get("--resets"), streams: get("--streams") };
}

/** Read-only: thresholds, current weekly/resets, and what fired in this window. */
export function statusInfo(deps = {}) {
  const env = deps.env ?? process.env;
  const { warn, final } = thresholds(env);
  let pace = null;
  try {
    pace = (deps.readPace ?? readPace)({ timeoutMs: PACE_TIMEOUT_MS });
  } catch {
    pace = null;
  }
  const weekly = typeof pace?.weekly === "number" ? pace.weekly : NaN;
  const resets = typeof pace?.weekly_resets_at === "string" ? pace.weekly_resets_at : null;
  const key = typeof resets === "string" ? windowKey(resets) : NaN;
  let fired = {};
  if (typeof key === "string") {
    try {
      const F = deps.fs ?? fs;
      const state = JSON.parse(F.readFileSync(statePath(), "utf8"));
      if (state && typeof state === "object" && state[key] && typeof state[key] === "object") fired = state[key];
    } catch {
      fired = {};
    }
  }
  return { warn, final, weekly: Number.isFinite(weekly) ? weekly : null, resets, fired };
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === "prompt") {
    try {
      promptNotify(parsePromptArgs(rest));
    } catch {
      // the unit bounds the run; never fail loudly
    }
    return 0;
  }
  if (cmd === "status") {
    try {
      const s = statusInfo();
      console.log(`warn=${s.warn} final=${s.final}`);
      console.log(`weekly=${s.weekly ?? "unknown"} resets=${s.resets ?? "unknown"}`);
      const keys = Object.keys(s.fired || {}).sort((a, b) => Number(a) - Number(b));
      console.log(keys.length ? `fired: ${keys.map((k) => `${k} at ${s.fired[k]}`).join(", ")}` : "fired: none");
    } catch (e) {
      console.error(`cc-handover-notify: ${e?.message || e}`);
      return 2;
    }
    return 0;
  }
  console.error("usage: cc-handover-notify.mjs prompt --threshold <t> --weekly <w> --resets <iso> --streams <n> | status");
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === THIS_FILE) {
  process.exitCode = main(process.argv.slice(2));
  // prompt() leaves only detached, unref'd children; nothing keeps the loop alive.
}
