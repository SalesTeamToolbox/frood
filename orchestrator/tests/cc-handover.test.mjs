import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  slugOf,
  cut8,
  formatBytes,
  formatRow,
  defaultTicked,
  applyToggle,
  runPicker,
  buildLaunch,
  mailBody,
  discover,
  runMove,
  loadStreams,
  lockPath,
  jsonlPath,
  resolveOnPath,
  defaultDeps,
  FRESH_BYTES,
} from "../bin/cc-handover.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "cc-handover.mjs");
const NOW = 1796035000000;

function mktree() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ch-"));
  return {
    h,
    sessions: path.join(h, "sessions"),
    proc: path.join(h, "proc"),
    projects: path.join(h, "projects"),
  };
}

// Write a fake session file + live /proc/<pid>/stat. Returns the session id.
function liveSession(t, pid, { entrypoint = "claude-desktop", cwd = "/home/user/frood", name = "work", status = "idle", updatedAt = NOW - 1000, procStart = "999", host = null } = {}) {
  fs.mkdirSync(t.sessions, { recursive: true });
  fs.mkdirSync(path.join(t.proc, String(pid)), { recursive: true });
  const sid = `sid-${pid}-aaaa-bbbb-cccc-dddddddddddd`;
  const body = {
    pid,
    sessionId: sid,
    cwd,
    procStart,
    entrypoint,
    hostSessionId: host ?? `local_${pid}`,
    name,
    status,
    updatedAt,
  };
  fs.writeFileSync(path.join(t.sessions, `${pid}.json`), JSON.stringify(body));
  // stat: pid (comm) state ... field 22 (tokens[19] after ")") = procStart.
  const after = ["R", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18", procStart];
  fs.writeFileSync(path.join(t.proc, String(pid), "stat"), `${pid} (claude) ${after.join(" ")}`);
  return sid;
}

function writeTranscript(t, cwd, sid, bytes, mtimeMs = NOW - 500) {
  const slug = slugOf(cwd);
  const dir = path.join(t.projects, slug);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sid}.jsonl`);
  fs.writeFileSync(file, "x".repeat(bytes));
  const s = mtimeMs / 1000;
  fs.utimesSync(file, s, s);
  return file;
}

function envFor(t, extra = {}) {
  return {
    ...process.env,
    CC_HANDOVER_SESSIONS: t.sessions,
    CC_HANDOVER_PROC: t.proc,
    CC_HANDOVER_PROJECTS: t.projects,
    CLAUDE_CODE_SESSION_ID: "",
    ...extra,
  };
}

const noGit = () => ({ repo: "/home/user/frood", worktree: false });
const streamsOf = (names) => names; // already stream rows

function streamRow(name, held, extra = {}) {
  return { name, state: "pending", held_session: held, claim: null, held_by: "cc", ...extra };
}

// --- discovery ---

test("discovery keeps the live desktop row, joins stream and transcript", () => {
  const t = mktree();
  const sid = liveSession(t, 101, { cwd: "/home/user/frood", updatedAt: NOW - 60_000 });
  writeTranscript(t, "/home/user/frood", sid, 100, NOW - 30_000);
  const rows = discover({ env: envFor(t), streams: streamsOf([streamRow("s1", sid)]), runGit: noGit, now: NOW });
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.equal(r.pid, 101);
  assert.equal(r.session_id, sid);
  assert.equal(r.stream, "s1");
  assert.equal(r.held_by, null);
  assert.equal(r.transcript_bytes, 100);
  assert.equal(r.last_activity, NOW - 30_000); // transcript newer than updatedAt
  assert.equal(r.repo, "/home/user/frood");
  assert.equal(r.worktree, false);
});

test("discovery drops dead pids, procStart mismatch, cli entrypoint and own id", () => {
  const t = mktree();
  const own = liveSession(t, 201);
  liveSession(t, 202, { entrypoint: "cli" }); // wrong entrypoint
  const stale = liveSession(t, 203, { procStart: "111" });
  // Rewrite 203's stat with a different start time (pid reused).
  fs.writeFileSync(path.join(t.proc, "203", "stat"), "203 (claude) R 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 222");
  liveSession(t, 204); // no stat dir at all -> dead pid
  fs.rmSync(path.join(t.proc, "204"), { recursive: true, force: true });
  fs.writeFileSync(path.join(t.sessions, "junk.json"), "{not json");
  const rows = discover({
    env: envFor(t, { CLAUDE_CODE_SESSION_ID: own }),
    streams: [],
    runGit: noGit,
    now: NOW,
  });
  assert.deepEqual(rows.map((r) => r.pid), []);
  assert.ok(stale);
});

test("discovery slug rule matches real project dir names", () => {
  assert.equal(slugOf("/home/user/projects/frood"), "-home-user-projects-frood");
  assert.equal(slugOf("/home/user/a b+c"), "-home-user-a-b-c");
  const t = mktree();
  const cwd = "/home/user/my proj+x";
  const sid = liveSession(t, 301, { cwd });
  writeTranscript(t, cwd, sid, 10);
  const rows = discover({ env: envFor(t), streams: [], runGit: noGit, now: NOW });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].transcript_bytes, 10);
});

test("discovery stream join: held_session mismatch means no stream", () => {
  const t = mktree();
  liveSession(t, 401);
  const rows = discover({
    env: envFor(t),
    streams: streamsOf([streamRow("s1", "someone-else")]),
    runGit: noGit,
    now: NOW,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stream, null);
});

test("discovery stream join: a claim-only link means no stream", () => {
  const t = mktree();
  const sid = liveSession(t, 405);
  const rows = discover({
    env: envFor(t),
    streams: streamsOf([streamRow("s1", "someone-else", { claim: { session: sid, at: new Date().toISOString() } })]),
    runGit: noGit,
    now: NOW,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stream, null);
  assert.equal(rows[0].held_by, null);
});

test("discovery skips done and parked streams", () => {
  const t = mktree();
  const sid = liveSession(t, 402);
  const rows = discover({
    env: envFor(t),
    streams: streamsOf([
      streamRow("s1", sid, { state: "done" }),
      streamRow("s2", sid, { state: "parked" }),
      streamRow("s3", sid),
    ]),
    runGit: noGit,
    now: NOW,
  });
  assert.equal(rows[0].stream, "s3");
});

test("discovery: runGit result is used for repo and worktree", () => {
  const t = mktree();
  liveSession(t, 404, { cwd: "/home/user/wt" });
  const rows = discover({
    env: envFor(t),
    streams: [],
    runGit: () => ({ repo: "/home/user/wt", worktree: true }),
  });
  assert.equal(rows[0].repo, "/home/user/wt");
  assert.equal(rows[0].worktree, true);
});

// --- ticks and toggles ---

function tickRow(over = {}) {
  return {
    pid: 1,
    session_id: "sid-1",
    host_session_id: null,
    name: "n",
    status: "idle",
    cwd: "/home/user/frood",
    repo: "/home/user/frood",
    worktree: false,
    stream: null,
    held_by: null,
    last_activity: NOW - 1000,
    transcript_bytes: 10,
    transcript_path: "/t",
    ...over,
  };
}

test("default ticks: stream or recent activity; held rows stay unticked", () => {
  assert.equal(defaultTicked(tickRow({ stream: "s", last_activity: NOW - 10 * 3600_000 }), NOW), true);
  assert.equal(defaultTicked(tickRow({ last_activity: NOW - 1000 }), NOW), true);
  assert.equal(defaultTicked(tickRow({ last_activity: NOW - 3 * 3600_000 }), NOW), false);
  assert.equal(defaultTicked(tickRow({ stream: "s", held_by: "other", last_activity: NOW }), NOW), false);
  assert.equal(defaultTicked(tickRow({ stream: "s", held_by: "other", last_activity: NOW }), NOW, true), true);
});

test("applyToggle parses ranges, a, n; bad input and EOF rules", () => {
  const rows = [tickRow(), tickRow(), tickRow(), tickRow(), tickRow()];
  let t = [false, false, false, false, false];
  t = applyToggle("1 3-5", t, rows).ticked;
  assert.deepEqual(t, [true, false, true, true, true]);
  t = applyToggle("3-5", t, rows).ticked; // toggle off
  assert.deepEqual(t, [true, false, false, false, false]);
  t = applyToggle("a", t, rows).ticked;
  assert.deepEqual(t, [true, true, true, true, true]);
  t = applyToggle("n", t, rows).ticked;
  assert.deepEqual(t, [false, false, false, false, false]);
  assert.equal(applyToggle("", t, rows).done, true);
  assert.equal(applyToggle("q", t, rows).quit, true);
  assert.throws(() => applyToggle("bogus", t, rows), /bad selection/);
  assert.throws(() => applyToggle("9", t, rows), /rows run 1-5/);
  assert.throws(() => applyToggle("0", t, rows), /rows run 1-5/);
});

test("runPicker: yes takes defaults; q and EOF quit with null", async () => {
  const rows = [tickRow({ stream: "s" }), tickRow({ last_activity: NOW - 9 * 3600_000 })];
  const lines = [];
  const sel = await runPicker(rows, { yes: true, now: NOW, print: (l) => lines.push(l) });
  assert.equal(sel.length, 1);
  assert.equal(sel[0].stream, "s");
  assert.equal(await runPicker(rows, { now: NOW, answers: ["q"], print: () => {} }), null);
  assert.equal(await runPicker(rows, { now: NOW, answers: [], print: () => {} }), null);
});

test("runPicker: bad input reprints the list with one error line", async () => {
  const rows = [tickRow()];
  const printed = [];
  const sel = await runPicker(rows, { now: NOW, answers: ["bogus", ""], print: (l) => printed.push(l) });
  assert.equal(sel.length, 1); // "" after the error accepts defaults (ticked: recent)
  assert.ok(printed.some((l) => l.includes("error: bad selection")));
  assert.ok(printed.length >= 3); // list, list+error, (then done)
});

// --- argv per case ---

test("buildLaunch argv per case: stream, fork, fresh over 2 MB", () => {
  const root = "/frood";
  const streamRow = tickRow({ stream: "cc-handover", repo: "/home/user/frood", cwd: "/home/user/frood", name: "x" });
  const s = buildLaunch(streamRow, "new-id", { mode: "go", root });
  assert.equal(s.kind, "stream");
  assert.deepEqual(s.argv.slice(0, 8), ["xdg-terminal-exec", "--title=[cc-handover] frood", "--dir=/home/user/frood", "--", "python3", path.join(root, "frood-cc-launcher.py"), "go", "--here"]);
  assert.ok(s.argv.includes("/frood-next cc-handover"));
  assert.ok(s.argv.includes("new-id"));
  assert.ok(!s.argv.join(" ").includes("--resume"));

  const forkRow = tickRow({ transcript_bytes: 100 });
  const f = buildLaunch(forkRow, "new-id", { mode: "nvidia", root });
  assert.equal(f.kind, "fork");
  assert.ok(f.argv.includes("--resume"));
  assert.ok(f.argv.includes("--fork-session"));
  assert.ok(f.argv.includes("sid-1"));
  assert.ok(f.argv.includes("--title=frood: n"));
  assert.ok(f.argv.includes("--dir=/home/user/frood"));

  const bigRow = tickRow({ transcript_bytes: FRESH_BYTES + 1, transcript_path: "/tp/sid.jsonl" });
  const b = buildLaunch(bigRow, "new-id", { mode: "go", root });
  assert.equal(b.kind, "fresh");
  const prompt = b.argv[b.argv.length - 1];
  assert.ok(prompt.includes("sid-1"));
  assert.ok(prompt.includes("/tp/sid.jsonl"));
  assert.ok(!b.argv.includes("--resume"));
  assert.ok(b.argv.includes("--title=frood: n"));
  assert.ok(b.argv.includes("--dir=/home/user/frood"));
});

test("formatRow shows titles, --dir target and fresh marker", () => {
  const line = formatRow(3, tickRow({ stream: "s", name: "hello" }), true, { now: NOW, home: "/home/user" });
  assert.ok(line.startsWith("[x] 3"));
  assert.ok(line.includes("[s]"));
  assert.ok(!line.includes("/home/user/frood"));
  const big = formatRow(1, tickRow({ transcript_bytes: FRESH_BYTES + 5 }), false, { now: NOW, home: "/home/user" });
  assert.ok(big.includes("fresh (big transcript)"));
  assert.ok(formatBytes(1500).includes("KB"));
});

// --- move ---

function fakeDeps(over = {}) {
  return {
    spawned: [],
    claims: [],
    mails: [],
    preflights: [],
    uuids: ["new-1", "new-2", "new-3"],
    preflightCode: 0,
    claimCode: 0,
    claimErr: "",
    spawnError: null,
    mailOk: true,
    ...over,
  };
}

function depsFrom(f) {
  return {
    spawnTerminal: (argv) => {
      if (f.spawnError) throw f.spawnError;
      if (f.spawnReject) return Promise.reject(f.spawnReject);
      f.spawned.push(argv);
    },
    // Hermetic terminal resolution unless the test overrides it.
    resolveTerminal: () => (f.noTerminal ? null : "/usr/bin/xdg-terminal-exec"),
    runHandoff: (args) => {
      f.claims.push(args);
      return { code: f.claimCode, stdout: "", stderr: f.claimErr };
    },
    sendMail: (to, subject, body) => {
      f.mails.push({ to, subject, body });
      return f.mailOk;
    },
    preflight: (mode) => {
      f.preflights.push(mode);
      return { code: f.preflightCode, lastLine: f.preflightCode === 0 ? "" : "gateway down" };
    },
    now: () => NOW,
    uuid: () => f.uuids.shift() || "new-x",
  };
}

function withOrch(home, fn) {
  const before = process.env.ORCH_HOME;
  process.env.ORCH_HOME = home;
  const restore = () => {
    if (before === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = before;
  };
  let r;
  try {
    r = fn();
  } catch (e) {
    restore();
    throw e;
  }
  if (r && typeof r.then === "function") return r.finally(restore);
  restore();
  return r;
}

test("move: stream row claims, spawns, mails, appends jsonl", async () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ch-move-"));
  const f = fakeDeps();
  const printed = [];
  const row = tickRow({ stream: "s1", session_id: "old-11111111" });
  const { code, rec, lockGone } = await withOrch(h, async () => {
    const c = await runMove([row], { mode: "go", deps: depsFrom(f), print: (l) => printed.push(l), now: () => NOW });
    const r = JSON.parse(fs.readFileSync(jsonlPath(), "utf8").trim().split("\n")[0]);
    return { code: c, rec: r, lockGone: !fs.existsSync(lockPath()) };
  });
  assert.equal(code, 0);
  assert.deepEqual(f.preflights, ["go"]);
  assert.equal(f.claims.length, 1);
  assert.deepEqual(f.claims[0], ["claim", "--stream", "s1", "--by", "cc", "--session", "new-1", "--takeover"]);
  assert.equal(f.spawned.length, 1);
  assert.ok(f.spawned[0].includes("xdg-terminal-exec"));
  assert.equal(f.mails.length, 1);
  assert.equal(f.mails[0].to, "old-11111111");
  assert.ok(f.mails[0].body.includes("new-1"));
  assert.ok(f.mails[0].body.includes("stand down: stop work, do not claim or commit; the terminal session owns this now."));
  assert.equal(rec.old, "old-11111111");
  assert.equal(rec.new, "new-1");
  assert.equal(rec.how, "stream");
  assert.equal(rec.mailed, true);
  assert.equal(rec.ok, true);
  assert.ok(lockGone); // lock released
});

test("move: preflight failure claims, spawns and mails nothing (exit 3)", async () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ch-pre-"));
  const f = fakeDeps({ preflightCode: 1 });
  const printed = [];
  const code = await withOrch(h, () =>
    runMove([tickRow({ stream: "s1" })], { deps: depsFrom(f), print: (l) => printed.push(l), now: () => NOW }),
  );
  assert.equal(code, 3);
  assert.deepEqual(printed, ["gateway down"]);
  assert.deepEqual(f.claims, []);
  assert.deepEqual(f.spawned, []);
  assert.deepEqual(f.mails, []);
});

test("move: claim exit 4 skips the row (no spawn, no mail)", async () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ch-cl-"));
  const f = fakeDeps({ claimCode: 4, claimErr: "handoff: stream s1 claimed by a live session" });
  const printed = [];
  const code = await withOrch(h, () =>
    runMove([tickRow({ stream: "s1" })], { deps: depsFrom(f), print: (l) => printed.push(l), now: () => NOW }),
  );
  assert.equal(code, 0);
  assert.equal(f.spawned.length, 0);
  assert.equal(f.mails.length, 0);
  assert.ok(printed.some((l) => l.includes("claimed by a live session")));
});

test("move: spawn error on a stream row rolls back to the old id, no mail", async () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ch-sp-"));
  const f = fakeDeps({ spawnError: new Error("no display") });
  const printed = [];
  const row = tickRow({ stream: "s1", session_id: "old-1" });
  await withOrch(h, () => runMove([row], { deps: depsFrom(f), print: (l) => printed.push(l), now: () => NOW }));
  assert.equal(f.spawned.length, 0);
  assert.equal(f.claims.length, 2); // claim new, rollback to old
  assert.deepEqual(f.claims[1], ["claim", "--stream", "s1", "--by", "cc", "--session", "old-1", "--takeover"]);
  assert.deepEqual(f.mails, []);
  assert.ok(printed.some((l) => l.includes("to run by hand") && l.includes("--here")));
});

test("move: async spawn rejection rolls back to the old id, no mail", async () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ch-rej-"));
  const f = fakeDeps({ spawnReject: new Error("spawn xdg-terminal-exec ENOENT") });
  const printed = [];
  const row = tickRow({ stream: "s1", session_id: "old-2" });
  const rec = await withOrch(h, async () => {
    await runMove([row], { deps: depsFrom(f), print: (l) => printed.push(l), now: () => NOW });
    return JSON.parse(fs.readFileSync(jsonlPath(), "utf8").trim());
  });
  assert.equal(f.spawned.length, 0);
  assert.equal(f.claims.length, 2); // claim new, rollback to old
  assert.deepEqual(f.claims[1], ["claim", "--stream", "s1", "--by", "cc", "--session", "old-2", "--takeover"]);
  assert.deepEqual(f.mails, []);
  assert.ok(printed.some((l) => l.includes("spawn failed, rolled back claim")));
  assert.ok(printed.some((l) => l.includes("to run by hand") && l.includes("--here")));
  assert.equal(rec.ok, false);
  assert.equal(rec.mailed, false);
});

test("move: missing terminal launcher claims nothing, prints --here commands", async () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ch-noterm-"));
  const f = fakeDeps({ noTerminal: true });
  const printed = [];
  const rec = await withOrch(h, async () => {
    const code = await runMove([tickRow({ stream: "s1" })], { deps: depsFrom(f), print: (l) => printed.push(l), now: () => NOW });
    assert.equal(code, 0);
    return JSON.parse(fs.readFileSync(jsonlPath(), "utf8").trim());
  });
  assert.deepEqual(f.claims, []);
  assert.deepEqual(f.spawned, []);
  assert.deepEqual(f.mails, []);
  assert.ok(printed.some((l) => l.includes("xdg-terminal-exec is not on PATH")));
  assert.ok(printed.some((l) => l.includes("skipped: no terminal launcher on PATH")));
  assert.ok(printed.some((l) => l.includes("to run by hand") && l.includes("python3")));
  assert.equal(rec.ok, false);
});

test("move: held row without force is skipped, with force it moves", async () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ch-held-"));
  const row = () => tickRow({ stream: "s1", held_by: "other-session-1" });
  const f1 = fakeDeps();
  const p1 = [];
  const code = await withOrch(h, async () =>
    runMove([row()], { deps: depsFrom(f1), print: (l) => p1.push(l), now: () => NOW }),
  );
  assert.equal(code, 0);
  assert.deepEqual(f1.claims, []);
  assert.deepEqual(f1.spawned, []);
  assert.deepEqual(f1.mails, []);
  assert.ok(p1.some((l) => l.includes("held by other-se") && l.includes("--force")));
  const f2 = fakeDeps();
  const p2 = [];
  await withOrch(h, async () => {
    const c = await runMove([row()], { force: true, deps: depsFrom(f2), print: (l) => p2.push(l), now: () => NOW });
    assert.equal(c, 0);
  });
  assert.equal(f2.claims.length, 1);
  assert.equal(f2.spawned.length, 1);
  assert.equal(f2.mails.length, 1);
});

test("real spawnTerminal rejects on a nonexistent binary; resolveOnPath finds only PATH", async () => {
  await assert.rejects(defaultDeps.spawnTerminal(["definitely-not-a-real-binary-xyz", "--x"]), /ENOENT/);
  assert.equal(resolveOnPath("definitely-not-a-real-binary-xyz"), null);
  assert.equal(resolveOnPath(process.execPath), process.execPath);
});

test("move: mail false shows mail not sent but keeps the lease", async () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ch-mail-"));
  const f = fakeDeps({ mailOk: false });
  const printed = [];
  const rec = await withOrch(h, async () => {
    await runMove([tickRow({ stream: "s1" })], { deps: depsFrom(f), print: (l) => printed.push(l), now: () => NOW });
    return JSON.parse(fs.readFileSync(jsonlPath(), "utf8").trim());
  });
  assert.equal(f.mails.length, 1);
  assert.ok(printed.some((l) => l.includes("mail not sent")));
  assert.equal(rec.mailed, false);
  assert.equal(rec.ok, true);
});

test("move dry-run writes, spawns, claims and mails nothing", async () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ch-dry-"));
  const f = fakeDeps();
  const printed = [];
  const code = await withOrch(h, () =>
    runMove([tickRow({ stream: "s1" })], { mode: "nvidia", dryRun: true, deps: depsFrom(f), print: (l) => printed.push(l), now: () => NOW }),
  );
  assert.equal(code, 0);
  assert.deepEqual(f.preflights, []);
  assert.deepEqual(f.claims, []);
  assert.deepEqual(f.spawned, []);
  assert.deepEqual(f.mails, []);
  assert.ok(!fs.existsSync(path.join(h, ".config", "orchestrator", "cc-handover.lock")));
  assert.ok(!fs.existsSync(path.join(h, ".config", "orchestrator", "cc-handover.jsonl")));
  assert.ok(printed.some((l) => l.includes("--check")));
  assert.ok(printed.some((l) => l.includes("would spawn")));
  assert.ok(printed.some((l) => l.includes("would claim")));
  assert.ok(printed.some((l) => l.includes("would mail")));
});

test("move: lock held by a live pid exits 5 with one line", async () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ch-lock-"));
  await withOrch(h, async () => {
    fs.mkdirSync(path.dirname(lockPath()), { recursive: true });
    fs.writeFileSync(lockPath(), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    const printed = [];
    const code = await runMove([tickRow()], { deps: depsFrom(fakeDeps()), print: (l) => printed.push(l), now: () => NOW });
    assert.equal(code, 5);
    assert.equal(printed.length, 1);
  });
});

test("move: stale lock (dead pid) is replaced", async () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ch-stale-"));
  const f = fakeDeps();
  await withOrch(h, async () => {
    fs.mkdirSync(path.dirname(lockPath()), { recursive: true });
    fs.writeFileSync(lockPath(), JSON.stringify({ pid: 987654321, at: new Date().toISOString() }));
    const code = await runMove([tickRow()], { deps: depsFrom(f), print: () => {}, now: () => NOW });
    assert.equal(code, 0);
    assert.equal(f.spawned.length, 1);
  });
});

test("the gateway token never appears in argv, stdout or the jsonl", async () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ch-tok-"));
  const token = "FAKE_GATEWAY_TOKEN_9z8y7x";
  process.env.FROOD_GATEWAY_TOKEN = token;
  try {
    const f = fakeDeps();
    const printed = [];
    const row = tickRow({ stream: "s1" });
    const res = await withOrch(h, async () => {
      await runMove([row], { deps: depsFrom(f), print: (l) => printed.push(l), now: () => NOW });
      return { spawned: f.spawned, mails: f.mails, jsonl: fs.readFileSync(jsonlPath(), "utf8") };
    });
    const { spawned, mails, jsonl } = res;
    for (const argv of spawned) for (const part of argv) assert.ok(!part.includes(token), part);
    for (const line of printed) assert.ok(!line.includes(token), line);
    assert.ok(!jsonl.includes(token));
    for (const m of mails) assert.ok(!m.body.includes(token), m.body);
  } finally {
    delete process.env.FROOD_GATEWAY_TOKEN;
  }
});

test("loadStreams returns [] when handoff fails", () => {
  assert.deepEqual(loadStreams(() => ({ code: 1, stdout: "", stderr: "boom" })), []);
  assert.deepEqual(loadStreams(() => ({ code: 0, stdout: "not json", stderr: "" })), []);
});

// --- CLI ---

test("CLI list --json prints rows; pick --dry-run --yes prints the plan", () => {
  const t = mktree();
  const sid = liveSession(t, 501, { cwd: "/home/user/frood" });
  writeTranscript(t, "/home/user/frood", sid, 10);
  // A stream held by this session: always default-ticked (no wall-clock reliance).
  const sdir = path.join(t.h, ".config", "orchestrator", "streams");
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(
    path.join(sdir, "s1.json"),
    JSON.stringify({ name: "s1", repo: "", plan: "", status: "active", next: "n", written_at: new Date().toISOString(), held_by: "cc", held_session: sid }),
  );
  const e = { ...envFor(t), ORCH_HOME: t.h, CC_HANDOVER_PROJECTS: t.projects };
  const list = spawnSync(process.execPath, [BIN, "list", "--json"], { env: e, encoding: "utf8", timeout: 15000 });
  assert.equal(list.status, 0);
  const rows = JSON.parse(list.stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].session_id, sid);
  const dry = spawnSync(process.execPath, [BIN, "pick", "--dry-run", "--yes"], { env: e, encoding: "utf8", timeout: 15000 });
  assert.equal(dry.status, 0);
  assert.ok(dry.stdout.includes("would spawn"));
});
