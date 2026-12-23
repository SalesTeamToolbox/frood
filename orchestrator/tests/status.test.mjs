// status.mjs: one-command read-only status (building · held · streams · merged · claude · go).
// Hermetic via ORCH_HOME; a fake dispatch bin (ORCH_DISPATCH_BIN) and a temp git repo.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "status.mjs");
const HELD_LINE = "held: t-waiting — waiting on t-base (both edit m3/m3.mjs)";
// The held: prefix is stripped when rendering (finding 2).
const HELD_BODY = HELD_LINE.slice("held: ".length);
const SECTIONS = ["building:", "held:", "streams:", "merged:", "claude:", "go:"];

function run(args, opts = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    timeout: 15000,
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}
function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "stt-"));
  const streams = path.join(home, ".config", "orchestrator", "streams");
  fs.mkdirSync(streams, { recursive: true });
  // Real stream files: status "active" + written_at (derived pending), and one done
  // stream (omitted everywhere). Derived state comes from handoff.mjs listStreams/stateOf.
  fs.writeFileSync(path.join(streams, "s-waiting.json"), JSON.stringify({
    name: "s-waiting", status: "active", ticket: "t-waiting", stage: "queued",
    written_at: new Date().toISOString(),
    next: "finish the m3 handler and run the critic round",
  }));
  fs.writeFileSync(path.join(streams, "s-done.json"), JSON.stringify({
    name: "s-done", status: "done", written_at: new Date().toISOString(), next: "nothing",
  }));
  return { home, streams };
}
function usageFixture(home) {
  const dir = path.join(home, ".config", "orchestrator");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "cc-usage.json"), JSON.stringify({
    at: "2026-12-04T07:00:00.000Z", source: "app",
    five_hour: { pct: 40, resets_at: "2026-12-04T07:30:00.000Z" },
    weekly: { pct: 42, resets_at: "2026-12-10T16:00:00.000Z" },
    fable: { pct: 13, resets_at: "2026-12-10T16:00:00.000Z" },
  }));
}
function gitRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "stg-"));
  const git = (args) =>
    spawnSync("git", args, { encoding: "utf8", cwd: repo, stdio: ["ignore", "pipe", "pipe"], timeout: 20000 });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "t@t"]);
  git(["config", "user.name", "t"]);
  git(["commit", "--allow-empty", "-q", "-m", "base"]);
  git(["checkout", "-q", "-b", "side"]);
  git(["commit", "--allow-empty", "-q", "-m", "side work"]);
  git(["checkout", "-q", "main"]);
  git(["merge", "--no-ff", "-q", "side", "-m", "Merge side: feature"]);
  git(["update-ref", "refs/remotes/origin/main", "main"]);
  return repo;
}
function fakeDispatch(home, code = 0, line = HELD_LINE) {
  const bin = path.join(home, "fake-dispatch.mjs");
  fs.writeFileSync(bin, `console.log(${JSON.stringify(line)}); process.exit(${code});\n`);
  return bin;
}
function sectionBody(out, name) {
  const i = out.indexOf(`${name}\n`);
  assert.ok(i >= 0, `section ${name} missing`);
  const rest = out.slice(i + name.length + 1);
  const j = Math.min(...SECTIONS.slice(SECTIONS.indexOf(name) + 1).map((n) => {
    const k = rest.indexOf(`${n}\n`);
    return k < 0 ? rest.length : k;
  }));
  return rest.slice(0, j).split(/\r?\n/).filter(Boolean);
}

test("exact section headers and lines; done stream omitted; held named ticket from fake dispatch", () => {
  const s = sandbox();
  usageFixture(s.home);
  const repo = gitRepo();
  const dispatch = fakeDispatch(s.home);
  const r = run(["t-waiting"], { cwd: repo, env: { ORCH_HOME: s.home, ORCH_DISPATCH_BIN: dispatch } });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout;
  assert.deepEqual(SECTIONS.filter((n) => out.includes(`${n}\n`)), SECTIONS, "all section headers present, in order");
  const heldBody = sectionBody(out, "held:");
  assert.deepEqual(heldBody, [HELD_BODY], "held line keeps its content, minus the held: prefix");
  const streamsBody = sectionBody(out, "streams:");
  assert.deepEqual(streamsBody, ["s-waiting pending finish the m3 handler and run the critic round"]);
  assert.ok(!out.includes("s-done"), "done stream omitted");
  assert.deepEqual(sectionBody(out, "merged:"), ["Merge side: feature"]);
  assert.match(out, /^claude:\n5h 40% weekly 42% \(resets-in .+\) age .+$/m);
  assert.match(out, /^go:\n(under|over|off|unknown)( — .+)?$/m, "go: header then one content line without the go: prefix");
  for (const n of SECTIONS) assert.ok(sectionBody(out, n).length <= 12, `${n} has more than 12 lines`);
});

test("consumed stream shows consumed state (derived from status active + consumed_at)", () => {
  const s = sandbox();
  fs.writeFileSync(path.join(s.streams, "s-consumed.json"), JSON.stringify({
    name: "s-consumed", status: "active", ticket: "t-consumed",
    written_at: new Date().toISOString(), consumed_at: new Date().toISOString(),
  }));
  const repo = gitRepo();
  const dispatch = fakeDispatch(s.home);
  const r = run([], { cwd: repo, env: { ORCH_HOME: s.home, ORCH_DISPATCH_BIN: dispatch } });
  assert.equal(r.status, 0, r.stderr);
  const streamsBody = sectionBody(r.stdout, "streams:");
  const names = streamsBody.map((l) => l.split(" ")[0]);
  assert.ok(names.includes("s-waiting"), "pending stream present");
  assert.ok(names.includes("s-consumed"), "consumed stream present");
  assert.ok(streamsBody.some((l) => l.startsWith("s-consumed consumed ")), "consumed state printed");
  assert.ok(!streamsBody.some((l) => l.startsWith("s-done")), "done stream omitted");
});

test("no tickets named -> held from the pending queued stream; done stream omitted", () => {
  const s = sandbox();
  const repo = gitRepo();
  const dispatch = fakeDispatch(s.home);
  const r = run([], { cwd: repo, env: { ORCH_HOME: s.home, ORCH_DISPATCH_BIN: dispatch } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sectionBody(r.stdout, "held:"), [HELD_BODY]);
  assert.deepEqual(sectionBody(r.stdout, "streams:"), ["s-waiting pending finish the m3 handler and run the critic round"]);
  assert.ok(!r.stdout.includes("s-done"));
});

test("no tickets named -> picks up the pending queued stream's board ticket from the temp repo", () => {
  const s = sandbox();
  const repo = gitRepo();
  const ticketsDir = path.join(repo, ".opencode", "board", "tickets");
  fs.mkdirSync(ticketsDir, { recursive: true });
  fs.writeFileSync(path.join(ticketsDir, "t-waiting.json"), JSON.stringify({ id: "t-waiting", stage: "queued" }));
  // Stream carries no stage: it is pending (status active + recent written_at), and its
  // board ticket stage queued is read from the repo to decide the auto ticket.
  fs.writeFileSync(path.join(s.streams, "s-waiting.json"), JSON.stringify({
    name: "s-waiting", status: "active", ticket: "t-waiting", repo,
    written_at: new Date().toISOString(),
    next: "finish the m3 handler",
  }));
  const dispatch = fakeDispatch(s.home);
  const r = run([], { cwd: repo, env: { ORCH_HOME: s.home, ORCH_DISPATCH_BIN: dispatch } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sectionBody(r.stdout, "held:"), [HELD_BODY]);
  assert.deepEqual(sectionBody(r.stdout, "streams:"), ["s-waiting pending finish the m3 handler"]);
  assert.ok(!r.stdout.includes("s-done"));
});

test("held maps a group plan line to '<id> go (group N)'", () => {
  const s = sandbox();
  usageFixture(s.home);
  const repo = gitRepo();
  const dispatch = fakeDispatch(s.home, 0, "group 1: t-base t-other");
  const r = run(["t-base"], { cwd: repo, env: { ORCH_HOME: s.home, ORCH_DISPATCH_BIN: dispatch } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sectionBody(r.stdout, "held:"), ["t-base go (group 1)"]);
});

test("held maps a held plan line by stripping the held: prefix", () => {
  const s = sandbox();
  usageFixture(s.home);
  const repo = gitRepo();
  const dispatch = fakeDispatch(s.home, 0, HELD_LINE);
  const r = run(["t-waiting"], { cwd: repo, env: { ORCH_HOME: s.home, ORCH_DISPATCH_BIN: dispatch } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sectionBody(r.stdout, "held:"), [HELD_BODY]);
});

test("held keeps any other plan line raw, cut at 160", () => {
  const s = sandbox();
  usageFixture(s.home);
  const repo = gitRepo();
  const raw = "x".repeat(200);
  const dispatch = fakeDispatch(s.home, 0, raw);
  const r = run(["t-odd"], { cwd: repo, env: { ORCH_HOME: s.home, ORCH_DISPATCH_BIN: dispatch } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sectionBody(r.stdout, "held:"), [raw.slice(0, 160)]);
});

test("no snapshot -> claude: no snapshot", () => {
  const s = sandbox();
  const repo = gitRepo();
  const r = run([], { cwd: repo, env: { ORCH_HOME: s.home } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^claude: no snapshot$/m);
});

test("dispatch failure -> held: unavailable (...) and exit 0", () => {
  const s = sandbox();
  const repo = gitRepo();
  const dispatch = fakeDispatch(s.home, 1);
  const r = run(["t-waiting"], { cwd: repo, env: { ORCH_HOME: s.home, ORCH_DISPATCH_BIN: dispatch } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^held: unavailable \(dispatch exit 1\)$/m);
});

// One mistyped ticket id must not take down the whole held section: the other
// ticket's go/held line still prints, and the failing ticket prints its own
// unavailable line. Exit stays 0.
test("one failing ticket prints its own unavailable line; the other ticket's line still shows", () => {
  const s = sandbox();
  const repo = gitRepo();
  const bin = path.join(s.home, "fake-dispatch-per-ticket.mjs");
  fs.writeFileSync(bin, `const t = process.argv[3];\n` +
    `if (t === "t-ok") { console.log("group 1: t-ok t-other"); process.exit(0); }\n` +
    `console.error("not a board ticket id or a plan file"); process.exit(2);\n`);
  const r = run(["t-ok", "t-typo"], { cwd: repo, env: { ORCH_HOME: s.home, ORCH_DISPATCH_BIN: bin } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sectionBody(r.stdout, "held:"), [
    "t-ok go (group 1)",
    "t-typo: unavailable (dispatch exit 2)",
  ]);
});

test("--json shape", () => {
  const s = sandbox();
  usageFixture(s.home);
  const repo = gitRepo();
  const dispatch = fakeDispatch(s.home);
  const r = run(["--json", "t-waiting"], { cwd: repo, env: { ORCH_HOME: s.home, ORCH_DISPATCH_BIN: dispatch } });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.ok(Array.isArray(j.building) && Array.isArray(j.held) && Array.isArray(j.streams) && Array.isArray(j.merged));
  assert.equal(j.streams.length, 1);
  assert.equal(j.streams[0].name, "s-waiting");
  assert.equal(j.streams[0].state, "pending");
  assert.equal(j.claude.weekly.pct, 42);
  assert.equal(j.claude.five_hour.pct, 40);
  assert.equal(typeof j.go.state, "string");
});

test("streams newest first by written_at, cut at 12", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "stt-"));
  const streams = path.join(home, ".config", "orchestrator", "streams");
  fs.mkdirSync(streams, { recursive: true });
  const repo = gitRepo();
  const now = Date.now();
  const expected = [];
  for (let i = 1; i <= 13; i++) {
    const name = `s-${String(i).padStart(2, "0")}`;
    // s-13 written most recently, s-01 oldest; s-01 is done (omitted).
    const written = new Date(now - (13 - i) * 60_000).toISOString();
    const body = { name, status: "active", written_at: written, next: `next ${i}` };
    if (i === 1) body.status = "done";
    else expected.unshift(name); // newest first as we go; s-01 (done) is never pushed
    fs.writeFileSync(path.join(streams, `${name}.json`), JSON.stringify(body));
  }
  const r = run([], { cwd: repo, env: { ORCH_HOME: home } });
  assert.equal(r.status, 0, r.stderr);
  const body = sectionBody(r.stdout, "streams:");
  assert.equal(body.length, 12, "cut at 12");
  assert.deepEqual(body.map((l) => l.split(" ")[0]), expected, "newest first, done omitted");
});

test("bad flag -> exit 2", () => {
  const r = run(["--bogus"]);
  assert.equal(r.status, 2);
  assert.ok(r.stderr.length > 0);
});
