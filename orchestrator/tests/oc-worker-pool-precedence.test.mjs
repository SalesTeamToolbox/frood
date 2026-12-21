// oc-worker pool precedence: ORCH_POOL_PROFILE (env) > --stream pointer's pool_profile field > `auto`,
// and receipts record `pool_profile`.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "oc-worker.mjs");
const FAKE_CC = path.join(HERE, "fixtures", "fake-claude.mjs");
const FAKE_OC = path.join(HERE, "fixtures", "fake-opencode.mjs");

const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});
const tmp = (p = "orch-prec-") => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  CLEAN.push(d);
  return d;
};
function gitWt(h, name) {
  const dir = path.join(h, `wt-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const c of ["init", "config user.email t@t", "config user.name t"]) spawnSync("git", ["-C", dir, ...c.split(" ")], { stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  spawnSync("git", ["-C", dir, "add", "a.txt"], { stdio: "ignore" });
  spawnSync("git", ["-C", dir, "commit", "-q", "-m", "init"], { stdio: "ignore" });
  return spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
}
function baseEnv(h, extra = {}) {
  const e = { ...process.env, HOME: h, ORCH_HOME: h, ORCH_CODEX_BIN: path.join(HERE, "fixtures", "fake-codex.mjs"), FAKE_CODEX_TEXT: "Test response", ORCH_NO_PACE: "1", ORCH_NO_GO_PACE: "1", ORCH_NO_PROCTREE: "1", ORCH_CC_POLL_MS: "50", FAKE_CC_MAX_MS: "60000", FAKE_OC_MAX_MS: "60000", ...extra };
  delete e.WORKER_SLOTS;
  delete e.ORCH_POOL_PROFILE;
  for (const [k, v] of Object.entries(extra)) v === undefined ? delete e[k] : (e[k] = v);
  return e;
}
function streamFile(h, name, poolProfile) {
  const dir = path.join(h, ".config", "orchestrator", "streams");
  fs.mkdirSync(dir, { recursive: true });
  const s = { name, plan: "", status: "active", next: "", done: "", waiting: "", written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null };
  if (poolProfile !== undefined) s.pool_profile = poolProfile;
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(s) + "\n");
}
function ocwStream(h, name, argvExtra, extraEnv = {}) {
  const base = gitWt(h, name);
  const prompt = path.join(h, `${name}-mandate.md`);
  fs.writeFileSync(prompt, "Implement the ticket.");
  const runDir = path.join(h, "run");
  fs.mkdirSync(runDir, { recursive: true });
  const out = path.join(runDir, `${name}.md`);
  fs.writeFileSync(path.join(runDir, "ticket.json"), JSON.stringify({ ticket: `t-${name}`, worktree: path.join(h, `wt-${name}`), branch: "b1", base, mandate: prompt, report: out + ".report" }) + "\n");
  const env = baseEnv(h, { ORCH_CLAUDE_BIN: FAKE_CC, OPENCODE_BIN: FAKE_OC, ...extraEnv });
  const r = spawnSync(process.execPath, [BIN, "--dir", path.join(h, `wt-${name}`), "--prompt", prompt, "--out", out, "--stream", name, ...argvExtra], { env, encoding: "utf8", timeout: 60000 });
  const line = r.stdout.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  return { ...r, receipt: line ? JSON.parse(line) : null };
}

test("env > stream > auto precedence, receipt records pool_profile", () => {
  const h = tmp();
  // env claude overrides stream opencode
  streamFile(h, "w1", "opencode");
  const r1 = ocwStream(h, "w1", ["--role", "worker"], { ORCH_POOL_PROFILE: "claude" });
  assert.equal(r1.receipt.agent, "cc-worker", JSON.stringify(r1.receipt));
  assert.equal(r1.receipt.pool_profile, "claude");
  // stream opencode beats implicit auto
  streamFile(h, "w2", "opencode");
  const r2 = ocwStream(h, "w2", ["--role", "worker"]);
  assert.equal(r2.receipt.agent, "worker-nvidia", JSON.stringify(r2.receipt));
  assert.equal(r2.receipt.pool_profile, "opencode");
  // missing field -> auto -> codex-worker
  streamFile(h, "w3");
  const r3 = ocwStream(h, "w3", ["--role", "worker"]);
  assert.equal(r3.receipt.agent, "codex-worker", JSON.stringify(r3.receipt));
  assert.equal(r3.receipt.pool_profile, "auto");
});

test("claude stream receipt records pool_profile claude and never spawns OpenCode", () => {
  const h = tmp();
  streamFile(h, "w", "claude");
  const r = ocwStream(h, "w", ["--role", "worker"]);
  assert.equal(r.receipt.agent, "cc-worker", JSON.stringify(r.receipt));
  assert.equal(r.receipt.pool_profile, "claude");
  assert.ok(r.status === 0 || r.receipt.exit === "done-no-commit", JSON.stringify(r.receipt));
  assert.equal(r.receipt.attempts, 1);
  assert.ok(!r.receipt.repooled_from || r.receipt.repooled_from.length === 0);
});

test("opencode stream receipt records pool_profile opencode and never prepends cc", () => {
  const h = tmp();
  streamFile(h, "w", "opencode");
  const r = ocwStream(h, "w", ["--role", "worker"]);
  assert.equal(r.receipt.agent, "worker-nvidia", JSON.stringify(r.receipt));
  assert.equal(r.receipt.pool_profile, "opencode");
  assert.equal(r.receipt.cc_pace.prepended, false);
});

test("opencode: worker-nvidia stays in the chain after drops (two-strike removal removed; Nvidia resumes unlimited)", () => {
  const h = tmp();
  streamFile(h, "w", "opencode");
  // Two prior worker-nvidia drop receipts in the run dir no longer remove it from the chain
  const runDir = path.join(h, "run");
  fs.mkdirSync(runDir, { recursive: true });
  for (let i = 0; i < 2; i++) {
    fs.writeFileSync(path.join(runDir, `worker-r${i + 1}.md.receipt.json`), JSON.stringify({ agent: "worker-nvidia", exit: "stalled" }));
  }
  const r = ocwStream(h, "w", ["--role", "worker"]);
  assert.equal(r.receipt.agent, "worker-nvidia", `expected worker-nvidia (no two-strike removal), got ${JSON.stringify(r.receipt)}`);
  assert.equal(r.receipt.pool_profile, "opencode");
});

test("claude + pace over: exit 6 no-healthy-pool receipt, no OpenCode spawn", () => {
  const h = tmp();
  streamFile(h, "w", "claude");
  const fake = path.join(h, "fake-pace.mjs");
  fs.writeFileSync(fake, `console.log(JSON.stringify(${JSON.stringify({ state: "over", line: "OVER wk 90%" })}));\nprocess.exit(0);\n`);
  const r = ocwStream(h, "w", ["--role", "worker"], { ORCH_PACE_BIN: fake, ORCH_NO_PACE: undefined });
  assert.equal(r.status, 6, `expected exit 6: ${r.stderr} ${r.stdout}`);
  assert.equal(r.receipt.exit, "no-healthy-pool", `expected no-healthy-pool receipt: ${JSON.stringify(r.receipt)}`);
  assert.equal(r.receipt.pool_profile, "claude");
  assert.equal(r.receipt.attempts, 0);
  assert.ok(r.receipt.errors.some((e) => /pace is over/.test(e)), `expected pace-over reason: ${JSON.stringify(r.receipt.errors)}`);
  assert.ok(!r.receipt.repooled_from || !r.receipt.repooled_from.some((x) => /nvidia/.test(x.agent || "")), "no OpenCode hop");
});

test("claude + pace over with --agent launch bypasses the profile (no pre-launch check)", () => {
  const h = tmp();
  streamFile(h, "w", "claude");
  const fake = path.join(h, "fake-pace.mjs");
  fs.writeFileSync(fake, `console.log(JSON.stringify(${JSON.stringify({ state: "over", line: "OVER wk 90%" })}));\nprocess.exit(0);\n`);
  // --agent launch bypasses the profile: pace over does not refuse it
  const r = ocwStream(h, "w", ["--agent", "worker"], { ORCH_PACE_BIN: fake, ORCH_NO_PACE: undefined });
  assert.ok(r.status === 0 || r.receipt.exit === "done-no-commit", `expected agent launch to proceed: ${JSON.stringify(r.receipt)}`);
});

test("invalid pool_profile value: exit 2 with clear message", () => {
  const h = tmp();
  const dir = path.join(h, ".config", "orchestrator", "streams");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "w.json"), JSON.stringify({ name: "w", pool_profile: "bogus" }));
  const r = ocwStream(h, "w", ["--role", "worker"]);
  assert.equal(r.status, 2, r.stderr + r.stdout);
  assert.ok(r.stderr.includes("profile") || r.stderr.includes("bogus"), `expected profile message: ${r.stderr}`);
});

test("bad stream name: exit 2 with clear message", () => {
  const h = tmp();
  streamFile(h, "w", "claude");
  const r = ocwStream(h, "Bad Name", ["--role", "worker"]);
  assert.equal(r.status, 2, r.stderr + r.stdout);
});

test("pointer exists but is unparseable JSON: exit 2 with clear message", () => {
  const h = tmp();
  const dir = path.join(h, ".config", "orchestrator", "streams");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "w.json"), "{ not valid json");
  const r = ocwStream(h, "w", ["--role", "worker"]);
  assert.equal(r.status, 2, r.stderr + r.stdout);
  assert.ok(r.stderr.includes("pointer") || r.stderr.includes("JSON"), `expected clear pointer message: ${r.stderr}`);
});
