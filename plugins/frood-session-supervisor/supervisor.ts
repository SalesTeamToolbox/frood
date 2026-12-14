// Pure session-supervisor policy and recovery logic for the OpenCode V2 plugin.
// Real V2 public API (per /tmp/opencode/opencode-openapi.json):
//   ctx.event.subscribe({types, signal}) -> async iterable of {type, data}
//     session.execution.{started,succeeded,failed,interrupted}: data.sessionID; failed carries data.error (Session.StructuredError)
//     interrupted carries data.reason ("user"|"shutdown"|"superseded"|"inactivity")
//   ctx.session.list() -> { data: SessionInfo[], cursor }; SessionInfo.outcome is "succeeded"|"failed"|"interrupted"
//   ctx.session.get({sessionID}) -> SessionInfo | null
//   ctx.session.prompt({sessionID, text}) -> Promise<void>
//   ctx.session.interrupt({sessionID}) -> Promise<{interrupted: boolean}>
//   ctx.session.hook("retry", handler, {providerID: "nvidia"}) -> registration; handler sets event.decision={retry:true,delay,...}
//   ctx.tool.hook("execute.before", handler) -> registration; direct subagent calls
// Timers: ctx.scheduler (setTimeout/clearTimeout) when present, else global setTimeout/clearTimeout, injected for fakes.
// No provider, no OpenCode DB, no network, no sleeps in tests.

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
    hook: (event: string, handler: any, opts?: any) => { dispose?: () => void } | void;
    list: (opts?: { limit?: number; order?: "asc" | "desc"; parentID?: string | null; archived?: "true" | "false"; search?: string }) => Promise<{ data: SessionInfo[]; cursor?: unknown }>;
    get: (opts: { sessionID: string }) => Promise<SessionInfo | null>;
    prompt: (opts: { sessionID: string; text: string }) => Promise<void>;
    interrupt: (opts: { sessionID: string }) => Promise<{ interrupted: boolean }>;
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
  readonly interrupted: Set<string>; // owner-initiated interruptions (reason "user"): never resume
  readonly active: Set<string>;      // sessions currently executing
  readonly lastActivity: Map<string, number>;
  readonly sessionInfo: Map<string, SessionInfo>; // model/agent per session, for Nvidia scoping
  readonly attempts: Map<string, number>;         // per-session recovery attempt counter (grows, never flat)
  readonly retryAttempts: Map<string, number>;    // per-session OpenCode retry-hook attempt counter
  readonly watchdogInterrupting: Set<string>;     // sessions the watchdog is interrupting right now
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
  const status = Number.isInteger(e.status) ? e.status : null;
  const message = String(e.message ?? "");

  // Terminal: deterministic config/auth/invalid-request/forbidden/model-not-found/not-in-plan failures.
  const terminal = /invalid-request|not-in-plan|unauthorized|authentication|forbidden|model not found|not in plan|permission denied|model\.invalid-request|provider\.authentication/i;
  if (terminal.test(type)) return false;
  if (status === 400 || status === 401 || status === 403 || status === 404) return false;
  if (terminal.test(message)) return false;

  // Retryable: provider 5xx (structured status; not raw-text /5\d\d/ which matches "exit 512"/"line 500").
  if (status !== null && status >= 500 && status <= 599) return true;
  // Retryable: dropped connections.
  if (/ECONNRESET|socket hang up|ETIMEDOUT|EPIPE|fetch failed|other side closed/i.test(message)) return true;
  // Retryable: rate limit / 429.
  if (status === 429 || /429|rate.?limit/i.test(message)) return true;
  // Retryable: timeout / stall.
  if (status === 408 || status === 504 || /timeout|timed out/i.test(message)) return true;
  // Retryable: overload / service unavailable.
  if (status === 503 || /overloaded|service unavailable/i.test(message)) return true;
  return false;
}

// Capped exponential backoff over the number of prior resumes (0 = first retry). Deterministic, no random
// sleep, so the unlimited loop never hammers Nvidia and delay grows with each resume.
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

function normalizeTimer(handle: unknown, scheduler: SchedulerLike | undefined): { cancel: () => void } {
  const cancel = () => {
    if (scheduler) { handle && typeof (handle as { cancel?: () => void }).cancel === "function" && (handle as { cancel: () => void }).cancel?.(); }
    else { globalThis.clearTimeout(handle as any); }
  };
  return { cancel };
}

export function createSupervisor(ctx: CtxLike, opts: {
  idleMin?: number;
  baseWaitMs?: number;
  maxWaitMs?: number;
  now?: () => number;
} = {}): { setup: () => Promise<() => Promise<void>> } {
  const idleMin = opts.idleMin ?? DEFAULT_IDLE_MIN;
  const idleMs = idleMin * 60_000;
  const now = opts.now ?? (() => Date.now());
  const scheduler = ctx.scheduler;
  const state: SupervisorState = {
    scheduled: new Map(),
    interrupted: new Set(),
    active: new Set(),
    lastActivity: new Map(),
    sessionInfo: new Map(),
    attempts: new Map(),
    retryAttempts: new Map(),
    watchdogInterrupting: new Set(),
  };
  const timers = new Map<string, { cancel: () => void }>();
  const disposables: Array<{ dispose?: () => void } | Promise<{ dispose?: () => void }>> = [];

  let log = (msg: string) => void 0;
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
    timers.set(key, normalizeTimer(handle, scheduler));
  }

  function markActivity(sessionID: string): void {
    state.lastActivity.set(sessionID, now());
  }

  function recordSessionInfo(sessionID: string, info: SessionInfo | null): void {
    if (info) state.sessionInfo.set(sessionID, info);
    else state.sessionInfo.delete(sessionID);
  }

  // One scheduled recovery per session: cancel any existing before scheduling another.
  function scheduleRecovery(sessionID: string, reason: string, error: StructuredError | null, attempt: number): void {
    cancelTimer(sessionID);
    state.scheduled.delete(sessionID);
    let waitMs = backoffMs(attempt, { baseMs: opts.baseWaitMs ?? DEFAULT_BASE_WAIT_MS, maxMs: opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS });
    // Provider retry-after wins when available (so the unlimited loop does not hammer Nvidia).
    if (error?.retryAfterMs && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) {
      waitMs = Math.max(waitMs, Number(error.retryAfterMs));
    }
    const onFire = () => {
      timers.delete(sessionID);
      state.scheduled.delete(sessionID);
      if (state.interrupted.has(sessionID)) return; // owner-initiated: do not resume
      ctx.session.prompt({ sessionID, text: "resume" }).catch(() => {});
    };
    setTimer(sessionID, onFire, waitMs);
    state.scheduled.set(sessionID, { sessionID, reason, attempt, waitMs });
    log(`session-supervisor: scheduled resume for ${sessionID} after ${waitMs} ms (${reason}, attempt ${attempt})`);
  }

  // Execution lifecycle (from ctx.event.subscribe):
  function onStarted(sessionID: string): void {
    state.active.add(sessionID);
    markActivity(sessionID);
    // Fetch model/agent for Nvidia scoping (best effort; fire and forget).
    void ctx.session.get({ sessionID }).then((info) => recordSessionInfo(sessionID, info)).catch(() => recordSessionInfo(sessionID, null));
  }
  function onSucceeded(sessionID: string): void {
    state.active.delete(sessionID);
    recordSessionInfo(sessionID, null);
    state.attempts.delete(sessionID);
    cancelTimer(sessionID);
    state.scheduled.delete(sessionID);
  }
  function onFailed(sessionID: string, error: StructuredError | null): void {
    state.active.delete(sessionID);
    const info = state.sessionInfo.get(sessionID);
    if (!info) return; // unknown session: not in scope (reconcile handles already-failed Nvidia sessions)
    if (!isNvidiaSession(info)) return; // non-Nvidia untouched
    if (!isRetryableFailure(error)) return; // non-retryable: terminal, never loop
    if (state.interrupted.has(sessionID)) return; // owner-initiated: do not resume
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
  // Retryable failures set event.decision={retry:true,delay,...} with growing delay and provider retry-after when present.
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
    event.decision = { retry: true, delay: waitMs, retryAfterMs: error.retryAfterMs ?? null, attempt: n };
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
  // ctx.session.list (paginated) and ctx.session.get({sessionID}). Gate on Session.Info.outcome === "failed";
  // skip active/succeeded/already-recovered sessions; never prompt busy/healthy sessions.
  async function reconcile(): Promise<void> {
    let page: { data: SessionInfo[]; cursor?: unknown } | null = null;
    try { page = await ctx.session.list(); } catch { return; }
    const sessions = Array.isArray(page?.data) ? page.data : [];
    for (const s of sessions) {
      if (!isNvidiaSession(s)) continue;
      if (state.interrupted.has(s.id)) continue;
      if (state.scheduled.has(s.id)) continue;
      if (state.active.has(s.id)) continue; // active sessions are driven by the event hooks
      if (s.outcome && s.outcome !== "failed") continue; // skip succeeded/interrupted/healthy
      let current: SessionInfo | null = null;
      try { current = await ctx.session.get({ sessionID: s.id }); } catch {}
      const info = current ?? s;
      recordSessionInfo(s.id, info);
      // outcome === "failed" and Nvidia: schedule recovery (attempt 0). A later failed event refines the error.
      scheduleRecovery(s.id, "reconciliation: failed Nvidia session", null, 0);
    }
  }

  const setup = async (): Promise<() => Promise<void>> => {
    // Fable policy for direct subagent calls (async registration).
    const fableReg = await (ctx.tool?.hook ? ctx.tool.hook("execute.before", (input: any) => {
      if (input?.tool !== "subagent") return undefined;
      const subagentType = input?.input?.subagent_type ?? input?.input?.agent;
      const model = input?.input?.model;
      const prompt = typeof input?.input?.prompt === "string" ? input.input.prompt : "";
      const decision = fableGate(subagentType, model, prompt);
      if (decision.allowed) return undefined;
      throw new Error(decision.reason); // clear denial in the gate branch; no blanket catch
    }) : undefined);
    if (fableReg) disposables.push(fableReg);

    // Retry hook for retryable Nvidia failures (async registration).
    const retryReg = await ctx.session.hook("retry", retryHandler, { providerID: "nvidia" });
    if (retryReg) disposables.push(retryReg);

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
            case "session.execution.failed": onFailed(String(sessionID), (data && typeof data === "object" ? (data as any).error : null)); break;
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

    const watchdog = startWatchdog();
    disposables.push(watchdog);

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
      state.watchdogInterrupting.clear();
    };
  };

  return { setup };
}

// Fable tool hook for direct `subagent` calls. OpenCode plugins register this on
// `ctx.tool.hook("execute.before", ...)`; it throws before execution when Fable is used without a
// deterministic exception. Registration is async (see createSupervisor).
export function fableToolHook(ctx: CtxLike): { dispose?: () => void } | void | Promise<{ dispose?: () => void }> {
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
