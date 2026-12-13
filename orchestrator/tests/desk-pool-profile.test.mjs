// desk.mjs status shows pool_profile per active/parked stream (text + --json).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "desk.mjs");
const FIXTURE = path.join(HERE, "fixtures", "desk-pool-retry.mjs");

const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});
const tmp = (p = "orch-desk-pool-") => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  CLEAN.push(d);
  return d;
};
// env for spawned processes: ORCH_HOME in a temp dir, never the real home.
function env(h) { return { ...process.env, ORCH_HOME: h, ORCH_NOW_MS: String(Date.now()) }; }
// desk status needs cwd in a git repo for repo scope (streams have empty repo + plan inside repo).
function mkRepo(h) {
  const plan = path.join(h, "plan.md");
  fs.writeFileSync(plan, "# plan\n## Handoff\nnext: M5\n");
  spawnSync("git", ["init", "-q"], { cwd: h, stdio: "ignore" });
  return plan;
}
// Write a stream pointer directly under ORCH_HOME/.config/orchestrator/streams.
function writeStream(h, name, fields = {}) {
  const dir = path.join(h, ".config", "orchestrator", "streams");
  fs.mkdirSync(dir, { recursive: true });
  const s = { name, repo: "", plan: path.join(h, "plan.md"), status: "active", next: "N", done: "", waiting: "", written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null, ...fields };
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(s) + "\n");
  return s;
}
const cli = (h, args) => spawnSync(process.execPath, [BIN, ...args], { env: env(h), cwd: h, encoding: "utf8", timeout: 30000 });

// Run the critic-retry fixture in a child process with ORCH_HOME set to the temp dir.
// Returns the parsed handleEvent result.
function runRetryFixture(h, poolProfile) {
  const runDir = path.join(h, "run");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "ticket.json"), JSON.stringify({
    ticket: "t1", worktree: h, branch: "b1", base: "abc", mandate: path.join(h, "plan.md"),
    report: path.join(runDir, "report.md")
  }) + "\n");
  const outFile = path.join(h, "retry-result.json");
  const r = spawnSync(process.execPath, [FIXTURE], {
    env: {
      ...env(h),
      // Child-only: dry run + no notify keep the page a log entry, never a real notification.
      ORCH_DAEMON_DRY_RUN: "1",
      ORCH_NO_NOTIFY: "1",
      POOL_PROFILE: poolProfile,
      RUN_DIR: runDir,
      PLAN: path.join(h, "plan.md"),
      OUT_FILE: outFile,
    },
    encoding: "utf8",
    timeout: 60000,
  });
  if (r.status !== 0) throw new Error(`fixture failed: ${r.stderr}`);
  return JSON.parse(fs.readFileSync(outFile, "utf8"));
}

test("status --json shows pool_profile per stream (set and implicit auto)", () => {
  const h = tmp();
  const plan = mkRepo(h);
  writeStream(h, "s1", { pool_profile: "claude", next: "first" });
  writeStream(h, "s2"); // missing pool_profile -> auto
  writeStream(h, "s3", { status: "parked", pool_profile: "opencode", next: "third" });
  // Write an events line directly under h (never the real home).
  const eventsFile = path.join(h, ".config", "orchestrator", "streams", "s1.events.jsonl");
  fs.appendFileSync(eventsFile, JSON.stringify({ key: "run:t1/worker-r1:queued", kind: "queued", run: "t1/worker-r1", out: "/x", agent: "worker", ticket: "/x/ticket.json" }) + "\n");
  const j = JSON.parse(cli(h, ["status", "--json"]).stdout);
  assert.deepEqual(j.streams.map((s) => s.name).sort(), ["s1", "s2", "s3"]);
  const byName = Object.fromEntries(j.streams.map((s) => [s.name, s]));
  assert.equal(byName.s1.pool_profile, "claude");
  assert.equal(byName.s2.pool_profile, "auto", "missing field reads as auto");
  assert.equal(byName.s3.pool_profile, "opencode");
});

test("status text shows pool_profile only when explicitly non-auto", () => {
  const h = tmp();
  const plan = mkRepo(h);
  writeStream(h, "s1", { pool_profile: "claude" });
  writeStream(h, "s2"); // auto -> not shown in text
  const out = cli(h, ["status"]).stdout.split("\n").filter(Boolean);
  const s1 = out.find((l) => l.startsWith("s1"));
  const s2 = out.find((l) => l.startsWith("s2"));
  assert.ok(s1, `s1 row missing: ${JSON.stringify(out)}`);
  assert.ok(s1.includes("pool_profile=claude"), `s1 should show pool_profile: ${s1}`);
  assert.ok(!s2.includes("pool_profile"), `s2 (auto) should not show pool_profile: ${s2}`);
});

test("stream rows are filtered to active/parked (done omitted)", () => {
  const h = tmp();
  const plan = mkRepo(h);
  writeStream(h, "s1", { pool_profile: "claude" });
  writeStream(h, "s2", { status: "done", pool_profile: "opencode" });
  const j = JSON.parse(cli(h, ["status", "--json"]).stdout);
  assert.deepEqual(j.streams.map((s) => s.name), ["s1"]);
});

test("desk critic retry on a claude stream pages instead of hopping to OpenCode (empty chain)", () => {
  const h = tmp();
  mkRepo(h);
  writeStream(h, "s1", { pool_profile: "claude" });
  const result = runRetryFixture(h, "claude");
  assert.equal(result.outcome, "paged", `claude stream critic retry should page, got ${JSON.stringify(result)}`);
});

test("desk critic retry on a stream with an invalid pool_profile pages instead of throwing", () => {
  const h = tmp();
  mkRepo(h);
  writeStream(h, "s1", { pool_profile: "bogus" }); // invalid profile
  const result = runRetryFixture(h, "bogus");
  assert.equal(result.outcome, "paged", `invalid profile should page, got ${JSON.stringify(result)}`);
});
