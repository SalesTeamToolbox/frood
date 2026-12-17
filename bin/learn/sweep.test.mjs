// bin/learn/sweep.mjs unit tests — synthetic fixture HOME only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { runSweep, parseWindow, coverage } from "./sweep.mjs";
import { isExcluded } from "./timeline.mjs";
import { events as ccEvents } from "./cc.mjs";
import { events as ocEvents } from "./oc.mjs";
import { events as peerEvents } from "./peer.mjs";
import { events as streamEvents } from "./stream.mjs";
import { events as deskEvents } from "./desk.mjs";
import { events as boardEvents } from "./board.mjs";
import { events as receiptsEvents } from "./receipts.mjs";
import { claudeProjectsDir, opencodeDb, mailboxDb, orchRoot } from "./paths.mjs";

// The fixture home must live outside /tmp: isExcluded treats /tmp/ paths as
// scratch and would exclude every fixture file. An isolated dir under HOME
// with a non-scratch name is removed in each finally block.
function makeTmpHome() {
  return mkdtempSync(path.join(homedir(), ".learn-sweep-test-"));
}

function withEnv(key, value, fn) {
  const prev = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
}

function writeOcDb(home, sql) {
  const dbDir = path.join(home, ".local", "share", "opencode");
  fs.mkdirSync(dbDir, { recursive: true });
  const db = path.join(dbDir, "opencode.db");
  const result = spawnSync("sqlite3", [db], { input: Array.isArray(sql) ? sql.join("\n") : sql, text: true, timeout: 30000 });
  assert.equal(result.status, 0, `sqlite3 build failed: ${result.stderr}`);
  return db;
}

function writeMailbox(home, sql) {
  const dbDir = path.join(home, ".local", "share", "opencode-peer-mail");
  fs.mkdirSync(dbDir, { recursive: true });
  const db = path.join(dbDir, "mailbox.db");
  const result = spawnSync("sqlite3", [db], { input: Array.isArray(sql) ? sql.join("\n") : sql, text: true, timeout: 30000 });
  assert.equal(result.status, 0, `sqlite3 build failed: ${result.stderr}`);
  return db;
}

function writeJsonl(dir, name, lines) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), lines.join("\n") + "\n", "utf8");
  return path.join(dir, name);
}

// A synthetic HOME carrying every learn source: CC transcript (+ a scratch
// project and a Vault dir), opencode.db, mailbox.db, stream events/acks,
// desk escalations, one board ticket and one receipt.
function makeSweepHome() {
  const home = makeTmpHome();
  const ccProj = path.join(home, ".claude", "projects", "frood");
  const scratchProj = path.join(home, ".claude", "projects", "scratchpad-project");
  const vault = path.join(home, "Vault");
  fs.mkdirSync(vault, { recursive: true });
  fs.writeFileSync(path.join(vault, "secret.md"), "top secret\n", "utf8");
  // CC transcript (normal) and one under a scratch slug (excluded by default).
  writeJsonl(ccProj, "sess-main.jsonl", [
    '{"type":"user","message":{"content":"hello"},"timestamp":"2026-01-01T00:01:00Z","sessionId":"ses_main","cwd":"/srv/demo-user/projects/frood"}',
    '{"type":"assistant","message":{"content":"hi","model":"m"},"timestamp":"2026-01-01T00:02:00Z","sessionId":"ses_main"}',
  ]);
  writeJsonl(scratchProj, "sess-scratch.jsonl", [
    '{"type":"user","message":{"content":"scratch"},"timestamp":"2026-01-01T00:03:00Z","sessionId":"ses_scratch"}',
  ]);
  // Fixture transcript mtimes predate the default window start so cc coverage
  // is "ok" (oldest surviving transcript is not ahead of the window).
  const sessMain = path.join(ccProj, "sess-main.jsonl");
  const mainTime = new Date("2026-01-01T00:00:00Z");
  fs.utimesSync(sessMain, mainTime, mainTime);
  fs.utimesSync(path.join(scratchProj, "sess-scratch.jsonl"), mainTime, mainTime);
  // cc events() skips files whose mtime is before the window start; mtime ==
  // the window start is kept, and coverage's oldest-surviving check then sees
  // a transcript not ahead of the window -> "ok" rather than "partial".
  const ocDb = writeOcDb(home, [
    "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, time_created INTEGER, time_updated INTEGER, directory TEXT);",
    "CREATE TABLE session_message (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, type TEXT, data TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER);",
    "CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, PRIMARY KEY(message_id, ordinal));",
    "INSERT INTO session_v2 VALUES ('ses_oc','OC session',1767225660000,1767225660000,'/srv/demo-user/projects/frood');",
    "INSERT INTO session_message(session_id, type, data, seq, time_created, time_updated) VALUES('ses_oc','user','{\"text\":\"oc prompt\"}',1,1767225700000,1767225700000);",
  ]);
  const mailbox = writeMailbox(home, [
    "CREATE TABLE messages (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, from_session TEXT NOT NULL, from_title TEXT NOT NULL DEFAULT '', from_branch TEXT NOT NULL DEFAULT '', to_session TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unread', expires_at INTEGER NOT NULL);",
    "CREATE TABLE peers (session_id TEXT PRIMARY KEY, harness TEXT NOT NULL DEFAULT 'claude', title TEXT NOT NULL DEFAULT '', directory TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '', first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);",
    "INSERT INTO peers VALUES ('ses_a','claude','A','/d','b',1,2);",
    "INSERT INTO messages VALUES ('msg1',1767225750000,'ses_a','t','br','ses_b','s','b','unread',0);",
  ]);
  const orch = path.join(home, ".config", "orchestrator");
  const streams = path.join(orch, "streams");
  fs.mkdirSync(streams, { recursive: true });
  fs.mkdirSync(path.join(orch, "desk-daemon"), { recursive: true });
  writeJsonl(streams, "fx.events.jsonl", [
    JSON.stringify({ key: "claim:fx:ses_a", event: "claim", session: "ses_a", by: "cc", at: "2026-01-01T00:01:00Z" }),
    JSON.stringify({ key: "claim:fx:ses_b", event: "claim", session: "ses_b", at: "2026-01-01T00:02:00Z" }),
    JSON.stringify({ key: "child:fx:sess_c", event: "child", session: "sess_c", role: "nested", at: "2026-01-01T00:03:00Z" }),
    JSON.stringify({ key: "run:fx/r1:queued", kind: "queued", at: "2026-01-01T00:04:00Z", session: "ses_1", run: "fx/r1" }),
    JSON.stringify({ key: "run:fx/r1:done", kind: "run-done", at: "2026-01-01T00:05:00Z", session: "ses_1", outcome: "done", exit: 0, agent: "worker", run: "fx/r1", out: path.join(home, "runs", "fx", "worker-r1.md") }),
  ]);
  fs.writeFileSync(path.join(streams, "fx.json"), JSON.stringify({ name: "fx", held_session: "ses_a", repo: path.join(home, "repo") }), "utf8");
  writeJsonl(streams, "fx.acks.jsonl", [
    JSON.stringify({ at: "2026-01-01T00:02:00Z", key: "k1", resolved: true, session: "ses_a" }),
  ]);
  writeJsonl(path.join(orch, "desk-daemon"), "escalations.jsonl", [
    JSON.stringify({ at: "2026-01-01T00:01:00Z", stream: "fx", key: "k1", reason: "ESCALATE x" }),
  ]);
  const repo = path.join(home, "repo");
  fs.mkdirSync(path.join(repo, ".opencode", "board", "tickets"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".opencode", "board", "tickets", "t1.json"), JSON.stringify({
    schema: 1, id: "t1", stage: "done",
    history: [{ id: "h1", at: "2026-01-01T00:01:00Z", cmd: "claim", from: "queued", to: "working", by: "ses_board" }],
  }), "utf8");
  const runDir = path.join(home, "runs", "fx");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "worker-r1.md.receipt.json"), JSON.stringify({ agent: "worker", model: "m", exit: 0, verdict: "APPROVED", seconds: 42 }), "utf8");
  return { home, ccProj, scratchProj, vault, ocDb, mailbox, repo, runDir };
}

test("parseWindow: relative and ISO bounds", () => {
  const now = Date.now();
  const h = parseWindow("24h");
  assert.ok(h <= now && h >= now - 25 * 60 * 60 * 1000);
  const d = parseWindow("2d");
  assert.ok(d <= now && d >= now - 3 * 24 * 60 * 60 * 1000);
  const w = parseWindow("1w");
  assert.ok(w <= now && w >= now - 8 * 24 * 60 * 60 * 1000);
  const iso = parseWindow("2026-01-01T00:00:00Z");
  assert.equal(iso, new Date("2026-01-01T00:00:00Z").getTime());
  assert.equal(parseWindow(null), null);
  assert.equal(parseWindow("garbage"), null);
});

test("runSweep: shape, window, all sources in coverage", () => {
  const { home } = makeSweepHome();
  try {
    const out = withEnv("HOME", home, () => runSweep({
      since: "2026-01-01T00:00:00Z", until: "2026-01-02T00:00:00Z",
    }));
    assert.equal(out.schema, 1);
    assert.deepEqual(out.window, { since: "2026-01-01T00:00:00.000Z", until: "2026-01-02T00:00:00.000Z" });
    assert.ok(Array.isArray(out.timeline));
    assert.ok(Array.isArray(out.graph.nodes));
    assert.ok(Array.isArray(out.graph.edges));
    const bySource = new Map(out.coverage.map((c) => [c.source, c]));
    for (const s of ["cc", "oc", "peer", "stream", "desk", "board", "receipt"]) {
      assert.ok(bySource.has(s), `coverage missing source ${s}`);
      const c = bySource.get(s);
      assert.ok(["ok", "missing", "partial"].includes(c.status), `${s} status ${c.status}`);
      assert.ok(c.from === null || typeof c.from === "string");
      assert.ok(c.to === null || typeof c.to === "string");
    }
    // Every source present and ok (fixture home carries all of them).
    for (const c of out.coverage) assert.equal(c.status, "ok", `${c.source} expected ok, got ${c.status} (${c.note})`);
    // Timeline carries rows from every source.
    const sourcesInTimeline = new Set(out.timeline.map((r) => r.source));
    for (const s of ["cc", "oc", "peer", "stream", "desk", "board", "receipt"]) {
      assert.ok(sourcesInTimeline.has(s), `timeline missing source ${s}`);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("runSweep: Vault and scratch files are never opened and contribute nothing", () => {
  const { home, vault, scratchProj } = makeSweepHome();
  try {
    let out;
    const opened = [];
    const realReadFileSync = fs.readFileSync;
    fs.readFileSync = function (file) {
      opened.push(String(file));
      return realReadFileSync.apply(this, arguments);
    };
    try {
      out = withEnv("HOME", home, () => runSweep({
        since: "2026-01-01T00:00:00Z", until: "2026-01-02T00:00:00Z",
      }));
    } finally {
      fs.readFileSync = realReadFileSync;
    }
    const bad = opened.filter((f) =>
      f === vault || f.startsWith(vault + path.sep) ||
      f.includes("-tmp-") || f.includes("/tmp/") || f.includes("scratchpad")
    );
    assert.deepEqual(bad, [], `Vault/scratch file was opened: ${bad.join(",")}`);
    // Neither source contributes a row.
    const touched = new Set([...out.timeline.map((r) => r.session).filter(Boolean), ...out.timeline.map((r) => String(r.ref.file || ""))]);
    assert.ok(!touched.has("ses_scratch"));
    assert.ok([...touched].every((t) => !t.startsWith(vault)));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("runSweep: missing source -> status missing, no crash", () => {
  const { home, ocDb } = makeSweepHome();
  try {
    fs.rmSync(ocDb, { force: true });
    const out = withEnv("HOME", home, () => runSweep({
      since: "2026-01-01T00:00:00Z", until: "2026-01-02T00:00:00Z",
    }));
    const oc = out.coverage.find((c) => c.source === "oc");
    assert.ok(oc, "oc coverage row present");
    assert.equal(oc.status, "missing");
    // Every other source still ok.
    for (const c of out.coverage) if (c.source !== "oc") assert.equal(c.status, "ok", `${c.source} ${c.status}`);
    // Timeline has no oc rows.
    assert.ok(!out.timeline.some((r) => r.source === "oc"));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("runSweep: idempotent — same window twice -> identical JSON", () => {
  const { home } = makeSweepHome();
  try {
    const a = withEnv("HOME", home, () => runSweep({
      since: "2026-01-01T00:00:00Z", until: "2026-01-02T00:00:00Z",
    }));
    const b = withEnv("HOME", home, () => runSweep({
      since: "2026-01-01T00:00:00Z", until: "2026-01-02T00:00:00Z",
    }));
    assert.equal(JSON.stringify(a), JSON.stringify(b));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("runSweep: cc partial when window starts before oldest surviving transcript", () => {
  const { home, ccProj, scratchProj } = makeSweepHome();
  try {
    // Oldest transcript mtime in the future relative to the window start.
    const futureTime = new Date("2026-06-01T00:00:00Z");
    for (const f of [path.join(ccProj, "sess-main.jsonl"), path.join(scratchProj, "sess-scratch.jsonl")]) {
      fs.utimesSync(f, futureTime, futureTime);
    }
    const out = withEnv("HOME", home, () => runSweep({
      since: "2026-01-01T00:00:00Z", until: "2026-01-02T00:00:00Z",
    }));
    const cc = out.coverage.find((c) => c.source === "cc");
    assert.equal(cc.status, "partial", `cc expected partial, got ${cc.status} (${cc.note})`);
    assert.ok(cc.note.includes("oldest surviving CC transcript"), cc.note);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("runSweep: includeScratch brings scratch rows in", () => {
  const { home } = makeSweepHome();
  try {
    const excluded = withEnv("HOME", home, () => runSweep({
      since: "2026-01-01T00:00:00Z", until: "2026-01-02T00:00:00Z",
    }));
    assert.ok(!excluded.timeline.some((r) => r.session === "ses_scratch"));
    const included = withEnv("HOME", home, () => runSweep({
      since: "2026-01-01T00:00:00Z", until: "2026-01-02T00:00:00Z", includeScratch: true,
    }));
    assert.ok(included.timeline.some((r) => r.session === "ses_scratch"), "scratch session missing from timeline");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("runSweep: graph edges for peer_mail, claim_handover, run_owner, parent", () => {
  const { home } = makeSweepHome();
  try {
    const out = withEnv("HOME", home, () => runSweep({
      since: "2026-01-01T00:00:00Z", until: "2026-01-02T00:00:00Z",
    }));
    const byKind = new Map(out.graph.edges.map((e) => [e.kind, e]));
    assert.ok(byKind.has("peer_mail"), "peer_mail edge missing: " + JSON.stringify(out.graph.edges));
    assert.ok(byKind.has("claim_handover"), "claim_handover edge missing");
    const handover = byKind.get("claim_handover");
    assert.equal(handover.from, "ses_a");
    assert.equal(handover.to, "ses_b");
    // run_owner: holder at run_start time (00:04 -> latest claim ses_b) -> run_done.session (ses_1).
    const owner = byKind.get("run_owner");
    assert.ok(owner, "run_owner edge missing: " + JSON.stringify(out.graph.edges));
    assert.equal(owner.from, "ses_b");
    assert.equal(owner.to, "ses_1");
    assert.equal(owner.at, "2026-01-01T00:04:00.000Z");
    // parent: stream child event sess_c at 00:03 -> holder at 00:03 (ses_b).
    const parent = out.graph.edges.find((e) => e.kind === "parent" && e.from === "sess_c");
    assert.ok(parent, "child parent edge missing: " + JSON.stringify(out.graph.edges));
    assert.equal(parent.to, "ses_b");
    const sessC = out.graph.nodes.find((n) => n.id === "sess_c");
    assert.ok(sessC);
    assert.equal(sessC.parent, "ses_b");
    // harness: stream rows never set it; ses_1 (run session) keeps oc-derived
    // harness or null, never "desk".
    const ses1 = out.graph.nodes.find((n) => n.id === "ses_1");
    assert.ok(ses1);
    assert.notEqual(ses1.harness, "desk");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// Fix 5: runSweep writes no file anywhere — snapshot mtimes of the fixture
// tree and the repo's working tree before/after (excluding the test's own
// mkdtemp dirs under HOME).
test("runSweep: writes no file (mtime snapshot before/after)", () => {
  const { home } = makeSweepHome();
  try {
    const mtimesBefore = treeMtimes(home);
    const repoBefore = worktreeMtimes();
    withEnv("HOME", home, () => runSweep({
      since: "2026-01-01T00:00:00Z", until: "2026-01-02T00:00:00Z",
    }));
    const mtimesAfter = treeMtimes(home);
    const repoAfter = worktreeMtimes();
    assert.deepEqual(mtimesAfter, mtimesBefore, "fixture tree mtimes changed");
    assert.deepEqual(repoAfter, repoBefore, "worktree mtimes changed");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// Fix 6: nothing under ~/Vault or ~/.vault is ever stat/readdir'd. Stub fs to
// record every readdirSync/statSync path and assert Vault is never probed.
test("runSweep: never touches ~/Vault or ~/.vault (fs stub)", () => {
  const { home } = makeSweepHome();
  try {
    const vault = path.join(home, "Vault");
    const vaultDot = path.join(home, ".vault");
    fs.mkdirSync(vaultDot, { recursive: true });
    const touched = [];
    const realReaddir = fs.readdirSync;
    const realStat = fs.statSync;
    fs.readdirSync = function (p) { touched.push({ op: "readdirSync", path: String(p) }); return realReaddir.apply(this, arguments); };
    fs.statSync = function (p) { touched.push({ op: "statSync", path: String(p) }); return realStat.apply(this, arguments); };
    try {
      withEnv("HOME", home, () => runSweep({
        since: "2026-01-01T00:00:00Z", until: "2026-01-02T00:00:00Z",
      }));
    } finally {
      fs.readdirSync = realReaddir;
      fs.statSync = realStat;
    }
    const underVault = touched.filter((t) =>
      t.path === vault || t.path.startsWith(vault + path.sep) ||
      t.path === vaultDot || t.path.startsWith(vaultDot + path.sep));
    assert.deepEqual(underVault, [], `Vault/.vault was probed: ${JSON.stringify(underVault)}`);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// Fix 8: metaExclusions match a ref's basename; sweep passes the names through
// unchanged, so a transcript on the list is excluded.
test("runSweep: metaExclusions basename match excludes a transcript", () => {
  const { home } = makeSweepHome();
  try {
    // Direct predicate: basename match.
    assert.ok(isExcluded({ file: "/any/dir/sess-main.jsonl" }, { metaExclusions: ["sess-main.jsonl"] }));
    assert.ok(isExcluded({ file: "/any/dir/sess-main.jsonl" }, { metaExclusions: ["/any/dir/sess-main.jsonl"] }));
    assert.ok(!isExcluded({ file: "/any/dir/sess-other.jsonl" }, { metaExclusions: ["sess-main.jsonl"] }));
    // Via runSweep: the cc transcript on the exclusion list contributes nothing.
    const out = withEnv("HOME", home, () => runSweep({
      since: "2026-01-01T00:00:00Z", until: "2026-01-02T00:00:00Z", metaExclusions: ["sess-main.jsonl"],
    }));
    assert.ok(!out.timeline.some((r) => r.source === "cc"), "cc rows leaked despite exclusion");
    const cc = out.coverage.find((c) => c.source === "cc");
    // source dir exists, so status stays "ok" but from/to are null (no rows yielded).
    assert.equal(cc.status, "ok");
    assert.equal(cc.from, null);
    assert.equal(cc.to, null);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// runSweep dedupes board steps: two streams naming the same repo yield each
// board step once (boardRepos dedupe + events() (file, history index) dedupe).
test("runSweep: two streams naming the same repo yield each board step once", () => {
  const { home, repo } = makeSweepHome();
  try {
    const streams = path.join(home, ".config", "orchestrator", "streams");
    fs.writeFileSync(path.join(streams, "fy.json"), JSON.stringify({ name: "fy", held_session: "ses_b", repo }), "utf8");
    writeJsonl(streams, "fy.events.jsonl", [
      JSON.stringify({ key: "claim:fy:ses_b", event: "claim", session: "ses_b", by: "cc", at: "2026-01-01T00:06:00Z" }),
    ]);
    const out = withEnv("HOME", home, () => runSweep({
      since: "2026-01-01T00:00:00Z", until: "2026-01-02T00:00:00Z",
    }));
    const boardRows = out.timeline.filter((r) => r.source === "board");
    // One ticket, one history entry -> yielded once despite two streams naming the repo.
    assert.equal(boardRows.length, 1, `expected 1 board step, got ${boardRows.length}: ${JSON.stringify(boardRows)}`);
    assert.equal(boardRows[0].data.id, "h1");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// coverage() unit behavior
test("coverage: missing source without crash", () => {
  const got = coverage([{ source: "nope", events: null, path: path.join(homedir(), ".does-not-exist-xyz") }], { since: null, until: null });
  assert.equal(got[0].source, "nope");
  assert.equal(got[0].status, "missing");
});

// coverage: from/to computed from timeline bounds equal a full source re-read
// (the old semantics) on the sweep fixture. This pins the change that stops
// coverage() re-reading every source a second time.
test("coverage: timeline-bounds from/to equal source re-read on sweep fixture", () => {
  const { home } = makeSweepHome();
  try {
    const since = "2026-01-01T00:00:00Z";
    const until = "2026-01-02T00:00:00Z";
    const sinceMs = Date.parse(since);
    const untilMs = Date.parse(until);
    const repos = [path.join(home, "repo")];
    const skip = (p) => isExcluded({ file: p }, { includeScratch: false, metaExclusions: [] });
    const sources = withEnv("HOME", home, () => [
      { source: "cc", events: ccEvents, path: claudeProjectsDir() },
      { source: "oc", events: ocEvents, path: opencodeDb() },
      { source: "peer", events: peerEvents, path: mailboxDb() },
      { source: "stream", events: streamEvents, path: path.join(orchRoot(), "streams") },
      { source: "desk", events: deskEvents, path: path.join(orchRoot(), "desk-daemon", "escalations.jsonl") },
      { source: "board", events: (opts) => boardEvents({ repos, ...opts }), path: path.join(repos[0], ".opencode", "board", "tickets") },
      { source: "receipt", events: receiptsEvents, path: path.join(orchRoot(), "streams") },
    ]);
    // New: runSweep computes from/to from the timeline it already built.
    const out = withEnv("HOME", home, () => runSweep({ since, until }));
    // Old: coverage re-reads every source (no fromTo -> re-read branch).
    const oldCov = withEnv("HOME", home, () => coverage(sources, { since: sinceMs, until: untilMs, skip }));
    const newCov = out.coverage;
    assert.equal(oldCov.length, newCov.length, "coverage row count");
    for (let i = 0; i < oldCov.length; i += 1) {
      assert.equal(oldCov[i].source, newCov[i].source, `source order ${i}`);
      assert.equal(oldCov[i].status, newCov[i].status, `${oldCov[i].source} status`);
      if (oldCov[i].status === "ok") {
        assert.equal(oldCov[i].from, newCov[i].from, `${oldCov[i].source} from`);
        assert.equal(oldCov[i].to, newCov[i].to, `${oldCov[i].source} to`);
      } else {
        assert.equal(oldCov[i].from, null, `${oldCov[i].source} from`);
        assert.equal(oldCov[i].to, null, `${oldCov[i].source} to`);
      }
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// coverage: from/to are attained by kept timeline rows only — a row excluded
// post-hoc (timeline's refPath post-filter) never contributes to coverage
// bounds, because runSweep folds from/to from the post-filtered timeline in one
// pass rather than re-reading each source.
test("coverage: from/to equal min/max of kept timeline rows (post-filtered bounds)", () => {
  const { home } = makeSweepHome();
  try {
    const out = withEnv("HOME", home, () => runSweep({
      since: "2026-01-01T00:00:00Z", until: "2026-01-02T00:00:00Z",
    }));
    const bySource = new Map(out.coverage.map((c) => [c.source, c]));
    // Every kept timeline row's at lies within its source's coverage bounds.
    for (const row of out.timeline) {
      const c = bySource.get(row.source);
      assert.ok(c, `coverage row for ${row.source}`);
      if (c.from != null) {
        assert.ok(row.at >= c.from, `${row.source} row at ${row.at} below coverage from ${c.from}`);
        assert.ok(row.at <= c.to, `${row.source} row at ${row.at} above coverage to ${c.to}`);
      }
    }
    // Each coverage from/to is actually attained by a kept (post-filter) row.
    for (const c of out.coverage) {
      if (c.status === "ok" && c.from != null) {
        assert.ok(out.timeline.some((r) => r.source === c.source && r.at === c.from), `${c.source} from ${c.from} unattained`);
        assert.ok(out.timeline.some((r) => r.source === c.source && r.at === c.to), `${c.source} to ${c.to} unattained`);
      }
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// Collect mtimeMs of every regular file under a dir (recursive), skipping the
// test's own mkdtemp dirs so the snapshot is stable.
function treeMtimes(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (full.includes(".learn-sweep-test-")) continue; // test's own tmp dir
        walk(full);
      } else if (e.isFile() || e.isSymbolicLink()) {
        let m;
        try { m = fs.statSync(full).mtimeMs; } catch { continue; }
        out.push([full, m]);
      }
    }
  };
  walk(root);
  out.sort((a, b) => a[0] < b[0] ? -1 : 1);
  return out;
}

// mtimeMs of git-tracked files in the worktree (repo's working tree).
function worktreeMtimes() {
  const out = [];
  let result;
  try { result = spawnSync("git", ["ls-files", "-z"], { encoding: "utf8", timeout: 10000 }); } catch { return out; }
  if (result.status !== 0) return out;
  for (const rel of result.stdout.split("\0")) {
    if (!rel) continue;
    const full = path.join(process.cwd(), rel);
    let m;
    try { m = fs.statSync(full).mtimeMs; } catch { continue; }
    out.push([rel, m]);
  }
  out.sort((a, b) => a[0] < b[0] ? -1 : 1);
  return out;
}
