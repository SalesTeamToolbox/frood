import assert from "node:assert/strict";
import { test } from "node:test";
import {
  backoffMs,
  createSupervisor,
  fableGate,
  fableSeniorGuarded,
  fableUserRequested,
  fableToolHook,
  isFableModel,
  isNvidiaSession,
  isRetryableFailure,
  type CtxLike,
  type SessionInfo,
  type StructuredError,
  type V2Event,
} from "../supervisor.ts";

// ---------------------------------------------------------------------------
// fakes
// ---------------------------------------------------------------------------

// A controllable async iterable event stream, shaped like ctx.event.subscribe output.
class FakeEventStream implements AsyncIterableIterator<V2Event> {
  private queue: V2Event[] = [];
  private waiting: ((v: IteratorResult<V2Event>) => void) | null = null;
  private done = false;
  push(event: V2Event): void {
    if (this.waiting) { const w = this.waiting; this.waiting = null; w({ value: event, done: false }); }
    else this.queue.push(event);
  }
  end(): void { this.done = true; if (this.waiting) { const w = this.waiting; this.waiting = null; w({ value: undefined, done: true }); } }
  async next(): Promise<IteratorResult<V2Event>> {
    if (this.queue.length) return { value: this.queue.shift()!, done: false };
    if (this.done) return { value: undefined, done: true };
    return new Promise((res) => { this.waiting = res; });
  }
  [Symbol.asyncIterator](): AsyncIterableIterator<V2Event> { return this; }
}

function nvidiaSession(id: string): SessionInfo {
  return { id, agent: "worker-nvidia", model: { id: "nvidia/nemotron-3.5-super-vl-120b-a12b", providerID: "nvidia" }, outcome: "succeeded" };
}
function nonNvidiaSession(id: string): SessionInfo {
  return { id, agent: "worker", model: { id: "opencode-go/mimo-v2.6-flash", providerID: "opencode-go" }, outcome: "succeeded" };
}

// Injected scheduler for deterministic, sleep-free timer tests. Records each setTimeout's waitMs.
// Timers can be run by their waitMs (distinct in tests: watchdog=5000ms, recoveries=10/20/40/80ms).
function makeScheduler() {
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let id = 0;
  return {
    scheduler: {
      setTimeout: (fn: () => void, ms: number) => { const i = id++; timers.set(i, { fn, ms }); return { cancel: () => { timers.delete(i); } }; },
      clearTimeout: (h) => { h.cancel?.(); },
    },
    timers,
    runTimerByMs: (ms: number) => { for (const [i, t] of timers) { if (t.ms === ms) { timers.delete(i); t.fn(); return true; } } return false; },
    allMs: () => [...timers.values()].map((t) => t.ms),
    hasTimerMs: (ms: number) => [...timers.values()].some((t) => t.ms === ms),
    lastTimerId: () => (timers.size ? Math.max(...timers.keys()) : -1),
    timerMs: (i: number) => timers.get(i)?.ms,
  };
}

// Mutable clock for stall/watchdog tests.
function mutableNow(start: number) { let n = start; return { get: () => n, set: (v: number) => { n = v; } }; }

function makeCtx(opts: { now?: () => number; scheduler?: ReturnType<typeof makeScheduler>["scheduler"] } = {}): CtxLike & {
  stream: FakeEventStream;
  prompts: Array<{ sessionID: string; text: string }>;
  interrupts: Array<{ sessionID: string }>;
  gets: Array<{ sessionID: string }>;
  sessions: SessionInfo[];
  hookHandlers: Map<string, any>;
  flush: () => Promise<void>;
} {
  const stream = new FakeEventStream();
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const interrupts: Array<{ sessionID: string }> = [];
  const gets: Array<{ sessionID: string }> = [];
  const sessions: SessionInfo[] = [];
  const hookHandlers = new Map<string, any>();
  const now = opts.now ?? (() => Date.now());
  const flush = () => Promise.resolve();
  const ctx: CtxLike = {
    event: { subscribe: (_opts: { types: string[]; signal?: AbortSignal }) => { if (_opts.signal) _opts.signal.addEventListener("abort", () => stream.end()); return stream as unknown as AsyncIterableIterator<V2Event>; } },
    session: {
      hook: (event: string, handler: any, _opts?: any) => { hookHandlers.set(event, handler); return { dispose: () => { hookHandlers.delete(event); } }; },
      list: async () => ({ data: [...sessions], cursor: null }),
      get: async ({ sessionID }) => { gets.push({ sessionID }); return sessions.find((s) => s.id === sessionID) ?? null; },
      prompt: async (o) => { prompts.push({ sessionID: o.sessionID, text: o.text }); },
      interrupt: async (o) => { interrupts.push({ sessionID: o.sessionID }); return { interrupted: true }; },
    },
    tool: { hook: () => ({ dispose: () => {} }) },
    scheduler: opts.scheduler,
    log: () => {},
  };
  return { ctx, stream, prompts, interrupts, gets, sessions, hookHandlers, flush } as any;
}

async function push(stream: FakeEventStream, event: V2Event): Promise<void> {
  stream.push(event);
  // Flush enough microtasks for the async session.get + .then + event-loop processing to settle.
  for (let i = 0; i < 4; i++) await Promise.resolve();
}

function errorOf(opts: { type?: string; status?: number | null; message?: string; retryAfterMs?: number } = {}): StructuredError {
  return { type: opts.type ?? "provider.rate-limit", message: opts.message ?? "HTTP 429", status: opts.status ?? undefined, retryAfterMs: opts.retryAfterMs ?? undefined };
}

// Build a supervisor and drive it through the fake event stream.
async function build(opts: { now?: () => number; scheduler?: ReturnType<typeof makeScheduler>["scheduler"]; baseWaitMs?: number; maxWaitMs?: number; idleMin?: number; seedSessions?: SessionInfo[] } = {}) {
  const h = makeCtx({ now: opts.now, scheduler: opts.scheduler });
  if (opts.seedSessions) h.sessions.push(...opts.seedSessions);
  const sup = createSupervisor(h.ctx, { now: opts.now, baseWaitMs: opts.baseWaitMs, maxWaitMs: opts.maxWaitMs, idleMin: opts.idleMin });
  const teardown = await sup.setup();
  for (let i = 0; i < 4; i++) await h.flush();
  return { ...h, teardown } as any;
}

// ---------------------------------------------------------------------------
// unit predicates
// ---------------------------------------------------------------------------

test("isNvidiaSession: nvidia model/provider/agent", () => {
  assert.equal(isNvidiaSession(nvidiaSession("s1")), true);
  assert.equal(isNvidiaSession({ id: "s2", model: { providerID: "nvidia", id: "x" } }), true);
  assert.equal(isNvidiaSession({ id: "s3", agent: "critic-nvidia" }), true);
  assert.equal(isNvidiaSession(nonNvidiaSession("s4")), false);
  assert.equal(isNvidiaSession({ id: "s5", model: { providerID: "opencode-go", id: "deepseek" } }), false);
});

test("isRetryableFailure: retryable", () => {
  assert.equal(isRetryableFailure(errorOf({ status: 429 })), true);
  assert.equal(isRetryableFailure(errorOf({ status: 503 })), true);
  assert.equal(isRetryableFailure(errorOf({ status: 504 })), true);
  assert.equal(isRetryableFailure(errorOf({ message: "read ECONNRESET" })), true);
  assert.equal(isRetryableFailure(errorOf({ message: "timed out waiting" })), true);
  assert.equal(isRetryableFailure(errorOf({ message: "overloaded" })), true);
  assert.equal(isRetryableFailure(errorOf({ status: 429, retryAfterMs: 120_000 })), true);
});

test("isRetryableFailure: non-retryable / deterministic terminal", () => {
  assert.equal(isRetryableFailure(errorOf({ type: "provider.invalid-request", message: "bad request" })), false);
  assert.equal(isRetryableFailure(errorOf({ type: "provider.authentication", status: 401 })), false);
  assert.equal(isRetryableFailure(errorOf({ message: "not in your plan" })), false);
  assert.equal(isRetryableFailure(errorOf({ message: "model not found" })), false);
  assert.equal(isRetryableFailure(errorOf({ message: "forbidden" })), false);
  assert.equal(isRetryableFailure(errorOf({ status: 403 })), false);
  assert.equal(isRetryableFailure(""), false);
  // /5\d\d/ false positives: "exit 512" / "line 500" must not look like HTTP 5xx.
  assert.equal(isRetryableFailure(errorOf({ message: "process exited with code 512" })), false);
  assert.equal(isRetryableFailure(errorOf({ message: "see line 500 of the file" })), false);
});

test("backoffMs: grows exponentially and is capped", () => {
  assert.equal(backoffMs(0), 30_000);
  assert.equal(backoffMs(1), 60_000);
  assert.equal(backoffMs(2), 120_000);
  assert.equal(backoffMs(10), 5 * 60_000);
  assert.equal(backoffMs(0, { baseMs: 10, maxMs: 1000 }), 10);
  assert.equal(backoffMs(5, { baseMs: 10, maxMs: 100 }), 100);
});

// ---------------------------------------------------------------------------
// fable predicates
// ---------------------------------------------------------------------------

test("isFableModel: exact fable and anthropic/claude-fable strings", () => {
  assert.equal(isFableModel("fable"), true);
  assert.equal(isFableModel("anthropic/claude-fable-3-7"), true);
  assert.equal(isFableModel("claude-fable"), true);
  assert.equal(isFableModel("opus"), false);
  assert.equal(isFableModel("sonnet"), false);
  assert.equal(isFableModel(undefined), false);
});

test("fableUserRequested / fableSeniorGuarded / fableGate", () => {
  assert.equal(fableUserRequested("FABLE: user-requested please use fable"), true);
  assert.equal(fableUserRequested("FABLE: user-requested"), false);
  assert.equal(fableUserRequested(""), false);
  assert.equal(fableSeniorGuarded("senior", "PACE_GATE: guarded billing.py"), true);
  assert.equal(fableSeniorGuarded("critic", "PACE_GATE: guarded x"), false);
  assert.equal(fableSeniorGuarded("senior", "no marker"), false);
  assert.equal(fableGate("worker", "opus", "hi").allowed, true);
  assert.equal(fableGate("worker", "fable", "hi").allowed, false);
  assert.equal(fableGate("senior", "fable", "PACE_GATE: guarded billing.py").allowed, true);
  assert.equal(fableGate("worker", "fable", "FABLE: user-requested deep dive").allowed, true);
  assert.equal(fableGate("general-purpose", "anthropic/claude-fable-3-7", "hi").allowed, false);
  assert.equal(fableGate("critic", "anthropic/claude-fable-3-7", "FABLE: user-requested review").allowed, true);
});

// ---------------------------------------------------------------------------
// fableToolHook: clear denial, no blanket catch, handles OpenCode fable model strings
// ---------------------------------------------------------------------------

test("fableToolHook: fable subagent denied with a clear Error (not raw input)", async () => {
  const hookHandlers = new Map<string, any>();
  const tool = { hook: (event: string, handler: any) => { if (event === "execute.before") hookHandlers.set("execute.before", handler); return { dispose: () => {} }; } };
  fableToolHook({ tool } as unknown as CtxLike);
  const handler = hookHandlers.get("execute.before");
  assert.ok(handler, "execute.before hook registered");
  let thrown: unknown = null;
  try { await handler({ tool: "subagent", input: { subagent_type: "worker", model: "fable", prompt: "review" } }); }
  catch (e) { thrown = e; }
  assert.ok(thrown instanceof Error, "expected a clear Error, got " + String(thrown));
  assert.ok(String((thrown as Error).message).includes("Fable is denied by default"), String(thrown));
});

test("fableToolHook: senior+guarded and user-requested fable allowed; non-subagent passes", async () => {
  const hookHandlers = new Map<string, any>();
  const tool = { hook: (event: string, handler: any) => { if (event === "execute.before") hookHandlers.set("execute.before", handler); return { dispose: () => {} }; } };
  fableToolHook({ tool } as unknown as CtxLike);
  const handler = hookHandlers.get("execute.before");
  assert.equal(await handler({ tool: "subagent", input: { subagent_type: "senior", model: "fable", prompt: "PACE_GATE: guarded billing.py" } }), undefined);
  assert.equal(await handler({ tool: "subagent", input: { subagent_type: "worker", model: "anthropic/claude-fable-3-7", prompt: "FABLE: user-requested deep dive" } }), undefined);
  assert.equal(await handler({ tool: "read", input: { path: "/x" } }), undefined);
});

// ---------------------------------------------------------------------------
// supervisor: retry-hook sets event.decision with growing delay and provider retry-after
// ---------------------------------------------------------------------------

test("supervisor: retry hook sets event.decision with growing delay and provider retry-after", async () => {
  const h = await build({ baseWaitMs: 10, maxWaitMs: 1000 });
  const handler = h.hookHandlers.get("retry");
  assert.ok(handler, "retry hook registered");
  const sid = "ses_nv";
  // First retry (attempt 1): backoff base 10ms, retryAfterMs 1000 wins -> delay 1000.
  const ev1: any = { data: { sessionID: sid, error: errorOf({ status: 429, retryAfterMs: 1000 }), attempt: 1 } };
  handler(ev1);
  assert.equal(ev1.decision.retry, true);
  assert.equal(ev1.decision.delay, 1000);
  assert.equal(ev1.decision.retryAfterMs, 1000);
  assert.equal(ev1.decision.attempt, 1);
  // Second retry (attempt 2): backoff 20ms, no retry-after -> delay 20.
  const ev2: any = { data: { sessionID: sid, error: errorOf({ status: 503 }), attempt: 2 } };
  handler(ev2);
  assert.equal(ev2.decision.retry, true);
  assert.equal(ev2.decision.delay, 20);
  assert.equal(ev2.decision.retryAfterMs, null);
  // Non-retryable: no decision set.
  const ev3: any = { data: { sessionID: sid, error: errorOf({ type: "provider.invalid-request", status: 400 }), attempt: 3 } };
  handler(ev3);
  assert.equal(ev3.decision, undefined);
  await h.teardown();
});

// ---------------------------------------------------------------------------
// supervisor: >3 retryable Nvidia failures then success
//    >=4 recoveries, same session once established, no fallback, exit-0-equivalent,
//    nondecreasing/growing waitMs
// ---------------------------------------------------------------------------

test("supervisor: 4 retryable Nvidia failures schedule 4 same-session resumes, backoff grows, success cancels", async () => {
  const sched = makeScheduler();
  const sid = "ses_nv";
  const h = await build({ scheduler: sched.scheduler, baseWaitMs: 10, maxWaitMs: 1000, now: () => 1000, seedSessions: [nvidiaSession(sid)] });
  await push(h.stream, { type: "session.execution.started", data: { sessionID: sid } });
  // session.get returns the seeded Nvidia session, populating sessionInfo for Nvidia scoping.
  await h.ctx.session.get({ sessionID: sid });
  // Only the watchdog timer (5000ms) exists before any failure; no recovery timer yet.
  assert.ok(!sched.hasTimerMs(10), "no recovery timer before a failure");

  const expectWaitMs = (n: number) => assert.equal(sched.timerMs(sched.lastTimerId()), n, `expected waitMs ${n}, got ${sched.timerMs(sched.lastTimerId())}`);

  // Failure 1 (attempt 0): schedules recovery, waitMs 10.
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 429, message: "HTTP 429" }), attempt: 0 } });
  assert.ok(sched.hasTimerMs(10));
  expectWaitMs(10);
  // Run the recovery timer (10ms) -> resumed run prompts "resume" once on the same session.
  assert.ok(sched.runTimerByMs(10));
  assert.equal(h.prompts.length, 1);
  assert.equal(h.prompts[0].sessionID, sid);
  assert.equal(h.prompts[0].text, "resume");

  // Failure 2 (attempt 1): dedup cancels old timer, new waitMs 20.
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 503, message: "overloaded" }), attempt: 1 } });
  assert.ok(sched.hasTimerMs(20));
  assert.ok(!sched.hasTimerMs(10), "old recovery timer cancelled by dedup");
  expectWaitMs(20);
  assert.ok(sched.runTimerByMs(20));
  assert.equal(h.prompts.length, 2);

  // Failure 3 (attempt 2): waitMs 40.
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 429, message: "HTTP 429" }), attempt: 2 } });
  assert.ok(sched.hasTimerMs(40));
  assert.ok(!sched.hasTimerMs(20));
  expectWaitMs(40);
  assert.ok(sched.runTimerByMs(40));
  assert.equal(h.prompts.length, 3);

  // Failure 4 (attempt 3): waitMs 80. No fallback hop ever occurs (only sid prompts).
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 504, message: "timed out" }), attempt: 3 } });
  assert.ok(sched.hasTimerMs(80));
  assert.ok(!sched.hasTimerMs(40));
  expectWaitMs(80);
  assert.ok(sched.runTimerByMs(80));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h.prompts.length, 4, ">=4 recoveries (4 here)");
  for (const p of h.prompts) {
    assert.equal(p.sessionID, sid, "every resume on the same session once established");
    assert.equal(p.text, "resume");
  }
  assert.equal(h.interrupts.length, 0, "no watchdog/owner interrupt in this path");
  // Backoff is nondecreasing/growing: 10, 20, 40, 80.
  const waits = [10, 20, 40, 80];
  for (let i = 0; i < waits.length - 1; i++) assert.ok(waits[i] <= waits[i + 1]);

  // Success cancels pending recovery and ends cleanly (exit-0 equivalent: no escalation).
  await push(h.stream, { type: "session.execution.succeeded", data: { sessionID: sid } });
  assert.ok(!sched.hasTimerMs(80), "success cancels pending recovery");
  assert.equal(h.interrupts.length, 0);
  await h.teardown();
});

test("supervisor: non-retryable failure is terminal — one attempt, no loop, no fallback", async () => {
  const sched = makeScheduler();
  const sid = "ses_bad";
  const h = await build({ scheduler: sched.scheduler, baseWaitMs: 10, now: () => 1000, seedSessions: [nvidiaSession(sid)] });
  await push(h.stream, { type: "session.execution.started", data: { sessionID: sid } });
  // session.get returns the seeded session; the error is deterministic so no recovery is scheduled.
  await h.ctx.session.get({ sessionID: sid });
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ type: "provider.invalid-request", status: 400, message: "invalid request" }), attempt: 0 } });
  assert.ok(!sched.hasTimerMs(10), "non-retryable failure schedules no recovery");
  assert.equal(h.prompts.length, 0, "no resume prompt");
  await h.teardown();
});

test("supervisor: non-Nvidia session untouched by retryable failures", async () => {
  const sched = makeScheduler();
  const sid = "ses_worker";
  const h = await build({ scheduler: sched.scheduler, baseWaitMs: 10, now: () => 1000, seedSessions: [nonNvidiaSession(sid)] });
  await push(h.stream, { type: "session.execution.started", data: { sessionID: sid } });
  // session.get returns the seeded non-Nvidia session; retryable failures must not recover it.
  await h.ctx.session.get({ sessionID: sid });
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 429, message: "HTTP 429" }), attempt: 0 } });
  assert.ok(!sched.hasTimerMs(10), "non-Nvidia failure schedules no recovery");
  assert.equal(h.prompts.length, 0, "no resume prompt");
  await h.teardown();
});

// ---------------------------------------------------------------------------
// supervisor: watchdog interrupt + same-session resume on stall
// ---------------------------------------------------------------------------

test("supervisor: watchdog interrupts a stalled Nvidia session then schedules same-session resume", async () => {
  const clock = mutableNow(1000);
  const sched = makeScheduler();
  const sid = "ses_stall";
  const h = await build({ scheduler: sched.scheduler, now: clock.get, baseWaitMs: 10, maxWaitMs: 1000, idleMin: 6, seedSessions: [nvidiaSession(sid)] } as any);
  await push(h.stream, { type: "session.execution.started", data: { sessionID: sid } });
  // session.get returns the seeded session, populating sessionInfo for Nvidia scoping.
  await h.ctx.session.get({ sessionID: sid });
  assert.equal(h.interrupts.length, 0, "no interrupt while healthy");
  assert.equal(h.prompts.length, 0);

  // Advance the clock past the 6-min idle threshold while the session stays silent.
  clock.set(1000 + 7 * 60_000);
  // Run the watchdog timer (5000ms): interrupts the stalled Nvidia session and schedules a resume.
  assert.ok(sched.runTimerByMs(5000), "watchdog timer should exist");
  // The watchdog tick is async (it awaits interrupt), so flush before asserting the scheduled resume.
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h.interrupts.length, 1, "watchdog interrupted the stalled Nvidia session");
  assert.equal(h.interrupts[0].sessionID, sid);
  assert.ok(sched.hasTimerMs(10), "watchdog scheduled a same-session recovery (10ms)");
  // Run the recovery timer -> resume prompt on the same session.
  assert.ok(sched.runTimerByMs(10));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h.prompts.length, 1);
  assert.equal(h.prompts[0].sessionID, sid);
  assert.equal(h.prompts[0].text, "resume");
  await h.teardown();
});

// ---------------------------------------------------------------------------
// supervisor: reconcile recovers already-failed Nvidia sessions, skips healthy/succeeded/non-Nvidia
// ---------------------------------------------------------------------------

test("supervisor: reconcile schedules recovery for failed Nvidia sessions only", async () => {
  const sched = makeScheduler();
  const h = await build({ scheduler: sched.scheduler, baseWaitMs: 10, now: () => 1000, seedSessions: [
    { ...nvidiaSession("ses_old"), outcome: "failed" },
    { ...nvidiaSession("ses_healthy"), outcome: "succeeded" },
    { ...nonNvidiaSession("ses_bad"), outcome: "failed" },
  ] } as any);
  // Reconcile ran at setup; only the failed Nvidia session gets a recovery timer (watchdog is 5000ms).
  assert.ok(sched.hasTimerMs(10), "reconcile schedules the failed Nvidia session (10ms)");
  assert.ok(!sched.hasTimerMs(20) && !sched.hasTimerMs(40) && !sched.hasTimerMs(80), "no extra recovery timers");
  assert.ok(sched.runTimerByMs(10));
  assert.equal(h.prompts.length, 1);
  assert.equal(h.prompts[0].sessionID, "ses_old");
  assert.equal(h.prompts[0].text, "resume");
  await h.teardown();
});

// ---------------------------------------------------------------------------
// supervisor: owner interrupt prevents resume (distinguished from watchdog)
// ---------------------------------------------------------------------------

test("supervisor: owner interrupt prevents resume", async () => {
  const sched = makeScheduler();
  const sid = "ses_nv";
  const h = await build({ scheduler: sched.scheduler, baseWaitMs: 10, now: () => 1000, seedSessions: [nvidiaSession(sid)] } as any);
  await push(h.stream, { type: "session.execution.started", data: { sessionID: sid } });
  // session.get returns the seeded session, populating sessionInfo for Nvidia scoping.
  await h.ctx.session.get({ sessionID: sid });
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 429 }), attempt: 0 } });
  assert.ok(sched.hasTimerMs(10), "recovery scheduled after failure");
  // Owner interrupt (reason "user") marks the session; the pending timer must not prompt.
  await push(h.stream, { type: "session.execution.interrupted", data: { sessionID: sid, reason: "user" } });
  assert.ok(sched.runTimerByMs(10));
  assert.equal(h.prompts.length, 0, "owner interrupt blocks resume");
  await h.teardown();
});
