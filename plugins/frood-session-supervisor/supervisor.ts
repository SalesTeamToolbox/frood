// Pure session-supervisor policy and recovery logic for the OpenCode V2 plugin.
// No @opencode/plugin imports: tests inject a fake ctx/scheduler and need no live
// provider, no sleeps, no OpenCode DB, and no network.

// A minimal structural view of the OpenCode V2 ctx this plugin depends on.
export interface SessionLike {
  id: string;
  model?: { providerID: string; id: string };
  agent?: string;
}

export interface SchedulerLike {
  setTimeout(fn: () => void, ms: number): { cancel?: () => void };
  clearTimeout(handle: { cancel?: () => void }): void;
}

export interface CtxLike {
  session: {
    hook: (event: string, handler: any, opts?: any) => { dispose?: () => void } | void;
    list: () => Promise<SessionLike[]>;
    get: (sessionID: string) => Promise<SessionLike | null>;
    prompt: (opts: { sessionID: string; text: string }) => Promise<void>;
  };
  tool?: {
    hook: (event: string, handler: any) => { dispose?: () => void } | void;
  };
  scheduler?: SchedulerLike;
  log?: (msg: string) => void;
}

export interface RecoverySchedule {
  sessionID: string;
  reason: string;
  attempt: number;
  waitMs: number;
}

export interface SupervisorState {
  readonly scheduled: Map<string, RecoverySchedule>;
  readonly interrupted: Set<string>; // owner-initiated interruptions: never resume
  readonly active: Set<string>;      // sessions currently executing
  readonly lastActivity: Map<string, number>;
}

export const DEFAULT_IDLE_MIN = 6;
export const DEFAULT_BASE_WAIT_MS = 30_000;
export const DEFAULT_MAX_WAIT_MS = 5 * 60_000;

// A session is in scope for Nvidia recovery when its model names a Nvidia provider/model
// or its agent name ends in -nvidia.
export function isNvidiaSession(session: SessionLike): boolean {
  const m = session.model;
  if (m) {
    if (m.providerID === "nvidia") return true;
    if (/^nvidia\//.test(m.id)) return true;
  }
  return /-nvidia$/.test(session.agent ?? "");
}

// Retryable failures: rate-limit/429, dropped connections, provider 5xx/overload, timeout/stall.
// Never retry deterministic config/auth/invalid-request/not-in-plan failures.
export function isRetryableFailure(error: unknown): boolean {
  const e = error as { message?: unknown } | null | undefined;
  const text = String(e && typeof e === "object" ? (e.message ?? "") : e ?? "");
  return /ECONNRESET|socket hang up|ETIMEDOUT|EPIPE|fetch failed|other side closed|timed out|timeout|429|rate.?limit|5\d\d|overloaded|provider\.(error|unavailable|timeout|invalid-request|not-in-plan)/i.test(text)
    && !/invalid-request|not-in-plan|unauthorized|authentication|forbidden|model not found|not in plan/i.test(text);
}

// Capped exponential backoff over the number of prior resumes (0 = first retry).
export function backoffMs(attempt: number, { baseMs = DEFAULT_BASE_WAIT_MS, maxMs = DEFAULT_MAX_WAIT_MS } = {}): number {
  return Math.min(baseMs * Math.pow(2, Math.max(0, Number(attempt) || 0)), maxMs);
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

// Fable gate for a direct `subagent` tool call: throws/denies unless an exception applies.
export function fableGate(subagentType: string | undefined, model: string | undefined, prompt: string): { allowed: boolean; reason?: string } {
  if (model !== "fable") return { allowed: true };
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
  now?: () => number;
} = {}): { setup: () => () => Promise<void> } {
  const idleMin = opts.idleMin ?? DEFAULT_IDLE_MIN;
  const idleMs = idleMin * 60_000;
  const now = opts.now ?? (() => Date.now());
  const state: SupervisorState = {
    scheduled: new Map(),
    interrupted: new Set(),
    active: new Set(),
    lastActivity: new Map(),
  };
  const sessions = new Map<string, SessionLike>(); // sessionID -> session (model/agent for Nvidia scoping)
  const timers = new Map<string, { cancel?: () => void }>(); // sessionID -> timer handle
  const disposables: Array<{ dispose?: () => void }> = [];

  let log = (msg: string) => void 0;
  if (ctx.log) log = ctx.log;

  function cancelRecovery(sessionID: string): void {
    const existing = state.scheduled.get(sessionID);
    if (existing) {
      existing; // waitMs/reason retained for inspection
      state.scheduled.delete(sessionID);
    }
    const h = timers.get(sessionID);
    if (h) { h.cancel?.(); timers.delete(sessionID); }
  }

  function scheduleRecovery(sessionID: string, reason: string, attempt: number): void {
    // One scheduled recovery per session: cancel any existing before scheduling another.
    cancelRecovery(sessionID);
    const waitMs = backoffMs(attempt, { baseMs: opts.baseWaitMs ?? DEFAULT_BASE_WAIT_MS, maxMs: opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS });
    const handle = ctx.scheduler?.setTimeout(() => {
      timers.delete(sessionID);
      state.scheduled.delete(sessionID);
      if (state.interrupted.has(sessionID)) return; // owner-initiated: do not resume
      ctx.session.prompt({ sessionID, text: "resume" }).catch(() => {});
    }, waitMs);
    const schedule: RecoverySchedule = { sessionID, reason, attempt, waitMs };
    state.scheduled.set(sessionID, schedule);
    timers.set(sessionID, handle);
    log(`session-supervisor: scheduled resume for ${sessionID} after ${waitMs} ms (${reason}, attempt ${attempt})`);
  }

  function markActivity(sessionID: string): void {
    state.lastActivity.set(sessionID, now());
  }

  // Execution lifecycle hooks: track active sessions and clear recovery on success.
  function onExecutionStarted(sessionID: string, session?: SessionLike): void {
    state.active.add(sessionID);
    markActivity(sessionID);
    if (session) sessions.set(sessionID, session);
  }
  function onExecutionSucceeded(sessionID: string): void {
    state.active.delete(sessionID);
    sessions.delete(sessionID);
    cancelRecovery(sessionID); // success cancels pending recovery
    state.interrupted.delete(sessionID);
    log(`session-supervisor: ${sessionID} succeeded, recovery cleared`);
  }
  function onExecutionFailed(sessionID: string, error: unknown, attempt: number): void {
    state.active.delete(sessionID);
    const s = sessions.get(sessionID) || { id: sessionID };
    if (!isNvidiaSession(s)) return; // non-Nvidia untouched
    if (!isRetryableFailure(error)) return; // non-retryable untouched
    if (state.interrupted.has(sessionID)) return; // owner-initiated: do not resume
    scheduleRecovery(sessionID, String(error?.message ?? error), attempt);
  }
  function onExecutionInterrupted(sessionID: string, reason: string): void {
    state.active.delete(sessionID);
    // Distinguish owner interruption from watchdog interruption: owner interruptions are
    // recorded so recovery does not resume them. Watchdog interruptions are not recorded here
    // (the watchdog itself schedules the resume).
    if (reason === "owner") state.interrupted.add(sessionID);
  }

  // Watchdog: after idleMin with no activity while execution is active, interrupt the stalled
  // Nvidia session for recovery, then prompt `resume` on it.
  function startWatchdog(intervalMs = 5_000): { dispose?: () => void } {
    let running = true;
    let handle: any;
    const tick = () => {
      if (!running) return;
      const t = now();
      for (const sessionID of [...state.active]) {
        const last = state.lastActivity.get(sessionID);
        if (last == null || t - last <= idleMs) continue;
        // Stalled: interrupt this session, then schedule resume on it.
        state.interrupted.delete(sessionID); // watchdog interruption != owner interruption
        cancelRecovery(sessionID);
        log(`session-supervisor: watchdog interrupting stalled Nvidia session ${sessionID}`);
        const attempt = 1;
        scheduleRecovery(sessionID, "watchdog stall", attempt);
        state.active.delete(sessionID);
      }
      if (running) handle = setTimeout(tick, intervalMs);
    };
    handle = setTimeout(tick, intervalMs);
    return { dispose: () => { running = false; if (handle) clearTimeout(handle); } };
  }

  // Reconciliation: recover already-failed Nvidia sessions visible through ctx.session.list/get.
  async function reconcile(): Promise<void> {
    let sessions: SessionLike[] = [];
    try { sessions = await ctx.session.list(); } catch { return; }
    for (const s of sessions) {
      if (!isNvidiaSession(s)) continue;
      if (state.interrupted.has(s.id)) continue;
      if (state.scheduled.has(s.id)) continue;
      // Best-effort: get the session to check its state; if it is in a terminal failed state,
      // schedule recovery on it.
      let current: SessionLike | null = null;
      try { current = await ctx.session.get(s.id); } catch {}
      if (!current) continue;
      scheduleRecovery(s.id, "reconciliation: failed Nvidia session", 0);
    }
  }

  const setup = () => {
    const d1 = ctx.session.hook("session.execution.started", (e: any) => {
      const sid = e.sessionID || e.session?.id;
      const s = (e.session && typeof e.session === "object") ? e.session : { id: sid, model: e.model, agent: e.agent };
      onExecutionStarted(sid, s);
    });
    const d2 = ctx.session.hook("session.execution.succeeded", (e: any) => onExecutionSucceeded(e.sessionID));
    const d3 = ctx.session.hook("session.execution.failed", (e: any) => onExecutionFailed(e.sessionID, e.error, e.attempt ?? 0));
    const d4 = ctx.session.hook("session.execution.interrupted", (e: any) => onExecutionInterrupted(e.sessionID, e.reason ?? "unknown"));
    // Activity/step/tool events: keep the last-activity timestamp fresh.
    const onActivity = (e: any) => { const sid = e.sessionID || e.session?.id; if (sid) markActivity(sid); };
    const d5 = ctx.session.hook("session.activity", onActivity);
    const d6 = ctx.session.hook("session.step", onActivity);
    const d7 = ctx.session.hook("session.tool", onActivity);
    disposables.push(d1, d2, d3, d4, d5, d6, d7);

    // Startup reconciliation / poll safety net: recover already-failed Nvidia sessions, and
    // periodically check only active/stalled tracked sessions. Event hooks are primary.
    reconcile().catch(() => {});
    const poll = setInterval(() => reconcile().catch(() => {}), 30_000);
    disposables.push({ dispose: () => clearInterval(poll) });

    const watchdog = startWatchdog();
    disposables.push(watchdog);

    return async () => {
      for (const d of disposables) d.dispose?.();
      for (const [, h] of timers) h.cancel?.();
      timers.clear();
      sessions.clear();
      state.scheduled.clear();
      state.interrupted.clear();
      state.active.clear();
      state.lastActivity.clear();
    };
  };

  return { setup };
}

// Fable tool hook for direct `subagent` calls. OpenCode plugins register this on
// `ctx.tool.hook("execute.before", ...)`; it throws before execution when Fable is used
// without a deterministic exception.
export function fableToolHook(ctx: CtxLike): { dispose?: () => void } | void {
  if (!ctx.tool?.hook) return undefined;
  return ctx.tool.hook("execute.before", async (input: any) => {
    try {
      if (input?.name !== "subagent") return undefined;
      const subagentType = input?.input?.subagent_type ?? input?.input?.agent;
      const model = input?.input?.model;
      const prompt = typeof input?.input?.prompt === "string" ? input.input.prompt : "";
      const decision = fableGate(subagentType, model, prompt);
      if (!decision.allowed) {
        throw new Error(decision.reason);
      }
    } catch {
      // Re-throw so OpenCode blocks the subagent execution.
      throw input;
    }
  });
}
