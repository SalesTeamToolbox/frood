// Orphaned-stream detection, the once-per-stream ledger and the notice helper (temp ORCH_HOME, stub notify-send).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { appendAck } from "../bin/handoff.mjs";
import { openEscalations, orphanThresholdMs, streamOrphaned, holderSession, ticketResolved } from "../bin/orphan.mjs";
import { sweepOrphans, readDaemonState } from "../bin/desk.mjs";

const NOTICE = path.resolve(import.meta.dirname, "..", "bin", "orphan-notice.mjs");
const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true });
});
const mkdtemp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "orch-orphan-"));
  CLEAN.push(d);
  return d;
};
const MIN = 60_000;
const iso = (agoMin) => new Date(Date.now() - agoMin * MIN).toISOString();
const sdir = (h) => path.join(h, ".config", "orchestrator", "streams");

function withHome(h, env, fn) {
  const keys = ["ORCH_HOME", "ORCH_ORPHAN_MIN", "ORCH_NO_NOTIFY", "ORCH_DAEMON_DRY_RUN", "PEER_MAIL_OC_DB", ...Object.keys(env)];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, { ORCH_HOME: h, ...env });
  try {
    return fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

// Every timestamp on the pointer defaults to `ageMin` minutes ago, so "idle" is one knob.
function mkStream(h, name, { ageMin = 0, repo = "", ...over } = {}) {
  fs.mkdirSync(sdir(h), { recursive: true });
  const at = iso(ageMin);
  const ptr = { name, repo, plan: "", status: "active", next: "n", done: "", waiting: "", written_at: at, written_by: "", consumed_at: null, done_at: null, held_by: null, held_session: null, held_at: null, ...over };
  fs.writeFileSync(path.join(sdir(h), `${name}.json`), JSON.stringify(ptr));
}
const mkPeers = (h, rows) => {
  const file = path.join(h, ".local", "share", "opencode-peer-mail", "mailbox.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE IF NOT EXISTS peers (session_id TEXT PRIMARY KEY, harness TEXT, title TEXT, directory TEXT, branch TEXT, first_seen INTEGER, last_seen INTEGER);");
  for (const [id, agoMin] of Object.entries(rows)) db.prepare("INSERT INTO peers VALUES (?, 'claude', '', '', '', ?, ?)").run(id, Date.now(), Date.now() - agoMin * MIN);
  db.close();
};
const escalate = (name, key = "run:t1/worker-r1:done") => appendAck(name, key, `ESCALATE senior /x/${key}`);

test("orphaned: unheld stream with an open escalation; quiet without one or once resolved", () => {
  const h = mkdtemp();
  mkStream(h, "s1");
  withHome(h, {}, () => {
    assert.equal(streamOrphaned("s1").orphaned, false, "no escalation, no orphan");
    escalate("s1");
    const r = streamOrphaned("s1");
    assert.equal(r.orphaned, true);
    assert.match(r.why, /nobody holds/);
    assert.equal(r.escalations.length, 1);
    appendAck("s1", "run:t1/worker-r1:done", "resolved", { resolved: true });
    assert.equal(streamOrphaned("s1").orphaned, false, "a resolved escalation is not open");
  });
});

test("orphaned: done and parked streams are never paged", () => {
  const h = mkdtemp();
  mkStream(h, "dn", { status: "done" });
  mkStream(h, "pk", { status: "parked" });
  withHome(h, {}, () => {
    escalate("dn");
    escalate("pk");
    assert.equal(streamOrphaned("dn").orphaned, false);
    assert.equal(streamOrphaned("pk").orphaned, false);
  });
});

test("orphaned: held with a session -> its peer-mail last_seen decides", () => {
  const h = mkdtemp();
  mkPeers(h, { "live-sess": 5, "dead-sess": 120 });
  mkStream(h, "lv", { ageMin: 300, held_by: "cc", held_session: "live-sess", held_at: iso(300) });
  mkStream(h, "dd", { ageMin: 300, held_by: "cc", held_session: "dead-sess", held_at: iso(300) });
  withHome(h, {}, () => {
    escalate("lv");
    escalate("dd");
    assert.equal(streamOrphaned("lv").orphaned, false, "recent last_seen: live holder keeps peer-mail only");
    const d = streamOrphaned("dd");
    assert.equal(d.orphaned, true);
    assert.match(d.why, /silent 120m/);
  });
});

test("orphaned: a hook-registered holder reads live (fresh peers.last_seen, no tool use behind it)", () => {
  const h = mkdtemp();
  // hooks/peer-mail-session-id.js upserts the peers row at SessionStart and refreshes last_seen on
  // UserPromptSubmit, so a fresh row with no peer-mail tool use behind it still counts as live.
  mkPeers(h, { "hook-sess": 5 });
  mkStream(h, "s", { ageMin: 300, held_by: "cc", held_session: "hook-sess", held_at: iso(300) });
  withHome(h, {}, () => {
    escalate("s");
    assert.equal(streamOrphaned("s").orphaned, false, "hook-refreshed last_seen keeps the holder live");
  });
});

test("orphaned: ORCH_ORPHAN_MIN moves the threshold", () => {
  const h = mkdtemp();
  mkPeers(h, { sess: 30 });
  mkStream(h, "t", { ageMin: 300, held_by: "cc", held_session: "sess", held_at: iso(300) });
  withHome(h, {}, () => {
    escalate("t");
    assert.equal(orphanThresholdMs(), 60 * MIN);
    assert.equal(streamOrphaned("t").orphaned, false);
  });
  withHome(h, { ORCH_ORPHAN_MIN: "10" }, () => assert.equal(streamOrphaned("t").orphaned, true));
  withHome(h, { ORCH_ORPHAN_MIN: "junk" }, () => assert.equal(orphanThresholdMs(), 60 * MIN));
});

test("orphaned: a held session in neither store is judged by stream activity; its claim counts", () => {
  const h = mkdtemp();
  mkPeers(h, {});
  mkStream(h, "old", { ageMin: 200, held_by: "cc", held_session: "ghost", held_at: iso(200) });
  mkStream(h, "fresh", { ageMin: 200, held_by: "cc", held_session: "ghost", held_at: iso(2) });
  mkStream(h, "claimed", { ageMin: 200, held_by: "cc", held_session: "ghost", held_at: iso(200), claim: { session: "ghost", at: iso(3), taken_from: null } });
  withHome(h, {}, () => {
    for (const n of ["old", "fresh", "claimed"]) escalate(n);
    assert.equal(streamOrphaned("old").orphaned, true, "absent session, idle stream");
    assert.equal(streamOrphaned("fresh").orphaned, false, "just claimed, not yet in peers");
    assert.equal(streamOrphaned("claimed").orphaned, false, "a recent session claim is a sign of life");
  });
});

test("orphaned: an OpenCode holder is alive by its session row in opencode's db", () => {
  const h = mkdtemp();
  mkPeers(h, {});
  const ocdb = path.join(h, "opencode.db");
  const db = new DatabaseSync(ocdb);
  db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_updated INTEGER);");
  db.prepare("INSERT INTO session_v2 VALUES ('ses_live', ?)").run(Date.now() - 4 * MIN);
  db.close();
  mkStream(h, "oc1", { ageMin: 300, held_by: "oc", held_session: "ses_live", held_at: iso(300) });
  mkStream(h, "oc2", { ageMin: 300, held_by: "oc", held_session: "ses_gone", held_at: iso(300) });
  withHome(h, { PEER_MAIL_OC_DB: ocdb }, () => {
    escalate("oc1");
    escalate("oc2");
    assert.equal(streamOrphaned("oc1").orphaned, false);
    assert.equal(streamOrphaned("oc2").orphaned, true);
  });
});

test("orphaned: held with no session -> the stream's own activity decides", () => {
  const h = mkdtemp();
  mkStream(h, "idle", { ageMin: 200, held_by: "cc", held_at: iso(200) });
  mkStream(h, "busy", { ageMin: 200, held_by: "cc", held_at: iso(200), noted_at: iso(5) });
  mkStream(h, "evt", { ageMin: 200, held_by: "cc", held_at: iso(200) });
  withHome(h, {}, () => {
    escalate("idle");
    escalate("busy");
    escalate("evt");
    appendAck("evt", "other", "ACTION x"); // an ack stamped now is activity
    assert.equal(streamOrphaned("idle").orphaned, true);
    assert.equal(streamOrphaned("busy").orphaned, false);
    assert.equal(streamOrphaned("evt").orphaned, false);
  });
});

test("openEscalations: daemon pages count once per key alongside ESCALATE acks", () => {
  const h = mkdtemp();
  mkStream(h, "s");
  const dir = path.join(h, ".config", "orchestrator", "desk-daemon");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "escalations.jsonl"), [{ stream: "s", key: "a", reason: "r-a" }, { stream: "s", key: "run:t1/worker-r1:done", reason: "dup" }, { stream: "other", key: "z", reason: "r" }].map((o) => JSON.stringify(o)).join("\n") + "\n");
  withHome(h, {}, () => {
    escalate("s");
    assert.deepEqual(openEscalations("s").map((e) => e.key).sort(), ["a", "run:t1/worker-r1:done"]);
  });
});

test("sweepOrphans: N escalations on one dead stream page once; a new claim re-arms; dry-run pages nothing", () => {
  const h = mkdtemp();
  mkStream(h, "dead", { ageMin: 300, held_by: "cc", held_at: iso(300) });
  withHome(h, { ORCH_NO_NOTIFY: "1" }, () => {
    escalate("dead", "k1");
    escalate("dead", "k2");
    escalate("dead", "k3");
    const quiet = withHome(h, { ORCH_NO_NOTIFY: "1", ORCH_DAEMON_DRY_RUN: "1" }, () => sweepOrphans());
    assert.deepEqual(quiet, [], "dry run pages nothing");
    assert.deepEqual(readDaemonState().orphaned, [], "and writes no ledger entry");
    assert.deepEqual(sweepOrphans(), ["dead"]);
    assert.deepEqual(sweepOrphans(), [], "second poll: already paged");
    assert.equal(readDaemonState().orphaned.length, 1);
    assert.match(readDaemonState().orphaned[0], /^orphan:dead:/);
    // a new claim (new held_at) on a stream that goes quiet again re-arms the page
    const reheld = iso(299);
    mkStream(h, "dead", { ageMin: 300, held_by: "cc", held_at: reheld });
    assert.deepEqual(sweepOrphans(), ["dead"], "new held_at -> new ledger key");
    assert.deepEqual(readDaemonState().orphaned, [`orphan:dead:${reheld}`], "the superseded claim's entry is pruned");
  });
});

test("sweepOrphans: once its escalations are resolved a later one on the same stream pages again", () => {
  const h = mkdtemp();
  mkStream(h, "again");
  withHome(h, { ORCH_NO_NOTIFY: "1" }, () => {
    escalate("again", "k1");
    assert.deepEqual(sweepOrphans(), ["again"]);
    assert.deepEqual(sweepOrphans(), []);
    appendAck("again", "k1", "resolved", { resolved: true });
    assert.deepEqual(sweepOrphans(), [], "nothing open");
    assert.deepEqual(readDaemonState().orphaned, [], "ledger entry pruned");
    escalate("again", "k2");
    assert.deepEqual(sweepOrphans(), ["again"], "k2 pages");
  });
});

// The `orphaned` ledger as earlier polls left it: some entries can no longer page anything.
function seedLedger(h, orphaned) {
  const f = path.join(h, ".config", "orchestrator", "desk-daemon", "state.json");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ retries: {}, paged: [], pagedIds: [], errors: {}, orphaned }));
}

test("sweepOrphans: ledger entries for a deleted stream, a done stream and a superseded claim are pruned", () => {
  const h = mkdtemp();
  const heldAt = iso(300);
  mkStream(h, "done1", { status: "done", held_by: "cc", held_at: heldAt });
  mkStream(h, "parked1", { status: "parked", held_by: "cc", held_at: heldAt });
  mkStream(h, "live1", { ageMin: 300, held_by: "cc", held_at: heldAt });
  withHome(h, { ORCH_NO_NOTIFY: "1" }, () => {
    escalate("done1");
    escalate("parked1");
    escalate("live1");
    // "gone" has no pointer file, but a daemon page for it is still open: only the missing stream can drop it
    const ddir = path.join(h, ".config", "orchestrator", "desk-daemon");
    fs.mkdirSync(ddir, { recursive: true });
    fs.writeFileSync(path.join(ddir, "escalations.jsonl"), JSON.stringify({ stream: "gone", key: "k", reason: "r" }) + "\n");
    seedLedger(h, [
      "orphan:Bad Name:unheld", // not a valid stream name: readStream reads it as missing, so it is pruned and the prune goes on
      "orphan:gone:unheld", // the pointer file was deleted
      `orphan:done1:${heldAt}`, // the stream finished after it paged
      `orphan:parked1:${heldAt}`, // the stream was parked after it paged
      `orphan:live1:${iso(400)}`, // an old claim, superseded by heldAt
      `orphan:live1:${heldAt}`, // the live stream's current claim
    ]);
    assert.deepEqual(sweepOrphans(), [], "nothing to page: live1 was already paged for this claim");
    assert.deepEqual(readDaemonState().orphaned, [`orphan:live1:${heldAt}`], "only the live stream's current entry survives");
  });
});

test("sweepOrphans: a live orphaned stream keeps its current entry and is never re-paged", () => {
  const h = mkdtemp();
  const heldAt = iso(300);
  mkStream(h, "still", { ageMin: 300, held_by: "cc", held_at: heldAt });
  withHome(h, { ORCH_NO_NOTIFY: "1" }, () => {
    escalate("still", "k1");
    assert.deepEqual(sweepOrphans(), ["still"]);
    assert.deepEqual(sweepOrphans(), [], "already paged for this claim");
    assert.deepEqual(sweepOrphans(), [], "and again");
    assert.deepEqual(readDaemonState().orphaned, [`orphan:still:${heldAt}`], "kept: current claim, escalation still open");
  });
});

test("orphaned: a session known to the mail store but busy on the stream is alive", () => {
  const h = mkdtemp();
  mkPeers(h, { sess: 120 });
  mkStream(h, "busy2", { ageMin: 300, held_by: "cc", held_session: "sess", held_at: iso(300), noted_at: iso(5) });
  withHome(h, {}, () => {
    escalate("busy2");
    assert.equal(streamOrphaned("busy2").orphaned, false);
  });
});

test("sweepOrphans: unheld stream keys on 'unheld'; a live holder is never swept", () => {
  const h = mkdtemp();
  mkPeers(h, { live: 1 });
  mkStream(h, "free");
  mkStream(h, "mine", { held_by: "cc", held_session: "live", held_at: iso(400) });
  withHome(h, { ORCH_NO_NOTIFY: "1" }, () => {
    escalate("free");
    escalate("mine");
    assert.deepEqual(sweepOrphans(), ["free"]);
    assert.deepEqual(readDaemonState().orphaned, ["orphan:free:unheld"]);
  });
});

// ---- the helper -------------------------------------------------------------------------------------------

function stubs(printed) {
  const bin = mkdtemp();
  const log = path.join(bin, "notify.log");
  fs.writeFileSync(path.join(bin, "notify-send"), `#!/bin/sh\necho "$@" >> "${log}"\n${printed ? `echo ${printed}\n` : ""}`, { mode: 0o755 });
  const rec = path.join(bin, "rec.sh");
  const out = path.join(bin, "launch.log");
  fs.writeFileSync(rec, `#!/bin/sh\necho "cwd=$(pwd) args=$*" >> "${out}"\n`, { mode: 0o755 });
  return { bin, log, rec, out };
}
function runNotice(h, st, env = {}) {
  // ORCH_TEST_ALLOW_NOTIFY opts past the tmp-ORCH_HOME guard so these tests can assert the notice path itself.
  return spawnSync(process.execPath, [NOTICE, "hs"], { env: { ...process.env, ORCH_HOME: h, ORCH_NO_NOTIFY: "", ORCH_TEST_ALLOW_NOTIFY: "1", PATH: `${st.bin}${path.delimiter}${process.env.PATH}`, ORCH_LAUNCH_CMD: `${st.rec} {stream} {harness}`, ...env }, encoding: "utf8" });
}
async function waitFor(file) {
  for (let i = 0; i < 100 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 50));
}

test("notice helper: choosing the action launches the command in the stream's repo", async () => {
  const h = mkdtemp();
  const repo = fs.realpathSync(mkdtemp());
  mkStream(h, "hs", { repo, held_by: "oc", held_at: iso(300) });
  withHome(h, {}, () => escalate("hs"));
  const st = stubs("cc");
  const r = runNotice(h, st, { ORCH_LAUNCH_CMD: `${st.rec} {stream} {harness}` });
  assert.equal(r.status, 0);
  const said = fs.readFileSync(st.log, "utf8");
  assert.match(said, /-u critical -A cc=Open in CC \(Claude Code\) -A oc=Open in OC \(OpenCode\) -A other=Open in Other \(Frood plugin\) -A cancel=Cancel --wait orchestrator desk hs: 1 escalation\(s\), unknown session/);
  await waitFor(st.out);
  assert.equal(fs.readFileSync(st.out, "utf8").trim(), `cwd=${repo} args=hs cc`);
});

test("notice helper: dismissing the notice launches nothing; a missing launcher never throws", async () => {
  const h = mkdtemp();
  mkStream(h, "hs", { held_at: null });
  withHome(h, {}, () => escalate("hs"));
  const st = stubs("");
  assert.equal(runNotice(h, st).status, 0);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fs.existsSync(st.out), false);
  const st2 = stubs("resolve");
  assert.equal(runNotice(h, st2, { ORCH_LAUNCH_CMD: "/nonexistent/launcher {stream}" }).status, 0);
});

test("notice helper: default launch is the terminal wrapper running claude (cc/unheld) or opencode --prompt (oc)", async () => {
  const h = mkdtemp();
  // Test CC held_by
  mkStream(h, "hs", { held_by: "cc", held_at: iso(300) });
  withHome(h, {}, () => escalate("hs"));
  const st = stubs("cc");
  fs.mkdirSync(path.join(h, ".config", "orchestrator"), { recursive: true });
  fs.writeFileSync(path.join(h, ".config", "orchestrator", "launch.json"), '{"mode":"terminal"}');
  // a stub terminal on PATH records its argv
  fs.writeFileSync(path.join(st.bin, "xdg-terminal-exec"), `#!/bin/sh\necho "$@" >> "${st.out}"\n`, { mode: 0o755 });
  runNotice(h, st, { ORCH_LAUNCH_CMD: "" });
  await waitFor(st.out);
  assert.equal(fs.readFileSync(st.out, "utf8").trim(), "-- claude /frood-next hs");
  fs.rmSync(st.out);
  // Test OC held_by
  mkStream(h, "hs", { held_by: "oc", held_at: iso(300) });
  const st2 = stubs("oc");
  fs.writeFileSync(path.join(st2.bin, "xdg-terminal-exec"), `#!/bin/sh\necho "$@" >> "${st2.out}"\n`, { mode: 0o755 });
  runNotice(h, st2, { ORCH_LAUNCH_CMD: "" });
  await waitFor(st2.out);
  assert.equal(fs.readFileSync(st2.out, "utf8").trim(), "-- opencode --prompt /frood-next hs");
});

test("notice helper: ORCH_NO_NOTIFY=1 does nothing", () => {
  const h = mkdtemp();
  mkStream(h, "hs");
  const st = stubs("resolve");
  runNotice(h, st, { ORCH_NO_NOTIFY: "1" });
  assert.equal(fs.existsSync(st.log), false);
});

// ---- holderSession ---------------------------------------------------------

function sessionsDir(h) { return path.join(h, ".claude", "sessions"); }
function writeSessionFile(h, pid, { sessionId, cwd = "/repo", name = "The Work", status = "idle", statusUpdatedAt } = {}) {
  fs.mkdirSync(sessionsDir(h), { recursive: true });
  fs.writeFileSync(path.join(sessionsDir(h), `${pid}.json`), JSON.stringify({
    sessionId, cwd, name, status,
    statusUpdatedAt: statusUpdatedAt ?? Date.now() - 10 * MIN,
  }));
}
// Mirror orphan.mjs's cwdSlug so the transcript lands where holderSession looks for it.
function testCwdSlug(cwd, home) {
  if (!cwd) return "home";
  let rel = cwd;
  if (home && rel.startsWith(home)) rel = rel.slice(home.length);
  rel = rel.replace(/^\/+/, "");
  return rel.replace(/\//g, "-") || "home";
}
function writeTranscript(h, sessionId, cwd, { mtimeAgoMin = 5, title } = {}) {
  const slug = testCwdSlug(cwd, h);
  const tdir = path.join(h, ".claude", "projects", slug);
  fs.mkdirSync(tdir, { recursive: true });
  const tfile = path.join(tdir, `${sessionId}.jsonl`);
  const now = Date.now();
  fs.writeFileSync(tfile, title ? JSON.stringify({ title }) : "{}", { flag: "wx" });
  try { fs.utimesSync(tfile, now - mtimeAgoMin * MIN, now - mtimeAgoMin * MIN); } catch {}
}

test("holderSession: cc live session file -> {id, title, idleMs, alive:true}", () => {
  const h = mkdtemp();
  mkStream(h, "s", { held_by: "cc", held_session: "ses_live", held_at: iso(300) });
  writeSessionFile(h, process.pid, { sessionId: "ses_live" });
  withHome(h, {}, () => {
    const got = holderSession("s");
    assert.ok(got, "holder found");
    assert.equal(got.id, "ses_live");
    assert.equal(got.alive, true);
    assert.ok(got.idleMs >= 0 && got.idleMs < 120 * MIN, "idleMs plausible: " + got.idleMs);
  });
});

test("holderSession: cc transcript fallback (no session file) -> alive:false", () => {
  const h = mkdtemp();
  mkStream(h, "s", { held_by: "cc", held_session: "ses_tx", repo: h, held_at: iso(300) });
  writeTranscript(h, "ses_tx", h, { mtimeAgoMin: 7, title: "Tx Work" });
  withHome(h, {}, () => {
    const got = holderSession("s");
    assert.ok(got, "holder found via transcript");
    assert.equal(got.id, "ses_tx");
    assert.equal(got.title, "Tx Work");
    assert.equal(got.alive, false);
    assert.ok(Number.isFinite(got.idleMs), "idleMs finite: " + got.idleMs);
  });
});

test("holderSession: oc opencode.db row -> {id, idleMs, alive:true}", () => {
  const h = mkdtemp();
  const ocdb = path.join(h, "opencode.db");
  const db = new DatabaseSync(ocdb);
  db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_updated INTEGER);");
  db.prepare("INSERT INTO session_v2 VALUES ('oc_ses', ?)").run(Date.now() - 4 * MIN);
  db.close();
  mkStream(h, "s", { held_by: "oc", held_session: "oc_ses", held_at: iso(300) });
  withHome(h, { PEER_MAIL_OC_DB: ocdb }, () => {
    const got = holderSession("s");
    assert.ok(got, "oc holder found");
    assert.equal(got.id, "oc_ses");
    assert.equal(got.alive, true);
    assert.ok(got.idleMs >= 0 && got.idleMs < 60 * MIN, "idleMs plausible: " + got.idleMs);
  });
});

test("holderSession: not held / no held_session -> null", () => {
  const h = mkdtemp();
  mkStream(h, "s", { held_by: "cc", held_session: null });
  withHome(h, {}, () => assert.equal(holderSession("s"), null));
});

test("holderSession: held_session but nothing found -> null", () => {
  const h = mkdtemp();
  mkStream(h, "s", { held_by: "cc", held_session: "ses_gone", held_at: iso(300) });
  withHome(h, {}, () => assert.equal(holderSession("s"), null));
});

// ---- streamOrphaned waiting/holder -----------------------------------------

test("streamOrphaned: held idle cc with live holder session -> waiting:true, holder set", () => {
  const h = mkdtemp();
  mkPeers(h, { ses_live: 120 }); // present in mail store but silent -> enters the holder branch
  mkStream(h, "s", { ageMin: 300, held_by: "cc", held_session: "ses_live", held_at: iso(300) });
  writeSessionFile(h, process.pid, { sessionId: "ses_live", statusUpdatedAt: Date.now() - 90 * MIN });
  withHome(h, {}, () => {
    escalate("s");
    const r = streamOrphaned("s");
    assert.equal(r.orphaned, true);
    assert.equal(r.waiting, true);
    assert.equal(r.holder.id, "ses_live");
    assert.match(r.why, /waiting on you/);
    assert.match(r.why, /idle \d+h/);
  });
});

test("streamOrphaned: held idle cc whose holder session is gone -> today's activity text", () => {
  const h = mkdtemp();
  mkPeers(h, {});
  mkStream(h, "s", { ageMin: 300, held_by: "cc", held_session: "ses_gone", held_at: iso(300) });
  withHome(h, {}, () => {
    escalate("s");
    const r = streamOrphaned("s");
    assert.equal(r.orphaned, true);
    assert.equal(r.waiting, undefined);
    assert.equal(r.holder, undefined);
    assert.match(r.why, /no activity/);
  });
});

// ---- openEscalations ticket filtering --------------------------------------

function boardDir(h) { return path.join(h, ".opencode", "board", "tickets"); }
function writeTicket(h, id, stage) {
  const d = boardDir(h);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `${id}.json`), JSON.stringify({ schema: 1, id, title: `t ${id}`, stage }));
}

test("openEscalations: a paged child-session record is not an escalation", () => {
  const h = mkdtemp();
  mkStream(h, "s");
  const dir = path.join(h, ".config", "orchestrator", "desk-daemon");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "escalations.jsonl"), [{ stream: "s", key: "child:s:local_abc", reason: "ESCALATE unknown-event child:s:local_abc" }, { stream: "s", key: "a", reason: "r-a" }].map((o) => JSON.stringify(o)).join("\n") + "\n");
  withHome(h, {}, () => assert.deepEqual(openEscalations("s").map((e) => e.key), ["a"]));
});

test("openEscalations: ticket closed -> row dropped", () => {
  const h = mkdtemp();
  mkStream(h, "s", { repo: h });
  writeTicket(h, "t1", "closed");
  const key = "verdict:t1/worker-r1:done";
  const dir = path.join(h, ".config", "orchestrator", "desk-daemon");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "escalations.jsonl"), JSON.stringify({ stream: "s", key, reason: "r" }) + "\n");
  withHome(h, {}, () => assert.equal(openEscalations("s").length, 0, "closed ticket drops the row"));
});

test("openEscalations: ticket shipped -> row dropped", () => {
  const h = mkdtemp();
  mkStream(h, "s", { repo: h });
  writeTicket(h, "t2", "shipped");
  const key = "run:t2/critic-r3:fail";
  const dir = path.join(h, ".config", "orchestrator", "desk-daemon");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "escalations.jsonl"), JSON.stringify({ stream: "s", key, reason: "r" }) + "\n");
  withHome(h, {}, () => assert.equal(openEscalations("s").length, 0, "shipped ticket drops the row"));
});

test("openEscalations: missing ticket -> row stays open", () => {
  const h = mkdtemp();
  mkStream(h, "s", { repo: h });
  const key = "verdict:t3/worker-r1:done";
  const dir = path.join(h, ".config", "orchestrator", "desk-daemon");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "escalations.jsonl"), JSON.stringify({ stream: "s", key, reason: "r" }) + "\n");
  withHome(h, {}, () => {
    const rows = openEscalations("s");
    assert.equal(rows.length, 1, "missing ticket keeps the row open");
    assert.equal(rows[0].key, key);
  });
});

test("openEscalations: escalation ack key without verdict/run prefix stays open", () => {
  const h = mkdtemp();
  mkStream(h, "s", { repo: h });
  const dir = path.join(h, ".config", "orchestrator", "desk-daemon");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "escalations.jsonl"), JSON.stringify({ stream: "s", key: "plain-key", reason: "r" }) + "\n");
  withHome(h, {}, () => assert.equal(openEscalations("s").length, 1));
});

// A stream whose only escalations belong to closed or shipped tickets has nothing open: it is not orphaned,
// and the desk must not page for it (the "0 escalation(s)" notices came from a recount that ignored this).
test("streamOrphaned: escalations of closed/shipped tickets do not orphan the stream", () => {
  for (const stage of ["closed", "shipped"]) {
    const h = mkdtemp();
    mkStream(h, "s", { repo: h });
    writeTicket(h, "t1", stage);
    const dir = path.join(h, ".config", "orchestrator", "desk-daemon");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "escalations.jsonl"), JSON.stringify({ stream: "s", key: "verdict:t1/worker-r1:done", reason: "r" }) + "\n");
    withHome(h, {}, () => {
      const r = streamOrphaned("s");
      assert.equal(r.orphaned, false, `${stage} ticket: the stream is not orphaned`);
      assert.equal(r.escalations.length, 0, `${stage} ticket: its escalation is not open`);
    });
  }
});

test("ticketResolved: closed/shipped true, open false, missing ticket false", () => {
  const h = mkdtemp();
  writeTicket(h, "tc", "closed");
  writeTicket(h, "ts", "shipped");
  writeTicket(h, "to", "working");
  withHome(h, {}, () => {
    assert.equal(ticketResolved("verdict:tc/worker-r1:done", h), true);
    assert.equal(ticketResolved("run:ts/critic-r3:fail", h), true);
    assert.equal(ticketResolved("verdict:to/worker-r1:done", h), false);
    assert.equal(ticketResolved("verdict:nope/worker-r1:done", h), false);
  });
});

test("resolvePeerSession: a plain id passes through; empty is null", async () => {
  const { resolvePeerSession } = await import("../bin/orphan.mjs");
  assert.equal(resolvePeerSession("ses_plain123"), "ses_plain123");
  assert.equal(resolvePeerSession(""), null);
  assert.equal(resolvePeerSession(null), null);
});

test("resolvePeerSession: a local_ id maps via the sessions dir; non-json siblings are skipped", async () => {
  const { resolvePeerSession } = await import("../bin/orphan.mjs");
  const h = mkdtemp();
  const dir = path.join(h, ".claude", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  // a .key sibling with a matching hostSessionId must not match
  fs.writeFileSync(path.join(dir, "7.key"), JSON.stringify({ hostSessionId: "local_h1", sessionId: "ses_wrong" }));
  // a live pid (this process) holding the host id, older updated
  const mine = process.pid;
  fs.writeFileSync(path.join(dir, `${mine}.json`), JSON.stringify({ hostSessionId: "local_h1", sessionId: "ses_live", status: "idle", statusUpdatedAt: Date.now() - 50 * MIN }));
  // a surely-dead pid with the same host id but a newer updated: liveness beats recency
  const dead = 2147483647;
  try {
    process.kill(dead, 0);
  } catch (e) {
    assert.notEqual(e.code, undefined, "probing a dead pid throws");
  }
  fs.writeFileSync(path.join(dir, `${dead}.json`), JSON.stringify({ hostSessionId: "local_h1", sessionId: "ses_dead", status: "idle", statusUpdatedAt: Date.now() - MIN }));
  assert.equal(resolvePeerSession("local_h1", h), "ses_live", "a live pid wins over a newer dead one");
  fs.rmSync(path.join(dir, `${mine}.json`));
  assert.equal(resolvePeerSession("local_h1", h), "ses_dead", "without a live pid the newest updated wins");
  assert.equal(resolvePeerSession("local_nobody", h), null, "unmapped local_ is null");
});

test("parentSession: null with no held_parent; live via recent peer presence; not live when idle past the threshold", async () => {
  const { parentSession } = await import("../bin/orphan.mjs");
  const h = mkdtemp();
  mkPeers(h, { "parent-live": 5, "parent-old": 120 });
  mkStream(h, "bare", { ageMin: 200, held_by: "cc", held_session: "child1", held_at: iso(200) });
  mkStream(h, "live", { ageMin: 200, held_by: "cc", held_session: "child1", held_at: iso(200), held_parent: "parent-live" });
  mkStream(h, "stale", { ageMin: 200, held_by: "cc", held_session: "child1", held_at: iso(200), held_parent: "parent-old" });
  mkStream(h, "ghost", { ageMin: 200, held_by: "cc", held_session: "child1", held_at: iso(200), held_parent: "local_nobody" });
  withHome(h, {}, () => {
    escalate("bare");
    escalate("live");
    escalate("stale");
    escalate("ghost");
    assert.equal(parentSession("bare"), null, "no held_parent");
    const p = parentSession("live");
    assert.equal(p.id, "parent-live");
    assert.equal(p.live, true);
    assert.ok(p.idleMs >= 0 && p.idleMs < orphanThresholdMs());
    assert.equal(parentSession("stale").live, false, "a parent idle past the threshold is not live");
    assert.equal(parentSession("ghost"), null, "an unmapped local_ parent is null");
  });
});

test("parentSession: a live pid is live inside the wake window (3 h), not past it (25 h)", async () => {
  const { parentSession } = await import("../bin/orphan.mjs");
  const h = mkdtemp();
  const dir = path.join(h, ".claude", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  // a live pid (this process): idle 3 h first, then idle 25 h
  fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ hostSessionId: "local_awake", sessionId: "parent-awake", status: "idle", statusUpdatedAt: Date.now() - 180 * MIN }));
  mkStream(h, "w3", { ageMin: 300, held_by: "cc", held_session: "child1", held_at: iso(300), held_parent: "local_awake" });
  withHome(h, {}, () => {
    escalate("w3");
    const p = parentSession("w3");
    assert.equal(p.id, "parent-awake");
    assert.equal(p.live, true, "a live-pid parent idle 3 h is inside the 24 h wake window");
    assert.ok(p.idleMs > 170 * MIN && p.idleMs < 190 * MIN);
  });
  fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ hostSessionId: "local_awake", sessionId: "parent-awake", status: "idle", statusUpdatedAt: Date.now() - 25 * 60 * MIN }));
  withHome(h, {}, () => {
    const p = parentSession("w3");
    assert.equal(p.id, "parent-awake");
    assert.equal(p.live, false, "a live-pid parent idle 25 h is past the wake window");
  });
});

test("parentSession: a dead-pid or transcript-only parent idle 3 h keeps the orphan bound (not live)", async () => {
  const { parentSession } = await import("../bin/orphan.mjs");
  const h = mkdtemp();
  const dir = path.join(h, ".claude", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  // dead pid holding the host id, updated 3 h ago; peer presence equally old so idleness is known
  const dead = 2147483647;
  fs.writeFileSync(path.join(dir, `${dead}.json`), JSON.stringify({ hostSessionId: "local_gone", sessionId: "parent-gone", status: "idle", statusUpdatedAt: Date.now() - 180 * MIN }));
  mkStream(h, "d3", { ageMin: 300, held_by: "cc", held_session: "child1", held_at: iso(300), held_parent: "local_gone" });
  mkPeers(h, { "parent-gone": 180 });
  // transcript-only parent: no session file at all, transcript mtime 3 h ago
  const repo = path.join(h, "wt");
  fs.mkdirSync(repo, { recursive: true });
  const tdir = path.join(h, ".claude", "projects", "wt");
  fs.mkdirSync(tdir, { recursive: true });
  const tfile = path.join(tdir, "parent-tx.jsonl");
  fs.writeFileSync(tfile, '{"sessionId":"parent-tx"}\n');
  const threeH = Date.now() - 180 * MIN;
  fs.utimesSync(tfile, new Date(threeH), new Date(threeH));
  mkStream(h, "t3", { ageMin: 300, repo, held_by: "cc", held_session: "child1", held_at: iso(300), held_parent: "parent-tx" });
  withHome(h, {}, () => {
    escalate("d3");
    escalate("t3");
    assert.equal(parentSession("d3").live, false, "dead-pid parent idle 3 h exceeds the 60 min orphan bound");
    assert.equal(parentSession("t3").live, false, "transcript-only parent idle 3 h exceeds the 60 min orphan bound");
  });
});
