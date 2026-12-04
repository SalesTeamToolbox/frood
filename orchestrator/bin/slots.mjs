#!/usr/bin/env node
// Machine-wide worker slots: a load-based cap that replaces the fixed WORKER_SLOTS default.
//
//   readSample({ procRoot, lockRoot }) -> { cpuSomeAvg300, load5, nproc, memAvailGiB, source, suiteLockHeld } | null
//   slotConfig(env, cliSlots) -> { mode: "fixed", n } | { mode: "dynamic", min, max, suiteCpuCeil, workerGib }
//   allowedSlots(sample, cfg, state, now, held) -> { allowed, max, reason, state }
//   suiteLockHeld(lockRoot) -> boolean  (<root>/held/owner younger than 300 s; read failures false)
//   decisionLog(cfg, entry) -> appends one JSON line to slot-decisions.log (rotation past maxLines)
//
// Pure except the explicit sampler/log functions; every file read is sync readFileSync, called once per poll.
// All env reads go through `env` (in tests: a temp fixture object, never the real process.env).
// procRoot defaults to ORCH_PROC_ROOT || "/proc" — every test points it at a temp fixtures dir.
// suiteLockHeld defaults to SUITE_LOCK_ROOT (or ~/.local/state/frood-workstation/suite-lock); every test points
// it at a temp dir without a fresh held/owner so no test inherits the real box-wide lock.
// The decision log lives under ORCH_HOME like slotDir() in oc-worker.mjs.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ---- procRoot ----------------------------------------------------------------

function procRoot(env = process.env) {
  return env.ORCH_PROC_ROOT || "/proc";
}

// Box-wide suite lock root: SUITE_LOCK_ROOT wins, else ~/.local/state/frood-workstation/suite-lock.
// Read failures anywhere below mean "not held" — a missing lock never looks like load.
function suiteLockRoot(env = process.env) {
  if (env.SUITE_LOCK_ROOT) return env.SUITE_LOCK_ROOT;
  let home;
  try { home = os.homedir(); } catch { home = ""; }
  return home ? path.join(home, ".local", "state", "frood-workstation", "suite-lock") : "";
}

// true when <root>/held/owner exists and its mtime is under 300 s old (the holder's heartbeat is 30 s;
// the lock's stale window is 300 s). Any read failure -> false.
export function suiteLockHeld(lockRoot) {
  const root = lockRoot || suiteLockRoot();
  try {
    const st = fs.statSync(path.join(root, "held", "owner"));
    return Date.now() - st.mtimeMs < 300_000;
  } catch {
    return false;
  }
}

// A source string describing where each sample field came from (for the null-sample reason text).
function sampleSource(root) {
  const have = [];
  try { fs.readFileSync(path.join(root, "pressure", "cpu"), "utf8"); have.push("psi"); } catch {}
  try { fs.readFileSync(path.join(root, "loadavg"), "utf8"); have.push("loadavg"); } catch {}
  try { fs.readFileSync(path.join(root, "meminfo"), "utf8"); have.push("meminfo"); } catch {}
  return have.join(",") || "none";
}

// Read one 5-minute load sample from /proc-ish files. Returns null when any source is missing or
// unparsable (no /proc on Windows/macOS, no PSI file, no MemAvailable line).
// `lockRoot` overrides SUITE_LOCK_ROOT for tests; every sample carries suiteLockHeld.
export function readSample({ procRoot: root, lockRoot: lock } = {}) {
  const r = root || procRoot();
  let cpuSomeAvg300, load5, nproc, memAvailGiB;
  try {
    const psi = fs.readFileSync(path.join(r, "pressure", "cpu"), "utf8");
    // PSI cpu line: "some avg10=X avg300=Y avg600=Z" — avg300 is the 5-minute CPU-wait fraction.
    const line = psi.split(/\r?\n/).find((l) => l.startsWith("some "));
    const m = line ? /\bavg300=([0-9.]+)/.exec(line) : null;
    if (!m) return null;
    cpuSomeAvg300 = Number(m[1]);
    if (!Number.isFinite(cpuSomeAvg300)) return null;
  } catch {
    return null;
  }
  try {
    const fields = fs.readFileSync(path.join(r, "loadavg"), "utf8").trim().split(/\s+/);
    load5 = Number(fields[1]);
    if (!Number.isFinite(load5)) return null;
  } catch {
    return null;
  }
  try {
    const mem = fs.readFileSync(path.join(r, "meminfo"), "utf8");
    const m = /^MemAvailable:\s+([0-9]+)\s+kB/m.exec(mem);
    if (!m) return null;
    memAvailGiB = Number(m[1]) / 1024 / 1024;
    if (!Number.isFinite(memAvailGiB)) return null;
  } catch {
    return null;
  }
  nproc = os.availableParallelism();
  if (!Number.isFinite(nproc) || nproc < 1) return null;
  return { cpuSomeAvg300, load5, nproc, memAvailGiB, source: sampleSource(r), suiteLockHeld: suiteLockHeld(lock) };
}

// ---- slotConfig --------------------------------------------------------------

function posInt(name, v) {
  if (typeof v !== "string" || v === "") throw new Error(`invalid ${name}: "${v}" (must be a positive integer)`);
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || String(n) !== v.trim()) {
    // String(n) !== v.trim() rejects "2.5", " 2", "2 ", "02", "+2"
    throw new Error(`invalid ${name}: "${v}" (must be a positive integer)`);
  }
  return n;
}

export function slotConfig(env, cliSlots) {
  // --slots N wins over WORKER_SLOTS.
  if (cliSlots !== undefined && cliSlots !== null && cliSlots !== "") {
    const n = posInt("WORKER_SLOTS", String(cliSlots));
    return { mode: "fixed", n };
  }
  const raw = env.WORKER_SLOTS;
  if (raw === undefined || raw === "") {
    const min = posInt("WORKER_SLOTS_MIN", String(env.WORKER_SLOTS_MIN ?? 2));
    const max = posInt("WORKER_SLOTS_MAX", String(env.WORKER_SLOTS_MAX ?? 10));
    if (min > max) throw new Error(`invalid WORKER_SLOTS_MIN/MAX: min ${min} > max ${max}`);
    // The adaptive knobs resolve here (env injected) so allowedSlots/isClear stay pure;
    // hand-built test cfgs without these keys fall back to the documented constants via `??`.
    return {
      mode: "dynamic",
      min,
      max,
      suiteCpuCeil: suiteCpuCeil(env),
      workerGib: workerGib(env),
    };
  }
  const n = posInt("WORKER_SLOTS", raw);
  return { mode: "fixed", n };
}

// ---- allowedSlots ------------------------------------------------------------

const CLEAR_CPU = 20;      // PSI some avg300 under 20% = the box is not waiting on CPU (no suite held)
const CLEAR_MEM_GIB = 4;   // more than 4 GiB MemAvailable (always enforced, suite held or not)
const CLEAR_FOR_MS = 60_000; // once clear, stay at min for this long before rising to max
const SLOTS_SUITE_CPU_CEIL = 40; // PSI ceiling while a suite holds the box-wide lock (bounded load, not a reason to floor)
const SLOTS_WORKER_GIB = 0.8;    // measured GiB RSS per worker for the memory ceiling

// Resolve the two env knobs once (in slotConfig, with env injected) so allowedSlots/isClear stay pure.
// `""`, non-finite, and non-positive values mean unset -> the documented default.
function suiteCpuCeil(env = process.env) {
  const raw = env.SLOTS_SUITE_CPU_CEIL;
  if (raw === undefined || raw === "") return SLOTS_SUITE_CPU_CEIL;
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : SLOTS_SUITE_CPU_CEIL;
}
function workerGib(env = process.env) {
  const raw = env.SLOTS_WORKER_GIB;
  if (raw === undefined || raw === "") return SLOTS_WORKER_GIB;
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : SLOTS_WORKER_GIB;
}

function isClear(sample, suiteCpuCeil) {
  const suiteHeld = Boolean(sample.suiteLockHeld);
  const ceil = suiteHeld ? suiteCpuCeil : CLEAR_CPU; // no suite: always the 20% CPU rule
  if (sample.cpuSomeAvg300 >= ceil) return false; // suite held: up to suiteCpuCeil% cpu wait is bounded load
  if (!suiteHeld && sample.load5 >= 0.75 * sample.nproc) return false; // no suite: the 0.75*nproc load rule
  return sample.memAvailGiB > CLEAR_MEM_GIB;
}

function reasonText(allowed, max, sample, source, mode, suiteHeld, memCeiling) {
  if (mode === "fixed") return `slots ${allowed}/${max} (fixed)`;
  if (sample === null) return `slots ${allowed}/${max} (no load sample: ${source})`;
  let core;
  if (suiteHeld) {
    // under a suite hold the load rule is ignored: cpu wait is judged against the suite ceiling only
    core = `suite held, cpu wait ${sample.cpuSomeAvg300}%, ${sample.memAvailGiB.toFixed(0)} GiB free`;
  } else {
    core = `cpu wait ${sample.cpuSomeAvg300}%, load ${sample.load5}, ${sample.memAvailGiB.toFixed(0)} GiB free`;
  }
  let reason = `slots ${allowed}/${max} (${core})`;
  if (memCeiling !== null) reason += ` (mem ceiling ${memCeiling})`;
  return reason;
}

export function allowedSlots(sample, cfg, state, now, held) {
  state = state || { clearSince: null };
  const cpuCeil = cfg.suiteCpuCeil ?? SLOTS_SUITE_CPU_CEIL;
  const wGib = cfg.workerGib ?? SLOTS_WORKER_GIB;
  let allowed, clearSince = state.clearSince;
  if (cfg.mode === "fixed") {
    allowed = cfg.n;
  } else if (sample === null) {
    allowed = cfg.min;
    clearSince = null;
  } else if (!isClear(sample, cpuCeil)) {
    allowed = cfg.min;
    clearSince = null;
  } else {
    // clear now
    if (clearSince === null) clearSince = now;
    allowed = now - clearSince >= CLEAR_FOR_MS ? cfg.max : cfg.min;
  }
  // Memory ceiling, always applied after the clear/not-clear decision (dynamic mode only).
  // allowed = min(allowed, max(cfg.min, held + floor((MemAvailable - 4 GiB) / wGib))); never below cfg.min.
  let memCeiling = null;
  if (cfg.mode === "dynamic" && sample !== null && Number.isFinite(sample.memAvailGiB)) {
    const h = Number.isFinite(held) ? held : 0;
    const headroomGiB = Math.max(0, sample.memAvailGiB - CLEAR_MEM_GIB);
    const memAllowed = Math.max(cfg.min, h + Math.floor(headroomGiB / wGib));
    if (memAllowed < allowed) {
      allowed = memAllowed;
      memCeiling = memAllowed;
    }
  }
  return { allowed, max: cfg.mode === "fixed" ? cfg.n : cfg.max,
    reason: reasonText(allowed, cfg.mode === "fixed" ? cfg.n : cfg.max, sample,
      sample == null ? String(procRoot()) : sample.source, cfg.mode, Boolean(sample?.suiteLockHeld), memCeiling),
    state: { clearSince } };
}

// ---- decision log ------------------------------------------------------------

function decisionLogFile(env = process.env) {
  return path.join(env.ORCH_HOME || os.homedir(), ".config", "orchestrator", "slot-decisions.log");
}

// ---- Nvidia provider cap -----------------------------------------------------------------------------------
// NVIDIA_SLOTS=N (positive integer) is a fixed cap and turns the adaptive mode off. Unset (or not a positive
// integer): adaptive. NVIDIA_SLOTS_MAX (default 10) with no recent 429. A 429 halves the cap (floor
// max(1, floor(max/2))), then it steps up one per quiet NVIDIA_COOLDOWN_MS (default 300000):
//   cap = min(max, max(1, floor(max/2)) + floor((now - last429) / cooldown)).
// Measured 2026-11-26..28: 89 Nvidia runs, 6 hit a 429 and all 6 resumed on their session (0 failed), while
// waiting for a slot under the old cap of 3 (1 after any 429, +1 per 10 min) cost 2.2 h. A 429 is a pause, not
// a failure, so the cap only backs off by half.
// 2026-12-04: five Nvidia workers on one key sat at the old floor of 5 for 3 hours; one run logged 616 OpenCode
// retries of a 429 that never reached this cap (only a whole failed attempt did). Now each 429 within one cooldown
// of the last is a further strike, and the cap is floor(max / 2^strikes), never below NVIDIA_SLOTS_MIN (default 2):
// with max 10, one 429 -> 5, a second inside 5 min -> 2. oc-worker records OpenCode's own retry 429s too.
// Pure: takes env, now and state ({ last429 } or null); the state file helpers below do the I/O.
const nvInt = (v) => (/^[1-9]\d*$/.test(String(v ?? "").trim()) ? Number(String(v).trim()) : null);
export const NVIDIA_DEFAULT_MAX = 10;
export const NVIDIA_DEFAULT_MIN = 2;
export const NVIDIA_DEFAULT_COOLDOWN_MS = 300000;

export function nvidiaCap({ env = process.env, now = Date.now(), state = null } = {}) {
  const fixed = nvInt(env.NVIDIA_SLOTS);
  if (fixed !== null) return { cap: fixed, fixed: true, max: fixed, last429: state?.last429 ?? null };
  const max = nvInt(env.NVIDIA_SLOTS_MAX) ?? NVIDIA_DEFAULT_MAX;
  const cooldown = nvInt(env.NVIDIA_COOLDOWN_MS) ?? NVIDIA_DEFAULT_COOLDOWN_MS;
  const last = Number.isFinite(state?.last429) ? state.last429 : null;
  if (last === null) return { cap: max, fixed: false, max, last429: null };
  const quiet = Math.max(0, now - last);
  const strikes = Number.isInteger(state?.strikes) && state.strikes > 0 ? state.strikes : 1;
  const min = Math.min(max, nvInt(env.NVIDIA_SLOTS_MIN) ?? NVIDIA_DEFAULT_MIN);
  const floor = Math.max(min, Math.floor(max / 2 ** Math.min(strikes, 30)));
  return { cap: Math.min(max, floor + Math.floor(quiet / cooldown)), fixed: false, max, last429: last, strikes };
}

const nvidiaStateFile = (dir) => path.join(dir, "provider-nvidia.state.json");
const nvidiaCapFile = (dir) => path.join(dir, "provider-nvidia.cap.json");

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}

// Machine-wide clear-since hysteresis shared between every oc-worker process:
// <slotDir>/clear-state.json holds { clearSince } so one process's not-clear
// sample resets everyone's cold-start timer. tmp + rename, like writeJsonAtomic.
// Unreadable / missing / garbage -> { clearSince: null }; write failures are
// swallowed -- they never change admission.
const CLEAR_STATE_FILE = "clear-state.json";

export function readClearState(dir) {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(dir, CLEAR_STATE_FILE), "utf8"));
    if (st && typeof st === "object" && !Array.isArray(st) && (st.clearSince === null || Number.isFinite(st.clearSince))) {
      return { clearSince: st.clearSince };
    }
  } catch {} // missing, unreadable or garbage -> null
  return { clearSince: null };
}

export function writeClearState(dir, state) {
  try {
    const file = path.join(dir, CLEAR_STATE_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, file);
  } catch {} // never change admission on a write failure
}

export function readNvidiaState(dir) {
  const st = readJson(nvidiaStateFile(dir));
  if (!st || !Number.isFinite(st.last429)) return null;
  return { last429: st.last429, strikes: Number.isInteger(st.strikes) && st.strikes > 0 ? st.strikes : 1 };
}

// An Nvidia 429 (a classified rate-limit/quota, or one of OpenCode's own retries): remember when, and count it as a
// further strike when it lands within one cooldown of the last. tmp + rename, so a reader never sees half a file.
export function recordNvidia429(dir, now = Date.now(), { env = process.env } = {}) {
  const prev = readNvidiaState(dir);
  const cooldown = nvInt(env.NVIDIA_COOLDOWN_MS) ?? NVIDIA_DEFAULT_COOLDOWN_MS;
  const strikes = prev && now - prev.last429 < cooldown ? prev.strikes + 1 : 1;
  writeJsonAtomic(nvidiaStateFile(dir), { last429: now, strikes });
}

// The cap for a new admission now. Appends one decision line (decisionLog) when it differs from the last cap
// logged; that last cap lives in its own file so it can never clobber a concurrent recordNvidia429.
export function nvidiaCapNow(dir, { env = process.env, now = Date.now() } = {}) {
  const r = nvidiaCap({ env, now, state: readNvidiaState(dir) });
  const prev = readJson(nvidiaCapFile(dir))?.cap ?? null;
  if (prev !== r.cap) {
    const why = r.fixed ? "NVIDIA_SLOTS fixed" : r.last429 === null ? "no recent 429" : `429 at ${new Date(r.last429).toISOString()}, strike ${r.strikes}`;
    try {
      decisionLog({ provider: "nvidia", cap: r.cap, prev, reason: `nvidia cap ${prev ?? "-"} -> ${r.cap} (${why})` }, { env });
      writeJsonAtomic(nvidiaCapFile(dir), { cap: r.cap });
    } catch {} // logging never changes admission
  }
  return r;
}

// Count slot dirs whose owner pid is still live.
export function heldCount() {
  const dir = path.join(process.env.ORCH_HOME || os.homedir(), ".config", "orchestrator", "slots");
  let count = 0;
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const n of names) {
    if (!n.startsWith("slot-")) continue;
    let owner;
    try { owner = JSON.parse(fs.readFileSync(path.join(dir, n, "owner"), "utf8")); } catch {}
    if (owner && owner.pid && alive(owner.pid)) count++;
  }
  return count;
}

export function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

function rotateIfNeeded(file, maxLines) {
  let lines = 0;
  try {
    const data = fs.readFileSync(file, "utf8");
    lines = data.split("\n").length;
  } catch { return; } // missing file: nothing to rotate
  if (lines > maxLines) {
    const rotated = file + ".1";
    try { fs.renameSync(file, rotated); } catch { fs.copyFileSync(file, rotated); fs.truncateSync(file, 0); }
  }
}

export function decisionLog(entry, { maxLines = 5000, env = process.env } = {}) {
  const file = decisionLogFile(env);
  rotateIfNeeded(file, maxLines);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...entry }) + "\n");
}
