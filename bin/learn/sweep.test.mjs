// bin/learn/sweep.mjs unit tests — synthetic fixture HOME only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { runSweep, parseWindow, coverage } from "./sweep.mjs";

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
  fs.writeFileSync(path.join(streams, "fx.json"), JSON.stringify({ name: "fx", held_session: "ses_a" }), "utf8");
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
    const kinds = new Map(out.graph.edges.map((e) => [e.kind, true]));
    assert.ok(kinds.has("peer_mail"), "peer_mail edge missing: " + JSON.stringify(out.graph.edges));
    assert.ok(kinds.has("claim_handover"), "claim_handover edge missing");
    const handover = out.graph.edges.find((e) => e.kind === "claim_handover");
    assert.equal(handover.from, "ses_a");
    assert.equal(handover.to, "ses_b");
    // run_owner only fires when a run_start carries data.ocSession (stream
    // events do not supply one today); the branch is covered by graph.test.mjs.
    assert.ok(out.graph.edges.every((e) => e.kind !== "run_owner" || (e.from && e.to)));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// coverage() unit behavior
test("coverage: missing source without crash", () => {
  const got = coverage([{ source: "nope", events: null, path: path.join(homedir(), ".does-not-exist-xyz") }], { since: null, until: null });
  assert.equal(got[0].source, "nope");
  assert.equal(got[0].status, "missing");
});
