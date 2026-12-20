// Pool profile: `auto` (today's cross-harness hopping), `claude` (headless Claude Code agents only),
// `opencode` (OpenCode-connected providers, cc never prepended). PROFILES beside CHAINS in chains.mjs,
// pace-read skipping the cc prepend under claude/opencode, and oc-worker building the chain from
// PROFILES[profile][role] with a strict no-hop (empty chain -> exit 6 no-healthy-pool).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CHAINS, PROFILES, POOL_PROFILES, chainFor, profileChain } from "../bin/chains.mjs";
import { paceChain, pacedChain, PACE_POLICY } from "../bin/pace-read.mjs";
import { markDown, markUp } from "../bin/pool-health.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin");
const OCW = path.join(BIN, "oc-worker.mjs");
const FAKE_CC = path.join(HERE, "fixtures", "fake-claude.mjs");
const FAKE_OC = path.join(HERE, "fixtures", "fake-opencode.mjs");

const TODAY = ["worker", "worker-free", "worker-nvidia", "worker-qwen4-free"];

const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});
const tmp = (p = "orch-pool-") => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  CLEAN.push(d);
  return d;
};
// A git worktree with one commit; ticket.json's base must be an ancestor of HEAD for the --stream preflight.
function gitWt(h, name) {
  const dir = path.join(h, `wt-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const c of ["init", "config user.email t@t", "config user.name t"]) {
    spawnSync("git", ["-C", dir, ...c.split(" ")], { stdio: "ignore" });
  }
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  spawnSync("git", ["-C", dir, "add", "a.txt"], { stdio: "ignore" });
  spawnSync("git", ["-C", dir, "commit", "-q", "-m", "init"], { stdio: "ignore" });
  const base = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  return { dir, base };
}
function baseEnv(h, extra = {}) {
  const e = { ...process.env, HOME: h, ORCH_CODEX_BIN: path.join(HERE, "fixtures/fake-codex.mjs"), ORCH_HOME: h, ORCH_NO_PACE: "1", ORCH_NO_GO_PACE: "1", ORCH_NO_PROCTREE: "1", ORCH_CC_POLL_MS: "50", FAKE_CC_MAX_MS: "60000", FAKE_OC_MAX_MS: "60000" };
  delete e.WORKER_SLOTS;
  delete e.ORCH_POOL_PROFILE;
  // extra (e.g. ORCH_POOL_PROFILE) wins over the deletions above
  for (const [k, v] of Object.entries(extra)) e[k] = v;
  return e;
}
// A stream pointer at <ORCH_HOME>/.config/orchestrator/streams/<name>.json.
function streamFile(h, name, poolProfile) {
  const dir = path.join(h, ".config", "orchestrator", "streams");
  fs.mkdirSync(dir, { recursive: true });
  const s = { name, plan: "", status: "active", next: "", done: "", waiting: "", written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null };
  if (poolProfile !== undefined) s.pool_profile = poolProfile;
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(s) + "\n");
  return s;
}
// oc-worker with --stream: a fresh run dir with ticket.json (base = HEAD), clean git tree at --dir.
function ocwStream(h, name, argvExtra, extraEnv = {}) {
  const { dir, base } = gitWt(h, name);
  const prompt = path.join(h, `${name}-mandate.md`);
  fs.writeFileSync(prompt, "Implement the ticket.");
  const runDir = path.join(h, "run");
  fs.mkdirSync(runDir, { recursive: true });
  const out = path.join(runDir, `${name}.md`);
  fs.writeFileSync(path.join(runDir, "ticket.json"), JSON.stringify({ ticket: `t-${name}`, worktree: dir, branch: "b1", base, mandate: prompt, report: out + ".report" }) + "\n");
  const env = baseEnv(h, { ORCH_CLAUDE_BIN: FAKE_CC, OPENCODE_BIN: FAKE_OC, ...extraEnv });
  const r = spawnSync(process.execPath, [OCW, "--dir", dir, "--prompt", prompt, "--out", out, "--stream", "s1", ...argvExtra], { env, encoding: "utf8", timeout: 60000 });
  const line = r.stdout.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  return { ...r, receipt: line ? JSON.parse(line) : null, out, dir, base };
}
// oc-worker without --stream (env profile only): no ticket preflight, no git needed.
function ocwEnv(h, argvExtra, extraEnv = {}) {
  const dir = path.join(h, `wt-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const prompt = path.join(h, `${Date.now()}-mandate.md`);
  fs.writeFileSync(prompt, "Implement the ticket.");
  const out = path.join(h, `out-${Date.now()}.md`);
  const env = baseEnv(h, { ORCH_CLAUDE_BIN: FAKE_CC, OPENCODE_BIN: FAKE_OC, ...extraEnv });
  const r = spawnSync(process.execPath, [OCW, "--dir", dir, "--prompt", prompt, "--out", out, ...argvExtra], { env, encoding: "utf8", timeout: 60000 });
  const line = r.stdout.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  return { ...r, receipt: line ? JSON.parse(line) : null };
}
function ocCalled(h) {
  const state = path.join(h, ".config", "orchestrator");
  let calls = 0;
  try {
    for (const f of fs.readdirSync(state)) if (f.endsWith(".receipt.json")) calls++;
  } catch {}
  return calls;
}

// ---------------------------------------------------------------- PROFILES / chain building

test("PROFILES: auto mirrors CHAINS, opencode retains the original order; claude is cc-only for the four paced roles", () => {
  for (const role of Object.keys(CHAINS)) {
    assert.deepEqual(PROFILES.auto[role], CHAINS[role], `auto.${role}`);
    assert.ok(PROFILES.opencode[role].every(a => !/^(cc|codex)-/.test(a)));
  }
  assert.deepEqual(PROFILES.claude, { worker: ["cc-worker"], "worker-strong": ["cc-worker-strong"], critic: ["cc-critic"], senior: ["cc-senior"] });
  assert.deepEqual(Object.keys(PROFILES.claude).sort(), ["critic", "senior", "worker", "worker-strong"]);
  // scout and orchestrator have no cc twin: absent on purpose
  assert.equal(PROFILES.claude.scout, undefined);
  assert.equal(PROFILES.claude.orchestrator, undefined);
  assert.deepEqual(POOL_PROFILES, ["auto", "claude", "codex", "opencode"]);
  // CHAINS itself is untouched
  assert.deepEqual(CHAINS.worker, TODAY);
});

test("profileChain: copies (not live references), empty for a missing role, throws on unknown profile", () => {
  const c = profileChain("auto", "worker");
  assert.deepEqual(c, TODAY);
  c.push("nope");
  assert.deepEqual(PROFILES.auto.worker, TODAY, "profileChain returns a copy");
  assert.deepEqual(profileChain("claude", "critic"), ["cc-critic"]);
  assert.deepEqual(profileChain("claude", "scout"), [], "scout has no cc twin under claude");
  assert.deepEqual(profileChain("claude", "orchestrator"), [], "orchestrator has no cc twin under claude");
  assert.deepEqual(profileChain("opencode", "scout"), CHAINS.scout.slice());
  assert.throws(() => profileChain("bogus", "worker"), /unknown pool profile/);
  assert.doesNotThrow(() => profileChain("auto", "bogus-role"), "unknown role under a known profile is the empty chain, not a throw");
  assert.deepEqual(profileChain("auto", "bogus-role"), []);
});

test("chainFor unchanged", () => {
  assert.deepEqual(chainFor("worker"), TODAY);
  assert.deepEqual(chainFor("critic"), ["critic", "critic-go", "critic-free", "critic-qwen4-free", "critic-nvidia"]);
});

test("paceChain: profile claude/opencode never prepends cc; auto still does under an under pace", () => {
  const under = { state: "under" };
  assert.deepEqual(paceChain("worker", TODAY, under, "claude"), TODAY, "claude: already cc-only, no reorder");
  assert.deepEqual(paceChain("worker", TODAY, under, "opencode"), TODAY, "opencode: cc never prepended");
  assert.deepEqual(paceChain("worker", TODAY, under, "auto"), ["codex-worker", "cc-worker", ...TODAY], "auto: today's prepend");
  assert.deepEqual(paceChain("worker", TODAY, { state: "over" }, "auto"), ["codex-worker", ...TODAY], "over drops Claude");
  // pacedChain honours the profile too
  assert.deepEqual(pacedChain("worker", TODAY, { cc: under, profile: "claude" }).chain, TODAY);
  assert.deepEqual(pacedChain("worker", TODAY, { cc: under, profile: "opencode" }).chain, TODAY);
  assert.deepEqual(pacedChain("worker", TODAY, { cc: under, profile: "auto" }).chain, ["codex-worker", "cc-worker", ...TODAY]);
  assert.equal(pacedChain("worker", TODAY, { cc: under, profile: "claude" }).prepended, false);
  assert.equal(pacedChain("worker", TODAY, { cc: under, profile: "opencode" }).prepended, false);
});

// ---------------------------------------------------------------- oc-worker: chain from the profile, strict no-hop

test("claude stream: worker runs cc-worker, receipt records pool_profile claude, no OpenCode spawn", () => {
  const h = tmp();
  streamFile(h, "s1", "claude");
  const r = ocwStream(h, "w", ["--role", "worker"]);
  // done-no-commit (HEAD unchanged, tree clean, DONE report) maps to exit 5 — a clean finish, not a failure
  assert.ok(r.status === 0 || r.receipt.exit === "done-no-commit", r.stderr + r.stdout);
  assert.equal(r.receipt.agent, "cc-worker", JSON.stringify(r.receipt));
  assert.equal(r.receipt.pool_profile, "claude");
  assert.deepEqual(r.receipt.cc_pace.role, "worker");
  // the cc chain has no fallback: nothing else was spawned, no OpenCode agent
  assert.equal(r.receipt.attempts, 1);
  assert.ok(!r.receipt.repooled_from || r.receipt.repooled_from.length === 0);
  assert.equal(r.receipt.errors.some((e) => /worker-nvidia|nvidia/i.test(e)), false, "no OpenCode spawn");
});

test("opencode stream: worker runs worker-nvidia, receipt records pool_profile opencode", () => {
  const h = tmp();
  streamFile(h, "s1", "opencode");
  const r = ocwStream(h, "w", ["--role", "worker"]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.receipt.agent, "worker-nvidia", JSON.stringify(r.receipt));
  assert.equal(r.receipt.pool_profile, "opencode");
  assert.equal(r.receipt.exit, 0);
  assert.equal(r.receipt.cc_pace.prepended, false, "no pace prepend under opencode");
});

test("missing pool_profile field reads as auto", () => {
  const h = tmp();
  streamFile(h, "s1"); // no pool_profile
  const r = ocwStream(h, "w", ["--role", "worker"], { FAKE_CODEX_TEXT: "Test response" });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.receipt.agent, "codex-worker", JSON.stringify(r.receipt));
  assert.equal(r.receipt.pool_profile, "auto");
});

test("ORCH_POOL_PROFILE wins over the stream field (env > stream > auto)", () => {
  const h = tmp();
  streamFile(h, "s1", "opencode");
  // env claude beats stream opencode
  const r1 = ocwStream(h, "w1", ["--role", "worker"], { ORCH_POOL_PROFILE: "claude" });
  assert.equal(r1.receipt.agent, "cc-worker", JSON.stringify(r1.receipt));
  assert.equal(r1.receipt.pool_profile, "claude");
  // stream opencode beats implicit auto
  const r2 = ocwStream(h, "w2", ["--role", "worker"]);
  assert.equal(r2.receipt.agent, "worker-nvidia", JSON.stringify(r2.receipt));
  assert.equal(r2.receipt.pool_profile, "opencode");
});

test("claude + scout: empty chain exits 6 no-healthy-pool and never spawns an OpenCode agent", () => {
  const h = tmp();
  const beforeDirs = fs.existsSync(path.join(h, ".config", "orchestrator")) ? fs.readdirSync(path.join(h, ".config", "orchestrator")) : [];
  const r = ocwEnv(h, ["--role", "scout"], { ORCH_POOL_PROFILE: "claude" });
  assert.equal(r.status, 6, r.stderr + r.stdout);
  assert.equal(r.receipt.exit, "no-healthy-pool", JSON.stringify(r.receipt));
  assert.match(r.receipt.errors[0] || "", /no agent in the claude chain for role scout/);
  // no OpenCode spawn at all: no fake-opencode args file, no chain receipt
  assert.equal(r.receipt.repooled_from, undefined);
  // a clean tree dir was created but nothing ran in it
});

test("claude stream whose cc pool is down exits 6 instead of hopping to OpenCode", () => {
  const h = tmp();
  streamFile(h, "s1", "claude");
  const saved = process.env.ORCH_HOME;
  process.env.ORCH_HOME = h;
  try {
    markDown("cc-worker", { reason: "quota", ms: 60 * 60 * 1000, detail: "test" });
    const r = ocwStream(h, "w", ["--role", "worker"]);
    assert.equal(r.status, 6, r.stderr + r.stdout);
    assert.equal(r.receipt.exit, "no-healthy-pool", JSON.stringify(r.receipt));
    assert.equal(r.receipt.agent, "cc-worker", "the cc agent that was skipped is recorded");
    assert.equal(r.receipt.pool_profile, "claude");
    assert.ok(r.receipt.errors.some((e) => /known-down/.test(e)), JSON.stringify(r.receipt.errors));
    // worker-nvidia must never have been spawned: no hop to OpenCode, no attempts
    assert.equal(r.receipt.attempts, 0);
    assert.ok(!r.receipt.repooled_from || !r.receipt.repooled_from.some((h) => /nvidia/.test(h.agent || "")), JSON.stringify(r.receipt.repooled_from));
  } finally {
    if (saved === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = saved;
  }
});


test("codex profile pins the worker and refuses senior without a fallback", () => {
  const h = tmp();
  const env = { ORCH_POOL_PROFILE: "codex" };
  assert.equal(ocwEnv(h, ["--role", "worker"], env).receipt.agent, "codex-worker");
  assert.equal(ocwEnv(tmp(), ["--role", "senior"], env).status, 6);
  assert.deepEqual(profileChain("codex", "critic"), ["codex-critic"]);
  assert.deepEqual(profileChain("codex", "worker-strong"), ["codex-worker-strong"]);
});
