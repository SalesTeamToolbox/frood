import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { afterEach } from "node:test";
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
  return { id, agent: "worker-nvidia", model: { id: "nvidia/nemotron-3.5-super-vl-120b-a12b", providerID: "nvidia" } };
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
      clearTimeout: (h: { cancel?: () => void }) => { h.cancel?.(); },
    },
    timers,
    runTimerByMs: async (ms: number) => {
      for (const [i, t] of timers) {
        if (t.ms === ms) {
          timers.delete(i);
          await t.fn();
          return true;
        }
      }
      return false;
    },
    allMs: () => [...timers.values()].map((t) => t.ms),
    hasTimerMs: (ms: number) => [...timers.values()].some((t) => t.ms === ms),
    lastTimerId: () => (timers.size ? Math.max(...timers.keys()) : -1),
    timerMs: (i: number) => timers.get(i)?.ms,
  };
}

// Mutable clock for stall/watchdog tests.
function mutableNow(start: number) { let n = start; return { get: () => n, set: (v: number) => { n = v; } }; }

type CtxOpts = {
  now?: () => number;
  scheduler?: ReturnType<typeof makeScheduler>["scheduler"];
  contexts?: Map<string, Array<Record<string, unknown>>>;
  listBare?: boolean;            // ctx.session.list returns a bare Session.Info[] (one real V2 shape)
  getGate?: Promise<void>;       // get() waits for this before resolving (delayed-get race tests)
  hookRejects?: boolean;         // ctx.session.hook("retry", ...) rejects
  toolHookRejects?: boolean;     // ctx.tool.hook("execute.before", ...) rejects
  subscribeThrows?: boolean;     // ctx.event.subscribe throws
  promptRejections?: number;     // the first N prompt calls reject (busy/owner-resumed)
  lockDir?: string;
  reconcileWindowMs?: number;
  contextUnsupported?: boolean;  // session.context returns an unsupported value, never a transcript
};

function makeCtx(opts: CtxOpts = {}): CtxLike & {
  ctx: CtxLike;
  stream: FakeEventStream;
  prompts: Array<{ sessionID: string; text: string }>;
  interrupts: Array<{ sessionID: string }>;
  gets: Array<{ sessionID: string }>;
  sessions: SessionInfo[];
  hookHandlers: Map<string, any>;
  contexts: Map<string, Array<Record<string, unknown>>>;
  logs: string[];
  flush: () => Promise<void>;
} {
  const stream = new FakeEventStream();
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const interrupts: Array<{ sessionID: string }> = [];
  const gets: Array<{ sessionID: string }> = [];
  const sessions: SessionInfo[] = [];
  const hookHandlers = new Map<string, any>();
  const contexts = opts.contexts ?? new Map<string, Array<Record<string, unknown>>>();
  const logs: string[] = [];
  let promptRejections = opts.promptRejections ?? 0;
  const now = opts.now ?? (() => Date.now());
  const flush = () => Promise.resolve();
  const ctx: CtxLike = {
    event: {
      subscribe: (_opts: { types: string[]; signal?: AbortSignal }) => {
        if (opts.subscribeThrows) throw new Error("event stream unavailable");
        if (_opts.signal) _opts.signal.addEventListener("abort", () => stream.end());
        return stream as unknown as AsyncIterableIterator<V2Event>;
      },
    },
    session: {
      hook: (event: string, handler: any, _opts?: any) => {
        if (opts.hookRejects) throw new Error("hook registration unavailable");
        hookHandlers.set(event, handler);
        return Promise.resolve({ dispose: () => { hookHandlers.delete(event); } });
      },
      list: async () => (opts.listBare ? [...sessions] : { data: [...sessions], cursor: null }),
      get: async ({ sessionID }) => {
        gets.push({ sessionID });
        if (opts.getGate) await opts.getGate;
        return sessions.find((s) => s.id === sessionID) ?? null;
      },
      context: async ({ sessionID }) => (opts.contextUnsupported ? null : (contexts.get(sessionID) ?? [])) as any,
      prompt: async (o) => {
        if (promptRejections > 0) { promptRejections--; throw new Error("session is busy"); }
        prompts.push({ sessionID: o.sessionID, text: o.text });
      },
      interrupt: async (o) => { interrupts.push({ sessionID: o.sessionID }); return { interrupted: true }; },
    },
    tool: {
      hook: () => {
        if (opts.toolHookRejects) throw new Error("tool hook registration unavailable");
        return { dispose: () => {} };
      },
    },
    scheduler: opts.scheduler,
    log: (m: string) => { logs.push(m); },
  };
  return { ctx, stream, prompts, interrupts, gets, sessions, hookHandlers, contexts, logs, flush } as any;
}

async function push(stream: FakeEventStream, event: V2Event): Promise<void> {
  stream.push(event);
  // Flush enough microtasks for the async session.get + .then + event-loop processing to settle.
  // Tests run concurrently and share the microtask queue, so flush generously.
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

function errorOf(opts: { type?: string; status?: number | null; message?: string; retryAfterMs?: number } = {}): StructuredError {
  return { type: opts.type ?? "provider.rate-limit", message: opts.message ?? "HTTP 429", status: opts.status ?? undefined, retryAfterMs: opts.retryAfterMs ?? undefined };
}

// Build a supervisor and drive it through the fake event stream.
// Teardowns registered by build() and always run by afterEach, so a failing assertion can never leave a
// real 5s/30s interval running and hang the test file.
const pendingTeardowns = new Set<() => Promise<void>>();
afterEach(async () => {
  for (const t of pendingTeardowns) { try { await t(); } catch {} }
  pendingTeardowns.clear();
});

async function build(opts: CtxOpts & { baseWaitMs?: number; maxWaitMs?: number; idleMin?: number; seedSessions?: SessionInfo[] } = {}) {
  const h = makeCtx(opts);
  if (opts.seedSessions) h.sessions.push(...opts.seedSessions);
  // Isolate prompt locks per build unless the test shares one explicitly: admission markers persist
  // by design and would otherwise leak across tests reusing session ids via the real lock dir.
  const ownLockDir = opts.lockDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-lock-"));
  const sup = createSupervisor(h.ctx, { now: opts.now, baseWaitMs: opts.baseWaitMs, maxWaitMs: opts.maxWaitMs, idleMin: opts.idleMin, lockDir: ownLockDir, reconcileWindowMs: opts.reconcileWindowMs });
  const rawTeardown = await sup.setup();
  let done = false;
  const teardown = async (): Promise<void> => {
    if (done) return;
    done = true;
    pendingTeardowns.delete(teardown);
    await rawTeardown();
    if (!opts.lockDir) { try { fs.rmSync(ownLockDir, { recursive: true, force: true }); } catch {} }
  };
  pendingTeardowns.add(teardown);
  // Flush enough microtasks for setup-time reconciliation and hook registrations to complete.
  for (let i = 0; i < 500; i++) await h.flush();
  return { ...h, teardown } as any;
}
const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

// Run a timer and flush microtasks so async onFire (prompt, dedup, etc.) completes before assertions.
async function runTimer(sched: ReturnType<typeof makeScheduler>, ms: number) {
  await sched.runTimerByMs(ms);
  // Flush many microtasks so async onFire (prompt, dedup, etc.) completes before assertions.
  // Tests run concurrently and share the microtask queue, so flush generously.
  for (let i = 0; i < 100; i++) await Promise.resolve();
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
  // Structured retryable types are retryable even when status is absent (item 12).
  assert.equal(isRetryableFailure(errorOf({ type: "provider.error", message: "Internal Server Error", status: null })), true);
  assert.equal(isRetryableFailure(errorOf({ type: "provider.dropped", message: "stream dropped", status: null })), true);
  assert.equal(isRetryableFailure(errorOf({ type: "provider.timeout", message: "no first token", status: null })), true);
  assert.equal(isRetryableFailure(errorOf({ type: "provider.unavailable", message: "gone", status: null })), true);
  assert.equal(isRetryableFailure(errorOf({ type: "provider.overloaded", message: "busy", status: null })), true);
  assert.equal(isRetryableFailure(errorOf({ type: "provider.rate-limit", message: "429", status: null })), true);
  // A terminal type still wins over a provider.error-shell: no retry on deterministic config errors.
  assert.equal(isRetryableFailure(errorOf({ type: "provider.invalid-request", message: "Internal Server Error" })), false);
  assert.equal(isRetryableFailure(errorOf({ type: "provider.error", message: "not in your plan" })), false);
});

test("isRetryableFailure: non-retryable / deterministic terminal", () => {
  assert.equal(isRetryableFailure(errorOf({ type: "provider.invalid-request", message: "bad request" })), false);
  assert.equal(isRetryableFailure(errorOf({ type: "provider.authentication", status: 401 })), false);
  assert.equal(isRetryableFailure(errorOf({ message: "not in your plan" })), false);
  assert.equal(isRetryableFailure(errorOf({ message: "model not found" })), false);
  assert.equal(isRetryableFailure(errorOf({ message: "forbidden" })), false);
  assert.equal(isRetryableFailure(errorOf({ status: 403 })), false);
  assert.equal(isRetryableFailure(""), false);
  // /5\d\d/ false positives: "exit 512" / "line 500" must not look like HTTP 5xx. Use a neutral type so the
  // message heuristic is what is under test (a retryable provider.* type is retryable by design, item 12).
  assert.equal(isRetryableFailure(errorOf({ type: "", message: "process exited with code 512" })), false);
  assert.equal(isRetryableFailure(errorOf({ type: "", message: "see line 500 of the file" })), false);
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
  // Exact V2 RetryDecision shape: {retry, delay} only — no extra retryAfterMs/attempt fields.
  assert.deepEqual(ev1.decision, { retry: true, delay: 1000 });
  // Second retry (attempt 2): backoff 20ms, no retry-after -> delay 20.
  const ev2: any = { data: { sessionID: sid, error: errorOf({ status: 503 }), attempt: 2 } };
  handler(ev2);
  assert.deepEqual(ev2.decision, { retry: true, delay: 20 });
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
  const h = await build({ scheduler: sched.scheduler, baseWaitMs: 10, maxWaitMs: 1000, now: () => 1000, seedSessions: [{ ...nvidiaSession(sid), outcome: "failed" }] });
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
  await runTimer(sched, 10);
  assert.equal(h.prompts.length, 1);
  assert.equal(h.prompts[0].sessionID, sid);
  assert.equal(h.prompts[0].text, "resume");

  // Failure 2 (attempt 1): dedup cancels old timer, new waitMs 20.
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 503, message: "overloaded" }), attempt: 1 } });
  assert.ok(sched.hasTimerMs(20));
  assert.ok(!sched.hasTimerMs(10), "old recovery timer cancelled by dedup");
  expectWaitMs(20);
  await runTimer(sched, 20);
  assert.equal(h.prompts.length, 2);

  // Failure 3 (attempt 2): waitMs 40.
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 429, message: "HTTP 429" }), attempt: 2 } });
  assert.ok(sched.hasTimerMs(40));
  assert.ok(!sched.hasTimerMs(20));
  expectWaitMs(40);
  await runTimer(sched, 40);
  assert.equal(h.prompts.length, 3);

  // Failure 4 (attempt 3): waitMs 80. No fallback hop ever occurs (only sid prompts).
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 504, message: "timed out" }), attempt: 3 } });
  assert.ok(sched.hasTimerMs(80));
  assert.ok(!sched.hasTimerMs(40));
  expectWaitMs(80);
  await runTimer(sched, 80);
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

// The test runner itself may be a descendant of a headless worker.
function setHeadless(t: import("node:test").TestContext, marked: boolean) {
  const saved = process.env.ORCH_HEADLESS_OPENCODE;
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_HEADLESS_OPENCODE;
    else process.env.ORCH_HEADLESS_OPENCODE = saved;
  });
  if (marked) process.env.ORCH_HEADLESS_OPENCODE = "1";
  else delete process.env.ORCH_HEADLESS_OPENCODE;
}

for (const marked of [true, false]) {
  test(`supervisor: 400s silent Nvidia shell in ${marked ? "headless" : "interactive"} OpenCode`, async (t) => {
    setHeadless(t, marked);
    const clock = mutableNow(1000);
    const sched = makeScheduler();
    const sessionID = "ses_suite_wait";
    const h = await build({ scheduler: sched.scheduler, now: clock.get, idleMin: 6, seedSessions: [nvidiaSession(sessionID)] });
    await push(h.stream, { type: "session.execution.started", data: { sessionID } });
    await push(h.stream, { type: "session.tool.called", data: { sessionID, tool: "shell" } });
    clock.set(clock.get() + 400_000);
    await runTimer(sched, 5000);
    assert.equal(h.interrupts.length, marked ? 0 : 1);
  });
}

test("supervisor: watchdog interrupts a stalled Nvidia session then schedules same-session resume", async (t) => {
  setHeadless(t, false);
  const clock = mutableNow(1000);
  const sched = makeScheduler();
  const sid = "ses_stall";
  const h = await build({ scheduler: sched.scheduler, now: clock.get, baseWaitMs: 10, maxWaitMs: 1000, idleMin: 6, seedSessions: [{ ...nvidiaSession(sid), outcome: "failed" }] } as any);
  await push(h.stream, { type: "session.execution.started", data: { sessionID: sid } });
  // session.get returns the seeded session, populating sessionInfo for Nvidia scoping.
  await h.ctx.session.get({ sessionID: sid });
  assert.equal(h.interrupts.length, 0, "no interrupt while healthy");
  assert.equal(h.prompts.length, 0);

  // Advance the clock past the 6-min idle threshold while the session stays silent.
  clock.set(1000 + 7 * 60_000);
  // Run the watchdog timer (5000ms): interrupts the stalled Nvidia session and schedules a resume.
  await runTimer(sched, 5000);
  assert.equal(h.interrupts.length, 1, "watchdog interrupted the stalled Nvidia session");
  assert.equal(h.interrupts[0].sessionID, sid);
  assert.ok(sched.hasTimerMs(10), "watchdog scheduled a same-session recovery (10ms)");
  // Run the recovery timer -> resume prompt on the same session.
  await runTimer(sched, 10);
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
  const contexts = new Map<string, Array<Record<string, unknown>>>([
    ["ses_old", [{ type: "idle", outcome: "failed", error: errorOf({ type: "provider.rate-limit", status: 429, message: "HTTP 429" }) }]],
    ["ses_healthy", [{ type: "idle", outcome: "succeeded" }]],
    ["ses_bad", [{ type: "idle", outcome: "failed", error: errorOf({ status: 429 }) }]],
  ]);
  const h = await build({ scheduler: sched.scheduler, baseWaitMs: 10, now: () => 1000, contexts, seedSessions: [
    { ...nvidiaSession("ses_old"), outcome: "failed" },
    { ...nvidiaSession("ses_healthy"), outcome: "succeeded" },
    { ...nonNvidiaSession("ses_bad"), outcome: "failed" },
  ] } as any);
  // Reconcile ran at setup; only the failed Nvidia session gets a recovery timer (watchdog is 5000ms).
  assert.ok(sched.hasTimerMs(10), "reconcile schedules the failed Nvidia session (10ms)");
  assert.ok(!sched.hasTimerMs(20) && !sched.hasTimerMs(40) && !sched.hasTimerMs(80), "no extra recovery timers");
  await runTimer(sched, 10);
  assert.equal(h.prompts.length, 1);
  assert.equal(h.prompts[0].sessionID, "ses_old");
  assert.equal(h.prompts[0].text, "resume");
  // The per-session attempt counter grew on the reconciliation schedule: a later failure resumes at
  // attempt 1 (waitMs 20), never back at the flat attempt 0.
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: "ses_old", error: errorOf({ status: 503, message: "overloaded" }), attempt: 0 } });
  assert.ok(sched.hasTimerMs(20), "attempts grow from the reconciliation schedule (10 -> 20)");
  await h.teardown();
});

test("supervisor: reconcile fails safe — bare list, no evidence, terminal, busy, never-run, interrupted", async () => {
  const sched = makeScheduler();
  const contexts = new Map<string, Array<Record<string, unknown>>>([
    ["ses_ok", [{ type: "idle", outcome: "failed", error: errorOf({ status: 429 }) }]],
    ["ses_terminal", [{ type: "idle", outcome: "failed", error: errorOf({ type: "provider.invalid-request", status: 400, message: "invalid request" }) }]],
    // ses_unknown has no context evidence at all: must be skipped (never resume an unknown failure).
    ["ses_non_nvidia", [{ type: "idle", outcome: "failed", error: errorOf({ status: 429 }) }]],
  ]);
  const h = await build({
    scheduler: sched.scheduler,
    baseWaitMs: 10,
    now: () => 1000,
    contexts,
    listBare: true,
    seedSessions: [
      { ...nvidiaSession("ses_ok"), outcome: "failed" },
      { ...nvidiaSession("ses_unknown"), outcome: "failed" },
      { ...nvidiaSession("ses_terminal"), outcome: "failed" },
      { ...nvidiaSession("ses_busy"), outcome: "failed", time: { busy: 200, idle: 100 } },
      { ...nvidiaSession("ses_never_run") },
      { ...nvidiaSession("ses_interrupted"), outcome: "interrupted" },
      { ...nvidiaSession("ses_succeeded"), outcome: "succeeded" },
      { ...nonNvidiaSession("ses_non_nvidia"), outcome: "failed" },
    ],
  } as any);
  assert.ok(sched.hasTimerMs(10), "only the provably retryable failed Nvidia session is scheduled");
  assert.ok(!sched.hasTimerMs(20) && !sched.hasTimerMs(40), "no other recovery timers");
  await runTimer(sched, 10);
  assert.equal(h.prompts.length, 1);
  assert.equal(h.prompts[0].sessionID, "ses_ok", "just the one provable session is resumed");
  await h.teardown();
});

test("supervisor: a busy session is never prompted — recovery reschedules instead", async () => {
  const sched = makeScheduler();
  const sid = "ses_busy";
  const h = await build({
    scheduler: sched.scheduler,
    baseWaitMs: 10,
    now: () => 1000,
    seedSessions: [{ ...nvidiaSession(sid), time: { busy: 200, idle: 100 } }],
  } as any);
  await push(h.stream, { type: "session.execution.started", data: { sessionID: sid } });
  await h.ctx.session.get({ sessionID: sid });
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 429 }), attempt: 0 } });
  assert.ok(sched.hasTimerMs(10), "recovery scheduled after the failure");
  await runTimer(sched, 10);
  await sleep(0);
  assert.equal(h.prompts.length, 0, "a busy session is never prompted");
  assert.ok(sched.hasTimerMs(20), "recovery is rescheduled with the next growing backoff");
  await h.teardown();
});

test("supervisor: a rejected prompt is rescheduled on the same session, never dropped", async () => {
  const sched = makeScheduler();
  const sid = "ses_reject";
  const h = await build({ scheduler: sched.scheduler, baseWaitMs: 10, now: () => 1000, promptRejections: 1, seedSessions: [nvidiaSession(sid)] });
  await push(h.stream, { type: "session.execution.started", data: { sessionID: sid } });
  await h.ctx.session.get({ sessionID: sid });
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 429 }), attempt: 0 } });
  await runTimer(sched, 10);
  await sleep(0);
  assert.equal(h.prompts.length, 0, "the rejected prompt did not land");
  assert.ok(sched.hasTimerMs(20), "recovery rescheduled with the next backoff");
  await runTimer(sched, 20);
  await sleep(0);
  assert.equal(h.prompts.length, 1, "the retry prompted the same session");
  assert.equal(h.prompts[0].sessionID, sid);
  await h.teardown();
});

test("supervisor: immediate started -> failed with a delayed get is not dropped (race)", async () => {
  const sched = makeScheduler();
  const sid = "ses_race";
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const h = await build({ scheduler: sched.scheduler, baseWaitMs: 10, now: () => 1000, getGate: gate, seedSessions: [{ ...nvidiaSession(sid), outcome: "failed" }] });
  // started and failed land back-to-back while session.get is still pending (the old bug dropped recovery).
  h.stream.push({ type: "session.execution.started", data: { sessionID: sid } });
  h.stream.push({ type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 429 }), attempt: 0 } });
  await sleep(0);
  assert.ok(!sched.hasTimerMs(10), "no recovery while the get is still pending");
  release();
  await sleep(0);
  await sleep(0);
  assert.ok(sched.hasTimerMs(10), "the failed event resolves the session info itself and schedules recovery");
  await h.teardown();
});

test("supervisor: real global timers resume a failed Nvidia session and teardown clears them", async () => {
  const sid = "ses_real";
  const h = await build({ baseWaitMs: 10, maxWaitMs: 40, seedSessions: [{ ...nvidiaSession(sid), outcome: "failed" }] }); // no scheduler: real timers
  try {
    await push(h.stream, { type: "session.execution.started", data: { sessionID: sid } });
    await h.ctx.session.get({ sessionID: sid });
    await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 429 }), attempt: 0 } });
    await sleep(80);
    assert.equal(h.prompts.length, 1, "the real global recovery timer fired");
    assert.equal(h.prompts[0].sessionID, sid);
    assert.equal(h.prompts[0].text, "resume");
    await h.teardown();
    await sleep(60);
    assert.equal(h.prompts.length, 1, "teardown cleared the real timers (no further prompt)");
  } finally {
    await h.teardown();
  }
});

test("supervisor: hook and subscription registration failures are logged, never leak or abort recovery", async () => {
  const sched = makeScheduler();
  const contexts = new Map<string, Array<Record<string, unknown>>>([
    ["ses_old", [{ type: "idle", outcome: "failed", error: errorOf({ status: 429 }) }]],
  ]);
  const h = await build({
    scheduler: sched.scheduler,
    baseWaitMs: 10,
    now: () => 1000,
    contexts,
    hookRejects: true,
    toolHookRejects: true,
    subscribeThrows: true,
    seedSessions: [{ ...nvidiaSession("ses_old"), outcome: "failed" }],
  } as any);
  assert.ok(h.logs.some((l: string) => /Fable tool hook registration failed/.test(l)), "a failed Fable registration is logged");
  assert.ok(h.logs.some((l: string) => /retry hook registration failed/.test(l)), "a failed retry registration is logged");
  // With no event stream and no retry hook, reconciliation still drives recovery.
  assert.ok(sched.hasTimerMs(10), "reconciliation still schedules the failed Nvidia session");
  await runTimer(sched, 10);
  await sleep(0);
  assert.equal(h.prompts.length, 1, "recovery still prompts without the optional registrations");
  await h.teardown();
});

// ---------------------------------------------------------------------------
// supervisor: owner interrupt prevents resume (distinguished from watchdog)
// ---------------------------------------------------------------------------

test("supervisor: owner interrupt prevents resume", async () => {
  const sched = makeScheduler();
  const sid = "ses_nv";
  const h = await build({ scheduler: sched.scheduler, baseWaitMs: 10, now: () => 1000, seedSessions: [{ ...nvidiaSession(sid), outcome: "failed" }] } as any);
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

test("supervisor: terminal failure cancels an earlier retryable recovery", async () => {
  const sched = makeScheduler();
  const sid = "ses_terminal_after_retryable";
  const contexts = new Map<string, Array<Record<string, unknown>>>([
    [sid, [{ type: "idle", outcome: "failed", error: errorOf({ status: 429 }) }]],
  ]);
  const h = await build({
    scheduler: sched.scheduler, baseWaitMs: 10, maxWaitMs: 1000, now: () => 1000,
    contexts, seedSessions: [{ ...nvidiaSession(sid), outcome: "failed" }],
  } as any);
  await push(h.stream, { type: "session.execution.started", data: { sessionID: sid } });
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 429 }) } });
  const wait = [10, 20, 40].find((ms) => sched.hasTimerMs(ms));
  assert.ok(wait, "retryable failure armed recovery");
  const onFailed = h.hookHandlers.get("session.execution.failed");
  await onFailed(sid, errorOf({ type: "provider.invalid-request", status: 400, message: "invalid request" }));
  assert.ok(!sched.hasTimerMs(wait!), "terminal failure cancelled the pending timer");
  await runTimer(sched, wait!);
  assert.equal(h.prompts.length, 0, "terminal failure never prompts a resume");
  await h.teardown();
});

test("supervisor: terminal evidence at fire time blocks a stale recovery", async () => {
  const sched = makeScheduler();
  const sid = "ses_terminal_before_fire";
  const contexts = new Map<string, Array<Record<string, unknown>>>([
    [sid, [{ type: "idle", outcome: "failed", error: errorOf({ status: 429 }) }]],
  ]);
  const h = await build({
    scheduler: sched.scheduler, baseWaitMs: 10, maxWaitMs: 1000, now: () => 1000,
    contexts, seedSessions: [{ ...nvidiaSession(sid), outcome: "failed" }],
  } as any);
  assert.ok(sched.hasTimerMs(10), "reconciliation armed retryable recovery");
  contexts.set(sid, [{ type: "idle", outcome: "failed", error: errorOf({ type: "provider.invalid-request", status: 400, message: "invalid request" }) }]);
  await runTimer(sched, 10);
  assert.equal(h.prompts.length, 0, "latest terminal evidence blocks the stale timer");
  await h.teardown();
});

// ---------------------------------------------------------------------------
// supervisor: R4 — two-instance concurrent regression (duplicate-resume prevention)
// ---------------------------------------------------------------------------

test("supervisor: two concurrent instances sharing a lock dir admit only one resume", async () => {
  const sched1 = makeScheduler();
  const sched2 = makeScheduler();
  const sharedLockDir = fs.mkdtempSync("r5-lock-");
  const sid = "ses_shared";
  const clock = mutableNow(1000);
  const now = clock.get;
  const contexts = new Map<string, Array<Record<string, unknown>>>([
    [sid, [{ type: "idle", outcome: "failed", error: errorOf({ status: 429 }) }]],
  ]);
  // Seed with no outcome so reconcile (which runs at setup) skips it — we want onFailed, not reconcile,
  // to drive the recovery schedule. Both instances share the same lock dir and context.
  const h1 = await build({
    scheduler: sched1.scheduler, baseWaitMs: 10, maxWaitMs: 1000, now,
    lockDir: sharedLockDir, contexts, seedSessions: [nvidiaSession(sid)],
  } as any);
  const h2 = await build({
    scheduler: sched2.scheduler, baseWaitMs: 10, maxWaitMs: 1000, now,
    lockDir: sharedLockDir, contexts, seedSessions: [nvidiaSession(sid)],
  } as any);
  await push(h1.stream, { type: "session.execution.started", data: { sessionID: sid } });
  await push(h2.stream, { type: "session.execution.started", data: { sessionID: sid } });
  await h1.ctx.session.get({ sessionID: sid });
  await h2.ctx.session.get({ sessionID: sid });
  // Both supervisors see the same failed event for the same session.
  const h1OnFailed = h1.hookHandlers.get("session.execution.failed");
  const h2OnFailed = h2.hookHandlers.get("session.execution.failed");
  await h1OnFailed(sid, errorOf({ status: 429 }));
  await h2OnFailed(sid, errorOf({ status: 429 }));
  // Both instances have pending recovery timers.
  assert.ok(sched1.hasTimerMs(10), "h1 has a pending recovery timer");
  assert.ok(sched2.hasTimerMs(10), "h2 has a pending recovery timer");
  // Fire both timers concurrently: both onFire functions start before either completes, so the lock
  // held by the first blocks the second. Exactly one prompt.
  const p1 = runTimer(sched1, 10);
  const p2 = runTimer(sched2, 10);
  await p1;
  await p2;
  assert.equal(h1.prompts.length + h2.prompts.length, 1,
    `expected exactly one resume prompt, got ${h1.prompts.length + h2.prompts.length}`);
  const winner = h1.prompts.length === 1 ? h1 : h2;
  const loser = h1.prompts.length === 0 ? h1 : h2;
  const winnerSched = h1.prompts.length === 1 ? sched1 : sched2;
  const loserSched = h1.prompts.length === 0 ? sched1 : sched2;
  // Winner's recovery timer was consumed (it prompted). Loser rescheduled after lock contention.
  assert.ok(!winnerSched.hasTimerMs(10), "winner has no remaining recovery timer");
  assert.ok(loserSched.hasTimerMs(20), "loser rescheduled after lock contention");
  // The admitted resume is now the latest transcript message. The loser's pending timer must NOT
  // produce a second turn; only a genuinely new failure may start another recovery.
  contexts.set(sid, [{ type: "user", text: "resume" }]);
  await runTimer(loserSched, 20);
  assert.equal(h1.prompts.length + h2.prompts.length, 1, "transcript dedup blocks the losing timer");
  contexts.set(sid, [
    { type: "user", text: "resume" },
    { type: "assistant", content: [] },
    { type: "idle", outcome: "failed", error: errorOf({ status: 429 }) },
  ]);
  const retryOnFailed = loser.hookHandlers.get("session.execution.failed");
  await retryOnFailed(sid, errorOf({ status: 429 }));
  const retryTimer = [20, 40, 80].find((ms) => loserSched.hasTimerMs(ms));
  assert.ok(retryTimer, "a genuinely new failure schedules a fresh recovery");
  clock.set(1000 + 11_000); // past the 10s admission-marker cooldown
  await runTimer(loserSched, retryTimer!);
  assert.equal(h1.prompts.length + h2.prompts.length, 2, "new failure may resume once more");
  await h1.teardown();
  await h2.teardown();
  fs.rmSync(sharedLockDir, { recursive: true, force: true });
});

test("supervisor: sequential second instance is blocked by the admission marker (undelivered prompt)", async () => {
  // Production incident 2026-12-14: four instances admitted `resume` within 2ms. The first prompt was
  // not yet visible in session.context and the busy timestamp lagged, so transcript/busy dedup alone
  // let sequential instances prompt again. The admission marker must block them.
  const sched1 = makeScheduler();
  const sched2 = makeScheduler();
  const sharedLockDir = fs.mkdtempSync("r8-lock-");
  const sid = "ses_sequential";
  const clock = mutableNow(50_000);
  const now = clock.get;
  const contexts = new Map<string, Array<Record<string, unknown>>>([
    [sid, [{ type: "idle", outcome: "failed", error: errorOf({ status: 429 }) }]],
  ]);
  const h1 = await build({
    scheduler: sched1.scheduler, baseWaitMs: 10, maxWaitMs: 1000, now,
    lockDir: sharedLockDir, contexts, seedSessions: [nvidiaSession(sid)],
  } as any);
  const h2 = await build({
    scheduler: sched2.scheduler, baseWaitMs: 10, maxWaitMs: 1000, now,
    lockDir: sharedLockDir, contexts, seedSessions: [nvidiaSession(sid)],
  } as any);
  await push(h1.stream, { type: "session.execution.started", data: { sessionID: sid } });
  await push(h2.stream, { type: "session.execution.started", data: { sessionID: sid } });
  await h1.hookHandlers.get("session.execution.failed")(sid, errorOf({ status: 429 }));
  await h2.hookHandlers.get("session.execution.failed")(sid, errorOf({ status: 429 }));
  // Sequential fires: h1 completes fully (prompt admitted, marker kept), then h2 fires. The context
  // still does NOT show the admitted resume (undelivered), exactly like production.
  await runTimer(sched1, 10);
  assert.equal(h1.prompts.length, 1, "first instance admitted one resume");
  await runTimer(sched2, 10);
  assert.equal(h1.prompts.length + h2.prompts.length, 1, "admission marker blocks the sequential instance");
  assert.ok(sched2.hasTimerMs(20), "blocked instance rescheduled with backoff");
  // After cooldown, the delivered resume is visible: transcript dedup still blocks a duplicate.
  clock.set(50_000 + 11_000);
  contexts.set(sid, [{ type: "idle", outcome: "failed", error: errorOf({ status: 429 }) }, { type: "user", text: "resume" }]);
  await runTimer(sched2, 20);
  assert.equal(h1.prompts.length + h2.prompts.length, 1, "delivered resume dedups after cooldown");
  await h1.teardown();
  await h2.teardown();
  fs.rmSync(sharedLockDir, { recursive: true, force: true });
});

test("supervisor: latest user resume in context => zero new prompts", async () => {
  const sched = makeScheduler();
  const sid = "ses_resumed";
  const contexts = new Map<string, Array<Record<string, unknown>>>([
    [sid, [{ type: "idle", outcome: "failed", error: errorOf({ status: 429 }) }, { type: "user", text: "resume" }]],
  ]);
  const h = await build({
    scheduler: sched.scheduler, baseWaitMs: 10, maxWaitMs: 1000, now: () => 1000,
    contexts, seedSessions: [{ ...nvidiaSession(sid), outcome: "failed" }],
  } as any);
  await push(h.stream, { type: "session.execution.started", data: { sessionID: sid } });
  await h.ctx.session.get({ sessionID: sid });
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 429 }) } });
  // Reconciliation arms a timer on retryable evidence; the latest user resume must block it at fire time.
  const wait = [10, 20, 40, 80].find((ms) => sched.hasTimerMs(ms));
  assert.ok(wait, "retryable failure has a pending recovery timer");
  await runTimer(sched, wait!);
  await sleep(0);
  assert.equal(h.prompts.length, 0, "existing user resume prevents a duplicate prompt");
  await h.teardown();
});

test("supervisor: unavailable context reschedules without prompting blind", async () => {
  const sched = makeScheduler();
  const sid = "ses_no_context";
  const h = await build({
    scheduler: sched.scheduler, baseWaitMs: 10, maxWaitMs: 1000, now: () => 1000,
    contextUnsupported: true, seedSessions: [{ ...nvidiaSession(sid), outcome: "failed" }],
  } as any);
  await push(h.stream, { type: "session.execution.started", data: { sessionID: sid } });
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 429 }) } });
  assert.ok(sched.hasTimerMs(10), "retryable failure has a pending recovery timer");
  await runTimer(sched, 10);
  assert.equal(h.prompts.length, 0, "missing transcript never prompts blind");
  assert.ok(sched.hasTimerMs(20), "unreadable context reschedules with backoff");
  await h.teardown();
});

test("supervisor: busy session => reschedule, no prompt", async () => {
  const sched = makeScheduler();
  const sid = "ses_busy2";
  const h = await build({
    scheduler: sched.scheduler, baseWaitMs: 10, maxWaitMs: 1000, now: () => 1000,
    seedSessions: [{ ...nvidiaSession(sid), time: { busy: 200, idle: 100 } }],
  } as any);
  await push(h.stream, { type: "session.execution.started", data: { sessionID: sid } });
  await h.ctx.session.get({ sessionID: sid });
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 429 }), attempt: 0 } });
  assert.ok(sched.hasTimerMs(10), "recovery scheduled after failure");
  await runTimer(sched, 10);
  await sleep(0);
  assert.equal(h.prompts.length, 0, "busy session is never prompted");
  assert.ok(sched.hasTimerMs(20), "recovery rescheduled with next backoff");
  await h.teardown();
});

test("supervisor: rejected prompt releases lock and reschedules so a later retry proceeds", async () => {
  const sched = makeScheduler();
  const sid = "ses_reject2";
  const h = await build({
    scheduler: sched.scheduler, baseWaitMs: 10, maxWaitMs: 1000, now: () => 1000,
    promptRejections: 1, seedSessions: [{ ...nvidiaSession(sid), outcome: "failed" }],
  } as any);
  await push(h.stream, { type: "session.execution.started", data: { sessionID: sid } });
  await h.ctx.session.get({ sessionID: sid });
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 429 }), attempt: 0 } });
  assert.ok(sched.hasTimerMs(10), "recovery scheduled after failure");
  await runTimer(sched, 10);
  await sleep(0);
  assert.equal(h.prompts.length, 0, "rejected prompt did not land");
  assert.ok(sched.hasTimerMs(20), "lock released, recovery rescheduled");
  await runTimer(sched, 20);
  await sleep(0);
  assert.equal(h.prompts.length, 1, "later retry proceeds on same session");
  assert.equal(h.prompts[0].sessionID, sid);
  await h.teardown();
});

test("supervisor: success cancels pending recovery and clears timers", async () => {
  const sched = makeScheduler();
  const sid = "ses_success2";
  const h = await build({ scheduler: sched.scheduler, baseWaitMs: 10, maxWaitMs: 40, now: () => 1000, seedSessions: [{ ...nvidiaSession(sid), outcome: "failed" }] } as any);
  await push(h.stream, { type: "session.execution.started", data: { sessionID: sid } });
  await h.ctx.session.get({ sessionID: sid });
  await push(h.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 429 }), attempt: 0 } });
  assert.ok(sched.hasTimerMs(10), "recovery scheduled after failure");
  await runTimer(sched, 10);
  await sleep(0);
  assert.equal(h.prompts.length, 1, "resume prompted");
  // Success cancels pending recovery and clears state.
  await push(h.stream, { type: "session.execution.succeeded", data: { sessionID: sid } });
  assert.ok(!sched.hasTimerMs(10), "success cancels pending recovery");
  assert.equal(h.interrupts.length, 0);
  await h.teardown();
  await sleep(60);
  // Teardown cleared real timers; no further prompt.
  assert.equal(h.prompts.length, 1);
});

test("supervisor: stale lock (older than TTL) is reclaimed by a new instance", async () => {
  const sched1 = makeScheduler();
  const sched2 = makeScheduler();
  const sharedLockDir = fs.mkdtempSync("r4-lock-stale-");
  const sid = "ses_stale";
  const oldTime = Date.now() - 10 * 60_000; // 10 minutes ago, older than 5-min TTL
  // Pre-create a stale lock file owned by a "dead" instance.
  fs.mkdirSync(sharedLockDir, { recursive: true });
  fs.writeFileSync(path.join(sharedLockDir, `${sid}.lock`), "dead-pid");
  fs.utimesSync(sharedLockDir, oldTime, oldTime);
  const lockPath = path.join(sharedLockDir, `${sid}.lock`);
  fs.utimesSync(lockPath, oldTime / 1000, oldTime / 1000);
  const h1 = await build({
    scheduler: sched1.scheduler, baseWaitMs: 10, maxWaitMs: 1000, now: () => Date.now(),
    lockDir: sharedLockDir, seedSessions: [{ ...nvidiaSession(sid), outcome: "failed" }],
  } as any);
  await push(h1.stream, { type: "session.execution.started", data: { sessionID: sid } });
  await h1.ctx.session.get({ sessionID: sid });
  await push(h1.stream, { type: "session.execution.failed", data: { sessionID: sid, error: errorOf({ status: 429 }), attempt: 0 } });
  // Stale lock is reclaimed; recovery proceeds.
  assert.ok(sched1.hasTimerMs(10), "stale lock reclaimed, recovery scheduled");
  await runTimer(sched1, 10);
  await sleep(0);
  assert.equal(h1.prompts.length, 1, "resume prompted after reclaiming stale lock");
  await h1.teardown();
  fs.rmSync(sharedLockDir, { recursive: true, force: true });
});

test("supervisor: reconciliation skips historical failures older than the window, recovers fresh ones", async () => {
  const sched = makeScheduler();
  const now = () => 1000;
  const oldTime = now() - 10 * 60_000; // 10 minutes ago, outside 5-min window
  const freshTime = now() - 1 * 60_000; // 1 minute ago, inside window
  const contexts = new Map<string, Array<Record<string, unknown>>>([
    // Old failed session: skipped forever by reconciliation.
    ["ses_old", [{ type: "idle", outcome: "failed", error: errorOf({ status: 429 }) }]],
    // Fresh failed session: recovered.
    ["ses_fresh", [{ type: "idle", outcome: "failed", error: errorOf({ status: 429 }) }]],
  ]);
  const h = await build({
    scheduler: sched.scheduler, baseWaitMs: 10, maxWaitMs: 1000, now,
    contexts,
    seedSessions: [
      { ...nvidiaSession("ses_old"), outcome: "failed", time: { updated: oldTime } },
      { ...nvidiaSession("ses_fresh"), outcome: "failed", time: { updated: freshTime } },
    ],
  } as any);
  // Reconciliation ran at setup: only the fresh session is scheduled (within window), old one skipped.
  assert.ok(sched.hasTimerMs(10), "fresh failed session scheduled for recovery");
  assert.ok(!sched.hasTimerMs(20) && !sched.hasTimerMs(40) && !sched.hasTimerMs(80), "no other timers");
  sched.runTimerByMs(10);
  await sleep(0);
  assert.equal(h.prompts.length, 1, "only the fresh session is resumed");
  assert.equal(h.prompts[0].sessionID, "ses_fresh");
  await h.teardown();
});
