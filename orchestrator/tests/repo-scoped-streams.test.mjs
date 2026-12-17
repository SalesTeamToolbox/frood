// Repo-scoped streams (owner rule, 2026-12-03): an orchestrator picks up only streams/tickets of the repo it
// runs in. Every case uses a temp ORCH_HOME and temp git repos; nothing touches the real home.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "os";
import path from "path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { notifyHeldSession } from "../bin/desk.mjs";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const HANDOFF = path.join(REPO, "bin", "handoff.mjs");

const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});

function mkrepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const r = spawnSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
  assert.equal(r.status, 0, `git init ${dir}: ${r.stderr}`);
  spawnSync("git", ["-C", dir, "config", "user.email", "t@t"], { stdio: "ignore" });
  spawnSync("git", ["-C", dir, "config", "user.name", "t"], { stdio: "ignore" });
  return fs.realpathSync(dir);
}

// Fresh ORCH_HOME that is itself a git repo, so repo scope (cwd's git toplevel) sees it.
function home() {
  const h = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orch-rss-")));
  CLEAN.push(h);
  const r = spawnSync("git", ["init", "-q"], { cwd: h, stdio: "ignore" });
  assert.equal(r.status, 0, `git init ${h}: ${r.stderr}`);
  return h;
}

function run(h, cwd, ...args) {
  return spawnSync(process.execPath, [HANDOFF, ...args], {
    cwd,
    env: { ...process.env, ORCH_HOME: h, USERPROFILE: h, HOME: h },
    encoding: "utf8",
    timeout: 10000,
  });
}

function writeStream(h, cwd, name, plan, repo) {
  const r = run(h, cwd, "write", "--stream", name, "--plan", plan, "--next", `next of ${name}`, "--repo", repo);
  assert.equal(r.status, 0, `write ${name}: ${r.stderr}`);
}

const planOf = (r) => path.join(r, "plan.md");

// ---------------------------------------------------------------- 1. show lists only in-scope streams, hidden count line

test("show in repo A lists A's streams, hides B's with the count line; --all-repos lists both", () => {
  const h = home();
  const a = mkrepo(path.join(h, "a"));
  const b = mkrepo(path.join(h, "b"));
  fs.writeFileSync(planOf(a), "# plan\n## Handoff\nnext: M1\n");
  fs.writeFileSync(planOf(b), "# plan\n## Handoff\nnext: M1\n");
  writeStream(h, a, "a1", planOf(a), a);
  writeStream(h, a, "a2", planOf(a), a);
  writeStream(h, b, "b1", planOf(b), b);

  const fromA = run(h, a, "show");
  assert.equal(fromA.status, 1, fromA.stderr); // table: two pending in scope
  assert.match(fromA.stdout, /a1\s+pending/);
  assert.match(fromA.stdout, /a2\s+pending/);
  assert.doesNotMatch(fromA.stdout, /b1/, "B's stream is not listed from A");
  assert.match(fromA.stdout, /1 stream\(s\) in other repos hidden \(--all-repos to list\)/);

  const all = run(h, a, "show", "--all-repos");
  assert.equal(all.status, 1, all.stderr);
  assert.match(all.stdout, /a1\s+pending/);
  assert.match(all.stdout, /b1\s+pending/);
  assert.doesNotMatch(all.stdout, /hidden/);
});

// ---------------------------------------------------------------- 2. empty-repo stream: plan-path rule

test("empty-repo stream: shown when its plan is inside the cwd repo, hidden otherwise", () => {
  const h = home();
  const a = mkrepo(path.join(h, "a"));
  const b = mkrepo(path.join(h, "b"));
  fs.writeFileSync(planOf(a), "# plan\n");
  fs.writeFileSync(planOf(b), "# plan\n");
  writeStream(h, a, "e-in", planOf(a), ""); // empty repo, plan inside A
  writeStream(h, b, "e-out", planOf(b), ""); // empty repo, plan inside B
  // empty repo, empty plan: write directly (the write verb requires --plan)
  fs.writeFileSync(
    path.join(h, ".config", "orchestrator", "streams", "e-noplan.json"),
    JSON.stringify({ name: "e-noplan", repo: "", plan: "", status: "active", next: "n", done: "", waiting: "", written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null }),
  );

  const fromA = run(h, a, "show");
  // one pending in-scope stream prints as JSON; otherwise it's the table
  const parsed = /^\s*\{/.test(fromA.stdout) ? JSON.parse(fromA.stdout) : null;
  if (parsed) {
    assert.equal(parsed.name, "e-in", "empty repo, plan inside A: in scope");
    assert.equal(parsed.state, "pending");
  } else {
    assert.match(fromA.stdout, /e-in\s+pending/, "empty repo, plan inside A: in scope");
  }
  assert.doesNotMatch(fromA.stdout, /e-out/, "empty repo, plan in B: out of scope from A");
  assert.doesNotMatch(fromA.stdout, /e-noplan/, "empty repo, empty plan: out of scope (fail closed)");

  const fromB = run(h, b, "show");
  const parsedB = /^\s*\{/.test(fromB.stdout) ? JSON.parse(fromB.stdout) : null;
  if (parsedB) assert.equal(parsedB.name, "e-out", "empty repo, plan inside B: in scope from B");
  else assert.match(fromB.stdout, /e-out\s+pending/);
  assert.doesNotMatch(fromB.stdout, /e-in/);
});

// ---------------------------------------------------------------- 3. show --stream of a foreign stream: exit 7

test("show --stream of a foreign stream from repo A: exit 7 with the documented stderr", () => {
  const h = home();
  const a = mkrepo(path.join(h, "a"));
  const b = mkrepo(path.join(h, "b"));
  fs.writeFileSync(planOf(a), "# plan\n");
  fs.writeFileSync(planOf(b), "# plan\n");
  writeStream(h, b, "b1", planOf(b), b);

  const r = run(h, a, "show", "--stream", "b1");
  assert.equal(r.status, 7, r.stderr);
  assert.equal(
    r.stderr.trim(),
    `handoff: stream b1 belongs to ${b} — this orchestrator runs in ${a}; cross-repo work goes to /frood-ticket ${b}`,
  );
  assert.equal(r.stdout, "");
});

// ---------------------------------------------------------------- 4. claim of a foreign stream: exit 7, nothing written

test("claim of a foreign stream from repo A: exit 7, pointer byte-identical, no event; --takeover still 7", () => {
  const h = home();
  const a = mkrepo(path.join(h, "a"));
  const b = mkrepo(path.join(h, "b"));
  fs.writeFileSync(planOf(a), "# plan\n");
  fs.writeFileSync(planOf(b), "# plan\n");
  writeStream(h, b, "b1", planOf(b), b);

  const streamsDir = path.join(h, ".config", "orchestrator", "streams");
  const readMaybe = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
  const before = readMaybe(path.join(streamsDir, "b1.json"));
  const eventsBefore = readMaybe(path.join(streamsDir, "b1.events.jsonl"));

  const claimed = run(h, a, "claim", "--stream", "b1", "--by", "cc", "--session", "sess-a");
  assert.equal(claimed.status, 7, claimed.stderr);
  assert.equal(
    claimed.stderr.trim(),
    `handoff: stream b1 belongs to ${b} — this orchestrator runs in ${a}; cross-repo work goes to /frood-ticket ${b}`,
  );
  assert.deepEqual(readMaybe(path.join(streamsDir, "b1.json")), before, "pointer untouched");
  assert.equal(readMaybe(path.join(streamsDir, "b1.events.jsonl")), eventsBefore, "no event appended");

  const taken = run(h, a, "claim", "--stream", "b1", "--by", "cc", "--takeover");
  assert.equal(taken.status, 7, taken.stderr);
  assert.deepEqual(readMaybe(path.join(streamsDir, "b1.json")), before, "takeover also refused");
});

// ---------------------------------------------------------------- 5. consume of a foreign stream: exit 7; no-name consume ignores it

test("consume of a foreign stream from repo A: exit 7; no-name consume ignores B's streams", () => {
  const h = home();
  const a = mkrepo(path.join(h, "a"));
  const b = mkrepo(path.join(h, "b"));
  fs.writeFileSync(planOf(a), "# plan\n");
  fs.writeFileSync(planOf(b), "# plan\n");
  writeStream(h, a, "a1", planOf(a), a);
  writeStream(h, b, "b1", planOf(b), b);

  const consumed = run(h, a, "consume", "--stream", "b1");
  assert.equal(consumed.status, 7, consumed.stderr);
  assert.equal(
    consumed.stderr.trim(),
    `handoff: stream b1 belongs to ${b} — this orchestrator runs in ${a}; cross-repo work goes to /frood-ticket ${b}`,
  );
  assert.ok(JSON.parse(run(h, b, "consume", "--stream", "b1").stdout).consumed_at, "consuming b1 from its own repo works");
  // an unnamed consume from A picks only among in-scope streams: a1 (A), never b1 (B)
  const picked = run(h, a, "consume");
  assert.equal(picked.status, 0, picked.stderr);
  assert.equal(JSON.parse(picked.stdout).name, "a1", "the unnamed consume ignored B's stream");
});

// ---------------------------------------------------------------- 6. cwd outside any git repo: nothing in scope

test("cwd outside any git repo: nothing in scope, claim refuses", () => {
  const h = home();
  const a = mkrepo(path.join(h, "a"));
  fs.writeFileSync(planOf(a), "# plan\n");
  writeStream(h, a, "a1", planOf(a), a);

  const nogit = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orch-rss-nogit-")));
  CLEAN.push(nogit);

  const shown = run(h, nogit, "show");
  assert.equal(shown.status, 1);
  assert.match(shown.stdout, /\(no streams\)/);
  assert.match(shown.stdout, /1 stream\(s\) in other repos hidden/);

  const claimed = run(h, nogit, "claim", "--stream", "a1", "--by", "cc");
  assert.equal(claimed.status, 7);
  assert.match(claimed.stderr, /this orchestrator runs in <no git repo>/);
  assert.match(claimed.stderr, /cross-repo work goes to \/frood-ticket /);
});

// ---------------------------------------------------------------- 6b. worktree-proof: cwd inside a linked worktree names the main checkout

test("cwd inside a linked worktree: show lists the main repo's streams, claim records held_repo = main root, foreign still refused", () => {
  const h = home();
  const a = mkrepo(path.join(h, "a"));
  const b = mkrepo(path.join(h, "b"));
  fs.writeFileSync(planOf(a), "# plan\n");
  fs.writeFileSync(planOf(b), "# plan\n");
  writeStream(h, a, "a1", planOf(a), a);
  writeStream(h, b, "b1", planOf(b), b);
  // repo A needs a commit so a linked worktree can be added (detached from HEAD).
  spawnSync("git", ["-C", a, "add", "plan.md"], { stdio: "ignore" });
  spawnSync("git", ["-C", a, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { stdio: "ignore" });

  // A linked worktree of repo A.
  const wtPath = path.join(h, "wt-of-a");
  const wtAdd = spawnSync("git", ["-C", a, "worktree", "add", "--detach", wtPath], { encoding: "utf8", timeout: 20000 });
  assert.equal(wtAdd.status, 0, `git worktree add: ${wtAdd.stderr}`);
  const wt = fs.realpathSync(wtPath);
  CLEAN.push(wt);

  // From the worktree cwd, repo scope resolves to repo A's main root: exactly one in-scope pending stream
  // (a1), so show prints it as JSON (exit 0); b1 is hidden and never reaches the hidden-count line.
  const shown = run(h, wt, "show");
  assert.equal(shown.status, 0, shown.stderr);
  const shownObj = JSON.parse(shown.stdout);
  assert.equal(shownObj.name, "a1", "worktree cwd resolves to A's main root; a1 is in scope");
  assert.doesNotMatch(shown.stdout, /b1/, "B's stream is not listed from A's worktree");
  assert.doesNotMatch(shown.stdout, /hidden/, "no hidden-count line with a single in-scope stream");

  const claimed = run(h, wt, "claim", "--stream", "a1", "--by", "cc", "--session", "sess-a");
  assert.equal(claimed.status, 0, claimed.stderr);
  assert.equal(JSON.parse(claimed.stdout).held_repo, a, "held_repo records the main root (realpath), not the worktree path");
  assert.notEqual(JSON.parse(claimed.stdout).held_repo, wt, "held_repo is not the worktree path");

  const foreign = run(h, wt, "show", "--stream", "b1");
  assert.equal(foreign.status, 7, foreign.stderr);
  assert.match(foreign.stderr, /belongs to/);
});

// ---------------------------------------------------------------- 7. repo_scoped_streams=false: everything behaves as before

test("repo_scoped_streams=false: show lists all, claim/consume of foreign streams succeed", () => {
  const h = home();
  fs.mkdirSync(path.join(h, ".config", "orchestrator"), { recursive: true });
  fs.writeFileSync(
    path.join(h, ".config", "orchestrator", "settings.json"),
    JSON.stringify({ repo_scoped_streams: false }),
  );
  const a = mkrepo(path.join(h, "a"));
  const b = mkrepo(path.join(h, "b"));
  fs.writeFileSync(planOf(a), "# plan\n");
  fs.writeFileSync(planOf(b), "# plan\n");
  writeStream(h, a, "a1", planOf(a), a);
  writeStream(h, b, "b1", planOf(b), b);

  const fromA = run(h, a, "show");
  assert.match(fromA.stdout, /a1\s+pending/);
  assert.match(fromA.stdout, /b1\s+pending/, "with scoping off, B's stream is listed from A");
  assert.doesNotMatch(fromA.stdout, /hidden/);

  const claimed = run(h, a, "claim", "--stream", "b1", "--by", "cc", "--session", "sess-a");
  assert.equal(claimed.status, 0, claimed.stderr);
  assert.equal(JSON.parse(claimed.stdout).held_by, "cc");

  const consumed = run(h, a, "consume", "--stream", "b1");
  assert.equal(consumed.status, 0, consumed.stderr);
  assert.ok(JSON.parse(consumed.stdout).consumed_at);
});

// ---------------------------------------------------------------- 8. in-repo claim records held_repo; write/note keep it

test("in-repo claim records held_repo; write and note preserve it", () => {
  const h = home();
  const a = mkrepo(path.join(h, "a"));
  fs.writeFileSync(planOf(a), "# plan\n");
  writeStream(h, a, "a1", planOf(a), a);

  const claimed = run(h, a, "claim", "--stream", "a1", "--by", "cc", "--session", "sess-a");
  assert.equal(claimed.status, 0, claimed.stderr);
  assert.equal(JSON.parse(claimed.stdout).held_repo, a, "claim records the current repo as held_repo");

  const noted = run(h, a, "note", "--stream", "a1", "--next", "desk update");
  assert.equal(noted.status, 0, noted.stderr);
  assert.equal(JSON.parse(noted.stdout).held_repo, a, "note preserves held_repo");

  const written = run(h, a, "write", "--stream", "a1", "--plan", planOf(a), "--next", "M2");
  assert.equal(written.status, 0, written.stderr);
  assert.equal(JSON.parse(written.stdout).held_repo, a, "write preserves held_repo");

  const released = run(h, a, "release", "--stream", "a1", "--by", "cc");
  assert.equal(released.status, 0, released.stderr);
  assert.equal(JSON.parse(released.stdout).held_repo, null, "release clears held_repo like the other lease keys");
});

// ---------------------------------------------------------------- 9. desk: holder mail gated on held_repo

test("desk: mails matching and legacy holders, not a holder in another repo; nested-parent copy follows the same rule", () => {
  const h = home();
  const a = mkrepo(path.join(h, "a"));
  const b = mkrepo(path.join(h, "b"));
  fs.writeFileSync(planOf(a), "# plan\n");
  fs.writeFileSync(planOf(b), "# plan\n");

  const sdir = path.join(h, ".config", "orchestrator", "streams");
  fs.mkdirSync(sdir, { recursive: true });
  const streamFile = (name, obj) => fs.writeFileSync(path.join(sdir, `${name}.json`), JSON.stringify(obj));

  const now = new Date().toISOString();
  const base = {
    status: "active", next: "n", done: "", waiting: "", written_at: now, written_by: "",
    consumed_at: null, done_at: null, held_by: "cc", held_session: "ses-holder",
    held_at: now, taken_from: null, handback_to: null, held_parent: null,
  };
  streamFile("s1", { ...base, name: "s1", repo: a, plan: planOf(a), held_repo: a }); // matches: mailed
  streamFile("s2", { ...base, name: "s2", repo: a, plan: planOf(a), held_repo: b }); // mismatch: not mailed
  streamFile("s3", { ...base, name: "s3", repo: a, plan: planOf(a) }); // legacy (no held_repo): mailed
  streamFile("s4", { ...base, name: "s4", repo: a, plan: planOf(a), held_repo: b, held_session: "ses-child", held_parent: "local_p1" }); // mismatch + nested parent
  streamFile("s5", { ...base, name: "s5", repo: a, plan: planOf(a), held_repo: a, held_session: "ses-holder", held_parent: "ses-parent" }); // match + nested parent: parent mailed too

  const mailboxPath = path.join(h, ".local", "share", "opencode-peer-mail", "mailbox.db");
  fs.mkdirSync(path.dirname(mailboxPath), { recursive: true });
  const db = new DatabaseSync(mailboxPath);
  try {
    db.exec(`CREATE TABLE messages (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, from_session TEXT NOT NULL, from_title TEXT NOT NULL DEFAULT '', from_branch TEXT NOT NULL DEFAULT '', to_session TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unread', expires_at INTEGER NOT NULL)`);
    db.exec(`CREATE TABLE peers (session_id TEXT PRIMARY KEY, harness TEXT NOT NULL DEFAULT 'claude', title TEXT NOT NULL DEFAULT '', directory TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '', first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL)`);
  } finally {
    db.close();
  }
  const messages = (to) => {
    const d = new DatabaseSync(mailboxPath, { readOnly: true });
    try {
      return d.prepare("SELECT subject FROM messages WHERE to_session = ? ORDER BY ts, rowid").all(to);
    } finally {
      d.close();
    }
  };

  const savedHome = process.env.ORCH_HOME;
  process.env.ORCH_HOME = h;
  const errs = [];
  const origError = console.error;
  console.error = (...args) => errs.push(String(args[0] ?? ""));
  try {
    assert.equal(notifyHeldSession("s1", "run:worker-r1:done", "question q"), true, "matching holder is mailed");
    assert.equal(notifyHeldSession("s3", "run:worker-r2:done", "question r"), true, "legacy holder (no held_repo) is mailed");
    assert.equal(notifyHeldSession("s2", "run:worker-r3:done", "question s"), false, "mismatched holder is not mailed");
    assert.equal(notifyHeldSession("s4", "run:worker-r4:done", "question t"), false, "mismatched holder with nested parent is not mailed");
    assert.equal(notifyHeldSession("s5", "run:worker-r5:done", "question u"), true, "matching holder with nested parent mails both holder and parent");
  } finally {
    console.error = origError;
    if (savedHome === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = savedHome;
  }

  assert.equal(process.env.ORCH_HOME, savedHome, "restore ORCH_HOME without stringifying undefined");
  assert.equal(messages("ses-holder").length, 3, "matching + legacy + s5 holder each got one mail");
  assert.equal(messages("ses-parent").length, 1, "nested parent of a matching stream is mailed");
  assert.ok(messages("ses-parent")[0].subject.startsWith("desk: [nested s5]"), "parent mail carries the nested subject");
  assert.ok(messages("ses-holder").some((m) => m.subject === "desk: question q"), "s1's mail has the desk subject");
  assert.ok(messages("ses-holder").some((m) => m.subject === "desk: question r"), "s3's mail has the desk subject");
  assert.equal(messages("ses-child").length, 0, "nested parent of a mismatched stream is not mailed either");
  assert.equal(
    errs.some((e) => e.includes(`daemon: holder ses-holder of s2 is in ${b}, stream is in ${a}; not mailed`)),
    true,
    "the not-mailed log line is written for s2",
  );
  assert.equal(
    errs.some((e) => e.includes(`daemon: holder ses-child of s4 is in ${b}, stream is in ${a}; not mailed`)),
    true,
    "the not-mailed log line is written for s4",
  );
});
