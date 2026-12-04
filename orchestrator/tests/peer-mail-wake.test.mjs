import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(HERE, "..", "hooks", "peer-mail-wake.js");

const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});

function tmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  CLEAN.push(d);
  return d;
}

const SESSION = "ses_wake0000000000000000001";
const OTHER = "ses_other0000000000000000002";

function makeMailbox(file, rows, { withExpiry = true } = {}) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec(
      `CREATE TABLE messages (
         id TEXT PRIMARY KEY, ts INTEGER, from_session TEXT, from_title TEXT, from_branch TEXT,
         to_session TEXT, subject TEXT, status TEXT${withExpiry ? ", expires_at INTEGER" : ""});`,
    );
    const sql = withExpiry
      ? "INSERT INTO messages (id, ts, from_session, from_title, from_branch, to_session, subject, status, expires_at) VALUES (?,?,?,?,?,?,?,?,?)"
      : "INSERT INTO messages (id, ts, from_session, from_title, from_branch, to_session, subject, status) VALUES (?,?,?,?,?,?,?,?)";
    const ins = db.prepare(sql);
    const now = Date.now();
    for (const r of rows) {
      const base = [r.id, r.ts ?? now, r.from ?? "ses_sender", r.from_title ?? "orch", r.from_branch ?? "main", r.to, r.subject ?? `subj ${r.id}`, r.status ?? "unread"];
      if (withExpiry) ins.run(...base, r.expires ?? now + 7 * 24 * 60 * 60 * 1000);
      else ins.run(...base);
    }
  } finally { db.close(); }
}

function envFor(over = {}) {
  const env = { ...process.env };
  // The suite itself may run under `claude -p` (CLAUDE_CODE_SESSION_ATTENDED=0): every hook run
  // starts from the interactive default (unset) and only takes the value a test explicitly sets.
  delete env.CLAUDE_CODE_SESSION_ATTENDED;
  if (over.attended !== undefined) env.CLAUDE_CODE_SESSION_ATTENDED = String(over.attended);
  if (over.orchHome) env.ORCH_HOME = over.orchHome;
  if (over.mailbox) env.PEER_MAIL_DB = over.mailbox;
  env.PEER_WAKE_POLL_MS = String(over.pollMs ?? 50);
  env.PEER_WAKE_MAX_MIN = String(over.maxMin ?? 1);
  return env;
}

function startHook(over, stdin) {
  const ps = spawn(process.execPath, [HOOK], { env: envFor(over), encoding: "utf8" });
  if (stdin !== undefined) ps.stdin.write(stdin);
  ps.stdin.end();
  let stderr = "", stdout = "";
  ps.stderr.on("data", (d) => (stderr += d));
  ps.stdout.on("data", (d) => (stdout += d));
  const wait = new Promise((resolve) => ps.on("close", (code, signal) => resolve({ code, signal, stderr, stdout })));
  return { ps, pid: ps.pid, kill: () => { try { ps.kill("SIGTERM"); } catch {} }, wait };
}

async function waitWithTimeout(promise, ms, msg) {
  let timer;
  const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(msg || "timeout")), ms); });
  try { return await Promise.race([promise, timeout]); } finally { clearTimeout(timer); }
}

const STATE_SUB = path.join(".config", "orchestrator", "peer-wake");
function pidFile(home) { return path.join(home, STATE_SUB, `${SESSION}.pid`); }
function announcedFile(home) { return path.join(home, STATE_SUB, `${SESSION}.announced`); }

// ---------------------------------------------------------------- stdin handling

test("bad stdin -> exit 0", async () => {
  const d = tmpDir("pmw-");
  const { ps, wait } = startHook({ orchHome: d, mailbox: path.join(d, "m.db") }, "not json at all");
  const r = await waitWithTimeout(wait, 5000, "bad stdin did not exit");
  assert.equal(r.code, 0, `bad stdin exited ${r.code}`);
});

test("missing session_id -> exit 0", async () => {
  const d = tmpDir("pmw-");
  const { ps, wait } = startHook({ orchHome: d, mailbox: path.join(d, "m.db") }, JSON.stringify({ foo: 1 }));
  const r = await waitWithTimeout(wait, 5000, "missing session did not exit");
  assert.equal(r.code, 0, `missing session exited ${r.code}`);
});

// ---------------------------------------------------------------- unread mail wakes

test("unread mail for the session -> exit 2 within ~1s, stderr names id/from/subject", async () => {
  const d = tmpDir("pmw-");
  const mbox = path.join(d, "m.db");
  makeMailbox(mbox, [{ id: "msg_a", to: SESSION, from_title: "desk", subject: "ESCALATE no-ticket" }]);
  const started = Date.now();
  const { ps, wait } = startHook({ orchHome: d, mailbox: mbox }, JSON.stringify({ session_id: SESSION }));
  const r = await waitWithTimeout(wait, 5000, "wake hook did not exit 2");
  assert.equal(r.code, 2, `expected exit 2, got ${r.code} (${r.signal})`);
  assert.ok(Date.now() - started < 2500, `woke too slowly: ${Date.now() - started}ms`);
  assert.match(r.stderr, /peer-mail: 1 new message\(s\)/);
  assert.match(r.stderr, /msg_a/);
  assert.match(r.stderr, /desk/);
  assert.match(r.stderr, /ESCALATE no-ticket/);
  assert.match(r.stderr, /peer_read/);
  assert.match(r.stderr, /peer_ack/);
});

// ---------------------------------------------------------------- headless runs

test("CLAUDE_CODE_SESSION_ATTENDED=0 -> exit 0 at once, log line, no pid file, no polling", async () => {
  const d = tmpDir("pmw-");
  const mbox = path.join(d, "m.db");
  makeMailbox(mbox, [{ id: "msg_a", to: SESSION, from_title: "desk", subject: "ESCALATE no-ticket" }]);
  const started = Date.now();
  const { ps, wait } = startHook({ orchHome: d, mailbox: mbox, attended: "0" }, JSON.stringify({ session_id: SESSION }));
  const r = await waitWithTimeout(wait, 5000, "headless hook did not exit");
  assert.equal(r.code, 0, `headless exited ${r.code} (${r.signal})`);
  assert.ok(Date.now() - started < 2000, `headless did not exit at once: ${Date.now() - started}ms`);
  const log = path.join(d, ".config", "orchestrator", "peer-wake", "peer-wake.log");
  assert.ok(fs.existsSync(log), "peer-wake.log was not written");
  assert.match(fs.readFileSync(log, "utf8"), /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z headless \(CLAUDE_CODE_SESSION_ATTENDED=0\): exit/);
  assert.equal(fs.existsSync(pidFile(d)), false, "no pid file for a headless run");
});

test("CLAUDE_CODE_SESSION_ATTENDED=1 -> still waits (killed cleanly with exit 0)", async () => {
  const d = tmpDir("pmw-");
  const mbox = path.join(d, "m.db");
  makeMailbox(mbox, []); // empty: nothing to wake on, so an attended hook keeps polling
  const { ps, kill, wait } = startHook({ orchHome: d, mailbox: mbox, maxMin: 1, attended: "1" }, JSON.stringify({ session_id: SESSION }));
  let woke = false;
  try { await waitWithTimeout(wait, 700, "stayed-alive probe"); woke = true; } catch { /* stayed alive: good */ }
  assert.equal(woke, false, "attended=1 woke the hook (exited 2)");
  kill();
  const res = await waitWithTimeout(wait, 3000, "hook did not exit after kill");
  assert.equal(res.code, 0, `attended=1 killed hook exited ${res.code} (${res.signal})`);
});

test("CLAUDE_CODE_SESSION_ATTENDED unset -> still waits (killed cleanly with exit 0)", async () => {
  const d = tmpDir("pmw-");
  const mbox = path.join(d, "m.db");
  makeMailbox(mbox, []);
  const { ps, kill, wait } = startHook({ orchHome: d, mailbox: mbox, maxMin: 1 }, JSON.stringify({ session_id: SESSION }));
  let woke = false;
  try { await waitWithTimeout(wait, 700, "stayed-alive probe"); woke = true; } catch { /* stayed alive: good */ }
  assert.equal(woke, false, "unset CLAUDE_CODE_SESSION_ATTENDED woke the hook");
  kill();
  const res = await waitWithTimeout(wait, 3000, "hook did not exit after kill");
  assert.equal(res.code, 0, `unset killed hook exited ${res.code} (${res.signal})`);
});

// ---------------------------------------------------------------- announced suppression

test("already-announced id -> no wake (stays alive, killed cleanly with exit 0)", async () => {
  const d = tmpDir("pmw-");
  const mbox = path.join(d, "m.db");
  makeMailbox(mbox, [{ id: "msg_a", to: SESSION, from_title: "desk", subject: "ESCALATE" }]);
  fs.mkdirSync(path.dirname(pidFile(d)), { recursive: true });
  fs.writeFileSync(announcedFile(d), JSON.stringify(["msg_a"]));
  const { ps, kill, wait } = startHook({ orchHome: d, mailbox: mbox, maxMin: 1 }, JSON.stringify({ session_id: SESSION }));
  let woke = false;
  try { await waitWithTimeout(wait, 700, "stayed-alive probe"); woke = true; } catch { /* stayed alive: good */ }
  assert.equal(woke, false, "announced mail woke the hook (exited 2) before we killed it");
  kill();
  const res = await waitWithTimeout(wait, 3000, "hook did not exit after kill");
  assert.equal(res.code, 0, `killed hook exited ${res.code} (${res.signal})`);
});

test("a NEW message after announcement -> exit 2", async () => {
  const d = tmpDir("pmw-");
  const mbox = path.join(d, "m.db");
  makeMailbox(mbox, [
    { id: "msg_old", to: SESSION, from_title: "desk", subject: "old" },
    { id: "msg_new", to: SESSION, from_title: "desk", subject: "fresh" },
  ]);
  fs.mkdirSync(path.dirname(pidFile(d)), { recursive: true });
  fs.writeFileSync(announcedFile(d), JSON.stringify(["msg_old"]));
  const { ps, wait } = startHook({ orchHome: d, mailbox: mbox }, JSON.stringify({ session_id: SESSION }));
  const r = await waitWithTimeout(wait, 5000, "new message after announcement did not wake");
  assert.equal(r.code, 2, `expected exit 2, got ${r.code}`);
  assert.match(r.stderr, /msg_new/);
  assert.doesNotMatch(r.stderr, /msg_old/);
});

// ---------------------------------------------------------------- filtering

test("mail to another session -> no wake", async () => {
  const d = tmpDir("pmw-");
  const mbox = path.join(d, "m.db");
  makeMailbox(mbox, [{ id: "msg_x", to: OTHER, from_title: "desk", subject: "for someone else" }]);
  const { ps, kill, wait } = startHook({ orchHome: d, mailbox: mbox, maxMin: 1 }, JSON.stringify({ session_id: SESSION }));
  let woke = false;
  try { await waitWithTimeout(wait, 700, "stayed-alive probe"); woke = true; } catch { /* stayed alive: good */ }
  assert.equal(woke, false, "other-session mail woke the hook");
  kill();
  const res = await waitWithTimeout(wait, 3000, "hook did not exit after kill");
  assert.equal(res.code, 0);
});

test("read mail (status != unread) -> no wake", async () => {
  const d = tmpDir("pmw-");
  const mbox = path.join(d, "m.db");
  makeMailbox(mbox, [{ id: "msg_r", to: SESSION, status: "read", subject: "already read" }]);
  const { ps, kill, wait } = startHook({ orchHome: d, mailbox: mbox, maxMin: 1 }, JSON.stringify({ session_id: SESSION }));
  let woke = false;
  try { await waitWithTimeout(wait, 700, "stayed-alive probe"); woke = true; } catch { /* stayed alive: good */ }
  assert.equal(woke, false, "read mail woke the hook");
  kill();
  const res = await waitWithTimeout(wait, 3000, "hook did not exit after kill");
  assert.equal(res.code, 0);
});

test("expired mail -> no wake", async () => {
  const d = tmpDir("pmw-");
  const mbox = path.join(d, "m.db");
  makeMailbox(mbox, [{ id: "msg_e", to: SESSION, expires: Date.now() - 1000, subject: "expired" }]);
  const { ps, kill, wait } = startHook({ orchHome: d, mailbox: mbox, maxMin: 1 }, JSON.stringify({ session_id: SESSION }));
  let woke = false;
  try { await waitWithTimeout(wait, 700, "stayed-alive probe"); woke = true; } catch { /* stayed alive: good */ }
  assert.equal(woke, false, "expired mail woke the hook");
  kill();
  const res = await waitWithTimeout(wait, 3000, "hook did not exit after kill");
  assert.equal(res.code, 0);
});

// ---------------------------------------------------------------- single instance

test("second instance SIGTERMs the first; pid file holds the second", async () => {
  const d = tmpDir("pmw-");
  const mbox = path.join(d, "m.db");
  makeMailbox(mbox, []);
  const { ps: s1, kill: k1, wait: w1 } = startHook({ orchHome: d, mailbox: mbox }, JSON.stringify({ session_id: SESSION }));
  await new Promise((r) => setTimeout(r, 250)); // let instance 1 settle and write its pid
  const { ps: s2, wait: w2 } = startHook({ orchHome: d, mailbox: mbox }, JSON.stringify({ session_id: SESSION }));
  const r1 = await waitWithTimeout(w1, 5000, "first instance did not exit after second started");
  assert.equal(r1.code, 0, `first instance exited ${r1.code} (${r1.signal}), expected 0`);
  const pid = Number(fs.readFileSync(pidFile(d), "utf8").trim());
  assert.equal(pid, s2.pid, `pid file holds ${pid}, expected instance 2 pid ${s2.pid}`);
  s2.kill();
  const r2 = await waitWithTimeout(w2, 3000, "second instance did not exit after kill");
  assert.equal(r2.code, 0, `second instance exited ${r2.code} (${r2.signal})`);
});

// ---------------------------------------------------------------- mailbox appears later

test("no mailbox file, then it appears with mail -> exit 2", async () => {
  const d = tmpDir("pmw-");
  const mbox = path.join(d, "m.db");
  // no mailbox yet
  const { ps, wait } = startHook({ orchHome: d, mailbox: mbox, maxMin: 1 }, JSON.stringify({ session_id: SESSION }));
  await new Promise((r) => setTimeout(r, 150)); // let it poll once with no DB
  makeMailbox(mbox, [{ id: "msg_l", to: SESSION, from_title: "desk", subject: "late" }]);
  const r = await waitWithTimeout(wait, 5000, "hook did not exit 2 after mailbox appeared");
  assert.equal(r.code, 2, `expected exit 2, got ${r.code}`);
  assert.match(r.stderr, /msg_l/);
});

// ---------------------------------------------------------------- notice relay

test("notice-only poll: no exit 2, notices.jsonl gains lines, second poll does not re-append", async () => {
  const d = tmpDir("pmw-");
  const mbox = path.join(d, "m.db");
  makeMailbox(mbox, [
    { id: "msg_n1", to: SESSION, from_title: "desk", subject: "notice: build finished" },
    { id: "msg_n2", to: SESSION, from_title: "desk", subject: "  NOTICE: progress only" },
  ]);
  const notices = path.join(d, ".config", "orchestrator", "notices.jsonl");
  const { ps, kill, wait } = startHook({ orchHome: d, mailbox: mbox }, JSON.stringify({ session_id: SESSION }));
  let woke = false;
  try { await waitWithTimeout(wait, 700, "stayed-alive probe"); woke = true; } catch { /* stayed alive: good */ }
  assert.equal(woke, false, "notice-only mail woke the hook (exited 2)");
  kill();
  const res = await waitWithTimeout(wait, 3000, "hook did not exit after kill");
  assert.equal(res.code, 0, `killed hook exited ${res.code} (${res.signal})`);
  const lines = () => fs.readFileSync(notices, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(lines().length, 2, `notices.jsonl has ${lines().length} lines, expected 2`);
  const ids = new Set(lines().map((l) => JSON.parse(l).id));
  assert.ok(ids.has("msg_n1") && ids.has("msg_n2"), `notices.jsonl ids: ${[...ids]}`);
  const announced = JSON.parse(fs.readFileSync(announcedFile(d), "utf8"));
  assert.deepEqual(announced, ["msg_n1", "msg_n2"], "both notices announced");

  // Second poll with the same announced state: stays alive, no re-append.
  const before = lines().length;
  const { ps: s2, wait: w2 } = startHook({ orchHome: d, mailbox: mbox }, JSON.stringify({ session_id: SESSION }));
  let woke2 = false;
  try { await waitWithTimeout(w2, 700, "stayed-alive probe 2"); woke2 = true; } catch { /* stayed alive: good */ }
  assert.equal(woke2, false, "second notice poll woke the hook");
  s2.kill();
  const res2 = await waitWithTimeout(w2, 3000, "second hook did not exit after kill");
  assert.equal(res2.code, 0, `second hook exited ${res2.code} (${res2.signal})`);
  assert.equal(lines().length, before, "second poll re-appended notices to notices.jsonl");
});

test("notice-only poll with more than 200 unread: no re-append across polls (no duplicate growth)", async () => {
  const d = tmpDir("pmw-");
  const mbox = path.join(d, "m.db");
  const COUNT = 221; // over the announced slice(-200) cap
  const rows = [];
  for (let i = 0; i < COUNT; i++) {
    rows.push({ id: `msg_big_${i}`, to: SESSION, from_title: "desk", subject: `notice: big ${i}` });
  }
  makeMailbox(mbox, rows);
  const notices = path.join(d, ".config", "orchestrator", "notices.jsonl");
  const { ps, kill, wait } = startHook({ orchHome: d, mailbox: mbox }, JSON.stringify({ session_id: SESSION }));
  let woke = false;
  try { await waitWithTimeout(wait, 700, "stayed-alive probe"); woke = true; } catch { /* stayed alive: good */ }
  assert.equal(woke, false, "notice-only mail woke the hook (exited 2)");
  let readLines = () => fs.existsSync(notices) ? fs.readFileSync(notices, "utf8").trim().split("\n").filter(Boolean) : [];
  // Wait for the first poll to relay all COUNT notices (one appendFileSync writes them all at once).
  await waitWithTimeout((async () => {
    for (let i = 0; i < 40; i++) { if (readLines().length >= COUNT) return; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error(`notices.jsonl never reached ${COUNT} lines`);
  })(), 5000, "notices.jsonl did not gain all notices");
  assert.equal(readLines().length, COUNT, `notices.jsonl has ${readLines().length} lines after first poll, expected ${COUNT}`);
  // A second tick must not re-append anything.
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(readLines().length, COUNT, `notices.jsonl re-appended on second poll: ${readLines().length} lines`);
  const ids = new Set(readLines().map((l) => JSON.parse(l).id));
  assert.equal(ids.size, COUNT, `notices.jsonl distinct ids ${ids.size} != line count ${readLines().length}`);
  kill();
  const res = await waitWithTimeout(wait, 3000, "hook did not exit after kill");
  assert.equal(res.code, 0, `killed hook exited ${res.code} (${res.signal})`);
});

test("mixed poll: exit 2 lists only non-notice messages plus (+N notices in notices.jsonl)", async () => {
  const d = tmpDir("pmw-");
  const mbox = path.join(d, "m.db");
  makeMailbox(mbox, [
    { id: "msg_n", to: SESSION, from_title: "desk", subject: "notice: still waiting" },
    { id: "msg_a", to: SESSION, from_title: "critic", subject: "CHANGES_REQUESTED on blast radius" },
  ]);
  const notices = path.join(d, ".config", "orchestrator", "notices.jsonl");
  const { ps, wait } = startHook({ orchHome: d, mailbox: mbox }, JSON.stringify({ session_id: SESSION }));
  const r = await waitWithTimeout(wait, 5000, "mixed poll did not exit 2");
  assert.equal(r.code, 2, `expected exit 2, got ${r.code}`);
  assert.match(r.stderr, /peer-mail: 1 new message\(s\)/);
  assert.match(r.stderr, /msg_a/);
  assert.match(r.stderr, /CHANGES_REQUESTED on blast radius/);
  assert.match(r.stderr, /peer_read/);
  assert.match(r.stderr, /peer_ack/);
  assert.doesNotMatch(r.stderr, /msg_n/);
  assert.doesNotMatch(r.stderr, /still waiting/);
  assert.match(r.stderr, /\(\+1 notices in notices\.jsonl\)/);
  const lines = fs.readFileSync(notices, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(lines.length, 1, `notices.jsonl has ${lines.length} lines, expected 1`);
  assert.equal(JSON.parse(lines[0]).id, "msg_n", "notice line recorded");
  const announced = JSON.parse(fs.readFileSync(announcedFile(d), "utf8"));
  assert.deepEqual(announced, ["msg_n", "msg_a"], "both mixed-poll messages announced");
});

test("notice: inside a subject (not a prefix) still wakes", async () => {
  const d = tmpDir("pmw-");
  const mbox = path.join(d, "m.db");
  makeMailbox(mbox, [{ id: "msg_x", to: SESSION, from_title: "desk", subject: "desk: ESCALATE notice: something" }]);
  const notices = path.join(d, ".config", "orchestrator", "notices.jsonl");
  const { ps, wait } = startHook({ orchHome: d, mailbox: mbox }, JSON.stringify({ session_id: SESSION }));
  const r = await waitWithTimeout(wait, 5000, "non-prefix notice did not wake");
  assert.equal(r.code, 2, `expected exit 2, got ${r.code}`);
  assert.match(r.stderr, /msg_x/);
  assert.match(r.stderr, /desk: ESCALATE notice: something/);
  assert.doesNotMatch(r.stderr, /notices\.jsonl/);
  assert.ok(!fs.existsSync(notices), "no notices.jsonl for a non-notice subject");
});

// ---------------------------------------------------------------- max-min deadline (exit 0)

test("exit 0 at PEER_WAKE_MAX_MIN with nothing found", async () => {
  const d = tmpDir("pmw-");
  const mbox = path.join(d, "m.db");
  makeMailbox(mbox, []); // empty
  // 0 minutes -> deadline already passed at first tick -> exit 0 immediately
  const { ps, wait } = startHook({ orchHome: d, mailbox: mbox, maxMin: 0 }, JSON.stringify({ session_id: SESSION }));
  const r = await waitWithTimeout(wait, 5000, "hook did not exit at MAX_MIN");
  assert.equal(r.code, 0, `expected exit 0 at MAX_MIN, got ${r.code}`);
});

// ---------------------------------------------------------------- errors never thrown

test("unreadable mailbox path is logged, not thrown", async () => {
  const d = tmpDir("pmw-");
  // The file exists (so it is not "missing") but cannot be opened: DatabaseSync throws.
  const mbox = path.join(d, "m.db");
  fs.writeFileSync(mbox, "");
  fs.chmodSync(mbox, 0o000);
  // maxMin 0.005 (0.3 s) at the test's 50 ms poll: several polls hit the open error before the deadline.
  const { ps, wait } = startHook({ orchHome: d, mailbox: mbox, maxMin: 0.005 }, JSON.stringify({ session_id: SESSION }));
  const r = await waitWithTimeout(wait, 5000, "hook threw on unreadable mailbox");
  fs.chmodSync(mbox, 0o600);
  assert.equal(r.code, 0, `expected exit 0, got ${r.code}`);
  const log = path.join(d, ".config", "orchestrator", "peer-wake", "peer-wake.log");
  assert.ok(fs.existsSync(log) && fs.readFileSync(log, "utf8").trim(), "the open error must be logged");
});
