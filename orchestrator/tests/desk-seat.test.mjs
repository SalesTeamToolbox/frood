import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { appendAck, appendEvent, streamsDir } from "../bin/handoff.mjs";
import { main, dpage, flushDigestQueue, setDigestEnabled, checkSeatPages } from "../bin/desk.mjs";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "desk-seat-"));
  const saved = { ...process.env };
  Object.assign(process.env, { ORCH_HOME: home, ORCH_NOW_MS: String(Date.now()), ORCH_DIGEST_MIN: "15",
    ORCH_SEAT_LIVE_MIN: "120", ORCH_NO_NOTIFY: "", ORCH_TEST_ALLOW_NOTIFY: "1",
    ORCH_DESKTOP_NOTIFY: "", ORCH_DAEMON_DRY_RUN: "", PEER_MAIL_OC_DB: path.join(home, "oc.db"),
    PATH: home + path.delimiter + saved.PATH });
  const notice = path.join(home, "notice");
  fs.writeFileSync(path.join(home, "notify-send"), '#!/bin/sh\necho called >> "$ORCH_HOME/notice"\n', { mode: 0o755 });
  const config = path.dirname(streamsDir());
  const queue = path.join(config, "desk-daemon", "digest-queue.jsonl");
  fs.mkdirSync(path.dirname(queue), { recursive: true });
  fs.mkdirSync(streamsDir(), { recursive: true });
  const file = path.join(home, ".local/share/opencode-peer-mail/mailbox.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE peers(session_id TEXT PRIMARY KEY,harness,title,directory,branch,first_seen,last_seen);
    CREATE TABLE messages(id,ts,from_session,from_title,from_branch,to_session,subject,body,status,expires_at);`);
  setDigestEnabled(true);
  t.after(() => {
    db.close();
    setDigestEnabled(false);
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    fs.rmSync(home, { recursive: true, force: true });
  });
  function stream(name, extra = {}) {
    fs.writeFileSync(path.join(streamsDir(), name + ".json"),
      JSON.stringify({ name, status: "active", repo: home, ...extra }));
  }
  stream("a");
  const seat = (action, id, ...args) => main(["seat", action, "--session", id, "--repo", home, ...args]);
  const rows = () => fs.existsSync(queue) ? fs.readFileSync(queue, "utf8").split("\n").filter(Boolean).map(JSON.parse) : [];
  const mail = () => db.prepare("SELECT * FROM messages ORDER BY rowid").all();
  const advance = min => { process.env.ORCH_NOW_MS = String(Number(process.env.ORCH_NOW_MS) + min * 60000); };
  return { seat, rows, mail, advance, stream, home, config, db, notice, queue };
}

test("claims refuse nested and live contenders, respect both clocks and notify each takeover once", async t => {
  const { seat, stream, advance, mail, db } = fixture(t);
  stream("child", { held_session: "nested", held_parent: "other" });
  assert.equal(await seat("claim", "nested", "--force"), 4);
  assert.equal(await seat("claim", "kid", "--parent", "other"), 4);
  assert.equal(await seat("claim", "ses_first"), 0);
  advance(121);
  db.prepare("INSERT INTO peers(session_id,last_seen) VALUES (?,?)").run("ses_first", Number(process.env.ORCH_NOW_MS));
  assert.equal(await seat("claim", "second"), 3);
  advance(115);
  assert.equal(await seat("heartbeat", "ses_first"), 0);
  advance(10);
  assert.equal(await seat("claim", "second"), 3);
  advance(121);
  assert.equal(await seat("claim", "second"), 0);
  assert.equal(await seat("claim", "third", "--force"), 0);
  assert.equal(await seat("release", "second"), 3);
  assert.equal(await seat("release", "third"), 0);
  assert.deepEqual(mail().map(m => m.to_session), ["ses_first", "second"]);
  assert.match(mail()[0].subject, /moved to second$/);
});

test("linked checkout shares the main seat, another repo has its own", async t => {
  const { seat, home, stream, mail } = fixture(t);
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: home, encoding: "utf8", timeout: 5000 });
    assert.equal(r.status, 0, r.stderr);
  };
  git("init", "-q");
  git("worktree", "add", "--orphan", "-b", "temp", "linked");
  git("init", "-q", "other");
  const linked = path.join(home, "linked"), other = path.join(home, "other");
  assert.equal(await seat("claim", "first", "--repo", linked), 0);
  assert.equal(await seat("claim", "other"), 3);
  assert.equal(await seat("claim", "second", "--repo", other), 0);
  stream("b", { repo: other });
  dpage("a", "a1", "senior");
  dpage("b", "b1", "senior");
  assert.equal(mail().length, 0);
  flushDigestQueue();
  assert.deepEqual(mail().map(m => m.to_session), ["first", "second"]);
});

test("backlog waits for a claim and successful delivery, resolving and batching by class", async t => {
  const { seat, rows, mail, advance, db, notice } = fixture(t);
  for (const key of ["one","one","two","resolved"]) dpage("a", key, "senior");
  dpage("a", "later", "worker-failed");
  appendAck("a", "resolved", "done", { resolved: true });
  flushDigestQueue();
  assert.equal(rows().length, 3);
  await seat("claim", "holder");
  assert.equal(mail().length, 0);
  db.exec("ALTER TABLE messages RENAME TO unavailable");
  flushDigestQueue();
  assert.equal(rows().length, 3);
  db.exec("ALTER TABLE unavailable RENAME TO messages");
  flushDigestQueue();
  assert.equal(mail().length, 1);
  assert.match(mail()[0].subject, /^desk: 2 items for /);
  assert.match(mail()[0].body, /Resolve with: .* resolve a two/);
  assert.equal(rows().length, 1);
  advance(15);
  flushDigestQueue();
  assert.equal(mail().length, 2);
  assert.deepEqual(rows(), []);
  assert.ok(!fs.existsSync(notice));
});

test("seat show lists the ticket repo's waiting work and stale seats hold it", async t => {
  const { seat, stream, home, mail, advance, rows } = fixture(t);
  const ticket = path.join(home, "ticket.json");
  fs.writeFileSync(ticket, JSON.stringify({ repo: home }));
  stream("a", { repo: "" });
  appendEvent("a", { kind: "queued", key: "run:t/worker:queued", run: "t/worker", ticket });
  await seat("claim", "first");
  advance(121);
  dpage("a", "run:t/worker:done", "senior");
  flushDigestQueue();
  assert.equal(mail().length, 0);
  const log = t.mock.method(console, "log", () => {});
  assert.equal(await main(["seat", "show", "--repo", home, "--json"]), 0);
  const view = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.equal(view.live, false);
  assert.equal(view.seat.session, "first");
  assert.equal(view.queued.length, 1);
  assert.equal(view.queued[0].seat, home);
  await seat("heartbeat", "first");
  flushDigestQueue();
  assert.equal(mail().length, 1);
  assert.deepEqual(rows(), []);
});

test("cap protects now items, overflow remains visible, expired items age out", async t => {
  const { seat, queue, home, mail, rows, advance } = fixture(t);
  const at = Number(process.env.ORCH_NOW_MS);
  const items = Array.from({ length: 201 }, (_, i) =>
    ({ seat: home, stream: "a", key: String(i), reason: "review", class: i ? "digest" : "now", at }));
  fs.writeFileSync(queue, items.map(it => JSON.stringify(it) + "\n").join(""));
  flushDigestQueue();
  assert.equal(rows().length, 200);
  assert.deepEqual(rows().slice(0, 2).map(it => it.key), ["0", "2"]);
  await seat("claim", "holder");
  advance(16);
  flushDigestQueue();
  assert.match(mail()[0].body, /^a\/0:.*\+180 more \(desk.mjs seat show\)$/s);
  assert.equal(rows().length, 180);
  advance(7 * 1440);
  t.mock.method(console, "log", () => {});
  flushDigestQueue();
  assert.equal(rows().length, 0);
  assert.match(console.log.mock.calls[0].arguments[0], /expired/);
});

test("desk-check mails Frood and flushes under the watch lock without losing an append", async t => {
  const { seat, stream, queue, mail, rows, config } = fixture(t);
  stream("a", { repo: "" });
  dpage("a", "one", "senior");
  await checkSeatPages("daemon unavailable");
  assert.equal(rows().length, 2);
  await seat("claim", "owner", "--repo", process.cwd());
  const original = console.log;
  let appended = false;
  t.mock.method(console, "log", line => {
    if (!appended && line.includes("seat mail sent")) {
      assert.ok(fs.existsSync(path.join(config, "desk-watch.lock", "owner")));
      fs.appendFileSync(queue, JSON.stringify({ ...rows()[0], key: "new" }) + "\n");
      appended = true;
    }
    original(line);
  });
  await checkSeatPages("daemon unavailable");
  assert.ok(appended);
  assert.deepEqual(rows().map(it => it.key), ["new"]);
  assert.equal(mail().length, 2);
  assert.match(mail()[0].body, /daemon unavailable/);
  assert.match(mail()[1].body, /resolve a one/);
  assert.ok(!fs.existsSync(path.join(config, "desk-watch.lock")));
});

test("holder who owns the seat gets only the holder mail", async t => {
  const { seat, stream, mail, rows } = fixture(t);
  await seat("claim", "same");
  stream("a", { held_by: "cc", held_session: "same", held_at: "2020-01-01T00:00:00Z" });
  dpage("a", "one", "senior");
  flushDigestQueue();
  assert.equal(mail().length, 1);
  assert.deepEqual(rows(), []);
});

test("desktop notices require the setting or environment override", { skip: process.platform === "win32" }, t => {
  const { config, stream, notice } = fixture(t);
  stream("a", { status: "done" });
  dpage("a", "off", "senior");
  assert.ok(!fs.existsSync(notice));
  const file = path.join(config, "settings.json");
  fs.writeFileSync(file, JSON.stringify({ desk_desktop_notify: true }));
  dpage("a", "setting", "senior");
  fs.writeFileSync(file, JSON.stringify({ desk_desktop_notify: false }));
  process.env.ORCH_DESKTOP_NOTIFY = "1";
  dpage("a", "env", "senior");
  assert.equal(fs.readFileSync(notice, "utf8"), "called\ncalled\n");
});
