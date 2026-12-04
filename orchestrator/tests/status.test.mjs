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
  // One pending stream whose ticket is queued on the board; one done stream (omitted everywhere).
  fs.writeFileSync(path.join(streams, "s-waiting.json"), JSON.stringify({
    name: "s-waiting", status: "pending", ticket: "t-waiting", stage: "queued",
    next: "finish the m3 handler and run the critic round",
  }));
  fs.writeFileSync(path.join(streams, "s-done.json"), JSON.stringify({
    name: "s-done", status: "done", next: "nothing",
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
  git(["init", "-q"]);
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
  assert.deepEqual(heldBody, [HELD_LINE]);
  const streamsBody = sectionBody(out, "streams:");
  assert.deepEqual(streamsBody, ["s-waiting pending finish the m3 handler and run the critic round"]);
  assert.ok(!out.includes("s-done"), "done stream omitted");
  assert.deepEqual(sectionBody(out, "merged:"), ["Merge side: feature"]);
  assert.match(out, /^claude:\n5h 40% weekly 42% \(resets-in .+\) age .+$/m);
  assert.match(out, /^go: (under|over|off|unknown)( — .+)?$/m);
  for (const n of SECTIONS) assert.ok(sectionBody(out, n).length <= 12, `${n} has more than 12 lines`);
});

test("no tickets named -> held from the pending queued stream; done stream omitted", () => {
  const s = sandbox();
  const repo = gitRepo();
  const dispatch = fakeDispatch(s.home);
  const r = run([], { cwd: repo, env: { ORCH_HOME: s.home, ORCH_DISPATCH_BIN: dispatch } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sectionBody(r.stdout, "held:"), [HELD_LINE]);
  assert.deepEqual(sectionBody(r.stdout, "streams:"), ["s-waiting pending finish the m3 handler and run the critic round"]);
  assert.ok(!r.stdout.includes("s-done"));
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

test("bad flag -> exit 2", () => {
  const r = run(["--bogus"]);
  assert.equal(r.status, 2);
  assert.ok(r.stderr.length > 0);
});
