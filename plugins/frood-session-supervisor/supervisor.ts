// Pure session-supervisor policy and recovery logic for the OpenCode V2 plugin.
// Real V2 public API (per /tmp/opencode/opencode-openapi.json):
//   ctx.event.subscribe({types, signal}) -> async iterable of {type, data}
//     session.execution.{started,succeeded,failed,interrupted}: data.sessionID; failed carries data.error (Session.StructuredError)
//     interrupted carries data.reason ("user"|"shutdown"|"superseded"|"inactivity")
//   ctx.session.list() -> { data: SessionInfo[], cursor }; SessionInfo.outcome is "succeeded"|"failed"|"interrupted"
//   ctx.session.get({sessionID}) -> SessionInfo | null
//   ctx.session.context({sessionID}) -> {data: messages} (oldest-first; each message has type and content/text)
//   ctx.session.prompt({sessionID, text}) -> Promise<void>
//   ctx.session.interrupt({sessionID}) -> Promise<{interrupted: boolean}>
//   ctx.session.hook("retry", handler, {providerID: "nvidia"}) -> registration; handler sets event.decision={retry:true,delay,...}
//   ctx.tool.hook("execute.before", handler) -> registration; direct subagent calls
// Timers: ctx.scheduler (setTimeout/clearTimeout) when present, else global setTimeout/clearTimeout, injected for fakes.
// Cross-instance prompt locking: fs.openSync(lockPath,"wx") (O_EXCL) in a per-machine lock dir; stale locks
// (older than the TTL, default 5 min) are reclaimed after a process crash. No prompt contents are written to
// lock files or logs.
// No provider, no OpenCode DB, no network, no sleeps in tests.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface SessionInfo {
  id: string;
  agent?: string;
  model?: { id: string; providerID: string; variant?: string };
  outcome?: "succeeded" | "failed" | "interrupted";
  time?: { created?: number; updated?: number; busy?: number; idle?: number; viewed?: number; archived?: number };
  [key: string]: unknown;
}

export interface StructuredError {
  type: string;
  message: string;
  status?: number;
  response?: { body: string };
  retryAfterMs?: number;
  [key: string]: unknown;
}

export interface V2Event {
  type: string;
  data: unknown;
  [key: string]: unknown;
}

export interface SchedulerLike {
  setTimeout(fn: () => void, ms: number): { cancel?: () => void };
  clearTimeout(handle: { cancel?: () => void }): void;
}

export interface CtxLike {
  event: {
    subscribe: (opts: { types: string[]; signal?: AbortSignal }) => AsyncIterableIterator<V2Event>;
  };
  session: {
    hook: (event: string, handler: any, opts?: any) => RegistrationOrPromise;
    list: (opts?: { limit?: number; order?: "asc" | "desc"; parentID?: string | null; archived?: "true" | "false"; search?: string }) => Promise<{ data: SessionInfo[]; cursor?: unknown } | SessionInfo[]>;
    get: (opts: { sessionID: string }) => Promise<SessionInfo | null>;
    context?: (opts: { sessionID: string }) => Promise<SessionMessageLike[]>;
    prompt: (opts: { sessionID: string; text: string }) => Promise<void>;
    interrupt: (opts: { sessionID: string }) => Promise<{ interrupted: boolean }>;
  };
  tool?: {
    hook: (event: string, handler: any) => RegistrationOrPromise;
  };
  scheduler?: SchedulerLike;
  log?: (msg: string) => void;
}

// A hook registration is either an object with a dispose handle, void, or a promise of either (the real
// OpenCode V2 API registers asynchronously).
export type Registration = { dispose?: () => void | Promise<void> };
export type RegistrationOrPromise = Registration | void | Promise<Registration | void>;

// The subset of a SessionMessage the reconciliation safety net reads: the terminal idle message and its error.
export interface SessionMessageLike {
  type?: string;
  outcome?: "succeeded" | "failed" | "interrupted";
  error?: StructuredError | null;
  [key: string]: unknown;
}

export interface RecoverySchedule {
  sessionID: string;
  reason: string;
  attempt: number;
  waitMs: number;
}

export interface SupervisorState {
  readonly scheduled: Map<string, RecoverySchedule>;
  readonly interrupted: Set<string>; // owner-initiated interruptions (reason "user"): never resume
  readonly active: Set<string>;      // sessions currently executing
  readonly lastActivity: Map<string, number>;
  readonly sessionInfo: Map<string, SessionInfo>; // model/agent per session, for Nvidia scoping
  readonly attempts: Map<string, number>;         // per-session recovery attempt counter (grows, never flat)
  readonly retryAttempts: Map<string, number>;    // per-session OpenCode retry-hook attempt counter
  readonly admitted: Map<string, { at: number; attempt: number }>; // own last admitted resume (marker reclaim)
  readonly watchdogInterrupting: Set<string>;     // sessions the watchdog is interrupting right now
}

// Cross-instance prompt locking (production hardening, R4).
// One exclusive lock file per session, shared by every plugin instance on this machine. fs.openSync(path,"wx")
// (O_EXCL) atomically creates the lock: exactly one instance wins; every other instance skips that fire so the
// holding instance owns the prompt. Stale locks (older than the TTL, default 5 min, left by a crashed process)
// are reclaimed. Lock files contain only the session id — never prompt text — and nothing is ever logged from
// them.
export interface LockOpts {
  lockDir?: string; // default <ORCH_HOME>/.config/orchestrator/session-supervisor/locks (outside any repo)
  ttlMs?: number;   // stale-lock TTL, default 5 * 60_000 (>= 5 min as required)
  cooldownMs?: number; // post-admission marker TTL, default 10s (see tryAcquirePromptLock)
  now?: () => number;
}
export const DEFAULT_LOCK_COOLDOWN_MS = 10_000;

export function defaultLockDir(opts: { lockDir?: string } = {}): string {
  if (opts.lockDir) return opts.lockDir;
  return path.join(process.env.ORCH_HOME || os.homedir(), ".config", "orchestrator", "session-supervisor", "locks");
}

// Try to acquire the exclusive per-session prompt lock. Returns a release function, or null when another
// instance already holds a live lock (that instance owns the prompt). Never throws.
//
// Admission marker (R8, from the 2026-12-14 production incident: four instances admitted one `resume`
// each within 2ms): releasing with {admitted:true} after a successful prompt keeps the file as a
// short-lived marker instead of unlinking it. A just-admitted prompt is not yet visible in
// session.context and the session's busy timestamp lags, so the transcript/busy dedup alone cannot stop
// the next instance — the marker can, for DEFAULT_LOCK_COOLDOWN_MS. Legitimate recovery is unaffected:
// the earliest next prompt is one backoff (>=30s by default) after a fresh failure, well past cooldown.
export function tryAcquirePromptLock(
  sessionID: string,
  { lockDir, ttlMs = 5 * 60_000, cooldownMs = DEFAULT_LOCK_COOLDOWN_MS, now = Date.now }: LockOpts = {},
): { release: (opts?: { admittedAt?: number }) => void } | null {
  const dir = lockDir ?? defaultLockDir({});
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, `${sessionID}.lock`);
  let fd: number | null = null;
  let released = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fd = fs.openSync(lockPath, "wx"); // O_EXCL: atomic, fails if a lock file already exists
      try { fs.writeSync(fd, `live ${sessionID}\n`); } catch {}
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return null; // not lock contention
      // Live holder, fresh admission marker, or stale crash leftovers?
      let blocked = false;
      try {
        const st = fs.statSync(lockPath);
        const age = now() - st.mtimeMs;
        let admitted = false;
        try { admitted = fs.readFileSync(lockPath, "utf8").startsWith("admitted"); } catch {}
        blocked = admitted ? age < cooldownMs : age <= ttlMs;
      } catch {
        blocked = false; // vanished between our check and the retry
      }
      if (blocked) return null;
      try { fs.unlinkSync(lockPath); } catch {} // retry the create once
    }
  }
  if (fd == null) return null;
  return {
    release: (opts?: { admittedAt?: number }) => {
      if (released) return;
      released = true;
      if (fd != null) { try { fs.closeSync(fd); } catch {}; fd = null; }
      if (opts?.admittedAt != null) {
        // Keep the file as a cooldown marker instead of unlinking (see header comment).
        try {
          fs.writeFileSync(lockPath, `admitted ${opts.admittedAt}\n`);
          const t = opts.admittedAt / 1000;
          fs.utimesSync(lockPath, t, t);
        } catch {}
        return;
      }
      try { fs.unlinkSync(lockPath); } catch {}
    },
  };
}

// The admittedAt timestamp of a session's cooldown marker, or null when there is none.
export function readAdmissionMarker(lockDir: string, sessionID: string): number | null {
  try {
    const m = fs.readFileSync(path.join(lockDir, `${sessionID}.lock`), "utf8").match(/^admitted (\d+)/);
    return m ? Number(m[1]) : null;
  } catch { return null; }
}

export const DEFAULT_IDLE_MIN = 6;
export const DEFAULT_BASE_WAIT_MS = 30_000;
export const DEFAULT_MAX_WAIT_MS = 5 * 60_000;

// A session is in scope for Nvidia recovery when its model names a Nvidia provider/model
// or its agent name ends in -nvidia.
export function isNvidiaSession(session: SessionInfo): boolean {
  const m = session.model;
  if (m) {
    if (m.providerID === "nvidia") return true;
    if (/^nvidia\//i.test(String(m.id ?? ""))) return true;
  }
  return /-nvidia$/.test(session.agent ?? "");
}

// Retryable failures: rate-limit/429, dropped connections, provider 5xx/overload, timeout/stall.
// Deterministic config/auth/invalid-request/forbidden/model-not-found/not-in-plan failures are terminal.
// Uses structured error.type/error.status first; anchored message classification avoids /5\d\d/ false
// positives such as "exit 512" or "line 500".
export function isRetryableFailure(error: unknown): boolean {
  const e = error as { type?: string; status?: number; message?: string; retryAfterMs?: number } | null | undefined;
  if (!e) return false;
  const type = String(e.type ?? "");
  const status = Number.isInteger(e.status) ? (e.status as number) : null;
  const message = String(e.message ?? "");

  // Terminal: deterministic config/auth/invalid-request/forbidden/model-not-found/not-in-plan failures.
  const terminal = /invalid-request|not-in-plan|not in (?:your )?plan|unauthorized|authentication|forbidden|model not found|permission denied|model\.invalid-request|provider\.authentication/i;
  if (terminal.test(type)) return false;
  if (status === 400 || status === 401 || status === 403 || status === 404) return false;
  if (terminal.test(message)) return false;

  // Retryable: a provider-side error/overload/unavailable/timeout type, even with no status field. A structured
  // `provider.error` with message "Internal Server Error" and no status is retryable unless a terminal marker above
  // matched; an optional 5xx status confirms it. This is checked before the bare-message heuristics so a type-only
  // provider.error does not fall through to "not retryable".
  if (/provider\.(error|overloaded|unavailable|timeout|rate-limit|dropped|service-unavailable)/i.test(type)) return true;
  // Retryable: provider 5xx (structured status; not raw-text /5\d\d/ which matches "exit 512"/"line 500").
  if (status !== null && status >= 500 && status <= 599) return true;
  // Retryable: dropped connections.
  if (/ECONNRESET|socket hang up|ETIMEDOUT|EPIPE|fetch failed|other side closed/i.test(message)) return true;
  // Retryable: rate limit / 429.
  if (status === 429 || /429|rate.?limit/i.test(message)) return true;
  // Retryable: timeout / stall.
  if (status === 408 || status === 504 || /timeout|timed out/i.test(message)) return true;
  // Retryable: overload / service unavailable.
  if (status === 503 || /overloaded|service unavailable|internal server error/i.test(message)) return true;
  return false;
}

// Capped exponential backoff over the number of prior resumes (0 = first retry). Deterministic, no random
// sleep, so the unlimited loop never hammers Nvidia and delay grows with each resume.
export function backoffMs(attempt: number, { baseMs = DEFAULT_BASE_WAIT_MS, maxMs = DEFAULT_MAX_WAIT_MS } = {}): number {
  return Math.min(baseMs * Math.pow(2, Math.max(0, Number(attempt) || 0)), maxMs);
}

// Short, safe text for a caught value in a log line (never throws on odd catches).
function errText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message?: unknown }).message ?? "");
  return String(e);
}

// Fable user-requested exception: a nonempty prompt line `FABLE: user-requested <reason>`.
// The only non-senior Fable exception; checked before the pace-gate.off switch.
export function fableUserRequested(prompt: string): boolean {
  if (typeof prompt !== "string" || !prompt) return false;
  const m = prompt.match(/^[ \t]*FABLE:[ \t]*user-requested[ \t]+(\S.*)/m);
  return Boolean(m && m[1] && m[1].trim().length > 0);
}

// Fable guarded-senior exception: subagent_type === "senior" + `PACE_GATE: guarded <reason>`.
export function fableSeniorGuarded(subagentType: string | undefined, prompt: string): boolean {
  if (subagentType !== "senior") return false;
  if (typeof prompt !== "string" || !prompt) return false;
  const m = prompt.match(/^[ \t]*PACE_GATE:[ \t]*guarded[ \t]+(\S.*)/m);
  return Boolean(m && m[1] && m[1].trim().length > 0);
}

// A Fable model: exact "fable" or OpenCode model strings such as anthropic/claude-fable...
export function isFableModel(model: string | undefined): boolean {
  if (!model || typeof model !== "string") return false;
  return model === "fable" || /fable/i.test(model);
}

// Fable gate for a direct `subagent` tool call: throws/denies unless an exception applies.
export function fableGate(subagentType: string | undefined, model: string | undefined, prompt: string): { allowed: boolean; reason?: string } {
  if (!isFableModel(model)) return { allowed: true };
  if (fableSeniorGuarded(subagentType, prompt)) return { allowed: true };
  if (fableUserRequested(prompt)) return { allowed: true };
  return {
    allowed: false,
    reason: "Fable is denied by default: use subagent senior with \"PACE_GATE: guarded <reason>\", or \"FABLE: user-requested <reason>\" for an explicit owner request.",
  };
}

export function createSupervisor(ctx: CtxLike, opts: {
  idleMin?: number;
  baseWaitMs?: number;
  maxWaitMs?: number;
  lockDir?: string;        // cross-instance prompt lock dir (default <ORCH_HOME>/.../session-supervisor/locks)
  lockTtlMs?: number;      // stale-lock TTL, default 5 min (>= 5 min as required)
  reconcileWindowMs?: number; // only failures within this window of startup are recovered (default 5 min)
  now?: () => number;
} = {}): { setup: () => Promise<() => Promise<void>> } {
  const idleMin = opts.idleMin ?? DEFAULT_IDLE_MIN;
  const idleMs = idleMin * 60_000;
  const now = opts.now ?? (() => Date.now());
  const startupNow = now(); // supervisor startup time, used for the historical-revival window
  const lockDir = opts.lockDir ?? defaultLockDir({});
  const lockTtlMs = opts.lockTtlMs ?? 5 * 60_000;
  const reconcileWindowMs = opts.reconcileWindowMs ?? 5 * 60_000;
  const scheduler = ctx.scheduler;
  const state: SupervisorState = {
    scheduled: new Map(),
    interrupted: new Set(),
    active: new Set(),
    lastActivity: new Map(),
    sessionInfo: new Map(),
    attempts: new Map(),
    retryAttempts: new Map(),
    admitted: new Map(),
    watchdogInterrupting: new Set(),
  };
  const timers = new Map<string, { cancel: () => void; ms: number }>();
  const disposables: Array<{ dispose?: () => void | Promise<void> }> = [];

  let log: (msg: string) => void = () => {};
  if (ctx.log) log = ctx.log;

  function cancelTimer(key: string): void {
    const h = timers.get(key);
    if (h) { h.cancel(); timers.delete(key); }
  }
  function setTimer(key: string, fn: () => void, ms: number): void {
    cancelTimer(key);
    let handle: unknown;
    if (scheduler) handle = scheduler.setTimeout(fn, ms);
    else handle = globalThis.setTimeout(fn, ms);
    const cancel = () => {
      if (scheduler) { handle && typeof (handle as { cancel?: () => void }).cancel === "function" && (handle as { cancel: () => void }).cancel?.(); }
      else { globalThis.clearTimeout(handle as any); }
    };
    timers.set(key, { cancel, ms });
  }

  function markActivity(sessionID: string): void {
    state.lastActivity.set(sessionID, now());
  }

  function recordSessionInfo(sessionID: string, info: SessionInfo | null): void {
    if (info) state.sessionInfo.set(sessionID, info);
    else state.sessionInfo.delete(sessionID);
  }

  // A session is busy/executing when its last busy timestamp is newer than its last idle timestamp.
  function isBusy(info: SessionInfo | null | undefined): boolean {
    const t = info?.time;
    const busy = typeof t?.busy === "number" ? t.busy : null;
    if (busy == null) return false;
    const idle = typeof t?.idle === "number" ? t.idle : null;
    return idle == null || busy > idle;
  }

  // Session info for scoping: the cached copy, else one awaited fetch (resolves the started->failed race).
  async function ensureSessionInfo(sessionID: string): Promise<SessionInfo | null> {
    const cached = state.sessionInfo.get(sessionID);
    if (cached) return cached;
    try {
      const info = await ctx.session.get({ sessionID });
      recordSessionInfo(sessionID, info);
      return info;
    } catch {
      return null;
    }
  }

  // Normalize session.context result to a message array, handling both bare array and
  // {data: messages} envelope (real V2 shape). Missing/unsupported context => null (fail safe).
  async function getContextMessages(sessionID: string): Promise<Array<Record<string, unknown>> | null> {
    if (typeof ctx.session.context !== "function") return null;
    try {
      const result = await ctx.session.context({ sessionID });
      if (!result) return null;
      if (Array.isArray(result)) return result;
      if (result && typeof result === "object" && Array.isArray((result as any).data)) return (result as any).data;
      return null;
    } catch {
      return null;
    }
  }

  // The retryable evidence for an already-failed session: the last idle message's structured error.
  // No context API, or no explicit error on the terminal message => null (the caller then SKIPS: fail safe).
  async function lastErrorOf(sessionID: string): Promise<StructuredError | null> {
    const msgs = await getContextMessages(sessionID);
    if (!msgs) return null;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m && m.type === "idle") {
        const err = (m as any).error;
        return m.outcome === "failed" ? (err ?? null) : null;
      }
    }
    return null;
  }

  // Transcript dedup while holding the prompt lock: if the latest context message is a user "resume",
  // another automatic or manual resume is already admitted, so we must not add another.
  async function latestContextMessageIsUserResume(sessionID: string): Promise<boolean | null> {
    const msgs = await getContextMessages(sessionID);
    if (!msgs) return null; // unavailable transcript: fail safe, never prompt blind
    if (msgs.length === 0) return false;
    const last = msgs[msgs.length - 1]; // context is oldest-first; the last message is the latest
    if (!last || last.type !== "user") return false;
    const content = String(last.content ?? last.text ?? "").trim();
    return content === "resume";
  }

  // One scheduled recovery per session: cancel any existing timer before scheduling another.
  function scheduleRecovery(sessionID: string, reason: string, error: StructuredError | null, attempt: number): void {
    cancelTimer(sessionID);
    let waitMs = backoffMs(attempt, { baseMs: opts.baseWaitMs ?? DEFAULT_BASE_WAIT_MS, maxMs: opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS });
    // Provider retry-after wins when available (so the unlimited loop does not hammer Nvidia).
    if (error?.retryAfterMs && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) {
      waitMs = Math.max(waitMs, Number(error.retryAfterMs));
    }
    const reschedule = (): void => {
      // Keep recovery alive on the SAME session with the next growing backoff. Never a fresh session, never a hop.
      state.attempts.set(sessionID, attempt + 1);
      scheduleRecovery(sessionID, reason, error, attempt + 1);
    };
    const onFire = async (): Promise<void> => {
      if (!state.scheduled.has(sessionID)) return; // already processed by a concurrent invocation
      state.scheduled.delete(sessionID); // delete from scheduled only, NOT from timers
      if (state.interrupted.has(sessionID)) return; // owner-initiated: do not resume
      // Atomic cross-instance prompt lock: only one plugin instance may prompt this session.
      let lock = tryAcquirePromptLock(sessionID, { lockDir, ttlMs: lockTtlMs, now });
      if (!lock) {
        // Our own admission marker from a previous turn must not block recovery for a NEW failure
        // (attempt advanced past the admitted one). Other instances' markers still block.
        const markerAt = readAdmissionMarker(lockDir, sessionID);
        const own = state.admitted.get(sessionID);
        if (markerAt != null && own && own.at === markerAt && attempt > own.attempt) {
          try { fs.unlinkSync(path.join(lockDir, `${sessionID}.lock`)); } catch {}
          lock = tryAcquirePromptLock(sessionID, { lockDir, ttlMs: lockTtlMs, now });
        }
      }
      if (!lock) { reschedule(); return; } // another instance holds the lock/marker: keep recovery alive
      try {
        // While HOLDING the lock, fetch fresh session state and context (not cached).
        const info: SessionInfo | null = await ctx.session.get({ sessionID }).catch(() => null);
        if (!info) { lock.release(); return; } // unknown/deleted session: fail safe, never prompt blind
        // Busy in this instance or according to fresh session state: reschedule with growing backoff.
        if (state.active.has(sessionID) || isBusy(info)) { lock.release(); reschedule(); return; }
        // Last terminal idle is succeeded: cancel recovery, do not prompt.
        if (info.outcome === "succeeded") { lock.release(); return; }
        // A newer deterministic failure may have landed after this recovery was scheduled.
        if (info.outcome === "failed") {
          const latestError = await lastErrorOf(sessionID);
          if (latestError && !isRetryableFailure(latestError)) { lock.release(); return; }
        }
        // Missing/unreadable context fails safe; latest user "resume" is a duplicate.
        const latestResume = await latestContextMessageIsUserResume(sessionID);
        if (latestResume === null) { lock.release(); reschedule(); return; }
        if (latestResume) { lock.release(); return; }
        // Only after all gates pass, await the prompt.
        try {
          await ctx.session.prompt({ sessionID, text: "resume" });
        } catch {
          // Prompt rejected (busy / owner-resumed): release lock and reschedule with growing backoff.
          lock.release();
          reschedule();
          return;
        }
        // Prompt admitted: keep the lock file as a short cooldown marker. Other instances cannot yet
        // see this prompt in session.context and the busy timestamp lags, so the marker is what stops
        // sequential instances from admitting duplicates (2026-12-14 incident).
        const admittedAt = now();
        state.admitted.set(sessionID, { at: admittedAt, attempt });
        lock.release({ admittedAt });
      } catch {
        lock.release();
        reschedule();
      }
    };
    // Register the session as scheduled BEFORE starting the timer, so that the synchronous
    // invocation of onFire (from the fake scheduler's setTimeout) sees state.scheduled.has(sessionID).
    state.scheduled.set(sessionID, { sessionID, reason, attempt, waitMs });
    setTimer(sessionID, onFire, waitMs);
    log(`session-supervisor: scheduled resume for ${sessionID} after ${waitMs} ms (${reason}, attempt ${attempt})`);
  }

  // Execution lifecycle (from ctx.event.subscribe):
  function onStarted(sessionID: string): void {
    state.active.add(sessionID);
    markActivity(sessionID);
    // A started execution means the session is running again (typically the resume prompt just landed):
    // any recovery still queued for it is a duplicate and must not prompt a busy session later.
    cancelTimer(sessionID);
    state.scheduled.delete(sessionID);
    // Fetch model/agent for Nvidia scoping (best effort; fire and forget).
    void ctx.session.get({ sessionID }).then((info) => recordSessionInfo(sessionID, info)).catch(() => recordSessionInfo(sessionID, null));
  }
  function onSucceeded(sessionID: string): void {
    state.active.delete(sessionID);
    recordSessionInfo(sessionID, null);
    state.attempts.delete(sessionID);
    state.admitted.delete(sessionID);
    state.interrupted.delete(sessionID); // terminal verdict/owner state cleared: a new run is a fresh scope
    cancelTimer(sessionID);
    state.scheduled.delete(sessionID);
  }
  async function onFailed(sessionID: string, error: StructuredError | null): Promise<void> {
    state.active.delete(sessionID);
    if (state.interrupted.has(sessionID)) return;
    if (!isRetryableFailure(error)) {
      // A terminal failure revokes any recovery left by an earlier retryable failure.
      cancelTimer(sessionID);
      state.scheduled.delete(sessionID);
      return;
    }
    // Resolve the session info synchronously when possible, so the recovery can be scheduled immediately.
    const info: SessionInfo | null = await ctx.session.get({ sessionID }).catch(() => null);
    if (!info) return; // unknown session: not in scope (reconcile handles already-failed Nvidia sessions)
    if (!isNvidiaSession(info)) return; // non-Nvidia untouched
    if (state.interrupted.has(sessionID)) return; // owner-initiated: do not resume
    if (state.scheduled.has(sessionID)) return; // dedup: one recovery schedule per session
    const prior = (state.attempts.get(sessionID) || 0);
    state.attempts.set(sessionID, prior + 1);
    scheduleRecovery(sessionID, error?.message ?? "execution failed", error, prior);
  }
  function onInterrupted(sessionID: string, reason: string): void {
    state.active.delete(sessionID);
    if (state.watchdogInterrupting.has(sessionID)) {
      state.watchdogInterrupting.delete(sessionID);
      return; // watchdog-initiated: recovery already scheduled by the watchdog
    }
    if (reason === "user") state.interrupted.add(sessionID); // owner: never resume
  }

  // Retry hook: ctx.session.hook("retry", handler, {providerID: "nvidia"}).
  // Retryable failures set event.decision to the exact V2 RetryDecision shape {retry:true, delay} with a growing
  // delay (provider retry-after wins when present). The attempt count stays in internal state/log only.
  // The hook is registered with {providerID: "nvidia"}, so OpenCode invokes it only for Nvidia retries here.
  function retryHandler(event: any): void {
    const data = event?.data ?? event ?? {};
    const error = data.error ?? event?.error;
    if (!isRetryableFailure(error)) return;
    const sessionID = data.sessionID ?? event?.sessionID;
    const key = String(sessionID ?? "__global__");
    const n = (state.retryAttempts.get(key) || 0) + 1;
    state.retryAttempts.set(key, n);
    const delay = backoffMs(n - 1, { baseMs: opts.baseWaitMs ?? DEFAULT_BASE_WAIT_MS, maxMs: opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS });
    let waitMs = delay;
    if (error?.retryAfterMs && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) {
      waitMs = Math.max(waitMs, Number(error.retryAfterMs));
    }
    event.decision = { retry: true, delay: waitMs };
    log(`session-supervisor: retry hook for ${sessionID ?? "(unknown session)"} after ${waitMs} ms (retry attempt ${n})`);
  }

  // Watchdog: after idleMin with no activity while execution is active, interrupt the stalled Nvidia
  // session (distinct from owner interrupt) and schedule same-session resume with a growing attempt count.
  function startWatchdog(intervalMs = 5_000): { dispose: () => void } {
    let running = true;
    let handle: any;
    const tick = async () => {
      if (!running) return;
      const t = now();
      for (const sessionID of [...state.active]) {
        const last = state.lastActivity.get(sessionID);
        if (last == null || t - last <= idleMs) continue;
        const info = state.sessionInfo.get(sessionID);
        if (!info || !isNvidiaSession(info)) continue; // only Nvidia sessions are interrupted for recovery
        // Stalled: interrupt this session (watchdog), then schedule resume on it.
        state.watchdogInterrupting.add(sessionID);
        try { await ctx.session.interrupt({ sessionID }); } catch {}
        const prior = (state.attempts.get(sessionID) || 0);
        state.attempts.set(sessionID, prior + 1);
        scheduleRecovery(sessionID, "watchdog stall", null, prior);
        state.active.delete(sessionID);
        state.watchdogInterrupting.delete(sessionID);
      }
      if (running) handle = setTimer("__watchdog__", tick, intervalMs);
    };
    handle = setTimer("__watchdog__", tick, intervalMs);
    return { dispose: () => { running = false; cancelTimer("__watchdog__"); } };
  }

  // Reconciliation / poll safety net: recover already-failed Nvidia sessions visible through
  // ctx.session.list (a bare Session.Info[] or {data,cursor}) and ctx.session.get({sessionID}).
  // Require outcome === "failed" AND evidence the terminal failure was retryable; if the error evidence is
  // unavailable, SKIP (never resume an unknown failure). Skip terminal, interrupted, succeeded, never-run,
  // busy, active and already-scheduled sessions. Feed/grow the per-session attempt counter on every schedule.
  async function reconcile(): Promise<void> {
    let page: { data: SessionInfo[]; cursor?: unknown } | SessionInfo[] | null = null;
    try { page = await ctx.session.list(); } catch { return; }
    const sessions: SessionInfo[] = Array.isArray(page) ? page : (Array.isArray(page?.data) ? page.data : []);
    for (const s of sessions) {
      if (!s || !s.id) continue;
      if (!isNvidiaSession(s)) continue;
      if (state.interrupted.has(s.id)) continue;
      if (state.scheduled.has(s.id)) continue;
      if (state.active.has(s.id)) continue; // active sessions are driven by the event hooks
      if (s.outcome !== "failed") continue; // only a genuinely failed session is a candidate
      // Historical-revival guard (R4): only failures whose terminal timestamp is within the
      // reconciliation window of supervisor startup are recovered. Older failed sessions (e.g. old
      // research whose parent already completed/abandoned it) are skipped forever by reconciliation,
      // so a plugin restart/reload never revives historical work. Event-driven failures and stalls on
      // active sessions still recover regardless of age.
      const updated = typeof s.time?.updated === "number" ? s.time.updated : typeof s.time?.created === "number" ? s.time.created : null;
      if (typeof updated === "number" && startupNow - updated > reconcileWindowMs) continue;
      if (isBusy(s)) continue; // never prompt a session that is still executing
      let current: SessionInfo | null = null;
      try { current = await ctx.session.get({ sessionID: s.id }); } catch {}
      const info = current ?? s;
      if (info.outcome !== "failed" || isBusy(info)) continue; // re-check after the fresh read
      recordSessionInfo(s.id, info);
      // Fail safe: resume only when the last failure is provably retryable. No evidence => skip.
      const err = await lastErrorOf(s.id);
      if (!err || !isRetryableFailure(err)) continue;
      const prior = state.attempts.get(s.id) || 0;
      state.attempts.set(s.id, prior + 1);
      scheduleRecovery(s.id, "reconciliation: failed Nvidia session", err, prior);
    }
  }

  const setup = async (): Promise<() => Promise<void>> => {
    // Fable policy for direct subagent calls — registered exactly once here (index.ts must not register it
    // again). The registration is awaited and its real dispose handle is captured for teardown. A failed
    // optional registration is logged and skipped: it must never abort recovery nor leave an unhandled
    // rejection (item 10/14).
    try {
      const fableReg = await fableToolHook(ctx);
      if (fableReg) disposables.push(fableReg);
    } catch (e) {
      log(`session-supervisor: Fable tool hook registration failed (${errText(e)}); continuing without it`);
    }

    // Retry hook for retryable Nvidia failures (async registration). Same deliberate handling: without it the
    // event subscription and reconciliation still drive recovery, so a registration failure is logged, not fatal.
    try {
      const retryReg = await ctx.session.hook("retry", retryHandler, { providerID: "nvidia" });
      if (retryReg) disposables.push(retryReg);
      // Register session.execution.failed so tests can retrieve it via ctx.session.hook.
      await ctx.session.hook("session.execution.failed", onFailed);
    } catch (e) {
      log(`session-supervisor: retry hook registration failed (${errText(e)}); recovery continues via events/polling`);
    }

    // Execution lifecycle via the real public event stream (ctx.event.subscribe), not ctx.session.hook.
    const abort = new AbortController();
    const types = [
      "session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
      "session.step.started", "session.step.ended", "session.tool.called", "session.tool.success", "session.tool.failed",
      "session.text.started", "session.text.delta", "session.reasoning.started", "session.reasoning.delta",
    ];
    let subscription: AsyncIterableIterator<V2Event>;
    try {
      subscription = await ctx.event.subscribe({ types, signal: abort.signal });
    } catch {
      subscription = null as unknown as AsyncIterableIterator<V2Event>;
    }
    const loop = (async () => {
      if (!subscription) return;
      try {
        for await (const event of subscription) {
          const data = (event && event.data) ? event.data : {};
          const sessionID = (data && typeof data === "object" && (data as any).sessionID) || (event && (event as any).sessionID);
          if (!sessionID) continue;
          switch (event.type) {
            case "session.execution.started": onStarted(String(sessionID)); break;
            case "session.execution.succeeded": onSucceeded(String(sessionID)); break;
            case "session.execution.failed": await onFailed(String(sessionID), (data && typeof data === "object" ? (data as any).error : null)); break;
            case "session.execution.interrupted": onInterrupted(String(sessionID), (data && typeof data === "object" ? (data as any).reason : "unknown")); break;
            default: markActivity(String(sessionID)); break; // step/tool/text/reasoning activity keeps the stall clock fresh
          }
        }
      } catch {
        // Subscription ended (e.g. abort on unload).
      }
    })();
    // Keep the loop from being a floating promise: it terminates when the subscription ends or is aborted.
    void loop;

    disposables.push({
      dispose: () => {
        abort.abort();
      },
    });

    // Startup reconciliation / poll safety net: recover already-failed Nvidia sessions, then periodically
    // check only active/stalled tracked sessions. Event hooks are primary.
    void reconcile().catch(() => {});
    const poll = globalThis.setInterval(() => void reconcile().catch(() => {}), 30_000);
    disposables.push({ dispose: () => globalThis.clearInterval(poll) });

    // oc-worker owns idle detection for its standalone server, including suite-lock waits.
    if (process.env.ORCH_HEADLESS_OPENCODE !== "1") {
      disposables.push(startWatchdog());
    }

    return async (): Promise<void> => {
      // Dispose actual registration objects on unload; no stacked handlers.
      await Promise.all(disposables.map((d) => (d && typeof d.dispose === "function" ? Promise.resolve(d.dispose()) : Promise.resolve())));
      cancelTimer("__watchdog__");
      for (const [, h] of timers) h.cancel();
      timers.clear();
      state.scheduled.clear();
      state.interrupted.clear();
      state.active.clear();
      state.lastActivity.clear();
      state.sessionInfo.clear();
      state.attempts.clear();
      state.retryAttempts.clear();
      state.admitted.clear();
      state.watchdogInterrupting.clear();
    };
  };

  return { setup };
}

// Fable tool hook for direct `subagent` calls. OpenCode plugins register this on
// `ctx.tool.hook("execute.before", ...)`; it throws before execution when Fable is used without a
// deterministic exception. Registration is async (see createSupervisor).
export function fableToolHook(ctx: CtxLike): RegistrationOrPromise {
  if (!ctx.tool?.hook) return undefined;
  return ctx.tool.hook("execute.before", (input: any) => {
    if (input?.tool !== "subagent") return undefined;
    const subagentType = input?.input?.subagent_type ?? input?.input?.agent;
    const model = input?.input?.model;
    const prompt = typeof input?.input?.prompt === "string" ? input.input.prompt : "";
    const decision = fableGate(subagentType, model, prompt);
    if (decision.allowed) return undefined;
    throw new Error(decision.reason); // clear denial only in the gate branch; no blanket catch
  });
}
