import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { main, sweepAutoTrain, readDaemonState, writeStartQueue } from "../bin/desk.mjs";
import { readEvents, unhandled } from "../bin/handoff.mjs";
import { failedPath } from "../bin/train-batch.mjs";

const sha = "a".repeat(40);
function fixture(t) {
  const saved = { ...process.env };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "desk-train-"));
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    fs.rmSync(home, { recursive: true, force: true });
  });
  const repo = path.join(home, "demo");
  const board = path.join(repo, ".opencode", "board");
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  };
  const adapter = auto_train => write(path.join(board, "adapter.json"), { base: "origin/main", auto_train });
  const ready = (id, reviewed_sha = sha) => write(path.join(board, "tickets", id + ".json"),
    { schema: 1, id, stage: "ready", signoffs: [{ reviewed_sha }] });
  adapter(true);
  ready("x");
  const git = (...args) => execFileSync("git", args, { cwd: repo, timeout: 10000, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "tracked"), "base");
  git("add", "tracked");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  Object.assign(process.env, {
    ORCH_HOME: home, ORCH_DESK_REPO_ROOT: repo, ORCH_NO_NOTIFY: "1", ORCH_AUTO_TRAIN: "1",
    ORCH_SYSTEMD_RUN: path.join(home, "runner"), ORCH_TRAIN_BATCH_BIN: path.join(home, "train stub.mjs"),
    ORCH_BOARD_BIN: path.join(home, "verify.mjs"), ORCH_DAEMON_DRY_RUN: "0", ORCH_NOW_MS: String(Date.now()),
    PATH: home + ":" + saved.PATH, FROOD_REPORTS_ROOT: path.join(home, "reports"),
    ORCH_AUTO_TRAIN_BACKOFF_H: "1", STUB_RC: "live", ACTIVE: "active", VERIFY: "0",
  });
  fs.writeFileSync(process.env.ORCH_BOARD_BIN, `
    import fs from "node:fs";
    const [cmd,id,flag,sha] = process.argv.slice(2);
    fs.appendFileSync(process.env.ORCH_HOME + "/verified", id + "\\n");
    if(cmd !== "verify" || !id || flag !== "--sha" || sha.length !== 40) process.exit(2);
    process.exit(Number(process.env.VERIFY));`);
  fs.writeFileSync(process.env.ORCH_SYSTEMD_RUN, `#!/bin/sh
echo "$@" >> "$ORCH_HOME/calls"
test "$STUB_RC" = live && exit 0
while test "$1" != --; do shift; done
shift
exec "$@"`, { mode: 0o755 });
  fs.writeFileSync(process.env.ORCH_TRAIN_BATCH_BIN, `
    console.log(JSON.stringify({tickets:{landed:process.env.STUB_RC === "0" ? ["x","y"] : []}}));
    console.error("first line\\nsecond line");
    process.exit(Number(process.env.STUB_RC));`);
  fs.writeFileSync(path.join(home, "systemctl"), `#!/bin/sh
if test "$2" = is-active; then echo "$ACTIVE"; test "$ACTIVE" = active; else echo Result=oom-kill; fi`, { mode: 0o755 });
  const log = t.mock.method(console, "log", () => {});
  const logs = () => log.mock.calls.map(c => c.arguments.join(" ")).join("\n");
  const advance = (hours = 1) => { process.env.ORCH_NOW_MS = String(+process.env.ORCH_NOW_MS + hours * 3600000); };
  const calls = () => fs.existsSync(path.join(home, "calls")) ? fs.readFileSync(path.join(home, "calls"), "utf8").trim().split("\n") : [];
  const run = rc => {
    process.env.STUB_RC = String(rc);
    sweepAutoTrain();
    assert.ok(readDaemonState().autoTrain.demo);
    sweepAutoTrain();
    assert.ok(!readDaemonState().autoTrain.demo);
  };
  return { home, repo, board, adapter, ready, git, write, calls, logs, advance, run };
}

test("one live claim batches two tickets, stuck and missing rc page once", t => {
  const { ready, calls, logs, advance } = fixture(t);
  ready("y");
  sweepAutoTrain();
  sweepAutoTrain();
  assert.match(calls()[0], /--unit=frood-autotrain-demo-\d+ .*Nice=10 .*--ticket 'x' --ticket 'y'/);
  advance(3);
  sweepAutoTrain();
  sweepAutoTrain();
  assert.equal(calls().length, 1);
  assert.equal(logs().match(/auto-train-stuck/g)?.length, 1);
  process.env.ACTIVE = "inactive";
  sweepAutoTrain();
  sweepAutoTrain();
  assert.equal(logs().match(/auto-train-failed no-rc .*Result=oom-kill/g)?.length, 1);
  assert.equal(readDaemonState().autoTrainAttempts["x@" + sha].last_rc, "no-rc");
  assert.equal(calls().length, 1);
});

test("with desktop notices off, train pages wait for the repo seat", t => {
  const { home, repo, run, advance } = fixture(t);
  process.env.ORCH_DESKTOP_NOTIFY = "0";
  run(1);
  advance();
  run(1);
  const queued = fs.readFileSync(path.join(home, ".config", "orchestrator", "desk-daemon", "digest-queue.jsonl"), "utf8")
    .trim().split("\n").map(JSON.parse);
  assert.deepEqual(queued.map(it => it.reason.split(" ")[0]), ["auto-train-red", "auto-train-gave-up"]);
  assert.ok(queued.every(it => it.seat === fs.realpathSync(repo) && it.class === "now"));
});

test("opt in, global and local switches, cap, branch, tracked changes and verify gate", async t => {
  const { adapter, board, write, git, repo, calls, logs } = fixture(t);
  adapter(undefined);
  sweepAutoTrain();
  adapter(false);
  sweepAutoTrain();
  adapter(true);
  process.env.ORCH_AUTO_TRAIN = "0";
  sweepAutoTrain();
  process.env.ORCH_AUTO_TRAIN = "1";
  process.env.ORCH_DAEMON_DRY_RUN = "1";
  sweepAutoTrain();
  process.env.ORCH_DAEMON_DRY_RUN = "0";
  assert.equal(await main(["daemon", "auto-train", "--pause", repo]), 0);
  sweepAutoTrain();
  await main(["daemon", "status"]);
  assert.match(logs(), /auto-train demo paused/);
  assert.equal(await main(["daemon", "auto-train", "--resume", "demo"]), 0);
  const marker = path.join(board, "trains", "another.json");
  write(marker, { ticket: "another", pid: process.pid });
  sweepAutoTrain();
  fs.unlinkSync(marker);
  git("switch", "-qc", "other");
  sweepAutoTrain();
  git("switch", "-q", "main");
  fs.appendFileSync(path.join(repo, "tracked"), "dirty");
  sweepAutoTrain();
  git("restore", "tracked");
  process.env.VERIFY = "1";
  sweepAutoTrain();
  assert.deepEqual(calls(), []);
  process.env.VERIFY = "0";
  sweepAutoTrain();
  assert.equal(calls().length, 1);
});

test("disabled and paused ticks including status never spawn git", async t => {
  const { home, adapter, repo } = fixture(t);
  fs.writeFileSync(path.join(home, "git"), '#!/bin/sh\necho called >> "$ORCH_HOME/git-calls"\nexit 1\n', { mode: 0o755 });
  adapter(false);
  sweepAutoTrain();
  adapter(true);
  assert.equal(await main(["daemon", "auto-train", "--pause", repo]), 0);
  sweepAutoTrain();
  await main(["daemon", "status"]);
  assert.ok(!fs.existsSync(path.join(home, "git-calls")));
});

test("slow verify yields to the next tick and failures cool down per signed sha", t => {
  const { home, ready, advance, calls } = fixture(t);
  ready("y");
  let time = 0;
  t.mock.method(performance, "now", () => time += 3000);
  const ctx = {};
  const verified = () => fs.readFileSync(path.join(home, "verified"), "utf8").trim().split("\n");
  process.env.VERIFY = "1";
  sweepAutoTrain(ctx);
  assert.deepEqual(verified(), ["x"]);
  sweepAutoTrain(ctx);
  sweepAutoTrain(ctx);
  assert.deepEqual(verified(), ["x", "y"]);
  ready("x", "c".repeat(40));
  sweepAutoTrain(ctx);
  assert.deepEqual(verified(), ["x", "y", "x"]);
  advance(0.02);
  process.env.VERIFY = "0";
  sweepAutoTrain(ctx);
  assert.deepEqual(verified(), ["x", "y", "x", "y"]);
  assert.equal(calls().length, 1);
});

test("refusals back off without counting, conflict caps per sha, failed map excludes red", t => {
  const { calls, run, advance, ready, logs, write } = fixture(t);
  run(3);
  sweepAutoTrain();
  assert.equal(calls().length, 1);
  advance();
  run(3);
  assert.equal(readDaemonState().autoTrainAttempts["x@" + sha].attempts, 0);
  assert.equal(logs(), "");
  advance();
  run(1);
  assert.match(logs(), /auto-train-red x first line/);
  assert.doesNotMatch(logs(), /second line/);
  advance(0.5);
  sweepAutoTrain();
  assert.equal(calls().length, 3);
  advance();
  run(1);
  advance(2);
  sweepAutoTrain();
  assert.equal(calls().length, 4);
  ready("y");
  ready("red");
  write(failedPath(), { red: sha });
  run(3);
  assert.match(calls()[4], /--ticket 'y'/);
  assert.doesNotMatch(calls()[4], /--ticket '(x|red)'/);
  ready("x", "b".repeat(40));
  advance();
  run(3);
  assert.match(calls()[5], /--ticket 'x'/);
  assert.equal(logs().match(/auto-train-gave-up/g)?.length, 1);
});

for (const rc of [5, 6]) test(`rc ${rc} stops until resume`, async t => {
  const { run, calls, advance, logs } = fixture(t);
  run(rc);
  advance(2);
  sweepAutoTrain();
  assert.equal(calls().length, 1);
  await main(["daemon", "status"]);
  assert.match(logs(), /stopped after failure/);
  assert.match(logs(), rc === 5 ? /auto-train-failed 5 first line/ : /auto-train-push-failed: do not retry/);
  await main(["daemon", "auto-train", "--resume", "demo"]);
  run(3);
});

test("landed tickets record shipped events and mail only the matching notify row", t => {
  const { home, repo, write, ready, run, logs } = fixture(t);
  ready("y");
  write(path.join(home, ".config/orchestrator/streams/feature.json"), { name: "feature", repo, status: "active" });
  writeStartQueue({ schema: 1, rows: [{ stream: "feature", repo, ticket: "x", enqueued_at: 1, state: "started", notify: "team" }] });
  const dir = path.join(home, ".local/share/opencode-peer-mail");
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "mailbox.db"));
  t.after(() => db.close());
  db.exec("CREATE TABLE peers(session_id TEXT PRIMARY KEY,harness,title,directory,branch,first_seen,last_seen);" +
    "CREATE TABLE messages(id,ts,from_session,from_title,from_branch,to_session,subject,body,status,expires_at)");
  db.exec("INSERT INTO peers(session_id,harness) VALUES ('team','claude')");
  run(0);
  const [ev] = readEvents("feature");
  assert.deepEqual([ev.kind, ev.ticket, ev.sha, ev.by], ["shipped", "x", sha, "auto-train"]);
  assert.deepEqual(unhandled("feature"), []);
  const messages = db.prepare("SELECT to_session, subject FROM messages").all();
  assert.deepEqual(messages.map(m => m.to_session), ["team"]);
  assert.match(messages[0].subject, /^notice: desk: auto-train shipped x/);
  assert.match(logs(), /without stream y/);
});
