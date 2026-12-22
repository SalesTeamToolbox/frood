import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import { appendEvent, appendAck, listStreams, prunedStream, pruneStream, readEvents, readAcks, readAckLines, repoFromPlan, unhandled, withStreamLock, streamTitle, writeStream } from "../bin/handoff.mjs";
import { processStart } from "../bin/proc-tree.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const BIN = path.join(REPO, "bin", "handoff.mjs");
const FUBIN = path.join(REPO, "bin", "followups.mjs");
const HOOK = path.join(REPO, "hooks", "orchestrator-handoff.js");
const HOUR = 3600_000;
const DAY = 24 * HOUR;

function env() {
  const h = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orch-ho-")));
  const plan = path.join(h, "plan.md");
  fs.writeFileSync(plan, "# plan\n## Handoff\nnext: M5\n");
  // h is a git repo so `handoff.mjs`'s repo scope (current repo = h's main checkout root) sees it: the
  // streams written here have empty `repo` and their plan inside h, hence are in scope when run from h.
  spawnSync("git", ["init", "-q"], { cwd: h, stdio: "ignore", timeout: 10000 });
  // ORCH_REPO makes the hook import this worktree's handoff.mjs, not whatever is installed in the real repo.
  return { h, plan, e: { ...process.env, ORCH_HOME: h, USERPROFILE: h, HOME: h, ORCH_REPO: REPO } };
}

// Run the handoff CLI with cwd = the git repo the streams belong to (repo scope), ORCH_HOME = h.
const run = (cwd, e, ...a) => spawnSync(process.execPath, [BIN, ...a], { env: e, cwd, encoding: "utf8", timeout: 10000 });

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}
const runFu = (e, ...a) => spawnSync(process.execPath, [FUBIN, ...a], { env: e, encoding: "utf8", timeout: 10000 });
const hook = (e, source) => spawnSync(process.execPath, [HOOK], { env: e, input: JSON.stringify({ session_id: "x", source }), encoding: "utf8", timeout: 10000 });
const dirOf = (h) => path.join(h, ".config", "orchestrator", "streams");
const jpath = (h, name) => path.join(dirOf(h), `${name}.json`);
const stream = (h, name) => JSON.parse(fs.readFileSync(jpath(h, name), "utf8"));

// The module exports take ORCH_HOME from the environment, so point it at a temp dir for the duration of one call.
function withHome(h, fn) {
  const before = process.env.ORCH_HOME;
  process.env.ORCH_HOME = h;
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = before;
  }
}

// Helper to run with a modified env (for TTL override)
function runWithEnv(h, baseEnv, extraEnv, ...args) {
  return run(h, { ...baseEnv, ...extraEnv }, ...args);
}

// Helper to write a claim with a specific timestamp directly to the stream file
function writeClaimWithTime(h, name, claim, writtenAt) {
  const s = stream(h, name);
  s.claim = claim;
  if (writtenAt) s.written_at = writtenAt;
  fs.writeFileSync(jpath(h, name), JSON.stringify(s, null, 2));
}

// ------------------------------------------------------------------ old CLI, unchanged

test("old CLI form: write --plan --next, show, consume keep their exit codes and JSON output", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "show").status, 1, "nothing pending yet");
  assert.equal(run(h, e, "write", "--plan", plan, "--next", "M5 cutover", "--waiting", "board a consuming repo").status, 0);
  const s = run(h, e, "show");
  assert.equal(s.status, 0);
  const obj = JSON.parse(s.stdout);
  assert.equal(obj.next, "M5 cutover");
  assert.equal(obj.waiting, "board a consuming repo");
  assert.equal(obj.name, "default", 'no --stream writes stream "default"');
  assert.equal(obj.status, "active");
  assert.equal(obj.repo, "");
  assert.equal(obj.written_by, "");
  assert.equal(obj.consumed_at, null);
  assert.equal(obj.done_at, null);
  const consumed = run(h, e, "consume");
  assert.equal(consumed.status, 0);
  assert.ok(JSON.parse(consumed.stdout).consumed_at, "consume returns the stream with consumed_at set");
  assert.equal(run(h, e, "show").status, 1);
  assert.equal(run(h, e, "consume").status, 1, "a second /frood-next does not replay it");
});

test("write refuses a missing plan, a missing --next, a bad stream name and a bad status", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--plan", path.join(h, "nope.md"), "--next", "x").status, 2);
  assert.equal(run(h, e, "write", "--plan", plan).status, 2);
  assert.equal(run(h, e, "write", "--stream", "Bad Name", "--plan", plan, "--next", "x").status, 2);
  assert.equal(run(h, e, "write", "--stream", "-lead", "--plan", plan, "--next", "x").status, 2);
  assert.equal(run(h, e, "write", "--stream", "ok", "--plan", plan, "--next", "x", "--status", "weird").status, 2);
});

test("write records repo/status/written-by and keeps omitted fields on update", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "m6a", "--plan", plan, "--next", "T6", "--done", "T5", "--repo", REPO, "--written-by", "sess-1").status, 0);
  const s = run(h, e, "write", "--stream", "m6a", "--plan", plan, "--next", "T7");
  assert.equal(s.status, 0);
  const kept = JSON.parse(s.stdout);
  assert.equal(kept.next, "T7");
  assert.equal(kept.done, "T5", "an omitted --done keeps its value");
  assert.equal(kept.repo, REPO);
  assert.equal(kept.written_by, "sess-1");
});

// ------------------------------------------------------------------ migration

test("migrate: handoff.json becomes streams/default.json and steps aside (.migrated, then .migrated.2)", () => {
  const { h, plan, e } = env();
  const legacy = path.join(h, ".config", "orchestrator", "handoff.json");
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.writeFileSync(
    legacy,
    JSON.stringify({ plan, next: "M4 cutover", done: "M3 shipped", waiting: "owner", written_at: new Date().toISOString(), consumed_at: null }),
  );
  assert.equal(fs.readFileSync(legacy, "utf8").length > 0, true);
  // any verb migrates first; this one finds exactly one pending stream and prints it
  const shown = run(h, e, "show");
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).name, "default");
  const def = stream(h, "default");
  assert.deepEqual(
    { plan: def.plan, next: def.next, done: def.done, waiting: def.waiting, repo: def.repo, status: def.status, written_by: def.written_by, done_at: def.done_at },
    { plan: path.resolve(plan), next: "M4 cutover", done: "M3 shipped", waiting: "owner", repo: "", status: "active", written_by: "", done_at: null },
  );
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.existsSync(`${legacy}.migrated`), true);

  // a leftover .migrated name must not be overwritten
  const other = env();
  const legacy2 = path.join(other.h, ".config", "orchestrator", "handoff.json");
  fs.mkdirSync(path.dirname(legacy2), { recursive: true });
  fs.writeFileSync(legacy2, JSON.stringify({ plan: other.plan, next: "old", written_at: new Date().toISOString(), consumed_at: null }));
  fs.writeFileSync(`${legacy2}.migrated`, "an earlier migration\n");
  assert.equal(run(other.h, other.e, "show").status, 0);
  assert.equal(fs.existsSync(`${legacy2}.migrated.2`), true);
  assert.equal(fs.readFileSync(`${legacy2}.migrated`, "utf8"), "an earlier migration\n");

  // both files present: nothing is migrated or renamed
  const both = env();
  const legacy3 = path.join(both.h, ".config", "orchestrator", "handoff.json");
  assert.equal(run(both.h, both.e, "write", "--stream", "default", "--plan", both.plan, "--next", "fresh").status, 0);
  fs.writeFileSync(legacy3, JSON.stringify({ plan: both.plan, next: "legacy", written_at: new Date().toISOString(), consumed_at: null }));
  assert.equal(run(both.h, both.e, "list").status, 0);
  assert.equal(stream(both.h, "default").next, "fresh");
  assert.equal(fs.existsSync(legacy3), true, "the legacy file is left alone when streams/default.json exists");
});

// ------------------------------------------------------------------ several streams

test("two streams survive interleaved writes", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "m6a", "--plan", plan, "--next", "T6").status, 0);
  assert.equal(run(h, e, "write", "--stream", "m5", "--plan", plan, "--next", "board adapter").status, 0);
  assert.equal(run(h, e, "write", "--stream", "m6a", "--plan", plan, "--next", "T7").status, 0);
  assert.equal(run(h, e, "write", "--stream", "m5", "--plan", plan, "--next", "board claims").status, 0);
  assert.equal(stream(h, "m6a").next, "T7");
  assert.equal(stream(h, "m5").next, "board claims");
  assert.equal(stream(h, "m6a").consumed_at, null);
  assert.equal(fs.existsSync(path.join(dirOf(h), "m6a.lock")), false, "the lock is released");
});

test("show/consume with 0, 1 and 2 pending", () => {
  const { h, plan, e } = env();
  // 0
  const none = run(h, e, "show");
  assert.equal(none.status, 1);
  assert.match(none.stdout, /\(no streams\)/);
  assert.equal(run(h, e, "consume").status, 1);
  // 1: the old single-handoff behaviour
  assert.equal(run(h, e, "write", "--stream", "one", "--plan", plan, "--next", "a").status, 0);
  const one = run(h, e, "show");
  assert.equal(one.status, 0);
  assert.equal(JSON.parse(one.stdout).name, "one");
  // 2: the table, and consume must not guess
  assert.equal(run(h, e, "write", "--stream", "two", "--plan", plan, "--next", "b").status, 0);
  const two = run(h, e, "show");
  assert.equal(two.status, 1);
  assert.match(two.stdout, /^\s*NAME\s+STATE\s+AGE\s+NEXT$/m);
  assert.match(two.stdout, /one\s+pending/);
  assert.match(two.stdout, /two\s+pending/);
  const ambiguous = run(h, e, "consume");
  assert.equal(ambiguous.status, 2);
  assert.match(ambiguous.stderr, /handoff: 2 streams pending; name one with --stream/);
  // explicit name
  assert.equal(run(h, e, "consume", "--stream", "two").status, 0);
  assert.ok(stream(h, "two").consumed_at);
  assert.equal(stream(h, "one").consumed_at, null);
  const shown = run(h, e, "show", "--stream", "two");
  assert.equal(shown.status, 1, "a consumed stream is not pending");
  assert.equal(JSON.parse(shown.stdout).state, "consumed");
  assert.equal(run(h, e, "show", "--stream", "one").status, 0);
  assert.equal(run(h, e, "show", "--stream", "nope").status, 1, "nothing to act on, like note/done");
  assert.equal(run(h, e, "consume", "--stream", "nope").status, 1, "consume of an unknown stream is exit 1");
});

test("the table cuts NEXT to 80 chars and shows the age in hours", () => {
  const { h, plan, e } = env();
  const long = "L".repeat(100);
  assert.equal(run(h, e, "write", "--stream", "long", "--plan", plan, "--next", long).status, 0);
  const out = run(h, e, "list").stdout;
  assert.match(out, new RegExp(`L{80}\\s*$`, "m"));
  assert.doesNotMatch(out, new RegExp(`L{81}`));
  assert.match(out, /\bpending\s+0h\b/);
});

test("a stale stream is listed with the hint, is not pending, and only an explicit name resumes it", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "old", "--plan", plan, "--next", "finish it").status, 0);
  const s = stream(h, "old");
  s.written_at = new Date(Date.now() - 73 * HOUR).toISOString();
  fs.writeFileSync(jpath(h, "old"), JSON.stringify(s));
  const shown = run(h, e, "show");
  assert.equal(shown.status, 1, "a stale stream is never pending");
  assert.match(shown.stdout, /old\s+stale\s+73h\s+finish it/);
  assert.match(shown.stdout, /stale \(written 73h ago\): not auto-resumed; \/frood-next old to resume/);
  assert.equal(run(h, e, "consume").status, 1, "nothing pending, so the unnamed consume refuses");
  const named = run(h, e, "show", "--stream", "old");
  assert.equal(named.status, 1);
  assert.equal(JSON.parse(named.stdout).state, "stale");
  assert.equal(run(h, e, "consume", "--stream", "old").status, 0, "M4: an explicitly named stale stream resumes");
  assert.ok(stream(h, "old").consumed_at);
});

test("show (no single pending stream) appends the unstreamed tickets in cwd: queued, and hand-written", () => {
  const { h, plan, e } = env();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "orch-repo-"));
  const tickets = path.join(repo, ".opencode", "board", "tickets");
  fs.mkdirSync(tickets, { recursive: true });
  const ticket = (id, extra) => fs.writeFileSync(path.join(tickets, `${id}.json`), JSON.stringify({ schema: 1, id, stage: "queued", ...extra }));
  ticket("queued-one"); // on the board, nobody streamed it
  ticket("streamed"); // on the board, a stream's next line names it
  ticket("stream"); // its id is only a substring of "streamed": still unstreamed (whole-token match)
  ticket("already-shipped", { stage: "shipped" }); // no longer waiting for a session
  fs.writeFileSync(path.join(tickets, "handwritten.json"), JSON.stringify({ stream: "handwritten", task: "open a ticket by hand" }));
  // The one stream that names "streamed" is stale, so show still exits 1 (no single pending stream).
  assert.equal(run(h, e, "write", "--stream", "streamed", "--plan", plan, "--next", "frood-gauntlet plan-streamed.md M1").status, 0);
  const s = stream(h, "streamed");
  s.written_at = new Date(Date.now() - 73 * HOUR).toISOString();
  fs.writeFileSync(jpath(h, "streamed"), JSON.stringify(s));

  const show = (cwd) => spawnSync(process.execPath, [BIN, "show"], { env: e, cwd, encoding: "utf8" });
  const shown = show(repo);
  assert.equal(shown.status, 1);
  assert.ok(shown.stdout.includes(`unstreamed tickets in ${repo}:`), shown.stdout);
  assert.match(shown.stdout, /queued-one — queued, not in any stream/);
  assert.match(shown.stdout, /handwritten — hand-written, not on the board/);
  assert.doesNotMatch(shown.stdout, /streamed —/, "a ticket a stream names is not unstreamed");
  assert.match(shown.stdout, /\n  stream — queued, not in any stream/, "a substring of a streamed id does not hide it");
  assert.doesNotMatch(shown.stdout, /already-shipped/, "a shipped ticket is not waiting for a session");

  // Nothing left unstreamed: no section at all.
  fs.rmSync(path.join(tickets, "queued-one.json"));
  fs.rmSync(path.join(tickets, "handwritten.json"));
  fs.rmSync(path.join(tickets, "stream.json"));
  const clean = show(repo);
  assert.equal(clean.status, 1);
  assert.doesNotMatch(clean.stdout, /unstreamed tickets/);

  // No board in this directory: no crash, no section (exit code unchanged).
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "orch-bare-"));
  const none = show(bare);
  assert.equal(none.status, 1, none.stderr);
  assert.doesNotMatch(none.stdout, /unstreamed tickets/);
});

test("parked and done streams are listed, never pending, and refuse consume", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "parked", "--plan", plan, "--next", "later", "--status", "parked").status, 0);
  assert.equal(run(h, e, "write", "--stream", "fin", "--plan", plan, "--next", "shipped").status, 0);
  assert.equal(run(h, e, "done", "--stream", "fin").status, 0);
  assert.equal(stream(h, "fin").status, "done");
  assert.ok(stream(h, "fin").done_at);
  const shown = run(h, e, "show");
  assert.equal(shown.status, 1, "neither is pending");
  assert.match(shown.stdout, /parked\s+parked/);
  assert.match(shown.stdout, /fin\s+done/);
  assert.equal(run(h, e, "consume", "--stream", "parked").status, 1);
  assert.equal(run(h, e, "consume", "--stream", "fin").status, 1);
  assert.equal(run(h, e, "done", "--stream", "nope").status, 1);
});

test("note updates next/done/waiting and leaves consumed_at and written_at alone", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "m6a", "--plan", plan, "--next", "T6", "--waiting", "owner").status, 0);
  assert.equal(run(h, e, "consume", "--stream", "m6a").status, 0);
  const before = stream(h, "m6a");
  assert.equal(run(h, e, "note", "--stream", "m6a", "--next", "T7 desk", "--done", "T6 merged").status, 0);
  const after = stream(h, "m6a");
  assert.equal(after.next, "T7 desk");
  assert.equal(after.done, "T6 merged");
  assert.equal(after.waiting, "owner", "a field the note omits keeps its value");
  assert.equal(after.consumed_at, before.consumed_at, "note never un-consumes a stream");
  assert.equal(after.written_at, before.written_at);
  assert.ok(after.noted_at);
  assert.equal(run(h, e, "note", "--stream", "nope", "--next", "x").status, 1);
});

// ------------------------------------------------------------------ events and acks

test("appendEvent dedupes by key and writes the documented line shape", () => {
  const { h } = env();
  withHome(h, () => {
    assert.equal(appendEvent("s", { key: "run:worker-r1:queued", kind: "queued", run: "worker-r1", out: path.join(h, "worker-r1.md"), pid: process.pid, pid_start: null, agent: "worker", ticket: path.join(h, "ticket.json") }), true);
    assert.equal(appendEvent("s", { key: "run:worker-r1:queued", kind: "queued", run: "worker-r1", out: path.join(h, "worker-r1.md") }), false);
    assert.equal(readEvents("s").length, 1);
    const ev = readEvents("s")[0];
    assert.deepEqual(Object.keys(ev).slice(0, 4), ["key", "kind", "at", "run"]);
    assert.equal(ev.kind, "queued");
    assert.ok(Date.parse(ev.at) > 0);
    assert.deepEqual(readEvents("nope"), []);
  });
});

test("unhandled ignores a child-session record (handoff.mjs child), so the desk never pages it", () => {
  const { h } = env();
  withHome(h, () => {
    appendEvent("s", { key: "child:s:local_abc", event: "child", session: "local_abc", harness: "claude-code", role: "nested" });
    appendEvent("s", { key: "run:worker-r1:done", kind: "run-done", run: "worker-r1", out: "o", agent: "worker" });
    assert.deepEqual(unhandled("s").map((e) => e.key), ["run:worker-r1:done"]);
  });
});

test("unhandled ignores queued, and an ack clears an event; resolved is a second line on the same key", () => {
  const { h } = env();
  withHome(h, () => {
    appendEvent("s", { key: "run:worker-r1:queued", kind: "queued", run: "worker-r1", out: "o" });
    appendEvent("s", { key: "run:worker-r1:done", kind: "run-done", run: "worker-r1", out: "o", agent: "worker" });
    assert.deepEqual(unhandled("s").map((e) => e.key), ["run:worker-r1:done"], "queued is bookkeeping, never something to handle");
    assert.equal(appendAck("s", "run:worker-r1:done", "ACTION critic t.json o f-r1.md 1"), true);
    assert.deepEqual(unhandled("s"), []);
    assert.equal(readAcks("s").get("run:worker-r1:done"), "ACTION critic t.json o f-r1.md 1");
    assert.equal(appendAck("s", "run:worker-r1:done", "a different line"), false, "a key is decided once");
    assert.equal(readAcks("s").get("run:worker-r1:done"), "ACTION critic t.json o f-r1.md 1");
    assert.equal(appendAck("s", "run:worker-r1:done", "", { resolved: true }), true);
    assert.equal(appendAck("s", "run:worker-r1:done", "", { resolved: true }), false);
    assert.deepEqual(readAckLines("s").filter((l) => l.resolved).map((l) => [l.key, l.resolved]), [["run:worker-r1:done", true]]);
    assert.equal(readAcks("s").get("run:worker-r1:done"), "ACTION critic t.json o f-r1.md 1", "the decision line still wins");
    assert.equal(unhandled("s").length, 0);
  });
});

test("ack CLI: 0 for a known key, 1 for an unknown one, and --resolved marks the line", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "m6a", "--plan", plan, "--next", "T6").status, 0);
  withHome(h, () => appendEvent("m6a", { key: "run:worker-r1:done", kind: "run-done", run: "worker-r1", out: "o", agent: "worker" }));
  assert.equal(run(h, e, "ack", "--stream", "m6a", "--key", "nope", "--action", "ESCALATE x y").status, 1);
  assert.equal(run(h, e, "ack", "--stream", "m6a", "--key", "run:worker-r1:done", "--action", "ESCALATE none o", "--ticket", "t6-streams").status, 0);
  assert.equal(run(h, e, "ack", "--stream", "m6a", "--key", "run:worker-r1:done", "--resolved").status, 0);
  const lines = withHome(h, () => readAckLines("m6a"));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].ticket, "t6-streams", "ack lines carry the ticket slug");
  assert.equal(lines[0].action, "ESCALATE none o");
  assert.equal(lines[1].resolved, true);
  assert.equal(run(h, e, "ack", "--stream", "m6a", "--key", "run:worker-r1:done").status, 2, "usage: neither --action nor --resolved");
});

test("concurrent appendEvent from two processes x 50 events loses none", async () => {
  const { h } = env();
  const script = path.join(h, "append.mjs");
  fs.writeFileSync(
    script,
    [
      `import { appendEvent } from ${JSON.stringify(pathToFileURL(BIN).href)};`,
      `const who = process.argv[2];`,
      `for (let i = 0; i < 50; i++) appendEvent("conc", { key: "k-" + who + "-" + i, kind: "run-done", run: "r" + who, out: "o" + i });`,
    ].join("\n"),
  );
  const e = { ...process.env, ORCH_HOME: h };
  const child = (who) =>
    new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [script, who], { env: e, stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      p.stderr.on("data", (d) => (err += d));
      p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`child ${who} exited ${code}: ${err}`))));
    });
  await Promise.all([child("a"), child("b")]);
  withHome(h, () => assert.equal(readEvents("conc").length, 100));
  assert.equal(fs.existsSync(path.join(dirOf(h), "conc.lock")), false, "every lock was released");
});

test("the lock reclaims an owner whose pid is dead", () => {
  const { h } = env();
  const lock = path.join(dirOf(h), "dead.lock");
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, "owner"), JSON.stringify({ pid: 999999, pid_start: null, at: new Date().toISOString() }));
  withHome(h, () => assert.equal(appendEvent("dead", { key: "k1", kind: "run-done" }), true));
  assert.equal(fs.existsSync(lock), false, "the dead owner's lock is gone");
  assert.equal(withHome(h, () => readEvents("dead").length), 1);
});

test("withStreamLock keeps a live owner whose start is skewed 1 s, drops it at 10 s", async () => {
  const { h } = env();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  await once(child, "spawn");
  try {
    assert.ok(alive(child.pid), "the holder child is alive");
    const start = processStart(child.pid);
    assert.match(String(start), /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/, `unexpected start ${start}`);
    const lock = path.join(dirOf(h), "s1.lock");
    fs.mkdirSync(lock, { recursive: true });

    // 1 s skew: the live owner keeps its lock (reclaim refuses, the lock wait expires)
    fs.writeFileSync(
      path.join(lock, "owner"),
      JSON.stringify({ pid: child.pid, pid_start: new Date(Date.parse(start) - 1000).toISOString(), at: new Date().toISOString() }),
    );
    withHome(h, () =>
      assert.throws(
        () => withStreamLock("s1", () => "kept"),
        (err) => err.message === "stream s1 is locked",
        "1 s skew: the live owner keeps the lock",
      ),
    );
    assert.ok(fs.existsSync(lock), "1 s skew: the lock directory survives");

    // 10 s skew: dropped as recycled, the lock is taken
    fs.writeFileSync(
      path.join(lock, "owner"),
      JSON.stringify({ pid: child.pid, pid_start: new Date(Date.parse(start) + 10_000).toISOString(), at: new Date().toISOString() }),
    );
    withHome(h, () => assert.equal(withStreamLock("s1", () => "taken"), "taken", "10 s skew: the stale owner's lock is reclaimed"));
    assert.equal(fs.existsSync(lock), false, "10 s skew: the reclaimed lock is gone");
  } finally {
    try {
      child.kill();
    } catch {}
  }
});

// ------------------------------------------------------------------ list

test("a CORRUPT row does not break list", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "good", "--plan", plan, "--next", "ok").status, 0);
  fs.mkdirSync(dirOf(h), { recursive: true });
  fs.writeFileSync(jpath(h, "bad"), "{not json");
  const out = run(h, e, "list");
  assert.equal(out.status, 0);
  assert.match(out.stdout, /good\s+pending/);
  assert.match(out.stdout, /bad\s+CORRUPT/);
  const json = JSON.parse(run(h, e, "list", "--json").stdout);
  assert.deepEqual(json.map((s) => [s.name, s.state]), [["bad", "corrupt"], ["good", "pending"]]);
  assert.equal(json[1].unhandled, 0);
});

test("repoFromPlan requires an existing absolute plan and picks the nearest adapter", (t) => {
  const { h } = env();
  const repo = path.join(h, "inner");
  const plan = path.join(repo, "plans", "plan.md");
  fs.mkdirSync(path.dirname(plan), { recursive: true });
  fs.writeFileSync(plan, "");
  // TMPDIR may itself be inside a board checkout. Simulate no adapters above the fixture.
  const stat = fs.statSync;
  t.mock.method(fs, "statSync", (file, ...args) => {
    if (!file.startsWith(h + path.sep)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return stat(file, ...args);
  });
  assert.equal(repoFromPlan(plan), "");
  for (const root of [h, repo]) {
    const board = path.join(root, ".opencode", "board");
    fs.mkdirSync(board, { recursive: true });
    fs.writeFileSync(path.join(board, "adapter.json"), "{}");
    assert.equal(repoFromPlan(plan), root);
  }
  assert.equal(repoFromPlan(path.relative(process.cwd(), plan)), "");
  assert.equal(repoFromPlan(plan + ".missing"), "");
});

function oldDone(h, fields = {}) {
  fs.mkdirSync(dirOf(h), { recursive: true });
  fs.writeFileSync(jpath(h, "old"), JSON.stringify({
    name: "old", status: "done", done_at: new Date(Date.now() - 15 * DAY).toISOString(), ...fields,
  }));
}

test("pruneStream rechecks status and age after listing before writing a tombstone", () => {
  const { h } = env();
  oldDone(h);
  withHome(h, () => {
    const [candidate] = listStreams();
    assert.equal(candidate.state, "done");
    assert.ok(Date.now() - Date.parse(candidate.done_at) > 14 * DAY);
    writeStream("old", { next: "resumed" });
    appendAck("old", "keep");
    pruneStream(candidate.name);
    assert.equal(stream(h, "old").status, "active");
    assert.equal(readAckLines("old")[0].key, "keep");
    assert.equal(fs.existsSync(path.join(dirOf(h), ".pruned", "old.json")), false);

    const recent = new Date().toISOString();
    oldDone(h, { done_at: recent });
    pruneStream(candidate.name);
    assert.equal(stream(h, "old").done_at, recent);
    assert.equal(fs.existsSync(path.join(dirOf(h), ".pruned", "old.json")), false);
  });
});

test("pruneStream normalizes malformed metadata into a readable tombstone", () => {
  const { h } = env();
  oldDone(h, { repo: 42, plan: { path: "invalid" } });
  withHome(h, () => {
    pruneStream("old");
    assert.equal(fs.existsSync(jpath(h, "old")), false);
    const marker = prunedStream("old");
    assert.ok(marker);
    assert.equal(marker.repo, "");
    assert.equal(marker.plan, null);
  });
});

test("pruneStream persists a tombstone before deletion and preserves it on repeat", (t) => {
  const { h, plan } = env();
  const pointer = jpath(h, "old");
  const marker = path.join(dirOf(h), ".pruned", "old.json");
  oldDone(h, { repo: h, plan });
  const remove = fs.rmSync;
  let beforeRemoval;
  t.mock.method(fs, "rmSync", (file, opts) => {
    if (file === pointer) beforeRemoval = JSON.parse(fs.readFileSync(marker));
    return remove(file, opts);
  });
  withHome(h, () => {
    pruneStream("old");
    const record = prunedStream("old");
    assert.deepEqual(record, beforeRemoval);
    assert.deepEqual(record, { name: "old", repo: h, plan, pruned_at: record.pruned_at });
    pruneStream("old");
    assert.deepEqual(prunedStream("old"), record);
    fs.writeFileSync(pointer, "{}");
    assert.equal(prunedStream("old"), null, "a reused name is live");
  });
});

test("tombstone requires a human, note and absent pointer, and counts only newly hidden rows", () => {
  const { h, e } = env();
  const output = path.join(h, "output");
  function invoke(by, note) {
    const fd = fs.openSync(output, "w");
    try {
      const result = spawnSync(process.execPath, [BIN, "tombstone", "old", "--by", by, "--note", note], {
        cwd: h, env: e, timeout: 10000, stdio: ["ignore", fd, fd],
      });
      assert.ifError(result.error);
      return { status: result.status, text: fs.readFileSync(output, "utf8") };
    } finally {
      fs.closeSync(fd);
    }
  }
  assert.equal(invoke("cc", "confirmed").status, 2);
  assert.equal(invoke("human", " ").status, 2);
  fs.mkdirSync(dirOf(h), { recursive: true });
  fs.writeFileSync(jpath(h, "old"), "{");
  assert.equal(invoke("human", "confirmed").status, 2);
  fs.unlinkSync(jpath(h, "old"));
  const dir = path.join(h, ".config", "orchestrator", "desk-daemon");
  fs.mkdirSync(dir, { recursive: true });
  const ledger = path.join(dir, "escalations.jsonl");
  const pages = ["one", "two", "child:1", "acked"].map((key) => ({ stream: "old", key }));
  pages.push({ stream: "live", key: "three" });
  const bytes = pages.map((row) => JSON.stringify(row)).join("\n") + "\n";
  fs.writeFileSync(ledger, bytes);
  withHome(h, () => {
    assert.equal(prunedStream("old"), null);
    appendAck("old", "acked", "RESOLVED", { resolved: true });
    const first = invoke("human", "confirmed");
    assert.equal(first.status, 0, first.text);
    assert.match(first.text, /2 pending escalation rows hidden/);
    const record = prunedStream("old");
    assert.deepEqual(record, { name: "old", repo: "", plan: null, pruned_at: record.pruned_at, note: "confirmed" });
    assert.match(invoke("human", "again").text, /0 pending escalation rows hidden/);
    assert.deepEqual(prunedStream("old"), record);
    assert.equal(fs.readFileSync(ledger, "utf8"), bytes);
  });
});

test("list prunes a done stream older than 14 days (all three files) and keeps younger ones", () => {
  const { h, plan, e } = env();
  for (const name of ["fresh", "gone"]) {
    assert.equal(run(h, e, "write", "--stream", name, "--plan", plan, "--next", "x").status, 0);
    assert.equal(run(h, e, "done", "--stream", name).status, 0);
    const s = stream(h, name);
    if (name === "gone") s.done_at = new Date(Date.now() - 15 * DAY).toISOString();
    fs.writeFileSync(jpath(h, name), JSON.stringify(s));
    fs.writeFileSync(path.join(dirOf(h), `${name}.events.jsonl`), "");
    fs.writeFileSync(path.join(dirOf(h), `${name}.acks.jsonl`), "");
  }
  assert.equal(run(h, e, "list").status, 0);
  for (const suffix of [".json", ".events.jsonl", ".acks.jsonl"]) {
    assert.equal(fs.existsSync(path.join(dirOf(h), `gone${suffix}`)), false, `gone${suffix} is pruned`);
    assert.equal(fs.existsSync(path.join(dirOf(h), `fresh${suffix}`)), true, `fresh${suffix} is kept`);
  }
});

// ------------------------------------------------------------------ the SessionStart hook

test("SessionStart hook: pending streams and the unhandled count; silent on resume, compact and once consumed", () => {
  const { h, plan, e } = env();
  assert.equal(hook(e, "clear").stdout, "", "no stream -> silent");
  assert.equal(hook(e, "startup").stdout, "");
  assert.equal(run(h, e, "write", "--stream", "m6a", "--plan", plan, "--next", "T6 named streams " + "x".repeat(200)).status, 0);
  const first = JSON.parse(hook(e, "clear").stdout).hookSpecificOutput;
  assert.equal(first.hookEventName, "SessionStart");
  const lines = first.additionalContext.split("\n");
  assert.match(lines[0], /^orchestrator stream m6a: next = T6 named streams /);
  assert.equal(lines[0].length, "orchestrator stream m6a: next = ".length + 120, "next is cut to 120 chars");
  assert.match(first.additionalContext, /When the owner types \/frood-next \(or asks to continue\), run \/frood-next <stream> for the named stream/);
  assert.equal(hook(e, "resume").stdout, "");
  assert.equal(hook(e, "compact").stdout, "");

  withHome(h, () => appendEvent("m6a", { key: "run:worker-r1:done", kind: "run-done", run: "worker-r1", out: "o", agent: "worker" }));
  assert.match(hook(e, "clear").stdout, /1 unhandled desk events across 1 streams — run \/frood-desk/);
  withHome(h, () => appendAck("m6a", "run:worker-r1:done", "ESCALATE none o"));
  assert.doesNotMatch(hook(e, "clear").stdout, /unhandled/);
  assert.equal(run(h, e, "consume", "--stream", "m6a").status, 0);
  assert.equal(hook(e, "clear").stdout, "", "a consumed stream is not announced");
});

test("SessionStart hook lists at most six pending streams, newest first", () => {
  const { h, plan, e } = env();
  for (let i = 0; i < 8; i++) {
    assert.equal(run(h, e, "write", "--stream", `s${i}`, "--plan", plan, "--next", `n${i}`).status, 0);
  }
  const out = JSON.parse(hook(e, "clear").stdout).hookSpecificOutput.additionalContext;
  const shown = out.split("\n").filter((l) => l.startsWith("orchestrator stream "));
  assert.equal(shown.length, 6);
  assert.match(shown[0], /^orchestrator stream s7: next = n7$/);
});

test("SessionStart hook falls back to streams/*.json when handoff.mjs cannot be imported", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "m5", "--plan", plan, "--next", "board adapter").status, 0);
  const broken = { ...e, ORCH_REPO: path.join(h, "no-such-repo") };
  const out = hook(broken, "clear").stdout;
  assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /^orchestrator stream m5: next = board adapter/);
  // the fallback is read-only: no events are read, so the desk count is never claimed
  assert.doesNotMatch(out, /unhandled/);
  // and a garbage legacy file never breaks session start
  const legacy = path.join(h, ".config", "orchestrator", "handoff.json");
  fs.writeFileSync(legacy, "{broken");
  assert.equal(hook(broken, "clear").status, 0);
});

test("withStreamLock never deletes a lock that was reclaimed by a new owner while fn ran", () => {
  const { h } = env();
  const lock = path.join(dirOf(h), "m6a.lock");
  withHome(h, () => {
    withStreamLock("m6a", () => {
      // simulate a reclaim: another holder now owns the directory
      fs.writeFileSync(path.join(lock, "owner"), JSON.stringify({ pid: process.pid + 1, pid_start: "other", at: new Date().toISOString() }));
    });
    assert.ok(fs.existsSync(lock), "the new owner's lock survives the old holder's finally");
    fs.rmSync(lock, { recursive: true, force: true });
    withStreamLock("m6a", () => {});
    assert.ok(!fs.existsSync(lock), "a lock that is still ours is released");
  });
});

// ---------------------------------------------------------------- session title (UserPromptSubmit)
const titleHook = (e, prompt, cwd = "C:/x/acme-app") =>
  spawnSync(process.execPath, [HOOK], { env: e, input: JSON.stringify({ session_id: "x", hook_event_name: "UserPromptSubmit", prompt, cwd }), encoding: "utf8" });
const titleOf = (r) => (r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.sessionTitle : "");

test("UserPromptSubmit: /frood-next names the tab after the stream's module, not the command", () => {
  const { h, plan, e } = env();
  const repo = path.join(h, "acme-app");
  fs.mkdirSync(repo, { recursive: true });
  const next = "/frood-gauntlet .opencode/plans/plan-widgets.md R4 — UI on the thread view; worktree worktree/w-r4";
  assert.equal(run(h, e, "write", "--stream", "default", "--plan", plan, "--next", next, "--repo", repo).status, 0);
  const r = titleHook(e, "/frood-next");
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, "UserPromptSubmit");
  assert.equal(out.sessionTitle, "[default] acme-app: R4 — UI on the thread view");
  assert.equal(titleOf(titleHook(e, "/frood-next default")), "[default] acme-app: R4 — UI on the thread view");
  assert.ok(titleOf(titleHook(e, "/frood-next default")).length <= 60);
});

test("UserPromptSubmit: /frood-gauntlet titles from its args; other prompts and unknown streams print nothing", () => {
  const { e } = env();
  // gauntlet path has no stream, so no prefix
  assert.equal(titleOf(titleHook(e, "/frood-gauntlet .opencode/plans/plan-widgets.md R4")), "acme-app: R4 — widgets");
  for (const p of ["resume", "/frood-next nosuch", "/frood-next", "fix the /frood-next bug"]) {
    const r = titleHook(e, p);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "", p);
  }
});

test("UserPromptSubmit: two pending streams and a bare /frood-next set no title (never guess)", () => {
  const { h, plan, e } = env();
  const repo = path.join(h, "test-repo");
  fs.mkdirSync(repo, { recursive: true });
  assert.equal(run(h, e, "write", "--stream", "a", "--plan", plan, "--next", "/frood-gauntlet p.md M1", "--repo", repo).status, 0);
  assert.equal(run(h, e, "write", "--stream", "b", "--plan", plan, "--next", "/frood-gauntlet p.md M2", "--repo", repo).status, 0);
  assert.equal(titleHook(e, "/frood-next").stdout, "");
  assert.match(titleOf(titleHook(e, "/frood-next b")), /^\[b\] test-repo: M2 — p$/);
});

test("UserPromptSubmit: title respects TITLE_MAX on composed string with stream prefix", () => {
  const { h, plan, e } = env();
  const repo = path.join(h, "acme-app");
  fs.mkdirSync(repo, { recursive: true });
  // Long title that will exceed 60 chars when prefixed with "[default] "
  const longNext = "/frood-gauntlet .opencode/plans/plan.md R1 — " + "x".repeat(60);
  assert.equal(run(h, e, "write", "--stream", "default", "--plan", plan, "--next", longNext, "--repo", repo).status, 0);
  const title = titleOf(titleHook(e, "/frood-next default"));
  assert.ok(title.length <= 60, `title length ${title.length} exceeds TITLE_MAX`);
  assert.match(title, /^\[default\] acme-app: R1 — x+$/);
});

test("UserPromptSubmit: long stream name eats title body but still truncates at TITLE_MAX", () => {
  const { h, plan, e } = env();
  const repo = path.join(h, "acme-app");
  fs.mkdirSync(repo, { recursive: true });
  // Long stream name (40 chars max per NAME_RE) - the prefix "[...] " takes most of TITLE_MAX
  const longStream = "very-long-stream-name-that-is-valid"; // 39 chars
  const next = "/frood-gauntlet .opencode/plans/plan.md R1 — some work";
  assert.equal(run(h, e, "write", "--stream", longStream, "--plan", plan, "--next", next, "--repo", repo).status, 0);
  const title = titleOf(titleHook(e, "/frood-next " + longStream));
  assert.ok(title.length <= 60, `title length ${title.length} exceeds TITLE_MAX`);
  assert.match(title, /^\[very-long-stream-name-that-is-valid\] /);
  // The stream prefix should be present even if it leaves little room for the body
});

// ------------------------------------------------------------------ stream lease (claim / release)

const LEASE = ["held_by", "held_session", "held_at", "taken_from", "handback_to"];
const leaseLines = (h, n) => {
  try {
    return fs.readFileSync(path.join(dirOf(h), `${n}.lease.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const eventsRaw = (h, n) => {
  try {
    return fs.readFileSync(path.join(dirOf(h), `${n}.events.jsonl`), "utf8");
  } catch {
    return "";
  }
};
function leased() {
  const x = env();
  assert.equal(run(x.h, x.e, "write", "--stream", "s1", "--plan", x.plan, "--next", "M1").status, 0);
  return x;
}

test("claim on a free stream sets the holder; claim again by the same session refreshes claim.at and keeps held_at", () => {
  const { e, h } = leased();
  const c = run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "sess-1");
  assert.equal(c.status, 0);
  assert.equal(c.stderr, "");
  const o = JSON.parse(c.stdout);
  assert.equal(o.held_by, "cc");
  assert.equal(o.held_session, "sess-1");
  assert.equal(o.taken_from, null);
  assert.equal(o.handback_to, null);
  assert.ok(o.held_at);
  const before = stream(h, "s1");
  // same session again -> refresh claim.at, held_at unchanged
  const c2 = run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "sess-1");
  assert.equal(c2.status, 0);
  const after = stream(h, "s1");
  assert.equal(after.held_at, before.held_at);
  assert.equal(after.held_session, "sess-1");
  assert.ok(after.claim.at > before.claim.at, "claim.at should move on refresh");
  for (const k of ["written_at", "consumed_at", "next", "done", "waiting", "status", "done_at", "followups_deferred"]) assert.equal(after[k], before[k], k);
});

test("claim by the other harness without --takeover: exit 3, exact stderr, file untouched", () => {
  const { e, h } = leased();
  const first = JSON.parse(run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "sess-1").stdout);
  const bytes = fs.readFileSync(jpath(h, "s1"));
  const c = run(h, e, "claim", "--stream", "s1", "--by", "oc");
  assert.equal(c.status, 3);
  assert.equal(c.stdout, "");
  assert.equal(c.stderr.trim(), `handoff: stream s1 held by cc (session sess-1) since ${first.held_at}`);
  assert.deepEqual(fs.readFileSync(jpath(h, "s1")), bytes);
});

test("claim --takeover records taken_from and a lease line, never an event; two takeovers both recorded", () => {
  const { e, h } = leased();
  run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "a1");
  const evBefore = eventsRaw(h, "s1");
  const t = run(h, e, "claim", "--stream", "s1", "--by", "oc", "--session", "b1", "--takeover");
  assert.equal(t.status, 0);
  const o = JSON.parse(t.stdout);
  assert.equal(o.held_by, "oc");
  assert.equal(o.taken_from, "cc");
  let lines = leaseLines(h, "s1");
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0], { key: `takeover:${o.held_at}`, kind: "takeover", from: "cc", from_session: "a1", to: "oc", to_session: "b1", at: o.held_at });
  // a takeover with --session appends a claim event too
  const evAfter = eventsRaw(h, "s1").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(evAfter.length, evBefore.split("\n").filter(Boolean).length + 1);
  assert.deepEqual(evAfter[evAfter.length - 1], {
    key: `claim:s1:b1`, kind: "claim", event: "claim", session: "b1", by: "oc", at: evAfter[evAfter.length - 1].at,
  });
  const t2 = run(h, e, "claim", "--stream", "s1", "--by", "cc", "--takeover");
  assert.equal(t2.status, 0);
  lines = leaseLines(h, "s1");
  assert.equal(lines.length, 2);
  assert.equal(lines[1].from, "oc");
  assert.equal(lines[1].to_session, null);
  assert.equal(JSON.parse(t2.stdout).taken_from, "oc");
});

test("after a takeover the lock dir is gone, the lock is usable, and unhandled() is empty", () => {
  const { e, h } = leased();
  run(h, e, "claim", "--stream", "s1", "--by", "cc");
  assert.equal(run(h, e, "claim", "--stream", "s1", "--by", "oc", "--takeover").status, 0);
  assert.equal(fs.existsSync(path.join(dirOf(h), "s1.lock")), false);
  withHome(h, () => {
    assert.equal(withStreamLock("s1", () => "ok"), "ok");
    assert.deepEqual(unhandled("s1"), []);
  });
});

test("claim on a missing, parked and done stream exits 1", () => {
  const { e, h, plan } = leased();
  const m = run(h, e, "claim", "--stream", "nope", "--by", "cc");
  assert.equal(m.status, 1);
  assert.equal(m.stderr.trim(), "handoff: no stream nope");
  run(h, e, "write", "--stream", "pk", "--plan", plan, "--next", "x", "--status", "parked");
  const p = run(h, e, "claim", "--stream", "pk", "--by", "cc");
  assert.equal(p.status, 1);
  assert.equal(p.stderr.trim(), "handoff: stream pk is parked");
  run(h, e, "done", "--stream", "s1");
  const d = run(h, e, "claim", "--stream", "s1", "--by", "cc");
  assert.equal(d.status, 1);
  assert.equal(d.stderr.trim(), "handoff: stream s1 is done");
});

test("release: ours clears the holder and keeps taken_from; --to records a handback; free is a no-op; other is refused", () => {
  const { e, h } = leased();
  run(h, e, "claim", "--stream", "s1", "--by", "cc");
  run(h, e, "claim", "--stream", "s1", "--by", "oc", "--takeover");
  const r = run(h, e, "release", "--stream", "s1", "--by", "oc");
  assert.equal(r.status, 0);
  const o = JSON.parse(r.stdout);
  assert.deepEqual([o.held_by, o.held_session, o.held_at, o.handback_to, o.taken_from], [null, null, null, null, "cc"]);
  assert.equal(leaseLines(h, "s1").length, 1, "no handback line without --to");
  const bytes = fs.readFileSync(jpath(h, "s1"));
  assert.equal(run(h, e, "release", "--stream", "s1", "--by", "cc").status, 0);
  assert.deepEqual(fs.readFileSync(jpath(h, "s1")), bytes);
  run(h, e, "claim", "--stream", "s1", "--by", "cc");
  const bytes2 = fs.readFileSync(jpath(h, "s1"));
  const x = run(h, e, "release", "--stream", "s1", "--by", "oc");
  assert.equal(x.status, 3);
  assert.match(x.stderr, /^handoff: stream s1 held by cc \(session -\) since /);
  assert.deepEqual(fs.readFileSync(jpath(h, "s1")), bytes2);
  const t = run(h, e, "release", "--stream", "s1", "--by", "cc", "--to", "oc");
  assert.equal(t.status, 0);
  assert.equal(JSON.parse(t.stdout).handback_to, "oc");
  const lines = leaseLines(h, "s1");
  assert.equal(lines.length, 2);
  assert.equal(lines[1].kind, "handback");
  assert.equal(lines[1].key, `handback:${lines[1].at}`);
  assert.deepEqual([lines[1].from, lines[1].to], ["cc", "oc"]);
  assert.equal(run(h, e, "release", "--stream", "s1", "--by", "cc", "--to", "cc").status, 0);
  assert.equal(stream(h, "s1").handback_to, "cc");
  assert.equal(JSON.parse(run(h, e, "claim", "--stream", "s1", "--by", "oc").stdout).handback_to, null);
});

test("write keeps all five lease fields; consume keeps the lease; done clears the holder", () => {
  const { e, h, plan } = leased();
  run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "k1");
  run(h, e, "claim", "--stream", "s1", "--by", "oc", "--takeover");
  run(h, e, "claim", "--stream", "s1", "--by", "cc", "--takeover");
  const before = stream(h, "s1");
  assert.equal(run(h, e, "write", "--stream", "s1", "--plan", plan, "--next", "M2").status, 0);
  const w = stream(h, "s1");
  for (const k of LEASE) assert.equal(w[k], before[k], k);
  assert.equal(w.taken_from, "oc");
  assert.equal(run(h, e, "consume", "--stream", "s1").status, 0);
  const c = stream(h, "s1");
  assert.ok(c.consumed_at);
  for (const k of LEASE) assert.equal(c[k], before[k], k);
  assert.equal(run(h, e, "done", "--stream", "s1").status, 0);
  const d = stream(h, "s1");
  assert.deepEqual([d.held_by, d.held_session, d.held_at], [null, null, null]);
  assert.equal(d.taken_from, "oc");
});

test("write --by / note --by are refused when the other harness holds the lease, allowed when ours or free", () => {
  const { e, h, plan } = leased();
  assert.equal(run(h, e, "write", "--stream", "s1", "--plan", plan, "--next", "free", "--by", "oc").status, 0);
  assert.equal(stream(h, "s1").held_by, null, "a write does not claim");
  assert.equal(run(h, e, "note", "--stream", "s1", "--next", "n-free", "--by", "oc").status, 0);
  run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "z");
  const bytes = fs.readFileSync(jpath(h, "s1"));
  for (const args of [["write", "--stream", "s1", "--plan", plan, "--next", "bad", "--by", "oc"], ["note", "--stream", "s1", "--next", "bad", "--by", "oc"]]) {
    const r = run(h, e, ...args);
    assert.equal(r.status, 3);
    assert.match(r.stderr, /^handoff: stream s1 held by cc \(session z\) since /);
    assert.deepEqual(fs.readFileSync(jpath(h, "s1")), bytes);
  }
  assert.equal(run(h, e, "write", "--stream", "s1", "--plan", plan, "--next", "ours", "--by", "cc").status, 0);
  assert.equal(run(h, e, "note", "--stream", "s1", "--next", "n-ours", "--by", "cc").status, 0);
  assert.equal(stream(h, "s1").held_by, "cc");
  assert.equal(run(h, e, "note", "--stream", "s1", "--next", "no-by").status, 0, "no --by: back-compat");
});

test("a legacy pointer without lease keys shows five nulls and can be claimed; list --json has the fields", () => {
  const { e, h, plan } = env();
  fs.mkdirSync(dirOf(h), { recursive: true });
  fs.writeFileSync(jpath(h, "old"), JSON.stringify({ name: "old", repo: "", plan, status: "active", next: "n", done: "", waiting: "", written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null }));
  const s = JSON.parse(run(h, e, "show", "--stream", "old").stdout);
  for (const k of LEASE) assert.equal(s[k], null, k);
  assert.equal(s.state, "pending");
  const l = JSON.parse(run(h, e, "list", "--json").stdout);
  for (const k of LEASE) assert.equal(l[0][k], null, k);
  const c = run(h, e, "claim", "--stream", "old", "--by", "oc");
  assert.equal(c.status, 0);
  assert.equal(JSON.parse(c.stdout).held_by, "oc");
  assert.equal(JSON.parse(run(h, e, "list", "--json").stdout)[0].held_by, "oc");
});

test("the table shows held-by and handed-back lines under the row, columns unchanged", () => {
  const { e, h } = leased();
  const plain = run(h, e, "list").stdout;
  run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "q");
  const held = run(h, e, "list").stdout.split("\n");
  assert.equal(held[0], plain.split("\n")[0], "header line unchanged");
  assert.match(held[1], /^s1\s+pending\s+0h\s+M1$/);
  assert.match(held[2], /^ {2}held by cc \(session q\) since \d{4}-/);
  run(h, e, "release", "--stream", "s1", "--by", "cc", "--to", "oc");
  const back = run(h, e, "list").stdout.split("\n");
  assert.equal(back[2], "  handed back to oc");
});

test("bad --by / --to / --session and a missing --stream exit 2", () => {
  const { e, h } = leased();
  const cases = [
    [["claim", "--stream", "s1", "--by", "xx"], "handoff: --by must be cc or oc or codex"],
    [["claim", "--stream", "s1"], "handoff: --by must be cc or oc or codex"],
    [["release", "--stream", "s1", "--by", "cc", "--to", "zz"], "handoff: --to must be cc or oc or codex"],
    [["claim", "--stream", "s1", "--by", "cc", "--session", "bad id!"], "handoff: bad --session"],
    [["claim", "--by", "cc"], "handoff: --stream is required"],
    [["release", "--by", "cc"], "handoff: --stream is required"],
  ];
  for (const [args, msg] of cases) {
    const r = run(h, e, ...args);
    assert.equal(r.status, 2, args.join(" "));
    assert.equal(r.stderr.trim(), msg);
  }
  assert.equal(run(h, e, "write", "--stream", "s1", "--plan", "x", "--next", "y", "--by", "nope").status, 2);
  assert.equal(run(h, e, "note", "--stream", "s1", "--by", "nope").status, 2);
});

test("concurrent claim by two harnesses: exactly one wins, the other gets exit 3", async () => {
  const { e, h } = leased();
  const go = (by) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [BIN, "claim", "--stream", "s1", "--by", by], { env: e, cwd: h });
      p.on("close", (code) => resolve(code));
    });
  const codes = (await Promise.all([go("cc"), go("oc")])).sort();
  assert.deepEqual(codes, [0, 3]);
});

test("pruneStream (list of an old done stream) removes the lease file too", () => {
  const { e, h } = leased();
  run(h, e, "claim", "--stream", "s1", "--by", "cc");
  run(h, e, "claim", "--stream", "s1", "--by", "oc", "--takeover");
  run(h, e, "done", "--stream", "s1");
  const p = stream(h, "s1");
  p.done_at = new Date(Date.now() - 20 * DAY).toISOString();
  fs.writeFileSync(jpath(h, "s1"), JSON.stringify(p));
  assert.ok(fs.existsSync(path.join(dirOf(h), "s1.lease.jsonl")));
  assert.equal(run(h, e, "list").status, 0);
  assert.equal(fs.existsSync(path.join(dirOf(h), "s1.lease.jsonl")), false);
  assert.equal(fs.existsSync(jpath(h, "s1")), false);
});

// ------------------------------------------------------------------ session claim (with --session)

test("claim --session: first claim ok; same session refresh moves at; different session + fresh claim -> exit 4 naming holder; --takeover wins and records taken_from", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "c1", "--plan", plan, "--next", "M1").status, 0);

  // first claim by sess-a
  const c1 = run(h, e, "claim", "--stream", "c1", "--by", "cc", "--session", "sess-a");
  assert.equal(c1.status, 0);
  const o1 = JSON.parse(c1.stdout);
  assert.equal(o1.claim.session, "sess-a");
  assert.ok(o1.claim.at);
  assert.equal(o1.claim.taken_from, null);
  const at1 = o1.claim.at;

  // same session refresh -> exit 0, at moves
  const c2 = run(h, e, "claim", "--stream", "c1", "--by", "cc", "--session", "sess-a");
  assert.equal(c2.status, 0);
  const o2 = JSON.parse(c2.stdout);
  assert.equal(o2.claim.session, "sess-a");
  assert.ok(o2.claim.at > at1, "at should move on refresh");
  assert.equal(o2.claim.taken_from, null, "taken_from stays null on refresh");

  // different session with fresh claim -> exit 4, names holder and age
  const c3 = run(h, e, "claim", "--stream", "c1", "--by", "cc", "--session", "sess-b");
  assert.equal(c3.status, 4);
  assert.match(c3.stderr, /handoff: stream c1 claimed by session sess-a \(.+ ago\); re-run with --takeover to take it over/);
  // file unchanged
  const s3 = stream(h, "c1");
  assert.equal(s3.claim.session, "sess-a");
  assert.equal(s3.claim.taken_from, null);

  // takeover wins, records taken_from
  const c4 = run(h, e, "claim", "--stream", "c1", "--by", "cc", "--session", "sess-b", "--takeover");
  assert.equal(c4.status, 0);
  const o4 = JSON.parse(c4.stdout);
  assert.equal(o4.claim.session, "sess-b");
  assert.equal(o4.claim.taken_from, "sess-a");
  assert.ok(o4.claim.at > o2.claim.at);
});

test("claim --session: stale claim (via ORCH_CLAIM_TTL_MIN=0) auto-expires; note on stderr", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "c2", "--plan", plan, "--next", "M1").status, 0);

  // claim by sess-a
  run(h, e, "claim", "--stream", "c2", "--by", "cc", "--session", "sess-a");

  // now claim by sess-b with TTL=0 (every claim is stale) -> should auto-expire
  const c = runWithEnv(h, e, { ORCH_CLAIM_TTL_MIN: "0" }, "claim", "--stream", "c2", "--by", "cc", "--session", "sess-b");
  assert.equal(c.status, 0);
  const o = JSON.parse(c.stdout);
  assert.equal(o.claim.session, "sess-b");
  assert.equal(o.claim.taken_from, "sess-a");
  assert.match(c.stderr, /claim by session sess-a on stream c2 expired \(.+ ago\); replaced/);
});

test("claim --session: stale claim (old timestamp) auto-expires", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "c3", "--plan", plan, "--next", "M1").status, 0);

  // claim by sess-a with old timestamp (20 minutes ago, TTL=10 min)
  const oldTime = new Date(Date.now() - 20 * 60_000).toISOString();
  writeClaimWithTime(h, "c3", { session: "sess-a", at: oldTime, taken_from: null }, oldTime);

  // claim by sess-b with TTL=10 min -> should auto-expire
  const c = runWithEnv(h, e, { ORCH_CLAIM_TTL_MIN: "10" }, "claim", "--stream", "c3", "--by", "cc", "--session", "sess-b");
  assert.equal(c.status, 0);
  const o = JSON.parse(c.stdout);
  assert.equal(o.claim.session, "sess-b");
  assert.equal(o.claim.taken_from, "sess-a");
  assert.match(c.stderr, /claim by session sess-a on stream c3 expired \(.+ ago\); replaced/);
});

test("consume --session mirrors claim: first ok; same session refresh; different session fresh -> exit 4; --takeover wins", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "c4", "--plan", plan, "--next", "M1").status, 0);

  // first consume by sess-a (creates claim)
  const c1 = run(h, e, "consume", "--stream", "c4", "--session", "sess-a");
  assert.equal(c1.status, 0);
  const o1 = JSON.parse(c1.stdout);
  assert.ok(o1.consumed_at);
  assert.equal(o1.claim.session, "sess-a");
  const at1 = o1.claim.at;

  // same session refresh -> exit 0, claim.at moves
  const c2 = run(h, e, "consume", "--stream", "c4", "--session", "sess-a");
  assert.equal(c2.status, 0);
  const o2 = JSON.parse(c2.stdout);
  assert.equal(o2.claim.session, "sess-a");
  assert.ok(o2.claim.at > at1);

  // different session with fresh claim -> exit 4
  const c3 = run(h, e, "consume", "--stream", "c4", "--session", "sess-b");
  assert.equal(c3.status, 4);
  assert.match(c3.stderr, /handoff: stream c4 claimed by session sess-a \(.+ ago\); re-run with --takeover to take it over/);
  // file unchanged
  const s3 = stream(h, "c4");
  assert.equal(s3.claim.session, "sess-a");

  // takeover wins
  const c4 = run(h, e, "consume", "--stream", "c4", "--session", "sess-b", "--takeover");
  assert.equal(c4.status, 0);
  const o4 = JSON.parse(c4.stdout);
  assert.equal(o4.claim.session, "sess-b");
  assert.equal(o4.claim.taken_from, "sess-a");
});

test("claim/consume without --session: existing tests still pass (byte-identical behaviour)", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "c5", "--plan", plan, "--next", "M1").status, 0);

  // claim without --session still works
  const c1 = run(h, e, "claim", "--stream", "c5", "--by", "cc");
  assert.equal(c1.status, 0);
  const o1 = JSON.parse(c1.stdout);
  assert.equal(o1.held_by, "cc");
  assert.equal(o1.held_session, null);
  assert.equal(o1.claim, null, "no session -> no claim written");

  // consume without --session still works
  const c2 = run(h, e, "consume", "--stream", "c5");
  assert.equal(c2.status, 0);
  const o2 = JSON.parse(c2.stdout);
  assert.ok(o2.consumed_at);
  assert.equal(o2.claim, null, "no session -> claim stays null");

  // claim then claim other harness without takeover -> exit 3 (lease refusal)
  run(h, e, "claim", "--stream", "c5", "--by", "cc");
  const c3 = run(h, e, "claim", "--stream", "c5", "--by", "oc");
  assert.equal(c3.status, 3);
  assert.match(c3.stderr, /handoff: stream c5 held by cc/);
});

// ------------------------------------------------------------------ board-ticket guard (exit 6)

// A scratch repo whose .opencode/board holds one `working` ticket (id == stream name "s1") owned by sess-a,
// fresh (updated now) and with no worker pid: live through the ticket's `updated`.
function boardEnv() {
  const { h, plan, e } = env();
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orch-board-")));
  // repo is the stream's `--repo` and the cwd these tests run from, so it must be a git repo for repo scope.
  spawnSync("git", ["init", "-q"], { cwd: repo, stdio: "ignore" });
  const board = path.join(repo, ".opencode", "board");
  const tickets = path.join(board, "tickets");
  fs.mkdirSync(tickets, { recursive: true });
  fs.writeFileSync(path.join(board, "adapter.json"), JSON.stringify({ base: "origin/main", branch_prefix: "", gates: [], stale_minutes: 45 }));
  const id = "s1";
  const now = new Date().toISOString();
  const ticket = {
    schema: 1, id, title: "t", stage: "working",
    epoch: 0, mandate_path: "/x/m.md", scope: [], blast_radius: [],
    egm: { required: false, status: "waived", triggers: [] },
    worktree: null, base_sha: null,
    assignment: { owner: "sess-a", session: "sess-a", harness: "cc", since: now, missed_sweeps: 0, worker: null },
    blocked: null, closed: null, rounds: [], signoffs: [], gates: [], history: [],
    senior: { required: false, reasons: [] },
    created: now, updated: now,
  };
  const ticketFile = path.join(tickets, `${id}.json`);
  fs.writeFileSync(ticketFile, JSON.stringify(ticket));
  return { h, plan, e, repo, id, ticketFile };
}

test("claim --session: live board ticket owned by another session -> exit 6 with the documented line, file unchanged", () => {
  const { h, plan, e, repo, id } = boardEnv();
  assert.equal(run(repo, e, "write", "--stream", id, "--plan", plan, "--next", "M1", "--repo", repo).status, 0);
  const bytes = fs.readFileSync(jpath(h, id));
  const c = run(repo, e, "claim", "--stream", id, "--by", "cc", "--session", "sess-b");
  assert.equal(c.status, 6);
  assert.match(c.stderr, new RegExp(`handoff: stream ${id} ticket ${id} is worked by session sess-a \\(board, updated \\d+s ago\\); re-run with --takeover to take it over`));
  assert.deepEqual(fs.readFileSync(jpath(h, id)), bytes, "a refused claim writes nothing");
});

test("claim --session: same session as the ticket owner -> exit 0", () => {
  const { h, plan, e, repo, id } = boardEnv();
  assert.equal(run(repo, e, "write", "--stream", id, "--plan", plan, "--next", "M1", "--repo", repo).status, 0);
  const c = run(repo, e, "claim", "--stream", id, "--by", "cc", "--session", "sess-a");
  assert.equal(c.status, 0);
  assert.equal(JSON.parse(c.stdout).claim.session, "sess-a");
});

test("claim --session: dead ticket owner (stale updated, no live pid) -> exit 0", () => {
  const { h, plan, e, repo, id, ticketFile } = boardEnv();
  const ticket = JSON.parse(fs.readFileSync(ticketFile, "utf8"));
  ticket.updated = new Date(Date.now() - 100 * 60_000).toISOString(); // older than stale_minutes (45 min)
  ticket.assignment.worker = { pid: 999999999, started: ticket.updated, out_path: path.join(repo, "out.md") };
  fs.writeFileSync(ticketFile, JSON.stringify(ticket));
  assert.equal(run(repo, e, "write", "--stream", id, "--plan", plan, "--next", "M1", "--repo", repo).status, 0);
  const c = run(repo, e, "claim", "--stream", id, "--by", "cc", "--session", "sess-b");
  assert.equal(c.status, 0);
});

test("claim --session: ticket with missing or unparseable updated is not live -> exit 0", () => {
  // null < X coerces to 0, so an unknown age used to look fresh ("updated 0s ago")
  // and wrongly refuse with exit 6. Unknown age is not live: no busy refusal.
  for (const [label, mutate] of [
    ["missing updated", (t) => { delete t.updated; }],
    ["unparseable updated", (t) => { t.updated = "not-a-date"; }],
  ]) {
    const { h, plan, e, repo, id, ticketFile } = boardEnv();
    const ticket = JSON.parse(fs.readFileSync(ticketFile, "utf8"));
    ticket.assignment.worker = null; // no live pid either
    mutate(ticket);
    fs.writeFileSync(ticketFile, JSON.stringify(ticket));
    assert.equal(run(repo, e, "write", "--stream", id, "--plan", plan, "--next", "M1", "--repo", repo).status, 0);
    const c = run(repo, e, "claim", "--stream", id, "--by", "cc", "--session", "sess-b");
    assert.equal(c.status, 0, `${label}: expected not busy (exit 0), got ${c.status}: ${c.stderr}`);
    assert.equal(stream(h, id).claim.session, "sess-b", `${label}: claim was written`);
  }
});

test("claim --session --takeover: live board ticket -> exit 0 plus a board takeover lease line", () => {
  const { h, plan, e, repo, id } = boardEnv();
  assert.equal(run(repo, e, "write", "--stream", id, "--plan", plan, "--next", "M1", "--repo", repo).status, 0);
  const c = run(repo, e, "claim", "--stream", id, "--by", "cc", "--session", "sess-b", "--takeover");
  assert.equal(c.status, 0);
  const lines = leaseLines(h, id);
  const takeover = lines.filter((l) => l.kind === "takeover" && l.from === "board");
  assert.equal(takeover.length, 1, `expected one board takeover line, got ${lines.length}`);
  assert.deepEqual(takeover[0], { key: takeover[0].key, kind: "takeover", from: "board", from_session: "sess-a", to: "cc", to_session: "sess-b", at: takeover[0].at });
});

test("claim --session: no board dir -> unchanged (exit 0)", () => {
  const { h, plan, e } = env();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "orch-noboard-"));
  // the stream's repo is h (a git repo, the cwd), so it is in scope; no board in h -> guard passes
  assert.equal(run(h, e, "write", "--stream", "n1", "--plan", plan, "--next", "M1", "--repo", h).status, 0);
  assert.equal(run(h, e, "claim", "--stream", "n1", "--by", "cc", "--session", "sess-b").status, 0);
});

test("claim --session: board without the ticket file -> unchanged (exit 0)", () => {
  const { h, plan, e } = env();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "orch-noticket-"));
  const board = path.join(repo, ".opencode", "board");
  fs.mkdirSync(path.join(board, "tickets"), { recursive: true });
  fs.writeFileSync(path.join(board, "adapter.json"), JSON.stringify({ base: "origin/main", branch_prefix: "", gates: [], stale_minutes: 45 }));
  assert.equal(run(h, e, "write", "--stream", "n2", "--plan", plan, "--next", "M1", "--repo", h).status, 0);
  assert.equal(run(h, e, "claim", "--stream", "n2", "--by", "cc", "--session", "sess-b").status, 0);
});

test("claim --session: corrupt ticket JSON -> unchanged (exit 0)", () => {
  const { h, plan, e, repo, id, ticketFile } = boardEnv();
  fs.writeFileSync(ticketFile, "{not json");
  assert.equal(run(repo, e, "write", "--stream", id, "--plan", plan, "--next", "M1", "--repo", repo).status, 0);
  assert.equal(run(repo, e, "claim", "--stream", id, "--by", "cc", "--session", "sess-b").status, 0);
});

test("claim --session: ticket stage shipped -> unchanged (exit 0)", () => {
  const { h, plan, e, repo, id, ticketFile } = boardEnv();
  const ticket = JSON.parse(fs.readFileSync(ticketFile, "utf8"));
  ticket.stage = "shipped";
  fs.writeFileSync(ticketFile, JSON.stringify(ticket));
  assert.equal(run(repo, e, "write", "--stream", id, "--plan", plan, "--next", "M1", "--repo", repo).status, 0);
  assert.equal(run(repo, e, "claim", "--stream", id, "--by", "cc", "--session", "sess-b").status, 0);
});

function splitTicket(ticketFile, owner, session) {
  const ticket = JSON.parse(fs.readFileSync(ticketFile, "utf8"));
  ticket.assignment = { owner, session, harness: "cc", since: ticket.updated, missed_sweeps: 0, worker: null };
  fs.writeFileSync(ticketFile, JSON.stringify(ticket));
}

test("claim/consume --session matches assignment.session when owner differs (regression: peer-a owner, sess-b session)", () => {
  // Stream A: claim/consume by sess-b (matches assignment.session) -> 0
  const { h, plan, e, repo, id, ticketFile } = boardEnv();
  splitTicket(ticketFile, "peer-a", "sess-b");
  assert.equal(run(repo, e, "write", "--stream", id, "--plan", plan, "--next", "M1", "--repo", repo).status, 0);
  const c1 = run(repo, e, "claim", "--stream", id, "--by", "cc", "--session", "sess-b");
  assert.equal(c1.status, 0, `claim by sess-b should be 0: ${c1.stderr}`);
  const c3 = run(repo, e, "consume", "--stream", id, "--session", "sess-b");
  assert.equal(c3.status, 0, `consume by sess-b should be 0: ${c3.stderr}`);
  assert.ok(stream(h, id).consumed_at);

  // Stream B: claim/consume by other (matches neither identity) -> 6 naming peer-a
  const b = boardEnv();
  splitTicket(b.ticketFile, "peer-a", "sess-b");
  assert.equal(run(b.repo, b.e, "write", "--stream", b.id, "--plan", b.plan, "--next", "M1", "--repo", b.repo).status, 0);
  const claimOther = run(b.repo, b.e, "claim", "--stream", b.id, "--by", "cc", "--session", "other");
  assert.equal(claimOther.status, 6);
  assert.match(claimOther.stderr, new RegExp(`handoff: stream ${b.id} ticket ${b.id} is worked by session peer-a \\(board, updated \\d+s ago\\); re-run with --takeover to take it over`));
  assert.equal(stream(b.h, b.id).claim, null, "refused claim writes nothing");
  const consumeOther = run(b.repo, b.e, "consume", "--stream", b.id, "--session", "other");
  assert.equal(consumeOther.status, 6);
  assert.match(consumeOther.stderr, new RegExp(`handoff: stream ${b.id} ticket ${b.id} is worked by session peer-a \\(board, updated \\d+s ago\\); re-run with --takeover to take it over`));
  assert.equal(stream(b.h, b.id).consumed_at, null, "refused consume writes nothing");
});

test("consume --session: live board ticket owned by another session -> exit 6 with the documented line", () => {
  const { h, plan, e, repo, id } = boardEnv();
  assert.equal(run(repo, e, "write", "--stream", id, "--plan", plan, "--next", "M1", "--repo", repo).status, 0);
  const c = run(repo, e, "consume", "--stream", id, "--session", "sess-b");
  assert.equal(c.status, 6);
  assert.match(c.stderr, new RegExp(`handoff: stream ${id} ticket ${id} is worked by session sess-a \\(board, updated \\d+s ago\\); re-run with --takeover to take it over`));
  assert.equal(stream(h, id).consumed_at, null, "a refused consume writes nothing");
});

test("consume --session: same session as the ticket owner -> exit 0 and consumed", () => {
  const { h, plan, e, repo, id } = boardEnv();
  assert.equal(run(repo, e, "write", "--stream", id, "--plan", plan, "--next", "M1", "--repo", repo).status, 0);
  const c = run(repo, e, "consume", "--stream", id, "--session", "sess-a");
  assert.equal(c.status, 0);
  assert.ok(JSON.parse(c.stdout).consumed_at);
  assert.equal(stream(h, id).claim.session, "sess-a");
});

test("consume --session: dead ticket owner (stale updated, no live pid) -> exit 0", () => {
  const { h, plan, e, repo, id, ticketFile } = boardEnv();
  const ticket = JSON.parse(fs.readFileSync(ticketFile, "utf8"));
  ticket.updated = new Date(Date.now() - 100 * 60_000).toISOString();
  ticket.assignment.worker = { pid: 999999999, started: ticket.updated, out_path: path.join(repo, "out.md") };
  fs.writeFileSync(ticketFile, JSON.stringify(ticket));
  assert.equal(run(repo, e, "write", "--stream", id, "--plan", plan, "--next", "M1", "--repo", repo).status, 0);
  const c = run(repo, e, "consume", "--stream", id, "--session", "sess-b");
  assert.equal(c.status, 0);
  assert.ok(stream(h, id).consumed_at);
});

test("consume --session --takeover: live board ticket -> exit 0 plus a board takeover lease line", () => {
  const { h, plan, e, repo, id } = boardEnv();
  assert.equal(run(repo, e, "write", "--stream", id, "--plan", plan, "--next", "M1", "--repo", repo).status, 0);
  const c = run(repo, e, "consume", "--stream", id, "--session", "sess-b", "--takeover");
  assert.equal(c.status, 0);
  const lines = leaseLines(h, id);
  const takeover = lines.filter((l) => l.kind === "takeover" && l.from === "board");
  assert.equal(takeover.length, 1);
  assert.deepEqual(takeover[0], { key: takeover[0].key, kind: "takeover", from: "board", from_session: "sess-a", to: null, to_session: "sess-b", at: takeover[0].at });
});

test("consume --session: no board / missing ticket / corrupt ticket / shipped stage -> unchanged (exit 0)", () => {
  const { h, plan, e } = env();
  // no board dir
  const r1 = fs.mkdtempSync(path.join(os.tmpdir(), "orch-c1-"));
  assert.equal(run(h, e, "write", "--stream", "c1", "--plan", plan, "--next", "M1", "--repo", h).status, 0);
  assert.equal(run(h, e, "consume", "--stream", "c1", "--session", "sess-b").status, 0);
  // board without ticket
  const r2 = fs.mkdtempSync(path.join(os.tmpdir(), "orch-c2-"));
  const b2 = path.join(r2, ".opencode", "board");
  fs.mkdirSync(path.join(b2, "tickets"), { recursive: true });
  fs.writeFileSync(path.join(b2, "adapter.json"), JSON.stringify({ base: "origin/main", branch_prefix: "", gates: [], stale_minutes: 45 }));
  assert.equal(run(h, e, "write", "--stream", "c2", "--plan", plan, "--next", "M1", "--repo", h).status, 0);
  assert.equal(run(h, e, "consume", "--stream", "c2", "--session", "sess-b").status, 0);
  // corrupt ticket
  const { repo, id, ticketFile } = boardEnv();
  fs.writeFileSync(ticketFile, "{not json");
  assert.equal(run(repo, e, "write", "--stream", id, "--plan", plan, "--next", "M1", "--repo", repo).status, 0);
  assert.equal(run(repo, e, "consume", "--stream", id, "--session", "sess-b").status, 0);
  // shipped ticket
  const { repo: r3, id: i3, ticketFile: f3 } = boardEnv();
  const t3 = JSON.parse(fs.readFileSync(f3, "utf8"));
  t3.stage = "shipped";
  fs.writeFileSync(f3, JSON.stringify(t3));
  assert.equal(run(h, e, "write", "--stream", i3, "--plan", plan, "--next", "M1", "--repo", h).status, 0);
  assert.equal(run(h, e, "consume", "--stream", i3, "--session", "sess-b").status, 0);
});

test("write clears claim; done clears claim; release by holder clears claim", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "c6", "--plan", plan, "--next", "M1").status, 0);
  run(h, e, "claim", "--stream", "c6", "--by", "cc", "--session", "sess-a");
  assert.equal(stream(h, "c6").claim.session, "sess-a");

  // write clears claim
  run(h, e, "write", "--stream", "c6", "--plan", plan, "--next", "M2", "--by", "cc");
  assert.equal(stream(h, "c6").claim, null, "write clears claim");

  // claim again, then done clears claim
  run(h, e, "claim", "--stream", "c6", "--by", "cc", "--session", "sess-b");
  assert.equal(stream(h, "c6").claim.session, "sess-b");
  run(h, e, "done", "--stream", "c6");
  assert.equal(stream(h, "c6").claim, null, "done clears claim");

  // claim again, then release by holder clears claim
  run(h, e, "write", "--stream", "c6", "--plan", plan, "--next", "M3");
  run(h, e, "claim", "--stream", "c6", "--by", "cc", "--session", "sess-c");
  assert.equal(stream(h, "c6").claim.session, "sess-c");
  run(h, e, "release", "--stream", "c6", "--by", "cc");
  assert.equal(stream(h, "c6").claim, null, "release by holder clears claim");
  assert.equal(stream(h, "c6").held_by, null);
});

test("claim --session unreadable at -> treated as stale and replaced", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "c7", "--plan", plan, "--next", "M1").status, 0);

  // manually write a claim with bad at
  const s = stream(h, "c7");
  s.claim = { session: "sess-old", at: "not-a-date", taken_from: null };
  fs.writeFileSync(jpath(h, "c7"), JSON.stringify(s, null, 2));

  // new claim should replace it
  const c = run(h, e, "claim", "--stream", "c7", "--by", "cc", "--session", "sess-new");
  assert.equal(c.status, 0);
  const o = JSON.parse(c.stdout);
  assert.equal(o.claim.session, "sess-new");
  assert.equal(o.claim.taken_from, "sess-old");
  assert.match(c.stderr, /claim by session sess-old on stream c7 had no readable at; replaced/);
});

test("readStream exposes claim as additive field (unknown-field readers keep working)", async () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "c8", "--plan", plan, "--next", "M1").status, 0);
  run(h, e, "claim", "--stream", "c8", "--by", "cc", "--session", "sess-x");

  const mod = await import(pathToFileURL(BIN).href);
  withHome(h, () => {
    const s = mod.readStream("c8");
    assert.ok(s);
    assert.equal(s.claim.session, "sess-x");
    assert.ok(s.claim.at);
    // also verify old fields still present
    assert.equal(s.name, "c8");
    assert.equal(s.next, "M1");
    assert.equal(s.state, "pending");
  });
});
test("streamTitle names the tab after the work: [stream] repo: module — what", () => {
  assert.equal(streamTitle({ name: "m6a", repo: "/r/sales-team-toolbox", next: "/frood-gauntlet plan-a.md m3 -- pipeline stages" }), "[m6a] sales-team-toolbox: m3 — pipeline stages");
  assert.equal(streamTitle({ name: "m6a", repo: "", next: "after /frood-desk merges: fresh tab → /frood-next m6a" }), "[m6a] after /frood-desk merges: fresh tab → /frood-next m6a");
  assert.equal(streamTitle({ name: "m6a", repo: "/r/x", next: "" }), "[m6a] x: m6a");
  assert.equal(streamTitle(null), "");
  assert.equal(streamTitle("nope"), "");
  const long = streamTitle({ name: "video-studio", repo: "r", next: "/frood-gauntlet plan-video-studio.md m3-pipeline-service -- " + "x".repeat(200) });
  assert.ok(long.length <= 60, long);
  assert.ok(long.startsWith("[video-studio] "), long);
});

// ------------------------------------------------------------------ progress write keeps claim

test("progress write --session matching claim keeps claim (at refreshed) and consumed_at; state stays consumed", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "p1", "--plan", plan, "--next", "M1").status, 0);
  run(h, e, "claim", "--stream", "p1", "--by", "cc", "--session", "sess-a");
  run(h, e, "consume", "--stream", "p1", "--session", "sess-a");
  const before = JSON.parse(run(h, e, "show", "--stream", "p1").stdout);
  assert.equal(before.claim.session, "sess-a");
  assert.equal(before.state, "consumed");
  assert.ok(before.consumed_at);
  assert.equal(before.held_by, "cc");
  assert.equal(before.held_session, "sess-a");
  const heldAtBefore = before.held_at;

  const w = run(h, e, "write", "--stream", "p1", "--plan", plan, "--next", "M2", "--session", "sess-a");
  assert.equal(w.status, 0);
  const after = JSON.parse(run(h, e, "show", "--stream", "p1").stdout);
  assert.equal(after.claim.session, "sess-a", "claim kept by progress write");
  assert.ok(after.claim.at > before.claim.at, "claim.at refreshed on progress write");
  assert.ok(after.consumed_at, "consumed_at kept");
  assert.equal(after.state, "consumed", "state stays consumed");
  assert.equal(after.held_by, before.held_by, "held_by untouched");
  assert.equal(after.held_session, before.held_session, "held_session untouched");
  assert.equal(after.held_at, heldAtBefore, "held_at untouched");
});

test("progress write --session A --release clears claim and consumed_at; state becomes pending", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "p2", "--plan", plan, "--next", "M1").status, 0);
  run(h, e, "claim", "--stream", "p2", "--by", "cc", "--session", "sess-a");
  run(h, e, "consume", "--stream", "p2", "--session", "sess-a");
  const w = run(h, e, "write", "--stream", "p2", "--plan", plan, "--next", "M2", "--session", "sess-a", "--release");
  assert.equal(w.status, 0);
  const after = JSON.parse(run(h, e, "show", "--stream", "p2").stdout);
  assert.equal(after.claim, null, "claim cleared by --release");
  assert.equal(after.consumed_at, null, "consumed_at cleared by --release");
  assert.equal(after.state, "pending", "state becomes pending");
});

test("write --session B (different session) is a true handoff: clears claim, state pending", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "p3", "--plan", plan, "--next", "M1").status, 0);
  run(h, e, "claim", "--stream", "p3", "--by", "cc", "--session", "sess-a");
  run(h, e, "consume", "--stream", "p3", "--session", "sess-a");
  const w = run(h, e, "write", "--stream", "p3", "--plan", plan, "--next", "M2", "--session", "sess-b");
  assert.equal(w.status, 0);
  const after = JSON.parse(run(h, e, "show", "--stream", "p3").stdout);
  assert.equal(after.claim, null, "claim cleared by different session");
  assert.equal(after.consumed_at, null, "consumed_at cleared");
  assert.equal(after.state, "pending", "state becomes pending");
});

test("write with no --session clears claim (unchanged behaviour); state pending", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "p4", "--plan", plan, "--next", "M1").status, 0);
  run(h, e, "claim", "--stream", "p4", "--by", "cc", "--session", "sess-a");
  run(h, e, "consume", "--stream", "p4", "--session", "sess-a");
  const w = run(h, e, "write", "--stream", "p4", "--plan", plan, "--next", "M2");
  assert.equal(w.status, 0);
  const after = JSON.parse(run(h, e, "show", "--stream", "p4").stdout);
  assert.equal(after.claim, null, "claim cleared when no --session");
  assert.equal(after.consumed_at, null, "consumed_at cleared");
  assert.equal(after.state, "pending", "state becomes pending");
});

test("write --session A with no existing claim: claim stays null, state pending", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "p5", "--plan", plan, "--next", "M1").status, 0);
  const w = run(h, e, "write", "--stream", "p5", "--plan", plan, "--next", "M2", "--session", "sess-a");
  assert.equal(w.status, 0);
  const after = JSON.parse(run(h, e, "show", "--stream", "p5").stdout);
  assert.equal(after.claim, null, "no claim to keep, so claim stays null");
  assert.equal(after.state, "pending", "state stays pending (no consumed_at)");
});

test("write with a bad --session exits 2 (usage)", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "p6", "--plan", plan, "--next", "M1", "--session", "bad id!").status, 2);
  assert.equal(run(h, e, "write", "--stream", "p6", "--plan", plan, "--next", "M1", "--release").status, 0);
});

test("child appends a child event to the stream's events and leaves show working", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "s1", "--plan", plan, "--next", "M1").status, 0);
  const before = eventsRaw(h, "s1");
  const count = (s) => s.split("\n").filter(Boolean).length;
  assert.equal(count(before), 0);
  const c = run(h, e, "child", "--stream", "s1", "--session", "ses_abc123", "--harness", "claude-code", "--role", "nested");
  assert.equal(c.status, 0, c.stderr);
  const obj = JSON.parse(c.stdout);
  assert.equal(obj.event, "child");
  assert.equal(obj.session, "ses_abc123");
  assert.equal(obj.harness, "claude-code");
  assert.equal(obj.role, "nested");
  assert.equal(obj.key, "child:s1:ses_abc123");
  // the event is actually appended to the events jsonl, with a readable ts
  assert.equal(count(eventsRaw(h, "s1")), count(before) + 1);
  const last = JSON.parse(eventsRaw(h, "s1").split("\n").filter(Boolean).pop());
  assert.equal(last.event, "child");
  assert.equal(last.session, "ses_abc123");
  assert.equal(last.harness, "claude-code");
  assert.equal(last.role, "nested");
  assert.ok(Date.parse(last.ts) > 0, "ts is a readable timestamp");
  // show still works (the stream pointer is untouched)
  const s = run(h, e, "show", "--stream", "s1");
  assert.equal(s.status, 0);
  assert.equal(JSON.parse(s.stdout).name, "s1");
  // an opencode-harness child is accepted too
  const c2 = run(h, e, "child", "--stream", "s1", "--session", "ses_worker1", "--harness", "opencode", "--role", "worker");
  assert.equal(c2.status, 0, c2.stderr);
  assert.equal(count(eventsRaw(h, "s1")), count(before) + 2);
});

test("child dedupes by key: recording the same child twice is a no-op", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "s1", "--plan", plan, "--next", "M1").status, 0);
  const count = (s) => s.split("\n").filter(Boolean).length;
  const c1 = run(h, e, "child", "--stream", "s1", "--session", "ses_dup", "--harness", "claude-code", "--role", "critic");
  assert.equal(c1.status, 0, c1.stderr);
  const c2 = run(h, e, "child", "--stream", "s1", "--session", "ses_dup", "--harness", "claude-code", "--role", "critic");
  assert.equal(c2.status, 0, c2.stderr);
  assert.equal(JSON.parse(c2.stdout).duplicate, true, "second recording reports a duplicate");
  assert.equal(count(eventsRaw(h, "s1")), 1, "only one event line is written");
});

test("child rejects a bad harness, a bad role, a bad session and missing fields", () => {
  const { h, plan, e } = env();
  assert.equal(run(h, e, "write", "--stream", "s1", "--plan", plan, "--next", "M1").status, 0);
  const base = ["child", "--stream", "s1", "--session", "ses_x", "--harness", "claude-code", "--role", "worker"];
  const cases = [
    [["child", "--stream", "s1", "--session", "ses_x", "--harness", "zzz", "--role", "worker"], "--harness must be opencode or claude-code or codex"],
    [["child", "--stream", "s1", "--session", "ses_x", "--harness", "claude-code", "--role", "boss"], "--role must be one of"],
    [["child", "--stream", "s1", "--session", "bad id!", "--harness", "claude-code", "--role", "worker"], "bad --session"],
    [["child", "--stream", "s1", "--session", "ses_x", "--harness", "claude-code"], "--role must be one of"],
    [["child", "--stream", "s1", "--session", "ses_x", "--role", "worker"], "--harness must be opencode or claude-code or codex"],
  ];
  for (const [args, msg] of cases) {
    const r = run(h, e, ...args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr.trim(), new RegExp(msg), args.join(" "));
  }
  assert.equal(run(h, e, "child", "--session", "ses_x", "--harness", "claude-code", "--role", "worker").status, 2);
});

test("claim --session appends one claim event; --takeover appends another; no --session appends none", () => {
  const { e, h } = leased();
  // claim by sess-a -> one claim event
  assert.equal(run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "sess-a").status, 0);
  const ev1 = eventsRaw(h, "s1").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(ev1.length, 1, "one claim event");
  assert.deepEqual(ev1[0], {
    key: `claim:s1:sess-a`, kind: "claim", event: "claim", session: "sess-a", by: "cc", at: ev1[0].at,
  });

  // same session again (refresh) -> claims are not deduped, so a second event
  assert.equal(run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "sess-a").status, 0);
  const ev2 = eventsRaw(h, "s1").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(ev2.length, 2, "claims append an event each time");

  // takeover by another session -> another claim event
  assert.equal(run(h, e, "claim", "--stream", "s1", "--by", "oc", "--session", "sess-b", "--takeover").status, 0);
  const ev3 = eventsRaw(h, "s1").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(ev3.length, 3, "takeover adds a third claim event");
  assert.equal(ev3[2].event, "claim");
  assert.equal(ev3[2].session, "sess-b");
  assert.equal(ev3[2].by, "oc");

  // claim without --session by the holding harness -> no event added
  assert.equal(run(h, e, "claim", "--stream", "s1", "--by", "oc").status, 0);
  const ev4 = eventsRaw(h, "s1").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(ev4.length, 3, "claim without --session appends nothing");
});

test("unhandled is empty after a claim (claim events are informational)", () => {
  const { e, h } = leased();
  run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "sess-a");
  run(h, e, "claim", "--stream", "s1", "--by", "oc", "--session", "sess-b", "--takeover");
  withHome(h, () => assert.deepEqual(unhandled("s1"), []));
});

test("unhandled is empty after a child event", () => {
  const { e, h } = leased();
  run(h, e, "child", "--stream", "s1", "--session", "ses_abc123", "--harness", "claude-code", "--role", "nested");
  withHome(h, () => assert.deepEqual(unhandled("s1"), []));
});

test("unhandled still returns a real unhandled event", () => {
  const { e, h } = leased();
  withHome(h, () =>
    appendEvent("s1", { key: "dead:s1:x", kind: "dead", run: "x", out: "o", agent: "worker" }),
  );
  withHome(h, () => {
    const un = unhandled("s1");
    assert.equal(un.length, 1);
    assert.equal(un[0].kind, "dead");
  });
});

// ------------------------------------------------------------------ nested holder parent (claim --parent)

test("claim --parent stores held_parent; a claim without it leaves null; show prints it", () => {
  const { e, h } = leased();
  const c = run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "sess-1", "--parent", "local_abc-123");
  assert.equal(c.status, 0, c.stderr);
  assert.equal(JSON.parse(c.stdout).held_parent, "local_abc-123");
  assert.equal(stream(h, "s1").held_parent, "local_abc-123");
  assert.equal(JSON.parse(run(h, e, "show", "--stream", "s1").stdout).held_parent, "local_abc-123");
  // a stream written before this change reads as held_parent: null
  const { e: e2, h: h2 } = leased();
  run(h2, e2, "claim", "--stream", "s1", "--by", "cc", "--session", "sess-1");
  assert.equal(stream(h2, "s1").held_parent, null);
});

test("claim --parent without --session exits 2; a bad --parent exits 2; nothing is written", () => {
  const { e, h } = leased();
  const bytes = fs.readFileSync(jpath(h, "s1"));
  const nosess = run(h, e, "claim", "--stream", "s1", "--by", "cc", "--parent", "local_abc-123");
  assert.equal(nosess.status, 2);
  assert.match(nosess.stderr, /--parent requires --session/);
  const bad = run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "sess-1", "--parent", "bad id!");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /bad --parent/);
  assert.deepEqual(fs.readFileSync(jpath(h, "s1")), bytes);
});

test("same-harness re-claim keeps held_parent for the same session, drops it for a different session", () => {
  const { e, h } = leased();
  run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "sess-1", "--parent", "local_p1");
  assert.equal(stream(h, "s1").held_parent, "local_p1");
  // same session, no --parent: kept
  assert.equal(run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "sess-1").status, 0);
  assert.equal(stream(h, "s1").held_parent, "local_p1");
  // different session, no --parent: dropped (takeover re-arms the claim)
  assert.equal(run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "sess-2", "--takeover").status, 0);
  assert.equal(stream(h, "s1").held_parent, null);
  // an explicit --parent always wins
  assert.equal(run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "sess-2", "--parent", "local_p2").status, 0);
  assert.equal(stream(h, "s1").held_parent, "local_p2");
});

test("takeover stores --parent; release and done null held_parent", () => {
  const { e, h } = leased();
  run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "a1", "--parent", "local_old");
  const t = run(h, e, "claim", "--stream", "s1", "--by", "oc", "--session", "b1", "--parent", "local_new", "--takeover");
  assert.equal(t.status, 0, t.stderr);
  assert.equal(JSON.parse(t.stdout).held_parent, "local_new");
  const r = run(h, e, "release", "--stream", "s1", "--by", "oc");
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).held_parent, null);
  run(h, e, "claim", "--stream", "s1", "--by", "cc", "--session", "a1", "--parent", "local_x");
  run(h, e, "done", "--stream", "s1");
  assert.equal(stream(h, "s1").held_parent, null);
});

// ------------------------------------------------------------------ follow-ups gate

const FU_PLAN = `# plan

## Handoff

- Done: M1 shipped
- Next: M2
- **Follow-ups:**
  - fix the widget
  - update the docs → ticket gw-t5
`;

function fuEnv(planText) {
  const { h, e } = env();
  const plan = path.join(h, "fu.md");
  fs.writeFileSync(plan, planText, "utf8");
  return { h, plan, e };
}

test("write --status done refuses open follow-ups: exit 5, exact stderr, nothing written", () => {
  const { h, plan, e } = fuEnv(FU_PLAN);
  const r = run(h, e, "write", "--stream", "fu", "--plan", plan, "--next", "M2", "--status", "done");
  assert.equal(r.status, 5);
  assert.equal(r.stderr.trim(), `handoff: 1 open follow-ups in ${plan} — ticket or defer them (followups.mjs mark), or pass --followups-deferred "<reason>"`);
  assert.equal(fs.existsSync(jpath(h, "fu")), false, "nothing written when the gate refuses");
});

test("write --status done passes when all follow-ups are ticketed or deferred", () => {
  const { h, plan, e } = fuEnv(FU_PLAN);
  run(h, e, "write", "--stream", "fu", "--plan", plan, "--next", "M2");
  assert.equal(runFu(e, "mark", "--plan", plan, "--item", "1", "--ticket", "fix-1").status, 0);
  const r = run(h, e, "write", "--stream", "fu", "--plan", plan, "--next", "M2", "--status", "done");
  assert.equal(r.status, 0, r.stderr);
});

test("write --status done --followups-deferred stores followups_deferred on the stream", () => {
  const { h, plan, e } = fuEnv(FU_PLAN);
  const r = run(h, e, "write", "--stream", "fu", "--plan", plan, "--next", "M2", "--status", "done", "--followups-deferred", "owner: not now");
  assert.equal(r.status, 0, r.stderr);
  const s = stream(h, "fu");
  assert.equal(s.status, "done");
  assert.equal(s.followups_deferred.reason, "owner: not now");
  assert.equal(s.followups_deferred.open, 1);
  assert.ok(typeof s.followups_deferred.at === "string" && s.followups_deferred.at);
});

test("write --status done on a plan without a follow-ups list: unchanged, exit 0", () => {
  const { h, plan, e } = fuEnv("# plan\n## Handoff\n- Done: nothing\n- Next: start\n");
  assert.equal(run(h, e, "write", "--stream", "fu", "--plan", plan, "--next", "M2", "--status", "done").status, 0);
});

test("write --status done on a plan with no Handoff section: unchanged, exit 0", () => {
  const { h, plan, e } = fuEnv("# plan\n- Done: nothing\n");
  assert.equal(run(h, e, "write", "--stream", "fu", "--plan", plan, "--next", "M2", "--status", "done").status, 0);
});

test("done refuses open follow-ups: exit 5", () => {
  const { h, plan, e } = fuEnv(FU_PLAN);
  run(h, e, "write", "--stream", "fu", "--plan", plan, "--next", "M2");
  const r = run(h, e, "done", "--stream", "fu");
  assert.equal(r.status, 5);
  assert.match(r.stderr, /1 open follow-ups/);
});

test("done passes when all follow-ups are marked", () => {
  const { h, plan, e } = fuEnv(FU_PLAN);
  run(h, e, "write", "--stream", "fu", "--plan", plan, "--next", "M2");
  assert.equal(runFu(e, "mark", "--plan", plan, "--item", "1", "--ticket", "fix-1").status, 0);
  assert.equal(run(h, e, "done", "--stream", "fu").status, 0);
  assert.equal(stream(h, "fu").status, "done");
});

test("done --followups-deferred passes and stores followups_deferred", () => {
  const { h, plan, e } = fuEnv(FU_PLAN);
  run(h, e, "write", "--stream", "fu", "--plan", plan, "--next", "M2");
  const r = run(h, e, "done", "--stream", "fu", "--followups-deferred", "owner: later");
  assert.equal(r.status, 0, r.stderr);
  const s = stream(h, "fu");
  assert.equal(s.status, "done");
  assert.equal(s.followups_deferred.reason, "owner: later");
  assert.equal(s.followups_deferred.open, 1);
});

test("--followups-deferred bare flag or empty value: exit 2", () => {
  const { h, plan, e } = fuEnv(FU_PLAN);
  run(h, e, "write", "--stream", "fu", "--plan", plan, "--next", "M2");
  assert.equal(run(h, e, "write", "--stream", "fu", "--plan", plan, "--next", "M2", "--status", "done", "--followups-deferred").status, 2);
  assert.equal(run(h, e, "write", "--stream", "fu", "--plan", plan, "--next", "M2", "--status", "done", "--followups-deferred", "").status, 2);
  assert.equal(run(h, e, "done", "--stream", "fu", "--followups-deferred").status, 2);
});

// Regression: a real plan whose Handoff lists 11 follow-ups, all ticketed, open: 0 —
// the stream pointing at it must still be closable (write --status done passes).
test("gate regression: 11 ticketed follow-ups, open: 0, write --status done passes", () => {
  const items = [];
  for (let i = 1; i <= 11; i++) items.push(`  - follow-up ${i} → ticket t-${i}`);
  const planText = `# plan\n\n## Handoff\n\n- Done: M1 shipped\n- Next: M2\n- **Follow-ups:**\n${items.join("\n")}\n- Next: M3\n`;
  const { h, plan, e } = fuEnv(planText);
  const o = JSON.parse(runFu(e, "list", "--plan", plan, "--json").stdout);
  assert.equal(o.items.length, 11);
  assert.equal(o.open, 0);
  for (const it of o.items) assert.equal(it.state, "ticketed");
  assert.equal(run(h, e, "write", "--stream", "fu", "--plan", plan, "--next", "M2", "--status", "done").status, 0);
});

const codexOwner = "11111111-1111-4111-8111-111111111111";
const codexOther = "22222222-2222-4222-8222-222222222222";
const nativeArgs = ["--by", "codex", "--session", codexOwner];

function codexStream(t) {
  const { h, e, plan } = leased();
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));
  e.PATH = h + path.delimiter + e.PATH;
  e.CODEX_THREAD_ID = codexOwner;
  fs.writeFileSync(path.join(h, "codex"), `#!/usr/bin/env node
    require("node:fs").appendFileSync("calls", "start\\n");
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialized") return;
      const result = method === "initialize" ? { userAgent: "test" }
        : { thread: { id: params.threadId, cwd: process.env.TEST_CWD || process.cwd() } };
      if (method === "thread/read" && params.threadId === "${codexOther}") {
        if (params.includeTurns !== false) process.exit(1);
        Object.assign(result.thread, {
          agentRole: "worker", parentThreadId: "${codexOwner}",
          ...JSON.parse(process.env.TEST_CHILD || "{}"),
        });
        if (process.env.TEST_REPLACE) {
          const fs = require("node:fs");
          const file = process.env.TEST_REPLACE;
          if (fs.existsSync(file.slice(0, -5) + ".lock")) process.exit(1);
          const stream = JSON.parse(fs.readFileSync(file));
          const field = process.env.TEST_FIELD;
          if (field === "at") stream.claim.at = new Date(0).toISOString();
          else stream.held_at = new Date(0).toISOString();
          fs.writeFileSync(file, JSON.stringify(stream));
        }
      }
      console.log(JSON.stringify({ id, result }));
    });
  `, { mode: 0o755 });
  const cli = (...args) => run(h, e, ...args, "--stream", "s1");
  return { h, e, plan, cli };
}

test("Codex lease verifies identity, supports progress, child and release, and reads never spawn Codex", (t) => {
  const { h, e, plan, cli } = codexStream(t);
  assert.equal(cli("claim", "--by", "codex").status, 2);
  assert.equal(cli("claim", "--by", "codex", "--session", codexOther).status, 2);
  e.TEST_CWD = path.dirname(h);
  assert.equal(cli("claim", ...nativeArgs).status, 2);
  delete e.TEST_CWD;
  assert.equal(stream(h, "s1").held_by, null);
  const claimed = cli("claim", ...nativeArgs);
  assert.equal(claimed.status, 0, claimed.stderr);
  assert.equal(stream(h, "s1").held_session, codexOwner);
  const calls = () => fs.readFileSync(path.join(h, "calls"), "utf8");
  const before = calls();
  assert.equal(cli("show").status, 0);
  assert.equal(cli("list", "--json").status, 0);
  assert.equal(calls(), before);
  assert.equal(cli("consume", ...nativeArgs).status, 0);
  assert.equal(cli("write", ...nativeArgs, "--plan", plan, "--next", "progress").status, 0);
  assert.equal(cli("note", ...nativeArgs, "--done", "step").status, 0);
  assert.equal(stream(h, "s1").claim.session, codexOwner);
  const child = cli("child", "--harness", "codex", "--role", "worker", "--session", codexOther);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).harness, "codex");
  assert.equal(cli("release", ...nativeArgs, "--to", "cc").status, 0);
  assert.equal(stream(h, "s1").held_by, null);
  assert.equal(cli("claim", "--by", "cc").status, 0);
});

test("Codex child verifies parent, assignment and repository before recording or deduping", (t) => {
  const { h, e, cli } = codexStream(t);
  const child = (session = codexOther, harness = "codex") =>
    cli("child", "--harness", harness, "--role", "worker", "--session", session);
  const refused = (...args) => {
    const before = eventsRaw(h, "s1");
    assert.notEqual(child(...args).status, 0);
    assert.equal(eventsRaw(h, "s1"), before);
  };
  refused();
  assert.equal(cli("claim", ...nativeArgs).status, 0);
  refused("ses_legacy");
  refused(codexOwner);
  refused("ses_legacy", "opencode");
  refused(codexOther, "claude-code");
  delete e.CODEX_THREAD_ID;
  refused();
  e.CODEX_THREAD_ID = codexOther;
  refused();
  e.CODEX_THREAD_ID = codexOwner;
  e.TEST_CWD = path.dirname(h);
  e.TEST_CHILD = JSON.stringify({ cwd: h });
  refused();
  delete e.TEST_CWD;
  for (const change of [{ agentRole: "critic" }, { parentThreadId: codexOther }, { cwd: path.dirname(h) }, { id: codexOwner }]) {
    e.TEST_CHILD = JSON.stringify(change);
    refused();
  }
  delete e.TEST_CHILD;
  const added = child();
  assert.equal(added.status, 0, added.stderr);
  const after = eventsRaw(h, "s1");
  assert.equal(JSON.parse(child().stdout).duplicate, true);
  assert.equal(eventsRaw(h, "s1"), after);
  e.TEST_CHILD = JSON.stringify({ agentRole: "critic" });
  refused();
});

test("Codex child refuses a replaced lease or refreshed claim during thread/read", (t) => {
  const { h, e, cli } = codexStream(t);
  assert.equal(cli("claim", ...nativeArgs).status, 0);
  const before = eventsRaw(h, "s1");
  e.TEST_REPLACE = jpath(h, "s1");
  for (const field of ["held_at", "at"]) {
    e.TEST_FIELD = field;
    const result = cli("child", "--harness", "codex", "--role", "worker", "--session", codexOther);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /lease changed during child verification/);
    assert.equal(eventsRaw(h, "s1"), before);
  }
});

test("Codex lease survives stale claims, takeover, same-id legacy calls and unqualified updates", (t) => {
  const { h, e, plan, cli } = codexStream(t);
  assert.equal(cli("claim", ...nativeArgs).status, 0);
  writeClaimWithTime(h, "s1", { session: codexOwner, at: new Date(0).toISOString() });
  const before = fs.readFileSync(jpath(h, "s1"), "utf8");
  const events = eventsRaw(h, "s1");
  e.CODEX_THREAD_ID = codexOther;
  for (const args of [
    ["claim", "--by", "oc", "--session", codexOwner, "--takeover"],
    ["claim", "--by", "cc", "--takeover"],
    ["claim", "--by", "codex", "--session", codexOther, "--takeover"],
    ["release", "--by", "codex", "--session", codexOther],
    ["release", ...nativeArgs],
    ["consume"], ["consume", "--session", codexOwner, "--takeover"],
    ["note", "--next", "other"], ["done"], ["pool", "auto"],
    ["write", "--plan", plan, "--next", "other", "--release"],
  ]) {
    assert.ok([2, 3].includes(cli(...args).status), args.join(" "));
  }
  assert.equal(fs.readFileSync(jpath(h, "s1"), "utf8"), before);
  assert.equal(eventsRaw(h, "s1"), events);
  assert.deepEqual(leaseLines(h, "s1"), []);
  e.CODEX_THREAD_ID = codexOwner;
  assert.equal(cli("done", ...nativeArgs).status, 0);
  assert.equal(stream(h, "s1").status, "done");
});

test("Codex cannot take a legacy lease, stale session claim or assigned ticket in either direction", (t) => {
  const { h, cli } = codexStream(t);
  assert.equal(cli("claim", "--by", "oc").status, 0);
  assert.equal(cli("claim", ...nativeArgs, "--takeover").status, 3);
  assert.equal(cli("release", "--by", "oc").status, 0);
  writeClaimWithTime(h, "s1", { session: "previous", at: new Date(0).toISOString() });
  assert.equal(cli("claim", ...nativeArgs, "--takeover").status, 4);
  writeClaimWithTime(h, "s1", null);
  const dir = path.join(h, ".opencode", "board", "tickets");
  fs.mkdirSync(dir, { recursive: true });
  const assign = (harness, owner) => fs.writeFileSync(path.join(dir, "s1.json"), JSON.stringify({
    stage: "working", assignment: { harness, owner }, updated: new Date(0).toISOString(),
  }));
  assign("opencode", "previous");
  assert.equal(cli("claim", ...nativeArgs, "--takeover").status, 6);
  assign("codex", codexOwner);
  assert.equal(cli("claim", "--by", "cc", "--session", codexOwner, "--takeover").status, 6);
  assert.equal(cli("consume", "--takeover").status, 6);
  assert.equal(cli("claim", ...nativeArgs).status, 0);
});
