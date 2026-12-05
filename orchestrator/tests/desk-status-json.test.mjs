import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildStatus, writeStatus } from "../bin/desk.mjs";
import { appendAck, appendEvent } from "../bin/handoff.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "desk.mjs");
const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});

function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-status-json-"));
  CLEAN.push(h);
  return h;
}
const sdir = (h) => path.join(h, ".config", "orchestrator", "streams");
const statusPath = (h) => path.join(h, ".config", "orchestrator", "status.json");

// Set ORCH_HOME for the whole body (sync or async), refusing to run against the real home.
function inHome(h, fn) {
  const saved = process.env.ORCH_HOME;
  process.env.ORCH_HOME = h;
  if (path.resolve(h) === path.resolve(os.homedir())) {
    if (saved === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = saved;
    throw new Error("ORCH_HOME resolved to the real home — refusing");
  }
  const restore = () => {
    if (saved === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = saved;
  };
  let out;
  try {
    out = fn();
  } catch (e) {
    restore();
    throw e;
  }
  if (out && typeof out.then === "function") {
    return (async () => {
      try {
        return await out;
      } finally {
        restore();
      }
    })();
  }
  restore();
  return out;
}

function mkStream(h, name, over = {}) {
  fs.mkdirSync(sdir(h), { recursive: true });
  fs.writeFileSync(
    path.join(sdir(h), `${name}.json`),
    JSON.stringify({
      name, repo: "", plan: "", status: "active", next: "n", done: "", waiting: "",
      written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null, ...over,
    }),
  );
}

const NOW = Date.parse("2026-12-04T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

// ---------------------------------------------------------------- pass bar 1

test("pass bar 1: 5 fixture streams and stubbed runs carry role, model, ages and the mapped watchdog", () => {
  const h = home();
  for (let i = 1; i <= 5; i++) mkStream(h, `s${i}`);
  const runs = [
    { title: "s1/t-a/worker-r1 (worker)", stream: "s1", ticket: "t-a", role: "worker", agent: "worker", model: "opencode-go/mimo-v2.6-flash", started: NOW - 26 * 60_000, out_age_ms: 3 * 60_000, state: "RUNNING" },
    { title: "s2/t-b/critic-r1 (critic)", stream: "s2", ticket: "t-b", role: "critic", agent: "critic", model: "opencode-go/deepseek-v4.1-flash", started: NOW - 10 * 60_000, out_age_ms: 25 * 60_000, state: "QUIET" },
    { title: "starting", stream: null, ticket: null, role: null, agent: "worker", model: "m", started: NOW - 30_000, out_age_ms: null, state: "STARTING" },
    { title: "overdue", stream: null, ticket: null, role: "worker", agent: "worker", model: "m", started: NOW - 40 * 60_000, out_age_ms: 60_000, state: "OVERDUE" },
    { title: "stale", stream: null, ticket: null, role: "worker", agent: "worker", model: "m", started: NOW - 60_000, out_age_ms: 60_000, state: "STALE" },
  ];
  const st = inHome(h, () => buildStatus({ now: NOW, runs }));
  assert.equal(st.schema, 1);
  assert.equal(st.streams.length, 5);
  assert.equal(st.runs.length, 5);
  const r0 = st.runs[0];
  assert.equal(r0.role, "worker");
  assert.equal(r0.model, "opencode-go/mimo-v2.6-flash");
  assert.equal(r0.elapsed_min, 26);
  assert.equal(r0.out_age_min, 3);
  assert.equal(r0.watchdog, "ok");
  assert.ok(!("pid" in r0), "no pid field on run rows");
  const byTitle = Object.fromEntries(st.runs.map((r) => [r.title, r]));
  assert.equal(byTitle["s2/t-b/critic-r1 (critic)"].watchdog, "idle");
  assert.equal(byTitle.overdue.watchdog, "overdue");
  assert.equal(byTitle.stale.watchdog, "stale");
  assert.equal(byTitle.starting.out_age_min, null);
  assert.ok(st.streams.every((s) => typeof s.waiting_on === "string"));
});

// ---------------------------------------------------------------- pass bar 2

test("pass bar 2: an unchanged tick does not rewrite status.json; a change or 60 s does", () => {
  const h = home();
  mkStream(h, "s1");
  assert.equal(inHome(h, () => writeStatus(NOW)), true, "first tick writes");
  const file = statusPath(h);
  const a = fs.statSync(file);
  assert.equal(inHome(h, () => writeStatus(NOW + 30_000)), false, "no change within a minute must not rewrite");
  const b = fs.statSync(file);
  assert.equal(b.ino, a.ino);
  assert.equal(b.mtimeMs, a.mtimeMs);
  mkStream(h, "s2"); // a real change
  assert.equal(inHome(h, () => writeStatus(NOW + 31_000)), true, "a changed snapshot rewrites");
  const c = fs.statSync(file);
  assert.notEqual(c.ino, a.ino);
  assert.equal(inHome(h, () => writeStatus(NOW + 31_000 + 59_000)), false, "the 60 s clock resets on each write");
  assert.equal(inHome(h, () => writeStatus(NOW + 31_000 + 60_000)), true, "at least 60 s rewrites an unchanged snapshot");
  assert.notEqual(fs.statSync(file).ino, c.ino);
});

// ---------------------------------------------------------------- pass bar 3

test("pass bar 3: a throwing run registry gives runs [] plus runs_error and never throws", () => {
  const h = home();
  mkStream(h, "s1");
  let st;
  assert.doesNotThrow(() => {
    st = inHome(h, () => buildStatus({ now: NOW, runs: () => { throw new Error("registry exploded"); } }));
  });
  assert.deepEqual(st.runs, []);
  assert.equal(st.runs_error, "registry exploded");
  assert.equal(st.streams.length, 1);
  // writeStatus wraps buildStatus/atomicWrite, so a tick never throws even when the write itself fails
  fs.mkdirSync(statusPath(h), { recursive: true }); // status.json path is a directory: the rename must fail
  let wrote;
  assert.doesNotThrow(() => {
    wrote = inHome(h, () => writeStatus(NOW));
  });
  assert.equal(wrote, false);
});

// ---------------------------------------------------------------- pass bar 4

test("pass bar 4: waiting_on maps owner, orchestrator, worker, train and desk", () => {
  const h = home();
  const repo = path.join(h, "repo");
  fs.mkdirSync(path.join(repo, ".opencode", "board", "tickets"), { recursive: true });
  for (const n of ["s-owner", "s-orch", "s-worker", "s-train", "s-desk"]) mkStream(h, n, { repo });
  const runDir = path.join(h, "runs", "t-train");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "ticket.json"), JSON.stringify({ ticket: "t-train" }));
  fs.writeFileSync(path.join(repo, ".opencode", "board", "tickets", "t-train.json"), JSON.stringify({ id: "t-train", stage: "ready" }));
  const deskDir = path.join(h, "runs", "t-desk");
  fs.mkdirSync(deskDir, { recursive: true });
  fs.writeFileSync(path.join(deskDir, "ticket.json"), JSON.stringify({ ticket: "t-desk" }));
  fs.writeFileSync(path.join(repo, ".opencode", "board", "tickets", "t-desk.json"), JSON.stringify({ id: "t-desk", stage: "working" }));
  inHome(h, () => {
    appendAck("s-owner", "run:t-a/worker-r1:done", "ESCALATE question which base?", { ticket: "t-a" });
    appendAck("s-orch", "run:t-b/worker-r1:done", "ESCALATE worker-dead /x", { ticket: "t-b" });
    appendEvent("s-train", { key: "run:t-train/worker-r1:queued", kind: "queued", run: "t-train/worker-r1", ticket: path.join(runDir, "ticket.json"), at: iso(NOW) });
    appendEvent("s-desk", { key: "run:t-desk/worker-r1:queued", kind: "queued", run: "t-desk/worker-r1", ticket: path.join(deskDir, "ticket.json"), at: iso(NOW) });
  });
  const runs = [{ title: "s-worker/t-w/worker-r1 (worker)", stream: "s-worker", ticket: "t-w", role: "worker", agent: "worker", model: "m", started: NOW - 60_000, out_age_ms: 1_000, state: "RUNNING" }];
  const st = inHome(h, () => buildStatus({ now: NOW, runs }));
  const by = Object.fromEntries(st.streams.map((s) => [s.stream, s]));
  assert.equal(by["s-owner"].waiting_on, "owner");
  assert.equal(by["s-owner"].open_escalations, 1);
  assert.equal(by["s-orch"].waiting_on, "orchestrator");
  assert.equal(by["s-orch"].open_escalations, 1);
  assert.equal(by["s-worker"].waiting_on, "worker");
  assert.equal(by["s-train"].ticket, "t-train");
  assert.equal(by["s-train"].stage, "ready");
  assert.equal(by["s-train"].waiting_on, "train");
  assert.equal(by["s-desk"].stage, "working");
  assert.equal(by["s-desk"].waiting_on, "desk");
  assert.equal(by["s-train"].last_event, "run:t-train/worker-r1:queued");
});

// ---------------------------------------------------------------- pass bar 5

test("pass bar 5: status --watch renders both tables once and hints when status.json is missing", () => {
  const h = home();
  const fixture = {
    schema: 1,
    at: "2026-12-04T12:00:00.000Z",
    daemon: { pid: 123, by: "cc", heartbeat_s: 3 },
    streams: [{ stream: "s1", repo: "/r", held_by: null, held_session: null, orphaned: false, ticket: "t-a", stage: "working", waiting_on: "worker", last_event: "run:t-a/worker-r1:queued", open_escalations: 0, digest_queued: 2 }],
    runs: [{ title: "s1/t-a/worker-r1 (worker)", stream: "s1", ticket: "t-a", role: "worker", agent: "worker", model: "m", elapsed_min: 12, out_age_min: 1, watchdog: "ok" }],
  };
  fs.mkdirSync(path.dirname(statusPath(h)), { recursive: true });
  fs.writeFileSync(statusPath(h), JSON.stringify(fixture));
  const r = spawnSync(process.execPath, [BIN, "status", "--watch", "--interval", "1", "--once"], { env: { ...process.env, ORCH_HOME: h }, encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /streams \(1\)/);
  assert.match(r.stdout, /runs \(1\)/);
  assert.match(r.stdout, /s1/);
  assert.match(r.stdout, /s1\/t-a\/worker-r1 \(worker\)/);
  assert.match(r.stdout, /WATCHDOG/);

  const empty = home();
  const m = spawnSync(process.execPath, [BIN, "status", "--watch", "--interval", "1", "--once"], { env: { ...process.env, ORCH_HOME: empty }, encoding: "utf8", timeout: 30_000 });
  assert.equal(m.status, 0, m.stderr);
  assert.match(m.stdout, /no status\.json yet \(is the desk daemon running\?\)/);
});
